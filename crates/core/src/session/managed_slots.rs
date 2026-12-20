//! The per-repository pool of managed head worktrees (docs/design.md §42).
//!
//! A managed session no longer owns a worktree from its creation: it is
//! handed one of the repository's `max_managed_worktrees` slots
//! (`<root>/<repo name>/slot-<n>`) when it is opened
//! ([`SessionService::assign_managed_worktree`]), taking it from the session
//! that was opened longest ago when none is free and none can be added. A
//! slot whose owner has uncommitted work or a running command is never taken
//! (§42 "固定"). Lock order: the repository's assignment lock, then a session
//! lock; nothing that holds a session lock takes the repository's.

use super::*;

/// Milliseconds spent in each step of [`SessionService::prepare_slot_directory`]
/// (docs/design.md §50); a step that did not run stays 0.
#[derive(Debug, Default)]
struct SlotTimings {
    clean_ms: u64,
    checkout_ms: u64,
    worktree_add_ms: u64,
}

/// Told by [`SessionService`] about a managed session's pool slot (docs/design.md
/// §42), installed by the server with
/// [`SessionService::set_managed_slot_hook`]. Called from the synchronous
/// assignment code (which the server runs on a blocking thread), with the
/// repository's assignment lock held ([`ManagedSlotHook::in_use`] also under
/// the owner's session lock), so an implementation must neither block for
/// long nor call back into the service for assignments. With no hook installed (tests, the CLI) `in_use` is false and
/// `release` does nothing.
pub trait ManagedSlotHook: Send + Sync {
    /// Whether the server holds `session`'s worktree in use: a command in the
    /// terminal's foreground, or a setup script running (§42 "固定").
    fn in_use(&self, session: SessionId) -> bool;

    /// `session` lost its slot (its stored record has no path any more;
    /// `session` is the record as it was, still carrying the old one): stop its Head-scope language
    /// servers, its setup script, and its terminal (discarding the output).
    /// Called without the session's lock, after the record was written.
    fn release(&self, session: &SessionRecord);
}

/// How many slots an assignment gives up on before it fails.
const MAX_SLOT_ATTEMPTS: usize = 3;

/// Why a slot could not be made ready for its new owner (docs/design.md §42
/// "枠の準備の失敗").
enum SlotFailure {
    /// The directory's previous contents could not be removed: the slot is
    /// left out of this assignment and another is tried.
    Slot(Error),
    /// Anything else (the parent directory, `git worktree add`, the checkout,
    /// the store): not the slot's fault, so the assignment fails with it.
    Other(Error),
}

impl From<Error> for SlotFailure {
    fn from(e: Error) -> Self {
        SlotFailure::Other(e)
    }
}

/// What taking a slot from its owner came to.
enum Eviction {
    /// The slot is free now.
    Done,
    /// The owner's worktree is pinned: leave it.
    Pinned,
    /// The slot is not the owner's any more: look at the pool again.
    Changed,
}

/// Clears a session's assigning mark when dropped (a panic included), if this
/// assignment is the one that owns it: of several calls for one session, the
/// one that finishes first must not clear the mark of one still running.
pub(super) struct AssigningMark<'a> {
    service: &'a SessionService,
    id: SessionId,
    pub(super) owned: bool,
    /// The mark was the one [`SessionService::begin_managed_assignment`] set
    /// (a reader opened the session), taken over.
    pub(super) from_begin: bool,
}

impl<'a> AssigningMark<'a> {
    /// Takes the mark: sets it, or takes over the one
    /// [`SessionService::begin_managed_assignment`] began. Not owned when
    /// another call is already running for the session.
    pub(super) fn take(service: &'a SessionService, id: SessionId) -> Self {
        let mut marks = service.assigning.lock().unwrap_or_else(|e| e.into_inner());
        let before = marks.insert(id, true);
        AssigningMark {
            service,
            id,
            owned: before != Some(true),
            from_begin: before == Some(false),
        }
    }
}

impl Drop for AssigningMark<'_> {
    fn drop(&mut self) {
        if self.owned {
            self.service
                .assigning
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&self.id);
        }
    }
}

impl SessionService {
    /// Installs (or removes) the hook told about the pool's slots
    /// ([`ManagedSlotHook`]).
    pub fn set_managed_slot_hook(&self, hook: Option<Arc<dyn ManagedSlotHook>>) {
        *self.slot_hook.lock().unwrap_or_else(|e| e.into_inner()) = hook;
    }

    /// The installed [`ManagedSlotHook`].
    pub fn managed_slot_hook(&self) -> Option<Arc<dyn ManagedSlotHook>> {
        self.slot_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// The directory of the slot-`slot`-numbered candidate of `repo`:
    /// `<effective worktree root>/<repo name>/slot-<slot>`. A new slot takes
    /// the first such path nothing uses, which need not carry the slot's own
    /// number, and keeps it ([`ManagedSlot::path`]).
    pub fn managed_slot_path(&self, repo: &RepoRecord, slot: u32) -> PathBuf {
        self.effective_worktree_root(repo)
            .join(&repo.name)
            .join(format!("slot-{slot}"))
    }

    /// How many slots `repo` keeps: its own setting, else the config's
    /// `max_managed_worktrees`; at least 1 (docs/design.md §42 "上限と設定").
    pub fn effective_max_managed_worktrees(&self, repo: &RepoRecord) -> Result<usize> {
        let own = self.store.get_repo_settings(repo.id)?.max_managed_worktrees;
        Ok(own
            .map_or(self.config.max_managed_worktrees, |n| n as usize)
            .max(1))
    }

    /// A file of the session's head for the `source` route, read from git:
    /// what its worktree would hold, for a session that has none yet
    /// (docs/design.md §42; a session without a slot has no uncommitted edits
    /// to show).
    pub fn read_head_source(
        &self,
        id: SessionId,
        path: &str,
        max_bytes: u64,
    ) -> Result<crate::refs::SourceFile> {
        let session = self.get_session(id)?;
        let repo = self.get_repo(session.repo_id)?;
        let git_repo = open_registered_clone(&repo.path)?;
        crate::refs::read_source_at(&git_repo, &session.head_sha, path, max_bytes)
    }

    /// [`SessionService::read_head_source`] without the outline
    /// ([`crate::refs::read_source_text_at`]), for `token-kind`.
    pub fn read_head_source_text(
        &self,
        id: SessionId,
        path: &str,
        max_bytes: u64,
    ) -> Result<crate::refs::SourceFile> {
        let session = self.get_session(id)?;
        let repo = self.get_repo(session.repo_id)?;
        let git_repo = open_registered_clone(&repo.path)?;
        crate::refs::read_source_text_at(&git_repo, &session.head_sha, path, max_bytes)
    }

    /// A file of commit `sha` (already checked against the session's list)
    /// read from git without the outline, for `token-kind`: no commit
    /// worktree is needed.
    pub fn read_commit_source_text(
        &self,
        id: SessionId,
        sha: &crate::git::Sha,
        path: &str,
        max_bytes: u64,
    ) -> Result<crate::refs::SourceFile> {
        let session = self.get_session(id)?;
        let repo = self.get_repo(session.repo_id)?;
        let git_repo = open_registered_clone(&repo.path)?;
        crate::refs::read_source_text_at(&git_repo, sha, path, max_bytes)
    }

    /// Whether `id`'s worktree is being assigned right now (the
    /// [`WorktreeStatus::Preparing`] state).
    pub fn is_assigning(&self, id: SessionId) -> bool {
        self.assigning
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(&id)
    }

    /// Marks `id` as assigning and returns true when it is a managed session
    /// without a slot that is not being assigned already; the caller then runs
    /// [`SessionService::assign_managed_worktree`] (on a blocking thread),
    /// which clears the mark. False for anything else: nothing to do.
    /// [`Error::NotFound`] for a session that does not exist.
    pub fn begin_managed_assignment(&self, id: SessionId) -> Result<bool> {
        let session = self.get_session(id)?;
        if session.worktree_mode != WorktreeMode::Managed
            || !session.worktree_path.as_os_str().is_empty()
        {
            return Ok(false);
        }
        let mut marks = self.assigning.lock().unwrap_or_else(|e| e.into_inner());
        if marks.contains_key(&id) {
            return Ok(false);
        }
        marks.insert(id, false);
        Ok(true)
    }

    /// Gives a managed session without a slot one of its repository's slots
    /// (docs/design.md §42 "割り当て"), taking it from the least recently
    /// opened unpinned owner when the pool is full. Does nothing for a session
    /// that is gone, not managed, or has a slot already. Always clears the
    /// assigning mark when it ends ([`SessionService::begin_managed_assignment`]
    /// sets it; called without that, it sets the mark itself).
    ///
    /// Slow (it cleans and checks out a whole worktree): the server calls it
    /// on a blocking thread. Assignments within one repository run one after
    /// another. A failure leaves the slot free and the session without one.
    pub fn assign_managed_worktree(&self, id: SessionId) -> Result<()> {
        let _mark = AssigningMark::take(self, id);
        let Some(session) = self.store.get_session(id)? else {
            return Ok(());
        };
        if session.worktree_mode != WorktreeMode::Managed {
            return Ok(());
        }
        let lock = self.repo_assign_lock(session.repo_id);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        self.assign_locked(id, true).map(|_| ())
    }

    /// Gives a managed session without a slot one of its repository's slots
    /// only when that takes nothing from anyone (docs/design.md §42 「割り当て」
    /// の例外, §45 「作り方」): a free slot exists, or the pool holds fewer
    /// slots than its limit. No slot is taken from an owner and the limit is
    /// not exceeded; otherwise nothing is done. Returns whether a slot was
    /// handed over.
    ///
    /// The decision is made under the repository's assignment lock together
    /// with the hand-over, so a session opened at the same time cannot make
    /// this take a slot it needed. A session that is being assigned already
    /// (the reader opened it, [`SessionService::begin_managed_assignment`]) is
    /// left to that assignment, and the assigning mark is set only once a slot
    /// is certain, so such an opening is never answered "no worktree" by this.
    /// Neither `last_opened_at` nor any language server is touched. Slow, like
    /// [`SessionService::assign_managed_worktree`]: run it on a blocking thread.
    pub fn assign_managed_worktree_if_free(&self, id: SessionId) -> Result<bool> {
        let Some(session) = self.store.get_session(id)? else {
            return Ok(false);
        };
        if session.worktree_mode != WorktreeMode::Managed {
            return Ok(false);
        }
        let lock = self.repo_assign_lock(session.repo_id);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.is_assigning(id) {
            return Ok(false);
        }
        let Some(session) = self.store.get_session(id)? else {
            return Ok(false);
        };
        if !session.worktree_path.as_os_str().is_empty() {
            return Ok(false);
        }
        let repo = self.get_repo(session.repo_id)?;
        let max = self.effective_max_managed_worktrees(&repo)?;
        let slots = self.store.list_managed_slots(repo.id)?;
        if slots.len() >= max && slots.iter().all(|s| s.session_id.is_some()) {
            return Ok(false);
        }
        let mark = AssigningMark::take(self, id);
        if !mark.owned {
            // Another assignment is running for it already.
            return Ok(false);
        }
        // A reader opened the session between the look above and the mark:
        // their opening is answered by this assignment, so it is theirs,
        // slot taken from the oldest owner if need be (§42 「割り当て」).
        self.assign_locked(id, mark.from_begin)
    }

    /// The lock of `repo_id`'s assignments (a poisoned one is recovered, like
    /// a session lock).
    fn repo_assign_lock(&self, repo_id: RepoId) -> Arc<Mutex<()>> {
        let mut locks = self
            .repo_assign_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        locks.entry(repo_id).or_default().clone()
    }

    /// [`SessionService::assign_managed_worktree`] under the repository's lock.
    /// `evict: false` is [`SessionService::assign_managed_worktree_if_free`]'s:
    /// a slot is never taken from an owner nor added over the limit, and when
    /// none is left that way nothing is handed over. Returns whether a slot
    /// was handed over (`false` for a session that is gone or has one already).
    fn assign_locked(&self, id: SessionId, evict: bool) -> Result<bool> {
        let Some(session) = self.store.get_session(id)? else {
            return Ok(false);
        };
        if session.worktree_mode != WorktreeMode::Managed
            || !session.worktree_path.as_os_str().is_empty()
        {
            return Ok(false);
        }
        let repo = self.get_repo(session.repo_id)?;
        let git_repo = open_registered_clone(&repo.path)?;
        let max = self.effective_max_managed_worktrees(&repo)?;
        if let Err(e) = self.trim_free_slots(&repo, max) {
            // Tidying must not stop the assignment that triggered it.
            tracing::warn!(repo = repo.id.0, error = %e, "could not trim the free managed worktree slots");
        }
        // A slot whose directory cannot be used is given up and another is
        // tried (§42 "枠の準備の失敗"): one with something else in it that is
        // not ours to remove loses its row; one whose old contents cannot be
        // removed is left out of this assignment only.
        let mut excluded: HashSet<u32> = HashSet::new();
        let mut last = None;
        for _ in 0..MAX_SLOT_ATTEMPTS {
            let Some(slot) = self.pick_slot(&repo, &git_repo, max, &excluded, evict)? else {
                // Only without `evict`: nothing left to take. An earlier
                // slot's failure is the reason when there was one.
                return last.map_or(Ok(false), Err);
            };
            match self.hand_over_slot(&repo, &git_repo, &slot, id) {
                Ok(()) => return Ok(true),
                Err(SlotFailure::Other(Error::WorktreeExists(path))) => {
                    tracing::warn!(
                        repo = repo.id.0,
                        slot = slot.slot,
                        path = %path.display(),
                        "giving up a managed worktree slot whose directory is not ours to remove"
                    );
                    self.store.delete_managed_slot(repo.id, slot.slot)?;
                    last = Some(Error::WorktreeExists(path));
                }
                Err(SlotFailure::Slot(e)) => {
                    tracing::warn!(
                        repo = repo.id.0,
                        slot = slot.slot,
                        path = %slot.path.display(),
                        error = %e,
                        "could not clear a managed worktree slot's directory; trying another slot"
                    );
                    excluded.insert(slot.slot);
                    last = Some(e);
                }
                Err(SlotFailure::Other(e)) => return Err(e),
            }
        }
        // `MAX_SLOT_ATTEMPTS >= 1` and every round that gets here set `last`,
        // so the fallback is not reached; it only keeps this from panicking.
        Err(last.unwrap_or_else(|| {
            Error::Internal("no usable managed worktree slot directory".to_string())
        }))
    }

    /// Removes the highest-numbered free slots while there are more slots than
    /// `max` (the limit was lowered; docs/design.md §42 "上限と設定"). A held
    /// slot is never removed; a free one whose directory cannot be removed is
    /// logged and skipped, so the healthy free slots below it are still trimmed.
    fn trim_free_slots(&self, repo: &RepoRecord, max: usize) -> Result<()> {
        let mut skipped: HashSet<u32> = HashSet::new();
        loop {
            let slots = self.store.list_managed_slots(repo.id)?;
            if slots.len() <= max {
                return Ok(());
            }
            let Some(free) = slots
                .iter()
                .rev()
                .find(|s| s.session_id.is_none() && !skipped.contains(&s.slot))
            else {
                return Ok(());
            };
            match self.remove_managed_worktree(repo, &free.path, ManagedLeaf::Slot) {
                Ok(()) => self.store.delete_managed_slot(repo.id, free.slot)?,
                Err(e) => {
                    tracing::warn!(
                        repo = repo.id.0,
                        slot = free.slot,
                        error = %e,
                        "could not remove a free managed worktree slot while trimming; keeping it"
                    );
                    skipped.insert(free.slot);
                }
            }
        }
    }

    /// The slot for a new owner: the lowest-numbered free one, else a new one
    /// below `max`, else one taken from the least recently opened owner that
    /// is not pinned, else (all pinned, or only left-out slots remain) a new
    /// one over the limit. A slot in `excluded` (one this assignment could not
    /// clear) is not picked as free, but still counts toward `max`: its
    /// contents stay on the disk. Without `evict` only the first two are
    /// taken; `None` when neither is left (nothing is taken from an owner,
    /// nothing is added over the limit).
    fn pick_slot(
        &self,
        repo: &RepoRecord,
        git_repo: &Repo,
        max: usize,
        excluded: &HashSet<u32>,
        evict: bool,
    ) -> Result<Option<ManagedSlot>> {
        loop {
            let slots = self.store.list_managed_slots(repo.id)?;
            if let Some(free) = slots
                .iter()
                .find(|s| s.session_id.is_none() && !excluded.contains(&s.slot))
            {
                return Ok(Some(free.clone()));
            }
            if slots.len() < max {
                return self.add_slot(repo, &slots).map(Some);
            }
            if !evict {
                return Ok(None);
            }
            let mut held: Vec<(SessionRecord, ManagedSlot)> = Vec::new();
            for slot in &slots {
                if let Some(owner) = slot
                    .session_id
                    .and_then(|o| self.store.get_session(o).transpose())
                {
                    held.push((owner?, slot.clone()));
                }
            }
            held.sort_by(|(a, sa), (b, sb)| {
                (&a.last_opened_at, sa.slot).cmp(&(&b.last_opened_at, sb.slot))
            });
            let mut look_again = false;
            for (owner, slot) in &held {
                match self.evict_slot(git_repo, slot, owner.id)? {
                    Eviction::Done => return Ok(Some(slot.clone())),
                    Eviction::Pinned => {}
                    Eviction::Changed => {
                        look_again = true;
                        break;
                    }
                }
            }
            if look_again {
                continue;
            }
            // No owner's slot can be taken (all pinned, or none is held; the
            // rest are left-out slots): a slot over the limit, told only in
            // the log (a later assignment trims the free ones back).
            tracing::info!(
                repo = repo.id.0,
                slots = slots.len(),
                max,
                excluded = excluded.len(),
                "no managed worktree slot can be taken (pinned or left out); adding one over the limit"
            );
            return self.add_slot(repo, &slots).map(Some);
        }
    }

    /// A directory for a new slot of `repo`: the first
    /// `<root>/<repo name>/slot-<k>` that no slot row of any repository names
    /// and that does not exist (repositories of the same name share the name
    /// directory, and `k` need not be the slot's number). Call with
    /// `slot_path_lock` held until the row is written.
    pub(super) fn new_slot_path(&self, repo: &RepoRecord) -> Result<PathBuf> {
        for k in 1.. {
            let path = self.managed_slot_path(repo, k);
            if self.store.managed_slot_by_path(&path)?.is_some() {
                continue;
            }
            // Only a path that is certainly not there is free: any other
            // failure to look (permissions, I/O) skips this number.
            if let Err(e) = std::fs::symlink_metadata(&path)
                && e.kind() == std::io::ErrorKind::NotFound
            {
                return Ok(path);
            }
        }
        unreachable!("an unbounded range")
    }

    /// Adds a free slot under the lowest unused number, at a path
    /// ([`SessionService::new_slot_path`]). The directory is made when the
    /// slot is handed over.
    fn add_slot(&self, repo: &RepoRecord, slots: &[ManagedSlot]) -> Result<ManagedSlot> {
        let used: HashSet<u32> = slots.iter().map(|s| s.slot).collect();
        let number = (1..).find(|n| !used.contains(n)).unwrap_or(1);
        let _paths = self
            .slot_path_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let path = self.new_slot_path(repo)?;
        self.store.insert_managed_slot(repo.id, number, &path)?;
        Ok(ManagedSlot {
            repo_id: repo.id,
            slot: number,
            session_id: None,
            path,
        })
    }

    /// Whether `owner`'s worktree must stay with it (docs/design.md §42
    /// "固定"): the server holds it in use ([`ManagedSlotHook::in_use`]), or it
    /// has uncommitted changes or a HEAD that is not what serpiff placed (the
    /// judgement §27 makes before moving it). A check that fails counts as
    /// pinned; a directory that is gone holds nothing. `path` is the directory
    /// that would be cleaned (the slot's, or for the migration the worktree's).
    fn slot_pinned(&self, git_repo: &Repo, owner: &SessionRecord, path: &Path) -> bool {
        if self
            .managed_slot_hook()
            .is_some_and(|hook| hook.in_use(owner.id))
        {
            return true;
        }
        match std::fs::symlink_metadata(path) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
            Err(_) => return true,
        }
        let judged = (|| -> Result<bool> {
            let placed = self.store.get_worktree_sync(owner.id)?.placed_sha;
            let head = git_repo.worktree_head(path)?;
            if head != placed && head != owner.head_sha {
                return Ok(true);
            }
            Ok(git_repo.worktree_changes(path)?.dirty)
        })();
        judged.unwrap_or_else(|e| {
            tracing::warn!(
                error = %e,
                session_id = owner.id.0,
                "could not tell whether a managed worktree holds work; keeping it"
            );
            true
        })
    }

    /// Takes `slot` from `victim`: under the victim's session lock, checks
    /// that the slot is still its and still not pinned, and frees it at once
    /// (the victim's path, placed commit and skip are cleared), so anything
    /// that reads the record afterwards sees no path. Then, with the session
    /// lock dropped (the repository's assignment lock stays), the hook stops
    /// what was started in the old directory ([`ManagedSlotHook::release`]).
    fn evict_slot(
        &self,
        git_repo: &Repo,
        slot: &ManagedSlot,
        victim: SessionId,
    ) -> Result<Eviction> {
        let record = {
            let lock = self.session_lock(victim);
            let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if self.store.managed_slot_of_session(victim)?.as_ref() != Some(slot) {
                return Ok(Eviction::Changed);
            }
            let Some(record) = self.store.get_session(victim)? else {
                return Ok(Eviction::Changed);
            };
            // What is cleaned is the slot's directory: the one judged.
            if record.worktree_path != slot.path {
                tracing::warn!(
                    session_id = victim.0,
                    slot = slot.slot,
                    "a session's worktree path is not its slot's; keeping it"
                );
                return Ok(Eviction::Pinned);
            }
            if self.slot_pinned(git_repo, &record, &slot.path) {
                return Ok(Eviction::Pinned);
            }
            self.store.release_managed_slot(victim)?;
            record
        };
        if let Some(hook) = self.managed_slot_hook() {
            hook.release(&record);
        }
        Ok(Eviction::Done)
    }

    /// Hands the free `slot` to `id` (docs/design.md §42 "割り当て"): makes the
    /// directory a clean checkout of the session's head, then writes the
    /// slot's owner and the session's path. The slow part (clean, checkout)
    /// holds the repository's assignment lock only, so the session's Viewed
    /// state stays usable meanwhile; the session's lock is taken just for the
    /// write, after reading the session again (it may be gone, or its head may
    /// have moved: then the directory is moved to the new head first). The
    /// [`WorktreeRecreationHook`] is told before and after, as for a directory
    /// made again (its `before` runs without the session's lock). A failure,
    /// or a session that is gone, leaves the slot free; the failure says whether
    /// the slot's directory could not be cleared ([`SlotFailure`]).
    fn hand_over_slot(
        &self,
        repo: &RepoRecord,
        git_repo: &Repo,
        slot: &ManagedSlot,
        id: SessionId,
    ) -> std::result::Result<(), SlotFailure> {
        let Some(session) = self.store.get_session(id)? else {
            return Ok(());
        };
        if !session.worktree_path.as_os_str().is_empty() {
            return Ok(());
        }
        // The hook sees the record as it will be: the path is the slot's.
        let target = SessionRecord {
            worktree_path: slot.path.clone(),
            ..session.clone()
        };
        let mut told = RecreationTold::new(self.worktree_recreation_hook(), &target);
        let result = (|| -> std::result::Result<bool, SlotFailure> {
            let started = std::time::Instant::now();
            let mut timings = SlotTimings::default();
            self.prepare_slot_directory(repo, git_repo, slot, &session.head_sha, &mut timings)?;
            // docs/design.md §50: where the time of an assignment goes.
            tracing::info!(
                session_id = id.0,
                slot = slot.slot,
                clean_ms = timings.clean_ms,
                checkout_ms = timings.checkout_ms,
                worktree_add_ms = timings.worktree_add_ms,
                total_ms = started.elapsed().as_millis() as u64,
                "managed worktree assigned"
            );
            #[cfg(test)]
            {
                let hook = self
                    .after_slot_prepared
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                if let Some(hook) = hook {
                    hook(id);
                }
            }
            let lock = self.session_lock(id);
            let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            let Some(now) = self.store.get_session(id)? else {
                return Ok(false);
            };
            if !now.worktree_path.as_os_str().is_empty() {
                return Ok(false);
            }
            if now.head_sha != session.head_sha {
                git_repo.worktree_checkout_detached_force(&slot.path, &now.head_sha)?;
            }
            self.store
                .assign_managed_slot(repo.id, slot.slot, id, &slot.path, &now.head_sha)?;
            Ok(true)
        })();
        told.finish(matches!(result, Ok(true)));
        result.map(|_| ())
    }

    /// Makes the slot's directory a registered worktree of the clone with
    /// nothing in it but `head`: `git clean -ffdx`, then `git checkout -f
    /// --detach` (the previous owner's ignored files and `node_modules` must
    /// not stay under another PR). A missing directory is added; one that is
    /// not a worktree of this clone, or cannot be switched, is removed (by the
    /// rules of §1) and added again. A directory that cannot be removed is
    /// [`SlotFailure::Slot`]; every failure after it is cleared is
    /// [`SlotFailure::Other`]. Failures inside
    /// [`SessionService::remove_managed_worktree`] (the clone cannot be
    /// opened, say) are [`SlotFailure::Slot`] too.
    fn prepare_slot_directory(
        &self,
        repo: &RepoRecord,
        git_repo: &Repo,
        slot: &ManagedSlot,
        head: &Sha,
        timings: &mut SlotTimings,
    ) -> std::result::Result<(), SlotFailure> {
        let path = &slot.path;
        let meta = std::fs::symlink_metadata(path);
        let is_symlink = meta.as_ref().is_ok_and(|m| m.file_type().is_symlink());
        let switch = |timings: &mut SlotTimings| -> Result<()> {
            let t = std::time::Instant::now();
            git_repo.worktree_clean_all(path)?;
            timings.clean_ms += t.elapsed().as_millis() as u64;
            let t = std::time::Instant::now();
            git_repo.worktree_checkout_detached_force(path, head)?;
            timings.checkout_ms += t.elapsed().as_millis() as u64;
            Ok(())
        };
        if meta.is_ok()
            && !is_symlink
            && path.join(".git").exists()
            && is_registered_worktree(git_repo, path)
        {
            match switch(timings) {
                Ok(()) => return Ok(()),
                Err(e) => tracing::warn!(
                    path = %path.display(),
                    error = %e,
                    "could not clean a managed worktree slot; recreating it"
                ),
            }
        }
        if is_symlink {
            // Git would follow it: only the link goes.
            std::fs::remove_file(path).map_err(|e| SlotFailure::Slot(e.into()))?;
        } else if meta.is_ok() {
            self.remove_managed_worktree(repo, path, ManagedLeaf::Slot)
                .map_err(SlotFailure::Slot)?;
        }
        // A registration whose directory is gone would make `worktree add`
        // fail (the exact one only: never `git worktree prune`, §21).
        let _ = git_repo.worktree_remove(path);
        let _ = git_repo.remove_worktree_registration(path);
        if std::fs::symlink_metadata(path).is_ok() {
            return Err(Error::WorktreeExists(path.clone()).into());
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(Error::from)?;
        }
        let t = std::time::Instant::now();
        git_repo.worktree_add_detached(path, head)?;
        timings.worktree_add_ms += t.elapsed().as_millis() as u64;
        Ok(switch(timings)?)
    }

    /// Removes a managed worktree's directory: `git worktree remove --force`,
    /// else the directory directly (see
    /// [`SessionService::remove_managed_dir_directly`] for what that accepts)
    /// in two cases only: the clone can't be opened as a git repository and
    /// has no `.git` (moved or deleted — an existing `.git` that can't be
    /// opened, say for "dubious ownership", is an error so no registration is
    /// left behind), or the clone opened but git failed and no longer
    /// registers the path (a half-finished earlier removal). A path that is
    /// still registered stays an error. A directory that is already gone is
    /// fine. Afterwards `<root>/<X>` is removed when empty if `X` is no
    /// longer the repository's name (it was renamed on GitHub).
    pub(super) fn remove_managed_worktree(
        &self,
        repo: &RepoRecord,
        path: &Path,
        leaf: ManagedLeaf,
    ) -> Result<()> {
        match Repo::open(&repo.path) {
            Ok(git_repo) => {
                if let Err(e) = git_repo.worktree_remove(path)
                    && path.exists()
                {
                    if is_registered_worktree(&git_repo, path) {
                        return Err(e);
                    }
                    self.remove_managed_dir_directly(repo, path, leaf)?;
                }
                // Otherwise: already gone, nothing left to clean up.
            }
            // Only a definite NotFound counts as "no `.git`" (see
            // `clone_git_dir_missing`); any other error (permissions, ...) is
            // treated as "there is one".
            Err(e @ Error::NotARepo(_)) if !clone_git_dir_missing(&repo.path) => {
                return Err(e);
            }
            Err(Error::NotARepo(_)) => {
                self.remove_managed_dir_directly(repo, path, leaf)?;
            }
            // Anything else (e.g. git failing to spawn) is a real error.
            Err(e) => return Err(e),
        }
        self.remove_stale_name_dir(repo, path, leaf);
        Ok(())
    }

    /// The shape of `session`'s worktree path: a pool slot it holds, else the
    /// one made before the pool.
    pub(super) fn managed_leaf(&self, session: &SessionRecord) -> Result<ManagedLeaf> {
        Ok(match self.store.managed_slot_of_session(session.id)? {
            Some(slot) if slot.path == session.worktree_path => ManagedLeaf::Slot,
            _ => ManagedLeaf::Session(session.id),
        })
    }

    /// Removes every slot of `repo`: the directories, then the rows
    /// ([`SessionService::delete_repo`]). The first failure is returned and
    /// leaves the rest.
    pub(super) fn remove_all_managed_slots(&self, repo: &RepoRecord) -> Result<()> {
        let lock = self.repo_assign_lock(repo.id);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        for slot in self.store.list_managed_slots(repo.id)? {
            self.remove_managed_worktree(repo, &slot.path, ManagedLeaf::Slot)?;
            self.store.delete_managed_slot(repo.id, slot.slot)?;
        }
        Ok(())
    }

    /// After a clone relocation (docs/design.md §1, §42 "枠の持ち方"): the free
    /// slots the new clone does not register lose their directory (directly,
    /// never through git) and their row. The held ones are the sessions'
    /// ([`SessionService::stale_managed_sessions`]). Failures are warnings.
    pub(super) fn remove_stale_free_slots(&self, repo: &RepoRecord, git_repo: &Repo) {
        let lock = self.repo_assign_lock(repo.id);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let slots = match self.store.list_managed_slots(repo.id) {
            Ok(slots) => slots,
            Err(e) => {
                tracing::warn!(repo = repo.id.0, error = %e, "could not list the managed worktree slots after relocating");
                return;
            }
        };
        for slot in slots.iter().filter(|s| s.session_id.is_none()) {
            if is_registered_worktree(git_repo, &slot.path) {
                continue;
            }
            let removed = if std::fs::symlink_metadata(&slot.path).is_ok() {
                self.remove_managed_dir_directly(repo, &slot.path, ManagedLeaf::Slot)
            } else {
                Ok(true)
            };
            match removed {
                Ok(true) => {
                    if let Err(e) = self.store.delete_managed_slot(repo.id, slot.slot) {
                        tracing::warn!(repo = repo.id.0, slot = slot.slot, error = %e, "could not delete a managed worktree slot row");
                    }
                }
                // Not of the managed shape: left, with the warning given.
                Ok(false) => {}
                Err(e) => {
                    tracing::warn!(repo = repo.id.0, slot = slot.slot, error = %e, "could not remove a managed worktree slot after relocating");
                }
            }
        }
    }

    /// Startup migration (docs/design.md §42 "既存のワークツリーの移行"; the
    /// server runs it before it accepts requests, when no language server or
    /// terminal is using a path): per repository, the managed worktrees at
    /// `<root>/<name>/<session id>` become slots. Those with work in them
    /// (pinned, always kept, even beyond the limit) and the most recently
    /// opened up to the limit are moved with `git worktree move` to
    /// `slot-<n>`; the others are removed and their sessions left without a
    /// worktree. A worktree git will not move (one with submodules) is removed
    /// too, unless it holds work: then it stays where it is. A directory that
    /// is gone just clears the path. A repository whose clone cannot be opened
    /// is skipped with a warning (its paths keep working). Running it again
    /// finds nothing to do.
    pub fn migrate_managed_worktrees_to_slots(&self) -> Result<()> {
        for repo in self.store.list_repos()? {
            if let Err(e) = self.migrate_repo_to_slots(&repo) {
                tracing::warn!(repo = repo.id.0, error = %e, "could not move the managed worktrees to slots");
            }
        }
        Ok(())
    }

    fn migrate_repo_to_slots(&self, repo: &RepoRecord) -> Result<()> {
        let root = self.effective_worktree_root(repo);
        let legacy: Vec<SessionRecord> = self
            .store
            .list_sessions_for_repo(repo.id)?
            .into_iter()
            .filter(|s| {
                s.worktree_mode == WorktreeMode::Managed
                    && !s.worktree_path.as_os_str().is_empty()
                    && managed_name_component(&root, &s.worktree_path, ManagedLeaf::Session(s.id))
                        .is_some()
            })
            .collect();
        if legacy.is_empty() {
            return Ok(());
        }
        let lock = self.repo_assign_lock(repo.id);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        // A directory that is gone needs no clone to be forgotten.
        let mut existing = Vec::new();
        for session in legacy {
            match std::fs::symlink_metadata(&session.worktree_path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    self.store.release_managed_slot(session.id)?;
                }
                _ => existing.push(session),
            }
        }
        if existing.is_empty() {
            return Ok(());
        }
        let git_repo = match open_registered_clone(&repo.path) {
            Ok(git_repo) => git_repo,
            Err(e) => {
                tracing::warn!(repo = repo.id.0, error = %e, "not moving the managed worktrees to slots: the clone cannot be opened");
                return Ok(());
            }
        };

        let (pinned, mut rest): (Vec<_>, Vec<_>) = existing
            .into_iter()
            .partition(|s| self.slot_pinned(&git_repo, s, &s.worktree_path));
        rest.sort_by(|a, b| (&b.last_opened_at, b.id.0).cmp(&(&a.last_opened_at, a.id.0)));
        let mut used: HashSet<u32> = self
            .store
            .list_managed_slots(repo.id)?
            .iter()
            .map(|s| s.slot)
            .collect();
        let capacity = self
            .effective_max_managed_worktrees(repo)?
            .saturating_sub(used.len())
            .saturating_sub(pinned.len());
        let removed = rest.split_off(capacity.min(rest.len()));
        let kept = pinned
            .iter()
            .map(|s| (s, true))
            .chain(rest.iter().map(|s| (s, false)));

        for (session, holds_work) in kept {
            let number = (1..).find(|n| !used.contains(n)).unwrap_or(1);
            match self.move_to_slot(&git_repo, repo, session, number) {
                Ok(()) => {
                    used.insert(number);
                }
                Err(e) if holds_work => {
                    tracing::warn!(session_id = session.id.0, error = %e, "could not move a managed worktree with work in it to a slot; leaving it where it is");
                }
                Err(e) => {
                    tracing::warn!(session_id = session.id.0, error = %e, "could not move a managed worktree to a slot; removing it");
                    self.remove_legacy_worktree(repo, session);
                }
            }
        }
        for session in &removed {
            self.remove_legacy_worktree(repo, session);
        }
        Ok(())
    }

    /// `git worktree move`s the legacy worktree of `session` to a new slot
    /// path ([`SessionService::new_slot_path`]: one nothing uses, so a slot
    /// directory of a same-named repository is never the target) and records
    /// it as slot `number`.
    fn move_to_slot(
        &self,
        git_repo: &Repo,
        repo: &RepoRecord,
        session: &SessionRecord,
        number: u32,
    ) -> Result<()> {
        let lock = self.session_lock(session.id);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let _paths = self
            .slot_path_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let target = &self.new_slot_path(repo)?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(Error::from)?;
        }
        git_repo.worktree_move(&session.worktree_path, target)?;
        self.store
            .adopt_managed_slot(repo.id, number, session.id, target)
    }

    /// Removes a legacy worktree and clears the session's path (a failure is
    /// a warning, and the path stays: the worktree still works there).
    fn remove_legacy_worktree(&self, repo: &RepoRecord, session: &SessionRecord) {
        let lock = self.session_lock(session.id);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let done = self
            .remove_managed_worktree(
                repo,
                &session.worktree_path,
                ManagedLeaf::Session(session.id),
            )
            .and_then(|()| self.store.release_managed_slot(session.id));
        if let Err(e) = done {
            tracing::warn!(session_id = session.id.0, error = %e, "could not remove a managed worktree while moving to slots");
        }
    }
}
