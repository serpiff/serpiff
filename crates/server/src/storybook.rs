//! The Storybook build queue and in-memory build registry (docs/design.md
//! §21 "Storybook", Issue #161, implementation stage 1) — `routes::storybook`
//! is the HTTP surface over this; `storybook_listener` is the second,
//! API-less origin that serves a ready build's static output.
//!
//! **Queue**: at most one `serpiff_core::storybook::run_build` runs at a
//! time, process-wide (docs/design.md §21 "同時に走るビルドは全体で 1
//! つ") — a single background task ([`spawn_worker`]) drains an unbounded
//! channel of [`BuildKey`]s one at a time via `tokio::task::spawn_blocking`
//! (core's own build orchestration is synchronous, per docs/design.md §1).
//! [`StorybookRegistry::enqueue`] merges a request for a key that's already
//! `Queued`/`Building` into the one already tracked, rather than sending a
//! second job for it — and (review "m1") never enqueues a key that's
//! ALREADY `Ready` on disk at all, checked at the exact same point as the
//! merge check so there's a single source of truth for "does this need a
//! build".
//!
//! **Status**: whether a (repo, commit, project) is done building is a pure
//! disk check (`out_dir/index.json` existing) — that's what makes a
//! completed build survive a server restart (docs/design.md §21
//! "キャッシュ") without this registry remembering anything about it. Only
//! `Queued`/`Building`/`Failed` need to live in memory at all, since those
//! states aren't observable on disk. [`serpiff_core::storybook::run_build`]
//! itself only ever publishes a complete `out_dir` (an atomic rename from a
//! staging directory — see that function's own doc), so this disk check can
//! never observe a half-written one.
//!
//! **Build ids**: [`StorybookRegistry::build_id_for`] assigns a random,
//! unguessable id (docs/design.md §21 "別オリジン") to a [`BuildKey`] the
//! first time this PROCESS notices it's ready — including a build that was
//! already sitting in the cache from a previous run. This is deliberately
//! NOT derived from the cache directory name: a fresh id every process
//! lifetime means the listener's URL space reveals nothing about
//! `storybook_root`'s own layout.
//!
//! **Re-checking on dequeue** (review "n2", then "n2 follow-up"): right
//! before a job actually runs, the worker re-confirms that SOME session
//! that actually asked for it is still live and still references this
//! (repo, sha) as its base or head — a session may have been deleted
//! between the `POST` that enqueued this and the single worker actually
//! getting to it. If not, the job is skipped and the key's state resets to
//! `Idle` rather than spending up to [`serpiff_core::storybook::BUILD_TIMEOUT`]
//! building something nobody wants any more.
//!
//! This does NOT re-check trust, and makes no GitHub call — [`Inner::requesters`]
//! remembers the exact set of session ids that ever called
//! [`StorybookRegistry::enqueue`] for a key while it's `Queued`/`Building`
//! (`routes::storybook` only ever calls `enqueue` AFTER that session's own
//! `session_lsp_trusted` check already passed, however it passed — an
//! explicit `lsp_trusted` flag, `WorktreeMode::External`,
//! `SessionKind::LocalBranch`, OR the network-dependent "PR author is the
//! viewer" auto-trust check, which — Issue #164 — is never re-run once it
//! succeeds for a session and never un-sets anything once trusted). The
//! recheck ([`key_still_wanted`]) only asks "does the store still have ANY
//! of those exact session ids, still pointing at this sha" — see that
//! function's own doc.
//!
//! **Shutdown** (review "m5"): [`StorybookRegistry::signal_shutdown`] flips
//! a shared `AtomicBool` every in-flight (and future) [`serpiff_core::storybook::BuildRequest`]
//! carries a clone of — `run_subprocess`'s own wait loop polls it, so a
//! build in progress notices promptly and exits instead of running the rest
//! of its own process-tree isolation (a different process GROUP — ctrl-c
//! never reaches it) out to the full 10-minute timeout.

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serpiff_core::git::Sha;
use serpiff_core::session::SessionService;
use serpiff_core::store::{RepoId, SessionId};
use serpiff_core::storybook::BuildRequest;
use tokio::sync::mpsc;

/// Identifies one buildable (repo, commit, project) — docs/design.md §21
/// "待ち行列": "同じ（リポジトリ, コミット, プロジェクト）の要求は 1 つに
/// まとめる".
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct BuildKey {
    pub(crate) repo_id: RepoId,
    pub(crate) sha: Sha,
    pub(crate) project_dir: String,
}

/// An in-memory-only build state (docs/design.md §21 "キャッシュ": "失敗は
/// メモリ上にだけ覚え"). `Ready` is never stored here — see this module's
/// own doc.
#[derive(Debug, Clone)]
enum BuildState {
    Queued,
    Building,
    Failed { log_tail: String },
}

/// [`StorybookRegistry::status`]'s answer for one [`BuildKey`] — the `Side`
/// states docs/design.md §21 "API" defines, minus `absent` (that's a
/// property of the story file/project lookup itself, decided by
/// `routes::storybook` before it ever asks this registry anything).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ObservedStatus {
    Idle,
    Queued,
    Building,
    Failed { log_tail: String },
    Ready { build_id: String },
}

/// A build the worker task should run — everything [`serpiff_core::storybook::run_build`]
/// needs, decided once at enqueue time so the worker itself never has to go
/// back to the store/config (beyond the [`key_still_wanted`] recheck, which
/// only needs the store, not any of this).
struct Job {
    key: BuildKey,
    request: BuildRequest,
}

struct Inner {
    states: HashMap<BuildKey, BuildState>,
    /// Every session id that has called [`StorybookRegistry::enqueue`] for
    /// a key while it's `Queued`/`Building` (review "n2" follow-up) — the
    /// union across every `POST` merged into the same in-flight job, not
    /// just the one that originally started it. Cleared once the job
    /// finishes (success OR failure): a later retry (`POST` on a `Failed`
    /// key) starts this fresh from whichever session(s) asked for THAT
    /// retry, rather than accumulating forever. See [`key_still_wanted`]'s
    /// own doc for how this is used.
    requesters: HashMap<BuildKey, HashSet<SessionId>>,
    /// Assigned once a [`BuildKey`] is first observed `Ready` in this
    /// process — see this module's own doc.
    build_ids: HashMap<BuildKey, String>,
    /// The reverse of `build_ids`, for `storybook_listener`'s own lookup.
    outputs: HashMap<String, PathBuf>,
    /// Set once by [`StorybookRegistry::set_listen_addr`] right after
    /// `serve_with` binds the second listener — `None` until then (and, in
    /// `serpiff-server`'s own tests that build a router via `app`/
    /// `app_with` directly without going through `serve_with`, for the
    /// whole test).
    listen_addr: Option<SocketAddr>,
}

/// Shared build queue + in-memory build registry — one instance per
/// running server, held by [`crate::state::AppState::storybook`].
///
/// `pub` only because it has to be NAMEABLE at [`AppState::storybook`]'s
/// own visibility (`app`/`app_with`/`app_with_lfs_base_url`/
/// [`crate::test_storybook_registry`] all hand one back to the caller) —
/// every field and most methods stay `pub(crate)`: this is not meant to be
/// a real public API, just an opaque handle an external test's `AppState`
/// literal can hold.
pub struct StorybookRegistry {
    inner: Mutex<Inner>,
    tx: mpsc::UnboundedSender<Job>,
    /// Cloned into every [`BuildRequest`] this enqueues — see
    /// [`StorybookRegistry::signal_shutdown`]'s own doc (review "m5").
    cancelled: Arc<AtomicBool>,
    /// `true` while [`spawn_worker`] has a job past its own
    /// cancellation/`key_still_wanted` checks and is actually inside
    /// `spawn_blocking` running (or about to run) `serpiff_core::storybook::run_build`
    /// — review "a1". [`StorybookRegistry::wait_until_idle`] polls this;
    /// `settled` wakes it promptly instead of only on its own timeout.
    processing: AtomicBool,
    /// Notified (via `notify_waiters`) every time `processing` flips back to
    /// `false` — see [`StorybookRegistry::wait_until_idle`]'s own doc for why
    /// a missed notification here is harmless.
    settled: tokio::sync::Notify,
}

impl StorybookRegistry {
    /// Builds a fresh, empty registry and spawns its single background
    /// worker task (docs/design.md §21 "待ち行列") — the worker runs for
    /// the lifetime of the returned `Arc` (it exits once every sender,
    /// including this one, is dropped and the channel closes). `service` is
    /// used ONLY for [`key_still_wanted`]'s own re-check right before a job
    /// actually runs (review "n2") — never for anything that would need a
    /// network call.
    pub(crate) fn new(service: Arc<SessionService>) -> Arc<Self> {
        let (tx, rx) = mpsc::unbounded_channel();
        let registry = Arc::new(StorybookRegistry {
            inner: Mutex::new(Inner {
                states: HashMap::new(),
                requesters: HashMap::new(),
                build_ids: HashMap::new(),
                outputs: HashMap::new(),
                listen_addr: None,
            }),
            tx,
            cancelled: Arc::new(AtomicBool::new(false)),
            processing: AtomicBool::new(false),
            settled: tokio::sync::Notify::new(),
        });
        tokio::spawn(spawn_worker(Arc::clone(&registry), service, rx));
        registry
    }

    /// Records the second listener's actual bound address — see
    /// `Inner::listen_addr`'s own doc. Called once, by `serve_with`.
    pub(crate) fn set_listen_addr(&self, addr: SocketAddr) {
        self.inner.lock().unwrap().listen_addr = Some(addr);
    }

    /// The second listener's bound address, if it's been started —
    /// `routes::storybook` uses this to build a ready build's `url`.
    pub(crate) fn listen_addr(&self) -> Option<SocketAddr> {
        self.inner.lock().unwrap().listen_addr
    }

    /// Flags every build this registry has ever enqueued (in flight now, or
    /// enqueued later — the flag is shared, not per-build) as cancelled —
    /// review "m5". `serve_with` calls this the instant its own shutdown
    /// token cancels, independent of `axum::serve`'s own graceful HTTP
    /// drain, so a build doesn't hold the process open for up to 10 more
    /// minutes after ctrl-c.
    pub(crate) fn signal_shutdown(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }

    /// Waits (up to `timeout`) for [`spawn_worker`] to finish whatever job
    /// it's currently actually running — review "a1". `serve_with` calls
    /// this right after `axum::serve` itself has returned (so no new
    /// `POST` can start another job) and before killing the LSP subprocess
    /// pool, giving a build that was already past the worker loop's own
    /// discard-if-cancelled check (i.e. already inside `spawn_blocking`) a
    /// chance to actually notice `cancelled` — via `run_subprocess`'s own
    /// poll, or `run_build_with`'s pre-worktree check — and exit before
    /// this process's own event loop (and so the whole process, in
    /// practice) goes away out from under it. Returns immediately if no
    /// job is in flight.
    ///
    /// Races a `tokio::sync::Notify` against `timeout`. `settled.notified()`
    /// is created BEFORE the `processing` re-check below, not after (review
    /// "d3") — `Notify` snapshots its own "has `notify_waiters` been called"
    /// generation at the moment `notified()` itself is called, not at the
    /// moment the returned future is first polled/awaited, so a
    /// `settled.notify_waiters()` from [`spawn_worker`] landing anywhere
    /// between that snapshot and the later `.await` is still caught — the
    /// await resolves immediately rather than actually blocking. Combined
    /// with the plain atomic re-check right after arming it (for the case
    /// where `processing` already flipped, and `notify_waiters` already
    /// fired, before `notified()` was even called — that generation was
    /// already stale by the time it was captured, so THAT one instead has
    /// to be caught by the ordinary load), no notification is ever missed
    /// this way — `timeout` only ever bounds a genuinely still-running job,
    /// not this synchronization itself. The `loop` is only there for the
    /// timeout's own countdown (`remaining` shrinking each pass), not to
    /// paper over a missed wakeup.
    pub(crate) async fn wait_until_idle(&self, timeout: Duration) {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if !self.processing.load(Ordering::SeqCst) {
                return;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return;
            }
            // Armed (this method's own doc) before the re-check below, so
            // a `notify_waiters()` landing in between is still observed
            // once this is actually awaited, rather than lost.
            let notified = self.settled.notified();
            if !self.processing.load(Ordering::SeqCst) {
                return;
            }
            let _ = tokio::time::timeout(remaining, notified).await;
        }
    }

    /// The current status of `key`, given the cache directory its build
    /// would land in — checks disk first (a build finished in an earlier
    /// process run counts as `Ready` immediately, no enqueue needed), then
    /// falls back to whatever's tracked in memory, defaulting to `Idle`.
    pub(crate) fn status(&self, key: &BuildKey, out_dir: &Path) -> ObservedStatus {
        if out_dir.join("index.json").is_file() {
            return ObservedStatus::Ready {
                build_id: self.build_id_for(key, out_dir),
            };
        }
        let inner = self.inner.lock().unwrap();
        match inner.states.get(key) {
            Some(BuildState::Queued) => ObservedStatus::Queued,
            Some(BuildState::Building) => ObservedStatus::Building,
            Some(BuildState::Failed { log_tail }) => ObservedStatus::Failed {
                log_tail: log_tail.clone(),
            },
            None => ObservedStatus::Idle,
        }
    }

    /// The build id assigned to `key`'s output, assigning a fresh one now
    /// if this is the first time this process has seen it ready — see this
    /// module's own doc for why it's random rather than derived from
    /// `out_dir`.
    fn build_id_for(&self, key: &BuildKey, out_dir: &Path) -> String {
        let mut inner = self.inner.lock().unwrap();
        if let Some(id) = inner.build_ids.get(key) {
            return id.clone();
        }
        let id = random_build_id();
        inner.build_ids.insert(key.clone(), id.clone());
        inner.outputs.insert(id.clone(), out_dir.to_path_buf());
        id
    }

    /// The output directory a build id was assigned for — `storybook_listener`'s
    /// only way to turn a request path's `<build id>` into a real directory.
    /// `None` for an unknown (or, since ids are per-process, no-longer-valid
    /// after a restart) id.
    pub(crate) fn output_dir_for(&self, build_id: &str) -> Option<PathBuf> {
        self.inner.lock().unwrap().outputs.get(build_id).cloned()
    }

    /// Every `(repo, sha)` this registry currently has `Queued`/`Building`
    /// (review "n2"/`SessionService::cleanup_storybook_builds`'s own
    /// `in_flight` parameter) — `routes::sessions::delete` passes this
    /// straight through so a build actively writing into that directory's
    /// own staging subdirectory never has its parent removed out from under
    /// it by a session deletion's cache cleanup.
    pub(crate) fn in_flight_repo_shas(&self) -> HashSet<(RepoId, Sha)> {
        self.inner
            .lock()
            .unwrap()
            .states
            .iter()
            .filter(|(_, state)| matches!(state, BuildState::Queued | BuildState::Building))
            .map(|(key, _)| (key.repo_id, key.sha.clone()))
            .collect()
    }

    /// Enqueues a build for `key` (`out_dir` is `key`'s own cache directory,
    /// per `serpiff_core::storybook::cache_out_dir`), on behalf of
    /// `session_id` (review "n2" follow-up — recorded in
    /// [`Inner::requesters`] regardless of whether this call actually sends
    /// a new [`Job`], so a later dequeue can tell whether ANYONE who asked
    /// for it is still around), unless it's already `Ready` on disk OR
    /// already `Queued`/`Building` in memory — docs/design.md §21 "API":
    /// "ビルド済み・ビルド中なら何もしない" — review "m1": the ready check
    /// used to live only in `routes::storybook` (as a decision of whether to
    /// even CALL this), which missed calling it at all and re-queued an
    /// already-`Ready` key on every `POST`. Both checks now live here, at
    /// the one place that actually decides whether to send a [`Job`], so
    /// there's a single source of truth. A previously `Failed` key IS
    /// re-enqueued (docs/design.md §21 API: "失敗済みならやり直す").
    /// `request.cancelled` is overwritten with this registry's own shared
    /// flag (review "m5") regardless of what the caller set — a caller has
    /// no way to construct the "real" one itself, `BuildKey`/`BuildRequest`
    /// being defined in a different crate.
    pub(crate) fn enqueue(
        &self,
        key: BuildKey,
        session_id: SessionId,
        out_dir: &Path,
        mut request: BuildRequest,
    ) {
        if out_dir.join("index.json").is_file() {
            return;
        }
        let mut inner = self.inner.lock().unwrap();
        inner
            .requesters
            .entry(key.clone())
            .or_default()
            .insert(session_id);
        if matches!(
            inner.states.get(&key),
            Some(BuildState::Queued) | Some(BuildState::Building)
        ) {
            return;
        }
        inner.states.insert(key.clone(), BuildState::Queued);
        drop(inner);
        request.cancelled = Arc::clone(&self.cancelled);
        // The receiver only goes away when the registry itself (and so
        // every sender clone) is dropped, so a send failure here would mean
        // this very `Arc<StorybookRegistry>` no longer exists to be called
        // on — unreachable in practice.
        let _ = self.tx.send(Job { key, request });
    }
}

/// A 16-byte random, lowercase-hex build id — same construction as
/// `crates/app`'s own startup-token `generate_token` (see that function's
/// doc for why `getrandom` rather than `rand`), just shorter: this doesn't
/// need to resist brute-forcing a shared secret, only to not be derivable
/// from anything public (docs/design.md §21 "別オリジン").
fn random_build_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("OS randomness source is required for a build id");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Review "n2" follow-up: whether `key` is still worth building — SOME
/// session id in `requesters` (every session that ever called
/// [`StorybookRegistry::enqueue`] for this key — see [`Inner::requesters`]'s
/// own doc) still exists in the store AND still has `key.sha` as its
/// `merge_base_sha` OR `head_sha` (`key.repo_id` is implied — a session id
/// only ever lands in `requesters` for keys `routes::storybook` computed
/// from that very session's own repo).
///
/// Deliberately does NOT re-check trust, and makes NO GitHub call: every
/// session id in `requesters` was only ever added there AFTER
/// `routes::storybook`'s own `session_lsp_trusted` check had already passed
/// for it at `POST` time — regardless of HOW it passed (an explicit
/// `lsp_trusted` flag, `WorktreeMode::External`, `SessionKind::LocalBranch`,
/// or the network-dependent "PR author is the viewer" auto-trust check).
/// The EARLIER version of this function re-derived a trust verdict here
/// from only the free/stored signals, which meant a PR authored by the
/// viewer (auto-trusted, but with `lsp_trusted` still `false` in the store —
/// see docs/design.md §8 "信頼") NEVER actually got a build: every dequeue
/// found no stored-trust signal and reset straight back to `Idle`, no
/// matter how many times its own session re-`POST`ed. Re-deriving trust at
/// all here was the bug — the ORIGINAL `POST`'s own check is authoritative
/// and (Issue #164) never un-sets itself once it succeeds, so remembering
/// WHO already passed it is enough.
fn key_still_wanted(
    service: &SessionService,
    key: &BuildKey,
    requesters: &HashSet<SessionId>,
) -> bool {
    if requesters.is_empty() {
        return false;
    }
    let Ok(sessions) = service.store().list_sessions() else {
        return false;
    };
    sessions.iter().any(|session| {
        requesters.contains(&session.id)
            && session.repo_id == key.repo_id
            && (session.merge_base_sha == key.sha || session.head_sha == key.sha)
    })
}

/// The single background task draining `rx` and running each [`Job`] in
/// turn via `spawn_blocking` — docs/design.md §21 "同時に走るビルドは全体
/// で 1 つ". Exits once `rx` closes (every `StorybookRegistry` — and so
/// every clone of its sender — has been dropped).
async fn spawn_worker(
    registry: Arc<StorybookRegistry>,
    service: Arc<SessionService>,
    mut rx: mpsc::UnboundedReceiver<Job>,
) {
    while let Some(job) = rx.recv().await {
        // Review "a1": `signal_shutdown` may have fired while this job was
        // still sitting in the channel (or even before it was ever sent —
        // `enqueue` doesn't check `cancelled` either). Discard it right
        // here, BEFORE `spawn_blocking`/`run_build` ever gets a chance to
        // open the repo and check out a whole worktree at `sha` — the
        // narrower race after this point (a job already past this check,
        // now actually running) is `run_build_with`'s own early check
        // (see its doc) plus `wait_until_idle` giving it a moment to
        // notice and exit.
        if registry.cancelled.load(Ordering::Relaxed) {
            let mut inner = registry.inner.lock().unwrap();
            inner.states.remove(&job.key);
            inner.requesters.remove(&job.key);
            continue;
        }

        let key = job.key.clone();
        let request = job.request;
        registry.processing.store(true, Ordering::SeqCst);
        let registry_for_check = Arc::clone(&registry);
        let service_for_check = Arc::clone(&service);
        let key_for_check = key.clone();
        // The `key_still_wanted` recheck (review "n2") and the real build
        // both run inside the SAME `spawn_blocking` call: `Building` is
        // only ever set (from the blocking-pool thread itself, via the
        // plain `std::sync::Mutex` `registry`/`Inner` already use) once the
        // recheck has actually passed, so a `GET`/`POST` polling `status`
        // in between never sees `Building` for a key that turned out not
        // to be wanted any more.
        //
        // Review "b1": `requesters` is read fresh, under the lock, HERE —
        // once this closure is actually running on a blocking-pool thread —
        // rather than snapshotted back in the async task before ever
        // calling `spawn_blocking` (which could go stale while this sat in
        // that pool's own queue). `request` is handed back out regardless
        // of which branch returns, so the caller can re-queue it below
        // without needing a second clone of the whole `BuildRequest` kept
        // around just in case.
        let result = tokio::task::spawn_blocking(move || {
            let checked_requesters = registry_for_check
                .inner
                .lock()
                .unwrap()
                .requesters
                .get(&key_for_check)
                .cloned()
                .unwrap_or_default();
            if !key_still_wanted(&service_for_check, &key_for_check, &checked_requesters) {
                return (checked_requesters, None, request);
            }
            registry_for_check
                .inner
                .lock()
                .unwrap()
                .states
                .insert(key_for_check, BuildState::Building);
            let outcome = serpiff_core::storybook::run_build(&request);
            (checked_requesters, Some(outcome), request)
        })
        .await;

        registry.processing.store(false, Ordering::SeqCst);
        registry.settled.notify_waiters();

        let mut inner = registry.inner.lock().unwrap();
        match result {
            Ok((checked_requesters, None, request)) => {
                // Review "b1": between the fresh read above and now, a
                // DIFFERENT session may have `POST`ed this exact key —
                // `enqueue` saw `Queued` still set and only added itself to
                // `requesters` rather than sending a second `Job`. If that
                // happened, its session id is in `requesters` now but
                // wasn't part of `checked_requesters`, and unconditionally
                // resetting straight to `Idle` (dropping the whole entry)
                // would silently lose that request forever. Re-queue
                // instead — this can only loop again if it keeps
                // happening, which needs a session to keep re-`POST`ing
                // during this exact narrow window every single time.
                let current_requesters =
                    inner.requesters.get(&job.key).cloned().unwrap_or_default();
                let has_new_requester = current_requesters
                    .iter()
                    .any(|id| !checked_requesters.contains(id));
                if has_new_requester {
                    inner.states.insert(job.key.clone(), BuildState::Queued);
                    drop(inner);
                    let _ = registry.tx.send(Job {
                        key: job.key,
                        request,
                    });
                } else {
                    // No longer wanted by anyone — back to `Idle` (no
                    // entry at all), rather than leaving it `Queued`
                    // forever.
                    inner.requesters.remove(&job.key);
                    inner.states.remove(&job.key);
                }
            }
            // Success: nothing to remember in memory — the next `status`
            // call finds `out_dir/index.json` on disk and reports `Ready`
            // directly. Removing the entry (rather than leaving `Building`)
            // also means a later re-run of a build whose output later goes
            // missing (someone deleted the cache dir by hand) starts from a
            // clean `Idle`, not a stuck `Building`. The job is finished
            // either way (success or failure below) — the NEXT `enqueue`
            // for this key (a retry after `Failed`, most commonly) starts
            // `requesters` fresh from whoever asks for that retry, rather
            // than accumulating session ids forever.
            Ok((_, Some(Ok(outcome)), _)) if outcome.ok => {
                inner.requesters.remove(&job.key);
                inner.states.remove(&job.key);
            }
            Ok((_, Some(Ok(outcome)), _)) => {
                inner.requesters.remove(&job.key);
                inner.states.insert(
                    job.key,
                    BuildState::Failed {
                        log_tail: outcome.log_tail,
                    },
                );
            }
            Ok((_, Some(Err(e)), _)) => {
                inner.requesters.remove(&job.key);
                inner.states.insert(
                    job.key,
                    BuildState::Failed {
                        log_tail: e.to_string(),
                    },
                );
            }
            Err(join_err) => {
                inner.requesters.remove(&job.key);
                inner.states.insert(
                    job.key,
                    BuildState::Failed {
                        log_tail: format!("build task panicked: {join_err}"),
                    },
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serpiff_core::config::{Config, LspConfigToml, TokenSource};
    use serpiff_core::store::{NewRepo, NewSession, SessionKind, Store, WorktreeMode};
    use serpiff_core::storybook::{cache_out_dir, tmp_worktree_root};
    use serpiff_core::test_util::{commit_all, init_repo, write_file};

    use super::*;

    fn test_config(storybook_root: std::path::PathBuf) -> Config {
        Config {
            port: 3939,
            poll_interval_secs: 60,
            worktree_root: storybook_root.join("worktrees"),
            github_token: TokenSource::Env,
            max_diff_lines: 20_000,
            max_diff_bytes: 5 * 1024 * 1024,
            max_image_bytes: 10 * 1024 * 1024,
            lfs_cache_dir: storybook_root.join("lfs-cache"),
            cargo_target_root: storybook_root.join("cargo-target"),
            kotlin_lsp_root: storybook_root.join("kotlin-lsp"),
            swiftpm_scratch_root: storybook_root.join("swiftpm-scratch"),
            jdtls_data_root: storybook_root.join("jdtls"),
            roslyn_artifacts_root: storybook_root.join("csharp"),
            clangd_data_root: storybook_root.join("cpp"),
            xcode_data_root: storybook_root.join("xcode"),
            lsp_orphans_root: storybook_root.join("lsp-orphans"),
            setup_logs_root: storybook_root.join("setup-logs"),
            bot_avatars_root: storybook_root.join("bot-avatars"),
            storybook_root,
            lsp: LspConfigToml::default(),
            github_viewed_sync: true,
            max_commit_worktrees: 1,
            max_managed_worktrees: 3,
            develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
            suggestions: Default::default(),
        }
    }

    /// Polls `registry.status(key, out_dir)` until it's no longer
    /// `Queued`/`Building` (i.e. the worker has settled on a final answer
    /// for this attempt) or a 5s timeout elapses.
    async fn wait_for_settled(
        registry: &StorybookRegistry,
        key: &BuildKey,
        out_dir: &std::path::Path,
    ) -> ObservedStatus {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let status = registry.status(key, out_dir);
            if !matches!(status, ObservedStatus::Queued | ObservedStatus::Building)
                || std::time::Instant::now() >= deadline
            {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// A repo with no lockfile at all — `serpiff_core::storybook::find_install`
    /// reports "no lockfile" without ever spawning a real subprocess
    /// (docs/design.md §1: no real npm call in tests), which is enough of a
    /// real `run_build` outcome to prove a job actually EXECUTED (as
    /// opposed to being silently skipped by `key_still_wanted` and reset to
    /// `Idle` — the exact distinction both tests below rely on).
    fn repo_with_no_lockfile() -> (tempfile::TempDir, serpiff_core::git::Sha) {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");
        (dir, sha)
    }

    /// Inserts a `pull_request` session with `lsp_trusted = false` — the
    /// same store state a session trusted ONLY via the (network-dependent)
    /// "PR author is the viewer" auto-trust check (docs/design.md §8) has:
    /// that check never sets the stored flag, only
    /// `POST /api/sessions/{id}/lsp/trust` does. `routes::storybook` only
    /// ever calls `enqueue` once ITS OWN `session_lsp_trusted` check has
    /// already passed for a session, however it passed — these tests start
    /// from that same post-condition directly (calling `enqueue` themselves)
    /// rather than mocking a real GitHub call just to reach it.
    fn insert_untrusted_flag_pull_request_session(
        store: &Store,
        repo_path: &std::path::Path,
        sha: &serpiff_core::git::Sha,
    ) -> (RepoId, serpiff_core::store::SessionId) {
        let repo_id = store
            .insert_repo(&NewRepo {
                path: repo_path.to_path_buf(),
                owner: "o".to_string(),
                name: "r".to_string(),
                worktree_root: None,
            })
            .expect("insert repo");
        let session_id = store
            .insert_session(&NewSession {
                repo_id,
                kind: SessionKind::PullRequest { number: 1 },
                title: None,
                base_ref: "main".to_string(),
                head_sha: sha.clone(),
                merge_base_sha: sha.clone(),
                worktree_path: repo_path.to_path_buf(),
                worktree_mode: WorktreeMode::Managed,
            })
            .expect("insert session");
        (repo_id, session_id)
    }

    #[tokio::test]
    async fn enqueue_runs_the_build_for_a_session_trusted_only_via_github_auto_trust() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (repo_dir, sha) = repo_with_no_lockfile();

        let store = Store::open_in_memory().expect("open store");
        let (repo_id, session_id) =
            insert_untrusted_flag_pull_request_session(&store, repo_dir.path(), &sha);
        let config = test_config(tmp.path().join("storybook"));
        let storybook_root = config.storybook_root.clone();
        let service = Arc::new(serpiff_core::session::SessionService::new(store, config));

        let registry = StorybookRegistry::new(Arc::clone(&service));
        let key = BuildKey {
            repo_id,
            sha: sha.clone(),
            project_dir: String::new(),
        };
        let out_dir = cache_out_dir(&storybook_root, repo_id, &sha, "");
        registry.enqueue(
            key.clone(),
            session_id,
            &out_dir,
            BuildRequest {
                repo_path: repo_dir.path().to_path_buf(),
                sha: sha.clone(),
                project_dir: String::new(),
                out_dir: out_dir.clone(),
                tmp_root: tmp_worktree_root(&storybook_root),
                cancelled: Arc::new(AtomicBool::new(false)),
            },
        );

        let status = wait_for_settled(&registry, &key, &out_dir).await;
        // "no lockfile" is a real `run_build` outcome — proof the job
        // actually ran, rather than being silently reset to `Idle` by a
        // trust re-check (the bug this test guards against: the earlier
        // `key_still_wanted` re-derived trust from only the stored
        // `lsp_trusted`/`External`/`LocalBranch` signals, none of which
        // this session has, so it reset to `Idle` on every single dequeue
        // and a build never actually ran).
        match status {
            ObservedStatus::Failed { log_tail } => assert_eq!(log_tail, "no lockfile"),
            other => panic!("expected Failed(\"no lockfile\"), got {other:?}"),
        }
    }

    #[tokio::test]
    async fn enqueue_does_not_run_the_build_once_the_requesting_session_is_deleted() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (repo_dir, sha) = repo_with_no_lockfile();

        let store = Store::open_in_memory().expect("open store");
        let (repo_id, session_id) =
            insert_untrusted_flag_pull_request_session(&store, repo_dir.path(), &sha);
        let config = test_config(tmp.path().join("storybook"));
        let storybook_root = config.storybook_root.clone();
        let service = Arc::new(serpiff_core::session::SessionService::new(store, config));

        let registry = StorybookRegistry::new(Arc::clone(&service));
        let key = BuildKey {
            repo_id,
            sha: sha.clone(),
            project_dir: String::new(),
        };
        let out_dir = cache_out_dir(&storybook_root, repo_id, &sha, "");
        registry.enqueue(
            key.clone(),
            session_id,
            &out_dir,
            BuildRequest {
                repo_path: repo_dir.path().to_path_buf(),
                sha: sha.clone(),
                project_dir: String::new(),
                out_dir: out_dir.clone(),
                tmp_root: tmp_worktree_root(&storybook_root),
                cancelled: Arc::new(AtomicBool::new(false)),
            },
        );
        // No `.await` between `enqueue` (which only sends into an unbounded
        // channel — it never yields) and this delete: `#[tokio::test]`'s
        // default current-thread runtime can't have scheduled the spawned
        // worker task yet, so this is guaranteed to land before the worker
        // ever looks at `requesters`.
        service
            .store()
            .delete_session(session_id)
            .expect("delete session");

        let status = wait_for_settled(&registry, &key, &out_dir).await;
        assert_eq!(
            status,
            ObservedStatus::Idle,
            "the build must not have run for a session that no longer exists"
        );
    }

    /// Review "a1": `signal_shutdown` must stop a job the worker hasn't
    /// started running yet, not just one already inside `run_build` — the
    /// bug being guarded against is the worker pulling a `Job` off the
    /// channel and running `run_build` (a full worktree checkout of every
    /// file at `sha`) regardless, checking `cancelled` only much later
    /// (inside `run_subprocess`'s own wait loop, i.e. only once the
    /// install/build subprocess itself had already been spawned).
    #[tokio::test]
    async fn signal_shutdown_discards_an_already_queued_job_before_it_ever_runs() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (repo_dir, sha) = repo_with_no_lockfile();

        let store = Store::open_in_memory().expect("open store");
        let (repo_id, session_id) =
            insert_untrusted_flag_pull_request_session(&store, repo_dir.path(), &sha);
        let config = test_config(tmp.path().join("storybook"));
        let storybook_root = config.storybook_root.clone();
        let service = Arc::new(serpiff_core::session::SessionService::new(store, config));

        let registry = StorybookRegistry::new(Arc::clone(&service));
        let key = BuildKey {
            repo_id,
            sha: sha.clone(),
            project_dir: String::new(),
        };
        let out_dir = cache_out_dir(&storybook_root, repo_id, &sha, "");
        let tmp_root = tmp_worktree_root(&storybook_root);
        registry.enqueue(
            key.clone(),
            session_id,
            &out_dir,
            BuildRequest {
                repo_path: repo_dir.path().to_path_buf(),
                sha: sha.clone(),
                project_dir: String::new(),
                out_dir: out_dir.clone(),
                tmp_root: tmp_root.clone(),
                cancelled: Arc::new(AtomicBool::new(false)),
            },
        );
        // Same guaranteed-ordering reasoning as the "session deleted" test
        // above: no `.await` between `enqueue` and this, so the worker
        // (spawned onto the same current-thread runtime) cannot have been
        // scheduled yet — this is guaranteed to land before it ever looks
        // at the job it was just sent.
        registry.signal_shutdown();

        let status = wait_for_settled(&registry, &key, &out_dir).await;
        assert_eq!(
            status,
            ObservedStatus::Idle,
            "a job already cancelled at shutdown must not run at all"
        );
        assert!(
            !tmp_root.is_dir(),
            "the worker must discard a cancelled job before ever creating a worktree \
             checkout for it — `tmp_root` should never even have been created"
        );
    }

    #[tokio::test]
    async fn wait_until_idle_returns_immediately_when_nothing_is_processing() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let store = Store::open_in_memory().expect("open store");
        let config = test_config(tmp.path().join("storybook"));
        let service = Arc::new(serpiff_core::session::SessionService::new(store, config));
        let registry = StorybookRegistry::new(service);

        let start = std::time::Instant::now();
        registry.wait_until_idle(Duration::from_secs(5)).await;
        assert!(
            start.elapsed() < Duration::from_secs(1),
            "an idle registry must not wait out any part of the timeout"
        );
    }

    #[tokio::test]
    async fn wait_until_idle_wakes_up_once_the_current_job_settles_instead_of_only_timing_out() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let store = Store::open_in_memory().expect("open store");
        let config = test_config(tmp.path().join("storybook"));
        let service = Arc::new(serpiff_core::session::SessionService::new(store, config));
        let registry = StorybookRegistry::new(service);

        // Drives `processing`/`settled` directly (this test lives inside
        // `storybook`'s own `mod tests`, so it can) rather than via a real
        // job — a real `run_build` either finishes near-instantly (no
        // lockfile) or would need a real subprocess to actually stay
        // `Building` for a controllable moment, neither of which would
        // reliably exercise the "still running" branch this test is for.
        registry.processing.store(true, Ordering::SeqCst);
        let registry_for_settle = Arc::clone(&registry);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            registry_for_settle
                .processing
                .store(false, Ordering::SeqCst);
            registry_for_settle.settled.notify_waiters();
        });

        let start = std::time::Instant::now();
        registry.wait_until_idle(Duration::from_secs(10)).await;
        let elapsed = start.elapsed();
        assert!(
            elapsed >= Duration::from_millis(100),
            "must not return before the job actually settled, got {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(5),
            "must wake up promptly on `settled` rather than waiting out the full \
             10s timeout, got {elapsed:?}"
        );
    }
}
