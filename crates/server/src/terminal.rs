//! The embedded terminal's shells, as the server sees them (docs/design.md
//! §27, §99, Issues #415, #959 and #1492): the PTY shells of a session (the
//! ones in its layout, up to 8), each started by the first WebSocket
//! connection to it and kept running when the connection goes away.
//!
//! The shells belong to a pty host ([`crate::pty_host`]); [`TerminalHub`] is
//! the server's side of it: it refuses what must not start (a deleted session,
//! a server shutting down), keeps what the worktree pool waits on (§42), and
//! asks the host for the rest by messages. `routes::terminal` is the WebSocket
//! side: it [`attach`](TerminalHub::attach)es a connection, forwards the
//! [`Out`] messages it [`recv`](Connection::recv)s to the socket, and calls
//! [`input`](TerminalHub::input) / [`resize`](TerminalHub::resize) /
//! [`restart`](TerminalHub::restart) for what the socket sends.
//!
//! The host runs inside this process, on a task of the runtime the hub is
//! first used in, or (the app on macOS, [`TerminalHub::with_external`]) in a
//! process of its own that outlives the server. The way to it is a
//! [`HostLink`], which the Claude chats' hub shares (docs/design.md §101).

use std::collections::{BTreeMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serpiff_core::store::SessionId;

use crate::host_link::HostLink;
use crate::pty_host::protocol::{AttachFailure, RequestBody, ResponseBody};
use crate::pty_host::{self, ClientEnd, HostClient};
pub use crate::pty_host::{Connection, Out, ShellSpec};
use crate::terminal_layout::Layout;

/// How much recent output is kept and replayed to a new connection
/// (docs/design.md §27 "プロトコル").
pub use crate::pty_host::host::RING_CAPACITY;

/// How long [`TerminalHub::command_running_blocking`] waits for the host
/// before it assumes a command is running.
const COMMAND_RUNNING_TIMEOUT: Duration = Duration::from_secs(1);

/// What a shell is doing, for `GET /api/sessions/{id}/terminals`.
pub use pty_host::protocol::ShellState;

/// Why [`TerminalHub::attach`] has no connection.
#[derive(Debug)]
pub enum AttachError {
    /// The session was deleted, stopped, or the server is shutting down.
    Gone,
    /// The shell is not in the session's layout (also a layout that was
    /// dropped meanwhile): no shell is started outside it.
    NotInLayout,
    /// The shell could not be started.
    Spawn(anyhow::Error),
    /// The pty host is gone.
    HostLost,
}

impl std::fmt::Display for AttachError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AttachError::Gone => {
                write!(f, "the session was deleted or the server is shutting down")
            }
            AttachError::NotInLayout => write!(f, "the shell is not in the terminal layout"),
            AttachError::Spawn(e) => e.fmt(f),
            AttachError::HostLost => write!(f, "the terminal host is gone"),
        }
    }
}

impl std::error::Error for AttachError {}

/// Why a layout was not read or stored.
#[derive(Debug, PartialEq, Eq)]
pub enum LayoutError {
    /// The session is being deleted or stopped, or the server is shutting down.
    Refused,
    /// The layout breaks a rule of [`Layout::validate`].
    Invalid(String),
    /// The pty host is gone.
    Unavailable,
}

/// What decides, for a session a host process holds, whether it may keep its
/// shells (see [`TerminalHub::set_reconciler`]).
type Reconciler = Arc<
    dyn Fn(SessionId, Vec<PathBuf>) -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync,
>;

/// What the hub refuses, and the order the host hears things in. Both are
/// read and the request sent under the one lock, so a stop that marks a
/// session reaches the host before any request that was let through after it.
#[derive(Default)]
struct Gate {
    /// Sessions whose terminal was stopped for good (deleted). A WebSocket
    /// upgrade that was already under way when the session was deleted
    /// attaches after the stop; this keeps it from starting a shell in a
    /// worktree that is gone. Session ids are never reused.
    stopped_sessions: HashSet<SessionId>,
    /// Set by `stop_all` (the server is shutting down): no more shells.
    closed: bool,
}

impl Gate {
    fn refused(&self, session: SessionId) -> bool {
        self.closed || self.stopped_sessions.contains(&session)
    }
}

/// Runs the reconciler against what the host `client` is connected to holds.
/// Uses `client` and not the link's, which is being made.
async fn reconcile_with(
    reconciler: &Mutex<Option<Reconciler>>,
    gate: &Mutex<Gate>,
    client: &Arc<HostClient>,
) {
    let Some(keep) = reconciler.lock().unwrap().clone() else {
        return;
    };
    let Ok(reply) = client.send(RequestBody::ListShells) else {
        return;
    };
    let Ok(ResponseBody::Shells { sessions }) = reply.wait().await else {
        return;
    };
    let mut dropped = 0;
    for held in sessions {
        let refused = gate.lock().unwrap().refused(held.session);
        let cwds = held.shells.into_iter().map(|s| s.cwd).collect();
        if refused || !keep(held.session, cwds).await {
            tracing::info!(
                session_id = held.session.0,
                "the terminal of a session that must not keep it is stopped"
            );
            if let Ok(reply) = client.send(RequestBody::DiscardSession {
                session: held.session,
            }) {
                let _ = reply.wait().await;
            }
            dropped += 1;
        }
    }
    tracing::info!(dropped, "checked the terminals of the pty host process");
}

/// Every session's terminals. One per server; part of
/// [`AppState`](crate::AppState).
pub struct TerminalHub {
    /// The way to the host, shared with the Claude chats.
    link: Arc<HostLink>,
    reconciler: Arc<Mutex<Option<Reconciler>>>,
    gate: Arc<Mutex<Gate>>,
    /// Called when `stop_session` is done, for tests that check what exists
    /// at that moment (the worktree must still be there).
    #[allow(clippy::type_complexity)]
    stop_hook: Mutex<Option<Box<dyn Fn(SessionId) + Send + Sync>>>,
    /// What the connections waiting for a worktree assignment wait on
    /// (docs/design.md §42). Kept here, with the waiters, so no other shared
    /// state is needed.
    pub(crate) assignments: crate::slot_assignment::Assignments,
}

impl Default for TerminalHub {
    fn default() -> Self {
        Self::with_shell(ShellSpec::system_default())
    }
}

impl TerminalHub {
    /// A hub that runs `shell` instead of the user's (tests), in a host of
    /// this process.
    #[doc(hidden)]
    pub fn with_shell(shell: ShellSpec) -> Self {
        Self::with_link(HostLink::in_process(shell))
    }

    /// A hub whose host is at the other end of `end` (tests).
    #[doc(hidden)]
    pub fn with_transport(end: ClientEnd) -> Self {
        Self::with_link(HostLink::with_transport(end))
    }

    /// A hub whose host is a process of its own (docs/design.md §99): found
    /// at `external`'s socket and started there if it is not running.
    /// [`start`](Self::start) it before the first terminal request.
    #[cfg(target_os = "macos")]
    pub fn with_external(external: pty_host::external::External) -> Self {
        Self::with_link(HostLink::with_external(external))
    }

    /// A hub whose host is the one `link` is the way to (docs/design.md
    /// §101: the Claude chats use it too). The check of what the host holds
    /// ([`set_reconciler`](Self::set_reconciler)) is registered on the link
    /// here, so a hub made first is checked first.
    pub fn with_link(link: Arc<HostLink>) -> Self {
        let hub = TerminalHub {
            link: Arc::clone(&link),
            reconciler: Arc::new(Mutex::new(None)),
            gate: Arc::new(Mutex::new(Gate::default())),
            stop_hook: Mutex::new(None),
            assignments: Default::default(),
        };
        let reconciler = Arc::clone(&hub.reconciler);
        let gate = Arc::clone(&hub.gate);
        link.on_connect(move |client, _first| {
            let reconciler = Arc::clone(&reconciler);
            let gate = Arc::clone(&gate);
            async move { reconcile_with(&reconciler, &gate, &client).await }
        });
        hub
    }

    /// The way to the host, for what shares it.
    pub fn link(&self) -> Arc<HostLink> {
        Arc::clone(&self.link)
    }

    /// The client in use, if any.
    fn started(&self) -> Option<Arc<HostClient>> {
        self.link.started()
    }

    /// The client; see [`HostLink::client`].
    async fn client(&self) -> Arc<HostClient> {
        self.link.client().await
    }

    /// [`client`](Self::client); `force` also tries to connect again right
    /// after a connection failed (what a stop does: it must reach the host).
    async fn client_with(&self, force: bool) -> Arc<HostClient> {
        self.link.client_with(force).await
    }

    /// Connects to the host now (the first request would otherwise), so that
    /// the check of [`set_reconciler`](Self::set_reconciler) has run before
    /// any request.
    pub async fn start(&self) {
        self.link.start().await;
    }

    /// Whether the shells are in a host process of their own.
    pub fn is_external(&self) -> bool {
        self.link.is_external()
    }

    /// Sets what runs whenever a host process is connected to (at the start
    /// and after the connection was lost): the sessions it holds are listed
    /// and those that must not keep their shells are stopped and their layouts
    /// dropped (docs/design.md §99 "引き継いだ後の照合"). A session is dropped
    /// when the hub refuses it (stopped for good), or when `keep` says no.
    /// `keep` gets the session and the directories its shells were started
    /// in. Set before [`start`](Self::start).
    pub fn set_reconciler<F, Fut>(&self, keep: F)
    where
        F: Fn(SessionId, Vec<PathBuf>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = bool> + Send + 'static,
    {
        *self.reconciler.lock().unwrap() = Some(Arc::new(move |session, cwds| {
            Box::pin(keep(session, cwds)) as Pin<Box<dyn Future<Output = bool> + Send>>
        }));
    }

    /// Whether `shell` is in `session`'s layout (the WebSocket route's check
    /// before the upgrade; [`attach`](Self::attach) checks again).
    pub async fn has_shell(&self, session: SessionId, shell: &str) -> bool {
        let sent = self.client().await.send(RequestBody::HasShell {
            session,
            shell: shell.to_string(),
        });
        match sent {
            Ok(reply) => matches!(reply.wait().await, Ok(ResponseBody::Bool { value: true })),
            Err(_) => false,
        }
    }

    /// `session`'s layout, made the initial one (a tab with a pane) the first
    /// time, and the state of each of its shells. Refused for a session that is
    /// being deleted, so no layout is made for it after its stop.
    pub async fn layout(
        &self,
        session: SessionId,
    ) -> Result<(Layout, BTreeMap<String, ShellState>), LayoutError> {
        let client = self.client().await;
        let reply = {
            let gate = self.gate.lock().unwrap();
            if gate.refused(session) {
                return Err(LayoutError::Refused);
            }
            client
                .send(RequestBody::GetLayout { session })
                .map_err(|_| LayoutError::Unavailable)?
        };
        match reply.wait().await {
            Ok(ResponseBody::Layout { layout, states }) => Ok((layout, states)),
            _ => Err(LayoutError::Unavailable),
        }
    }

    /// Replaces `session`'s layout and stops the shells it no longer has
    /// (descendants too, like [`stop_session`](Self::stop_session)); their
    /// connections end. A layout without tabs closes everything: all shells
    /// stop and the layout is dropped. The last writer wins.
    pub async fn put_layout(&self, session: SessionId, layout: Layout) -> Result<(), LayoutError> {
        layout.validate().map_err(LayoutError::Invalid)?;
        let client = self.client().await;
        let reply = {
            let gate = self.gate.lock().unwrap();
            if gate.refused(session) {
                return Err(LayoutError::Refused);
            }
            client
                .send(RequestBody::PutLayout { session, layout })
                .map_err(|_| LayoutError::Unavailable)?
        };
        match reply.wait().await {
            Ok(ResponseBody::Unit) => Ok(()),
            Ok(ResponseBody::LayoutInvalid { why }) => Err(LayoutError::Invalid(why)),
            _ => Err(LayoutError::Unavailable),
        }
    }

    /// Connects to `shell` of `session`, starting it in `cwd` if this is the
    /// first connection. The connection first receives the kept output
    /// followed by [`Out::Replayed`] (and the exit, if the shell already ended), then live output. A
    /// connection that already exists for the shell is closed
    /// ([`Connection::was_replaced`]). Fails for a session that was stopped
    /// for good ([`stop_session`](Self::stop_session)) and for a shell that is
    /// not in the session's layout.
    pub async fn attach(
        &self,
        session: SessionId,
        shell: &str,
        cwd: &Path,
    ) -> Result<Connection, AttachError> {
        let client = self.client().await;
        let (reply, pending) = {
            let gate = self.gate.lock().unwrap();
            if gate.refused(session) {
                return Err(AttachError::Gone);
            }
            client
                .send_attach(RequestBody::Attach {
                    session,
                    shell: shell.to_string(),
                    cwd: cwd.to_path_buf(),
                })
                .map_err(|_| AttachError::HostLost)?
        };
        match reply.wait().await {
            Ok(ResponseBody::Attached { conn, terminal }) => {
                Ok(pending.into_connection(conn, terminal))
            }
            Ok(ResponseBody::AttachFailed {
                failure: AttachFailure::NotInLayout,
            }) => Err(AttachError::NotInLayout),
            Ok(ResponseBody::AttachFailed {
                failure: AttachFailure::Spawn { why },
            }) => Err(AttachError::Spawn(anyhow::anyhow!(why))),
            _ => Err(AttachError::HostLost),
        }
    }

    /// Queues `data` for the shell's input; never waits, so the connection's
    /// loop keeps forwarding output however stuck the shell's stdin is.
    /// Ignored for a connection that has been replaced, and while the shell is
    /// not running. If the host's queue is full the frame is dropped there
    /// (docs/design.md §27).
    pub fn input(&self, session: SessionId, shell: &str, conn: u64, data: Vec<u8>) {
        if let Some(client) = self.started() {
            client.notify(RequestBody::Input {
                session,
                shell: shell.to_string(),
                conn,
                data,
            });
        }
    }

    /// Resizes the PTY (and remembers the size for a restart).
    pub fn resize(&self, session: SessionId, shell: &str, conn: u64, cols: u16, rows: u16) {
        if let Some(client) = self.started() {
            client.notify(RequestBody::Resize {
                session,
                shell: shell.to_string(),
                conn,
                cols,
                rows,
            });
        }
    }

    /// Starts a new shell if the current one has exited. The kept output stays
    /// (the scrollback carries over); it is the old shell's, then the new
    /// one's. A no-op while the shell is running.
    pub async fn restart(&self, session: SessionId, shell: &str, conn: u64) -> anyhow::Result<()> {
        let reply = self.client().await.send(RequestBody::Restart {
            session,
            shell: shell.to_string(),
            conn,
        })?;
        match reply.wait().await? {
            ResponseBody::Unit => Ok(()),
            ResponseBody::Error { why } => Err(anyhow::anyhow!(why)),
            _ => Err(anyhow::anyhow!("unexpected answer to a restart")),
        }
    }

    /// Drops `conn` as the shell's connection (the shell keeps running).
    /// Does nothing if a newer connection already replaced it, and dropping
    /// `conn` afterwards sends nothing more.
    pub fn detach(&self, conn: &Connection) {
        conn.detach();
    }

    /// Stops all of `session`'s shells together with their descendants and
    /// forgets them (their output) and the layout. Returns once the shells were
    /// reaped, or after a timeout. A no-op for a session without
    /// terminals. Later attaches and layouts for the session are refused (until
    /// `allow_session`). Called before the session's worktree is removed or its
    /// slot goes back to the pool (docs/design.md §27 "寿命").
    pub async fn stop_session(&self, session: SessionId) {
        // Marked and sent under the one lock, so an attach racing this either
        // reaches the host first (and is stopped with the rest) or is refused.
        self.send_stop(
            |gate| {
                gate.stopped_sessions.insert(session);
            },
            || RequestBody::StopSession { session },
        )
        .await;
        if let Some(hook) = &*self.stop_hook.lock().unwrap() {
            hook(session);
        }
    }

    /// Whether any of `session`'s shells is running a command: it is alive and
    /// its terminal's foreground process group is not the shell's own
    /// (docs/design.md §42 "固定"). A shell that exited, or no terminal, is
    /// not. If that cannot be found out (the foreground cannot be read, the
    /// host does not answer) it counts as running (the safe side); where there
    /// is no such query (not unix) a living shell does.
    pub async fn command_running(&self, session: SessionId) -> bool {
        let Ok(reply) = self
            .client()
            .await
            .send(RequestBody::CommandRunning { session })
        else {
            return true;
        };
        !matches!(reply.wait().await, Ok(ResponseBody::Bool { value: false }))
    }

    /// [`command_running`](Self::command_running) for a blocking thread of the
    /// runtime (the worktree pool's hook, which holds a lock while it asks):
    /// waits at most [`COMMAND_RUNNING_TIMEOUT`], then counts as running.
    ///
    /// Must be called from such a thread (`spawn_blocking`, a plain thread
    /// inside the runtime's context), never from one of the runtime's async
    /// workers: `Handle::block_on` panics there.
    pub(crate) fn command_running_blocking(&self, session: SessionId) -> bool {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return true;
        };
        handle
            .block_on(tokio::time::timeout(
                COMMAND_RUNNING_TIMEOUT,
                self.command_running(session),
            ))
            .unwrap_or(true)
    }

    /// Stops `session`'s shells like [`stop_session`](Self::stop_session) and
    /// drops their output and the layout, but does not refuse later attaches:
    /// the session lives on and lost only its worktree (docs/design.md §42).
    /// The next layout starts from the initial one and the next attach starts
    /// a fresh shell in the cwd it is given, so the old ones are not kept. The
    /// connections, if any, end ([`Connection::was_released`]).
    pub async fn discard_session(&self, session: SessionId) {
        self.send_stop(|_| {}, || RequestBody::DiscardSession { session })
            .await;
    }

    /// Sends a request that must reach the host and be done (a stop), with
    /// `mark` run on the gate under the same lock. The client is checked
    /// under that lock, so a request is not sent into a connection that was
    /// given up on; and if the host is gone before it answers, the
    /// connection is made again (which also checks what the host holds, so a
    /// session marked by `mark` is stopped there) and the request sent once
    /// more.
    async fn send_stop(&self, mark: impl Fn(&mut Gate), body: impl Fn() -> RequestBody) {
        for _ in 0..2 {
            let client = self.client_with(true).await;
            let reply = {
                let mut gate = self.gate.lock().unwrap();
                mark(&mut gate);
                if client.is_dead() {
                    None
                } else {
                    client.send(body()).ok()
                }
            };
            let Some(reply) = reply else { continue };
            if reply.wait().await.is_ok() {
                return;
            }
        }
        tracing::warn!("a stop did not reach the terminal host");
    }

    /// Stops one shell like [`discard_session`](Self::discard_session) does all
    /// of them, keeping the layout, and only the terminal `conn` attached to (not
    /// one a later attach made under the same id): for a connection that
    /// finds, right after its shell started, that the session's worktree changed meanwhile.
    pub async fn discard_shell(&self, session: SessionId, shell: &str, conn: &Connection) {
        let reply = self.client().await.send(RequestBody::DiscardShell {
            session,
            shell: shell.to_string(),
            terminal: conn.terminal,
        });
        if let Ok(reply) = reply {
            let _ = reply.wait().await;
        }
    }

    /// Undoes the refusal [`stop_session`](Self::stop_session) leaves behind,
    /// for a deletion that then failed (the session still exists, so its
    /// terminal must be usable). After a successful deletion the refusal stays.
    /// The layout and shells it dropped do not come back.
    pub fn allow_session(&self, session: SessionId) {
        self.gate.lock().unwrap().stopped_sessions.remove(&session);
    }

    /// Runs `hook` at the end of every [`stop_session`](Self::stop_session)
    /// (tests).
    #[doc(hidden)]
    pub fn set_stop_hook(&self, hook: impl Fn(SessionId) + Send + Sync + 'static) {
        *self.stop_hook.lock().unwrap() = Some(Box::new(hook));
    }

    /// Lets go of a host process without stopping anything (the server ends
    /// for an update, docs/design.md §99): refuses what comes after, like
    /// [`stop_all`](Self::stop_all), and closes the connection; the host keeps
    /// its shells and waits for the next server. Returns `false`, and does
    /// nothing, unless the shells are in a host process (a host of this
    /// process ends with it, so the caller stops them with `stop_all`).
    pub fn detach_host(&self) -> bool {
        if !self.is_external() {
            return false;
        }
        // Closed first, so that nothing connects again and takes the
        // connection of the server that is starting.
        self.gate.lock().unwrap().closed = true;
        self.link.detach()
    }

    /// [`stop_session`](Self::stop_session) for every session (server
    /// shutdown; the shells of a host process stop too, and so does the host
    /// process).
    pub async fn stop_all(&self) {
        // Only to the connection there is: a shutdown starts no host.
        let client = self.started().filter(|c| !c.is_dead());
        let external = self.is_external();
        // First, so an attach racing this cannot start a shell nobody stops.
        let reply = {
            let mut gate = self.gate.lock().unwrap();
            gate.closed = true;
            self.link.close();
            // A host process is told to end, which stops its shells itself.
            match &client {
                Some(c) if !external => c.send(RequestBody::StopAll).ok(),
                _ => None,
            }
        };
        if let Some(reply) = reply {
            let _ = reply.wait().await;
        }
        #[cfg(target_os = "macos")]
        {
            // One deadline for all of it.
            let end = async {
                match &client {
                    // The host stops the shells, removes its socket and closes
                    // the connection; the frame must be written before this
                    // returns (the process may end right after).
                    Some(client) if external => {
                        client.notify(RequestBody::Shutdown);
                        client.closed().await;
                    }
                    // The connection was lost: tell a host that is still there.
                    None => self.link.shut_down_running().await,
                    Some(_) => {}
                }
            };
            let _ = tokio::time::timeout(crate::host_link::HOST_END_WAIT, end).await;
        }
    }
}
