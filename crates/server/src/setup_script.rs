//! The per-repository setup script (docs/design.md §39, Issue #416): a shell
//! script run each time a managed worktree is given to a session (and when its
//! directory is made again), in the background, so the worktree has what the
//! language servers need (a `.env`, `node_modules`, generated code).
//!
//! [`SetupHub`] owns the runs in progress (at most one per session). A run is
//! a task that
//!
//! 1. stops the session's Head scope language servers (a no-op for a new
//!    session; the `Run again` case),
//! 2. runs `/bin/sh -c <script>` (Windows: the `sh.exe` of Git for Windows, §109) in the worktree with its output going to
//!    `<setup_logs_root>/<session id>.log`, and
//! 3. stores how it ended (`sessions.setup_*`) and broadcasts
//!    [`Event::SessionUpdated`].
//!
//! While a run is in the hub, `routes::lsp` answers a Head scope request with
//! a 503 `preparing: "setup"` instead of starting a language server
//! ([`SetupHub::is_running`]). So does a *reservation*: a worktree made again
//! by a refresh reserves its session before the directory is made and keeps
//! the reservation until the run is registered, so no language server starts in
//! the gap (§39, Issue #779; [`install_recreation_hook`]).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serpiff_core::lsp::LspManager;
use serpiff_core::session::{SessionService, WorktreeRecreationHook};
use serpiff_core::store::{
    RepoRecord, SessionId, SessionRecord, SetupReason, SetupState, SetupStatus, WorktreeMode,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::blocking_core;
use crate::state::{AppState, Event};

/// How long a run may take before its process tree is killed (§39 "実行環境").
pub const SETUP_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// The most the log file holds; the rest of the output is discarded (§39
/// "状態とログ").
pub const LOG_LIMIT: u64 = 1024 * 1024;

/// How much of the log's end `GET .../setup/log` returns.
pub const LOG_TAIL: u64 = 256 * 1024;

/// How long the output is read after the shell is gone (or killed): a
/// descendant that outlived it may keep the pipes open.
const DRAIN: Duration = Duration::from_secs(2);

/// How long [`SetupHub::stop`] waits for a run to end after asking it to.
const STOP_WAIT: Duration = Duration::from_secs(15);

/// The line written after the log hit [`LOG_LIMIT`].
const TRUNCATED_NOTE: &str =
    "\n[serpiff] The log reached 1 MiB; the rest of the output was discarded.\n";

/// Why a run is asked to stop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopKind {
    /// `POST .../setup/cancel`, or a `Run again` over it: ends `canceled`.
    Cancel,
    /// The session is being deleted (or its worktree removed): ends
    /// `canceled`, the row is about to go.
    Delete,
    /// The session's worktree goes to another session (docs/design.md §42):
    /// ends `canceled`, the session itself goes on. Not `failed`: nothing the
    /// script did is to blame.
    Release,
    /// The server is shutting down: ends `failed` (`interrupted`), like a run
    /// a killed server left behind ([`serpiff_core::store::Store::fail_interrupted_setup_runs`]).
    Shutdown,
}

/// Why [`SetupHub::start`] did not start a run.
#[derive(Debug)]
pub enum StartError {
    /// A run for this session is in progress, or about to be (reserved).
    AlreadyRunning,
    /// The reservation this start was to consume is not the session's any more
    /// (a newer one replaced it, or it was dropped): another start owns it.
    Superseded,
    /// The repository has no script.
    NoScript,
    /// The session is being deleted (or its worktree removed) or the server
    /// is stopping: no run starts ([`SetupHub::stop_session`]).
    Closed,
    /// The session has no worktree (docs/design.md §42): there is no
    /// directory to run in.
    NoWorktree,
    /// Storing the `running` state failed (the session is gone, say).
    Store(serpiff_core::Error),
}

struct StopSignal {
    token: CancellationToken,
    kind: Mutex<Option<StopKind>>,
}

impl StopSignal {
    fn kind(&self) -> StopKind {
        self.kind
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .unwrap_or(StopKind::Cancel)
    }
}

struct ActiveRun {
    generation: u64,
    stop: Arc<StopSignal>,
    /// `true` once the run has stored its end and left the hub.
    done: watch::Receiver<bool>,
}

#[derive(Default)]
struct Inner {
    runs: HashMap<SessionId, ActiveRun>,
    /// Sessions whose worktree is being made again and whose run is about to
    /// start (§39): [`SetupHub::is_running`] counts them. Each carries the
    /// generation [`SetupHub::reserve`] returned; only that generation may
    /// consume or drop it ([`SetupHub::release_if`], the claim of
    /// [`SetupHub::start_with`]). Dropped without a claim by
    /// [`SetupHub::stop_session`] and [`SetupHub::stop_all`].
    reserved: HashMap<SessionId, u64>,
    /// Sessions [`SetupHub::stop_session`] closed: no run starts for them.
    closed: HashSet<SessionId>,
    /// [`SetupHub::stop_all`] ran: no run starts at all.
    shut: bool,
}

/// The setup script runs in progress, and the time limit they run under.
pub struct SetupHub {
    /// Milliseconds.
    timeout_ms: AtomicU64,
    inner: Mutex<Inner>,
    next_generation: AtomicU64,
    /// Runs in a run's task once it is registered, before the record is read
    /// again (tests: change the session at exactly that point).
    #[cfg(test)]
    #[allow(clippy::type_complexity)]
    after_registered: Mutex<Option<Box<dyn Fn(SessionId) + Send + Sync>>>,
}

impl Default for SetupHub {
    fn default() -> Self {
        SetupHub::with_timeout(SETUP_TIMEOUT)
    }
}

impl SetupHub {
    /// A hub whose runs are killed after `timeout`. [`SetupHub::default`] uses
    /// [`SETUP_TIMEOUT`].
    pub fn with_timeout(timeout: Duration) -> Self {
        SetupHub {
            timeout_ms: AtomicU64::new(timeout.as_millis() as u64),
            inner: Mutex::new(Inner::default()),
            next_generation: AtomicU64::new(1),
            #[cfg(test)]
            after_registered: Mutex::new(None),
        }
    }

    /// Changes the time limit of the runs started from now on (tests).
    pub fn set_timeout(&self, timeout: Duration) {
        self.timeout_ms
            .store(timeout.as_millis() as u64, Ordering::Relaxed);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether a run for `id` is in progress, or about to be (reserved).
    pub fn is_running(&self, id: SessionId) -> bool {
        let inner = self.lock();
        inner.runs.contains_key(&id) || inner.reserved.contains_key(&id)
    }

    /// Reserves `id` for a run that is about to start (its worktree is being
    /// made again): [`SetupHub::is_running`] is true until the reservation is
    /// consumed or dropped. A reservation already there is replaced by a new
    /// generation, which the older owner can no longer consume or drop.
    /// Nothing is reserved for a closed session or after
    /// [`SetupHub::stop_all`]; returns the generation, or `None`.
    pub fn reserve(&self, id: SessionId) -> Option<u64> {
        let mut inner = self.lock();
        if inner.shut || inner.closed.contains(&id) {
            return None;
        }
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);
        inner.reserved.insert(id, generation);
        Some(generation)
    }

    /// Drops `id`'s reservation if it is still generation `generation` (a
    /// newer owner's is left alone).
    pub fn release_if(&self, id: SessionId, generation: u64) {
        let mut inner = self.lock();
        if inner.reserved.get(&id) == Some(&generation) {
            inner.reserved.remove(&id);
        }
    }

    /// `id`'s reservation, as its generation.
    pub fn reservation(&self, id: SessionId) -> Option<u64> {
        self.lock().reserved.get(&id).copied()
    }

    /// Starts the repository's script in `session`'s worktree, in the
    /// background, and returns the `running` state (already stored). The
    /// caller has checked that the session is managed.
    ///
    /// The run is registered and its task spawned before anything is awaited,
    /// and the task owns everything from there (storing `running`, the end,
    /// leaving the hub), so a caller dropped while waiting here (a client that
    /// went away) leaves neither a stuck mark nor a stuck `running` row.
    ///
    /// A reserved session counts as running ([`StartError::AlreadyRunning`]):
    /// a manual `Run` never takes a reservation of the worktree being made
    /// again, which only that path's own start consumes.
    pub async fn start(
        &self,
        state: &AppState,
        session: &SessionRecord,
        repo: &RepoRecord,
    ) -> Result<SetupState, StartError> {
        self.start_with(SetupCtx::from(state), session, repo, None)
            .await
    }

    /// [`SetupHub::start`] for the owner of reservation `claim` (the start
    /// after a worktree was made again). The reservation is consumed whatever
    /// the result, but only if it is still `claim`'s: otherwise
    /// [`StartError::Superseded`] and nothing is touched.
    async fn start_with(
        &self,
        state: SetupCtx,
        session: &SessionRecord,
        repo: &RepoRecord,
        claim: Option<u64>,
    ) -> Result<SetupState, StartError> {
        let id = session.id;
        // Never `current_dir("")`: the script would run wherever the server is.
        if session.worktree_path.as_os_str().is_empty() {
            if let Some(claim) = claim {
                self.release_if(id, claim);
            }
            return Err(StartError::NoWorktree);
        }
        let Some(script) = repo.setup_script.clone() else {
            if let Some(claim) = claim {
                self.release_if(id, claim);
            }
            return Err(StartError::NoScript);
        };
        let stop = Arc::new(StopSignal {
            token: CancellationToken::new(),
            kind: Mutex::new(None),
        });
        let (done_tx, done_rx) = watch::channel(false);
        let (ready_tx, ready_rx) = oneshot::channel();
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);
        {
            let mut inner = self.lock();
            // The run takes the reservation's place under one lock, so
            // `is_running` never reads false in between.
            match (claim, inner.reserved.get(&id).copied()) {
                (Some(claim), Some(held)) if claim == held => {
                    inner.reserved.remove(&id);
                }
                (Some(_), _) => return Err(StartError::Superseded),
                (None, Some(_)) => return Err(StartError::AlreadyRunning),
                (None, None) => {}
            }
            if inner.shut || inner.closed.contains(&id) {
                return Err(StartError::Closed);
            }
            if inner.runs.contains_key(&id) {
                return Err(StartError::AlreadyRunning);
            }
            inner.runs.insert(
                id,
                ActiveRun {
                    generation,
                    stop: Arc::clone(&stop),
                    done: done_rx,
                },
            );
        }
        let job = Job {
            id,
            script,
            worktree: session.worktree_path.clone(),
            repo_path: repo.path.clone(),
            log: log_path(&state.service.config().setup_logs_root, id),
            timeout: Duration::from_millis(self.timeout_ms.load(Ordering::Relaxed)),
            generation,
            stop,
        };
        tokio::spawn(run_job(state, job, done_tx, ready_tx));
        match ready_rx.await {
            Ok(Ok(())) => Ok(SetupState {
                status: SetupStatus::Running,
                exit_code: None,
                reason: None,
                finished_at: None,
            }),
            Ok(Err(e)) => Err(e),
            Err(_) => Err(StartError::Store(serpiff_core::Error::Internal(
                "the setup script task ended before it started".to_string(),
            ))),
        }
    }

    fn remove(&self, id: SessionId, generation: u64) {
        let mut inner = self.lock();
        if inner
            .runs
            .get(&id)
            .is_some_and(|run| run.generation == generation)
        {
            inner.runs.remove(&id);
        }
    }

    /// Asks `id`'s run to stop (killing its process tree) and waits until it
    /// has stored its end. Returns whether a run was in progress.
    pub async fn stop(&self, id: SessionId, kind: StopKind) -> bool {
        match self.signal(id, kind) {
            Some(mut done) => {
                wait_done(&mut done).await;
                true
            }
            None => false,
        }
    }

    /// [`SetupHub::stop`] for a session that is going away (deleted, or its
    /// worktree removed): first closes it, so a start racing this (a `Run
    /// again`, a refresh that made the worktree again) is refused instead of
    /// beginning in a worktree about to go. Same shape as the terminal's
    /// `stop_session` (docs/design.md §27).
    pub async fn stop_session(&self, id: SessionId) {
        {
            let mut inner = self.lock();
            inner.closed.insert(id);
            inner.reserved.remove(&id);
        }
        self.stop(id, StopKind::Delete).await;
    }

    /// Undoes [`SetupHub::stop_session`]'s refusal, for a deletion that failed
    /// or a worktree removal that is over (the session still exists). After a
    /// successful deletion the refusal stays.
    pub fn allow_session(&self, id: SessionId) {
        self.lock().closed.remove(&id);
    }

    /// Stops every run (the server is shutting down): no run starts any more,
    /// all are told first, then waited for together.
    pub async fn stop_all(&self) {
        let ids: Vec<SessionId> = {
            let mut inner = self.lock();
            inner.shut = true;
            inner.reserved.clear();
            inner.runs.keys().copied().collect()
        };
        let waits: Vec<_> = ids
            .into_iter()
            .filter_map(|id| self.signal(id, StopKind::Shutdown))
            .collect();
        for mut done in waits {
            wait_done(&mut done).await;
        }
    }

    /// Tells `id`'s run to stop; its `done` channel, or `None` without a run.
    fn signal(&self, id: SessionId, kind: StopKind) -> Option<watch::Receiver<bool>> {
        let (stop, done) = {
            let inner = self.lock();
            let run = inner.runs.get(&id)?;
            (Arc::clone(&run.stop), run.done.clone())
        };
        stop.kind
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_insert(kind);
        stop.token.cancel();
        Some(done)
    }
}

async fn wait_done(done: &mut watch::Receiver<bool>) {
    let _ = tokio::time::timeout(STOP_WAIT, done.wait_for(|done| *done)).await;
}

/// Where session `id`'s setup log is.
pub fn log_path(root: &Path, id: SessionId) -> PathBuf {
    root.join(format!("{}.log", id.0))
}

/// Where the previous run's log waits while the next run is being started
/// (§39 "状態とログ").
fn prev_log_path(log: &Path) -> PathBuf {
    let mut name = log.as_os_str().to_owned();
    name.push(".prev");
    PathBuf::from(name)
}

/// Removes `path` (a missing file is fine; any other failure is logged).
fn remove_file_logged(path: &Path, id: SessionId) {
    if let Err(e) = std::fs::remove_file(path)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(error = %e, session_id = id.0, "could not remove the setup log");
    }
}

/// Removes session `id`'s setup log, and the previous one set aside (a
/// missing one is fine; any other failure is logged).
pub fn remove_log(root: &Path, id: SessionId) {
    let log = log_path(root, id);
    remove_file_logged(&prev_log_path(&log), id);
    remove_file_logged(&log, id);
}

/// Sets the last run's log aside (`<id>.log.prev`) before the new run's log is
/// created over it. Returns whether there was one.
/// `Err` when it could not be set aside: creating the new log would truncate
/// it, so the run must not begin.
async fn set_previous_log_aside(log: &Path, id: SessionId) -> std::io::Result<bool> {
    match tokio::fs::rename(log, prev_log_path(log)).await {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => {
            tracing::warn!(error = %e, session_id = id.0, "setup script: previous log not set aside; not started");
            Err(e)
        }
    }
}

/// The last [`LOG_TAIL`] bytes of `path` as text, and whether the file is
/// longer than that. A missing file is an empty log.
pub async fn read_log_tail(path: &Path) -> std::io::Result<(String, bool)> {
    let mut file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((String::new(), false)),
        Err(e) => return Err(e),
    };
    let len = file.metadata().await?.len();
    let start = len.saturating_sub(LOG_TAIL);
    file.seek(std::io::SeekFrom::Start(start)).await?;
    // A run still writing may have made the file longer than `len`.
    let mut bytes = Vec::with_capacity((len - start) as usize);
    file.take(LOG_TAIL).read_to_end(&mut bytes).await?;
    let truncated = start > 0;
    // The cut may fall inside a character: start at the next boundary.
    let skip = if truncated {
        bytes
            .iter()
            .take(4)
            .take_while(|byte| **byte & 0b1100_0000 == 0b1000_0000)
            .count()
    } else {
        0
    };
    Ok((
        String::from_utf8_lossy(&bytes[skip..]).into_owned(),
        truncated,
    ))
}

/// What a run needs of the server. Not an [`AppState`]: the recreation hook
/// lives in the service it would otherwise own, so it holds the service only
/// weakly and builds one of these when a run starts.
#[derive(Clone)]
pub(crate) struct SetupCtx {
    service: Arc<SessionService>,
    events: broadcast::Sender<Event>,
    lsp: Arc<LspManager>,
    setup: Arc<SetupHub>,
    call_marks: Arc<crate::call_marks::CallMarkCache>,
}

impl From<&AppState> for SetupCtx {
    fn from(state: &AppState) -> Self {
        SetupCtx {
            service: Arc::clone(&state.service),
            events: state.events.clone(),
            lsp: Arc::clone(&state.lsp),
            setup: Arc::clone(&state.setup),
            call_marks: Arc::clone(&state.call_marks),
        }
    }
}

/// Makes the service tell the hub when a refresh makes a managed worktree's
/// directory again (§39, Issue #779): before the directory is made, a
/// repository with a script reserves the session ([`SetupHub::reserve`]); once
/// it is back, the run starts in a task of its own, without waiting for the
/// rest of the refresh; if it could not be made, the reservation goes. Replaces
/// an earlier hook of `service`.
pub(crate) fn install_recreation_hook(
    service: &Arc<SessionService>,
    setup: &Arc<SetupHub>,
    events: &broadcast::Sender<Event>,
    lsp: &Arc<LspManager>,
    call_marks: &Arc<crate::call_marks::CallMarkCache>,
) {
    service.set_worktree_recreation_hook(Some(Arc::new(RecreationHook {
        service: Arc::downgrade(service),
        events: events.clone(),
        lsp: Arc::clone(lsp),
        setup: Arc::clone(setup),
        call_marks: Arc::clone(call_marks),
        reserved: Default::default(),
    })));
}

struct RecreationHook {
    service: Weak<SessionService>,
    events: broadcast::Sender<Event>,
    lsp: Arc<LspManager>,
    setup: Arc<SetupHub>,
    call_marks: Arc<crate::call_marks::CallMarkCache>,
    /// The generation each session's latest `before` reserved, for its `after`.
    reserved: Mutex<HashMap<SessionId, u64>>,
}

impl RecreationHook {
    fn generations(&self) -> std::sync::MutexGuard<'_, HashMap<SessionId, u64>> {
        self.reserved.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl WorktreeRecreationHook for RecreationHook {
    // Called with the session's lock held, from a blocking thread: only the
    // store is read here, never the session lock.
    fn before(&self, session: &SessionRecord) {
        // A newer recreation owns the session from here on, with or without
        // a reservation of its own.
        self.generations().remove(&session.id);
        if session.worktree_mode != WorktreeMode::Managed {
            return;
        }
        let Some(service) = self.service.upgrade() else {
            return;
        };
        match service.store().get_repo(session.repo_id) {
            Ok(Some(repo)) if repo.setup_script.is_some() => {
                if let Some(generation) = self.setup.reserve(session.id) {
                    self.generations().insert(session.id, generation);
                }
            }
            Ok(_) => {}
            Err(e) => {
                tracing::warn!(error = %e, session_id = session.id.0, "setup script: repo not read");
            }
        }
    }

    fn after(&self, session: &SessionRecord, recreated: bool) {
        let id = session.id;
        if recreated {
            // The call marks were found against the old directory (§72).
            self.call_marks.clear(id);
        }
        let Some(generation) = self.generations().remove(&id) else {
            return;
        };
        // Only this recreation's own reservation: a newer one (or none, after
        // the session was closed) is not ours to start or drop.
        if self.setup.reservation(id) != Some(generation) {
            return;
        }
        if !recreated {
            self.setup.release_if(id, generation);
            return;
        }
        let Some(service) = self.service.upgrade() else {
            tracing::warn!(
                session_id = id.0,
                "setup script: the service is gone (shutting down); not started"
            );
            self.setup.release_if(id, generation);
            return;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            tracing::warn!(
                session_id = id.0,
                "setup script: no runtime to start it in; not started"
            );
            self.setup.release_if(id, generation);
            return;
        };
        let ctx = SetupCtx {
            service,
            events: self.events.clone(),
            lsp: Arc::clone(&self.lsp),
            setup: Arc::clone(&self.setup),
            call_marks: Arc::clone(&self.call_marks),
        };
        handle.spawn(start_reserved(ctx, id, generation));
    }
}

/// Runs the script for session `id` whose managed worktree was made again and
/// which holds reservation `generation`. A run still going was started for the
/// directory that is gone: it is canceled (and waited for) first, so the new
/// worktree is set up too. The reservation holds meanwhile and is gone when
/// this returns: consumed by the start, or released when there is nothing to
/// start. A newer reservation (another recreation) is left to its own task.
async fn start_reserved(ctx: SetupCtx, id: SessionId, generation: u64) {
    let session = match blocking_core(&ctx.service, move |s| {
        s.store()
            .get_session(id)?
            .ok_or(serpiff_core::Error::NotFound("session", id.0))
    })
    .await
    {
        Ok(session) => session,
        Err(e) => {
            tracing::debug!(error = %e, session_id = id.0, "setup script: session not read");
            ctx.setup.release_if(id, generation);
            return;
        }
    };
    if session.worktree_mode != WorktreeMode::Managed {
        ctx.setup.release_if(id, generation);
        return;
    }
    ctx.setup.stop(id, StopKind::Cancel).await;
    start_if_configured(&ctx, &session, Some(generation)).await;
}

/// Starts the run; with `claim`, consuming that reservation.
async fn start_if_configured(
    state: &SetupCtx,
    session: &SessionRecord,
    claim: Option<u64>,
) -> Option<SetupState> {
    let repo_id = session.repo_id;
    let repo = match blocking_core(&state.service, move |s| {
        s.store()
            .get_repo(repo_id)?
            .ok_or(serpiff_core::Error::NotFound("repo", repo_id.0))
    })
    .await
    {
        Ok(repo) => repo,
        Err(e) => {
            tracing::warn!(error = %e, session_id = session.id.0, "setup script: repo not read");
            if let Some(claim) = claim {
                state.setup.release_if(session.id, claim);
            }
            return None;
        }
    };
    match state
        .setup
        .start_with(state.clone(), session, &repo, claim)
        .await
    {
        Ok(started) => Some(started),
        Err(StartError::AlreadyRunning) => {
            tracing::debug!(
                session_id = session.id.0,
                "setup script: a run is still going; not started"
            );
            None
        }
        Err(
            StartError::NoScript
            | StartError::Closed
            | StartError::Superseded
            | StartError::NoWorktree,
        ) => None,
        Err(StartError::Store(e)) => {
            tracing::warn!(error = %e, session_id = session.id.0, "setup script: not started");
            None
        }
    }
}

struct Job {
    id: SessionId,
    script: String,
    worktree: PathBuf,
    repo_path: PathBuf,
    log: PathBuf,
    timeout: Duration,
    generation: u64,
    stop: Arc<StopSignal>,
}

/// How a run ended.
struct Outcome {
    status: SetupStatus,
    exit_code: Option<i32>,
    reason: Option<SetupReason>,
}

impl Outcome {
    fn failed(exit_code: Option<i32>, reason: Option<SetupReason>) -> Self {
        Outcome {
            status: SetupStatus::Failed,
            exit_code,
            reason,
        }
    }

    /// The end of a run that was asked to stop.
    async fn stopped(kind: StopKind, log: &mut LogWriter) -> Self {
        match kind {
            StopKind::Shutdown => {
                log.note("serpiff stopped; the script was killed").await;
                Outcome::failed(None, Some(SetupReason::Interrupted))
            }
            StopKind::Release => {
                log.note("the worktree was given to another session; the script was killed")
                    .await;
                Outcome {
                    status: SetupStatus::Canceled,
                    exit_code: None,
                    reason: None,
                }
            }
            StopKind::Cancel | StopKind::Delete => {
                log.note("canceled; the script was killed").await;
                Outcome {
                    status: SetupStatus::Canceled,
                    exit_code: None,
                    reason: None,
                }
            }
        }
    }
}

/// Owns a run's place in the hub for the life of its task: whatever ends the
/// task (a panic included) takes the run out of the hub and wakes whoever
/// waits for it, and a run that never stored its end is closed as `failed`
/// (`interrupted`).
struct RunGuard {
    state: SetupCtx,
    id: SessionId,
    generation: u64,
    done: watch::Sender<bool>,
    /// The end was stored (or there was no `running` row to close).
    settled: bool,
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        if !self.settled {
            let _ = self.state.service.store().finish_session_setup(
                self.id,
                SetupStatus::Failed,
                None,
                Some(SetupReason::Interrupted),
            );
            let _ = self.state.events.send(Event::SessionUpdated {
                session_id: self.id,
            });
        }
        self.state.setup.remove(self.id, self.generation);
        let _ = self.done.send(true);
    }
}

async fn run_job(
    state: SetupCtx,
    job: Job,
    done: watch::Sender<bool>,
    ready: oneshot::Sender<Result<(), StartError>>,
) {
    let id = job.id;
    let mut guard = RunGuard {
        state: state.clone(),
        id,
        generation: job.generation,
        done,
        settled: true,
    };
    // Registered in the hub, so the pool counts the session as in use from
    // here: look at the record once more. If its worktree is not the one this
    // run was asked for any more (it went to another session, docs/design.md
    // §42), nothing starts in that directory. Here, not in `start_with`, so a
    // caller dropped meanwhile leaves nothing registered (the guard cleans up).
    #[cfg(test)]
    if let Some(hook) = &*state.setup.after_registered.lock().unwrap() {
        hook(id);
    }
    let current = blocking_core(&state.service, move |s| {
        Ok(s.store().get_session(id)?.map(|s| s.worktree_path))
    })
    .await;
    if !matches!(&current, Ok(Some(path)) if *path == job.worktree) {
        let _ = ready.send(Err(StartError::NoWorktree));
        return;
    }
    // The last run's log is set aside, the new one created, and `running`
    // stored; only then is the old one dropped, so a reader never sees the old
    // log next to the new run, and a run that cannot begin leaves the old log
    // where it was (§39 "状態とログ", Issue #779).
    let had_previous = match set_previous_log_aside(&job.log, id).await {
        Ok(had_previous) => had_previous,
        Err(e) => {
            let _ = ready.send(Err(StartError::Store(e.into())));
            return;
        }
    };
    let mut log = LogWriter::create(&job.log).await;
    if let Err(e) = blocking_core(&state.service, move |s| s.store().begin_session_setup(id)).await
    {
        drop(log);
        remove_file_logged(&job.log, id);
        if had_previous && let Err(e) = tokio::fs::rename(prev_log_path(&job.log), &job.log).await {
            tracing::warn!(error = %e, session_id = id.0, "setup script: previous log not put back");
        }
        let _ = ready.send(Err(StartError::Store(e)));
        return;
    }
    remove_file_logged(&prev_log_path(&job.log), id);
    guard.settled = false;
    let _ = ready.send(Ok(()));
    let _ = state.events.send(Event::SessionUpdated { session_id: id });

    // The language servers of this session's Head scope stop first (a new
    // session has none): they would otherwise watch the worktree change under
    // them. The next request starts them again once the run is over. A stop
    // that arrives meanwhile ends the run before the shell is started.
    // The marks found against the worktree as it was (docs/design.md §72);
    // dropped first, so no work of the servers about to stop starts one again.
    state.call_marks.clear(id);
    tokio::select! {
        _ = state.lsp.restart(id) => {}
        _ = job.stop.token.cancelled() => {}
    }
    let outcome = if job.stop.token.is_cancelled() {
        Outcome::stopped(job.stop.kind(), &mut log).await
    } else {
        execute(&job, &mut log).await
    };
    log.finish().await;

    let (status, code, reason) = (outcome.status, outcome.exit_code, outcome.reason);
    let stored = blocking_core(&state.service, move |s| {
        s.store().finish_session_setup(id, status, code, reason)
    })
    .await;
    guard.settled = stored.is_ok();
    // Out of the hub only after the end is stored: whoever sees the run gone
    // reads the final state.
    state.setup.remove(id, job.generation);
    match stored {
        Ok(true) => {
            let _ = state.events.send(Event::SessionUpdated { session_id: id });
        }
        // The session was deleted meanwhile.
        Ok(false) => {}
        Err(e) => {
            tracing::warn!(error = %e, session_id = id.0, "setup script: could not store the end");
        }
    }
}

/// A bounded writer of the log file. A log that cannot be written is dropped
/// (the run goes on).
struct LogWriter {
    file: Option<tokio::fs::File>,
    written: u64,
    full: bool,
}

impl LogWriter {
    async fn create(path: &Path) -> Self {
        let file = async {
            if let Some(dir) = path.parent() {
                tokio::fs::create_dir_all(dir).await?;
            }
            // Truncates: a run again overwrites the last log.
            tokio::fs::File::create(path).await
        }
        .await;
        match file {
            Ok(file) => LogWriter {
                file: Some(file),
                written: 0,
                full: false,
            },
            Err(e) => {
                tracing::warn!(error = %e, path = %path.display(), "setup script: no log file");
                LogWriter {
                    file: None,
                    written: 0,
                    full: false,
                }
            }
        }
    }

    /// Appends script output, up to [`LOG_LIMIT`] in all.
    async fn output(&mut self, mut bytes: &[u8]) {
        if self.full || self.file.is_none() {
            return;
        }
        let room = LOG_LIMIT - self.written;
        let mut cut = false;
        if bytes.len() as u64 > room {
            bytes = &bytes[..room as usize];
            cut = true;
        }
        self.write(bytes).await;
        self.written += bytes.len() as u64;
        if cut {
            self.full = true;
            self.write(TRUNCATED_NOTE.as_bytes()).await;
        }
    }

    /// A line of serpiff's own (never cut by the limit).
    async fn note(&mut self, text: &str) {
        let mut line = String::new();
        if self.written > 0 && !self.full {
            line.push('\n');
        }
        line.push_str("[serpiff] ");
        line.push_str(text);
        line.push('\n');
        self.write(line.as_bytes()).await;
    }

    async fn write(&mut self, bytes: &[u8]) {
        let Some(file) = self.file.as_mut() else {
            return;
        };
        if let Err(e) = file.write_all(bytes).await {
            tracing::warn!(error = %e, "setup script: writing the log failed; dropping it");
            self.file = None;
        }
    }

    async fn finish(&mut self) {
        if let Some(file) = self.file.as_mut() {
            let _ = file.flush().await;
        }
    }
}

/// The `sh` that runs the script (docs/design.md §109): `/bin/sh` on Unix; on Windows the
/// `sh.exe` of Git for Windows, found from where `git` is installed, else one on PATH.
fn find_shell() -> Result<PathBuf, String> {
    if !cfg!(windows) {
        return Ok(PathBuf::from("/bin/sh"));
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    let dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
    // Where Git for Windows installs itself: for everyone, for everyone (32-bit), per user.
    let roots = [
        std::env::var_os("ProgramFiles").map(|p| PathBuf::from(p).join("Git")),
        std::env::var_os("ProgramFiles(x86)").map(|p| PathBuf::from(p).join("Git")),
        std::env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join("Programs").join("Git")),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>();
    find_windows_sh(&dirs, &roots).ok_or_else(|| {
        "sh.exe was not found: install Git for Windows (the setup script runs with its sh.exe)"
            .to_string()
    })
}

/// The Git for Windows install root a `git.exe` in `dir` belongs to, from its known layouts:
/// `<root>\cmd`, `<root>\bin` and `<root>\mingw64\bin` (also `mingw32`, `clangarm64`). Any other
/// place (a scoop shim, say) says nothing about where `sh.exe` is.
fn git_root_of(dir: &Path) -> Option<PathBuf> {
    let name = dir.file_name()?.to_string_lossy().to_ascii_lowercase();
    let parent = dir.parent()?;
    match name.as_str() {
        "cmd" => Some(parent.to_path_buf()),
        "bin" => {
            let up = parent.file_name()?.to_string_lossy().to_ascii_lowercase();
            if matches!(up.as_str(), "mingw64" | "mingw32" | "clangarm64") {
                Some(parent.parent()?.to_path_buf())
            } else {
                Some(parent.to_path_buf())
            }
        }
        _ => None,
    }
}

/// [`find_shell`]'s Windows lookup over explicit directories: the `sh.exe` of the install a
/// `git.exe` on PATH belongs to ([`git_root_of`]), then any `sh.exe` on PATH, then `bin\sh.exe`
/// of each of `install_roots`. Relative and empty PATH entries are not searched (they would run
/// whatever the current directory holds).
fn find_windows_sh(path_dirs: &[PathBuf], install_roots: &[PathBuf]) -> Option<PathBuf> {
    let dirs: Vec<&PathBuf> = path_dirs.iter().filter(|d| d.is_absolute()).collect();
    let in_root = |root: &Path| {
        ["bin", "usr/bin"]
            .iter()
            .map(|sub| root.join(sub).join("sh.exe"))
            .find(|sh| sh.is_file())
    };
    for dir in &dirs {
        if dir.join("git.exe").is_file()
            && let Some(sh) = git_root_of(dir).and_then(|root| in_root(&root))
        {
            return Some(sh);
        }
    }
    if let Some(sh) = dirs
        .iter()
        .map(|dir| dir.join("sh.exe"))
        .find(|sh| sh.is_file())
    {
        return Some(sh);
    }
    install_roots.iter().find_map(|root| in_root(root))
}

/// Runs the script to its end and reports how it ended.
async fn execute(job: &Job, log: &mut LogWriter) -> Outcome {
    let shell = match find_shell() {
        Ok(shell) => shell,
        Err(why) => {
            log.note(&why).await;
            return Outcome::failed(None, Some(SetupReason::Spawn));
        }
    };
    let mut command = serpiff_lsp::process::tokio_command(&shell);
    command
        .arg("-c")
        .arg(&job.script)
        .current_dir(&job.worktree)
        .env("SERPIFF_WORKTREE_PATH", &job.worktree)
        .env("SERPIFF_REPO_PATH", &job.repo_path)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // Its own process group (Windows: a Job Object the shell is put in before it runs its first
    // instruction, so what `sh.exe` starts at once is in it too).
    let (mut child, tree) = match serpiff_lsp::process_tree::spawn_tree(&mut command) {
        Ok(spawned) => spawned,
        Err(e) => {
            log.note(&format!("could not start {}: {e}", shell.display()))
                .await;
            return Outcome::failed(None, Some(SetupReason::Spawn));
        }
    };

    // stdout and stderr land in one file in the order they arrive.
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(64);
    if let Some(stdout) = child.stdout.take() {
        tokio::spawn(forward(stdout, tx.clone()));
    }
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(forward(stderr, tx.clone()));
    }
    drop(tx);

    enum End {
        Exited(std::io::Result<std::process::ExitStatus>),
        TimedOut,
        Stopped(StopKind),
    }
    let mut end: Option<End> = None;
    let mut rx_open = true;
    let timeout = tokio::time::sleep(job.timeout);
    tokio::pin!(timeout);
    // Reset to `DRAIN` from now when the shell is gone.
    let drain = tokio::time::sleep(Duration::from_secs(60 * 60 * 24 * 365));
    tokio::pin!(drain);
    loop {
        if end.is_some() && !rx_open {
            break;
        }
        tokio::select! {
            chunk = rx.recv(), if rx_open => match chunk {
                Some(bytes) => log.output(&bytes).await,
                None => rx_open = false,
            },
            status = child.wait(), if end.is_none() => {
                end = Some(End::Exited(status));
                drain.as_mut().reset(tokio::time::Instant::now() + DRAIN);
            }
            _ = &mut timeout, if end.is_none() => {
                tree.kill();
                reap(&mut child).await;
                end = Some(End::TimedOut);
                drain.as_mut().reset(tokio::time::Instant::now() + DRAIN);
            }
            _ = job.stop.token.cancelled(), if end.is_none() => {
                tree.kill();
                let kind = job.stop.kind();
                reap(&mut child).await;
                end = Some(End::Stopped(kind));
                drain.as_mut().reset(tokio::time::Instant::now() + DRAIN);
            }
            _ = &mut drain, if end.is_some() => break,
        }
    }
    // Whatever the script left running goes too (§39 "実行環境").
    tree.kill();
    drop(tree);

    match end {
        Some(End::Exited(Ok(status))) => match (status.success(), status.code()) {
            (true, _) => Outcome {
                status: SetupStatus::Succeeded,
                exit_code: Some(0),
                reason: None,
            },
            (false, Some(code)) => Outcome::failed(Some(code), None),
            (false, None) => {
                log.note("the script was killed by a signal").await;
                Outcome::failed(None, Some(SetupReason::Signal))
            }
        },
        Some(End::Exited(Err(e))) => {
            log.note(&format!("waiting for the script failed: {e}"))
                .await;
            Outcome::failed(None, Some(SetupReason::Spawn))
        }
        Some(End::TimedOut) => {
            log.note(&format!(
                "the script did not finish within {} minutes; its processes were killed",
                job.timeout.as_secs() / 60
            ))
            .await;
            Outcome::failed(None, Some(SetupReason::Timeout))
        }
        Some(End::Stopped(kind)) => Outcome::stopped(kind, log).await,
        None => Outcome::failed(None, Some(SetupReason::Spawn)),
    }
}

/// Waits (briefly) for a killed shell to be gone.
async fn reap(child: &mut tokio::process::Child) {
    let _ = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
}

/// Sends what `reader` yields to `tx` until it ends.
async fn forward(mut reader: impl AsyncRead + Unpin, tx: mpsc::Sender<Vec<u8>>) {
    let mut buf = vec![0u8; 8 * 1024];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(n) => {
                if tx.send(buf[..n].to_vec()).await.is_err() {
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod shell_tests {
    use super::{find_windows_sh, git_root_of};
    use std::fs;
    use std::path::Path;

    fn touch(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"").unwrap();
    }

    #[test]
    fn sh_is_found_from_the_known_git_layouts() {
        for git in ["cmd/git.exe", "bin/git.exe", "mingw64/bin/git.exe"] {
            let root = tempfile::tempdir().unwrap();
            touch(&root.path().join("bin/sh.exe"));
            touch(&root.path().join(git));
            let dir = root.path().join(git).parent().unwrap().to_path_buf();
            assert_eq!(
                find_windows_sh(&[dir], &[]),
                Some(root.path().join("bin/sh.exe")),
                "{git}"
            );
        }
    }

    #[test]
    fn a_git_in_another_layout_says_nothing_about_sh() {
        let tmp = tempfile::tempdir().unwrap();
        // A scoop-like shim directory with a sh.exe two levels up must not be walked to.
        touch(&tmp.path().join("bin/sh.exe"));
        touch(&tmp.path().join("scoop/shims/git.exe"));
        let shims = tmp.path().join("scoop/shims");
        assert_eq!(git_root_of(&shims), None);
        assert_eq!(find_windows_sh(&[shims], &[]), None);
    }

    #[test]
    fn sh_on_path_then_the_install_roots_then_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = [tmp.path().join("tools")];
        let roots = [tmp.path().join("pf/Git")];
        assert_eq!(find_windows_sh(&bin, &roots), None);
        touch(&roots[0].join("bin/sh.exe"));
        assert_eq!(
            find_windows_sh(&bin, &roots),
            Some(roots[0].join("bin/sh.exe"))
        );
        touch(&bin[0].join("sh.exe"));
        assert_eq!(find_windows_sh(&bin, &roots), Some(bin[0].join("sh.exe")));
    }

    #[test]
    fn relative_path_entries_are_not_searched() {
        // Whatever the current directory holds, "" and "." are skipped.
        let dirs = [std::path::PathBuf::new(), ".".into()];
        assert_eq!(find_windows_sh(&dirs, &[]), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// docs/design.md §42: a run whose session's worktree changed after it
    /// was registered does not start in the old directory.
    #[tokio::test]
    async fn a_run_whose_worktree_changed_before_it_began_is_not_started() {
        use serpiff_core::config::{Config, TokenSource};
        use serpiff_core::session::{CreateSession, SessionKind};
        use serpiff_core::store::{NewRepo, Store};
        use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

        let (repo_dir, _repo) = init_repo();
        write_file(repo_dir.path(), "a.txt", "hello\n");
        commit_all(repo_dir.path(), "init");
        run(repo_dir.path(), &["checkout", "-q", "-b", "feature"]);
        write_file(repo_dir.path(), "a.txt", "changed\n");
        commit_all(repo_dir.path(), "feature work");
        run(repo_dir.path(), &["checkout", "-q", "main"]);
        let tmp = tempfile::tempdir().unwrap();
        let w = tmp.path();
        let config = Config {
            port: 3939,
            poll_interval_secs: 60,
            worktree_root: w.to_path_buf(),
            github_token: TokenSource::Env,
            max_diff_lines: 20_000,
            max_diff_bytes: 5 * 1024 * 1024,
            max_image_bytes: 10 * 1024 * 1024,
            lfs_cache_dir: w.join("lfs-cache"),
            cargo_target_root: w.join("cargo-target"),
            kotlin_lsp_root: w.join("kotlin-lsp"),
            swiftpm_scratch_root: w.join("swiftpm-scratch"),
            jdtls_data_root: w.join("jdtls"),
            roslyn_artifacts_root: w.join("csharp"),
            clangd_data_root: w.join("cpp"),
            xcode_data_root: w.join("xcode"),
            lsp_orphans_root: w.join("lsp-orphans"),
            setup_logs_root: w.join("setup-logs"),
            storybook_root: w.join("storybook"),
            bot_avatars_root: w.join("bot-avatars"),
            lsp: Default::default(),
            github_viewed_sync: true,
            max_commit_worktrees: 1,
            max_managed_worktrees: 3,
            develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
            suggestions: Default::default(),
        };
        let service = Arc::new(SessionService::new(
            Store::open_in_memory().unwrap(),
            config,
        ));
        let repo_id = service
            .store()
            .insert_repo(&NewRepo {
                path: repo_dir.path().to_path_buf(),
                owner: "o".to_string(),
                name: "r".to_string(),
                worktree_root: None,
            })
            .unwrap();
        service
            .store()
            .set_repo_setup_script(repo_id, Some("touch ran.txt"))
            .unwrap();
        let session = service
            .create_session(CreateSession {
                repo_id,
                kind: SessionKind::LocalBranch {
                    name: "feature".to_string(),
                },
                title: None,
                base_ref: Some("main".to_string()),
                external_worktree: None,
            })
            .unwrap();
        let old = w.join("old");
        std::fs::create_dir_all(&old).unwrap();
        service
            .store()
            .set_session_worktree_path(session.id, &old)
            .unwrap();
        let session = service.store().get_session(session.id).unwrap().unwrap();
        let repo = service.store().get_repo(repo_id).unwrap().unwrap();

        let hub = Arc::new(SetupHub::default());
        let for_hook = Arc::clone(&service);
        *hub.after_registered.lock().unwrap() = Some(Box::new(move |id| {
            // The slot goes to another session at exactly this point.
            for_hook
                .store()
                .set_session_worktree_path(id, Path::new(""))
                .unwrap();
        }));
        let (events, _rx) = broadcast::channel(8);
        let ctx = SetupCtx {
            service: Arc::clone(&service),
            events,
            lsp: Arc::new(LspManager::new(crate::lsp_manager_config(service.config()))),
            setup: Arc::clone(&hub),
            call_marks: Default::default(),
        };

        let result = hub.start_with(ctx, &session, &repo, None).await;
        assert!(matches!(result, Err(StartError::NoWorktree)), "{result:?}");
        assert!(!hub.is_running(session.id));
        assert!(!old.join("ran.txt").exists());
        assert_eq!(
            service
                .store()
                .get_session(session.id)
                .unwrap()
                .unwrap()
                .setup,
            None
        );
    }

    #[tokio::test]
    async fn a_missing_log_is_an_empty_one() {
        let dir = tempfile::tempdir().unwrap();
        let (log, truncated) = read_log_tail(&dir.path().join("none.log")).await.unwrap();
        assert_eq!((log.as_str(), truncated), ("", false));
    }

    #[tokio::test]
    async fn a_short_log_is_returned_whole() {
        let dir = tempfile::tempdir().unwrap();
        let path = log_path(dir.path(), SessionId(3));
        tokio::fs::write(&path, "hello\nworld\n").await.unwrap();
        let (log, truncated) = read_log_tail(&path).await.unwrap();
        assert_eq!((log.as_str(), truncated), ("hello\nworld\n", false));
    }

    #[tokio::test]
    async fn a_long_log_returns_its_end_from_a_character_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let path = log_path(dir.path(), SessionId(3));
        // 'あ' is 3 bytes: the cut at LOG_TAIL bytes from the end falls inside
        // one, and what is returned starts at the next whole character.
        let text = format!("x{}", "あ".repeat(LOG_TAIL as usize / 3 + 10));
        tokio::fs::write(&path, &text).await.unwrap();
        let (log, truncated) = read_log_tail(&path).await.unwrap();
        assert!(truncated);
        assert!(log.chars().all(|c| c == 'あ'), "no replacement characters");
        assert!(log.len() <= LOG_TAIL as usize);
        assert!(log.len() > LOG_TAIL as usize - 3);
    }

    #[tokio::test]
    async fn the_log_writer_stops_at_the_limit_with_one_note() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a").join("1.log");
        let mut log = LogWriter::create(&path).await;
        let chunk = vec![b'x'; 400 * 1024];
        for _ in 0..4 {
            log.output(&chunk).await;
        }
        log.output(b"dropped").await;
        log.finish().await;
        let bytes = std::fs::read(&path).unwrap();
        assert_eq!(bytes.len(), LOG_LIMIT as usize + TRUNCATED_NOTE.len());
        assert!(bytes.ends_with(TRUNCATED_NOTE.as_bytes()));
        assert!(!String::from_utf8_lossy(&bytes).contains("dropped"));
    }

    fn test_config(root: &Path) -> serpiff_core::config::Config {
        serpiff_core::config::Config {
            port: 3939,
            poll_interval_secs: 60,
            worktree_root: root.join("worktrees"),
            github_token: serpiff_core::config::TokenSource::Env,
            max_diff_lines: 20_000,
            max_diff_bytes: 5 * 1024 * 1024,
            max_image_bytes: 10 * 1024 * 1024,
            lfs_cache_dir: root.join("lfs-cache"),
            cargo_target_root: root.join("cargo-target"),
            kotlin_lsp_root: root.join("kotlin-lsp"),
            swiftpm_scratch_root: root.join("swiftpm-scratch"),
            jdtls_data_root: root.join("jdtls"),
            roslyn_artifacts_root: root.join("csharp"),
            clangd_data_root: root.join("cpp"),
            xcode_data_root: root.join("xcode"),
            lsp_orphans_root: root.join("lsp-orphans"),
            setup_logs_root: root.join("setup-logs"),
            storybook_root: root.join("storybook"),
            bot_avatars_root: root.join("bot-avatars"),
            lsp: Default::default(),
            github_viewed_sync: true,
            max_commit_worktrees: 1,
            max_managed_worktrees: 3,
            develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
            suggestions: Default::default(),
        }
    }

    /// A run that cannot be begun (the session row is gone) leaves the last
    /// run's log as it was, and one that can drops it (§39, Issue #779).
    #[tokio::test]
    async fn a_run_that_cannot_begin_keeps_the_previous_log() {
        let dir = tempfile::tempdir().unwrap();
        let config = test_config(dir.path());
        let logs = config.setup_logs_root.clone();
        let service = Arc::new(SessionService::new(
            serpiff_core::store::Store::open_in_memory().unwrap(),
            config,
        ));
        let lsp = Arc::new(LspManager::new(crate::lsp_manager_config(service.config())));
        let ctx = SetupCtx {
            service,
            events: broadcast::channel(8).0,
            lsp,
            setup: Arc::default(),
            call_marks: Default::default(),
        };
        let id = SessionId(41);
        let log = log_path(&logs, id);
        tokio::fs::create_dir_all(&logs).await.unwrap();
        tokio::fs::write(&log, "the last run\n").await.unwrap();

        let (done, _done_rx) = watch::channel(false);
        let (ready, ready_rx) = oneshot::channel();
        let job = Job {
            id,
            script: "true".to_string(),
            worktree: dir.path().to_path_buf(),
            repo_path: dir.path().to_path_buf(),
            log: log.clone(),
            timeout: Duration::from_secs(5),
            generation: 1,
            stop: Arc::new(StopSignal {
                token: CancellationToken::new(),
                kind: Mutex::new(None),
            }),
        };
        run_job(ctx, job, done, ready).await;
        assert!(ready_rx.await.unwrap().is_err(), "no such session row");
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "the last run\n");
        assert!(!prev_log_path(&log).exists(), "nothing left set aside");
    }

    /// A previous log that cannot be set aside would be truncated by the new
    /// one: the run does not begin.
    #[tokio::test]
    async fn a_previous_log_that_cannot_be_set_aside_stops_the_run_from_beginning() {
        let dir = tempfile::tempdir().unwrap();
        let config = test_config(dir.path());
        let logs = config.setup_logs_root.clone();
        let service = Arc::new(SessionService::new(
            serpiff_core::store::Store::open_in_memory().unwrap(),
            config,
        ));
        let lsp = Arc::new(LspManager::new(crate::lsp_manager_config(service.config())));
        let ctx = SetupCtx {
            service,
            events: broadcast::channel(8).0,
            lsp,
            setup: Arc::default(),
            call_marks: Default::default(),
        };
        let id = SessionId(42);
        let log = log_path(&logs, id);
        // A non-empty directory where the rename is to land.
        std::fs::create_dir_all(prev_log_path(&log).join("x")).unwrap();
        std::fs::write(&log, "the last run\n").unwrap();
        let (done, _done_rx) = watch::channel(false);
        let (ready, ready_rx) = oneshot::channel();
        let job = Job {
            id,
            script: "true".to_string(),
            worktree: dir.path().to_path_buf(),
            repo_path: dir.path().to_path_buf(),
            log: log.clone(),
            timeout: Duration::from_secs(5),
            generation: 1,
            stop: Arc::new(StopSignal {
                token: CancellationToken::new(),
                kind: Mutex::new(None),
            }),
        };
        run_job(ctx, job, done, ready).await;
        assert!(ready_rx.await.unwrap().is_err());
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "the last run\n");
    }

    #[tokio::test]
    async fn the_log_set_aside_goes_with_the_session() {
        let dir = tempfile::tempdir().unwrap();
        let log = log_path(dir.path(), SessionId(5));
        std::fs::write(&log, "x").unwrap();
        std::fs::write(prev_log_path(&log), "y").unwrap();
        remove_log(dir.path(), SessionId(5));
        assert!(!log.exists() && !prev_log_path(&log).exists());
    }

    #[tokio::test]
    async fn a_reservation_counts_as_running_until_it_is_consumed_or_dropped() {
        let hub = SetupHub::default();
        let id = SessionId(7);
        let generation = hub.reserve(id).unwrap();
        assert!(hub.is_running(id));
        hub.release_if(id, generation);
        assert!(!hub.is_running(id));
        // Closing the session drops it and refuses a new one.
        hub.reserve(id).unwrap();
        hub.stop_session(id).await;
        assert!(!hub.is_running(id));
        assert!(hub.reserve(id).is_none());
        hub.allow_session(id);
        // Shutting down drops every one and refuses new ones.
        hub.reserve(id).unwrap();
        hub.stop_all().await;
        assert!(!hub.is_running(id));
        assert!(hub.reserve(id).is_none());
    }

    #[tokio::test]
    async fn an_older_owner_cannot_drop_a_newer_reservation() {
        let hub = SetupHub::default();
        let id = SessionId(8);
        let first = hub.reserve(id).unwrap();
        let second = hub.reserve(id).unwrap();
        assert_ne!(first, second);
        hub.release_if(id, first);
        assert_eq!(hub.reservation(id), Some(second));
        assert!(hub.is_running(id));
        hub.release_if(id, second);
        assert_eq!(hub.reservation(id), None);
    }

    #[tokio::test]
    async fn a_hub_without_runs_has_nothing_to_stop() {
        // Nothing is running, so nothing to stop.
        let hub = SetupHub::default();
        assert!(!hub.is_running(SessionId(1)));
        assert!(!hub.stop(SessionId(1), StopKind::Cancel).await);
        hub.stop_all().await;
    }
}
