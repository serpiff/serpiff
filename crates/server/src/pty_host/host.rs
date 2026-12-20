//! The pty host's body (docs/design.md §99, §27): the PTY shells of every
//! session, their output kept for replay, their arrangement (tabs and panes),
//! and the handling of the server's [`Request`]s.
//!
//! Threads: a PTY read is blocking, so each shell has a reader thread and a
//! waiter thread (`Child::wait`). Both carry the shell's *generation*, so a
//! shell that was replaced by a restart (or removed by a stop) can never
//! write into its successor's state.
//!
//! Requests are handled one at a time in the order they arrive, so the map of
//! sessions changes in that order; only what waits (for a shell to be reaped)
//! is handed to a task, which answers when it is done.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::ffi::{OsStr, OsString};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak, mpsc as std_mpsc};
use std::time::Duration;

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serpiff_core::store::SessionId;
use tokio::sync::mpsc::UnboundedSender;
use tokio::sync::{Semaphore, mpsc, watch};

use super::pipe::{PipeSnapshot, Pipes};
use super::protocol::{
    AttachFailure, CHANNEL_CAPACITY, ConnEvent, ConnEventBody, EndReason, HostMessage, Request,
    RequestBody, Response, ResponseBody, SessionShells, ShellInfo, ShellState,
};
use super::transport::HostEnd;
use crate::terminal_layout::Layout;

/// How much recent output is kept and replayed to a new connection
/// (docs/design.md §27 "プロトコル").
pub const RING_CAPACITY: usize = 256 * 1024;

/// Size of one replayed chunk; `RING_CAPACITY / REPLAY_CHUNK` stays well
/// under [`CHANNEL_CAPACITY`] so the whole replay fits in a fresh channel.
const REPLAY_CHUNK: usize = 8 * 1024;

/// Initial PTY size, until the client's first `resize`.
const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;

/// How long the waiter thread waits, after the shell was reaped, for the reader
/// to reach the end of the output before it announces the exit anyway (a
/// descendant that outlived the shell may keep the PTY open).
const EXIT_DRAIN: Duration = Duration::from_secs(1);

/// Input frames queued for a shell's writer thread. A shell that does not read
/// its stdin (a foreground program busy elsewhere) fills the tty's input queue
/// and blocks the write; the queue absorbs a burst, and beyond it input is
/// dropped (see [`PtyHost::input`]).
const INPUT_QUEUE: usize = 256;

/// Bytes queued for the writer thread before more input is dropped (frames can
/// be large; the frame count alone would allow gigabytes).
const INPUT_QUEUE_BYTES: usize = 1024 * 1024;

/// How long a stop waits for the shell to be reaped.
const STOP_TIMEOUT: Duration = Duration::from_secs(2);

/// The shell to run: a program and its arguments.
#[derive(Debug, Clone)]
pub struct ShellSpec {
    pub program: OsString,
    pub args: Vec<OsString>,
}

impl ShellSpec {
    /// The user's shell, as a login + interactive shell on Unix
    /// (`$SHELL`, else `/bin/zsh` on macOS and `/bin/sh` elsewhere —
    /// `crates/app/src/login_path.rs`'s rule), `pwsh.exe` or else
    /// `powershell.exe` on Windows (docs/design.md §27 "シェルと環境変数").
    pub fn system_default() -> Self {
        #[cfg(unix)]
        {
            let program = match std::env::var_os("SHELL") {
                Some(shell) if !shell.is_empty() => shell,
                _ if cfg!(target_os = "macos") => OsString::from("/bin/zsh"),
                _ => OsString::from("/bin/sh"),
            };
            ShellSpec {
                program,
                args: vec![OsString::from("-l"), OsString::from("-i")],
            }
        }
        #[cfg(not(unix))]
        {
            let program = if on_path("pwsh.exe") {
                "pwsh.exe"
            } else {
                "powershell.exe"
            };
            ShellSpec {
                program: OsString::from(program),
                args: vec![OsString::from("-NoLogo")],
            }
        }
    }

    /// `program` run with `args`, for tests.
    #[doc(hidden)]
    pub fn new(program: impl Into<OsString>, args: &[&str]) -> Self {
        ShellSpec {
            program: program.into(),
            args: args.iter().map(OsString::from).collect(),
        }
    }
}

/// Whether `name` is found in a `PATH` directory.
#[cfg(not(unix))]
fn on_path(name: &str) -> bool {
    std::env::var_os("PATH")
        .is_some_and(|path| std::env::split_paths(&path).any(|dir| dir.join(name).is_file()))
}

/// The last [`RING_CAPACITY`] bytes of output.
struct Ring {
    bytes: VecDeque<u8>,
    /// Whether bytes were dropped from the front, so the snapshot may start
    /// in the middle of a line or a character.
    truncated: bool,
}

impl Ring {
    fn new() -> Self {
        Ring {
            bytes: VecDeque::new(),
            truncated: false,
        }
    }

    fn push(&mut self, data: &[u8]) {
        self.bytes.extend(data);
        if self.bytes.len() > RING_CAPACITY {
            let excess = self.bytes.len() - RING_CAPACITY;
            self.bytes.drain(..excess);
            self.truncated = true;
        }
    }

    /// The kept output. After truncation, the partial first line (or, with no
    /// newline close by, the partial first character) is skipped so xterm
    /// does not start on half an escape sequence or a split UTF-8 character.
    fn snapshot(&self) -> Vec<u8> {
        let (a, b) = self.bytes.as_slices();
        let mut all = Vec::with_capacity(a.len() + b.len());
        all.extend_from_slice(a);
        all.extend_from_slice(b);
        if !self.truncated {
            return all;
        }
        let head = &all[..all.len().min(2048)];
        let skip = match head.iter().position(|&c| c == b'\n') {
            Some(i) => i + 1,
            None => head
                .iter()
                .take_while(|&&c| (0x80..0xC0).contains(&c))
                .count(),
        };
        all.split_off(skip)
    }
}

struct Shell {
    master: Box<dyn MasterPty + Send>,
    /// Input for the writer thread (the only thing that writes to the PTY, so
    /// a blocked write never holds anything else up).
    input: std_mpsc::SyncSender<Vec<u8>>,
    /// Bytes in `input` not yet written.
    queued: Arc<AtomicUsize>,
    /// Whether dropping input was already logged since the queue last drained.
    warned: AtomicBool,
    /// Windows: the Job Object the shell was put in, killing its descendants.
    #[cfg(windows)]
    tree: Option<serpiff_lsp::process_tree::ProcessTreeGuard>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    #[cfg_attr(not(unix), allow(dead_code))]
    pid: Option<u32>,
    /// The PTY's slave device (`/dev/pts/3`, `/dev/ttys002`): every process of
    /// the shell's session has it as its controlling terminal.
    #[cfg_attr(not(unix), allow(dead_code))]
    tty: Option<PathBuf>,
    /// Becomes `true` once the child was reaped.
    reaped: watch::Receiver<bool>,
}

/// The connection a shell's output goes to. Its queue holds
/// [`CHANNEL_CAPACITY`] messages; the shell's reader waits when it is full
/// (the shell then slows down, as with a real terminal).
struct Subscriber {
    id: u64,
    tx: mpsc::Sender<ConnEventBody>,
    /// Where the end of the connection is announced.
    out: UnboundedSender<HostMessage>,
    /// What the connection may still be sent: the pump spends one per message,
    /// the server gives them back ([`RequestBody::Credit`]). Closed when the
    /// connection ends, which stops the pump.
    credit: Arc<Semaphore>,
    /// The host's map of current connections; this one leaves it when dropped
    /// (replaced, ended, detached, stopped).
    registry: Registry,
}

type Registry = Arc<Mutex<HashMap<u64, Weak<Terminal>>>>;

impl Subscriber {
    /// Tells the server the connection is over, out of band: not through the
    /// pump, so it arrives even if the queue is full and the server reads
    /// nothing.
    fn end(self, reason: EndReason) {
        let _ = self.out.send(HostMessage::Event(ConnEvent {
            conn: self.id,
            body: ConnEventBody::End { reason },
        }));
    }
}

impl Drop for Subscriber {
    fn drop(&mut self) {
        self.credit.close();
        // Also after a panic poisoned the map: this must run to the end.
        self.registry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id);
    }
}

struct State {
    /// Bumped for every shell; reader/waiter threads of an older one are
    /// ignored.
    generation: u64,
    shell: Option<Shell>,
    /// `Some` once the current shell exited (`Some(None)`: code unknown).
    exited: Option<Option<i64>>,
    ring: Ring,
    size: (u16, u16),
    sub: Option<Subscriber>,
    /// Set when this terminal was taken out of the host (a stop, a layout that
    /// dropped its shell, a stale directory, a discard). An attach that raced
    /// it retries and, if the shell is no longer in the layout, fails as
    /// [`AttachFailure::NotInLayout`].
    stopped: bool,
}

struct Terminal {
    /// Host-wide unique, so a request can name this terminal and not a later
    /// one under the same shell id.
    serial: u64,
    cwd: PathBuf,
    state: Mutex<State>,
}

/// One session's shells and their arrangement (docs/design.md §27 "タブと
/// 分割"). Both live under the host's one lock, so a shell is never started
/// outside the layout and a new layout stops what it drops atomically.
#[derive(Default)]
struct SessionTerminals {
    /// `None` until the server asks for it or sets one.
    layout: Option<Layout>,
    /// Shells started so far, by shell id; every key is in `layout`.
    shells: HashMap<String, Arc<Terminal>>,
}

/// The owner of the shells.
pub struct PtyHost {
    shell: ShellSpec,
    sessions: Mutex<HashMap<SessionId, SessionTerminals>>,
    /// Connection ids are unique over the host.
    next_conn: AtomicU64,
    next_terminal: AtomicU64,
    /// The terminal of every current connection (a connection leaves it when
    /// it ends), for requests that name a connection only.
    conns: Registry,
    /// The processes with pipes (docs/design.md §101).
    pipes: Arc<Pipes>,
}

impl Terminal {
    fn new(serial: u64, cwd: &Path) -> Self {
        Terminal {
            serial,
            cwd: cwd.to_path_buf(),
            state: Mutex::new(State {
                generation: 0,
                shell: None,
                exited: None,
                ring: Ring::new(),
                size: (DEFAULT_COLS, DEFAULT_ROWS),
                sub: None,
                stopped: false,
            }),
        }
    }

    /// What the shell is doing. `Busy`: it is alive and its terminal's
    /// foreground process group is not its own (the shell is a session leader,
    /// so its group id is its pid). If the foreground cannot be read it counts
    /// as busy (the safe side); where there is no such query (not unix) a
    /// living shell does.
    fn state_of(&self) -> ShellState {
        let state = self.state.lock().unwrap();
        let Some(shell) = &state.shell else {
            return ShellState::NotStarted;
        };
        if state.exited.is_some() || *shell.reaped.borrow() {
            return ShellState::Exited;
        }
        #[cfg(unix)]
        let busy = match (shell.master.process_group_leader(), shell.pid) {
            (Some(foreground), Some(pid)) => foreground != pid as libc::pid_t,
            _ => true,
        };
        #[cfg(not(unix))]
        let busy = true;
        if busy {
            ShellState::Busy
        } else {
            ShellState::Running
        }
    }
}

/// A connection just made by an attach: what the pump needs.
struct NewConn {
    id: u64,
    terminal: u64,
    rx: mpsc::Receiver<ConnEventBody>,
    credit: Arc<Semaphore>,
}

impl PtyHost {
    /// A host that runs `shell` in its terminals.
    pub fn new(shell: ShellSpec) -> Arc<Self> {
        Arc::new(PtyHost {
            shell,
            sessions: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(0),
            next_terminal: AtomicU64::new(0),
            conns: Arc::new(Mutex::new(HashMap::new())),
            pipes: Pipes::new(),
        })
    }

    /// [`Self::new`] with a log of `capacity` bytes per process (tests).
    #[doc(hidden)]
    pub fn with_pipe_log_capacity(shell: ShellSpec, capacity: usize) -> Arc<Self> {
        Arc::new(PtyHost {
            shell,
            sessions: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(0),
            next_terminal: AtomicU64::new(0),
            conns: Arc::new(Mutex::new(HashMap::new())),
            pipes: Pipes::with_capacity(capacity),
        })
    }

    /// Handles the server's requests until its end of the transport closes.
    /// Then the connections are dropped (the shells keep running).
    pub async fn serve(self: Arc<Self>, mut end: HostEnd) {
        // Also when this task is dropped or panics: the connections hold
        // copies of the sending end, which must go for the server to notice.
        struct Disconnect(Arc<PtyHost>);
        impl Drop for Disconnect {
            fn drop(&mut self) {
                self.0.disconnect();
            }
        }
        let _disconnect = Disconnect(Arc::clone(&self));
        while let Some(request) = end.rx.recv().await {
            self.handle(request, &end.tx);
        }
    }

    /// Drops every connection (and with it every copy of the sending end),
    /// without stopping the shells.
    fn disconnect(&self) {
        self.pipes.disconnect();
        // Poisoned locks are used as they are: a panic elsewhere must not
        // leave the connections (and so the server's end) open.
        let terminals: Vec<Arc<Terminal>> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .flat_map(|entry| entry.shells.values().cloned())
            .collect();
        for terminal in terminals {
            let sub = terminal
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .sub
                .take();
            drop(sub);
        }
    }

    /// Handles one request: what changes the host's state is done before this
    /// returns, so later requests see it; the answer may come later.
    fn handle(self: &Arc<Self>, request: Request, out: &UnboundedSender<HostMessage>) {
        let Request { id, body } = request;
        let respond = {
            let out = out.clone();
            move |body: ResponseBody| {
                let _ = out.send(HostMessage::Response(Response { id, body }));
            }
        };
        match body {
            RequestBody::HasShell { session, shell } => respond(ResponseBody::Bool {
                value: self.has_shell(session, &shell),
            }),
            RequestBody::GetLayout { session } => {
                let (layout, states) = self.layout(session);
                respond(ResponseBody::Layout { layout, states });
            }
            RequestBody::PutLayout { session, layout } => match layout.validate() {
                Err(why) => respond(ResponseBody::LayoutInvalid { why }),
                Ok(()) => {
                    let dropped = self.put_layout(session, layout);
                    tokio::spawn(async move {
                        futures_util::future::join_all(
                            dropped.iter().map(|t| stop_terminal(t, None)),
                        )
                        .await;
                        respond(ResponseBody::Unit);
                    });
                }
            },
            RequestBody::Attach {
                session,
                shell,
                cwd,
            } => match self.attach(session, &shell, &cwd, out) {
                Ok(conn) => {
                    // The answer first: the connection's output follows it.
                    respond(ResponseBody::Attached {
                        conn: conn.id,
                        terminal: conn.terminal,
                    });
                    tokio::spawn(pump(conn.id, conn.rx, conn.credit, out.clone()));
                }
                Err(failure) => respond(ResponseBody::AttachFailed { failure }),
            },
            RequestBody::Input {
                session,
                shell,
                conn,
                data,
            } => self.input(session, &shell, conn, data),
            RequestBody::Resize {
                session,
                shell,
                conn,
                cols,
                rows,
            } => self.resize(session, &shell, conn, cols, rows),
            RequestBody::Restart {
                session,
                shell,
                conn,
            } => match self.restart(session, &shell, conn) {
                Ok(()) => respond(ResponseBody::Unit),
                Err(e) => respond(ResponseBody::Error { why: e.to_string() }),
            },
            RequestBody::Detach { conn } => self.detach(conn),
            RequestBody::Credit { conn, count } => self.credit(conn, count),
            RequestBody::StopSession { session } => {
                let entry = self.sessions.lock().unwrap().remove(&session);
                tokio::spawn(async move {
                    if let Some(entry) = entry {
                        stop_all_of(entry, None).await;
                    }
                    respond(ResponseBody::Unit);
                });
            }
            RequestBody::DiscardSession { session } => {
                let entry = self.sessions.lock().unwrap().remove(&session);
                tokio::spawn(async move {
                    if let Some(entry) = entry {
                        stop_all_of(entry, Some(EndReason::Released)).await;
                    }
                    respond(ResponseBody::Unit);
                });
            }
            RequestBody::DiscardShell {
                session,
                shell,
                terminal,
            } => {
                let current = self.get(session, &shell).filter(|t| t.serial == terminal);
                if let Some(terminal) = &current {
                    self.forget_terminal(session, &shell, terminal);
                }
                tokio::spawn(async move {
                    if let Some(terminal) = current {
                        stop_terminal(&terminal, Some(EndReason::Released)).await;
                    }
                    respond(ResponseBody::Unit);
                });
            }
            RequestBody::CommandRunning { session } => respond(ResponseBody::Bool {
                value: self.command_running(session),
            }),
            // The shells only: the processes with pipes have their own hub, which stops them
            // with their grace (docs/design.md §47 「止める」), at the same time as the terminals'
            // hub stops the shells; the host's end ([`PtyHost::stop_all`]) stops everything.
            RequestBody::StopAll => {
                let entries = self.take_all();
                tokio::spawn(async move {
                    stop_entries(entries).await;
                    respond(ResponseBody::Unit);
                });
            }
            RequestBody::ListShells => respond(ResponseBody::Shells {
                sessions: self.list_shells(),
            }),
            // Ends the host process, which the socket's host handles (the
            // frame is not even a request there); nothing to end here.
            RequestBody::Shutdown => {}
            RequestBody::SpawnPipe { spec } => {
                let conn = self.next_conn.fetch_add(1, Ordering::SeqCst) + 1;
                match self.pipes.spawn(spec, conn) {
                    Ok((spawned, conn)) => {
                        // The answer first: the connection's output follows it.
                        respond(spawned.response.clone());
                        tokio::spawn(pump(conn.id, conn.rx, conn.credit, out.clone()));
                        spawned.start();
                    }
                    Err(failure) => respond(failure),
                }
            }
            RequestBody::PipeWrite { proc, line, log } => self.pipes.write(proc, line, log),
            RequestBody::PipeCloseStdin { proc } => self.pipes.close_stdin(proc),
            RequestBody::PipeKill { proc } => self.pipes.kill(proc),
            RequestBody::PipeTrim { proc, before, pin } => self.pipes.trim(proc, before, &pin),
            RequestBody::PipeDropRange { proc, from, to } => self.pipes.drop_range(proc, from, to),
            RequestBody::PipeNote { proc, note } => self.pipes.note(proc, note),
            RequestBody::ListPipes => respond(ResponseBody::Pipes {
                pipes: self.pipes.infos(),
            }),
            RequestBody::AttachPipe { proc } => {
                let conn = self.next_conn.fetch_add(1, Ordering::SeqCst) + 1;
                match self.pipes.attach(proc, conn) {
                    Some((attach, conn)) => {
                        // The answer first: the connection's output follows it.
                        respond(ResponseBody::PipeAttached {
                            conn: conn.id,
                            note: attach.note.clone(),
                            truncated: attach.truncated,
                        });
                        tokio::spawn(pump(conn.id, conn.rx, conn.credit, out.clone()));
                        attach.start();
                    }
                    None => respond(ResponseBody::Error {
                        why: format!("no process {proc}"),
                    }),
                }
            }
            RequestBody::PipeForget { proc } => {
                let pipes = Arc::clone(&self.pipes);
                tokio::spawn(async move {
                    pipes.forget(proc).await;
                    respond(ResponseBody::Unit);
                });
            }
        }
    }

    /// What the host keeps of the process with pipes `proc`: its log, note and
    /// whether the log lost lines (for a server that takes the host over,
    /// docs/design.md §101).
    pub fn pipe_snapshot(&self, proc: u64) -> Option<PipeSnapshot> {
        self.pipes.snapshot(proc)
    }

    /// [`Self::pipe_snapshot`] of every process the host holds.
    pub fn pipe_snapshots(&self) -> Vec<PipeSnapshot> {
        self.pipes.snapshots()
    }

    /// Kills every process with pipes (their groups) at once and forgets them,
    /// without waiting: for the owner of a host that is dropped.
    pub fn kill_pipes_now(&self) {
        self.pipes.kill_now();
    }

    /// Takes every session out of the host, to be stopped.
    fn take_all(&self) -> Vec<SessionTerminals> {
        self.sessions
            .lock()
            .unwrap()
            .drain()
            .map(|(_, entry)| entry)
            .collect()
    }

    /// Stops every shell (with their descendants) and forgets the sessions.
    pub async fn stop_all(&self) {
        futures_util::future::join(stop_entries(self.take_all()), self.pipes.stop_all()).await;
    }

    /// How many shells and processes with pipes are alive (running or with a
    /// command in the foreground; one that only exited does not count: an old
    /// host must not be kept for it, docs/design.md §99 "版の交わし", §101).
    pub fn shell_count(&self) -> usize {
        let terminals: Vec<Arc<Terminal>> = self
            .sessions
            .lock()
            .unwrap()
            .values()
            .flat_map(|entry| entry.shells.values().cloned())
            .collect();
        terminals
            .iter()
            .filter(|t| matches!(t.state_of(), ShellState::Running | ShellState::Busy))
            .count()
            + self.pipes.running()
    }

    fn list_shells(&self) -> Vec<SessionShells> {
        let mut sessions: Vec<SessionShells> = self
            .sessions
            .lock()
            .unwrap()
            .iter()
            .map(|(session, entry)| SessionShells {
                session: *session,
                shells: entry
                    .shells
                    .iter()
                    .map(|(shell, terminal)| ShellInfo {
                        shell: shell.clone(),
                        cwd: terminal.cwd.clone(),
                    })
                    .collect(),
            })
            .collect();
        sessions.sort_by_key(|s| s.session.0);
        sessions
    }

    fn has_shell(&self, session: SessionId, shell: &str) -> bool {
        self.sessions
            .lock()
            .unwrap()
            .get(&session)
            .and_then(|s| s.layout.as_ref())
            .is_some_and(|layout| layout.contains_shell(shell))
    }

    /// `session`'s layout, made the initial one (a tab with a pane) the first
    /// time, and the state of each of its shells.
    fn layout(&self, session: SessionId) -> (Layout, BTreeMap<String, ShellState>) {
        let (layout, terminals) = {
            let mut sessions = self.sessions.lock().unwrap();
            let entry = sessions.entry(session).or_default();
            let layout = entry.layout.get_or_insert_with(Layout::initial).clone();
            let terminals: Vec<_> = layout
                .shells()
                .map(|shell| (shell.to_string(), entry.shells.get(shell).cloned()))
                .collect();
            (layout, terminals)
        };
        let states = terminals
            .into_iter()
            .map(|(shell, terminal)| {
                let state = terminal.map_or(ShellState::NotStarted, |t| t.state_of());
                (shell, state)
            })
            .collect();
        (layout, states)
    }

    /// Replaces `session`'s layout and returns the terminals it no longer has,
    /// to be stopped. A layout without tabs closes everything: the layout is
    /// dropped (the next `layout` starts from the initial one again, whose ids
    /// would otherwise match the shells just stopped).
    fn put_layout(&self, session: SessionId, layout: Layout) -> Vec<Arc<Terminal>> {
        let mut sessions = self.sessions.lock().unwrap();
        if layout.tabs.is_empty() {
            sessions
                .remove(&session)
                .map(|entry| entry.shells.into_values().collect())
                .unwrap_or_default()
        } else {
            let entry = sessions.entry(session).or_default();
            let gone: Vec<String> = entry
                .shells
                .keys()
                .filter(|shell| !layout.contains_shell(shell))
                .cloned()
                .collect();
            entry.layout = Some(layout);
            gone.iter()
                .filter_map(|shell| entry.shells.remove(shell))
                .collect()
        }
    }

    /// Connects to `shell` of `session`, starting it in `cwd` if this is the
    /// first connection. The queue first holds the kept output followed by
    /// [`ConnEventBody::Replayed`] (and the exit, if the shell already ended).
    /// A connection that already exists for the shell ends as
    /// [`EndReason::Replaced`].
    fn attach(
        &self,
        session: SessionId,
        shell: &str,
        cwd: &Path,
        out: &UnboundedSender<HostMessage>,
    ) -> Result<NewConn, AttachFailure> {
        loop {
            let (terminal, stale) = {
                let mut sessions = self.sessions.lock().unwrap();
                let Some(entry) = sessions.get_mut(&session) else {
                    return Err(AttachFailure::NotInLayout);
                };
                if !entry
                    .layout
                    .as_ref()
                    .is_some_and(|layout| layout.contains_shell(shell))
                {
                    return Err(AttachFailure::NotInLayout);
                }
                // A terminal started in another directory (the session's
                // worktree changed hands, docs/design.md §42) is not reused:
                // its shell is in somebody else's checkout.
                let stale = match entry.shells.get(shell) {
                    Some(t) if t.cwd != cwd => entry.shells.remove(shell),
                    _ => None,
                };
                let terminal =
                    Arc::clone(entry.shells.entry(shell.to_string()).or_insert_with(|| {
                        Arc::new(Terminal::new(
                            self.next_terminal.fetch_add(1, Ordering::SeqCst) + 1,
                            cwd,
                        ))
                    }));
                (terminal, stale)
            };
            if let Some(stale) = stale {
                discard_now(&stale);
            }
            let mut state = terminal.state.lock().unwrap();
            if state.stopped {
                continue;
            }
            if state.shell.is_none() {
                self.spawn_shell(&terminal, &mut state)
                    .map_err(|e| AttachFailure::Spawn { why: e.to_string() })?;
            }
            let (tx, rx) = mpsc::channel(CHANNEL_CAPACITY);
            for chunk in state.ring.snapshot().chunks(REPLAY_CHUNK) {
                let _ = tx.try_send(ConnEventBody::Data {
                    bytes: chunk.to_vec(),
                });
            }
            let _ = tx.try_send(ConnEventBody::Replayed);
            if let Some(code) = state.exited {
                let _ = tx.try_send(ConnEventBody::Exited { code });
            }
            let id = self.next_conn.fetch_add(1, Ordering::SeqCst) + 1;
            let credit = Arc::new(Semaphore::new(CHANNEL_CAPACITY));
            if let Some(old) = state.sub.replace(Subscriber {
                id,
                tx,
                out: out.clone(),
                credit: Arc::clone(&credit),
                registry: Arc::clone(&self.conns),
            }) {
                old.end(EndReason::Replaced);
            }
            self.conns
                .lock()
                .unwrap()
                .insert(id, Arc::downgrade(&terminal));
            return Ok(NewConn {
                id,
                terminal: terminal.serial,
                rx,
                credit,
            });
        }
    }

    /// Removes `terminal` from the map if it is still the shell's entry.
    fn forget_terminal(&self, session: SessionId, shell: &str, terminal: &Arc<Terminal>) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(entry) = sessions.get_mut(&session)
            && entry
                .shells
                .get(shell)
                .is_some_and(|t| Arc::ptr_eq(t, terminal))
        {
            entry.shells.remove(shell);
        }
    }

    /// Gives the connection `count` more messages of credit, up to what a
    /// fresh connection has.
    fn credit(&self, conn: u64, count: u32) {
        let Some(terminal) = self.terminal_of(conn) else {
            self.pipes.credit(conn, count);
            return;
        };
        let state = terminal.state.lock().unwrap();
        if let Some(sub) = state.sub.as_ref().filter(|sub| sub.id == conn) {
            let room = CHANNEL_CAPACITY.saturating_sub(sub.credit.available_permits());
            sub.credit.add_permits((count as usize).min(room));
        }
    }

    /// Queues `data` for the shell's input; never waits, so the connection's
    /// loop keeps forwarding output however stuck the shell's stdin is.
    /// Ignored for a connection that has been replaced, and while the shell is
    /// not running. If the queue is full (the shell is not reading and a lot
    /// was sent) the frame is dropped and logged: dropping the newest input
    /// keeps what was typed first in order, and closing the connection would
    /// not unblock anything.
    fn input(&self, session: SessionId, shell: &str, conn: u64, data: Vec<u8>) {
        let Some(terminal) = self.get(session, shell) else {
            return;
        };
        let state = terminal.state.lock().unwrap();
        let (Some(sub), Some(running), None) = (&state.sub, &state.shell, state.exited) else {
            return;
        };
        if sub.id != conn {
            return;
        }
        let len = data.len();
        let before = running.queued.fetch_add(len, Ordering::SeqCst);
        // A single frame bigger than the byte limit is accepted when nothing is
        // queued, so it is not refused forever.
        let over_bytes = before > 0 && before + len > INPUT_QUEUE_BYTES;
        let sent = if over_bytes {
            Err(std_mpsc::TrySendError::Full(data))
        } else {
            running.input.try_send(data)
        };
        if let Err(e) = sent {
            running.queued.fetch_sub(len, Ordering::SeqCst);
            match e {
                // Once per stall, not per frame.
                std_mpsc::TrySendError::Full(_) => {
                    if !running.warned.swap(true, Ordering::SeqCst) {
                        tracing::warn!(
                            session_id = session.0,
                            shell,
                            "terminal input queue is full; dropping input"
                        );
                    }
                }
                // The writer thread ended (the shell is gone, e.g. between its
                // exit and `exited`): nothing to write to, not a stall.
                std_mpsc::TrySendError::Disconnected(_) => {
                    tracing::debug!(
                        session_id = session.0,
                        shell,
                        "terminal input dropped: shell gone"
                    );
                }
            }
        } else if before == 0 {
            running.warned.store(false, Ordering::SeqCst);
        }
    }

    /// Resizes the PTY (and remembers the size for a restart).
    fn resize(&self, session: SessionId, shell: &str, conn: u64, cols: u16, rows: u16) {
        let Some(terminal) = self.get(session, shell) else {
            return;
        };
        let mut state = terminal.state.lock().unwrap();
        if state.sub.as_ref().is_none_or(|sub| sub.id != conn) {
            return;
        }
        state.size = (cols, rows);
        if let Some(running) = &state.shell
            && let Err(e) = running.master.resize(pty_size(cols, rows))
        {
            tracing::debug!(error = %e, "terminal resize failed");
        }
    }

    /// Starts a new shell if the current one has exited. The kept output stays
    /// (the scrollback carries over); it is the old shell's, then the new
    /// one's. A no-op while the shell is running.
    fn restart(&self, session: SessionId, shell: &str, conn: u64) -> anyhow::Result<()> {
        let Some(terminal) = self.get(session, shell) else {
            return Ok(());
        };
        let mut state = terminal.state.lock().unwrap();
        if state.sub.as_ref().is_none_or(|sub| sub.id != conn) || state.exited.is_none() {
            return Ok(());
        }
        self.spawn_shell(&terminal, &mut state)
    }

    fn terminal_of(&self, conn: u64) -> Option<Arc<Terminal>> {
        self.conns
            .lock()
            .unwrap()
            .get(&conn)
            .and_then(Weak::upgrade)
    }

    /// Drops `conn` as its shell's connection (the shell keeps running).
    /// Does nothing if it already ended.
    fn detach(&self, conn: u64) {
        if self.pipes.detach(conn) {
            return;
        }
        if let Some(terminal) = self.terminal_of(conn) {
            let mut state = terminal.state.lock().unwrap();
            if state.sub.as_ref().is_some_and(|sub| sub.id == conn) {
                state.sub = None;
            }
        }
    }

    /// Whether any of `session`'s shells has a command in the foreground
    /// (see [`Terminal::state_of`]).
    fn command_running(&self, session: SessionId) -> bool {
        let terminals: Vec<_> = {
            let sessions = self.sessions.lock().unwrap();
            match sessions.get(&session) {
                Some(entry) => entry.shells.values().cloned().collect(),
                None => return false,
            }
        };
        let running = terminals.iter().any(|t| t.state_of() == ShellState::Busy);
        if running {
            tracing::debug!(
                session_id = session.0,
                "the terminal has a command in the foreground; its worktree slot is pinned"
            );
        }
        running
    }

    fn get(&self, session: SessionId, shell: &str) -> Option<Arc<Terminal>> {
        self.sessions
            .lock()
            .unwrap()
            .get(&session)
            .and_then(|entry| entry.shells.get(shell).cloned())
    }

    /// Opens a PTY of `state.size`, starts the shell on it and its two
    /// threads. `state` is locked by the caller.
    fn spawn_shell(&self, terminal: &Arc<Terminal>, state: &mut State) -> anyhow::Result<()> {
        // portable-pty starts the shell in $HOME when the directory is not
        // one: a shell in the wrong place is worse than none.
        if !terminal.cwd.is_absolute() || !terminal.cwd.is_dir() {
            anyhow::bail!(
                "the terminal's directory is not an existing absolute path: {}",
                terminal.cwd.display()
            );
        }
        let (cols, rows) = state.size;
        let pair = native_pty_system().openpty(pty_size(cols, rows))?;
        let mut command = CommandBuilder::new(&self.shell.program);
        command.args(&self.shell.args);
        command.cwd(&terminal.cwd);
        // The server's environment is inherited (`CommandBuilder::new` copies
        // it); xterm.js speaks these.
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        if let Some(lang) = lang_default(command.get_env("LANG"), |name| {
            Path::new("/usr/share/locale").join(name).exists()
        }) {
            command.env("LANG", lang);
        }
        let mut child = pair.slave.spawn_command(command)?;
        // The child holds its own copy; keeping ours would stop the reader
        // from ever seeing the end of the output.
        drop(pair.slave);
        // `MasterPty::tty_name` exists only on Unix in portable-pty.
        #[cfg(unix)]
        let tty = pair.master.tty_name();
        #[cfg(not(unix))]
        let tty: Option<PathBuf> = None;
        let reader = pair.master.try_clone_reader()?;
        let mut writer = pair.master.take_writer()?;
        let (reaped_tx, reaped_rx) = watch::channel(false);
        let (input_tx, input_rx) = std_mpsc::sync_channel::<Vec<u8>>(INPUT_QUEUE);
        let queued = Arc::new(AtomicUsize::new(0));
        let queued_by_writer = Arc::clone(&queued);
        #[cfg(windows)]
        let tree = child
            .as_raw_handle()
            .and_then(serpiff_lsp::process_tree::ProcessTreeGuard::from_raw_handle);

        state.generation += 1;
        let generation = state.generation;
        state.exited = None;
        state.shell = Some(Shell {
            master: pair.master,
            input: input_tx,
            queued: Arc::clone(&queued),
            warned: AtomicBool::new(false),
            #[cfg(windows)]
            tree,
            killer: child.clone_killer(),
            pid: child.process_id(),
            tty,
            reaped: reaped_rx,
        });

        // The writer thread ends when the shell is dropped (the queue closes) or
        // a write fails — a write blocked on a shell that does not read ends
        // when the shell is killed.
        std::thread::Builder::new()
            .name("serpiff-terminal-write".into())
            .spawn(move || {
                for data in input_rx {
                    queued_by_writer.fetch_sub(data.len(), Ordering::SeqCst);
                    if writer
                        .write_all(&data)
                        .and_then(|()| writer.flush())
                        .is_err()
                    {
                        break;
                    }
                }
            })?;
        let (reader_done_tx, reader_done_rx) = std_mpsc::channel::<()>();
        let for_reader = Arc::clone(terminal);
        std::thread::Builder::new()
            .name("serpiff-terminal-read".into())
            .spawn(move || {
                read_loop(&for_reader, generation, reader);
                // Dropping the sender tells the waiter the output ended.
                drop(reader_done_tx);
            })?;
        let for_waiter = Arc::clone(terminal);
        std::thread::Builder::new()
            .name("serpiff-terminal-wait".into())
            .spawn(move || {
                let status = child.wait();
                let _ = reaped_tx.send(true);
                // Let the reader deliver the last output first, so `exited`
                // comes after it. A descendant that keeps the PTY open (it
                // `setsid`ed / disowned) holds the reader — and so this wait,
                // up to the timeout — and the reader thread itself until it
                // exits (docs/design.md §27).
                let _ = reader_done_rx.recv_timeout(EXIT_DRAIN);
                let code = status.ok().map(|s| i64::from(s.exit_code()));
                on_exit(&for_waiter, generation, code);
            })?;
        Ok(())
    }
}

/// The `LANG` to add when the server's own is missing or empty (§27, #1150,
/// #1175). An app started from Finder has none, and a C locale makes zsh treat
/// multibyte input byte by byte. A `LANG` the user set is left alone.
/// `C.UTF-8` is tried first, but some macOS versions (14.5, for one) do not
/// ship it, so fall back to `en_US.UTF-8`. When neither is found
/// `en_US.UTF-8` is still added: that is no worse than none.
/// `has_locale` tells whether a locale of that name is installed; the caller
/// looks in `/usr/share/locale`, where macOS's libc loads locales from.
fn lang_default(
    current: Option<&OsStr>,
    has_locale: impl Fn(&str) -> bool,
) -> Option<&'static str> {
    match current {
        Some(value) if !value.is_empty() => None,
        _ if has_locale("C.UTF-8") => Some("C.UTF-8"),
        _ => Some("en_US.UTF-8"),
    }
}

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// Forwards a connection's queue to the server, one message of credit each.
/// Ends when the queue does or the connection's credit is closed (it ended).
async fn pump(
    conn: u64,
    mut rx: mpsc::Receiver<ConnEventBody>,
    credit: Arc<Semaphore>,
    out: UnboundedSender<HostMessage>,
) {
    while let Some(body) = rx.recv().await {
        let Ok(permit) = credit.acquire().await else {
            return;
        };
        permit.forget();
        if out
            .send(HostMessage::Event(ConnEvent { conn, body }))
            .is_err()
        {
            return;
        }
    }
}

/// Reads the PTY until it ends, keeping the output and forwarding it to the
/// current connection. A blocking read, hence its own thread.
fn read_loop(terminal: &Terminal, generation: u64, mut reader: Box<dyn Read + Send>) {
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => {
                let sub = {
                    let mut state = terminal.state.lock().unwrap();
                    if state.generation != generation {
                        return;
                    }
                    state.ring.push(&buf[..n]);
                    state.sub.as_ref().map(|s| (s.id, s.tx.clone()))
                };
                if let Some((id, tx)) = sub {
                    deliver(
                        terminal,
                        id,
                        tx,
                        ConnEventBody::Data {
                            bytes: buf[..n].to_vec(),
                        },
                    );
                }
            }
        }
    }
}

fn on_exit(terminal: &Terminal, generation: u64, code: Option<i64>) {
    let sub = {
        let mut state = terminal.state.lock().unwrap();
        if state.generation != generation {
            return;
        }
        state.exited = Some(code);
        state.sub.as_ref().map(|s| (s.id, s.tx.clone()))
    };
    if let Some((id, tx)) = sub {
        deliver(terminal, id, tx, ConnEventBody::Exited { code });
    }
}

/// Sends `message` to connection `id`, waiting while its queue is full (the
/// shell then slows down, as with a real terminal) — but giving up as soon as
/// that connection is no longer the current one, so a stalled client cannot
/// hold the shell's output hostage after a newer one took over.
fn deliver(
    terminal: &Terminal,
    id: u64,
    tx: mpsc::Sender<ConnEventBody>,
    mut message: ConnEventBody,
) {
    loop {
        match tx.try_send(message) {
            Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => return,
            Err(mpsc::error::TrySendError::Full(back)) => message = back,
        }
        let current = terminal
            .state
            .lock()
            .unwrap()
            .sub
            .as_ref()
            .is_some_and(|s| s.id == id);
        if !current {
            return;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// [`stop_terminal`] without waiting, for the synchronous attach: the
/// connection ends as released and the shell is killed on a thread of its own.
fn discard_now(terminal: &Terminal) {
    let shell = {
        let mut state = terminal.state.lock().unwrap();
        state.stopped = true;
        if let Some(sub) = state.sub.take() {
            sub.end(EndReason::Released);
        }
        state.shell.take()
    };
    if let Some(shell) = shell
        && !*shell.reaped.borrow()
    {
        std::thread::spawn(move || kill_tree(shell));
    }
}

async fn stop_entries(entries: Vec<SessionTerminals>) {
    futures_util::future::join_all(entries.into_iter().map(|e| stop_all_of(e, None))).await;
}

/// [`stop_terminal`] for all of a session's shells at once.
async fn stop_all_of(entry: SessionTerminals, released: Option<EndReason>) {
    futures_util::future::join_all(
        entry
            .shells
            .values()
            .map(|terminal| stop_terminal(terminal, released)),
    )
    .await;
}

/// Kills the terminal's shell and its descendants and waits for the reap.
///
/// `reason`: why the connection ends, `None` for a plain stop
/// ([`EndReason::Stopped`]); [`EndReason::Released`] when the terminal stops
/// because its session lost its worktree.
async fn stop_terminal(terminal: &Terminal, reason: Option<EndReason>) {
    let shell = {
        let mut state = terminal.state.lock().unwrap();
        state.stopped = true;
        if let Some(sub) = state.sub.take() {
            sub.end(reason.unwrap_or(EndReason::Stopped));
        }
        state.shell.take()
    };
    let Some(shell) = shell else {
        return;
    };
    let mut reaped = shell.reaped.clone();
    // A reaped shell's pid may already belong to someone else: kill nothing
    // by pid then. Dropping `shell` drops the master, but the PTY itself stays
    // open until the reader thread's duplicate of it ends with the output, and
    // the writer thread may linger: `UnixMasterWriter`'s drop writes an EOT to
    // the PTY, which blocks if a stuck foreground program is not reading.
    if !*reaped.borrow() {
        let _ = tokio::task::spawn_blocking(move || kill_tree(shell)).await;
    }
    let _ = tokio::time::timeout(STOP_TIMEOUT, reaped.wait_for(|reaped| *reaped)).await;
}

/// Unix: sweep the session by its controlling terminal FIRST (it is dropped
/// once the session leader is gone, after which no process can be found by
/// it), then `SIGKILL` the shell's process group (the child is a session
/// leader — portable-pty `setsid`s it — so its pid is also its group id). An
/// interactive shell puts background jobs in process groups of their own,
/// which a group kill misses; `ps -t` lists them on both macOS and Linux.
/// Descendants that detached from the terminal themselves (`setsid`, daemons)
/// survive. Windows: terminate the Job Object the shell was put in (a
/// descendant spawned before the assignment escapes it). The master is still
/// open here, so the tty name cannot have been reused.
fn kill_tree(mut shell: Shell) {
    #[cfg(unix)]
    {
        if let Some(tty) = shell
            .tty
            .as_deref()
            .and_then(|t| t.strip_prefix("/dev").ok())
        {
            let listing = std::process::Command::new("ps")
                .arg("-t")
                .arg(tty.strip_prefix("/").unwrap_or(tty))
                .args(["-o", "pid="])
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output();
            if let Ok(listing) = listing {
                for pid in String::from_utf8_lossy(&listing.stdout)
                    .split_whitespace()
                    .filter_map(|p| p.parse::<libc::pid_t>().ok())
                    .filter(|&p| p > 1)
                {
                    // SAFETY: plain syscall, no pointers.
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                    }
                }
            }
        }
        if let Some(pid) = shell.pid {
            // SAFETY: plain syscall, no pointers.
            unsafe {
                libc::killpg(pid as libc::pid_t, libc::SIGKILL);
            }
        }
    }
    #[cfg(windows)]
    if let Some(tree) = &shell.tree {
        tree.kill();
    }
    let _ = shell.killer.kill();
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn lang_default_leaves_a_set_lang_alone() {
        let never = |_: &str| -> bool { panic!("must not look up locales") };
        assert_eq!(lang_default(Some(OsStr::new("ja_JP.UTF-8")), never), None);
        assert_eq!(lang_default(Some(OsStr::new("C")), never), None);
    }

    #[test]
    fn lang_default_fills_a_missing_or_empty_lang_by_what_is_installed() {
        for current in [None, Some(OsStr::new(""))] {
            assert_eq!(lang_default(current, |_| true), Some("C.UTF-8"));
            assert_eq!(
                lang_default(current, |name| name != "C.UTF-8"),
                Some("en_US.UTF-8")
            );
            assert_eq!(lang_default(current, |_| false), Some("en_US.UTF-8"));
        }
    }

    #[test]
    fn ring_keeps_the_last_bytes_and_starts_on_a_line() {
        let mut ring = Ring::new();
        ring.push(b"abc\n");
        assert_eq!(ring.snapshot(), b"abc\n");
        let line = [b'x'; 99];
        for _ in 0..(RING_CAPACITY / 100 + 10) {
            ring.push(&line);
            ring.push(b"\n");
        }
        assert_eq!(ring.bytes.len(), RING_CAPACITY);
        let snapshot = ring.snapshot();
        assert!(snapshot.len() < RING_CAPACITY);
        assert_eq!(snapshot.len() % 100, 0, "starts at a line start");
        assert!(snapshot.starts_with(&line));
    }

    #[test]
    fn ring_skips_a_split_character_when_there_is_no_newline() {
        let mut ring = Ring::new();
        // Truncation drops two bytes, leaving the tail of a three-byte
        // character ('あ' = E3 81 82) at the front.
        let mut data = vec![b'q', 0xE3, 0x81, 0x82];
        data.extend(std::iter::repeat_n(b'a', RING_CAPACITY - 2));
        ring.push(&data);
        let snapshot = ring.snapshot();
        assert_eq!(snapshot[0], b'a');
    }
}
