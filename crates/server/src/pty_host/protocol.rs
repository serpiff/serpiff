//! The messages between the server and the pty host (docs/design.md §99,
//! §27 "プロトコル"). Every type is `serde`, for the socket codec of
//! [`wire`](super::wire).
//!
//! Ordering: requests reach the host in the order they were sent, and the host
//! changes its map of sessions in that order. A [`Response`] to an
//! [`RequestBody::Attach`] comes before any [`ConnEvent`] of the connection it
//! made.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serpiff_core::store::{ChatId, SessionId};

use crate::terminal_layout::Layout;

/// The version of this protocol, exchanged when the server connects to a host
/// (docs/design.md §99 "版の交わし"; layer 2). Bump it when a message changes.
pub const PROTOCOL_VERSION: u32 = 2;

/// Messages one connection may have queued, and so the credit it starts with
/// (docs/design.md §27: a slow connection slows the shell down).
pub const CHANNEL_CAPACITY: usize = 1024;

/// Server to host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    /// Matches the [`Response`]. `0` for a request that has none
    /// ([`RequestBody::expects_response`]).
    pub id: u64,
    pub body: RequestBody,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RequestBody {
    /// Whether `shell` is in the session's layout. -> [`ResponseBody::Bool`].
    HasShell { session: SessionId, shell: String },
    /// The session's layout (the initial one the first time) and its shells'
    /// states. -> [`ResponseBody::Layout`].
    GetLayout { session: SessionId },
    /// Replaces the layout; the shells it drops stop. -> [`ResponseBody::Unit`]
    /// once they did, or [`ResponseBody::LayoutInvalid`].
    PutLayout { session: SessionId, layout: Layout },
    /// A connection to a shell, starting it in `cwd` if needed.
    /// -> [`ResponseBody::Attached`] or [`ResponseBody::AttachFailed`]. The
    /// connection gets [`CHANNEL_CAPACITY`] messages of credit.
    Attach {
        session: SessionId,
        shell: String,
        cwd: PathBuf,
    },
    /// No response.
    Input {
        session: SessionId,
        shell: String,
        conn: u64,
        data: Vec<u8>,
    },
    /// No response.
    Resize {
        session: SessionId,
        shell: String,
        conn: u64,
        cols: u16,
        rows: u16,
    },
    /// Starts a new shell if the current one exited. -> [`ResponseBody::Unit`]
    /// or [`ResponseBody::Error`].
    Restart {
        session: SessionId,
        shell: String,
        conn: u64,
    },
    /// Drops the connection; the shell keeps running. Does nothing for a
    /// connection that already ended. No response.
    Detach { conn: u64 },
    /// `count` more messages the connection may be sent. No response.
    Credit { conn: u64, count: u32 },
    /// Stops the session's shells and forgets them and the layout.
    /// -> [`ResponseBody::Unit`] once they were reaped (or after a timeout).
    StopSession { session: SessionId },
    /// [`Self::StopSession`] for a session that lost its worktree: the
    /// connections end as [`EndReason::Released`].
    DiscardSession { session: SessionId },
    /// Stops the one terminal an attach reported (`terminal` of
    /// [`ResponseBody::Attached`]; see [`Self::DiscardSession`]), keeping the
    /// layout, and only if it is still the shell's current one (not one a
    /// later attach made under the same id). -> [`ResponseBody::Unit`].
    DiscardShell {
        session: SessionId,
        shell: String,
        terminal: u64,
    },
    /// Whether any of the session's shells has a command in the foreground.
    /// -> [`ResponseBody::Bool`].
    CommandRunning { session: SessionId },
    /// Stops every shell (the server's shutdown), not the processes with pipes, which their
    /// hub stops. -> [`ResponseBody::Unit`].
    StopAll,
    /// The sessions the host holds and their shells' directories, for the
    /// server to check against what it knows after it took the host over
    /// (docs/design.md §99 "引き継いだ後の照合"). -> [`ResponseBody::Shells`].
    ListShells,
    /// Over a socket: stops every shell and ends the host process (the fixed
    /// frame of [`wire`](super::wire), which a host of any protocol version
    /// understands). No response: the host closes the connection. A host that
    /// runs inside the server ignores it.
    Shutdown,
    /// Starts a process with pipes (docs/design.md §101): its own process
    /// group, the environment of the spec and nothing else.
    /// -> [`ResponseBody::PipeSpawned`] or [`ResponseBody::PipeSpawnFailed`].
    SpawnPipe { spec: PipeSpec },
    /// Writes `line` and a newline to the process's stdin, in the order the
    /// writes arrive. `log` is what the log keeps of it. No response.
    PipeWrite {
        proc: u64,
        line: String,
        log: PipeLogForm,
    },
    /// Closes the process's stdin once what was written before is. No
    /// response.
    PipeCloseStdin { proc: u64 },
    /// Kills the process's group. No response.
    PipeKill { proc: u64 },
    /// Drops the log's lines numbered below `before`, except those in `pin`.
    /// No response.
    PipeTrim {
        proc: u64,
        before: u64,
        pin: Vec<u64>,
    },
    /// Drops the log's stdout lines numbered from `from` to `to` (both included): what a server
    /// that takes the process over has no use for (the partial messages of a turn, which the
    /// whole message that follows replaces). No response.
    PipeDropRange { proc: u64, from: u64, to: u64 },
    /// Replaces the note kept with the process. No response.
    PipeNote { proc: u64, note: serde_json::Value },
    /// The processes with pipes the host holds, for the server to check against
    /// what it knows after it took the host over (docs/design.md §101
    /// "引き継ぎ"). -> [`ResponseBody::Pipes`].
    ListPipes,
    /// A connection to a process the host already holds (a server taking it
    /// over): the answer carries the note, and the events that follow are the
    /// whole log in order ([`ConnEventBody::PipeStdout`] and
    /// [`ConnEventBody::PipeWritten`]), [`ConnEventBody::PipeReplayed`], then
    /// the new output (and the end, if the process ended). The log is read and
    /// the connection registered at one moment, so no line is lost or comes
    /// twice. Replaces the connection the process has. -> [`ResponseBody::PipeAttached`]
    /// or [`ResponseBody::Error`].
    AttachPipe { proc: u64 },
    /// Kills the process's group and drops the process from the host (one that
    /// ended is only dropped). -> [`ResponseBody::Unit`] once it was reaped (or
    /// after a timeout).
    PipeForget { proc: u64 },
}

/// What a process with pipes is for (what the server matches it to when it
/// takes the host over; docs/design.md §101).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PipeKind {
    /// A chat's own conversation.
    Chat,
    /// The process started only to rewind files (§61).
    Rewind,
    /// A scheduled run's (§77).
    Unattended,
}

/// What [`RequestBody::SpawnPipe`] starts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PipeSpec {
    pub chat: ChatId,
    pub kind: PipeKind,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    /// The whole environment: the host's own is not used.
    pub env: Vec<(String, String)>,
}

/// What the log keeps of a line written to a process.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PipeLogForm {
    /// The line itself.
    Same,
    /// This instead (an attachment's body left out, for one).
    As(String),
    /// Nothing.
    Skip,
}

impl RequestBody {
    /// Whether the host answers with a [`Response`].
    pub fn expects_response(&self) -> bool {
        !matches!(
            self,
            RequestBody::Input { .. }
                | RequestBody::Resize { .. }
                | RequestBody::Detach { .. }
                | RequestBody::Credit { .. }
                | RequestBody::Shutdown
                | RequestBody::PipeWrite { .. }
                | RequestBody::PipeCloseStdin { .. }
                | RequestBody::PipeKill { .. }
                | RequestBody::PipeTrim { .. }
                | RequestBody::PipeDropRange { .. }
                | RequestBody::PipeNote { .. }
        )
    }
}

/// What the host sends: answers and, per connection, output.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostMessage {
    Response(Response),
    Event(ConnEvent),
}

/// Host to server, the answer to the [`Request`] of the same `id`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Response {
    pub id: u64,
    pub body: ResponseBody,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ResponseBody {
    Bool {
        value: bool,
    },
    Layout {
        layout: Layout,
        states: BTreeMap<String, ShellState>,
    },
    LayoutInvalid {
        why: String,
    },
    /// `terminal` identifies the shell's terminal the connection is on
    /// (host-wide unique; a new one for a shell started after a discard).
    Attached {
        conn: u64,
        terminal: u64,
    },
    AttachFailed {
        failure: AttachFailure,
    },
    Shells {
        sessions: Vec<SessionShells>,
    },
    Unit,
    Error {
        why: String,
    },
    /// `proc` names the process in the requests that follow (host-wide
    /// unique), `conn` is the connection its output comes on.
    PipeSpawned {
        proc: u64,
        pid: u32,
        conn: u64,
    },
    PipeSpawnFailed {
        why: String,
        /// The program was not found.
        not_found: bool,
    },
    Pipes {
        pipes: Vec<PipeInfo>,
    },
    /// `conn` is the connection the log and the new output come on.
    PipeAttached {
        conn: u64,
        note: Option<serde_json::Value>,
        /// The log lost lines for its size, so it cannot be replayed whole.
        truncated: bool,
    },
}

/// One process with pipes the host holds, for [`RequestBody::ListPipes`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PipeInfo {
    pub proc: u64,
    pub chat: ChatId,
    pub kind: PipeKind,
    pub pid: u32,
    pub cwd: PathBuf,
    pub truncated: bool,
    /// The process ended (and what it left is the log).
    pub exited: bool,
    /// The note says a worker waits for its parent's next turn (docs/design.md §101 "メモ"), so
    /// that a process that is not taken over can still end the worker.
    #[serde(default)]
    pub worker_grace: bool,
}

/// One session the host holds, for [`RequestBody::ListShells`]. A session
/// that has only a layout has no `shells`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionShells {
    pub session: SessionId,
    pub shells: Vec<ShellInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShellInfo {
    pub shell: String,
    /// The directory the shell was started in.
    pub cwd: PathBuf,
}

/// Why an [`RequestBody::Attach`] made no connection.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AttachFailure {
    /// The shell is not in the session's layout.
    NotInLayout,
    /// The shell could not be started.
    Spawn { why: String },
}

/// What a shell is doing, for `GET /api/sessions/{id}/terminals`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShellState {
    /// Not started yet (no connection has asked for it).
    #[serde(rename = "none")]
    NotStarted,
    /// Alive, nothing in the foreground but the shell.
    Running,
    /// Alive with a command in the foreground.
    Busy,
    /// The shell exited (it stays for "press Enter to restart").
    Exited,
}

/// Something that happened on one connection. `conn` is unique over the host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConnEvent {
    pub conn: u64,
    pub body: ConnEventBody,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ConnEventBody {
    /// PTY output. Data, [`Self::Replayed`], [`Self::Exited`] and the pipe
    /// events each use one message of credit.
    Data { bytes: Vec<u8> },
    /// The kept output was replayed in full; sent once per connection.
    Replayed,
    /// The shell exited.
    Exited { code: Option<i64> },
    /// A line of the process's stdout, `seq` its number in the log.
    PipeStdout { seq: u64, line: String },
    /// A line the server wrote to the process, in the form the log kept it in;
    /// only in the replay of [`RequestBody::AttachPipe`]. `seq` is its number
    /// in the log (among the stdout lines').
    PipeWritten { seq: u64, line: String },
    /// The log was replayed in full; sent once per connection of an
    /// [`RequestBody::AttachPipe`].
    PipeReplayed,
    /// A line of the process's stderr (not logged).
    PipeStderr { line: String },
    /// The process ended and its group was killed; every line it wrote came
    /// before this.
    PipeExited {
        code: Option<i32>,
        signal: Option<i32>,
        /// Why its end could not be waited for.
        error: Option<String>,
    },
    /// The connection is over. Sent out of band: it needs no credit and does
    /// not go through the host's pump, so it arrives even when the connection
    /// has no credit left. What the pump had not sent yet is dropped; what
    /// already reached the client is read before the connection ends. The host
    /// sends nothing more for it.
    End { reason: EndReason },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EndReason {
    /// A newer connection took the shell over.
    Replaced,
    /// The shell was stopped because its session lost its worktree.
    Released,
    /// The shell was stopped.
    Stopped,
}
