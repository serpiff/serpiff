//! Commit worktrees (docs/design.md §28 "LSP"): the detached worktrees the
//! Commits view's `lsp/*` and `source` requests read, one per session at
//! most, `<worktree root>/<repo name>/<session id>-commit`.
//!
//! - Created by the first request that needs one (not when a commit is
//!   selected), for managed and external sessions alike — serpiff owns the
//!   directory, the user's worktree is never touched.
//! - At most [`CommitWorktrees::new`]'s `max` exist at once across ALL
//!   sessions (`max_commit_worktrees`); making room for another session's
//!   removes the least recently used one, language servers included.
//! - A request holds a read guard ([`CommitWorktreeGuard`]) for as long as it
//!   reads the worktree; preparing (create / `git checkout -f --detach`, then
//!   the commit scope's language servers restart) takes the write side, so a
//!   session's requests and its checkouts are serialized.
//! - In-memory only: a restart starts empty, and [`remove_leftovers`] clears
//!   what the previous run left on disk.
//!
//! The git work is synchronous and runs on blocking threads; this module
//! knows nothing of [`crate::session::SessionService`] — callers describe the
//! worktree with a [`CommitWorktreeTarget`].

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::{OwnedRwLockReadGuard, RwLock, watch};

use crate::error::Result;
use crate::git::{Repo, Sha};
use crate::lsp::{LspManager, LspScope};
use crate::model::SessionId;

/// `<worktree_root>/<repo_name>/<session id>-commit`.
pub fn commit_worktree_path(worktree_root: &Path, repo_name: &str, session: SessionId) -> PathBuf {
    worktree_root
        .join(repo_name)
        .join(format!("{}-commit", session.0))
}

/// What a request needs: the commit `sha` checked out at `path` (a worktree
/// of the clone at `repo_path`) for `session`.
#[derive(Debug, Clone)]
pub struct CommitWorktreeTarget {
    pub session: SessionId,
    pub repo_path: PathBuf,
    pub path: PathBuf,
    pub sha: Sha,
}

/// [`CommitWorktrees::acquire`]'s answer before the read side of a busy slot
/// is dealt with.
enum Core {
    Ready(CommitWorktreeGuard),
    /// Prepared, but the write side is held right now.
    Busy {
        slot: Arc<Slot>,
        receiver: watch::Receiver<SlotState>,
    },
    Preparing(watch::Receiver<SlotState>),
    Failed(String),
    Removed,
}

/// A session's slot: what the commit worktree is doing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SlotState {
    /// Being created / switched to this sha.
    Preparing(Sha),
    /// Checked out at this sha, language servers restarted.
    Ready(Sha),
    /// The preparation for this sha failed (the reason is shown to the
    /// reader); the next request for the same sha tries again. A request for
    /// another sha is a new preparation, not an answer with this reason.
    Failed(Sha, String),
}

/// Read access to a prepared commit worktree. Hold it for the whole request:
/// a checkout of the same session waits until it is dropped.
pub struct CommitWorktreeGuard {
    _guard: OwnedRwLockReadGuard<()>,
    path: PathBuf,
}

impl CommitWorktreeGuard {
    /// The worktree's root.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// The answer of [`CommitWorktrees::acquire`].
pub enum Acquired {
    /// Prepared at the requested sha.
    Ready(CommitWorktreeGuard),
    /// Being prepared (started now if it was not already); the receiver
    /// changes when the state does.
    Preparing(watch::Receiver<SlotState>),
    /// The last preparation failed with this reason; a new one was started.
    Failed(String),
    /// The session was removed ([`CommitWorktrees::remove`]).
    Removed,
}

/// Why [`CommitWorktrees::acquire_wait`] gave no worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WaitError {
    /// The preparation failed with this reason (a new one was started).
    Failed(String),
    /// The session was removed.
    Removed,
}

struct Slot {
    session: SessionId,
    repo_path: PathBuf,
    path: PathBuf,
    /// Requests read, preparing and removing write.
    lock: Arc<RwLock<()>>,
    state: watch::Sender<SlotState>,
    /// Logical time of the last request ([`CommitWorktrees::tick`]).
    last_used: AtomicU64,
    /// The sha the worktree is actually checked out at (and the commit
    /// scope's servers restarted for), if known. Only written while the
    /// write lock is held; read anywhere.
    checked_out: Mutex<Option<Sha>>,
    /// Set once the slot left the map (evicted or removed): a queued
    /// preparation then does nothing.
    retired: AtomicBool,
    /// Whether the retirement's cleanup (servers stopped, worktree removed)
    /// has finished. Locked while it runs so it happens once.
    cleaned: tokio::sync::Mutex<bool>,
}

#[derive(Default)]
struct Slots {
    live: HashMap<SessionId, Arc<Slot>>,
    /// Slots that left `live` but whose cleanup may still be running (or
    /// queued): a new slot of the same session waits for them before it
    /// touches the same path.
    retiring: HashMap<SessionId, Vec<Arc<Slot>>>,
    /// Sessions [`CommitWorktrees::remove`] was called for. Session ids are
    /// not reused, so a tombstone stays: a request that raced the deletion
    /// (or one waiting when it happened) must not make a slot again, which
    /// nobody would remove.
    removed: std::collections::HashSet<SessionId>,
}

/// The commit worktrees of all sessions. See the module doc.
pub struct CommitWorktrees {
    max: usize,
    tick: AtomicU64,
    slots: Mutex<Slots>,
    /// How many times a preparation actually switched a worktree (tests).
    switches: AtomicU64,
}

impl Default for CommitWorktrees {
    /// The default limit, 1 (`max_commit_worktrees`).
    fn default() -> Self {
        CommitWorktrees::new(1)
    }
}

impl CommitWorktrees {
    /// `max` commit worktrees at a time (0 is read as 1).
    pub fn new(max: usize) -> Self {
        CommitWorktrees {
            max: max.max(1),
            tick: AtomicU64::new(0),
            slots: Mutex::new(Slots::default()),
            switches: AtomicU64::new(0),
        }
    }

    /// A request for `target`: the read guard when the worktree is prepared
    /// at `target.sha`; otherwise a preparation is started (unless one for
    /// the same sha is already running) and [`Acquired::Preparing`] comes
    /// back. After a failed preparation the reason is returned
    /// ([`Acquired::Failed`]) and the next one starts right away.
    ///
    /// Must be called inside a tokio runtime (the preparation is spawned).
    pub fn acquire(
        self: &Arc<Self>,
        lsp: &Arc<LspManager>,
        target: &CommitWorktreeTarget,
    ) -> Acquired {
        match self.acquire_core(lsp, target) {
            Core::Ready(guard) => Acquired::Ready(guard),
            // A preparation holds the write side for an instant between its
            // checkout and handing the worktree over.
            Core::Busy { receiver, .. } | Core::Preparing(receiver) => {
                Acquired::Preparing(receiver)
            }
            Core::Failed(reason) => Acquired::Failed(reason),
            Core::Removed => Acquired::Removed,
        }
    }

    fn acquire_core(
        self: &Arc<Self>,
        lsp: &Arc<LspManager>,
        target: &CommitWorktreeTarget,
    ) -> Core {
        let tick = self.tick.fetch_add(1, Ordering::Relaxed) + 1;
        let mut evicted: Vec<Arc<Slot>> = Vec::new();
        let mut created = false;
        let slot = {
            let mut slots = self.slots.lock().unwrap();
            if slots.removed.contains(&target.session) {
                return Core::Removed;
            }
            // ... unless the clone the request names is not there either: a
            // request that raced a relocation must not replace the slot made
            // for the current clone with one for the old path.
            if slots
                .live
                .get(&target.session)
                .is_some_and(|slot| slot.repo_path != target.repo_path)
                && !target.repo_path.exists()
            {
                return Core::Failed(format!(
                    "local clone not found: {}",
                    target.repo_path.display()
                ));
            }
            // A slot made for another clone (the repository was relocated,
            // docs/design.md §1 "clone の付け替え") leaves the map the way an
            // eviction does, and a new one is made for the current clone.
            // `remove` is not used: it would leave the session tombstoned.
            if slots
                .live
                .get(&target.session)
                .is_some_and(|slot| slot.repo_path != target.repo_path)
                && let Some(old) = slots.live.remove(&target.session)
            {
                old.retired.store(true, Ordering::SeqCst);
                slots
                    .retiring
                    .entry(target.session)
                    .or_default()
                    .push(Arc::clone(&old));
                evicted.push(old);
            }
            match slots.live.get(&target.session) {
                Some(slot) => Arc::clone(slot),
                None => {
                    // Over the limit: the least recently used slot goes
                    // out of the map right here (so the limit always
                    // holds); its servers and directory follow in the
                    // background.
                    if slots.live.len() >= self.max
                        && let Some(oldest) = slots
                            .live
                            .values()
                            .min_by_key(|slot| slot.last_used.load(Ordering::Relaxed))
                            .map(|slot| slot.session)
                        && let Some(old) = slots.live.remove(&oldest)
                    {
                        old.retired.store(true, Ordering::SeqCst);
                        slots
                            .retiring
                            .entry(oldest)
                            .or_default()
                            .push(Arc::clone(&old));
                        evicted.push(old);
                    }
                    let (state, _) = watch::channel(SlotState::Preparing(target.sha.clone()));
                    let slot = Arc::new(Slot {
                        session: target.session,
                        repo_path: target.repo_path.clone(),
                        path: target.path.clone(),
                        lock: Arc::new(RwLock::new(())),
                        state,
                        last_used: AtomicU64::new(tick),
                        checked_out: Mutex::new(None),
                        retired: AtomicBool::new(false),
                        cleaned: tokio::sync::Mutex::new(false),
                    });
                    slots.live.insert(target.session, Arc::clone(&slot));
                    created = true;
                    slot
                }
            }
        };
        slot.last_used.store(tick, Ordering::Relaxed);
        for old in evicted {
            let this = Arc::clone(self);
            let lsp = Arc::clone(lsp);
            tokio::spawn(async move { this.finish_retire(&lsp, &old).await });
        }
        if created {
            self.spawn_prepare(lsp, &slot, target.sha.clone());
            return Core::Preparing(slot.state.subscribe());
        }

        // One atomic look at the state, deciding what this request does.
        enum Action {
            Read,
            Wait,
            Start,
            Retry(String),
        }
        let mut action = Action::Wait;
        slot.state.send_if_modified(|state| {
            let (next, modified) = match state {
                SlotState::Ready(sha) if *sha == target.sha => (Action::Read, false),
                SlotState::Preparing(sha) if *sha == target.sha => (Action::Wait, false),
                SlotState::Failed(sha, reason) if *sha == target.sha => {
                    (Action::Retry(std::mem::take(reason)), true)
                }
                _ => (Action::Start, true),
            };
            if modified {
                *state = SlotState::Preparing(target.sha.clone());
            }
            action = next;
            modified
        });
        let receiver = slot.state.subscribe();
        match action {
            Action::Read => match Arc::clone(&slot.lock).try_read_owned() {
                Ok(guard) => Core::Ready(CommitWorktreeGuard {
                    _guard: guard,
                    path: slot.path.clone(),
                }),
                Err(_) => Core::Busy { slot, receiver },
            },
            Action::Wait => Core::Preparing(receiver),
            Action::Start => {
                self.spawn_prepare(lsp, &slot, target.sha.clone());
                Core::Preparing(receiver)
            }
            Action::Retry(reason) => {
                self.spawn_prepare(lsp, &slot, target.sha.clone());
                Core::Failed(reason)
            }
        }
    }

    /// [`CommitWorktrees::acquire`], waiting for a running preparation
    /// instead of reporting it (`source` does not answer 503). A failed
    /// preparation is the `Err` (a new one was started).
    pub async fn acquire_wait(
        self: &Arc<Self>,
        lsp: &Arc<LspManager>,
        target: &CommitWorktreeTarget,
    ) -> std::result::Result<CommitWorktreeGuard, WaitError> {
        loop {
            match self.acquire_core(lsp, target) {
                Core::Ready(guard) => return Ok(guard),
                Core::Failed(reason) => return Err(WaitError::Failed(reason)),
                Core::Removed => return Err(WaitError::Removed),
                Core::Busy { slot, .. } => {
                    // Prepared, but the write side is still held for an
                    // instant: queue for the read side instead of asking
                    // again in a loop.
                    let guard = Arc::clone(&slot.lock).read_owned().await;
                    // A slot taken out of the map meanwhile is not served.
                    if !slot.retired.load(Ordering::SeqCst)
                        && *slot.state.borrow() == SlotState::Ready(target.sha.clone())
                    {
                        return Ok(CommitWorktreeGuard {
                            _guard: guard,
                            path: slot.path.clone(),
                        });
                    }
                }
                Core::Preparing(mut receiver) => {
                    // The sender goes away when the slot is dropped
                    // (evicted); asking again then makes a new one.
                    let _ = receiver
                        .wait_for(|state| !matches!(state, SlotState::Preparing(_)))
                        .await;
                }
            }
        }
    }

    /// The sha `session`'s commit worktree is checked out at (and its
    /// commit-scope servers restarted for), if it has one — what
    /// `lsp/status?commit=` compares with to know whether the commit scope's
    /// servers belong to the commit asked about.
    pub fn checked_out(&self, session: SessionId) -> Option<Sha> {
        let slots = self.slots.lock().unwrap();
        let slot = slots.live.get(&session)?;
        slot.checked_out.lock().unwrap().clone()
    }

    /// Whether `session`'s slot is being prepared for `sha` — what
    /// `lsp/status?commit=` reports as `preparing`. Starts nothing.
    pub fn is_preparing(&self, session: SessionId, sha: &Sha) -> bool {
        let slots = self.slots.lock().unwrap();
        slots
            .live
            .get(&session)
            .is_some_and(|slot| *slot.state.borrow() == SlotState::Preparing(sha.clone()))
    }

    /// The state of `session`'s slot, if it has one. For tests and
    /// diagnostics.
    pub fn state(&self, session: SessionId) -> Option<SlotState> {
        let slots = self.slots.lock().unwrap();
        slots
            .live
            .get(&session)
            .map(|slot| slot.state.borrow().clone())
    }

    /// Removes `session`'s commit worktree: stops its commit-scope language
    /// servers and removes the directory (session deletion). Waits for the
    /// session's requests in flight, and for a removal an eviction already
    /// started.
    pub async fn remove(self: &Arc<Self>, lsp: &Arc<LspManager>, session: SessionId) {
        let slots = {
            let mut slots = self.slots.lock().unwrap();
            slots.removed.insert(session);
            if let Some(slot) = slots.live.remove(&session) {
                slot.retired.store(true, Ordering::SeqCst);
                slots.retiring.entry(session).or_default().push(slot);
            }
            slots.retiring.get(&session).cloned().unwrap_or_default()
        };
        for slot in slots {
            self.finish_retire(lsp, &slot).await;
        }
    }

    fn spawn_prepare(self: &Arc<Self>, lsp: &Arc<LspManager>, slot: &Arc<Slot>, sha: Sha) {
        let this = Arc::clone(self);
        let lsp = Arc::clone(lsp);
        let slot = Arc::clone(slot);
        tokio::spawn(async move { this.prepare(&lsp, &slot, sha).await });
    }

    /// Brings the slot's worktree to `sha`: create or `checkout -f --detach`,
    /// then restart the commit scope's language servers. Runs under the
    /// slot's write lock, so the session's requests in flight finish first;
    /// the state turns `Ready` before the lock is let go.
    async fn prepare(&self, lsp: &Arc<LspManager>, slot: &Arc<Slot>, sha: Sha) {
        let write = slot.lock.write().await;
        // Decided and collected under one lock: this slot is still wanted,
        // and the same session's earlier slots may still be removing the
        // very directory this one is about to create. This slot itself is
        // never among them: it holds its own write lock and would wait for
        // itself.
        let Some(earlier) = self.wanted_and_earlier(slot, &sha) else {
            // Evicted, removed (requests waiting on a removed slot see its
            // state channel close and ask again), or a newer request wants
            // another sha (its own preparation follows).
            return;
        };
        for old in earlier {
            self.finish_retire(lsp, &old).await;
        }
        // Retired while waiting (the wait can be long): nothing to prepare.
        if !self.still_wanted(slot, &sha) {
            return;
        }

        let result = if slot.checked_out.lock().unwrap().as_ref() == Some(&sha) {
            // Already there (a request for another sha came and went
            // meanwhile): no checkout, no restart.
            SlotState::Ready(sha.clone())
        } else {
            self.switches.fetch_add(1, Ordering::Relaxed);
            let (repo_path, path, wanted) =
                (slot.repo_path.clone(), slot.path.clone(), sha.clone());
            let outcome =
                tokio::task::spawn_blocking(move || prepare_blocking(&repo_path, &path, &wanted))
                    .await
                    .unwrap_or_else(|e| Err(crate::error::Error::Internal(format!("{e}"))));
            match outcome {
                Ok(()) => {
                    *slot.checked_out.lock().unwrap() = Some(sha.clone());
                    lsp.restart_scope(slot.session, LspScope::Commit).await;
                    SlotState::Ready(sha.clone())
                }
                Err(e) => {
                    // The worktree's content is unknown now.
                    *slot.checked_out.lock().unwrap() = None;
                    tracing::warn!(
                        session_id = slot.session.0,
                        sha = %sha,
                        error = %e,
                        "failed to prepare a commit worktree"
                    );
                    SlotState::Failed(sha.clone(), e.to_string())
                }
            }
        };
        // Only if nothing asked for another sha in the meantime.
        slot.state.send_if_modified(|state| {
            if *state == SlotState::Preparing(sha.clone()) {
                *state = result;
                true
            } else {
                false
            }
        });
        drop(write);
    }

    /// Whether a preparation of `slot` for `sha` still has a point: the slot
    /// is in the map and its state still asks for `sha`. `retired` is set
    /// under the `slots` mutex, so the check is made under it too.
    fn still_wanted(&self, slot: &Arc<Slot>, sha: &Sha) -> bool {
        self.wanted_and_earlier(slot, sha).is_some()
    }

    /// [`CommitWorktrees::still_wanted`] and, if so, the session's earlier
    /// slots (other than `slot`) whose cleanup may be running — one lock.
    fn wanted_and_earlier(&self, slot: &Arc<Slot>, sha: &Sha) -> Option<Vec<Arc<Slot>>> {
        let slots = self.slots.lock().unwrap();
        if slot.retired.load(Ordering::SeqCst)
            || *slot.state.borrow() != SlotState::Preparing(sha.clone())
        {
            return None;
        }
        Some(
            slots
                .retiring
                .get(&slot.session)
                .map(|list| {
                    list.iter()
                        .filter(|old| !Arc::ptr_eq(old, slot))
                        .cloned()
                        .collect()
                })
                .unwrap_or_default(),
        )
    }

    /// The cleanup of a slot that left the map: stop its commit-scope
    /// servers (and their per-session directories) and remove the worktree.
    /// Runs once however many callers ask.
    async fn finish_retire(&self, lsp: &Arc<LspManager>, slot: &Arc<Slot>) {
        let mut cleaned = slot.cleaned.lock().await;
        if *cleaned {
            return;
        }
        {
            // The session's requests and preparation in flight first.
            let _write = slot.lock.write().await;
            lsp.stop_scope(slot.session, LspScope::Commit).await;
            let (repo_path, path) = (slot.repo_path.clone(), slot.path.clone());
            let _ = tokio::task::spawn_blocking(move || {
                discard_worktree(Repo::open(&repo_path).ok().as_ref(), &path)
            })
            .await;
        }
        *cleaned = true;
        drop(cleaned);
        let mut slots = self.slots.lock().unwrap();
        if let Some(list) = slots.retiring.get_mut(&slot.session) {
            list.retain(|other| !Arc::ptr_eq(other, slot));
            if list.is_empty() {
                slots.retiring.remove(&slot.session);
            }
        }
    }
}

/// Creates the worktree at `path` for `sha`, or moves the existing one
/// there. A worktree that cannot be switched is discarded and made again.
/// A symbolic link at `path` is unlinked and nothing else (git is not run
/// through it).
fn prepare_blocking(repo_path: &Path, path: &Path, sha: &Sha) -> Result<()> {
    let repo = Repo::open(repo_path)?;
    let is_symlink = std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink());
    if !is_symlink && path.join(".git").exists() {
        match repo.worktree_checkout_detached_force(path, sha) {
            Ok(()) => return Ok(()),
            Err(e) => {
                tracing::warn!(
                    path = %path.display(),
                    error = %e,
                    "could not switch a commit worktree; recreating it"
                );
            }
        }
    }
    // A directory left without a usable registration (or the other way
    // around) would make `worktree add` fail.
    discard_worktree(Some(&repo), path);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    repo.worktree_add_detached(path, sha)
}

/// Removes the worktree directory at `path` and its registration, best
/// effort: `git worktree remove --force`, else the directory directly plus
/// the exact registration (never `git worktree prune`, which could drop an
/// unrelated worktree whose disk is unmounted, §21 "片付け"). A symbolic link
/// at `path` is only unlinked: git would follow it.
fn discard_worktree(repo: Option<&Repo>, path: &Path) {
    let meta = std::fs::symlink_metadata(path);
    if meta.as_ref().is_ok_and(|m| m.file_type().is_symlink()) {
        let _ = std::fs::remove_file(path);
        return;
    }
    if let Some(repo) = repo {
        let _ = repo.worktree_remove(path);
    }
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => {
            if let Err(e) = std::fs::remove_dir_all(path) {
                tracing::warn!(path = %path.display(), error = %e, "failed to remove a commit worktree directory");
            }
        }
        Ok(_) => {
            let _ = std::fs::remove_file(path);
        }
        Err(_) => {}
    }
    if let Some(repo) = repo {
        let _ = repo.remove_worktree_registration(path);
    }
}

/// Startup cleanup: removes every `<name_dir>/<digits>-commit` worktree (a
/// real directory, not a symlink) the previous run left — the in-memory
/// bookkeeping starts empty, and a cache that nothing tracks only keeps
/// using disk beyond the limit. `repo_path` is the clone they belong to,
/// `name_dir` is `<worktree root>/<repo name>`. Best effort.
pub fn remove_leftovers(repo_path: &Path, name_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(name_dir) else {
        return;
    };
    let repo = Repo::open(repo_path).ok();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(digits) = name.to_str().and_then(|n| n.strip_suffix("-commit")) else {
            continue;
        };
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        // `DirEntry::file_type` does not follow symlinks.
        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        discard_worktree(repo.as_ref(), &entry.path());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::time::Duration;

    use tempfile::TempDir;

    use crate::config::LspServerConfig;
    use crate::lsp::LspManagerConfig;
    use crate::test_util::{commit_all, init_repo, run, write_file};

    fn lsp_manager(max_servers: usize) -> Arc<LspManager> {
        lsp_manager_with_jdtls_root(
            max_servers,
            PathBuf::from("/tmp/does-not-need-to-exist/jdtls"),
        )
    }

    fn lsp_manager_with_jdtls_root(max_servers: usize, jdtls_root: PathBuf) -> Arc<LspManager> {
        let language = |command: &str| LspServerConfig {
            command: command.to_string(),
            args: Vec::new(),
            max_servers,
            enabled: true,
        };
        let unused = PathBuf::from("/tmp/does-not-need-to-exist");
        Arc::new(LspManager::new(LspManagerConfig {
            enabled: true,
            go: language("gopls"),
            typescript: language("tsc"),
            rust: language("rust-analyzer"),
            kotlin: language("kotlin-lsp"),
            swift: language("sourcekit-lsp"),
            java: language("jdtls"),
            csharp: language("roslyn-language-server"),
            python: language("ty"),
            cpp: language("clangd"),
            perl: language("perl-lsp"),
            cargo_target_root: unused.join("cargo-target"),
            kotlin_system_path_root: unused.join("kotlin-lsp"),
            swiftpm_scratch_root: unused.join("swiftpm-scratch"),
            jdtls_data_root: jdtls_root,
            roslyn_artifacts_root: unused.join("csharp"),
            clangd_data_root: unused.join("cpp"),
            xcode_data_root: unused.join("xcode"),
            lsp_orphans_root: unused.join("lsp-orphans"),
        }))
    }

    /// A repo with two commits that differ in `a.txt`; returns (repo dir,
    /// first sha, second sha).
    fn repo_with_two_commits() -> (TempDir, Sha, Sha) {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "one\n");
        commit_all(dir.path(), "one");
        let first = repo.rev_parse("HEAD").expect("first");
        write_file(dir.path(), "a.txt", "two\n");
        commit_all(dir.path(), "two");
        let second = repo.rev_parse("HEAD").expect("second");
        (dir, first, second)
    }

    fn target(session: i64, repo: &TempDir, root: &Path, sha: &Sha) -> CommitWorktreeTarget {
        CommitWorktreeTarget {
            session: SessionId(session),
            repo_path: repo.path().to_path_buf(),
            path: commit_worktree_path(root, "repo", SessionId(session)),
            sha: sha.clone(),
        }
    }

    /// Asks until the worktree is ready (the first answer is `Preparing`).
    async fn ready(
        worktrees: &Arc<CommitWorktrees>,
        lsp: &Arc<LspManager>,
        target: &CommitWorktreeTarget,
    ) -> CommitWorktreeGuard {
        tokio::time::timeout(Duration::from_secs(60), worktrees.acquire_wait(lsp, target))
            .await
            .expect("not timed out")
            .expect("prepared")
    }

    #[test]
    fn path_is_the_repo_directory_plus_session_id_and_commit_suffix() {
        assert_eq!(
            commit_worktree_path(Path::new("/w"), "repo", SessionId(12)),
            PathBuf::from("/w/repo/12-commit")
        );
    }

    #[tokio::test]
    async fn the_first_request_creates_the_worktree_and_a_later_sha_checks_it_out() {
        let (repo, first, second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));

        let t = target(1, &repo, root.path(), &first);
        // Nothing exists until a request comes.
        assert!(!t.path.exists());
        assert!(matches!(
            worktrees.acquire(&lsp, &t),
            Acquired::Preparing(_)
        ));
        let guard = ready(&worktrees, &lsp, &t).await;
        assert_eq!(
            std::fs::read_to_string(guard.path().join("a.txt")).expect("read"),
            "one\n"
        );
        drop(guard);
        assert_eq!(worktrees.state(SessionId(1)), Some(SlotState::Ready(first)));

        let t = target(1, &repo, root.path(), &second);
        let guard = ready(&worktrees, &lsp, &t).await;
        assert_eq!(
            std::fs::read_to_string(guard.path().join("a.txt")).expect("read"),
            "two\n"
        );
    }

    #[tokio::test]
    async fn a_slot_made_for_another_clone_is_replaced_by_one_for_the_current_clone() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        let t = target(1, &repo, root.path(), &first);
        drop(ready(&worktrees, &lsp, &t).await);

        // The repository was relocated to a fresh clone; the old one is gone.
        let parent = TempDir::new().expect("parent");
        run(
            parent.path(),
            &["clone", "-q", repo.path().to_str().expect("utf8"), "new"],
        );
        let new_clone = parent.path().join("new");
        std::fs::remove_dir_all(repo.path()).expect("remove the old clone");

        let moved = CommitWorktreeTarget {
            repo_path: new_clone.clone(),
            ..t.clone()
        };
        let guard = ready(&worktrees, &lsp, &moved).await;
        assert!(guard.path().join("a.txt").exists());
        drop(guard);
        let listed = Repo::open(&new_clone)
            .expect("open")
            .worktree_list()
            .expect("list");
        let canon = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        assert!(
            listed.iter().any(|e| canon(&e.path) == canon(&t.path)),
            "the new clone registers the commit worktree: {listed:?}"
        );
    }

    #[tokio::test]
    async fn a_request_naming_a_missing_clone_does_not_replace_the_slot() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        let t = target(1, &repo, root.path(), &first);
        drop(ready(&worktrees, &lsp, &t).await);

        let gone = CommitWorktreeTarget {
            repo_path: root.path().join("no-such-clone"),
            ..t.clone()
        };
        assert!(matches!(
            worktrees.acquire(&lsp, &gone),
            Acquired::Failed(_)
        ));
        // The slot for the real clone is still the live one.
        assert_eq!(
            worktrees.state(SessionId(1)),
            Some(SlotState::Ready(first.clone()))
        );
        assert!(matches!(worktrees.acquire(&lsp, &t), Acquired::Ready(_)));
    }

    #[tokio::test]
    async fn a_request_for_the_same_sha_does_not_start_another_preparation() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        let t = target(1, &repo, root.path(), &first);

        assert!(matches!(
            worktrees.acquire(&lsp, &t),
            Acquired::Preparing(_)
        ));
        assert!(worktrees.is_preparing(SessionId(1), &first));
        assert!(matches!(
            worktrees.acquire(&lsp, &t),
            Acquired::Preparing(_)
        ));
        drop(ready(&worktrees, &lsp, &t).await);
        assert!(!worktrees.is_preparing(SessionId(1), &first));
        assert!(matches!(worktrees.acquire(&lsp, &t), Acquired::Ready(_)));
    }

    #[tokio::test]
    async fn with_a_limit_of_one_the_second_session_removes_the_least_recently_used() {
        let (repo, first, second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));

        let one = target(1, &repo, root.path(), &first);
        drop(ready(&worktrees, &lsp, &one).await);
        assert!(one.path.exists());

        let two = target(2, &repo, root.path(), &second);
        drop(ready(&worktrees, &lsp, &two).await);
        assert!(two.path.exists());
        assert_eq!(worktrees.state(SessionId(1)), None);
        // The evicted one is removed in the background; wait for it.
        for _ in 0..200 {
            if !one.path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!one.path.exists(), "the evicted worktree is removed");
        let listing = repo
            .path()
            .join(".git/worktrees")
            .read_dir()
            .map(|d| d.count())
            .unwrap_or(0);
        assert_eq!(
            listing, 1,
            "only the second session's worktree is registered"
        );

        // Asking again for the first session makes room by removing the second.
        drop(ready(&worktrees, &lsp, &one).await);
        assert!(one.path.exists());
        assert_eq!(worktrees.state(SessionId(2)), None);
    }

    #[tokio::test]
    async fn a_limit_of_two_keeps_both_sessions_and_evicts_the_oldest_for_a_third() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(2)), lsp_manager(1));

        for session in [1, 2] {
            drop(
                ready(
                    &worktrees,
                    &lsp,
                    &target(session, &repo, root.path(), &first),
                )
                .await,
            );
        }
        // Session 1 is used again, so session 2 is now the oldest.
        drop(ready(&worktrees, &lsp, &target(1, &repo, root.path(), &first)).await);
        drop(ready(&worktrees, &lsp, &target(3, &repo, root.path(), &first)).await);
        assert!(worktrees.state(SessionId(1)).is_some());
        assert_eq!(worktrees.state(SessionId(2)), None);
        assert!(worktrees.state(SessionId(3)).is_some());
    }

    #[tokio::test]
    async fn a_zero_limit_is_read_as_one() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(0)), lsp_manager(1));
        drop(ready(&worktrees, &lsp, &target(1, &repo, root.path(), &first)).await);
        assert!(worktrees.state(SessionId(1)).is_some());
    }

    #[tokio::test]
    async fn remove_deletes_the_directory_and_the_registration() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        let t = target(1, &repo, root.path(), &first);
        drop(ready(&worktrees, &lsp, &t).await);

        worktrees.remove(&lsp, SessionId(1)).await;
        assert!(!t.path.exists());
        assert_eq!(worktrees.state(SessionId(1)), None);
        let registered = repo
            .path()
            .join(".git/worktrees")
            .read_dir()
            .map(|d| d.count())
            .unwrap_or(0);
        assert_eq!(registered, 0);
        // A session without a slot is fine.
        worktrees.remove(&lsp, SessionId(9)).await;
    }

    #[tokio::test]
    async fn a_failed_preparation_is_reported_once_and_tried_again() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        // A sha the repository does not have.
        let missing: Sha = "1".repeat(40).parse().expect("sha");
        let t = target(1, &repo, root.path(), &missing);

        assert!(matches!(
            worktrees.acquire(&lsp, &t),
            Acquired::Preparing(_)
        ));
        let reason = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if let Some(SlotState::Failed(_, reason)) = worktrees.state(SessionId(1)) {
                    break reason;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("failed in time");
        assert!(!reason.is_empty());
        // The next request carries the reason and starts over ...
        assert!(matches!(worktrees.acquire(&lsp, &t), Acquired::Failed(r) if r == reason));
        // ... and a valid sha then works.
        let good = target(1, &repo, root.path(), &first);
        drop(ready(&worktrees, &lsp, &good).await);
    }

    #[tokio::test]
    async fn a_request_for_another_sha_waits_for_the_readers_in_flight() {
        let (repo, first, second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        let on_first = target(1, &repo, root.path(), &first);
        let guard = ready(&worktrees, &lsp, &on_first).await;

        let on_second = target(1, &repo, root.path(), &second);
        assert!(matches!(
            worktrees.acquire(&lsp, &on_second),
            Acquired::Preparing(_)
        ));
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(
            std::fs::read_to_string(guard.path().join("a.txt")).expect("read"),
            "one\n",
            "not switched while a request still reads"
        );
        drop(guard);
        let guard = ready(&worktrees, &lsp, &on_second).await;
        assert_eq!(
            std::fs::read_to_string(guard.path().join("a.txt")).expect("read"),
            "two\n"
        );
    }

    #[tokio::test]
    async fn switching_away_and_back_does_not_check_out_again() {
        let (repo, first, second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        let on_first = target(1, &repo, root.path(), &first);
        let guard = ready(&worktrees, &lsp, &on_first).await;
        assert_eq!(worktrees.switches.load(Ordering::Relaxed), 1);

        // x -> y -> x while the reader holds the worktree.
        let on_second = target(1, &repo, root.path(), &second);
        assert!(matches!(
            worktrees.acquire(&lsp, &on_second),
            Acquired::Preparing(_)
        ));
        assert!(matches!(
            worktrees.acquire(&lsp, &on_first),
            Acquired::Preparing(_)
        ));
        drop(guard);
        drop(ready(&worktrees, &lsp, &on_first).await);
        // Let the superseded preparations run out.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(worktrees.switches.load(Ordering::Relaxed), 1);
        assert_eq!(worktrees.checked_out(SessionId(1)), Some(first));
    }

    #[tokio::test]
    async fn another_shas_failure_is_not_the_answer_for_this_sha() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        let missing: Sha = "1".repeat(40).parse().expect("sha");
        let bad = target(1, &repo, root.path(), &missing);
        assert!(matches!(
            worktrees.acquire(&lsp, &bad),
            Acquired::Preparing(_)
        ));
        tokio::time::timeout(Duration::from_secs(30), async {
            while !matches!(worktrees.state(SessionId(1)), Some(SlotState::Failed(..))) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("failed in time");

        let good = target(1, &repo, root.path(), &first);
        assert!(
            matches!(worktrees.acquire(&lsp, &good), Acquired::Preparing(_)),
            "a different sha is a new preparation, not the old reason"
        );
        drop(ready(&worktrees, &lsp, &good).await);
    }

    #[tokio::test]
    async fn removing_a_slot_that_is_still_preparing_finishes() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        let t = target(1, &repo, root.path(), &first);
        assert!(matches!(
            worktrees.acquire(&lsp, &t),
            Acquired::Preparing(_)
        ));
        tokio::time::timeout(
            Duration::from_secs(30),
            worktrees.remove(&lsp, SessionId(1)),
        )
        .await
        .expect("remove does not hang");
        // The queued preparation must not bring the directory back.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!t.path.exists());
        assert_eq!(worktrees.state(SessionId(1)), None);
    }

    /// Evicting a session and asking for it again at once: the evicted
    /// slot's own preparation may still be queued, and the new slot waits
    /// for the old one's cleanup (a slot never waits for itself).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_eviction_overlapping_the_recreation_of_the_same_session_finishes() {
        let (repo, first, second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        for _ in 0..20 {
            let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
            let one = target(1, &repo, root.path(), &first);
            let two = target(2, &repo, root.path(), &second);
            // Nothing is awaited between the requests: session 1's slot is
            // evicted while its preparation is queued, then comes back.
            assert!(matches!(
                worktrees.acquire(&lsp, &one),
                Acquired::Preparing(_)
            ));
            assert!(matches!(
                worktrees.acquire(&lsp, &two),
                Acquired::Preparing(_)
            ));
            assert!(matches!(
                worktrees.acquire(&lsp, &one),
                Acquired::Preparing(_)
            ));
            let guard = ready(&worktrees, &lsp, &one).await;
            assert!(guard.path().join("a.txt").exists());
            drop(guard);
            worktrees.remove(&lsp, SessionId(1)).await;
            worktrees.remove(&lsp, SessionId(2)).await;
            assert!(!one.path.exists() && !two.path.exists());
        }
    }

    /// The write side is held (a switch to another sha is waiting for the
    /// reader), and a second request for the sha that IS ready queues for the
    /// read side instead of asking again in a loop.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn acquire_wait_queues_for_the_read_side_of_a_busy_slot() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        let t = target(1, &repo, root.path(), &first);
        drop(ready(&worktrees, &lsp, &t).await);
        // Hold the write side by hand: the state says Ready, the lock says busy.
        let slot = Arc::clone(
            worktrees
                .slots
                .lock()
                .unwrap()
                .live
                .get(&SessionId(1))
                .unwrap(),
        );
        let write = slot.lock.write().await;
        let waiting = {
            let (worktrees, lsp, t) = (Arc::clone(&worktrees), Arc::clone(&lsp), t.clone());
            tokio::spawn(async move {
                worktrees
                    .acquire_wait(&lsp, &t)
                    .await
                    .map(|g| g.path().to_path_buf())
            })
        };
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!waiting.is_finished(), "waits for the write side");
        drop(write);
        let path = tokio::time::timeout(Duration::from_secs(10), waiting)
            .await
            .expect("finished")
            .expect("joined")
            .expect("granted");
        assert_eq!(path, t.path);
    }

    /// A session removed while a request waits for its worktree: the wait
    /// ends with `Removed`, and no slot (nor directory) is made again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_removal_during_acquire_wait_ends_it_and_nothing_is_recreated() {
        let (repo, first, second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        let on_first = target(1, &repo, root.path(), &first);
        let guard = ready(&worktrees, &lsp, &on_first).await;

        // The wait is for another sha, held back by the reader above.
        let on_second = target(1, &repo, root.path(), &second);
        let waiting = {
            let (worktrees, lsp, t) = (Arc::clone(&worktrees), Arc::clone(&lsp), on_second.clone());
            tokio::spawn(async move { worktrees.acquire_wait(&lsp, &t).await.map(|_| ()) })
        };
        tokio::time::sleep(Duration::from_millis(200)).await;
        let removing = {
            let (worktrees, lsp) = (Arc::clone(&worktrees), Arc::clone(&lsp));
            tokio::spawn(async move { worktrees.remove(&lsp, SessionId(1)).await })
        };
        tokio::time::sleep(Duration::from_millis(100)).await;
        drop(guard);
        let result = tokio::time::timeout(Duration::from_secs(10), waiting)
            .await
            .expect("the wait ends")
            .expect("joined");
        assert_eq!(result, Err(WaitError::Removed));
        tokio::time::timeout(Duration::from_secs(10), removing)
            .await
            .expect("remove ends")
            .expect("joined");
        assert_eq!(worktrees.state(SessionId(1)), None);
        assert!(!on_first.path.exists());
        assert!(matches!(
            worktrees.acquire(&lsp, &on_first),
            Acquired::Removed
        ));
        assert!(!on_first.path.exists());
    }

    #[tokio::test]
    async fn eviction_stops_the_commit_scope_and_removes_its_directories() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let jdtls = root.path().join("jdtls");
        let (worktrees, lsp) = (
            Arc::new(CommitWorktrees::new(1)),
            lsp_manager_with_jdtls_root(4, jdtls.clone()),
        );
        let one = target(1, &repo, root.path(), &first);
        drop(ready(&worktrees, &lsp, &one).await);
        let server = lsp
            .get(
                SessionId(1),
                LspScope::Commit,
                &one.path,
                crate::lsp::LspLanguage::Go,
                crate::model::RepoId(1),
            )
            .await;
        let head = lsp
            .get(
                SessionId(1),
                LspScope::Head,
                &one.path,
                crate::lsp::LspLanguage::Go,
                crate::model::RepoId(1),
            )
            .await;
        std::fs::create_dir_all(jdtls.join("1-commit")).expect("commit data");
        std::fs::create_dir_all(jdtls.join("1")).expect("head data");

        // Session 2 takes the only place.
        let two = target(2, &repo, root.path(), &first);
        drop(ready(&worktrees, &lsp, &two).await);
        for _ in 0..200 {
            if !jdtls.join("1-commit").exists() && !one.path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!jdtls.join("1-commit").exists());
        assert!(jdtls.join("1").exists(), "the head scope's data stays");
        let again = lsp
            .get(
                SessionId(1),
                LspScope::Commit,
                &one.path,
                crate::lsp::LspLanguage::Go,
                crate::model::RepoId(1),
            )
            .await;
        assert!(
            !Arc::ptr_eq(&server, &again),
            "the commit scope was stopped"
        );
        let head_again = lsp
            .get(
                SessionId(1),
                LspScope::Head,
                &one.path,
                crate::lsp::LspLanguage::Go,
                crate::model::RepoId(1),
            )
            .await;
        assert!(Arc::ptr_eq(&head, &head_again));
    }

    /// A pull request's hooks must not run when its commit is checked out, in
    /// either of two forms. With `in_tree`, `core.hooksPath` is relative
    /// (`.hooks`) and the hook is `.hooks/post-checkout` of the caller's
    /// working tree; the second preparation (a forced checkout of the second
    /// commit in the existing worktree) is where a hook inside the new
    /// worktree's own tree would matter. Without it, the hook is in the
    /// repository's common hooks directory. A control run of plain
    /// `git worktree add` (no `-c core.hooksPath`) shows that the hook does run
    /// without the fix.
    #[cfg(unix)]
    #[tokio::test]
    async fn hooks_do_not_run_when_preparing() {
        use std::os::unix::fs::PermissionsExt;
        for in_tree in [true, false] {
            let (dir, repo) = init_repo();
            let marker = dir.path().join("hook-ran");
            let script = format!("#!/bin/sh\ntouch '{}'\n", marker.display());
            write_file(dir.path(), "a.txt", "one\n");
            if in_tree {
                run(dir.path(), &["config", "core.hooksPath", ".hooks"]);
                write_file(dir.path(), ".hooks/post-checkout", &script);
                std::fs::set_permissions(
                    dir.path().join(".hooks/post-checkout"),
                    std::fs::Permissions::from_mode(0o755),
                )
                .expect("chmod");
            }
            commit_all(dir.path(), "one");
            let first = repo.rev_parse("HEAD").expect("first");
            write_file(dir.path(), "a.txt", "two\n");
            commit_all(dir.path(), "two");
            let second = repo.rev_parse("HEAD").expect("second");
            if !in_tree {
                // `init_repo` points `core.hooksPath` at nothing; point it
                // at the common hooks directory, as a stock repository is.
                let hooks = dir.path().join(".git/hooks");
                run(
                    dir.path(),
                    &["config", "core.hooksPath", hooks.to_str().unwrap()],
                );
                let hook = hooks.join("post-checkout");
                std::fs::create_dir_all(hook.parent().unwrap()).expect("hooks dir");
                std::fs::write(&hook, &script).expect("hook");
                std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755))
                    .expect("chmod");
            }

            // Control: a plain `git worktree add` runs the hook. If it does
            // not here, this test would prove nothing.
            let control = TempDir::new().expect("control");
            run(
                dir.path(),
                &[
                    "worktree",
                    "add",
                    "--detach",
                    control.path().join("wt").to_str().unwrap(),
                    first.as_ref(),
                ],
            );
            assert!(
                marker.exists(),
                "the control must run the hook (in_tree = {in_tree})"
            );
            std::fs::remove_file(&marker).expect("reset marker");

            let root = TempDir::new().expect("root");
            let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
            drop(ready(&worktrees, &lsp, &target(1, &dir, root.path(), &first)).await);
            drop(ready(&worktrees, &lsp, &target(1, &dir, root.path(), &second)).await);
            assert!(
                !marker.exists(),
                "post-checkout must not run (in_tree = {in_tree})"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_at_the_path_is_unlinked_and_git_is_not_run_through_it() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let outside = TempDir::new().expect("outside");
        std::fs::write(outside.path().join("keep.txt"), "keep").expect("file");
        let t = target(1, &repo, root.path(), &first);
        std::fs::create_dir_all(t.path.parent().unwrap()).expect("mkdir");
        std::os::unix::fs::symlink(outside.path(), &t.path).expect("symlink");

        prepare_blocking(&t.repo_path, &t.path, &first).expect("prepared");
        assert!(
            !std::fs::symlink_metadata(&t.path)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert!(t.path.join("a.txt").exists());
        assert!(
            outside.path().join("keep.txt").exists(),
            "the target is untouched"
        );

        // And discarding a symlink only unlinks it.
        std::fs::remove_dir_all(&t.path).expect("rm");
        std::os::unix::fs::symlink(outside.path(), &t.path).expect("symlink");
        discard_worktree(Repo::open(&t.repo_path).ok().as_ref(), &t.path);
        assert!(!t.path.exists());
        assert!(outside.path().join("keep.txt").exists());
    }

    #[tokio::test]
    async fn a_leftover_directory_without_a_registration_is_replaced() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let (worktrees, lsp) = (Arc::new(CommitWorktrees::new(1)), lsp_manager(1));
        let t = target(1, &repo, root.path(), &first);
        std::fs::create_dir_all(t.path.join("stale")).expect("leftover");

        let guard = ready(&worktrees, &lsp, &t).await;
        assert!(guard.path().join("a.txt").exists());
        assert!(!guard.path().join("stale").exists());
    }

    #[test]
    fn leftovers_removes_only_digit_commit_directories() {
        let (repo, first, _second) = repo_with_two_commits();
        let root = TempDir::new().expect("root");
        let name_dir = root.path().join("repo");
        let repo_handle = Repo::open(repo.path()).expect("open");
        for session in [1, 20] {
            let path = commit_worktree_path(root.path(), "repo", SessionId(session));
            std::fs::create_dir_all(&name_dir).expect("mkdir");
            repo_handle
                .worktree_add_detached(&path, &first)
                .expect("add");
        }
        // Not ours to remove: a managed session worktree, other names, a
        // file, and a symlink with a matching name.
        let managed = name_dir.join("7");
        repo_handle
            .worktree_add_detached(&managed, &first)
            .expect("add managed");
        std::fs::create_dir_all(name_dir.join("x-commit")).expect("x-commit");
        std::fs::create_dir_all(name_dir.join("-commit")).expect("bare");
        std::fs::create_dir_all(name_dir.join("3-commit-old")).expect("old");
        std::fs::write(name_dir.join("4-commit"), "file").expect("file");
        let target_dir = root.path().join("elsewhere");
        std::fs::create_dir_all(&target_dir).expect("elsewhere");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target_dir, name_dir.join("5-commit")).expect("symlink");

        remove_leftovers(repo.path(), &name_dir);

        assert!(!name_dir.join("1-commit").exists());
        assert!(!name_dir.join("20-commit").exists());
        assert!(managed.exists());
        assert!(name_dir.join("x-commit").exists());
        assert!(name_dir.join("-commit").exists());
        assert!(name_dir.join("3-commit-old").exists());
        assert!(name_dir.join("4-commit").exists());
        #[cfg(unix)]
        {
            assert!(name_dir.join("5-commit").exists());
            assert!(target_dir.exists());
        }
        let list = std::process::Command::new("git")
            .args(["worktree", "list", "--porcelain"])
            .current_dir(repo.path())
            .output()
            .expect("git");
        let list = String::from_utf8_lossy(&list.stdout);
        assert!(!list.contains("-commit"), "registrations are gone: {list}");
        assert!(list.contains("/7\n"), "the managed one stays: {list}");
        run(repo.path(), &["status", "--short"]);
    }

    #[test]
    fn leftovers_in_a_missing_directory_is_a_no_op() {
        let (repo, _first, _second) = repo_with_two_commits();
        remove_leftovers(repo.path(), Path::new("/definitely/not/here"));
    }
}
