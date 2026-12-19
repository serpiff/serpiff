//! The server's part of the managed worktree pool (docs/design.md §42): what
//! starts an assignment, what waits for one, and what the pool asks of the
//! terminal, the setup script and the language servers when a session loses
//! its slot.
//!
//! The pool itself is in core (`SessionService::assign_managed_worktree`,
//! slow, so run on a blocking thread). Opening a session
//! (`GET /api/sessions/{id}?open=1`, the open requests, a terminal connection
//! with `open=1`) touches it and starts the assignment without making the
//! response wait ([`touch_and_info`]); a terminal connection then waits for it
//! ([`wait_for_worktree`]). Nothing else starts one: plain reads, automatic
//! reconnects and Head scope language server requests only wait or answer 503,
//! because open windows (and stale tabs) would take slots from each other.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serpiff_core::lsp::{LspManager, LspScope};
use serpiff_core::session::{ManagedSlotHook, SessionInfo, SessionService, WorktreeStatus};
use serpiff_core::store::{SessionId, SessionRecord};
use tokio::sync::{Notify, broadcast};

use crate::claude_chat::ClaudeChatHub;
use crate::setup_script::{SetupHub, StopKind};
use crate::state::{AppState, Event};
use crate::terminal::TerminalHub;

/// How long a terminal connection waits for the worktree to be assigned
/// before it gives up (the checkout of a large repository, a setup script's
/// reservation excluded, is minutes at the most).
pub(crate) const ASSIGNMENT_WAIT: Duration = Duration::from_secs(5 * 60);

/// What those waiting for an assignment wait on, and what an assignment
/// leaves for them. Lives in the [`TerminalHub`] (the waiters).
#[derive(Default)]
pub(crate) struct Assignments {
    /// Woken whenever an assignment ends.
    ended: Notify,
    /// Why each session's last assignment failed.
    errors: Mutex<HashMap<SessionId, String>>,
}

impl Assignments {
    /// The wait for the end of an assignment; `enable` the returned future
    /// before looking at the state it waits on.
    pub(crate) fn notified(&self) -> tokio::sync::futures::Notified<'_> {
        self.ended.notified()
    }

    /// Why `session`'s last assignment failed, if it did.
    pub(crate) fn error(&self, session: SessionId) -> Option<String> {
        self.errors.lock().unwrap().get(&session).cloned()
    }

    /// Records how `session`'s assignment ended (`None`: well, or a new one
    /// begins) and, with `wake`, wakes the waiters.
    fn end(&self, session: SessionId, error: Option<String>, wake: bool) {
        {
            let mut errors = self.errors.lock().unwrap();
            match error {
                Some(error) => errors.insert(session, error),
                None => errors.remove(&session),
            };
        }
        if wake {
            self.ended.notify_waiters();
        }
    }

    /// Forgets what is kept for a deleted session.
    pub(crate) fn forget(&self, session: SessionId) {
        self.errors.lock().unwrap().remove(&session);
    }
}

/// What an assignment needs of the server.
#[derive(Clone)]
pub(crate) struct AssignCtx {
    service: Arc<SessionService>,
    events: broadcast::Sender<Event>,
    terminal: Arc<TerminalHub>,
}

impl From<&AppState> for AssignCtx {
    fn from(state: &AppState) -> Self {
        AssignCtx {
            service: Arc::clone(&state.service),
            events: state.events.clone(),
            terminal: Arc::clone(&state.terminal),
        }
    }
}

/// Tells everyone interested that an assignment ended, whether it ended by
/// returning or by panicking: the waiting terminals and the open window of the
/// session.
struct Finish {
    ctx: AssignCtx,
    id: SessionId,
    error: Option<String>,
}

impl Drop for Finish {
    fn drop(&mut self) {
        let error = self
            .error
            .take()
            .or_else(|| std::thread::panicking().then(|| "the assignment panicked".to_string()));
        let assignments = &self.ctx.terminal.assignments;
        assignments.end(self.id, error, true);
        let _ = self.ctx.events.send(Event::SessionUpdated {
            session_id: self.id,
        });
    }
}

/// Marks `id` as being assigned and starts the assignment on a blocking
/// thread, when `id` is a managed session without a slot that is not being
/// assigned already. Returns whether it did. Call it from a blocking thread
/// (it reads the store).
///
/// Nothing that can fail or return lies between the mark and the spawn, so a
/// mark is always followed by the call that clears it.
pub(crate) fn begin(ctx: &AssignCtx, id: SessionId) -> serpiff_core::Result<bool> {
    if !ctx.service.begin_managed_assignment(id)? {
        return Ok(false);
    }
    // A new assignment: the last failure is old news.
    ctx.terminal.assignments.end(id, None, false);
    let ctx = ctx.clone();
    tokio::task::spawn_blocking(move || {
        let mut finish = Finish {
            ctx: ctx.clone(),
            id,
            error: None,
        };
        if let Err(e) = ctx.service.assign_managed_worktree(id) {
            tracing::warn!(error = %e, session_id = id.0, "could not assign a managed worktree");
            finish.error = Some(e.to_string());
        }
    });
    Ok(true)
}

/// Hands `id` a slot when that takes none from anyone (docs/design.md §42 の例外,
/// §45 「作り方」): a session made by itself for a review request, not opened.
/// Nothing is marked as opened ([`touch_and_info`] does that) and no language
/// server starts. Waits for the assignment on a blocking thread, then tells
/// the open window of the session what came of it, like [`begin`]'s. Does
/// nothing when no slot is free or can be added under the limit, and leaves
/// a session that is being assigned already (the reader opened it) to that
/// assignment. A failure is logged and kept for the session like any other.
pub(crate) async fn assign_if_free(state: &AppState, id: SessionId) {
    let ctx = AssignCtx::from(state);
    let joined = tokio::task::spawn_blocking(move || {
        match ctx.service.assign_managed_worktree_if_free(id) {
            // Nothing was handed over: nothing changed, nobody to tell.
            Ok(false) => {}
            // `Finish` tells the waiting terminals and the open window.
            Ok(true) => drop(Finish {
                ctx: ctx.clone(),
                id,
                error: None,
            }),
            Err(e) => {
                tracing::warn!(error = %e, session_id = id.0, "could not assign a managed worktree to an auto-created session");
                drop(Finish {
                    ctx: ctx.clone(),
                    id,
                    error: Some(e.to_string()),
                });
            }
        }
    })
    .await;
    if let Err(e) = joined {
        tracing::warn!(error = %e, session_id = id.0, "the assignment of an auto-created session panicked");
    }
}

/// Marks the session as just opened, starts its assignment when it needs one,
/// and reads it: the session as `GET /api/sessions/{id}` reports it, `preparing`
/// when the assignment began just now. One blocking call, in this order, so
/// the read sees both.
pub(crate) async fn touch_and_info(
    state: &AppState,
    id: SessionId,
) -> serpiff_core::Result<SessionInfo> {
    let ctx = AssignCtx::from(state);
    let hub = Arc::clone(&state.review_requests);
    crate::blocking_core(&state.service, move |service| {
        // Not while the patrol is deleting it as an unopened automatic
        // session (docs/design.md §45 「片付け」): it is gone a moment later.
        hub.open_unless_tidying(id, || service.touch(id))
            .ok_or(serpiff_core::Error::NotFound("session", id.0))??;
        begin(&ctx, id)?;
        service.session_info(id)
    })
    .await
}

/// Why [`wait_for_worktree`] gave no path.
#[derive(Debug)]
pub(crate) enum WaitFailed {
    /// The server is shutting down.
    Shutdown,
    /// The assignment did not end in time.
    TimedOut,
    /// The session has no worktree and none could be assigned.
    Failed(String),
    /// The session has no worktree and no assignment began within the grace
    /// period (or at all): the wait was not to start one.
    NoWorktree,
    /// The session's worktree is missing (the same refusal as without a pool).
    Missing,
    /// The session is gone or reading it failed.
    Other(String),
}

/// How long a connection that did not open the session waits for an
/// assignment to begin (the opening `GET` may land just after the socket).
const BEGIN_GRACE: Duration = Duration::from_secs(5);

/// The directory of `id`'s worktree, once it has one: waits while it is being
/// assigned. Starts nothing. `opened`: the caller touched the session and
/// began its assignment already ([`touch_and_info`]), so an `Unassigned`
/// session means that assignment failed ([`WaitFailed::Failed`]); otherwise
/// an `Unassigned` session is given [`BEGIN_GRACE`] for an assignment to
/// begin, then is [`WaitFailed::NoWorktree`] (§42: only a user's own request
/// starts an assignment).
pub(crate) async fn wait_for_worktree(
    state: &AppState,
    id: SessionId,
    opened: bool,
    mut on_preparing: Option<tokio::sync::oneshot::Sender<()>>,
) -> Result<PathBuf, WaitFailed> {
    let deadline = tokio::time::Instant::now() + ASSIGNMENT_WAIT;
    let mut unassigned_since: Option<tokio::time::Instant> = None;
    let mut saw_preparing = false;
    loop {
        // Registered before the state is read: an assignment that ends in
        // between wakes this wait instead of being missed.
        let notified = state.terminal.assignments.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let (status, path) =
            crate::blocking_core(&state.service, move |service| service.worktree_location(id))
                .await
                .map_err(|e| WaitFailed::Other(e.to_string()))?;
        match status {
            WorktreeStatus::Missing => return Err(WaitFailed::Missing),
            WorktreeStatus::Ok | WorktreeStatus::Stale => return Ok(path),
            WorktreeStatus::Unassigned => {
                // An assignment that was under way (or that the caller began)
                // and left no worktree failed.
                if opened || saw_preparing {
                    let why = state.terminal.assignments.error(id);
                    return Err(WaitFailed::Failed(
                        why.unwrap_or_else(|| "no worktree could be assigned".to_string()),
                    ));
                }
                let since = *unassigned_since.get_or_insert_with(tokio::time::Instant::now);
                if since.elapsed() >= BEGIN_GRACE {
                    return Err(WaitFailed::NoWorktree);
                }
                // Looked at again soon, not at the 1 second pace.
                tokio::select! {
                    _ = &mut notified => {}
                    _ = tokio::time::sleep(Duration::from_millis(200)) => {}
                    _ = tokio::time::sleep_until(deadline) => return Err(WaitFailed::TimedOut),
                    _ = state.shutdown.cancelled() => return Err(WaitFailed::Shutdown),
                }
                continue;
            }
            WorktreeStatus::Preparing => {
                saw_preparing = true;
                // Once per wait: the caller tells its client.
                if let Some(tell) = on_preparing.take() {
                    let _ = tell.send(());
                }
            }
        }
        tokio::select! {
            _ = &mut notified => {}
            // An assignment this server did not start (or a wake-up missed)
            // is found by looking again now and then.
            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            _ = tokio::time::sleep_until(deadline) => return Err(WaitFailed::TimedOut),
            _ = state.shutdown.cancelled() => return Err(WaitFailed::Shutdown),
        }
    }
}

/// What the pool asks of the server (docs/design.md §42 "固定", "入れ替えの
/// 手順"): installed on the service with
/// [`SessionService::set_managed_slot_hook`].
pub(crate) struct PoolHook {
    events: broadcast::Sender<Event>,
    terminal: Arc<TerminalHub>,
    claude_chat: Arc<ClaudeChatHub>,
    setup: Arc<SetupHub>,
    lsp: Arc<LspManager>,
    call_marks: Arc<crate::call_marks::CallMarkCache>,
}

impl PoolHook {
    pub(crate) fn install(
        service: &Arc<SessionService>,
        terminal: &Arc<TerminalHub>,
        claude_chat: &Arc<ClaudeChatHub>,
        setup: &Arc<SetupHub>,
        lsp: &Arc<LspManager>,
        call_marks: &Arc<crate::call_marks::CallMarkCache>,
        events: &broadcast::Sender<Event>,
    ) {
        service.set_managed_slot_hook(Some(Arc::new(PoolHook {
            events: events.clone(),
            terminal: Arc::clone(terminal),
            claude_chat: Arc::clone(claude_chat),
            setup: Arc::clone(setup),
            lsp: Arc::clone(lsp),
            call_marks: Arc::clone(call_marks),
        })));
    }
}

impl ManagedSlotHook for PoolHook {
    /// A command in the terminal's foreground, a Claude chat answering
    /// (docs/design.md §47), or a setup script running or about to (reserved: the worktree was just handed over, and the script
    /// is what makes it usable, so taking it away again would throw that work
    /// out).
    ///
    /// Called on a blocking thread of the runtime (the assignment runs on
    /// one), never on an async worker: the terminal is asked by blocking on
    /// the runtime.
    fn in_use(&self, session: SessionId) -> bool {
        self.terminal.command_running_blocking(session)
            || self.claude_chat.busy(session)
            || self.setup.is_running(session)
    }

    // Runs on a blocking thread of the runtime (the assignment is), under the
    // repository's assignment lock only: the record already has no path, so
    // nothing new starts in the old directory, and what started before is
    // stopped here. Only the servers' own state is touched, never the service.
    fn release(&self, session: &SessionRecord) {
        let id = session.id;
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            tracing::warn!(
                session_id = id.0,
                "no runtime to stop the session's terminal and servers in; leaving them"
            );
            return;
        };
        // The call marks were found against the directory that is going (§72);
        // before the servers stop, so no work of theirs starts one again.
        self.call_marks.clear(id);
        handle.block_on(async {
            // Not `stop_session`: the session goes on and may open again, so
            // neither the script nor the terminal is closed for good.
            self.setup.stop(id, StopKind::Release).await;
            self.lsp.stop_scope(id, LspScope::Head).await;
            self.terminal.discard_session(id).await;
            self.claude_chat.discard_session(id).await;
        });
        // The record is written: the victim's window learns its new state.
        let _ = self.events.send(Event::SessionUpdated { session_id: id });
    }
}
