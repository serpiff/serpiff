//! The server's end of the conversation with the pty host (docs/design.md §99):
//! sends [`Request`]s, matches each [`Response`](super::protocol::Response) to
//! its request by id, and sorts the output events into the connections they
//! belong to.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::mpsc::error::TryRecvError;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::protocol::{
    ConnEventBody, EndReason, HostMessage, PipeInfo, PipeLogForm, PipeSpec, Request, RequestBody,
    ResponseBody,
};

/// Credit is handed back to the host after this many messages were read (and
/// before the reader waits for the next one), not one by one.
const CREDIT_BATCH: u32 = 64;

/// How long an answer is waited for. A host in another process can hang, and
/// the worktree pool's hook waits for answers with a lock held.
pub const REPLY_TIMEOUT: Duration = Duration::from_secs(10);

/// [`REPLY_TIMEOUT`] for the requests that wait for shells to be reaped
/// (each stop waits up to the host's `STOP_TIMEOUT`, all at once).
pub const STOP_REPLY_TIMEOUT: Duration = Duration::from_secs(20);

fn reply_timeout(body: &RequestBody) -> Duration {
    match body {
        RequestBody::PutLayout { .. }
        | RequestBody::StopSession { .. }
        | RequestBody::DiscardSession { .. }
        | RequestBody::DiscardShell { .. }
        | RequestBody::StopAll => STOP_REPLY_TIMEOUT,
        _ => REPLY_TIMEOUT,
    }
}

/// What a connection receives from its shell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Out {
    /// PTY output (a binary WebSocket frame).
    Data(Vec<u8>),
    /// The kept output has been replayed in full (`{"type":"replayed"}`); sent
    /// exactly once per connection, right after the replayed chunks (even if
    /// there were none) and before the exit notice and any live output.
    Replayed,
    /// The shell exited (`{"type":"exited","code":…}`).
    Exited { code: Option<i64> },
}

/// What a connection to a process with pipes receives (docs/design.md §101).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PipeOut {
    /// A line of stdout, `seq` its number in the host's log.
    Stdout { seq: u64, line: String },
    /// A line the server wrote, in the form the log kept it in; only in the
    /// replay of an attach, before [`PipeOut::Replayed`].
    Written { seq: u64, line: String },
    /// The log was replayed in full (the connection of an attach); what
    /// follows is new.
    Replayed,
    /// A line of stderr.
    Stderr { line: String },
    /// The process ended and its group was killed; the last event. A
    /// connection that ends without one lost the host.
    Exited {
        code: Option<i32>,
        signal: Option<i32>,
        /// Why its end could not be waited for.
        error: Option<String>,
    },
}

/// The transport is gone (or never took the request): nothing more will be
/// answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostGone;

impl std::fmt::Display for HostGone {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the pty host is gone")
    }
}

impl std::error::Error for HostGone {}

/// Where a connection's events go, and the flags that tell how it ended.
enum SlotTx {
    Shell(UnboundedSender<Out>),
    Pipe(UnboundedSender<PipeOut>),
}

struct ConnSlot {
    tx: SlotTx,
    replaced: Arc<AtomicBool>,
    released: Arc<AtomicBool>,
}

/// One event of a connection, of either kind.
enum Event {
    Shell(Out),
    Pipe(PipeOut),
}

impl ConnSlot {
    /// Passes `event` on. `false`: the reader is gone. An event of the other
    /// kind than the connection's is dropped.
    fn send(&self, event: Event) -> bool {
        match (&self.tx, event) {
            (SlotTx::Shell(tx), Event::Shell(out)) => tx.send(out).is_ok(),
            (SlotTx::Pipe(tx), Event::Pipe(out)) => tx.send(out).is_ok(),
            _ => true,
        }
    }
}

struct Pending {
    done: oneshot::Sender<ResponseBody>,
    /// For an attach: registered as the connection when its response comes, so
    /// the events that follow it find their way.
    conn: Option<ConnSlot>,
}

#[derive(Default)]
struct Shared {
    pending: HashMap<u64, Pending>,
    conns: HashMap<u64, ConnSlot>,
    /// The transport ended: no request can be sent any more.
    dead: bool,
}

/// An answer that is still to come.
pub struct Reply {
    rx: oneshot::Receiver<ResponseBody>,
    /// `None`: wait for ever (a host inside this process answers, or is gone).
    timeout: Option<Duration>,
    client: Arc<HostClient>,
}

impl Reply {
    /// The answer. If the host does not give it within the timeout it counts
    /// as gone: the client gives up on it ([`HostClient::is_dead`]), so every
    /// other waiting request fails too and the next operation connects again.
    pub async fn wait(self) -> Result<ResponseBody, HostGone> {
        let Some(timeout) = self.timeout else {
            return self.rx.await.map_err(|_| HostGone);
        };
        match tokio::time::timeout(timeout, self.rx).await {
            Ok(answer) => answer.map_err(|_| HostGone),
            Err(_) => {
                tracing::warn!("the pty host did not answer in time; giving up on it");
                self.client.close();
                Err(HostGone)
            }
        }
    }
}

pub struct HostClient {
    tx: UnboundedSender<Request>,
    next_id: AtomicU64,
    shared: Mutex<Shared>,
    /// Cancelled when the client gives up on the transport.
    close: CancellationToken,
    /// Whether a reply is waited for only so long ([`REPLY_TIMEOUT`]): for a
    /// host in another process, which can hang.
    timeouts: bool,
}

impl HostClient {
    pub fn new(tx: UnboundedSender<Request>) -> Arc<Self> {
        Self::with_close(tx, CancellationToken::new(), false)
    }

    /// A client whose transport is closed by cancelling `close`. With
    /// `timeouts` a reply that does not come in time ends the client.
    pub fn with_close(
        tx: UnboundedSender<Request>,
        close: CancellationToken,
        timeouts: bool,
    ) -> Arc<Self> {
        Arc::new(HostClient {
            tx,
            next_id: AtomicU64::new(0),
            shared: Mutex::new(Shared::default()),
            close,
            timeouts,
        })
    }

    /// Whether the transport is gone: nothing can be sent any more.
    pub fn is_dead(&self) -> bool {
        self.lock().dead
    }

    /// The shared state, also after a thread panicked with it locked: it is
    /// only maps, which stay consistent between the statements that change
    /// them.
    fn lock(&self) -> std::sync::MutexGuard<'_, Shared> {
        self.shared.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Resolves once the transport is closed (by either side).
    pub async fn closed(&self) {
        self.close.cancelled().await;
    }

    /// Gives up on the host: nothing is waited for or sent after this, and
    /// the transport is closed (a socket to a host process; the host keeps
    /// its shells).
    pub fn close(&self) {
        self.bury(&mut self.lock());
    }

    /// Sends a request that is answered. Synchronous: the request is queued
    /// when this returns, in the order of the calls, so a caller that holds a
    /// lock around it decides the order the host sees things in.
    pub fn send(self: &Arc<Self>, body: RequestBody) -> Result<Reply, HostGone> {
        self.send_with(body, None)
    }

    /// Sends a [`RequestBody::Attach`]; the answer's connection is wired to
    /// the returned [`PendingConnection`] when it arrives.
    pub fn send_attach(
        self: &Arc<Self>,
        body: RequestBody,
    ) -> Result<(Reply, PendingConnection), HostGone> {
        let (tx, rx) = unbounded_channel();
        let replaced = Arc::new(AtomicBool::new(false));
        let released = Arc::new(AtomicBool::new(false));
        let slot = ConnSlot {
            tx: SlotTx::Shell(tx),
            replaced: Arc::clone(&replaced),
            released: Arc::clone(&released),
        };
        let reply = self.send_with(body, Some(slot))?;
        Ok((
            reply,
            PendingConnection {
                client: Arc::clone(self),
                rx,
                replaced,
                released,
            },
        ))
    }

    /// Sends a [`RequestBody::SpawnPipe`]; the answer's connection is wired to
    /// the returned [`PendingPipe`] when it arrives.
    fn send_pipe(self: &Arc<Self>, body: RequestBody) -> Result<(Reply, PendingPipe), HostGone> {
        let (tx, rx) = unbounded_channel();
        let slot = ConnSlot {
            tx: SlotTx::Pipe(tx),
            replaced: Arc::new(AtomicBool::new(false)),
            released: Arc::new(AtomicBool::new(false)),
        };
        let reply = self.send_with(body, Some(slot))?;
        Ok((
            reply,
            PendingPipe {
                client: Arc::clone(self),
                rx,
            },
        ))
    }

    /// Starts a process with pipes in the host (docs/design.md §101). The
    /// connection is wired before the answer is read, so no event is missed.
    /// Cancelling the call does not leave the process behind: one the host
    /// started meanwhile is killed.
    pub async fn spawn_pipe(
        self: &Arc<Self>,
        spec: PipeSpec,
    ) -> Result<(PipeStarted, PipeConn), PipeSpawnError> {
        let (reply, pending) = self
            .send_pipe(RequestBody::SpawnPipe { spec })
            .map_err(|_| PipeSpawnError::Gone)?;
        let (done_tx, done_rx) = oneshot::channel();
        let client = Arc::clone(self);
        tokio::spawn(async move {
            let answer = match reply.wait().await {
                Ok(ResponseBody::PipeSpawned { proc, pid, conn }) => {
                    Ok((PipeStarted { proc, pid }, pending.into_conn(conn)))
                }
                Ok(ResponseBody::PipeSpawnFailed { why, not_found }) => {
                    Err(PipeSpawnError::Failed { why, not_found })
                }
                _ => Err(PipeSpawnError::Gone),
            };
            if let Err(Ok((started, mut conn))) = done_tx.send(answer) {
                // Nobody waits for it any more: it is killed, and its end is
                // read before the connection is let go, which is what makes
                // the host forget it.
                client.pipe_kill(started.proc);
                while let Some(event) = conn.recv().await {
                    if matches!(event, PipeOut::Exited { .. }) {
                        break;
                    }
                }
            }
        });
        done_rx.await.map_err(|_| PipeSpawnError::Gone)?
    }

    /// The processes with pipes the host holds (docs/design.md §101).
    pub async fn list_pipes(self: &Arc<Self>) -> Result<Vec<PipeInfo>, HostGone> {
        match self.send(RequestBody::ListPipes)?.wait().await? {
            ResponseBody::Pipes { pipes } => Ok(pipes),
            _ => Err(HostGone),
        }
    }

    /// A connection to the process `proc` the host holds (a server taking it
    /// over): what the host kept of it comes first, up to
    /// [`PipeOut::Replayed`], then the new output. The connection is wired
    /// before the answer is read, so no event is missed.
    pub async fn attach_pipe(
        self: &Arc<Self>,
        proc: u64,
    ) -> Result<(PipeAttached, PipeConn), PipeAttachError> {
        let (reply, pending) = self
            .send_pipe(RequestBody::AttachPipe { proc })
            .map_err(|_| PipeAttachError::Gone)?;
        match reply.wait().await {
            Ok(ResponseBody::PipeAttached {
                conn,
                note,
                truncated,
            }) => Ok((PipeAttached { note, truncated }, pending.into_conn(conn))),
            Ok(ResponseBody::Error { why }) => Err(PipeAttachError::Failed(why)),
            _ => Err(PipeAttachError::Gone),
        }
    }

    /// Kills the process `proc` (its group) and drops it from the host;
    /// returns once it is reaped (or after a timeout). `Err`: the host is
    /// gone.
    pub async fn forget_pipe(self: &Arc<Self>, proc: u64) -> Result<(), HostGone> {
        self.send(RequestBody::PipeForget { proc })?
            .wait()
            .await
            .map(|_| ())
    }

    /// See [`RequestBody::PipeWrite`].
    pub fn pipe_write(&self, proc: u64, line: String, log: PipeLogForm) {
        self.notify(RequestBody::PipeWrite { proc, line, log });
    }

    /// See [`RequestBody::PipeCloseStdin`].
    pub fn pipe_close_stdin(&self, proc: u64) {
        self.notify(RequestBody::PipeCloseStdin { proc });
    }

    /// See [`RequestBody::PipeKill`].
    pub fn pipe_kill(&self, proc: u64) {
        self.notify(RequestBody::PipeKill { proc });
    }

    /// See [`RequestBody::PipeTrim`].
    pub fn pipe_trim(&self, proc: u64, before: u64, pin: Vec<u64>) {
        self.notify(RequestBody::PipeTrim { proc, before, pin });
    }

    /// See [`RequestBody::PipeDropRange`].
    pub fn pipe_drop_range(&self, proc: u64, from: u64, to: u64) {
        self.notify(RequestBody::PipeDropRange { proc, from, to });
    }

    /// See [`RequestBody::PipeNote`].
    pub fn pipe_note(&self, proc: u64, note: serde_json::Value) {
        self.notify(RequestBody::PipeNote { proc, note });
    }

    fn send_with(
        self: &Arc<Self>,
        body: RequestBody,
        conn: Option<ConnSlot>,
    ) -> Result<Reply, HostGone> {
        debug_assert!(body.expects_response());
        let timeout = self.timeouts.then(|| reply_timeout(&body));
        let mut shared = self.lock();
        if shared.dead {
            return Err(HostGone);
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (done, reply) = oneshot::channel();
        shared.pending.insert(id, Pending { done, conn });
        if self.tx.send(Request { id, body }).is_err() {
            self.bury(&mut shared);
            return Err(HostGone);
        }
        Ok(Reply {
            rx: reply,
            timeout,
            client: Arc::clone(self),
        })
    }

    /// Sends a request that has no answer.
    pub fn notify(&self, body: RequestBody) {
        debug_assert!(!body.expects_response());
        // Nothing is sent after the client was closed or the host was lost.
        if self.lock().dead {
            return;
        }
        if self.tx.send(Request { id: 0, body }).is_err() {
            self.bury(&mut self.lock());
        }
    }

    /// The transport is gone (or is given up on): nothing is answered any
    /// more, so every waiting request fails and every connection ends (as
    /// stopped), and the transport is closed.
    fn bury(&self, shared: &mut Shared) {
        shared.dead = true;
        shared.pending.clear();
        shared.conns.clear();
        self.close.cancel();
    }

    /// Stops listening for `conn`'s events. Whether it was still listened for
    /// (that is, the host has not ended it).
    fn forget_conn(&self, conn: u64) -> bool {
        self.lock().conns.remove(&conn).is_some()
    }

    /// Reads the host's messages until the transport ends. Then every request
    /// still waiting fails and every connection ends as stopped.
    pub async fn run(self: Arc<Self>, mut rx: UnboundedReceiver<HostMessage>) {
        let close = self.close.clone();
        loop {
            let message = tokio::select! {
                message = rx.recv() => message,
                _ = close.cancelled() => None,
            };
            let Some(message) = message else { break };
            match message {
                HostMessage::Response(response) => {
                    let mut shared = self.lock();
                    let Some(pending) = shared.pending.remove(&response.id) else {
                        continue;
                    };
                    if let Some(slot) = pending.conn
                        && let ResponseBody::Attached { conn, .. }
                        | ResponseBody::PipeSpawned { conn, .. }
                        | ResponseBody::PipeAttached { conn, .. } = &response.body
                    {
                        shared.conns.insert(*conn, slot);
                    }
                    drop(shared);
                    let _ = pending.done.send(response.body);
                }
                HostMessage::Event(event) => {
                    let mut shared = self.lock();
                    let out = match event.body {
                        ConnEventBody::PipeStdout { seq, line } => {
                            Event::Pipe(PipeOut::Stdout { seq, line })
                        }
                        ConnEventBody::PipeWritten { seq, line } => {
                            Event::Pipe(PipeOut::Written { seq, line })
                        }
                        ConnEventBody::PipeReplayed => Event::Pipe(PipeOut::Replayed),
                        ConnEventBody::PipeStderr { line } => Event::Pipe(PipeOut::Stderr { line }),
                        ConnEventBody::PipeExited {
                            code,
                            signal,
                            error,
                        } => Event::Pipe(PipeOut::Exited {
                            code,
                            signal,
                            error,
                        }),
                        ConnEventBody::End { reason } => {
                            // Dropping the slot closes the queue: the reader
                            // ends after what had already arrived.
                            if let Some(slot) = shared.conns.remove(&event.conn) {
                                match reason {
                                    EndReason::Replaced => {
                                        slot.replaced.store(true, Ordering::SeqCst)
                                    }
                                    EndReason::Released => {
                                        slot.released.store(true, Ordering::SeqCst)
                                    }
                                    EndReason::Stopped => {}
                                }
                            }
                            continue;
                        }
                        ConnEventBody::Data { bytes } => Event::Shell(Out::Data(bytes)),
                        ConnEventBody::Replayed => Event::Shell(Out::Replayed),
                        ConnEventBody::Exited { code } => Event::Shell(Out::Exited { code }),
                    };
                    if let Some(slot) = shared.conns.get(&event.conn)
                        && !slot.send(out)
                    {
                        // The reader is gone (an attach that was cancelled
                        // after the host made the connection): the host's
                        // end of it has to go too, or its shell would wait
                        // for credit that never comes. `tx` is not behind
                        // the lock this holds.
                        shared.conns.remove(&event.conn);
                        let _ = self.tx.send(Request {
                            id: 0,
                            body: RequestBody::Detach { conn: event.conn },
                        });
                    }
                }
            }
        }
        self.bury(&mut self.lock());
    }
}

/// What [`HostClient::spawn_pipe`] started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PipeStarted {
    /// Names the process in the requests about it.
    pub proc: u64,
    pub pid: u32,
}

/// What [`HostClient::attach_pipe`] found besides the connection.
#[derive(Debug, Clone, PartialEq)]
pub struct PipeAttached {
    /// What the server last noted with the process.
    pub note: Option<serde_json::Value>,
    /// The log lost lines for its size, so it cannot be replayed whole.
    pub truncated: bool,
}

/// Why [`HostClient::attach_pipe`] made no connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PipeAttachError {
    /// The host is gone.
    Gone,
    /// The host has no such process.
    Failed(String),
}

/// Why [`HostClient::spawn_pipe`] started nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PipeSpawnError {
    /// The host is gone.
    Gone,
    /// The host could not start it.
    Failed {
        why: String,
        /// The program was not found.
        not_found: bool,
    },
}

/// The receiving end of a connection whose spawn was sent.
struct PendingPipe {
    client: Arc<HostClient>,
    rx: UnboundedReceiver<PipeOut>,
}

impl PendingPipe {
    fn into_conn(self, id: u64) -> PipeConn {
        PipeConn {
            id,
            rx: self.rx,
            client: self.client,
            unacked: 0,
        }
    }
}

/// A process's connection: its output, in order, ending with
/// [`PipeOut::Exited`] (or, if the host is lost, without it).
pub struct PipeConn {
    pub id: u64,
    rx: UnboundedReceiver<PipeOut>,
    client: Arc<HostClient>,
    /// Messages read that the host has not got credit back for.
    unacked: u32,
}

impl PipeConn {
    /// The next event, or `None` once the connection is over (after what had
    /// already arrived). Gives the host credit back as events are read.
    pub async fn recv(&mut self) -> Option<PipeOut> {
        let out = match self.rx.try_recv() {
            Ok(out) => out,
            Err(TryRecvError::Empty) => {
                // About to wait: the host may be waiting for credit.
                self.return_credit();
                self.rx.recv().await?
            }
            Err(TryRecvError::Disconnected) => return None,
        };
        self.unacked += 1;
        if self.unacked >= CREDIT_BATCH {
            self.return_credit();
        }
        Some(out)
    }

    fn return_credit(&mut self) {
        if self.unacked > 0 {
            self.client.notify(RequestBody::Credit {
                conn: self.id,
                count: self.unacked,
            });
            self.unacked = 0;
        }
    }

    /// Tells the host this connection is dropped (the process keeps running).
    pub fn detach(&self) {
        if self.client.forget_conn(self.id) {
            self.client.notify(RequestBody::Detach { conn: self.id });
        }
    }
}

impl Drop for PipeConn {
    fn drop(&mut self) {
        self.detach();
    }
}

/// The receiving end of a connection whose attach was sent.
pub struct PendingConnection {
    client: Arc<HostClient>,
    rx: UnboundedReceiver<Out>,
    replaced: Arc<AtomicBool>,
    released: Arc<AtomicBool>,
}

impl PendingConnection {
    pub fn into_connection(self, id: u64, terminal: u64) -> Connection {
        Connection {
            id,
            terminal,
            rx: self.rx,
            client: self.client,
            replaced: self.replaced,
            released: self.released,
            unacked: 0,
        }
    }
}

/// One connection's receiving end, from
/// [`TerminalHub::attach`](crate::terminal::TerminalHub::attach).
pub struct Connection {
    pub id: u64,
    /// The host's terminal this connection is on (for a discard).
    pub(crate) terminal: u64,
    rx: UnboundedReceiver<Out>,
    client: Arc<HostClient>,
    replaced: Arc<AtomicBool>,
    released: Arc<AtomicBool>,
    /// Messages read that the host has not got credit back for.
    unacked: u32,
}

impl Connection {
    /// The next message, or `None` once the connection is over (after what
    /// had already arrived). Gives the host credit back as messages are read.
    pub async fn recv(&mut self) -> Option<Out> {
        let out = match self.rx.try_recv() {
            Ok(out) => out,
            Err(TryRecvError::Empty) => {
                // About to wait: the host may be waiting for credit.
                self.return_credit();
                self.rx.recv().await?
            }
            Err(TryRecvError::Disconnected) => return None,
        };
        self.unacked += 1;
        if self.unacked >= CREDIT_BATCH {
            self.return_credit();
        }
        Some(out)
    }

    fn return_credit(&mut self) {
        if self.unacked > 0 {
            self.client.notify(RequestBody::Credit {
                conn: self.id,
                count: self.unacked,
            });
            self.unacked = 0;
        }
    }

    /// Tells the host this connection is dropped (its shell keeps running).
    /// Nothing is sent if the host already ended the connection, and the
    /// drop of this connection sends nothing more.
    pub fn detach(&self) {
        if self.client.forget_conn(self.id) {
            self.client.notify(RequestBody::Detach { conn: self.id });
        }
    }

    /// Messages that arrived and were not read (tests).
    #[doc(hidden)]
    pub fn queued(&self) -> usize {
        self.rx.len()
    }

    /// Whether a newer connection took this one's place (check after
    /// [`recv`](Self::recv) ends).
    pub fn was_replaced(&self) -> bool {
        self.replaced.load(Ordering::SeqCst)
    }

    /// Whether the terminal was stopped because the session lost its worktree
    /// ([`TerminalHub::discard_session`](crate::terminal::TerminalHub::discard_session);
    /// check after [`recv`](Self::recv) ends).
    pub fn was_released(&self) -> bool {
        self.released.load(Ordering::SeqCst)
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        // Dropped without a detach (a cancelled task, a panic): tell the host,
        // or its shell would wait for credit that never comes. Nothing to tell
        // if the host already ended the connection.
        self.detach();
    }
}
