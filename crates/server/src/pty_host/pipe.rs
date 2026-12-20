//! The pty host's processes with pipes (docs/design.md §101): what a Claude
//! chat's `claude` is. Like a shell, one is started by the host, in a process
//! group of its own, and keeps running while no server is connected; unlike a
//! shell its output is not a byte stream but lines, and the host keeps the
//! lines it read (and the ones the server wrote) in a log, for a server that
//! takes the host over to read again.
//!
//! The host does not interpret what it carries. Per process:
//! - a writer task owns stdin and writes the lines in the order they arrived;
//! - a reader task each for stdout (logged and sent) and stderr (only sent);
//! - a waiter task owns the `Child`: when it ends (or is killed) the group is
//!   killed, the readers are given [`DRAIN_TIMEOUT`] to finish, and then the
//!   exit is sent, after every line.
//!
//! Output is read whether or not a connection is there, so the process never
//! blocks on a full pipe. A connection is sent the events by a pump, one
//! message of credit each, as for a shell (a connection that does not read
//! holds the readers, and so the process, back; one that is gone lets them
//! go).

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serpiff_core::store::ChatId;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::UnboundedSender;
use tokio::sync::{Semaphore, mpsc, watch};
use tokio_util::sync::CancellationToken;

use super::protocol::{
    CHANNEL_CAPACITY, ConnEventBody, PipeInfo, PipeKind, PipeLogForm, PipeSpec, ResponseBody,
};

/// How much of a process's log is kept (the bytes of the lines).
pub const LOG_CAPACITY: usize = 8 * 1024 * 1024;

/// How long the readers may take, after the process ended, to reach the end of
/// its output (a descendant that outlived it may hold the pipe open).
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// How long a stop waits for the processes to be reaped.
const STOP_TIMEOUT: Duration = Duration::from_secs(2);

/// Where a line of the log came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogSource {
    /// The process's stdout.
    Stdout,
    /// What the server wrote (in the form it asked to keep).
    Server,
}

/// One line of a process's log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogEntry {
    pub seq: u64,
    pub from: LogSource,
    pub line: String,
}

/// How a process ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PipeExit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
    pub error: Option<String>,
}

/// What the host keeps of a process, for the server that takes it over.
#[derive(Debug, Clone, PartialEq)]
pub struct PipeSnapshot {
    pub proc: u64,
    pub chat: ChatId,
    pub kind: PipeKind,
    pub pid: u32,
    pub cwd: PathBuf,
    /// The log, oldest first, numbers rising.
    pub log: Vec<LogEntry>,
    /// Lines were dropped for the log's size, so it cannot be replayed whole.
    pub truncated: bool,
    pub note: Option<serde_json::Value>,
    /// `Some` once the process ended.
    pub exit: Option<PipeExit>,
}

/// The lines kept, numbered by arrival.
struct Log {
    entries: VecDeque<LogEntry>,
    /// The bytes of the lines in `entries`.
    bytes: usize,
    next_seq: u64,
    truncated: bool,
    capacity: usize,
    /// The highest number of a line the capacity dropped (the log is truncated since).
    lost_up_to: Option<u64>,
    /// Whether lines are kept at all: only a process the server takes over
    /// again (a chat's) has a log; the numbers go on either way.
    recording: bool,
}

impl Log {
    fn new(capacity: usize, recording: bool) -> Self {
        Log {
            recording,
            entries: VecDeque::new(),
            bytes: 0,
            next_seq: 0,
            truncated: false,
            capacity,
            lost_up_to: None,
        }
    }

    /// Keeps `line` and returns its number. Over the capacity the oldest lines
    /// go (pinned ones too), and the log is marked truncated.
    fn push(&mut self, from: LogSource, line: String) -> u64 {
        let seq = self.next_seq;
        self.next_seq += 1;
        if !self.recording {
            return seq;
        }
        self.bytes += line.len();
        self.entries.push_back(LogEntry { seq, from, line });
        while self.bytes > self.capacity {
            let Some(old) = self.entries.pop_front() else {
                break;
            };
            self.bytes -= old.line.len();
            self.truncated = true;
            self.lost_up_to = Some(self.lost_up_to.map_or(old.seq, |m| m.max(old.seq)));
        }
        seq
    }

    /// Drops what is numbered below `before`, but the lines in `pin`.
    fn trim(&mut self, before: u64, pin: &[u64]) {
        self.entries
            .retain(|entry| entry.seq >= before || pin.contains(&entry.seq));
        self.bytes = self.entries.iter().map(|entry| entry.line.len()).sum();
        // What the capacity dropped is all before what is left to build from (and the pinned
        // lines are there): the log can be replayed whole again.
        if self.truncated
            && self.lost_up_to.is_some_and(|lost| lost < before)
            && pin
                .iter()
                .all(|seq| self.entries.iter().any(|entry| entry.seq == *seq))
        {
            self.truncated = false;
            self.lost_up_to = None;
        }
    }

    /// Drops the stdout lines numbered `from` to `to` (the server's own lines are the web's side
    /// of the conversation, and are kept).
    fn drop_range(&mut self, from: u64, to: u64) {
        self.entries.retain(|entry| {
            !(entry.seq >= from && entry.seq <= to && entry.from == LogSource::Stdout)
        });
        self.bytes = self.entries.iter().map(|entry| entry.line.len()).sum();
    }
}

type Registry = Arc<Mutex<HashMap<u64, Weak<PipeProc>>>>;

/// The connection a process's events go to; see `Subscriber` of the shells.
struct PipeSub {
    id: u64,
    tx: mpsc::Sender<ConnEventBody>,
    /// Cancelled when the connection goes: a reader waiting for room in `tx`
    /// stops waiting.
    gone: CancellationToken,
    /// `true` once what the connection must get first (the replay of an
    /// attach) is queued: the live lines wait for it, so they come after.
    ready: watch::Receiver<bool>,
    credit: Arc<Semaphore>,
    registry: Registry,
}

/// What a reader needs to hand an event to the process's connection.
struct SubHandle {
    tx: mpsc::Sender<ConnEventBody>,
    gone: CancellationToken,
    ready: watch::Receiver<bool>,
}

impl Drop for PipeSub {
    fn drop(&mut self) {
        self.credit.close();
        self.gone.cancel();
        self.registry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id);
    }
}

struct PipeState {
    log: Log,
    note: Option<serde_json::Value>,
    /// `None` once stdin is closed.
    stdin: Option<UnboundedSender<String>>,
    sub: Option<PipeSub>,
    exit: Option<PipeExit>,
}

pub(super) struct PipeProc {
    id: u64,
    chat: ChatId,
    kind: PipeKind,
    pid: u32,
    cwd: PathBuf,
    kill: CancellationToken,
    /// `true` once the child was reaped and its group killed.
    reaped: watch::Receiver<bool>,
    state: Mutex<PipeState>,
}

impl PipeProc {
    fn lock(&self) -> std::sync::MutexGuard<'_, PipeState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn sub(state: &PipeState) -> Option<SubHandle> {
        state.sub.as_ref().map(|sub| SubHandle {
            tx: sub.tx.clone(),
            gone: sub.gone.clone(),
            ready: sub.ready.clone(),
        })
    }

    fn snapshot(&self) -> PipeSnapshot {
        let state = self.lock();
        PipeSnapshot {
            proc: self.id,
            chat: self.chat,
            kind: self.kind,
            pid: self.pid,
            cwd: self.cwd.clone(),
            log: state.log.entries.iter().cloned().collect(),
            truncated: state.log.truncated,
            note: state.note.clone(),
            exit: state.exit.clone(),
        }
    }
}

/// Sends `body` to the connection (if there is one), waiting while its queue
/// is full, but not once the connection is gone.
async fn deliver(sub: Option<SubHandle>, body: ConnEventBody) {
    if let Some(SubHandle {
        tx,
        gone,
        mut ready,
    }) = sub
    {
        tokio::select! {
            _ = async {
                // After the replay of an attach, if there is one.
                let _ = ready.wait_for(|ready| *ready).await;
                let _ = tx.send(body).await;
            } => {}
            _ = gone.cancelled() => {}
        }
    }
}

/// The processes of a host.
///
/// Lock order: `procs` and a process's `state` are never held together. Take
/// the `Arc`s out of `procs` first and look at their states after it is
/// released; decide under a state, release it, then change `procs`. (A
/// state's lock may be held while the `conns` registry is taken, by the
/// drop of a [`PipeSub`], and never the other way.)
pub(super) struct Pipes {
    procs: Mutex<HashMap<u64, Arc<PipeProc>>>,
    next_proc: AtomicU64,
    /// The process of every current connection.
    conns: Registry,
    log_capacity: usize,
}

/// A connection just made by a spawn: what the pump needs.
pub(super) struct NewPipeConn {
    pub id: u64,
    pub rx: mpsc::Receiver<ConnEventBody>,
    pub credit: Arc<Semaphore>,
}

/// What an attach found, and sends once its answer is out: the log, then
/// [`ConnEventBody::PipeReplayed`], then (a process that ended) its end.
pub(super) struct PipeAttach {
    pub note: Option<serde_json::Value>,
    pub truncated: bool,
    log: Vec<LogEntry>,
    exit: Option<PipeExit>,
    tx: mpsc::Sender<ConnEventBody>,
    gone: CancellationToken,
    ready: watch::Sender<bool>,
}

impl PipeAttach {
    /// Queues the replay (a task: the connection may not read for a while).
    /// The live output of the process waits for it.
    pub(super) fn start(self) {
        let PipeAttach {
            log,
            exit,
            tx,
            gone,
            ready,
            ..
        } = self;
        tokio::spawn(async move {
            let send = async {
                for entry in log {
                    let body = match entry.from {
                        LogSource::Stdout => ConnEventBody::PipeStdout {
                            seq: entry.seq,
                            line: entry.line,
                        },
                        LogSource::Server => ConnEventBody::PipeWritten {
                            seq: entry.seq,
                            line: entry.line,
                        },
                    };
                    if tx.send(body).await.is_err() {
                        return;
                    }
                }
                if tx.send(ConnEventBody::PipeReplayed).await.is_err() {
                    return;
                }
                if let Some(exit) = exit {
                    let _ = tx
                        .send(ConnEventBody::PipeExited {
                            code: exit.code,
                            signal: exit.signal,
                            error: exit.error,
                        })
                        .await;
                }
            };
            tokio::select! {
                _ = send => {}
                _ = gone.cancelled() => {}
            }
            let _ = ready.send(true);
        });
    }
}

/// A spawned process whose tasks are not started yet: the answer to the spawn
/// goes first, so that no event comes before it.
pub(super) struct Spawned {
    proc: Arc<PipeProc>,
    child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    stdin_rx: mpsc::UnboundedReceiver<String>,
    stdout: tokio::process::ChildStdout,
    stderr: tokio::process::ChildStderr,
    reaped_tx: watch::Sender<bool>,
    pub response: ResponseBody,
}

fn spawn_error(e: std::io::Error, program: &str) -> ResponseBody {
    ResponseBody::PipeSpawnFailed {
        not_found: e.kind() == std::io::ErrorKind::NotFound,
        why: format!("failed to start `{program}`: {e}"),
    }
}

impl Pipes {
    pub(super) fn new() -> Arc<Self> {
        Self::with_capacity(LOG_CAPACITY)
    }

    pub(super) fn with_capacity(log_capacity: usize) -> Arc<Self> {
        Arc::new(Pipes {
            procs: Mutex::new(HashMap::new()),
            next_proc: AtomicU64::new(0),
            conns: Arc::new(Mutex::new(HashMap::new())),
            log_capacity,
        })
    }

    fn procs(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Arc<PipeProc>>> {
        self.procs.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn get(&self, proc: u64) -> Option<Arc<PipeProc>> {
        self.procs().get(&proc).cloned()
    }

    /// Starts the process. `conn_id` is the connection made for it. Needs a
    /// runtime.
    pub(super) fn spawn(
        self: &Arc<Self>,
        spec: PipeSpec,
        conn_id: u64,
    ) -> Result<(Spawned, NewPipeConn), ResponseBody> {
        let mut cmd = serpiff_lsp::process::tokio_command(&spec.program);
        cmd.args(&spec.args)
            .current_dir(&spec.cwd)
            .env_clear()
            .envs(spec.env.iter().map(|(name, value)| (name, value)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        // Its own process group, so a kill takes the tools it started with it.
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd.spawn().map_err(|e| spawn_error(e, &spec.program))?;
        let pid = child.id().unwrap_or(0);
        let stdin = child.stdin.take().expect("stdin was piped");
        let stdout = child.stdout.take().expect("stdout was piped");
        let stderr = child.stderr.take().expect("stderr was piped");
        let (stdin_tx, stdin_rx) = mpsc::unbounded_channel();
        let (reaped_tx, reaped_rx) = watch::channel(false);
        let id = self.next_proc.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = mpsc::channel(CHANNEL_CAPACITY);
        let credit = Arc::new(Semaphore::new(CHANNEL_CAPACITY));
        let proc = Arc::new(PipeProc {
            id,
            chat: spec.chat,
            kind: spec.kind,
            pid,
            cwd: spec.cwd.clone(),
            kill: CancellationToken::new(),
            reaped: reaped_rx,
            state: Mutex::new(PipeState {
                log: Log::new(self.log_capacity, spec.kind == PipeKind::Chat),
                note: None,
                stdin: Some(stdin_tx),
                sub: Some(PipeSub {
                    id: conn_id,
                    tx,
                    gone: CancellationToken::new(),
                    ready: watch::channel(true).1,
                    credit: Arc::clone(&credit),
                    registry: Arc::clone(&self.conns),
                }),
                exit: None,
            }),
        });
        self.procs().insert(id, Arc::clone(&proc));
        self.conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(conn_id, Arc::downgrade(&proc));
        let spawned = Spawned {
            proc,
            child,
            stdin,
            stdin_rx,
            stdout,
            stderr,
            reaped_tx,
            response: ResponseBody::PipeSpawned {
                proc: id,
                pid,
                conn: conn_id,
            },
        };
        Ok((
            spawned,
            NewPipeConn {
                id: conn_id,
                rx,
                credit,
            },
        ))
    }

    /// See [`RequestBody::PipeWrite`](super::protocol::RequestBody::PipeWrite).
    pub(super) fn write(&self, proc: u64, line: String, log: PipeLogForm) {
        let Some(proc) = self.get(proc) else {
            return;
        };
        let mut state = proc.lock();
        // Written to a process that is not listening any more: nothing is
        // kept either.
        let Some(stdin) = state.stdin.clone() else {
            return;
        };
        let kept = match log {
            PipeLogForm::Same => Some(line.clone()),
            PipeLogForm::As(kept) => Some(kept),
            PipeLogForm::Skip => None,
        };
        // Only what reached the writer's queue is kept.
        if stdin.send(line).is_err() {
            return;
        }
        if let Some(kept) = kept {
            state.log.push(LogSource::Server, kept);
        }
    }

    pub(super) fn close_stdin(&self, proc: u64) {
        if let Some(proc) = self.get(proc) {
            // The writer ends when the queue has been written out.
            proc.lock().stdin = None;
        }
    }

    pub(super) fn kill(&self, proc: u64) {
        if let Some(proc) = self.get(proc) {
            proc.kill.cancel();
        }
    }

    pub(super) fn trim(&self, proc: u64, before: u64, pin: &[u64]) {
        if let Some(proc) = self.get(proc) {
            proc.lock().log.trim(before, pin);
        }
    }

    pub(super) fn drop_range(&self, proc: u64, from: u64, to: u64) {
        if let Some(proc) = self.get(proc) {
            proc.lock().log.drop_range(from, to);
        }
    }

    pub(super) fn note(&self, proc: u64, note: serde_json::Value) {
        if let Some(proc) = self.get(proc) {
            proc.lock().note = Some(note);
        }
    }

    /// Gives the connection `count` more messages of credit, up to what a
    /// fresh connection has. Whether `conn` is a process's.
    pub(super) fn credit(&self, conn: u64, count: u32) -> bool {
        let Some(proc) = self.proc_of(conn) else {
            return false;
        };
        let state = proc.lock();
        if let Some(sub) = state.sub.as_ref().filter(|sub| sub.id == conn) {
            let room = CHANNEL_CAPACITY.saturating_sub(sub.credit.available_permits());
            sub.credit.add_permits((count as usize).min(room));
        }
        true
    }

    /// Drops the connection (the process keeps running). A process that has
    /// ended is forgotten with it: the server read the end (or gave up on
    /// it), and nothing is left to hand over. Whether `conn` is a process's.
    pub(super) fn detach(&self, conn: u64) -> bool {
        let Some(proc) = self.proc_of(conn) else {
            return false;
        };
        let forget = {
            let mut state = proc.lock();
            if state.sub.as_ref().is_some_and(|sub| sub.id == conn) {
                state.sub = None;
                state.exit.is_some()
            } else {
                false
            }
        };
        // Not under the process's lock (see the order at `Pipes`).
        if forget {
            self.procs().remove(&proc.id);
        }
        true
    }

    fn proc_of(&self, conn: u64) -> Option<Arc<PipeProc>> {
        self.conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&conn)
            .and_then(Weak::upgrade)
    }

    /// Drops every connection (the processes keep running).
    pub(super) fn disconnect(&self) {
        let procs: Vec<_> = self.procs().values().cloned().collect();
        for proc in procs {
            let sub = proc.lock().sub.take();
            drop(sub);
        }
    }

    /// How many processes have not ended.
    pub(super) fn running(&self) -> usize {
        let procs: Vec<_> = self.procs().values().cloned().collect();
        procs.iter().filter(|proc| !*proc.reaped.borrow()).count()
    }

    /// What each process is, without its log.
    pub(super) fn infos(&self) -> Vec<PipeInfo> {
        let procs: Vec<_> = self.procs().values().cloned().collect();
        let mut all: Vec<_> = procs
            .iter()
            .map(|proc| {
                let state = proc.lock();
                PipeInfo {
                    proc: proc.id,
                    chat: proc.chat,
                    kind: proc.kind,
                    pid: proc.pid,
                    cwd: proc.cwd.clone(),
                    truncated: state.log.truncated,
                    exited: state.exit.is_some(),
                    worker_grace: state
                        .note
                        .as_ref()
                        .and_then(|note| note.get("worker_grace"))
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(false),
                }
            })
            .collect();
        all.sort_by_key(|info| info.proc);
        all
    }

    /// Makes `conn_id` the process's connection (replacing the one it has),
    /// and takes the log in the same step under the process's lock, so that
    /// every line is in the replay or comes live, never both and never
    /// neither. `None`: there is no such process.
    pub(super) fn attach(&self, proc: u64, conn_id: u64) -> Option<(PipeAttach, NewPipeConn)> {
        let proc = self.get(proc)?;
        let (tx, rx) = mpsc::channel(CHANNEL_CAPACITY);
        let credit = Arc::new(Semaphore::new(CHANNEL_CAPACITY));
        let gone = CancellationToken::new();
        let (ready_tx, ready_rx) = watch::channel(false);
        let (old, attach) = {
            let mut state = proc.lock();
            let old = state.sub.replace(PipeSub {
                id: conn_id,
                tx: tx.clone(),
                gone: gone.clone(),
                ready: ready_rx,
                credit: Arc::clone(&credit),
                registry: Arc::clone(&self.conns),
            });
            self.conns
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(conn_id, Arc::downgrade(&proc));
            let attach = PipeAttach {
                note: state.note.clone(),
                truncated: state.log.truncated,
                log: state.log.entries.iter().cloned().collect(),
                exit: state.exit.clone(),
                tx,
                gone,
                ready: ready_tx,
            };
            (old, attach)
        };
        // Not under the process's lock (see the order at `Pipes`).
        drop(old);
        Some((
            attach,
            NewPipeConn {
                id: conn_id,
                rx,
                credit,
            },
        ))
    }

    /// Kills the process's group, waits for the reap and drops it from the
    /// host. One that ended is only dropped.
    pub(super) async fn forget(&self, proc: u64) {
        // Taken out first, so that nothing finds it while it is killed.
        let Some(proc) = self.procs().remove(&proc) else {
            return;
        };
        let mut reaped = proc.reaped.clone();
        if !*reaped.borrow() {
            kill_group(proc.pid);
        }
        proc.kill.cancel();
        let _ = tokio::time::timeout(STOP_TIMEOUT, reaped.wait_for(|reaped| *reaped)).await;
        // No more events for anyone.
        let sub = proc.lock().sub.take();
        drop(sub);
    }

    pub(super) fn snapshot(&self, proc: u64) -> Option<PipeSnapshot> {
        self.get(proc).map(|proc| proc.snapshot())
    }

    pub(super) fn snapshots(&self) -> Vec<PipeSnapshot> {
        let procs: Vec<_> = self.procs().values().cloned().collect();
        let mut all: Vec<_> = procs.iter().map(|proc| proc.snapshot()).collect();
        all.sort_by_key(|snapshot| snapshot.proc);
        all
    }

    /// Kills every process's group at once, without waiting, and forgets
    /// them. For where there is no await (a host that is dropped).
    pub(super) fn kill_now(&self) {
        let procs: Vec<_> = self.procs().drain().map(|(_, proc)| proc).collect();
        for proc in procs {
            if !*proc.reaped.borrow() {
                kill_group(proc.pid);
            }
            proc.kill.cancel();
        }
    }

    /// Kills every process's group and waits for the reaps. The ones nobody is
    /// connected to are forgotten; the others stay until their connection is
    /// dropped, so that it is told of the end.
    pub(super) async fn stop_all(&self) {
        let procs: Vec<_> = self.procs().values().cloned().collect();
        let waits = procs.iter().map(|proc| async move {
            let mut reaped = proc.reaped.clone();
            if !*reaped.borrow() {
                kill_group(proc.pid);
            }
            proc.kill.cancel();
            let _ = tokio::time::timeout(STOP_TIMEOUT, reaped.wait_for(|reaped| *reaped)).await;
        });
        futures_util::future::join_all(waits).await;
        let unconnected: Vec<u64> = procs
            .iter()
            .filter(|proc| proc.lock().sub.is_none())
            .map(|proc| proc.id)
            .collect();
        let mut map = self.procs();
        for id in unconnected {
            map.remove(&id);
        }
    }
}

impl Spawned {
    /// Starts the tasks.
    pub(super) fn start(self) {
        let Spawned {
            proc,
            mut child,
            mut stdin,
            mut stdin_rx,
            stdout,
            stderr,
            reaped_tx,
            ..
        } = self;

        // The only owner of stdin: it closes when the queue's sender is gone
        // (and what was queued has been written).
        tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err()
                    || stdin.write_all(b"\n").await.is_err()
                    || stdin.flush().await.is_err()
                {
                    break;
                }
            }
        });

        // Cancelled [`DRAIN_TIMEOUT`] after the process ended: the readers
        // stop reading a pipe a survivor holds open. What they have read is
        // still delivered (and logged) in full.
        let drained = CancellationToken::new();
        let out_task = {
            let proc = Arc::clone(&proc);
            let drained = drained.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout);
                let mut buf = Vec::new();
                while let Some(line) = read_line(&mut reader, &mut buf, &drained).await {
                    let (seq, sub) = {
                        let mut state = proc.lock();
                        let seq = state.log.push(LogSource::Stdout, line.clone());
                        (seq, PipeProc::sub(&state))
                    };
                    deliver(sub, ConnEventBody::PipeStdout { seq, line }).await;
                }
            })
        };
        let err_task = {
            let proc = Arc::clone(&proc);
            let drained = drained.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut buf = Vec::new();
                while let Some(line) = read_line(&mut reader, &mut buf, &drained).await {
                    let sub = PipeProc::sub(&proc.lock());
                    deliver(sub, ConnEventBody::PipeStderr { line }).await;
                }
            })
        };

        tokio::spawn(async move {
            let status = tokio::select! {
                status = child.wait() => status,
                _ = proc.kill.cancelled() => {
                    kill_group(proc.pid);
                    let _ = child.start_kill();
                    child.wait().await
                }
            };
            // Whatever the tools it started left running goes too (they would
            // stay in the worktree, which may go to another session).
            kill_group(proc.pid);
            let _ = reaped_tx.send(true);
            // What it said last is sent before the exit; a reader still
            // waiting after that (a pipe held open) is given up.
            let timer = tokio::spawn(async move {
                tokio::time::sleep(DRAIN_TIMEOUT).await;
                drained.cancel();
            });
            let _ = out_task.await;
            let _ = err_task.await;
            timer.abort();
            let exit = match &status {
                Ok(status) => PipeExit {
                    code: status.code(),
                    signal: signal_of(status),
                    error: None,
                },
                Err(e) => PipeExit {
                    code: None,
                    signal: None,
                    error: Some(e.to_string()),
                },
            };
            let sub = {
                let mut state = proc.lock();
                state.exit = Some(exit.clone());
                state.stdin = None;
                PipeProc::sub(&state)
            };
            deliver(
                sub,
                ConnEventBody::PipeExited {
                    code: exit.code,
                    signal: exit.signal,
                    error: exit.error,
                },
            )
            .await;
        });
    }
}

/// The next line (without its newline, nor the carriage return before it),
/// the bytes that are not UTF-8 replaced. `None` at the end or on an error.
async fn read_line<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    buf: &mut Vec<u8>,
    stop: &CancellationToken,
) -> Option<String> {
    buf.clear();
    // A line that was read already is taken whatever `stop` says (`select!`
    // picks at random among what is ready); only waiting for more is cut off.
    let read = if reader.buffer().contains(&b'\n') {
        reader.read_until(b'\n', buf).await
    } else {
        tokio::select! {
            read = reader.read_until(b'\n', buf) => read,
            _ = stop.cancelled() => return None,
        }
    };
    match read {
        Ok(0) | Err(_) => None,
        Ok(_) => {
            if buf.last() == Some(&b'\n') {
                buf.pop();
                if buf.last() == Some(&b'\r') {
                    buf.pop();
                }
            }
            Some(String::from_utf8_lossy(buf).into_owned())
        }
    }
}

#[cfg(unix)]
fn signal_of(status: &std::process::ExitStatus) -> Option<i32> {
    use std::os::unix::process::ExitStatusExt;
    status.signal()
}

#[cfg(not(unix))]
fn signal_of(_: &std::process::ExitStatus) -> Option<i32> {
    None
}

/// Kills the process group of `pid` (the process started with its own).
fn kill_group(pid: u32) {
    #[cfg(unix)]
    if pid > 1 {
        // SAFETY: a plain signal to a process group this host created.
        unsafe {
            libc::killpg(pid as libc::pid_t, libc::SIGKILL);
        }
    }
    #[cfg(not(unix))]
    let _ = pid;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(n: usize) -> String {
        format!("line {n}")
    }

    #[test]
    fn the_log_numbers_lines_by_arrival() {
        let mut log = Log::new(1024, true);
        assert_eq!(log.push(LogSource::Stdout, "a".into()), 0);
        assert_eq!(log.push(LogSource::Server, "b".into()), 1);
        assert_eq!(log.push(LogSource::Stdout, "c".into()), 2);
        let seqs: Vec<_> = log.entries.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, [0, 1, 2]);
        assert!(!log.truncated);
    }

    #[test]
    fn trim_drops_what_is_before_except_the_pinned() {
        let mut log = Log::new(1024, true);
        for n in 0..6 {
            log.push(LogSource::Stdout, line(n));
        }
        log.trim(4, &[1, 2]);
        let seqs: Vec<_> = log.entries.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, [1, 2, 4, 5]);
        assert_eq!(log.bytes, 4 * "line 0".len());
        assert!(!log.truncated, "a trim is not a loss");
        // Numbers go on where they were.
        assert_eq!(log.push(LogSource::Stdout, "x".into()), 6);
    }

    #[test]
    fn a_dropped_range_takes_only_stdout_lines_of_it() {
        let mut log = Log::new(1024, true);
        log.push(LogSource::Stdout, line(0));
        log.push(LogSource::Stdout, line(1));
        log.push(LogSource::Server, line(2));
        log.push(LogSource::Stdout, line(3));
        log.push(LogSource::Stdout, line(4));
        log.drop_range(1, 3);
        let seqs: Vec<_> = log.entries.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, [0, 2, 4]);
        assert!(!log.truncated);
    }

    #[test]
    fn a_trim_past_what_the_capacity_dropped_makes_the_log_whole_again() {
        let mut log = Log::new(30, true);
        for n in 0..8 {
            log.push(LogSource::Stdout, line(n));
        }
        assert!(log.truncated);
        let kept: Vec<_> = log.entries.iter().map(|e| e.seq).collect();
        // A pinned line that was dropped is a loss that stays.
        log.trim(*kept.last().unwrap(), &[0]);
        assert!(log.truncated);
        // Everything dropped is before the cut and the pinned line is there.
        let pinned = *kept.first().unwrap();
        let mut log = Log::new(30, true);
        for n in 0..8 {
            log.push(LogSource::Stdout, line(n));
        }
        log.trim(*kept.last().unwrap(), &[pinned]);
        assert!(!log.truncated);
    }

    #[test]
    fn over_the_capacity_the_oldest_go_and_the_log_is_marked() {
        let mut log = Log::new(20, true);
        for n in 0..5 {
            log.push(LogSource::Stdout, format!("{n}-aaaaaaaa"));
        }
        // Two lines of 10 bytes fit.
        let seqs: Vec<_> = log.entries.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, [3, 4]);
        assert!(log.truncated);
        // A pinned line goes too once it is over the capacity.
        log.trim(0, &[3]);
        log.push(LogSource::Stdout, "bbbbbbbbbb".into());
        let seqs: Vec<_> = log.entries.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, [4, 5]);
    }

    #[tokio::test]
    async fn a_line_that_was_read_already_is_taken_whatever_the_stop_says() {
        use tokio::io::AsyncBufReadExt;
        let stop = CancellationToken::new();
        let mut reader = BufReader::new(&b"first\nsecond\nthird"[..]);
        let mut buf = Vec::new();
        // Everything is in the reader's buffer; the stop is already set.
        reader.fill_buf().await.unwrap();
        stop.cancel();
        // Many tries: a `select!` that picked the stop at random would show.
        assert_eq!(
            read_line(&mut reader, &mut buf, &stop).await.as_deref(),
            Some("first")
        );
        assert_eq!(
            read_line(&mut reader, &mut buf, &stop).await.as_deref(),
            Some("second")
        );
        // The rest has no newline in the buffer: the read waits for more, and the stop ends it
        // (the data here is at its end, so it ends either way).
        let last = read_line(&mut reader, &mut buf, &stop).await;
        assert!(matches!(last.as_deref(), Some("third") | None));
    }

    #[tokio::test]
    async fn the_stop_ends_the_wait_for_a_line_that_does_not_come() {
        let (client, server) = tokio::io::duplex(64);
        let _keep_open = server;
        let stop = CancellationToken::new();
        let mut reader = BufReader::new(client);
        let mut buf = Vec::new();
        let waiting = tokio::spawn({
            let stop = stop.clone();
            async move { read_line(&mut reader, &mut buf, &stop).await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        stop.cancel();
        assert_eq!(waiting.await.unwrap(), None);
    }

    #[test]
    fn a_line_over_the_capacity_is_not_kept_at_all() {
        let mut log = Log::new(5, true);
        log.push(LogSource::Stdout, "toolongline".into());
        assert!(log.entries.is_empty());
        assert_eq!(log.bytes, 0);
        assert!(log.truncated);
    }
}
