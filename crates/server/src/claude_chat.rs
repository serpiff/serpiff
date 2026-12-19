//! The Claude chat's `claude` processes (docs/design.md §47, Issue #960): one
//! long-lived `claude -p --input-format stream-json …` per chat (a session
//! has one or more chats, docs/design.md §59), started by the web's `start`
//! message and kept running when the connection goes away.
//!
//! [`ClaudeChatHub`] owns the processes and what they said. `routes::claude_chat`
//! is the WebSocket side: it [`attach`](ClaudeChatHub::attach)es a connection,
//! forwards the JSON texts it receives to the socket, and hands what the
//! socket sends to [`handle`](ClaudeChatHub::handle). The structure follows
//! [`crate::terminal::TerminalHub`] (a ring of output replayed to the next
//! connection, one connection at a time, `stop_session` / `discard_session` /
//! `stop_all`).
//!
//! The processes are the pty host's (docs/design.md §101): it starts them, owns
//! their pipes and tells the lines and the end. Tasks: each process has a
//! writer (the only one that asks the host to write, and to close stdin when
//! the queue's sender is dropped) and a reader of the host's events (stdout
//! lines, stderr lines whose last is the reason an exit gives, and the end).
//! They all carry the process's *generation*, so a process that was replaced
//! or stopped can never write into its successor's state.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use serde_json::Value;
use serpiff_core::claude_chat::{
    self, ClientMessage, EndedRun, ModelInfo, PermissionAnswer, Resume, RewindFiles, ServerEvent,
    SessionSummary, SlashCommand, Translator, UsageWindow, attachments, background_task_count,
    commands_changed, control_response_body, input, is_account_error, parse_commands, parse_models,
    turn_result, unsupported_control_response, usage_windows,
};
use serpiff_core::session::SessionService;
use serpiff_core::store::{BotId, ChatId, ChatOwner, ChatResumeState, NewWorker, WorkerEnd};
use serpiff_core::suggestions::output::one_line;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::host_link::HostLink;
use crate::pty_host::protocol::{PipeInfo, PipeKind, PipeLogForm, PipeSpec};
use crate::pty_host::{
    HostClient, PipeAttachError, PipeConn, PipeOut, PipeSpawnError, PipeStarted, ShellSpec,
};
use tokio::sync::{Notify, mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

mod takeover;
use takeover::Candidates;
mod unattended;
pub use unattended::{BeginError, RunHandle, RunReport, Trigger, UnattendedRun};

/// How much of what `claude` said is kept for the next connection (bytes of
/// JSON); older events are dropped first (docs/design.md §47 "server").
pub const EVENT_MEMORY: usize = 4 * 1024 * 1024;

/// How long a stopped process may take to end after its stdin was closed
/// before it is killed. `claude -p` does not end on its own while a background
/// task runs, so this is what a stop waits at most. Shorter than the app's
/// `EXIT_TIMEOUT` (5 s), so that the kill on shutdown happens before the app
/// exits (docs/design.md §47 「止める」, §67).
pub const STOP_GRACE: Duration = Duration::from_secs(3);

/// How long the readers may take to finish after the process ended (a
/// grandchild can hold the pipes open).
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Messages queued per connection beyond the replay before a connection that
/// does not read is dropped (it reconnects and gets the replay).
const LIVE_QUEUE: usize = 4096;

/// Why a connection's queue ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseReason {
    /// A newer connection took over.
    Replaced,
    /// The session lost its worktree (docs/design.md §42).
    Released,
    /// The connection did not keep up.
    Lagged,
    /// The chat was closed (docs/design.md §59).
    Closed,
}

const REASON_NONE: u8 = 0;

fn reason_code(reason: CloseReason) -> u8 {
    match reason {
        CloseReason::Replaced => 1,
        CloseReason::Released => 2,
        CloseReason::Lagged => 3,
        CloseReason::Closed => 4,
    }
}

/// One connection's receiving end, from [`ClaudeChatHub::attach`]: JSON
/// texts, one event each.
pub struct Connection {
    pub id: u64,
    pub rx: mpsc::Receiver<String>,
    closed: Arc<AtomicU8>,
}

impl Connection {
    /// Why `rx` ended, if the hub ended it (check after `rx` returns `None`;
    /// `None` means the chat was stopped).
    pub fn close_reason(&self) -> Option<CloseReason> {
        match self.closed.load(Ordering::SeqCst) {
            1 => Some(CloseReason::Replaced),
            2 => Some(CloseReason::Released),
            3 => Some(CloseReason::Lagged),
            4 => Some(CloseReason::Closed),
            _ => None,
        }
    }
}

struct Subscriber {
    id: u64,
    tx: mpsc::Sender<String>,
    closed: Arc<AtomicU8>,
}

/// What [`ClaudeChatHub::rewind_step`] found.
enum RewindStep {
    /// The request was written; its answer comes through the receiver.
    Ready(String, oneshot::Receiver<Result<Value, String>>),
    /// A process has to be started, with these arguments.
    Spawn { args: Vec<String>, generation: u64 },
}

/// The running `claude`.
#[derive(Clone)]
struct Proc {
    pid: u32,
    stdin: mpsc::UnboundedSender<StdinLine>,
    kill: CancellationToken,
    reaped: watch::Receiver<bool>,
    /// The host the process lives in and its name there, for the log's trim
    /// and the note (docs/design.md §101).
    host: Arc<HostClient>,
    host_proc: u64,
}

/// How long a bot's worker whose last background task ended waits for its parent's next turn
/// before it counts as finished (docs/design.md §80).
const WORKER_GRACE: Duration = Duration::from_secs(60);

/// How long a `rewind_files` request may wait for its answer (restoring
/// takes about 2 seconds).
const REWIND_TIMEOUT: Duration = Duration::from_secs(15);

/// How long `start_and_send` waits for `init` (docs/design.md §65).
const INIT_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a worktree's slash commands, once had, are used without asking
/// `claude` again (docs/design.md §73).
const COMMANDS_TTL: Duration = Duration::from_secs(5 * 60);
/// How long the throwaway `claude` that is asked for the commands has to
/// answer (docs/design.md §73).
const COMMANDS_TIMEOUT: Duration = Duration::from_secs(10);
/// The id of the `initialize` request of that process.
const COMMANDS_REQUEST_ID: &str = "serpiff-commands";
/// The id of the `initialize` request a conversation's process is written
/// once, after its first `init` (docs/design.md §47 "エフォート").
const MODELS_REQUEST_ID: &str = "serpiff-models";

/// The largest first message `start_and_send` takes (bytes).
pub const MAX_PROMPT_BYTES: usize = 256 * 1024;

/// What `init` said about a conversation `start_and_send` began.
#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct Started {
    pub claude_session_id: String,
    pub model: String,
    pub permission_mode: String,
}

/// A `start_and_send` waiting for `init` of the process of `generation`.
struct InitWaiter {
    generation: u64,
    tx: oneshot::Sender<Result<Started, WaitEnd>>,
}

/// Why the wait for `init` ended without it.
enum WaitEnd {
    /// The process ended (`exited`'s reason, possibly empty).
    Exited(String),
    /// Another conversation took the process's place.
    Replaced,
    /// The session or bot was deleted, or the server is shutting down.
    Gone,
}

/// A real `rewind_files` whose answer is not (or no longer) waited for, and
/// may still come (docs/design.md §61 "時間切れの後の答え").
struct LateRewind {
    /// The process the request went to: its end drops the entry.
    generation: u64,
    user_message_id: String,
    /// How many files the dry run said the rewind changes.
    files_changed: usize,
}

/// Where the conversation was rewound to (docs/design.md §61): the next
/// start of this session resumes at `parent_uuid` until a message is sent.
#[derive(Debug, Clone)]
struct RewindTo {
    session_id: String,
    parent_uuid: String,
}

/// What a chat's `claude` is doing ([`ClaudeChatHub::activity`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatActivity {
    Idle,
    Busy,
    Permission,
    /// Alive and waiting, and the answer that just ended has not been seen
    /// (no connection when it ended; docs/design.md §59).
    Done,
}

/// A change to a chat's row, noted under the chat's lock and written after it
/// is released ([`Chat::flush`]).
enum Save {
    /// The Claude Code conversation the chat has (`None`: it has none).
    SessionId(Option<String>),
    /// The chat's name (`None`: not named).
    Title(Option<String>),
    /// A bot asked the chat to work (docs/design.md §80): the row of the request is made, over
    /// the chat's earlier armed one.
    WorkerArm(NewWorker),
    /// The request is dropped without a report (the chat starts a conversation of its own, or
    /// the start failed).
    WorkerDisarm,
    /// What the last `result` said, for the report.
    WorkerResult(String),
    /// The worker stopped: its report waits for the bot.
    WorkerEnd {
        end: WorkerEnd,
        reason: Option<String>,
    },
}

/// Where a chat's conversation and name are kept (docs/design.md §59 "server"):
/// the row of `claude_chats`, written through the session service's store.
/// Writes that fail are logged and dropped (the chat itself goes on).
#[derive(Clone)]
struct Persist {
    service: Option<Weak<SessionService>>,
    chat: ChatId,
    /// Told when a worker's report is ready (docs/design.md §80).
    worker_wake: Arc<Notify>,
}

impl Persist {
    fn store<R>(&self, f: impl FnOnce(&serpiff_core::store::Store) -> R) -> Option<R> {
        let service = self.service.as_ref()?.upgrade()?;
        Some(f(service.store()))
    }

    fn write(&self, saves: Vec<Save>) {
        for save in saves {
            let result = self.store(|store| match &save {
                Save::SessionId(id) => store.set_claude_chat_session_id(self.chat, id.as_deref()),
                Save::Title(title) => store.set_claude_chat_title(self.chat, title.as_deref()),
                Save::WorkerArm(worker) => store.arm_worker(worker).map(|_| ()),
                Save::WorkerDisarm => store.disarm_chat_worker(self.chat).map(|_| ()),
                Save::WorkerResult(text) => store.set_worker_last_message(self.chat, text),
                Save::WorkerEnd { end, reason } => store
                    .end_worker(self.chat, *end, reason.as_deref())
                    .map(|_| ()),
            });
            if let Some(Err(e)) = result {
                tracing::warn!(error = %e, chat_id = self.chat.0, "failed to save the chat");
            }
            if matches!(save, Save::WorkerEnd { .. }) {
                self.worker_wake.notify_one();
            }
        }
    }

    /// The stored row: `Ok(None)` when it is gone; an error when it cannot
    /// be read (the database failed, or the store is gone).
    fn record(&self) -> anyhow::Result<Option<serpiff_core::store::ClaudeChatRecord>> {
        match self.store(|store| store.get_claude_chat(self.chat)) {
            Some(Ok(record)) => Ok(record),
            Some(Err(e)) => Err(anyhow::anyhow!("failed to read the chat: {e}")),
            None => Err(anyhow::anyhow!("the store is gone")),
        }
    }
}

/// The chat was closed (its row is gone, docs/design.md §59): nothing may be
/// attached to it.
#[derive(Debug)]
pub struct ChatClosed;

impl std::fmt::Display for ChatClosed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the chat was closed")
    }
}

impl std::error::Error for ChatClosed {}

struct State {
    /// Changes to the chat's row not written yet ([`Chat::flush`]): the
    /// database is not touched under the lock.
    saves: Vec<Save>,
    /// The chat has no name yet: the next message that the transcript lists
    /// as typed names it (unless `title_at_result`).
    title_empty: bool,
    /// A slash command was sent to a chat with no name: the turn's `result`
    /// names it from the transcript (a skill names the chat, a built-in
    /// command does not), and no message names it itself meanwhile. Stays
    /// set, and each `result` reads again (a message sent while a command ran
    /// is in the transcript only by the `result` of its own turn). Cleared
    /// when the chat is named, when a `start` changes the conversation, at a
    /// `result` of a chat with no `home`, and when no transcript is found and
    /// `title_fallback` names the chat. docs/design.md §59.
    title_at_result: bool,
    /// While `title_at_result`: the row holds the slash command's label as a
    /// provisional name (written when the command was sent, so the chat has a
    /// name while it runs). `title_empty` stays set. Taken back (the row
    /// cleared) when no name is found, and replaced when one is. After an
    /// app restart the row's provisional name is restored as a real one and
    /// stays until the next resuming `start` rewrites it from `first_prompt`.
    /// docs/design.md §59.
    title_provisional: bool,
    /// While `title_at_result`: the label of the first message that could
    /// name the chat. Used only when the conversation has no transcript to
    /// read (so a chat whose transcripts are never found still gets named).
    title_fallback: Option<String>,
    /// Bumped whenever the process is replaced or stopped.
    generation: u64,
    events: VecDeque<Kept>,
    /// What the kept `task` events say, laid over, by `agent_id`
    /// (docs/design.md §71). Outlives the kept event (which the memory
    /// limit can push out), so the next one still carries every value; thrown
    /// away with the events.
    task_values: HashMap<String, serde_json::Map<String, Value>>,
    bytes: usize,
    omitted: bool,
    proc: Option<Proc>,
    /// A message was sent and no `result` has answered yet (messages that
    /// queue up are answered as one turn, so this is not a count).
    busy: bool,
    /// Permission requests waiting for an answer: the tool's name and input
    /// and what `claude` suggested.
    permissions: HashMap<String, PendingPermission>,
    session_id: Option<String>,
    model: Option<String>,
    /// The model as the user chose it (what `start` was given, or what a later
    /// `set_model` applied), unlike `model`, which `init` overwrites with the
    /// name `claude` reports (that may lose a suffix such as `[1m]`). Resuming
    /// (docs/design.md §67) and a rewind's restart (§61) use this one.
    chosen_model: Option<String>,
    mode: Option<String>,
    /// The effort as the user chose it (what `start` was given, or what a
    /// later `set_effort` applied; docs/design.md §47 "エフォート"). `claude`
    /// does not report it, so this is the value everything is resumed with.
    /// `None` until a conversation is begun (and after a stop or a restore
    /// that only shows the earlier conversation).
    effort: Option<String>,
    /// The process has not said `init` yet: its first one is what the
    /// models are asked after (`initialize` is not written before it, or the
    /// first `commands_changed` does not come; docs/design.md §47 "実測").
    first_init: bool,
    /// The alias (`opus`) the process was started with, when it was one:
    /// its first `init`'s `model` is the version it stands for.
    started_alias: Option<String>,
    /// What the first `init` told of the alias, until the reader has passed
    /// it on to the hub (`(alias, model)`).
    alias_seen: Option<(String, String)>,
    next_request: u64,
    sub: Option<Subscriber>,
    /// What `set_model` / `set_mode` / `set_effort` asked for, by request id: applied when
    /// `claude` answers with success.
    pending_controls: HashMap<String, Control>,
    /// Set by `stop_session` / `discard_session`; an attach that raced it
    /// starts afresh.
    stopped: bool,
    /// A `start` was taken and its process is not spawned yet (the history is
    /// being read): the chat counts as running for a connection that attaches
    /// meanwhile, and a `stop` cancels it as it stops a process
    /// (docs/design.md §47).
    starting: bool,
    /// A `start` of the current connection has taken the old process and is
    /// waiting for it to end (docs/design.md §61 "重なり"): like `starting`
    /// it counts as working (`rewind_files` is refused), but it is not told
    /// as running to a connection that attaches. Set by `start` under the
    /// lock that takes the process; cleared by [`ClaudeChatHub::take_proc_locked`]
    /// (a stop or a later `start`), by `start` when the wait is over, and by
    /// [`Replacing`] when its future is dropped.
    replacing: bool,
    /// A close from the REST API (docs/design.md §59) came while a `start`
    /// was replacing the process, and left the ending to that `start`. Set
    /// by [`ClaudeChatHub::end_conversation_of`]; cleared by [`State::reset`]
    /// (a `start` that finished replacing, a forget). A `start` that is
    /// overtaken instead ends the conversation itself (docs/design.md §47).
    /// A later `start` that takes the replacing over in `take_proc_locked`
    /// does not clear it: that `start` inherits the pending close.
    end_pending: bool,
    /// How many stops of the connection are between taking the process and
    /// telling `exited` ([`Stopping`]); `start_and_send` is refused meanwhile
    /// (docs/design.md §65).
    stopping: usize,
    /// The `total_cost_usd` of the last `result` of this process, which
    /// `claude` adds up over the process: a turn's cost is the difference.
    /// `None` for a process that resumed a session: its total continues the
    /// earlier process's, so its first turn's cost cannot be told.
    last_total_cost: Option<f64>,
    /// The point of the transcript a rewound conversation continues from,
    /// kept until a message is sent (it is not in the transcript before).
    rewind_to: Option<RewindTo>,
    /// The process runs only to answer `rewind_files` (docs/design.md §61):
    /// what it says and its exit are not told, and a replay does not call the
    /// chat running.
    rewind_proc: bool,
    /// An API failure only the user can fix outside the chat was told in
    /// this turn ([`is_account_error`]): the process is stopped after the
    /// turn's `result` (docs/design.md §47, Issue #1148).
    account_error: bool,
    /// `rewind_files` requests waiting for `claude`'s answer, by request id.
    pending_rewinds: HashMap<String, oneshot::Sender<Result<Value, String>>>,
    /// The real `rewind_files` requests that may be answered after the wait
    /// for them ended, by request id. Kept when the process is stopped; an
    /// entry goes when its answer comes or its process ends.
    late_rewinds: HashMap<String, LateRewind>,
    /// A `rewind` is being handled, from its arrival until `rewound` (or the
    /// failure) is told (docs/design.md §61): the slot is in use throughout,
    /// including the restart of the conversation. A connection that replaces
    /// another does not stop the old one's `rewind`, which runs on to the
    /// end, so a second `rewind` (and a `rewind_preview`) is refused with
    /// `busy` while this is set. Only [`RewindingGuard`] changes it: not
    /// `reset` (`start` calls it midway), not a stop.
    rewinding: bool,
    /// A process for `rewind_files` is being started (the host is asked and
    /// answers later); a second one is refused with `busy`, or two
    /// processes would share the session. Only [`RewindStartGuard`] clears it.
    rewind_starting: bool,
    /// How many background tasks `claude` says it has
    /// (`background_tasks_changed`, docs/design.md §65). 0 once the process
    /// is gone. Only `activity` looks at it: the turn's `busy` is unchanged.
    tasks: usize,
    /// The last answer ended with nobody connected and no one has attached
    /// since (`ChatActivity::Done`). Memory only.
    done: bool,
    /// `busy || tasks > 0` as of the last [`track_working`](State::track_working).
    was_working: bool,
    /// `start_and_send` calls waiting for `init` (or the process's end).
    init_waiters: Vec<InitWaiter>,
    /// A scheduled run of a bot is going (docs/design.md §77): nothing else may start, send or
    /// rewind, the process is the run's, and what it tells of its model and mode is not the
    /// chat's. Set by [`ClaudeChatHub::begin_unattended`], cleared when the run is finished.
    unattended: Option<unattended::UnattendedInfo>,
    /// The bot that asked this chat to work and is to be told when it stops (docs/design.md
    /// §80). Set by [`ClaudeChatHub::start_and_send_worker`] (and read from the row when the
    /// hub makes the chat after a restart); taken by the first end, so a request is told once.
    worker: Option<BotId>,
    /// While a worker is idle with no `result` to say it is over (its last background task
    /// ended): the epoch of the grace timer that ends it if no continuation comes.
    worker_grace: Option<u64>,
    worker_epoch: u64,
    /// `worker` was read from the chat's row when the hub made the chat (not armed by a start
    /// since): the read is checked again once the chat is in the hub.
    worker_from_row: bool,
    /// The ends of the scheduled runs of the chat's conversation, oldest first, at most
    /// [`MAX_RUN_ENDS`]. A `start` clears the kept events, so a start that continues the same
    /// conversation carries them in its `started` (docs/design.md §77 "回の終わりの持ち越し").
    /// Dropped by any other start, a New chat and a stop; memory only.
    run_ends: VecDeque<EndedRun>,
    /// The `uuid` of the last message of the user in the conversation (one the web can name): set
    /// when a message is delivered to the process and from the last message of a `history`;
    /// the `after` of a run's end.
    last_user_uuid: Option<String>,
    /// How many times the conversation was forgotten ([`State::forget_conversation`]): a
    /// scheduled run that sees it moved knows its end is not in the conversation any more.
    forgets: u64,
    /// The lines a process the server took over left are being played again
    /// (docs/design.md §101 "引き継ぎ"): nothing is written to its stdin, no trim or note is
    /// sent, and no timer is started.
    replaying: bool,
    /// The host's log numbers of the process's last `init` and last `background_tasks_changed`:
    /// the lines a trim keeps (docs/design.md §101 "区切り").
    init_seq: Option<u64>,
    tasks_seq: Option<u64>,
    /// The `seq` of the last stdout line handled ([`Note::seq`]).
    last_seq: Option<u64>,
    /// The numbers of the run of partial-message lines (`stream_event`) that was last read, as
    /// they come one after another: the host's log drops them as the run ends (they are no use
    /// to a server that takes the process over, and a long turn has one per few characters).
    stream_run: Option<(u64, u64)>,
    /// A message was sent while a turn was answering: its turn's `result` does not cut the host's
    /// log, since `claude` may not have written the message to its transcript yet.
    sent_mid_turn: bool,
    /// While a log is played back: the `seq` of the note the process was taken over with, and
    /// whether the line being handled is at or before it (its `result` tells no cost).
    replay_cost_floor: Option<u64>,
    hide_cost: bool,
    /// The server let go of the host for an update ([`ClaudeChatHub::end`]) and the process stays
    /// there: nothing is written to it any more (a write would be dropped silently).
    detached: bool,
    /// The note the host was last given for the process.
    last_note: Option<Note>,
    /// What the process's [`Translator`] remembers (which tasks are not sub-agents, which tool
    /// calls were hand-backs): its lines that said so may be gone from the host's log.
    translator_mem: Translator,
    /// While the log is played back: the requests of `claude` we answer with "unsupported" that
    /// the log has no answer to (the server that was there before did not live to give it), as
    /// (request id, answer line).
    replay_unanswered: Vec<(String, String)>,
    /// While the log is played back: how the last turn in it ended (the `result`'s text, and
    /// whether the process is to be stopped for an account error). What comes after it in the
    /// log (a message, an answer) takes it back; what is left is acted on once the log has been
    /// played, as the live `result` was.
    replay_turn_end: Option<(String, bool)>,
}

/// What the host keeps with a process besides its lines, for the server that takes it over:
/// what does not come out of its stdout or the lines the server wrote (docs/design.md §101
/// "メモ"). Every field has a default, so a note of another version is read as far as it goes.
#[derive(Debug, Clone, PartialEq, Default, serde::Serialize, serde::Deserialize)]
struct Note {
    /// The model the user chose ([`State::chosen_model`]).
    #[serde(default)]
    chosen_model: Option<String>,
    /// The model and mode as the server knows them: a `set_model` or an "always allow" changes
    /// them without `claude` saying so.
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    /// The number the next request id gets, so that an id is not used twice.
    #[serde(default)]
    next_request: u64,
    /// A worker's last background task ended and the wait for its parent's next turn is on.
    #[serde(default)]
    worker_grace: bool,
    /// `claude`'s total cost as of the last `result`, which a turn's cost is the difference of.
    #[serde(default)]
    last_total_cost: Option<f64>,
    /// What the translator of the process's lines remembers.
    #[serde(default)]
    translator: Translator,
    /// The `seq` of the last stdout line the server had handled when the note was made: a line
    /// of the log after it may have changed what the note says (a server that takes the process
    /// over trusts the log for those, the note for the rest).
    #[serde(default)]
    seq: Option<u64>,
}

/// How many runs' ends a chat remembers.
const MAX_RUN_ENDS: usize = 100;

/// What a chat the hub did not have takes from its row (docs/design.md §59).
struct Restore {
    /// How many times the chat's conversation had been ended
    /// ([`ClaudeChatHub::ended`]) before the row was read; set by
    /// [`restore_for`](ClaudeChatHub::restore_for).
    ended: u64,
    /// The row has no name yet.
    title_empty: bool,
    /// The name to write for the row: the transcript's first prompt, when the
    /// row has no name yet and the prompt is not empty (the same rule as
    /// resuming, docs/design.md §59 "server").
    name: Option<String>,
    /// The row's conversation is not usable for this worktree (its id is not
    /// a session id, or its transcript is another worktree's): the chat that
    /// is made from this empties the row (and one that is not does not).
    clear_row: bool,
    /// The row's transcript is not found anywhere (not in this worktree's
    /// candidate directories, and not another worktree's): the row stays and
    /// the chat is `history_unavailable`, but an automatic resume does not
    /// start a process (docs/design.md §67).
    transcript_missing: bool,
    /// The conversation the row remembers and its transcript's events
    /// (`None`: not found or not readable); `None`: nothing to restore.
    conversation: Option<(String, Option<Vec<ServerEvent>>)>,
}

/// Clears [`State::rewind_starting`] when it ends (set by `rewind_step`,
/// under the lock that decided to start), also for a dropped future.
struct RewindStartGuard(Arc<Chat>);

impl Drop for RewindStartGuard {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().rewind_starting = false;
    }
}

/// Sets [`State::rewinding`] for as long as it lives, so that an early
/// return or a dropped future clears it too.
struct RewindingGuard(Arc<Chat>);

impl RewindingGuard {
    /// `None` when a `rewind` is already being handled; checked and counted
    /// under one lock.
    fn try_new(chat: &Arc<Chat>) -> Option<Self> {
        let mut state = chat.state.lock().unwrap();
        if state.rewinding {
            return None;
        }
        state.rewinding = true;
        Some(Self(chat.clone()))
    }
}

impl Drop for RewindingGuard {
    fn drop(&mut self) {
        // Not `unwrap`: this may run while a panic unwinds.
        let mut state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        state.rewinding = false;
    }
}

/// Counts a stop of the chat (a `stop` from the connection, from taking the
/// process until `exited` is told) in [`State::stopping`] for as long as it
/// lives; the count is made where the process is taken.
struct Stopping(Arc<Chat>);

impl Drop for Stopping {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        state.stopping = state.stopping.saturating_sub(1);
        drop(state);
        self.0.stops_done.notify_waiters();
    }
}

/// Puts a chat's row back to what the chat itself has when a `start` that
/// claimed a conversation gives up before it took the conversation over
/// (overtaken, stopped, dropped), docs/design.md §59.
struct ClaimGuard {
    chat: Arc<Chat>,
    armed: bool,
    /// This claim's number ([`Chat::claims`]): a newer claim has the say.
    number: u64,
}

impl Drop for ClaimGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        {
            let mut state = self.chat.state.lock().unwrap_or_else(|e| e.into_inner());
            // A chat that was stopped for good (its session lost the slot or
            // was deleted) has had its row emptied by that: not written
            // again. A newer claim has overtaken this one: it writes the row.
            if state.stopped || self.chat.claims.load(Ordering::SeqCst) != self.number {
                return;
            }
            let current = state.session_id.clone();
            state.saves.push(Save::SessionId(current));
        }
        self.chat.flush();
    }
}

/// The generation of a process nobody wants (a `start` that was overtaken):
/// the chat's generation never gets there, so nothing it says or its end is
/// counted.
const DISCARDED: u64 = u64::MAX;

/// Takes [`State::replacing`] back when the `start` that set it is dropped
/// before it did so itself (only if nothing has moved the generation on since
/// `generation`: then the flag is no longer this one's).
struct Replacing {
    chat: Arc<Chat>,
    generation: u64,
}

impl Drop for Replacing {
    // `end_pending` is not handled here: `handle` awaits a connection's
    // `start` to its end (the 4001 close comes after), so a future is dropped
    // only when the server shuts down, and nothing is left to tell then.
    fn drop(&mut self) {
        let mut state = self.chat.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.generation == self.generation {
            state.replacing = false;
        }
    }
}

/// A change `claude` has not confirmed yet.
enum Control {
    Model(String),
    Mode(String),
    Effort(String),
}

/// Which kind of change a [`Control`] is: the answers are counted per kind.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ControlKind {
    Model,
    Mode,
    Effort,
}

impl Control {
    fn kind(&self) -> ControlKind {
        match self {
            Control::Model(_) => ControlKind::Model,
            Control::Mode(_) => ControlKind::Mode,
            Control::Effort(_) => ControlKind::Effort,
        }
    }
}

/// A fetch's answer (`None`: it failed).
type Commands = Option<Arc<Vec<SlashCommand>>>;

/// The hub's chats.
type ChatMap = Mutex<HashMap<(ChatOwner, ChatId), Arc<Chat>>>;

struct Chat {
    /// The session or bot the chat belongs to (docs/design.md §76).
    owner: ChatOwner,
    id: ChatId,
    cwd: PathBuf,
    /// Where `.claude/` is (the hub's); `None`: no transcripts are read.
    home: Option<PathBuf>,
    /// The hub's usage windows (docs/design.md §60).
    usage: Arc<Mutex<UsageSnapshot>>,
    /// The hub's slash commands per worktree (docs/design.md §73), and the
    /// hub's chats (to tell the ones of this worktree when they change).
    commands: Arc<CommandsCache>,
    /// The hub's list of which models support which efforts (docs/design.md
    /// §47 "エフォート").
    models: Arc<ModelsHub>,
    peers: Weak<ChatMap>,
    state: Mutex<State>,
    /// Processes taken out of `state.proc` that are still being stopped (the
    /// pid, and the signal that it has ended): they are still ours, not
    /// "another process" with the session open, and a stop of the session
    /// waits for them (docs/design.md §61).
    reaping: Mutex<Vec<(u32, watch::Receiver<bool>)>>,
    persist: Persist,
    /// Counts the starts that may claim a conversation ([`ClaimGuard`]).
    claims: std::sync::atomic::AtomicU64,
    /// Held while the saves are taken and written, so they reach the row in
    /// the order they were noted.
    flush_lock: Mutex<()>,
    /// Told when a stop has ended ([`Stopping`] dropped): a `start` waits
    /// for `stopping` to reach 0.
    stops_done: Notify,
    /// How long a worker whose last background task ended waits for the parent to go on
    /// (milliseconds, the hub's; docs/design.md §80).
    worker_grace_ms: Arc<std::sync::atomic::AtomicU64>,
    /// Variables a test gives every process as if serpiffd's own environment had them (the
    /// hub's).
    extra_env: Arc<Mutex<Vec<(String, String)>>>,
    /// The hub let go of the host so that the processes stay for the next server (the
    /// hub's, [`ClaudeChatHub::detach_host`]): the loss of the host is not an end.
    leaving: Arc<AtomicBool>,
}

impl Chat {
    /// Writes the changes noted in the state to the chat's row, and the note to the host.
    /// Called after the state's lock is released.
    fn flush(&self) {
        let _order = self.flush_lock.lock().unwrap_or_else(|e| e.into_inner());
        let (saves, note) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            (std::mem::take(&mut state.saves), state.note_to_send())
        };
        if !saves.is_empty() {
            self.persist.write(saves);
        }
        if let Some((host, proc, note)) = note {
            host.pipe_note(proc, note);
        }
    }
}

/// An event the server remembers for a replay. `task`: the `agent_id` of a
/// sub-agent's `task` event (only the latest of each is kept).
struct Kept {
    json: String,
    task: Option<String>,
}

impl State {
    /// Whether an update does not carry the chat on, by the process left in the host (docs/design.md
    /// §101 「対象」) or by §67's mark: a scheduled run (the next start fails it, §77), a rewind
    /// going on (the process of `rewind_files`, an answer awaited, the handling itself or its
    /// start, §61), a rewind with no message since (the cut is only in this memory: a next
    /// server or a `--resume` would show the branch that was dropped), a stopped chat.
    fn left_out_of_an_update(&self) -> bool {
        self.unattended.is_some()
            || self.stopped
            || self.rewinding
            || self.rewind_proc
            || self.rewind_starting
            || !self.pending_rewinds.is_empty()
            || self.rewind_to.is_some()
    }

    /// Whether the chat's process is left running in the host when the server ends for an update.
    fn survives_update(&self) -> bool {
        self.proc.is_some() && !self.left_out_of_an_update()
    }

    /// Records `event` (unless it is only for the live connection) and sends
    /// it to the connection.
    fn emit(&mut self, event: &ServerEvent, keep: bool) {
        let json = serde_json::to_string(event).expect("an event serializes");
        // The history is the conversation's messages: the last one a rewind can name is the
        // one a run's line goes after (docs/design.md §77).
        if let ServerEvent::History { events } = event {
            self.last_user_uuid = events.iter().rev().find_map(|e| match e {
                ServerEvent::User { uuid: Some(u), .. } => Some(u.clone()),
                _ => None,
            });
        }
        // What is kept of a sub-agent's `task` is one event per `agent_id`
        // with every value laid over (docs/design.md §71): the connection
        // gets the event as it came, the replay the sum, so that the many
        // `task_progress` lines do not fill the memory.
        let kept = match event {
            ServerEvent::Task { agent_id, .. } if keep => Some(self.merge_task(agent_id, &json)),
            // A new conversation has none of the earlier one's sub-agents.
            ServerEvent::Started { .. } if keep => {
                self.task_values.clear();
                Some(Kept {
                    json: json.clone(),
                    task: None,
                })
            }
            _ if keep => Some(Kept {
                json: json.clone(),
                task: None,
            }),
            _ => None,
        };
        if let Some(kept) = kept {
            if kept.json.len() > EVENT_MEMORY {
                // Too big to keep: it is not replayed, and neither is anything
                // older (the replay must not look complete).
                self.events.clear();
                self.bytes = 0;
                self.omitted = true;
            } else {
                self.bytes += kept.json.len();
                self.events.push_back(kept);
                while self.bytes > EVENT_MEMORY {
                    let Some(old) = self.events.pop_front() else {
                        break;
                    };
                    self.bytes -= old.json.len();
                    self.omitted = true;
                }
            }
        }
        if let Some(sub) = &self.sub {
            match sub.tx.try_send(json) {
                Ok(()) => {}
                Err(mpsc::error::TrySendError::Full(_)) => {
                    sub.closed
                        .store(reason_code(CloseReason::Lagged), Ordering::SeqCst);
                    self.sub = None;
                }
                Err(mpsc::error::TrySendError::Closed(_)) => self.sub = None,
            }
        }
    }

    /// Lays the `task` event `json` over what is known of its sub-agent and
    /// returns the whole as the event to keep; the one kept before for the
    /// same `agent_id` is removed.
    fn merge_task(&mut self, agent_id: &str, json: &str) -> Kept {
        if let Some(at) = self
            .events
            .iter()
            .rposition(|e| e.task.as_deref() == Some(agent_id))
        {
            let old = self.events.remove(at).expect("the position exists");
            self.bytes -= old.json.len();
        }
        let all = self.task_values.entry(agent_id.to_string()).or_default();
        if let Ok(Value::Object(new)) = serde_json::from_str::<Value>(json) {
            all.extend(new);
        }
        Kept {
            json: serde_json::to_string(all).expect("an object serializes"),
            task: Some(agent_id.to_string()),
        }
    }

    /// Takes the conversation a chat had before the server restarted: the
    /// same events as after a `start` that resumed it, without the process
    /// (docs/design.md §59 "再起動後の復元"). The web resumes it with its
    /// next message.
    fn restore(&mut self, claude_session_id: String, history: Option<Vec<ServerEvent>>) {
        self.emit(
            &ServerEvent::Started {
                resume: Some(Resume {
                    session_id: claude_session_id.clone(),
                    fork: false,
                }),
                ends: Vec::new(),
            },
            true,
        );
        match history {
            Some(events) => self.emit(
                &ServerEvent::History {
                    events: fit_history(events),
                },
                true,
            ),
            None => self.emit(&ServerEvent::HistoryUnavailable, true),
        }
        self.session_id = Some(claude_session_id);
        // As for any resumed process, its first cost has no base.
        self.last_total_cost = None;
    }

    /// What `init` told about the conversation (the chat's own values where
    /// it left one empty); `None` before `init` of a new conversation.
    fn started(&self) -> Option<Started> {
        Some(Started {
            claude_session_id: self.session_id.clone()?,
            model: self.model.clone().unwrap_or_default(),
            permission_mode: self.mode.clone().unwrap_or_default(),
        })
    }

    /// Ends every wait for `init` with `end`.
    fn end_init_waits(&mut self, end: impl Fn() -> WaitEnd) {
        self.end_init_waits_upto(u64::MAX, end);
    }

    /// Ends the waits for `init` of processes of `generation` or older (an
    /// `exited` that comes late must not end the wait for a newer one).
    fn end_init_waits_upto(&mut self, generation: u64, end: impl Fn() -> WaitEnd) {
        for waiter in std::mem::take(&mut self.init_waiters) {
            if waiter.generation <= generation {
                let _ = waiter.tx.send(Err(end()));
            } else {
                self.init_waiters.push(waiter);
            }
        }
    }

    /// Applies what an event from `claude` means for the bookkeeping, then
    /// emits it.
    /// Whether the process is to be stopped now: the `result` that ended a
    /// turn with an account error was handled.
    fn handle_from_claude(&mut self, mut event: ServerEvent) -> bool {
        // Nobody is there to answer a scheduled run: what it asks is denied at once, and the web
        // never sees it (docs/design.md §77). It goes on without it.
        if self.unattended.is_some()
            && let ServerEvent::PermissionRequest {
                request_id,
                input: tool_input,
                ..
            } = &event
        {
            let line = input::permission_response(request_id, false, tool_input, None, None);
            self.write(line);
            return false;
        }
        let mut keep = true;
        let mut stop = false;
        // Something is being answered, also a queued message's turn that
        // follows the `result` of the one before.
        // A sub-agent's own messages are not the conversation's turn (a
        // background one goes on after it ends; docs/design.md §71).
        let sub_agent = matches!(
            event,
            ServerEvent::Assistant {
                agent_id: Some(_),
                ..
            } | ServerEvent::ToolResult {
                agent_id: Some(_),
                ..
            } | ServerEvent::AgentPrompt { .. }
        );
        if sub_agent {
            // Not kept: a conversation with much sub-agent work would push
            // the parent's older messages out of the replay. They are read
            // from the transcript when opened (`agent_history`).
            keep = false;
        } else if matches!(
            event,
            ServerEvent::Assistant { .. }
                | ServerEvent::Partial { .. }
                | ServerEvent::PermissionRequest { .. }
        ) {
            self.busy = true;
            self.track_working();
        }
        // The web is not told the model or mode of a scheduled run's process.
        if self.unattended.is_some()
            && let ServerEvent::Init {
                model,
                permission_mode,
                ..
            } = &mut event
        {
            model.clear();
            permission_mode.clear();
        }
        // Nor a change of mode (`claude` reports its own).
        if self.unattended.is_some() && matches!(event, ServerEvent::Mode { .. }) {
            return false;
        }
        match &event {
            ServerEvent::Init {
                session_id,
                model,
                permission_mode,
                ..
            } => {
                self.session_id = Some(session_id.clone());
                self.saves.push(Save::SessionId(Some(session_id.clone())));
                // A scheduled run's process is not the conversation's usual one: the model
                // and mode it reports (`dontAsk`) are not the chat's, here or in the web.
                let unattended = self.unattended.is_some();
                if !model.is_empty() && !unattended {
                    self.model = Some(model.clone());
                }
                if !permission_mode.is_empty() && !unattended {
                    self.mode = Some(permission_mode.clone());
                }
                // The process's first `init`: now the models can be asked
                // (the answer is read by the reader; a failure or no answer
                // changes nothing for the conversation).
                if std::mem::take(&mut self.first_init) {
                    if let Some(alias) = self.started_alias.take()
                        && !model.is_empty()
                    {
                        self.alias_seen = Some((alias, model.clone()));
                    }
                    self.write(input::initialize(MODELS_REQUEST_ID));
                }
                let started = self.started();
                for waiter in std::mem::take(&mut self.init_waiters) {
                    let _ = waiter.tx.send(match &started {
                        Some(started) if waiter.generation == self.generation => {
                            Ok(started.clone())
                        }
                        _ => Err(WaitEnd::Replaced),
                    });
                }
            }
            ServerEvent::PermissionRequest {
                request_id,
                tool_name,
                input,
                suggestions,
                ..
            } => {
                self.permissions.insert(
                    request_id.clone(),
                    PendingPermission {
                        tool_name: tool_name.clone(),
                        input: input.clone(),
                        suggestions: suggestions.clone(),
                    },
                );
            }
            ServerEvent::PermissionCancelled { request_id } => {
                self.permissions.remove(request_id);
            }
            ServerEvent::Mode { mode } => {
                self.mode = Some(mode.clone());
                // The replay carries the mode (`replayed`).
                keep = false;
                // `claude` reports every accepted `set_permission_mode`: with
                // one still waiting the web shows what it chose, and the last
                // answer tells the settled mode (`resolve_control`).
                if self
                    .pending_controls
                    .values()
                    .any(|c| matches!(c, Control::Mode(_)))
                {
                    return false;
                }
            }
            ServerEvent::ApiError { error, .. } => {
                if is_account_error(error) {
                    self.account_error = true;
                }
            }
            ServerEvent::Result { .. } => {
                self.busy = false;
                stop = std::mem::take(&mut self.account_error);
                // What was asked in this turn can no longer be answered (an
                // interrupt leaves cards behind).
                self.permissions.clear();
            }
            // Superseded by the `assistant` event that follows.
            ServerEvent::Partial { .. } | ServerEvent::Error { .. } => keep = false,
            _ => {}
        }
        // `claude` reports the cost of the whole process: a turn gets its share.
        if let ServerEvent::Result {
            cost_usd: Some(total),
            ..
        } = &mut event
        {
            let reported = *total;
            // A turn the note already counted (a log played back): no cost is told, and the
            // total goes on from the larger.
            let turn = if self.hide_cost {
                None
            } else {
                self.last_total_cost.map(|last| (reported - last).max(0.0))
            };
            self.last_total_cost = Some(match (self.hide_cost, self.last_total_cost) {
                (true, Some(last)) => last.max(reported),
                _ => reported,
            });
            match turn {
                Some(turn) => *total = turn,
                None => {
                    if let ServerEvent::Result { cost_usd, .. } = &mut event {
                        *cost_usd = None;
                    }
                }
            }
        }
        self.emit(&event, keep);
        // After `emit`: if the connection was dropped by it (lagged), the
        // `result` did not reach it, so the end is unseen.
        if matches!(event, ServerEvent::Result { .. }) {
            self.track_working();
        }
        stop
    }

    /// `claude` answered our request `id`: a change it accepted is applied.
    /// A failure is told to the web only for those two; an error answer to
    /// anything else (an interrupt, ...) is dropped. Once no request of the
    /// same kind (model, mode or effort) is left waiting, the value the server
    /// settled on is told too, after the error if there was one: the web
    /// shows the chosen value while it waits and has nothing to go back to,
    /// and `control_failed` does not say which request failed. Counting
    /// per kind and not per answer keeps the order of the answers out of it
    /// (A, then B, then C: if B fails while C waits, C's answer tells
    /// the one value, C on success and A on failure).
    fn resolve_control(&mut self, id: &str, result: Result<(), String>) {
        let Some(control) = self.pending_controls.remove(id) else {
            return;
        };
        let kind = control.kind();
        match (control, result) {
            (Control::Model(model), Ok(())) => {
                // Before the first `init` it is the model that `init` will
                // name, so an alias is learned from that one.
                if self.first_init {
                    self.started_alias = ModelsHub::is_alias(&model).then(|| model.clone());
                }
                self.chosen_model = Some(model.clone());
                self.model = Some(model);
            }
            (Control::Mode(mode), Ok(())) => self.mode = Some(mode),
            (Control::Effort(effort), Ok(())) => self.effort = Some(effort),
            (_, Err(message)) => refuse(self, 500, "control_failed", &message),
        }
        let waiting = self.pending_controls.values().any(|c| c.kind() == kind);
        if waiting {
            return;
        }
        // Not kept, as `replayed` has the value.
        let settled = match kind {
            ControlKind::Model => self.model.clone().map(|model| ServerEvent::Model { model }),
            ControlKind::Mode => self.mode.clone().map(|mode| ServerEvent::Mode { mode }),
            ControlKind::Effort => self
                .effort
                .clone()
                .map(|effort| ServerEvent::Effort { effort }),
        };
        if let Some(event) = settled {
            self.emit(&event, false);
        }
    }

    /// `claude` answered our `rewind_files` request `id`.
    fn resolve_rewind(&mut self, id: &str, result: Result<Value, String>, cwd: &Path) {
        let late = match self.pending_rewinds.remove(id) {
            Some(tx) => match tx.send(result) {
                Ok(()) => {
                    self.late_rewinds.remove(id);
                    return;
                }
                // The wait ended just now.
                Err(result) => result,
            },
            None => result,
        };
        self.resolve_late_rewind(id, late, cwd);
    }

    /// The answer to a real `rewind_files` that nobody waits for any more:
    /// when `claude` did restore the files, the web is told (docs/design.md
    /// §61). Whatever else it answers is dropped.
    fn resolve_late_rewind(&mut self, id: &str, result: Result<Value, String>, cwd: &Path) {
        let Some(late) = self.late_rewinds.remove(id) else {
            return;
        };
        let Ok(body) = result else {
            return;
        };
        if ClaudeChatHub::rewind_files_at(cwd, &body).can_rewind {
            self.emit(
                &ServerEvent::Rewound {
                    user_message_id: late.user_message_id,
                    text: None,
                    files_changed: late.files_changed,
                    late: true,
                },
                false,
            );
        }
    }

    /// Compares "answering or running background tasks" with what it was at
    /// the last call: becoming so clears `done`; ending (with the process
    /// alive and nobody connected) sets it (docs/design.md §59). Call after
    /// each change of `busy` / `tasks` that is an answer starting or ending.
    fn track_working(&mut self) {
        let working = self.busy || self.tasks > 0;
        if working {
            self.done = false;
        } else if self.was_working && self.sub.is_none() && self.proc.is_some() {
            self.done = true;
        }
        // Whatever works again withdraws the wait for a worker's continuation (§80).
        if working {
            self.worker_grace = None;
        }
        self.was_working = working;
    }

    /// Whether nothing is answering, running or asked: what a worker's end is judged at.
    fn idle(&self) -> bool {
        !self.busy && self.tasks == 0 && self.permissions.is_empty()
    }

    /// A bot's worker is judged after a change that may have ended it (docs/design.md §80).
    /// A `result` met while idle ends it (`account_error`: the process is stopped for it, which
    /// is an exit); with no `result` (the last background task ended) the turn the parent may
    /// start by itself is waited for: the epoch to schedule the grace timer with is returned.
    fn judge_worker(&mut self, result: bool, account_error: bool) -> Option<u64> {
        self.worker?;
        // The process is stopped for an account error: the tasks go with it.
        if result && account_error {
            self.worker_grace = None;
            self.end_worker(WorkerEnd::Exited, Some("account_error".to_string()));
            return None;
        }
        if !self.idle() {
            self.worker_grace = None;
            return None;
        }
        if result {
            self.worker_grace = None;
            if account_error {
                self.end_worker(WorkerEnd::Exited, Some("account_error".to_string()));
            } else {
                self.end_worker(WorkerEnd::Finished, None);
            }
            return None;
        }
        self.worker_epoch += 1;
        self.worker_grace = Some(self.worker_epoch);
        Some(self.worker_epoch)
    }

    /// The chat's worker, if a bot asked for one, stopped: its report is noted (written with
    /// the next flush) and the request is over. Once per request.
    fn end_worker(&mut self, end: WorkerEnd, reason: Option<String>) {
        if self.worker.take().is_some() {
            self.saves.push(Save::WorkerEnd { end, reason });
        }
    }

    /// The chat's worker request is dropped without a report.
    fn drop_worker(&mut self) {
        if self.worker.take().is_some() {
            self.saves.push(Save::WorkerDisarm);
        }
    }

    /// The process is gone or being replaced: this is a stop, not an
    /// answer's end, so nothing is marked.
    fn clear_working(&mut self) {
        self.done = false;
        self.was_working = false;
        self.worker_grace = None;
    }

    /// Answering, or waiting for a permission, or being started or stopped:
    /// nothing may be rewound (docs/design.md §61).
    fn working(&self) -> bool {
        self.busy
            || self.starting
            || self.replacing
            || self.stopping > 0
            || !self.permissions.is_empty()
    }

    /// The effort a process is started with when the chat has none (or an
    /// unusable one): a mark is not dropped for it.
    fn effort_or_default(&self) -> String {
        self.effort
            .clone()
            .filter(|e| claude_chat::valid_effort(e))
            .unwrap_or_else(|| claude_chat::DEFAULT_EFFORT.to_string())
    }

    /// Writes `line` to the process; its log does not keep it (nothing of it is needed to
    /// build the state again).
    fn write(&self, line: String) -> bool {
        self.write_as(line, PipeLogForm::Skip)
    }

    /// [`write`](Self::write), and the log keeps `line` as it is: the state has to be built
    /// again from it by a server that takes the process over (docs/design.md §101 "記録").
    fn write_kept(&self, line: String) -> bool {
        self.write_as(line, PipeLogForm::Same)
    }

    fn write_as(&self, line: String, form: PipeLogForm) -> bool {
        let Some(proc) = &self.proc else {
            return false;
        };
        if self.detached {
            return false;
        }
        // What was written once is not written again by playing its effect back.
        if self.replaying {
            return true;
        }
        proc.stdin.send((line, form)).is_ok()
    }

    /// The note to give the host if it changed since the last: where to send it, and what.
    fn note_to_send(&mut self) -> Option<(Arc<HostClient>, u64, Value)> {
        let proc = self.proc.as_ref()?;
        if self.replaying || self.rewind_proc || self.unattended.is_some() {
            return None;
        }
        let note = Note {
            chosen_model: self.chosen_model.clone(),
            model: self.model.clone(),
            mode: self.mode.clone(),
            effort: self.effort.clone(),
            next_request: self.next_request,
            worker_grace: self.worker_grace.is_some(),
            last_total_cost: self.last_total_cost,
            translator: self.translator_mem.clone(),
            seq: self.last_seq,
        };
        // The line number alone does not make a note worth sending: a change of what the note
        // says does, with the number of the line it was made at (a stale number only makes the
        // log count for more, which is harmless).
        if self.last_note.as_ref().is_some_and(|last| {
            Note {
                seq: note.seq,
                ..last.clone()
            } == note
        }) {
            return None;
        }
        let value = serde_json::to_value(&note).expect("a note serializes");
        let sent = (Arc::clone(&proc.host), proc.host_proc, value);
        self.last_note = Some(note);
        Some(sent)
    }

    fn clear_title_wait(&mut self) {
        self.title_at_result = false;
        self.title_provisional = false;
        self.title_fallback = None;
    }

    /// Takes back the provisional name of a slash command (once), keeping
    /// the wait for a name.
    fn drop_provisional_title(&mut self) {
        if std::mem::take(&mut self.title_provisional) {
            self.saves.push(Save::Title(None));
        }
    }

    fn request_id(&mut self) -> String {
        self.next_request += 1;
        format!("serpiff-{}", self.next_request)
    }

    /// "A new conversation": what the chat kept is dropped, and so is what
    /// its row remembers (docs/design.md §59).
    fn forget_conversation(&mut self) {
        // A bot's worker whose conversation is ended by its owner has stopped (docs/design.md §80).
        self.end_worker(WorkerEnd::Stopped, None);
        self.forgets += 1;
        self.reset();
        self.rewind_to = None;
        self.saves.push(Save::SessionId(None));
        self.saves.push(Save::Title(None));
        self.title_empty = true;
        self.clear_title_wait();
    }

    fn reset(&mut self) {
        self.end_pending = false;
        self.account_error = false;
        self.events.clear();
        self.task_values.clear();
        self.bytes = 0;
        self.omitted = false;
        self.busy = false;
        self.clear_working();
        self.permissions.clear();
        self.pending_controls.clear();
        self.session_id = None;
        self.model = None;
        self.chosen_model = None;
        self.mode = None;
        self.effort = None;
        self.first_init = false;
        self.started_alias = None;
        self.alias_seen = None;
        self.starting = false;
        self.tasks = 0;
        self.last_total_cost = Some(0.0);
        self.run_ends.clear();
        self.last_user_uuid = None;
        self.init_seq = None;
        self.tasks_seq = None;
        self.last_seq = None;
        self.stream_run = None;
        self.sent_mid_turn = false;
        self.last_note = None;
        self.translator_mem = Translator::default();
        self.replay_unanswered.clear();
        self.replay_turn_end = None;
    }

    /// Remembers the end of a run (docs/design.md §77), going after the conversation's last
    /// message: the run's own marker when its prompt was sent (nothing else is sent while the
    /// run goes), the last one before it when the run failed before sending.
    fn note_run_end(&mut self, end: impl FnOnce(Option<String>) -> EndedRun) {
        self.run_ends.push_back(end(self.last_user_uuid.clone()));
        while self.run_ends.len() > MAX_RUN_ENDS {
            self.run_ends.pop_front();
        }
    }
}

/// Every session's and bot's Claude chat. One per server; part of
/// [`AppState`](crate::AppState).
pub struct ClaudeChatHub {
    /// The user's home (where `.claude/` is); tests use a temporary one.
    home: Option<PathBuf>,
    stop_grace: Duration,
    /// How long a `rewind_files` request waits for its answer.
    rewind_timeout: Duration,
    /// How long `start_and_send` waits for `init`.
    init_timeout: Duration,
    chats: Arc<ChatMap>,
    /// The slash commands and skills of each worktree (docs/design.md §73).
    commands: Arc<CommandsCache>,
    /// Which models support which efforts, one for the whole serpiff
    /// (docs/design.md §47 "エフォート"). Memory only.
    models: Arc<ModelsHub>,
    commands_ttl: Duration,
    commands_timeout: Duration,
    /// The service whose store keeps the chats' rows (docs/design.md §59);
    /// set by [`bind`](Self::bind). Without it nothing is saved.
    service: Mutex<Option<Weak<SessionService>>>,
    /// Chats that were closed (their rows are gone and their ids are never
    /// reused): nothing may make them again.
    closed_chats: Mutex<HashSet<(ChatOwner, ChatId)>>,
    /// How many times each chat's conversation was ended through
    /// [`end_conversation`](Self::end_conversation) (a chat that had never
    /// been has none). Raised under the lock of `chats`, so `with_chat` (which
    /// makes a chat under that lock) sees it consistently: a [`Restore`] read
    /// from the row before an end is stale after it (the row was emptied).
    ended: Mutex<HashMap<(ChatOwner, ChatId), u64>>,
    /// Sessions a startup resume is working on, with how many (docs/design.md §67): they
    /// count as busy, so the worktree is not taken away between reading its location and the
    /// process answering.
    resuming: Mutex<HashMap<ChatOwner, usize>>,
    /// Sessions whose chats was stopped for good (deleted); see
    /// [`TerminalHub`](crate::terminal::TerminalHub).
    stopped_sessions: Mutex<HashSet<ChatOwner>>,
    /// Set by `stop_all`: no more processes.
    closed: std::sync::atomic::AtomicBool,
    /// Connection ids, unique over the hub: a chat made anew never repeats
    /// one, so a connection of the old chat cannot act on the new.
    next_conn: std::sync::atomic::AtomicU64,
    /// The plan's usage windows, one value for the whole serpiff
    /// (docs/design.md §60). Memory only.
    usage: Arc<Mutex<UsageSnapshot>>,
    /// How long a scheduled run may last (docs/design.md §77), in milliseconds.
    unattended_timeout_ms: std::sync::atomic::AtomicU64,
    /// Tests: where a run waits after its folder is prepared ([`ClaudeChatHub::set_unattended_gate`]).
    unattended_gate: Mutex<Option<(Arc<Notify>, Arc<Notify>)>>,
    /// Told when a worker's report is ready to be given to its bot (docs/design.md §80).
    worker_wake: Arc<Notify>,
    /// How long a worker waits for its parent's next turn after its last background task ended
    /// (docs/design.md §80), in milliseconds.
    worker_grace_ms: Arc<std::sync::atomic::AtomicU64>,
    /// See [`Chat::extra_env`].
    extra_env: Arc<Mutex<Vec<(String, String)>>>,
    /// The way to the pty host the processes run in (docs/design.md §101); shared with the
    /// terminals when the hub was made [`with_link`](Self::with_link).
    link: Arc<HostLink>,
    /// Set by [`detach_host`](Self::detach_host): see [`Chat::leaving`].
    leaving: Arc<AtomicBool>,
    /// What the host held when the server connected to it the first time, for
    /// [`take_over`](Self::take_over) (docs/design.md §101 "引き継ぎ").
    candidates: Arc<Mutex<Option<Candidates>>>,
    /// The chats [`take_over`](Self::take_over) took over: the chat and the conversation its
    /// process has (§67 does not resume these).
    adopted: Mutex<Vec<(ChatId, String)>>,
    /// How long [`take_over`](Self::take_over) may take, in milliseconds.
    take_over_limit_ms: std::sync::atomic::AtomicU64,
    /// Tests: where a start waits once, right after the host started its process
    /// ([`ClaudeChatHub::set_spawn_gate`]).
    spawn_gate: Mutex<Option<(Arc<Notify>, Arc<Notify>)>>,
    /// The tidy-ups of the bots' memory that are running (docs/design.md §84). They are not
    /// chats; they live here because the hub is what the server's deletion and shutdown stop.
    pub tidies: Arc<crate::bot_tidy::TidyRuns>,
}

/// The latest usage window per key and when one last arrived.
#[derive(Debug, Default, Clone)]
pub struct UsageSnapshot {
    windows: std::collections::BTreeMap<String, UsageWindow>,
    /// Unix seconds.
    received_at: Option<i64>,
}

impl UsageSnapshot {
    /// Records the windows of a `rate_limit_event`: each one replaces its key's
    /// value and the keys that did not come stay (docs/design.md §60). Nothing
    /// is recorded for an empty list. `received_at`: Unix seconds.
    fn record(&mut self, windows: Vec<UsageWindow>, received_at: i64) {
        if windows.is_empty() {
            return;
        }
        for w in windows {
            self.windows.insert(w.key.clone(), w);
        }
        self.received_at = Some(received_at);
    }

    /// The windows in display order (docs/design.md §60) and `received_at`.
    pub fn ordered(&self) -> (Vec<UsageWindow>, Option<i64>) {
        const KNOWN: [&str; 5] = [
            "five_hour",
            "seven_day",
            "seven_day_opus",
            "seven_day_sonnet",
            "seven_day_overage_included",
        ];
        let rank = |k: &str| KNOWN.iter().position(|n| *n == k).unwrap_or(KNOWN.len());
        let mut list: Vec<UsageWindow> = self.windows.values().cloned().collect();
        // The map is by name, and the sort is stable.
        list.sort_by_key(|w| rank(&w.key));
        (list, self.received_at)
    }
}

impl Default for ClaudeChatHub {
    fn default() -> Self {
        Self::with_options(std::env::home_dir(), STOP_GRACE)
    }
}

impl ClaudeChatHub {
    /// A hub that reads Claude Code's files under `home` and waits
    /// `stop_grace` for a stopped process to end before killing it (tests).
    #[doc(hidden)]
    pub fn with_options(home: Option<PathBuf>, stop_grace: Duration) -> Self {
        ClaudeChatHub {
            home,
            stop_grace,
            rewind_timeout: REWIND_TIMEOUT,
            init_timeout: INIT_TIMEOUT,
            chats: Arc::default(),
            commands: Arc::default(),
            models: Arc::default(),
            commands_ttl: COMMANDS_TTL,
            commands_timeout: COMMANDS_TIMEOUT,
            service: Mutex::new(None),
            closed_chats: Mutex::new(HashSet::new()),
            ended: Mutex::new(HashMap::new()),
            resuming: Mutex::new(HashMap::new()),
            stopped_sessions: Mutex::new(HashSet::new()),
            closed: std::sync::atomic::AtomicBool::new(false),
            next_conn: std::sync::atomic::AtomicU64::new(0),
            usage: Arc::default(),
            unattended_timeout_ms: std::sync::atomic::AtomicU64::new(
                unattended::RUN_TIMEOUT.as_millis() as u64,
            ),
            unattended_gate: Mutex::new(None),
            worker_wake: Arc::new(Notify::new()),
            worker_grace_ms: Arc::new(std::sync::atomic::AtomicU64::new(
                WORKER_GRACE.as_millis() as u64
            )),
            extra_env: Arc::new(Mutex::new(Vec::new())),
            link: HostLink::in_process(ShellSpec::system_default()),
            leaving: Arc::new(AtomicBool::new(false)),
            candidates: Arc::new(Mutex::new(None)),
            adopted: Mutex::new(Vec::new()),
            take_over_limit_ms: std::sync::atomic::AtomicU64::new(
                takeover::TAKE_OVER_LIMIT.as_millis() as u64,
            ),
            spawn_gate: Mutex::new(None),
            tidies: Arc::default(),
        }
    }

    /// Uses the pty host `link` is the way to, the one the terminals use too (docs/design.md
    /// §101), instead of a host of its own. Registers on the link what lists the host's
    /// processes when the server connects to a host process: the first time they are kept for
    /// [`take_over`](Self::take_over); after the connection was lost and made again, when none
    /// of them is the server's, they are all forgotten. Set before the link starts.
    pub fn with_link(mut self, link: Arc<HostLink>) -> Self {
        let candidates = Arc::clone(&self.candidates);
        link.on_connect(move |client, first| {
            let candidates = Arc::clone(&candidates);
            async move {
                // Once more if it fails: what the host holds is not taken over, and its processes
                // run on unseen, if this is not known.
                let mut listed = client.list_pipes().await;
                if listed.is_err() {
                    tracing::warn!(
                        first,
                        "the pty host process did not list its chat processes; trying once more"
                    );
                    listed = client.list_pipes().await;
                }
                let Ok(pipes) = listed else {
                    tracing::warn!(
                        first,
                        "the pty host process could not be asked for its chat processes"
                    );
                    return;
                };
                if first {
                    *candidates.lock().unwrap() = Some(Candidates { client, pipes });
                    return;
                }
                // The server's own processes were lost with the old connection (their
                // readers killed them): nothing of the host is the server's.
                for info in &pipes {
                    let _ = client.forget_pipe(info.proc).await;
                }
                if !pipes.is_empty() {
                    tracing::info!(
                        forgotten = pipes.len(),
                        "the chat processes the pty host still held were forgotten"
                    );
                }
            }
        });
        self.link = link;
        self
    }

    /// Lets go of the host process without stopping the chats' processes (the server ends for an
    /// update, docs/design.md §101): what the hub's tasks see of the lost host is not an end of the
    /// processes, and nothing connects again. `false`, and nothing is done, unless the processes
    /// are in a host process (one of this process ends with it).
    pub fn detach_host(&self) -> bool {
        if !self.link.is_external() {
            return false;
        }
        // Before the connection closes: the readers look at it when it does.
        self.leaving.store(true, Ordering::SeqCst);
        self.link.detach()
    }

    /// The environment the hub adds to every process (tests; see
    /// [`set_inherited_env`](Self::set_inherited_env)).
    pub(crate) fn inherited_env(&self) -> Vec<(String, String)> {
        self.extra_env.lock().unwrap().clone()
    }

    /// Waits `grace` instead of 60 seconds for a worker's continuation (tests).
    #[doc(hidden)]
    pub fn set_worker_grace(&self, grace: Duration) {
        self.worker_grace_ms
            .store(grace.as_millis() as u64, Ordering::SeqCst);
    }

    /// Gives every process started from now the variable, as if serpiffd's own environment had
    /// it (tests: the environment itself is not changed, other tests run in parallel).
    #[doc(hidden)]
    pub fn set_inherited_env(&self, name: &str, value: &str) {
        self.extra_env
            .lock()
            .unwrap()
            .push((name.to_string(), value.to_string()));
    }

    /// Whether the hub is being stopped for good (the server shuts down).
    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Told (once, remembered until awaited) whenever a worker's report is ready to be given to
    /// its bot, and by [`wake_workers`](Self::wake_workers) (docs/design.md §80).
    pub fn worker_wake(&self) -> Arc<Notify> {
        Arc::clone(&self.worker_wake)
    }

    /// Tells the one that gives reports to bots to look again (a report was made without the
    /// hub's own saves, or one could not be given yet).
    pub fn wake_workers(&self) {
        self.worker_wake.notify_one();
    }

    /// Ends a scheduled run after `timeout` instead of 10 minutes (tests).
    #[doc(hidden)]
    pub fn set_unattended_timeout(&self, timeout: Duration) {
        self.unattended_timeout_ms
            .store(timeout.as_millis() as u64, Ordering::SeqCst);
    }

    /// Waits `timeout` instead of the default for a `rewind_files` answer
    /// (tests).
    #[doc(hidden)]
    pub fn with_rewind_timeout(mut self, timeout: Duration) -> Self {
        self.rewind_timeout = timeout;
        self
    }

    /// Waits `timeout` instead of the default for `init` in `start_and_send`
    /// (tests).
    #[doc(hidden)]
    pub fn with_init_timeout(mut self, timeout: Duration) -> Self {
        self.init_timeout = timeout;
        self
    }

    /// Uses the slash commands had for `ttl` (instead of 5 minutes) and waits
    /// `timeout` (instead of 10 seconds) for the process that asks (tests).
    #[doc(hidden)]
    pub fn with_commands_options(mut self, ttl: Duration, timeout: Duration) -> Self {
        self.commands_ttl = ttl;
        self.commands_timeout = timeout;
        self
    }

    /// The slash commands and skills of the worktree `cwd` (docs/design.md
    /// §73): what was had within the last 5 minutes, or what a throwaway
    /// `claude` (`command`, in `cwd`) says to `initialize`. Callers that come
    /// while one is being asked share its answer (one process per worktree);
    /// the asking goes on if they are dropped. `None`: it could not be had
    /// (nothing is remembered of that). `owner` is the one asking: once it
    /// was stopped ([`stop_session`](Self::stop_session)) nothing is started
    /// for it.
    pub async fn commands(
        self: &Arc<Self>,
        owner: impl Into<ChatOwner>,
        cwd: &Path,
        command: &str,
    ) -> Commands {
        let owner = owner.into();
        if self.closed.load(Ordering::SeqCst) {
            return None;
        }
        let (tx, rx) = oneshot::channel();
        let asked_at = Instant::now();
        let start = {
            let mut inner = self.commands.inner.lock().unwrap();
            // Checked under the lock: `stop_all` sets it, then reads
            // `fetching` (under this lock), so nothing enters after that.
            if self.closed.load(Ordering::SeqCst) {
                return None;
            }
            // The same for a stopped session: `stop_session` puts it in
            // `stopped_sessions` first and only then reads `fetching` (under
            // this lock, in `stop_fetches`), so a fetch is either seen by
            // that read or refused here. Without it a `list_commands` task
            // already spawned could start a process in a worktree that is
            // about to go.
            if self.stopped_sessions.lock().unwrap().contains(&owner) {
                return None;
            }
            if let Some((at, list)) = inner.fresh.get(cwd)
                && at.elapsed() < self.commands_ttl
            {
                return Some(Arc::clone(list));
            }
            match inner.fetching.get_mut(cwd) {
                Some(fetch) => {
                    fetch.waiters.push(tx);
                    None
                }
                None => {
                    let cancel = CancellationToken::new();
                    let (done_tx, done) = watch::channel(false);
                    inner.fetching.insert(
                        cwd.to_path_buf(),
                        Fetch {
                            waiters: vec![tx],
                            cancel: cancel.clone(),
                            done,
                        },
                    );
                    Some((cancel, done_tx))
                }
            }
        };
        if let Some((cancel, done_tx)) = start {
            let hub = Arc::clone(self);
            let (cwd, command) = (cwd.to_path_buf(), command.to_string());
            tokio::spawn(async move {
                // Whatever ends this task (a panic too), the entry goes, and
                // whoever waits is let go with `None`.
                let _guard = FetchGuard {
                    cache: Arc::clone(&hub.commands),
                    cwd: cwd.clone(),
                    done: done_tx,
                };
                let (answer_tx, answer_rx) = oneshot::channel();
                // The answer is passed on as soon as it is had; the process
                // is ended meanwhile (and is waited for, so the entry stays).
                let run = fetch_commands(
                    &command,
                    &cwd,
                    hub.commands_timeout,
                    hub.stop_grace,
                    &cancel,
                    answer_tx,
                );
                let pass_on = async {
                    let (fetched, models) = match answer_rx.await.ok() {
                        Some((commands, models)) => (Some(commands), models),
                        None => (None, Vec::new()),
                    };
                    hub.commands.deliver(&cwd, asked_at, fetched);
                    // The same answer tells which models support which
                    // efforts (docs/design.md §47 "エフォート").
                    if !models.is_empty() {
                        publish_models(&hub.models, &hub.chats, Some(models), None);
                    }
                };
                tokio::join!(run, pass_on);
            });
        }
        rx.await.ok().flatten()
    }

    /// Ends the throwaway `claude`s that are asking in `cwds` (all when
    /// `None`) and waits until they have gone (docs/design.md §73): like a
    /// chat's, they would leave what they started in a worktree that is about
    /// to go.
    async fn stop_fetches(&self, cwds: Option<&[PathBuf]>) {
        let dones: Vec<_> = {
            let inner = self.commands.inner.lock().unwrap();
            inner
                .fetching
                .iter()
                .filter(|(cwd, _)| cwds.is_none_or(|list| list.contains(cwd)))
                .map(|(_, fetch)| {
                    fetch.cancel.cancel();
                    fetch.done.clone()
                })
                .collect()
        };
        for mut done in dones {
            let _ = done.wait_for(|ended| *ended).await;
        }
    }

    /// Connects the hub to the store that keeps the chats (docs/design.md
    /// §59). Called once, when the server is built.
    pub fn bind(&self, service: &Arc<SessionService>) {
        *self.service.lock().unwrap() = Some(Arc::downgrade(service));
    }

    fn persist(&self, chat: ChatId) -> Persist {
        Persist {
            service: self.service.lock().unwrap().clone(),
            chat,
            worker_wake: Arc::clone(&self.worker_wake),
        }
    }

    /// What `GET /api/claude/usage` answers with.
    pub fn usage(&self) -> UsageSnapshot {
        self.usage.lock().unwrap().clone()
    }

    /// Connects to chat `chat` of `owner` (`cwd`: its worktree, or a bot's folder). The
    /// connection first receives what is kept (preceded by `omitted` if older
    /// events were dropped), then `replayed`, then live events. A connection
    /// that already exists is closed ([`CloseReason::Replaced`]). A chat the
    /// hub does not have yet (after a restart) takes the conversation its row
    /// remembers: the transcript becomes its `history`, and no process is
    /// started (docs/design.md §59 "再起動後の復元"). Fails for a session
    /// that was stopped for good.
    pub async fn attach(
        &self,
        owner: impl Into<ChatOwner>,
        chat: ChatId,
        cwd: &Path,
    ) -> anyhow::Result<Connection> {
        let owner = owner.into();
        let restore = self.restore_for(owner, chat, cwd).await?;
        let (made, conn) = self.with_chat(owner, chat, cwd, restore, |made, state| {
            // The kept events, `omitted`, `replayed` and `models`.
            let (tx, rx) = mpsc::channel(state.events.len() + 3 + LIVE_QUEUE);
            if state.omitted {
                let _ = tx.try_send(json_of(&ServerEvent::Omitted));
            }
            for kept in &state.events {
                let _ = tx.try_send(kept.json.clone());
            }
            let _ = tx.try_send(json_of(&ServerEvent::Replayed {
                running: (state.proc.is_some() && !state.rewind_proc) || state.starting,
                busy: ((state.proc.is_some() && !state.rewind_proc) || state.starting)
                    && state.busy,
                session_id: state.session_id.clone(),
                model: state.model.clone(),
                permission_mode: state.mode.clone(),
                effort: state.effort.clone(),
            }));
            // After `replayed`, and only when the list is known (the hub's
            // own lock is not held by anyone who takes a chat's).
            if let Some(models) = self.models.current() {
                let _ = tx.try_send(json_of(&ServerEvent::Models { models }));
            }
            let id = self.next_conn.fetch_add(1, Ordering::SeqCst) + 1;
            let closed = Arc::new(AtomicU8::new(REASON_NONE));
            state.done = false;
            // The owner is looking: what a run found waiting is seen.
            if let Some(info) = &mut state.unattended {
                info.done_before = false;
            }
            if let Some(old) = state.sub.replace(Subscriber {
                id,
                tx,
                closed: Arc::clone(&closed),
            }) {
                old.closed
                    .store(reason_code(CloseReason::Replaced), Ordering::SeqCst);
            }
            (Arc::clone(made), Connection { id, rx, closed })
        })?;
        // What making the chat noted for its row (an emptied conversation, or
        // the name from its transcript).
        made.flush();
        Ok(conn)
    }

    /// [`restore_row`](Self::restore_row) with the chat's count of ended
    /// conversations read before the row is, so that [`with_chat`](Self::with_chat)
    /// can tell that the row it read was emptied meanwhile
    /// ([`end_conversation`](Self::end_conversation) raises the count first;
    /// the store has emptied the row before that).
    async fn restore_for(
        &self,
        owner: ChatOwner,
        chat: ChatId,
        cwd: &Path,
    ) -> anyhow::Result<Option<Restore>> {
        self.restore_for_cut(owner, chat, cwd, Vec::new()).await
    }

    /// [`restore_for`](Self::restore_for) with the history cut before the entry `cut` (a
    /// `uuid`) when there is one: a chat whose process is taken over is shown what the
    /// process's log says from there (docs/design.md §101 "引き継ぎ").
    async fn restore_for_cut(
        &self,
        owner: ChatOwner,
        chat: ChatId,
        cwd: &Path,
        cut: Vec<String>,
    ) -> anyhow::Result<Option<Restore>> {
        let ended = self.ended_count((owner, chat));
        Ok(self
            .restore_row(owner, chat, cwd, cut)
            .await?
            .map(|r| Restore { ended, ..r }))
    }

    /// What a chat of `owner` needs before its process starts: for a bot, its folder (docs/design.md
    /// §76: `CLAUDE.md` current, the other files there; a folder that is gone refuses the start with
    /// `bot_folder_missing`); for a standalone chat, its folder as a real directory (§104: one that
    /// is gone refuses the start with `chat_folder_missing`, and is not made again). Nothing for a
    /// session.
    async fn prepare_owner(&self, owner: ChatOwner) -> Result<(), Failure> {
        if matches!(owner, ChatOwner::Session(_)) {
            return Ok(());
        }
        let service = self.service.lock().unwrap().clone();
        // A hub with no store has no bots and no standalone chats.
        let Some(service) = service.and_then(|w| w.upgrade()) else {
            return Ok(());
        };
        if let ChatOwner::Standalone(id) = owner {
            let prepared =
                tokio::task::spawn_blocking(move || service.prepare_standalone_for_start(id))
                    .await
                    .unwrap_or_else(|e| Err(serpiff_core::Error::Internal(e.to_string())));
            return match prepared {
                Ok(Some(_)) => Ok(()),
                Ok(None) => Err(Failure::new(409, "session_gone", "The chat was deleted.")),
                Err(serpiff_core::Error::ChatFolderMissing(path)) => Err(Failure::new(
                    409,
                    "chat_folder_missing",
                    &format!(
                        "The chat's folder is missing: {}. Restore it, or delete the chat.",
                        path.display()
                    ),
                )),
                Err(e) => Err(Failure::new(500, "chat_folder_failed", &e.to_string())),
            };
        }
        let ChatOwner::Bot(bot) = owner else {
            return Ok(());
        };
        let prepared = tokio::task::spawn_blocking(move || service.prepare_bot_for_start(bot))
            .await
            .unwrap_or_else(|e| Err(serpiff_core::Error::Internal(e.to_string())));
        match prepared {
            Ok(Some(_)) => Ok(()),
            Ok(None) => Err(Failure::new(409, "session_gone", "The bot was deleted.")),
            Err(serpiff_core::Error::BotFolderMissing(path)) => Err(Failure::new(
                409,
                "bot_folder_missing",
                &format!(
                    "The bot's folder is missing: {}. Restore it, or delete the bot.",
                    path.display()
                ),
            )),
            Err(e) => Err(Failure::new(500, "bot_folder_failed", &e.to_string())),
        }
    }

    /// The user's home, where `.claude/` is (docs/design.md §104: the directory of a deleted
    /// chat's transcripts is found there); `None` when it is not known.
    pub(crate) fn home(&self) -> Option<&Path> {
        self.home.as_deref()
    }

    /// Whether the hub has `chat` of `owner` (a page attached, or a resume started it).
    pub(crate) fn has_chat(&self, owner: impl Into<ChatOwner>, chat: ChatId) -> bool {
        let owner = owner.into();
        self.chats.lock().unwrap().contains_key(&(owner, chat))
    }

    /// Whether a resume of the conversation `claude_session_id` from `cwd` would find its
    /// transcript, judged as [`resume_and_send`](Self::resume_and_send) does (no
    /// `transcript_missing`, no `conversation_gone`) but without starting a process or writing a
    /// row, and whether or not the hub has the chat (docs/design.md §67). Where the transcripts
    /// are is not known (a hub with no home): available.
    pub(crate) async fn transcript_available(&self, cwd: &Path, claude_session_id: &str) -> bool {
        if !claude_chat::valid_session_id(claude_session_id) {
            return false;
        }
        let Some(home) = self.home.clone() else {
            return true;
        };
        let (history, prompt, elsewhere) = read_transcript(
            home,
            cwd.to_path_buf(),
            claude_session_id.to_string(),
            Vec::new(),
        )
        .await;
        !elsewhere && (history.is_some() || prompt.is_some())
    }

    fn ended_count(&self, key: (ChatOwner, ChatId)) -> u64 {
        self.ended.lock().unwrap().get(&key).copied().unwrap_or(0)
    }

    /// What a chat the hub does not have takes from its row: its name state
    /// and its conversation with the transcript of it. `None` when the hub
    /// has the chat. Fails when the row is gone (the chat was closed).
    ///
    /// A row whose conversation id is not a session id, or whose transcript
    /// is found, readable up to its `cwd` and another worktree's (resuming
    /// it would write to that conversation), is emptied and the chat starts
    /// anew. A row whose transcript is not found among this worktree's
    /// candidate directories, or cannot be read, keeps its id and name and
    /// is `history_unavailable` (docs/design.md §59 "再起動後の復元"); the
    /// [`Restore`] then has `transcript_missing`, so that an automatic resume
    /// starts nothing (§67).
    async fn restore_row(
        &self,
        owner: ChatOwner,
        chat: ChatId,
        cwd: &Path,
        cut: Vec<String>,
    ) -> anyhow::Result<Option<Restore>> {
        let have = self
            .chats
            .lock()
            .unwrap()
            .get(&(owner, chat))
            .is_some_and(|c| c.cwd == cwd);
        if have {
            return Ok(None);
        }
        // A hub with no store has no rows.
        if self.service.lock().unwrap().is_none() {
            return Ok(Some(Restore {
                ended: 0,
                title_empty: true,
                name: None,
                clear_row: false,
                transcript_missing: false,
                conversation: None,
            }));
        }
        let persist = self.persist(chat);
        // A row that is gone is a closed chat; one that cannot be read is
        // another failure (not a reason to say the chat is closed).
        let record = persist
            .record()?
            .filter(|record| record.owner == owner)
            .ok_or(ChatClosed)?;
        let title_empty = record.title.is_none();
        let plain = |conversation, name| {
            Some(Restore {
                ended: 0,
                title_empty,
                name,
                clear_row: false,
                transcript_missing: false,
                conversation,
            })
        };
        let plain_missing = |conversation| {
            Some(Restore {
                ended: 0,
                title_empty,
                name: None,
                clear_row: false,
                transcript_missing: true,
                conversation,
            })
        };
        let Some(claude_session_id) = record.claude_session_id.clone() else {
            return Ok(plain(None, None));
        };
        // The id is not a session id: nothing to look for or to resume.
        let anew = Some(Restore {
            ended: 0,
            title_empty: true,
            name: None,
            clear_row: true,
            transcript_missing: false,
            conversation: None,
        });
        if !claude_chat::valid_session_id(&claude_session_id) {
            return Ok(anew);
        }
        let Some(home) = self.home.clone() else {
            // Where the transcripts are is not known: the row stays and the
            // history is unavailable.
            return Ok(plain(Some((claude_session_id, None)), None));
        };
        let (history, prompt, elsewhere) =
            read_transcript(home, cwd.to_path_buf(), claude_session_id.clone(), cut).await;
        // A bot whose folder is gone has no transcripts to compare with: that is a missing
        // transcript, not another folder's conversation (the row keeps its id, docs/design.md §76).
        let folder_gone = matches!(owner, ChatOwner::Bot(_) | ChatOwner::Standalone(_))
            && !serpiff_core::bot::is_real_dir(cwd);
        if elsewhere && !folder_gone {
            // Another worktree's conversation: not resumed from here.
            return Ok(anew);
        }
        if prompt.is_none() && history.is_none() {
            // No transcript found: the row stays and the history is
            // unavailable; an automatic resume does not start.
            return Ok(plain_missing(Some((claude_session_id, None))));
        }
        let name = if title_empty {
            prompt.filter(|t| !t.is_empty())
        } else {
            None
        };
        Ok(plain(Some((claude_session_id, history)), name))
    }

    /// Whether `chat`'s row is there and is `owner`'s; an error when it
    /// cannot be read.
    fn row_is(&self, owner: ChatOwner, chat: ChatId) -> anyhow::Result<bool> {
        if self.service.lock().unwrap().is_none() {
            return Ok(true);
        }
        Ok(self
            .persist(chat)
            .record()?
            .is_some_and(|record| record.owner == owner))
    }

    /// Makes `id` the conversation of `chat` unless another chat of its
    /// session has it, in memory or in its row; whether it was made. The
    /// other chats' noted changes are written first so the rows are current,
    /// and the check and the write of the row are one transaction
    /// (docs/design.md §59).
    fn claim_conversation(&self, chat: &Arc<Chat>, id: &str) -> bool {
        chat.flush();
        let others: Vec<Arc<Chat>> = self
            .chats
            .lock()
            .unwrap()
            .iter()
            .filter(|((s, c), _)| *s == chat.owner && *c != chat.id)
            .map(|(_, other)| Arc::clone(other))
            .collect();
        for other in &others {
            other.flush();
            if other.state.lock().unwrap().session_id.as_deref() == Some(id) {
                return false;
            }
        }
        match chat
            .persist
            .store(|store| store.claim_claude_chat_session_id(chat.id, id))
        {
            Some(Ok(claimed)) => claimed,
            Some(Err(e)) => {
                tracing::warn!(error = %e, chat_id = chat.id.0, "failed to claim the conversation");
                true
            }
            None => true,
        }
    }

    /// Runs `f` under the lock of the chat `chat` of `owner` (made if there
    /// is none, from `restore` when it has one), which was not stopped for
    /// good. A chat started in another directory than `cwd` is not reused. A
    /// chat that was closed is not made again. Fails for a session that was
    /// stopped for good.
    fn with_chat<R>(
        &self,
        owner: ChatOwner,
        chat_id: ChatId,
        cwd: &Path,
        restore: Option<Restore>,
        f: impl FnOnce(&Arc<Chat>, &mut State) -> R,
    ) -> anyhow::Result<R> {
        let gone = || anyhow::anyhow!("{}", gone_message(owner));
        let key = (owner, chat_id);
        let mut restore = restore;
        // The bot that asked a chat the hub does not have yet to work, read before the hub's lock
        // is taken (docs/design.md §80): a chat made after a restart goes on being a worker.
        let worker = match owner {
            ChatOwner::Session(_) if !self.chats.lock().unwrap().contains_key(&key) => self
                .persist(chat_id)
                .store(|store| store.armed_worker_bot(chat_id))
                .and_then(|found| found.ok().flatten()),
            _ => None,
        };
        // A chat made only by `start_and_send` (no `restore`): its row must be
        // there (the database is read before the hub's lock is taken).
        if restore.is_none()
            && !self.chats.lock().unwrap().contains_key(&key)
            && !self.row_is(owner, chat_id)?
        {
            return Err(ChatClosed.into());
        }
        loop {
            if self.closed.load(Ordering::SeqCst)
                || self.stopped_sessions.lock().unwrap().contains(&owner)
            {
                return Err(gone());
            }
            let mut created = false;
            let (chat, stale) = {
                let mut chats = self.chats.lock().unwrap();
                // A conversation ended since the row was read: the row was
                // emptied, so what it said is not the chat's any more (a chat
                // the hub has by now was ended by `end_conversation` itself).
                if restore
                    .as_ref()
                    .is_some_and(|r| r.ended != self.ended_count(key))
                {
                    restore = None;
                }
                // Checked under the hub's lock, which `stop_chat` also takes
                // after noting the chat: a chat is not made once it is closed.
                if self.closed_chats.lock().unwrap().contains(&key) {
                    return Err(ChatClosed.into());
                }
                // A chat started in another directory (the worktree changed
                // hands, docs/design.md §42) is not reused.
                let stale = match chats.get(&key) {
                    Some(c) if c.cwd != cwd => chats.remove(&key),
                    _ => None,
                };
                let chat = Arc::clone(chats.entry(key).or_insert_with(|| {
                    created = true;
                    let title_empty = restore.as_ref().is_none_or(|r| r.title_empty);
                    let mut state = State {
                        saves: Vec::new(),
                        title_empty,
                        title_at_result: false,
                        title_provisional: false,
                        title_fallback: None,
                        generation: 0,
                        events: VecDeque::new(),
                        task_values: HashMap::new(),
                        bytes: 0,
                        omitted: false,
                        proc: None,
                        busy: false,
                        permissions: HashMap::new(),
                        session_id: None,
                        model: None,
                        chosen_model: None,
                        mode: None,
                        effort: None,
                        first_init: false,
                        started_alias: None,
                        alias_seen: None,
                        next_request: 0,
                        sub: None,
                        pending_controls: HashMap::new(),
                        stopped: false,
                        starting: false,
                        replacing: false,
                        end_pending: false,
                        stopping: 0,
                        last_total_cost: Some(0.0),
                        rewind_to: None,
                        rewind_proc: false,
                        account_error: false,
                        pending_rewinds: HashMap::new(),
                        late_rewinds: HashMap::new(),
                        rewinding: false,
                        rewind_starting: false,
                        tasks: 0,
                        done: false,
                        was_working: false,
                        init_waiters: Vec::new(),
                        unattended: None,
                        worker,
                        worker_grace: None,
                        worker_epoch: 0,
                        worker_from_row: worker.is_some(),
                        run_ends: VecDeque::new(),
                        last_user_uuid: None,
                        forgets: 0,
                        replaying: false,
                        init_seq: None,
                        tasks_seq: None,
                        last_seq: None,
                        detached: false,
                        stream_run: None,
                        sent_mid_turn: false,
                        replay_cost_floor: None,
                        hide_cost: false,
                        last_note: None,
                        translator_mem: Translator::default(),
                        replay_unanswered: Vec::new(),
                        replay_turn_end: None,
                    };
                    if let Some(restore) = restore.take() {
                        if restore.clear_row {
                            state.saves.push(Save::SessionId(None));
                            state.saves.push(Save::Title(None));
                        }
                        if let Some(name) = restore.name {
                            state.saves.push(Save::Title(Some(name)));
                            state.title_empty = false;
                        }
                        if let Some((id, history)) = restore.conversation {
                            state.restore(id, history);
                        }
                    }
                    Arc::new(Chat {
                        owner,
                        id: chat_id,
                        cwd: cwd.to_path_buf(),
                        home: self.home.clone(),
                        usage: Arc::clone(&self.usage),
                        commands: Arc::clone(&self.commands),
                        models: Arc::clone(&self.models),
                        peers: Arc::downgrade(&self.chats),
                        state: Mutex::new(state),
                        reaping: Mutex::new(Vec::new()),
                        persist: self.persist(chat_id),
                        claims: std::sync::atomic::AtomicU64::new(0),
                        flush_lock: Mutex::new(()),
                        stops_done: Notify::new(),
                        worker_grace_ms: Arc::clone(&self.worker_grace_ms),
                        extra_env: Arc::clone(&self.extra_env),
                        leaving: Arc::clone(&self.leaving),
                    })
                }));
                (chat, stale)
            };
            if let Some(stale) = stale {
                discard_now(&stale, Some(CloseReason::Released));
            }
            // The row read before the hub's lock may have been ended since (an interrupt writes
            // rows directly): read again now that the chat is in the hub, where nothing ends
            // the row behind its back any more (docs/design.md §80).
            let reread = (created && worker.is_some())
                .then(|| {
                    self.persist(chat_id)
                        .store(|store| store.armed_worker_bot(chat_id))
                })
                .flatten();
            let mut state = chat.state.lock().unwrap();
            if let Some(Ok(None)) = reread
                && created
                && state.worker_from_row
            {
                state.worker = None;
            }
            if state.stopped {
                continue;
            }
            if self.closed.load(Ordering::SeqCst)
                || self.stopped_sessions.lock().unwrap().contains(&owner)
            {
                drop(state);
                let mut chats = self.chats.lock().unwrap();
                if chats.get(&key).is_some_and(|c| Arc::ptr_eq(c, &chat)) {
                    chats.remove(&key);
                }
                return Err(gone());
            }
            return Ok(f(&chat, &mut state));
        }
    }

    /// Drops `conn` as the chat's connection (the process keeps running).
    pub fn detach(&self, owner: impl Into<ChatOwner>, chat: ChatId, conn: u64) {
        let owner = owner.into();
        if let Some(chat) = self.get(owner, chat) {
            let mut state = chat.state.lock().unwrap();
            if state.sub.as_ref().is_some_and(|sub| sub.id == conn) {
                state.sub = None;
            }
        }
    }

    /// What a connection sent. Ignored from a connection that has been
    /// replaced. `command` is `[suggestions].command`.
    pub async fn handle(
        self: &Arc<Self>,
        owner: impl Into<ChatOwner>,
        chat: ChatId,
        conn: u64,
        message: ClientMessage,
        command: &str,
    ) {
        let owner = owner.into();
        let Some(chat) = self.get(owner, chat) else {
            return;
        };
        // While a scheduled run is going the conversation is the run's: what changes it is
        // refused (the web holds the owner's messages until the run ends; this is the guard).
        // `interrupt` and `stop` still work.
        if matches!(
            message,
            ClientMessage::Start { .. }
                | ClientMessage::Send { .. }
                | ClientMessage::SetModel { .. }
                | ClientMessage::SetMode { .. }
                | ClientMessage::SetEffort { .. }
                | ClientMessage::Permission { .. }
                | ClientMessage::Rewind { .. }
                | ClientMessage::RewindPreview { .. }
        ) && chat.state.lock().unwrap().unattended.is_some()
        {
            with_conn(&chat, conn, |state| scheduled_running().tell(state));
            return;
        }
        match message {
            ClientMessage::Start {
                model,
                mode,
                effort,
                resume,
            } => {
                self.start(&chat, conn, command, model, mode, effort, resume, None)
                    .await;
            }
            ClientMessage::ListCommands => {
                // Asking may take seconds (a process is started): the
                // connection goes on meanwhile, and is told when it is over.
                let hub = Arc::clone(self);
                let command = command.to_string();
                tokio::spawn(async move {
                    let commands = hub.commands(chat.owner, &chat.cwd, &command).await;
                    let event = ServerEvent::Commands {
                        commands: commands.map(|list| list.as_ref().clone()),
                    };
                    with_conn(&chat, conn, |state| state.emit(&event, false));
                });
            }
            ClientMessage::Send { text, attachments } => {
                if text.trim().is_empty() && attachments.is_empty() {
                    return;
                }
                let has_attachments = !attachments.is_empty();
                // Text of blanks only is no text (the API refuses a blank
                // block).
                let text = if text.trim().is_empty() {
                    String::new()
                } else {
                    text
                };
                // The check and the line for `claude` are made outside the
                // lock: they decode and copy up to 30 MB. A message of text
                // only is quick and does not leave the task.
                let prepare = move || {
                    attachments::check(attachments).map(|checked| {
                        let uuid = uuid::Uuid::new_v4().to_string();
                        let line = input::user_message(&text, &uuid, checked.blocks);
                        let html = serpiff_core::suggestions::render::render_chat(&text).html;
                        (text, uuid, checked.infos, line, html)
                    })
                };
                let prepared = if has_attachments {
                    tokio::task::spawn_blocking(prepare).await
                } else {
                    Ok(prepare())
                };
                let Ok(prepared) = prepared else {
                    return;
                };
                let mut sent = false;
                with_conn(&chat, conn, |state| {
                    if state.unattended.is_some() {
                        scheduled_running().tell(state);
                        return;
                    }
                    sent = deliver(state, prepared);
                });
                // The owner's message that reached the process makes a standalone chat the
                // latest one (docs/design.md §104).
                if sent && let ChatOwner::Standalone(id) = chat.owner {
                    chat.persist.store(|store| store.touch_standalone(id));
                }
            }
            ClientMessage::Permission {
                request_id,
                allow,
                always,
                answers,
            } => with_conn(&chat, conn, |state| {
                // An unknown id is one already answered (or cancelled).
                let Some(pending) = state.permissions.remove(&request_id) else {
                    return;
                };
                let asking = pending.tool_name == ASK_USER_QUESTION;
                // Answers count only for an AskUserQuestion that is allowed (docs/design.md §87);
                // on anything else they are ignored. Refused ones leave the request waiting.
                let answers = if asking && allow {
                    match check_answers(&pending.input, answers.unwrap_or_default()) {
                        Ok(answers) => (!answers.is_empty()).then_some(answers),
                        Err(message) => {
                            state.permissions.insert(request_id, pending);
                            refuse(state, 400, "invalid_request", message);
                            return;
                        }
                    }
                } else {
                    None
                };
                let PendingPermission {
                    input: tool_input,
                    suggestions,
                    ..
                } = pending;
                // No "always" for AskUserQuestion: answering is not a permission to remember.
                let always = if allow && always && !asking {
                    suggestions
                        .iter()
                        .find(|s| s.get("type").and_then(Value::as_str) == Some("setMode"))
                } else {
                    None
                };
                if let Some(mode) = always.and_then(|s| s.get("mode")).and_then(Value::as_str) {
                    state.mode = Some(mode.to_string());
                }
                let answer = if !allow {
                    PermissionAnswer::Denied
                } else if always.is_some() {
                    PermissionAnswer::Always
                } else {
                    PermissionAnswer::Allowed
                };
                state.emit(
                    &ServerEvent::PermissionAnswered {
                        request_id: request_id.clone(),
                        answer,
                        answers: answers.clone(),
                    },
                    true,
                );
                let tool_input = match &answers {
                    Some(answers) => input::input_with_answers(&tool_input, answers),
                    None => tool_input,
                };
                let deny_message = (asking && !allow).then_some(input::DECLINED_QUESTIONS_MESSAGE);
                state.write_kept(input::permission_response(
                    &request_id,
                    allow,
                    &tool_input,
                    always,
                    deny_message,
                ));
            }),
            ClientMessage::SetModel { model } => with_conn(&chat, conn, |state| {
                if !claude_chat::valid_model(&model) {
                    refuse(state, 400, "invalid_request", "Unknown model.");
                } else if state.proc.is_none() {
                    refuse(state, 409, "not_running", "No conversation is running.");
                } else {
                    let id = state.request_id();
                    if state.write_kept(input::set_model(&id, &model)) {
                        state.pending_controls.insert(id, Control::Model(model));
                    } else {
                        refuse(state, 409, "not_running", "No conversation is running.");
                    }
                }
            }),
            ClientMessage::SetMode { mode } => with_conn(&chat, conn, |state| {
                if !claude_chat::valid_mode(&mode) {
                    refuse(state, 400, "invalid_request", "Unknown mode.");
                } else if state.proc.is_none() {
                    refuse(state, 409, "not_running", "No conversation is running.");
                } else {
                    let id = state.request_id();
                    if state.write_kept(input::set_permission_mode(&id, &mode)) {
                        state.pending_controls.insert(id, Control::Mode(mode));
                    } else {
                        refuse(state, 409, "not_running", "No conversation is running.");
                    }
                }
            }),
            ClientMessage::SetEffort { effort } => with_conn(&chat, conn, |state| {
                // A refusal is followed by the value the server has (the web
                // shows its choice while it waits and has nothing to go back to).
                let refused = |state: &mut State, status, code, message| {
                    refuse(state, status, code, message);
                    if let Some(effort) = state.effort.clone() {
                        state.emit(&ServerEvent::Effort { effort }, false);
                    }
                };
                if !claude_chat::valid_effort(&effort) {
                    refused(state, 400, "invalid_request", "Unknown effort.");
                } else if state.proc.is_none() {
                    refused(state, 409, "not_running", "No conversation is running.");
                } else {
                    let id = state.request_id();
                    if state.write_kept(input::apply_effort(&id, &effort)) {
                        state.pending_controls.insert(id, Control::Effort(effort));
                    } else {
                        refused(state, 409, "not_running", "No conversation is running.");
                    }
                }
            }),
            ClientMessage::Interrupt => with_conn(&chat, conn, |state| {
                // The owner cut a scheduled run short: it is not the schedule's failure. Only
                // once the run's process is up (before that, the interrupt reaches nothing of
                // the run, and a later real failure must stay one).
                if let Some(info) = &mut state.unattended
                    && info.has_process()
                {
                    info.interrupted = true;
                }
                let id = state.request_id();
                state.write(input::interrupt(&id));
            }),
            ClientMessage::Stop => {
                if !is_current(&chat, conn) {
                    return;
                }
                self.end_conversation_of(&chat, Some(conn)).await;
            }
            ClientMessage::AgentHistory {
                agent_id,
                tool_use_id,
            } => {
                self.agent_history(&chat, conn, agent_id, tool_use_id).await;
            }
            ClientMessage::RewindPreview { user_message_id } => {
                self.rewind_preview(&chat, conn, command, &user_message_id)
                    .await;
            }
            ClientMessage::Rewind {
                user_message_id,
                conversation,
                files,
            } => {
                self.rewind(&chat, conn, command, &user_message_id, conversation, files)
                    .await;
            }
        }
    }

    /// Whether the process was started (otherwise the error or `exited` says why).
    #[allow(clippy::too_many_arguments)]
    async fn start(
        &self,
        chat: &Arc<Chat>,
        conn: u64,
        command: &str,
        model: String,
        mode: String,
        effort: String,
        resume: Option<Resume>,
        rewind_at: Option<String>,
    ) -> bool {
        if !is_current(chat, conn) {
            return false;
        }
        match self
            .start_proc(
                chat,
                Some(conn),
                command,
                model,
                mode,
                effort,
                resume,
                rewind_at,
                false,
            )
            .await
        {
            Ok(Start::Spawned(_)) => true,
            Ok(Start::NotStarted(_)) => false,
            Err(failure) => {
                failure.tell(&mut chat.state.lock().unwrap());
                false
            }
        }
    }

    /// Starts the conversation's process, whoever asks (the connection's
    /// `start`, or `start_and_send`). `exclusive`: a process that already
    /// runs is not stopped but refused (409 `running`), checked together with
    /// taking the slot.
    #[allow(clippy::too_many_arguments)]
    async fn start_proc(
        &self,
        chat: &Arc<Chat>,
        conn: Option<u64>,
        command: &str,
        model: String,
        mode: String,
        effort: String,
        resume: Option<Resume>,
        rewind_at: Option<String>,
        exclusive: bool,
    ) -> Result<Start, Failure> {
        if !claude_chat::valid_model(&model) {
            return Err(Failure::invalid("Unknown model."));
        }
        if !claude_chat::valid_mode(&mode) {
            return Err(Failure::invalid("Unknown mode."));
        }
        if !claude_chat::valid_effort(&effort) {
            return Err(Failure::invalid("Unknown effort."));
        }
        if let Some(resume) = &resume
            && !claude_chat::valid_session_id(&resume.session_id)
        {
            return Err(Failure::invalid("Not a session id."));
        }
        // A scheduled run's conversation is not started over (docs/design.md §77).
        if chat.state.lock().unwrap().unattended.is_some() {
            return Err(scheduled_running());
        }
        // A bot's folder is made ready (or the start is refused) before anything of the chat
        // changes (docs/design.md §76).
        self.prepare_owner(chat.owner).await?;
        // A session another Claude Code process has open must not get a
        // second one on the same transcript (docs/design.md §47).
        if let (Some(resume), Some(home)) = (&resume, &self.home)
            && !resume.fork
        {
            let home = home.clone();
            let own = self.own_pids();
            let id = resume.session_id.clone();
            let running = tokio::task::spawn_blocking(move || {
                claude_chat::running_session_ids(&home, &pid_alive, &own).contains(&id)
            })
            .await
            .unwrap_or(false);
            if running {
                return Err(Failure {
                    status: 409,
                    code: "session_running",
                    message:
                        "Another Claude Code process is running this session; continue it as a branch."
                            .to_string(),
                });
            }
        }

        // Only one chat may have a conversation (the transcripts would mix):
        // continuing one that another chat of the session has is refused;
        // branching it is not (docs/design.md §59). The check and the row's
        // write are one step.
        if let Some(resume) = resume.as_ref().filter(|r| !r.fork) {
            if conn.is_some_and(|conn| !is_current(chat, conn)) {
                return Ok(Start::NotStarted(None));
            }
            if !self.claim_conversation(chat, &resume.session_id) {
                return Err(Failure::new(
                    409,
                    "conversation_in_other_chat",
                    "Another session of this worktree has this conversation; continue it as a branch.",
                ));
            }
        }
        // Until the conversation is the chat's own (below), giving up puts the
        // row back.
        let mut claim_guard = ClaimGuard {
            chat: Arc::clone(chat),
            armed: resume.as_ref().is_some_and(|r| !r.fork),
            // Every start takes a number, so an older claim cannot undo what
            // a later start (of any kind) did to the row.
            number: chat.claims.fetch_add(1, Ordering::SeqCst) + 1,
        };

        // The old conversation goes; this is a new one. Only the current
        // connection may stop it (checked and taken under one lock), and what
        // happened while the old process ended is checked again below: a
        // newer `start` or a stop wins. Meanwhile `replacing` makes
        // `rewind_files` (and so `rewind`) refuse with `busy`, as when
        // starting (docs/design.md §61 "重なり"). `start_and_send` (`conn`
        // is `None`, `exclusive`) takes nothing: it refuses while anything is
        // there, below.
        let (taken, after_take) = {
            let mut state = chat.state.lock().unwrap();
            if state.unattended.is_some() {
                return Err(scheduled_running());
            }
            if let Some(conn) = conn
                && !state.sub.as_ref().is_some_and(|sub| sub.id == conn)
            {
                return Ok(Start::NotStarted(None));
            }
            if exclusive {
                (None, state.generation)
            } else {
                let (taken, _) = Self::take_proc_locked(chat, &mut state, None);
                state.replacing = true;
                // Whoever waits for this process's `init` is replaced now.
                state.end_init_waits(|| WaitEnd::Replaced);
                (taken, state.generation)
            }
        };
        // Takes `replacing` back if this future is dropped during the wait.
        // (Not for `exclusive`, which set nothing: its guard would clear the
        // flag of the `start` it was refused for.)
        let _replacing = (!exclusive).then(|| Replacing {
            chat: Arc::clone(chat),
            generation: after_take,
        });
        let stopped_one = taken.is_some();
        if let Some(proc) = taken {
            reap(proc, self.stop_grace).await;
        }
        // A process stopped before (an account error: its `exited` is told
        // at once, `stopping` counts until it has ended) must be gone before
        // the new one resumes the same session id (docs/design.md §47). Only
        // these are waited for: a process this or an overtaken `start` took
        // is the business of that `start`.
        if !exclusive {
            loop {
                // Enabled before the check, so an end in between is not lost.
                let notified = chat.stops_done.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if chat.state.lock().unwrap().stopping == 0 {
                    break;
                }
                notified.await;
            }
        }
        let (generation, resume_at) = {
            let mut state = chat.state.lock().unwrap();
            if state.stopped {
                return Ok(Start::NotStarted(None));
            }
            // The check and taking the slot are one step. Anything counts: a
            // process, a start (also one waiting for the old process to end,
            // `replacing`) and a rewind.
            if exclusive
                && (chat_running(&state)
                    || state.replacing
                    || state.stopping > 0
                    || state.proc.is_some()
                    || state.rewinding)
            {
                return Err(running());
            }
            // Still ours (a stop or another `start` that took `replacing` over
            // has moved the generation on, and cleared it itself).
            if state.generation == after_take {
                state.replacing = false;
            }
            let current =
                conn.is_none_or(|conn| state.sub.as_ref().is_some_and(|sub| sub.id == conn));
            if !current || state.generation != after_take {
                // Overtaken. Whoever overtook it told its own state; only a
                // connection that replaced this one with nothing else
                // happening must be told that the process it may have been
                // shown has gone.
                if !current && state.generation == after_take && stopped_one {
                    state.emit(
                        &ServerEvent::Exited {
                            code: None,
                            reason: "stopped".to_string(),
                        },
                        true,
                    );
                }
                // A close came while this `start` was replacing (§59) and left
                // the ending to it. Overtaken by another connection with
                // nothing else moving the generation, nobody else would end
                // the conversation: the old one would stay in the state, be
                // replayed to the new connection, and a resume's `ClaimGuard`
                // would write its session id back to the row. If the
                // generation moved, whoever moved it has the say. The
                // `exited` above stays: it tells that the process shown has
                // ended, which the REST close (only `forgotten`, §47) never
                // had to say as no process of this connection was shown.
                let end = !current && state.generation == after_take && state.end_pending;
                if end {
                    state.forget_conversation();
                    state.emit(&ServerEvent::Forgotten, false);
                    drop(state);
                    chat.flush();
                }
                return Ok(Start::NotStarted(None));
            }
            state.generation += 1;
            // The `start_and_send` that waited for the process now replaced.
            state.end_init_waits(|| WaitEnd::Replaced);
            // The same conversation goes on (a resume that is not a branch, of the id the chat has; a
            // rewind's restart too): a bot's worker request goes on too (docs/design.md §80), and
            // the runs' ends are carried across the reset, as `started` has no other way to give them
            // back (§77).
            let same_conversation = resume.as_ref().is_some_and(|r| {
                !r.fork && state.session_id.as_deref() == Some(r.session_id.as_str())
            });
            // A conversation of its own replaces the old one, which a bot's worker may have been
            // (§80): a start that takes the chat over (the web's) tells the bot it stopped; one
            // that finds the chat idle (the REST start) just drops the request.
            if !same_conversation {
                if exclusive {
                    state.drop_worker();
                } else {
                    state.end_worker(WorkerEnd::Stopped, None);
                }
            }
            // The last message goes with the ends: when the history cannot be read there is no
            // `history` to say it again, and a run that then fails before sending would go
            // first. A `history` that does come overwrites it.
            let (carried, last_user) = if same_conversation {
                (
                    std::mem::take(&mut state.run_ends),
                    state.last_user_uuid.take(),
                )
            } else {
                (VecDeque::new(), None)
            };
            state.reset();
            state.run_ends = carried;
            state.last_user_uuid = last_user;
            // A rewound conversation resumes at its rewind point; any other
            // start (another conversation, a new one, a branch) drops it.
            // A rewind names its point itself, now that the start is sure.
            if let (Some(r), Some(parent_uuid)) = (&resume, rewind_at) {
                state.rewind_to = Some(RewindTo {
                    session_id: r.session_id.clone(),
                    parent_uuid,
                });
            }
            let resume_at = match (&resume, state.rewind_to.take()) {
                (Some(r), Some(to)) if !r.fork && to.session_id == r.session_id => {
                    let at = to.parent_uuid.clone();
                    state.rewind_to = Some(to);
                    Some(at)
                }
                _ => None,
            };
            state.model = Some(model.clone());
            state.chosen_model = Some(model.clone());
            state.mode = Some(mode.clone());
            state.effort = Some(effort.clone());
            // The models are asked after this process's first `init`; an
            // alias it was started with is learned from it.
            state.first_init = true;
            state.started_alias = ModelsHub::is_alias(&model).then(|| model.clone());
            // A resumed (not branched) session is known by its id at once; a
            // branch gets a new one at `init`.
            if let Some(resume) = resume.as_ref().filter(|r| !r.fork) {
                // The row was claimed above; a process of the old conversation
                // that says `init` meanwhile must not overwrite it.
                state.session_id = Some(resume.session_id.clone());
                state
                    .saves
                    .push(Save::SessionId(Some(resume.session_id.clone())));
                claim_guard.armed = false;
            } else {
                // A new conversation or a branch has none until `init`.
                state.saves.push(Save::SessionId(None));
            }
            // The chat's name is the conversation's (set below once its
            // transcript is read); a new conversation has none yet.
            state.title_empty = true;
            state.clear_title_wait();
            state.saves.push(Save::Title(None));
            state.starting = true;
            if resume.is_some() {
                state.last_total_cost = None;
            }
            // The mark between the old conversation and the new one.
            let ends = state.run_ends.iter().cloned().collect();
            state.emit(
                &ServerEvent::Started {
                    resume: resume.clone(),
                    ends,
                },
                true,
            );
            // `claude` does not report the effort, and reports the model and
            // the mode only in `init`, which comes after the first message: a
            // connection that did not send this `start` (the REST start, a
            // resume) would show the earlier conversation's until then. So
            // the three are sent here. Not kept: `replayed` has them. The
            // model comes before the effort: the web decides from the model
            // whether there is an effort and which levels. (The hold-back of
            // a `mode` for a waiting `set_permission_mode` is in the
            // handling of `claude`'s events, not in `emit`.)
            state.emit(
                &ServerEvent::Model {
                    model: model.clone(),
                },
                false,
            );
            state.emit(&ServerEvent::Mode { mode: mode.clone() }, false);
            state.emit(
                &ServerEvent::Effort {
                    effort: effort.clone(),
                },
                false,
            );
            (state.generation, resume_at)
        };
        chat.flush();

        if let (Some(resume), Some(home)) = (&resume, &self.home) {
            let (home, cwd, id) = (home.clone(), chat.cwd.clone(), resume.session_id.clone());
            let at = resume_at.clone();
            let (history, first_prompt) = tokio::task::spawn_blocking(move || {
                claude_chat::read_history_and_prompt(&home, &cwd, &id, at.as_deref())
            })
            .await
            .unwrap_or((None, None));
            let mut state = chat.state.lock().unwrap();
            if state.generation != generation {
                return Ok(Start::NotStarted(None));
            }
            // A conversation with no prompt yet is named by the next `send`.
            let title = first_prompt.filter(|t| !t.is_empty());
            state.title_empty = title.is_none();
            state.clear_title_wait();
            state.saves.push(Save::Title(title));
            match history {
                Some(events) => state.emit(
                    &ServerEvent::History {
                        events: fit_history(events),
                    },
                    true,
                ),
                None => state.emit(&ServerEvent::HistoryUnavailable, true),
            }
            drop(state);
            chat.flush();
        }

        let args = chat_args(
            chat.owner,
            &model,
            &mode,
            &effort,
            resume.as_ref(),
            resume_at.as_deref(),
        );
        let spawned = self.spawn_for(chat, PipeKind::Chat, command, &args).await;
        let mut state = chat.state.lock().unwrap();
        if state.generation != generation || state.stopped {
            // Replaced or stopped meanwhile: this one is not wanted. It is
            // still ours until it has ended. Nothing was sent to it, so it is
            // killed at once instead of waiting out the grace period.
            if let Ok(spawned) = spawned {
                self.discard_spawned(chat, spawned);
            }
            return Ok(Start::NotStarted(None));
        }
        state.starting = false;
        match spawned {
            Err(reason) => {
                state.emit(
                    &ServerEvent::Exited {
                        code: None,
                        reason: reason.clone(),
                    },
                    true,
                );
                Ok(Start::NotStarted(Some(reason)))
            }
            Ok(spawned) => {
                state.proc = Some(spawned.run(chat, generation, self.stop_grace));
                // The note the host keeps with the process (docs/design.md §101).
                drop(state);
                chat.flush();
                Ok(Start::Spawned(generation))
            }
        }
    }

    /// Begins a new conversation in `owner`'s chat (as the connection's
    /// `start` does, without resuming) and sends `text` as its first message,
    /// then waits for `init` (docs/design.md §65). The chat's events are kept
    /// as with a connection, and told to the one that is attached, if any.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn start_and_send(
        &self,
        owner: impl Into<ChatOwner>,
        chat_id: ChatId,
        cwd: &Path,
        command: &str,
        text: String,
        model: String,
        mode: String,
        effort: String,
    ) -> Result<Started, Failure> {
        let owner = owner.into();
        self.start_and_send_in(
            owner, chat_id, cwd, command, text, model, mode, effort, None, None,
        )
        .await
    }

    /// [`start_and_send`](Self::start_and_send) for a worker a bot asked for (docs/design.md
    /// §80): the chat is armed with `worker` (over any request the chat had) in the same step
    /// that sends `text`, so that a worker that stops at once is not missed. A start that fails
    /// before the message was sent arms nothing.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn start_and_send_worker(
        &self,
        owner: impl Into<ChatOwner>,
        chat_id: ChatId,
        cwd: &Path,
        command: &str,
        text: String,
        model: String,
        mode: String,
        effort: String,
        worker: NewWorker,
    ) -> Result<Started, Failure> {
        let owner = owner.into();
        self.start_and_send_in(
            owner,
            chat_id,
            cwd,
            command,
            text,
            model,
            mode,
            effort,
            None,
            Some(worker),
        )
        .await
    }

    /// Continues the conversation `claude_session_id` in `owner`'s chat
    /// (not as a branch) and sends `text` as the user's message, then waits
    /// for `init`: what the connection's `start` with `resume` does, without
    /// a connection (docs/design.md §67). The history is read and the
    /// conversation claimed for the chat by [`Self::start_proc`], as for the
    /// connection, so a page that attaches later sees the earlier
    /// conversation and `text` after it. Refused with `session_running` when
    /// another Claude Code process has the conversation open (§47), and with
    /// `conversation_gone` / `transcript_missing` (no process is started) when
    /// the conversation is another worktree's or not a session id / its
    /// transcript is found nowhere (§67).
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn resume_and_send(
        &self,
        owner: impl Into<ChatOwner>,
        chat_id: ChatId,
        cwd: &Path,
        command: &str,
        claude_session_id: String,
        text: String,
        model: String,
        mode: String,
        effort: String,
    ) -> Result<Started, Failure> {
        let owner = owner.into();
        let resume = Resume {
            session_id: claude_session_id,
            fork: false,
        };
        self.start_and_send_in(
            owner,
            chat_id,
            cwd,
            command,
            text,
            model,
            mode,
            effort,
            Some(resume),
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn start_and_send_in(
        &self,
        owner: ChatOwner,
        chat_id: ChatId,
        cwd: &Path,
        command: &str,
        text: String,
        model: String,
        mode: String,
        effort: String,
        resume: Option<Resume>,
        worker: Option<NewWorker>,
    ) -> Result<Started, Failure> {
        if text.trim().is_empty() {
            return Err(Failure::new(400, "prompt_empty", "The prompt is empty."));
        }
        if text.len() > MAX_PROMPT_BYTES {
            return Err(Failure::new(
                400,
                "prompt_too_large",
                "The prompt is larger than 256 KiB.",
            ));
        }
        if !claude_chat::valid_model(&model) {
            return Err(Failure::invalid("Unknown model."));
        }
        if !claude_chat::valid_mode(&mode) {
            return Err(Failure::invalid("Unknown mode."));
        }
        if !claude_chat::valid_effort(&effort) {
            return Err(Failure::invalid("Unknown effort."));
        }
        let gone = |e: &anyhow::Error| Failure::new(409, "session_gone", &e.to_string());
        // A resume may be refused below (`session_running`, `conversation_in_other_chat`), and
        // the chat made here stays in the hub: it must hold the conversation its row has, as an
        // attach would make it, so a page that attaches later does not see an empty chat.
        let restore = if resume.is_some() {
            self.restore_for(owner, chat_id, cwd)
                .await
                .map_err(|e| gone(&e))?
        } else {
            None
        };
        // Nothing to resume, and no process starts (the chat is made from this Restore and its
        // saves are written): a conversation that is another worktree's or not a session id
        // has its row emptied as an attach does; one whose transcript is found nowhere keeps
        // its row and the chat is `history_unavailable` (docs/design.md §59, §67).
        let nothing_to_resume = restore.as_ref().is_some_and(|r| r.clear_row);
        let transcript_missing = restore.as_ref().is_some_and(|r| r.transcript_missing);
        let chat = self
            .with_chat(owner, chat_id, cwd, restore, |chat, _| Arc::clone(chat))
            .map_err(|e| gone(&e))?;
        if nothing_to_resume {
            chat.flush();
            return Err(Failure::new(
                409,
                "conversation_gone",
                "The conversation is another worktree's or not a session id.",
            ));
        }
        if transcript_missing {
            chat.flush();
            return Err(Failure::new(
                409,
                "transcript_missing",
                "The conversation has no transcript.",
            ));
        }
        let generation = match self
            .start_proc(
                &chat, None, command, model, mode, effort, resume, None, true,
            )
            .await?
        {
            Start::Spawned(generation) => generation,
            Start::NotStarted(Some(reason)) => {
                return Err(Failure::new(502, "claude_exited", &reason));
            }
            Start::NotStarted(None) => {
                return Err(if chat.state.lock().unwrap().stopped {
                    session_gone(chat.owner)
                } else {
                    replaced()
                });
            }
        };

        let uuid = uuid::Uuid::new_v4().to_string();
        let line = input::user_message(&text, &uuid, Vec::new());
        let html = serpiff_core::suggestions::render::render_chat(&text).html;
        let (tx, rx) = oneshot::channel();
        {
            let mut state = chat.state.lock().unwrap();
            if state.stopped {
                return Err(session_gone(chat.owner));
            }
            if state.generation != generation {
                return Err(replaced());
            }
            if state.proc.is_none() {
                // It ended already; `exited` was told.
                let reason = state
                    .events
                    .back()
                    .and_then(|kept| serde_json::from_str::<Value>(&kept.json).ok())
                    .filter(|v| v["type"] == "exited")
                    .and_then(|v| v["reason"].as_str().map(str::to_string))
                    .unwrap_or_default();
                return Err(exited(&reason));
            }
            // Armed before the message goes: what happens to the worker after it is noted after
            // this (docs/design.md §80).
            if let Some(worker) = worker {
                state.worker = Some(worker.bot_id);
                state.worker_from_row = false;
                state.saves.push(Save::WorkerArm(worker));
            }
            let _ = deliver(&mut state, Ok((text, uuid, Vec::new(), line, html)));
            // `init` may already have come (it is not the real `claude`'s way:
            // that waits for the message).
            if let Some(started) = state.started() {
                drop(state);
                chat.flush();
                return Ok(started);
            }
            state.init_waiters.retain(|w| !w.tx.is_closed());
            state.init_waiters.push(InitWaiter { generation, tx });
        }
        chat.flush();
        match tokio::time::timeout(self.init_timeout, rx).await {
            Ok(Ok(Ok(started))) => Ok(started),
            Ok(Ok(Err(WaitEnd::Exited(reason)))) => Err(exited(&reason)),
            Ok(Ok(Err(WaitEnd::Replaced))) => Err(replaced()),
            Ok(Ok(Err(WaitEnd::Gone))) | Ok(Err(_)) => Err(session_gone(chat.owner)),
            Err(_) => Err(Failure::new(
                504,
                "claude_timeout",
                "claude did not start in time; it keeps running.",
            )),
        }
    }

    /// Whether another Claude Code process has session `id` open (§47).
    async fn open_elsewhere(&self, id: &str) -> bool {
        let Some(home) = self.home.clone() else {
            return false;
        };
        let own = self.own_pids();
        let id = id.to_string();
        tokio::task::spawn_blocking(move || {
            claude_chat::running_session_ids(&home, &pid_alive, &own).contains(&id)
        })
        .await
        .unwrap_or(false)
    }

    /// Sends `rewind_files` for the user message `id` to the process of
    /// `chat` and waits for the body of its answer. When there is no process,
    /// one is started with `--resume` for this alone (it says nothing to the
    /// web, and the caller stops it with `stop_rewind_proc` once it has told
    /// the answer, so the web sees a conversation that does not run: it
    /// starts one itself to go on, docs/design.md §61); `started` gets its
    /// generation. A real rewind (not `dry_run`) is also noted in
    /// `late_rewinds` (with `files_changed`, the dry run's count), so an
    /// answer after the wait ended is still told (docs/design.md §61).
    async fn rewind_files(
        &self,
        chat: &Arc<Chat>,
        command: &str,
        id: &str,
        dry_run: bool,
        files_changed: usize,
        started: &mut Option<u64>,
    ) -> Result<Value, Failure> {
        // A process started for this must not share the session with another
        // Claude Code process (docs/design.md §47), as `start` checks.
        let to_resume = {
            let state = chat.state.lock().unwrap();
            if state.proc.is_none() {
                state.session_id.clone()
            } else {
                None
            }
        };
        if let Some(id) = &to_resume
            && self.open_elsewhere(id).await
        {
            return Err(session_running());
        }
        // A bot's folder is made ready before the state is locked (docs/design.md §76); what
        // is read from the state below is read after it.
        if to_resume.is_some() {
            self.prepare_owner(chat.owner).await?;
        }
        // A process for this alone is started outside the lock (the host is asked, and the
        // answer awaited), so what the lock saw is looked at again after it.
        let mut spawned = None;
        let mut seen_generation = None;
        let mut start_guard = None;
        let (request_id, mut rx) = loop {
            match self.rewind_step(
                chat,
                id,
                dry_run,
                files_changed,
                started,
                &mut spawned,
                &mut seen_generation,
            )? {
                RewindStep::Ready(request_id, rx) => break (request_id, rx),
                // Not being `working`, nothing else of the chat starts while this waits for
                // the host, but a stop or a start may come: the state is checked again with
                // the process in hand.
                RewindStep::Spawn { args, generation } => {
                    start_guard = Some(RewindStartGuard(Arc::clone(chat)));
                    seen_generation = Some(generation);
                    spawned = Some(
                        self.spawn_for(chat, PipeKind::Rewind, command, &args)
                            .await
                            .map_err(|reason| Failure {
                                status: 500,
                                code: "spawn_failed",
                                message: reason,
                            })?,
                    );
                }
            }
        };
        drop(start_guard);
        // `&mut rx`: the receiver must outlive the timeout (see below).
        let answer = match tokio::time::timeout(self.rewind_timeout, &mut rx).await {
            Ok(answer) => answer.map_err(|_| ()),
            Err(_) => {
                // The answer may have come between the timeout firing and
                // this lock: the reader then found the sender still in
                // `pending_rewinds`, sent into `rx` and dropped the late
                // entry. So the value is taken from `rx`, not lost.
                let removed = chat
                    .state
                    .lock()
                    .unwrap()
                    .pending_rewinds
                    .remove(&request_id);
                match (removed, rx.try_recv()) {
                    (_, Ok(answer)) => Ok(answer),
                    (None, Err(oneshot::error::TryRecvError::Closed)) => Err(()),
                    // Timed out. (A late answer that comes before the web is
                    // told of the error may be told first: the window is
                    // microseconds and the harm small.)
                    _ => {
                        return Err(Failure {
                            status: 500,
                            code: "rewind_timeout",
                            message: "claude did not answer the rewind in time.".to_string(),
                        });
                    }
                }
            }
        };
        match answer {
            Ok(Ok(body)) => Ok(body),
            Ok(Err(message)) => Err(Failure {
                status: 409,
                code: "cannot_rewind_files",
                message,
            }),
            Err(_) => Err(Failure {
                status: 409,
                code: "not_running",
                message: "The conversation stopped before the files were rewound.".to_string(),
            }),
        }
    }

    /// One look at the chat for [`rewind_files`](Self::rewind_files), under its lock: the
    /// request is written to the process (the answer is waited for by the caller), or a process
    /// has to be started first (`spawned` is then the one that was, and `seen_generation` the
    /// generation the chat had when it was asked for).
    #[allow(clippy::too_many_arguments)]
    fn rewind_step(
        &self,
        chat: &Arc<Chat>,
        id: &str,
        dry_run: bool,
        files_changed: usize,
        started: &mut Option<u64>,
        spawned: &mut Option<Spawned>,
        seen_generation: &mut Option<u64>,
    ) -> Result<RewindStep, Failure> {
        let mut state = chat.state.lock().unwrap();
        // Another request awaiting its answer: the first to end stops the
        // process started for it and the other's answer would be lost.
        let refusal = if state.working() || !state.pending_rewinds.is_empty() {
            Some(busy())
        } else if state.proc.is_none() && state.stopped {
            Some(not_running())
        } else {
            None
        };
        if let Some(refusal) = refusal {
            if let Some(spawned) = spawned.take() {
                self.discard_spawned(chat, spawned);
            }
            return Err(refusal);
        }
        if state.proc.is_none() {
            let Some(spawned) = spawned.take() else {
                // Another request is starting the process for a rewind.
                if state.rewind_starting {
                    return Err(busy());
                }
                let (Some(session_id), Some(model), Some(mode)) = (
                    state.session_id.clone(),
                    state.chosen_model.clone().or_else(|| state.model.clone()),
                    state.mode.clone(),
                ) else {
                    return Err(not_running());
                };
                let effort = state.effort_or_default();
                let resume = Resume {
                    session_id: session_id.clone(),
                    fork: false,
                };
                let at = state
                    .rewind_to
                    .as_ref()
                    .filter(|to| to.session_id == session_id)
                    .map(|to| to.parent_uuid.clone());
                let args = chat_args(
                    chat.owner,
                    &model,
                    &mode,
                    &effort,
                    Some(&resume),
                    at.as_deref(),
                );
                state.rewind_starting = true;
                return Ok(RewindStep::Spawn {
                    args,
                    generation: state.generation,
                });
            };
            // Something moved the chat on while the process was being started (a stop, a
            // start, another rewind, a process of its own): this one is not wanted.
            if Some(state.generation) != *seen_generation {
                self.discard_spawned(chat, spawned);
                return Err(busy());
            }
            state.generation += 1;
            // The total of a resumed process continues the earlier one's.
            state.last_total_cost = None;
            let generation = state.generation;
            state.proc = Some(spawned.run(chat, generation, self.stop_grace));
            state.rewind_proc = true;
            *started = Some(generation);
        } else if let Some(spawned) = spawned.take() {
            // A process of its own came meanwhile: the request goes to it.
            self.discard_spawned(chat, spawned);
        }
        let request_id = state.request_id();
        let (tx, rx) = oneshot::channel();
        state.pending_rewinds.insert(request_id.clone(), tx);
        if !dry_run {
            let generation = state.generation;
            state.late_rewinds.insert(
                request_id.clone(),
                LateRewind {
                    generation,
                    user_message_id: id.to_string(),
                    files_changed,
                },
            );
        }
        if !state.write(input::rewind_files(&request_id, id, dry_run)) {
            state.pending_rewinds.remove(&request_id);
            state.late_rewinds.remove(&request_id);
            return Err(not_running());
        }
        Ok(RewindStep::Ready(request_id, rx))
    }

    /// `files` as the web is told it: paths relative to the worktree.
    fn rewind_files_of(chat: &Chat, body: &Value) -> RewindFiles {
        Self::rewind_files_at(&chat.cwd, body)
    }

    fn rewind_files_at(cwd: &Path, body: &Value) -> RewindFiles {
        let real = cwd.canonicalize().ok();
        let mut roots: Vec<&Path> = vec![cwd];
        if let Some(real) = &real {
            roots.push(real.as_path());
        }
        RewindFiles::from_answer(body, &roots)
    }

    /// `agent_history` (docs/design.md §71): a sub-agent's conversation, from
    /// its transcript, to the connection that asked. Not kept.
    async fn agent_history(
        &self,
        chat: &Arc<Chat>,
        conn: u64,
        agent_id: Option<String>,
        tool_use_id: Option<String>,
    ) {
        if !is_current(chat, conn) {
            return;
        }
        // The id becomes a file name: `read_agent_history` lets nothing but an
        // id through (and reads no path for another), so it is as unavailable
        // as a sub-agent without a transcript: an `error` would leave the web
        // waiting, or be taken for the refusal of a `start`.
        let session_id = chat.state.lock().unwrap().session_id.clone();
        let found = match (&self.home, session_id.clone()) {
            (Some(home), Some(session_id)) => {
                let (home, cwd) = (home.clone(), chat.cwd.clone());
                let (agent_id, tool_use_id) = (agent_id.clone(), tool_use_id.clone());
                tokio::task::spawn_blocking(move || {
                    claude_chat::read_agent_history(
                        &home,
                        &cwd,
                        &session_id,
                        agent_id.as_deref(),
                        tool_use_id.as_deref(),
                    )
                })
                .await
                .ok()
                .flatten()
            }
            _ => None,
        };
        with_conn(chat, conn, |state| {
            // The conversation moved on to another session
            // while the file was read: this is not its sub-agent's.
            if state.session_id != session_id {
                return;
            }
            match found {
                Some(history) => state.emit(
                    &ServerEvent::AgentHistory {
                        agent_id: history.agent_id,
                        tool_use_id: history.tool_use_id,
                        events: fit_agent_history(history.events),
                        description: history.description,
                        subagent_type: history.subagent_type,
                    },
                    false,
                ),
                None => state.emit(
                    &ServerEvent::AgentHistoryUnavailable {
                        tool_use_id,
                        agent_id,
                    },
                    false,
                ),
            }
        });
    }

    /// `rewind_preview` (docs/design.md §61): what rewinding the code to
    /// before the message would change.
    async fn rewind_preview(&self, chat: &Arc<Chat>, conn: u64, command: &str, id: &str) {
        if !is_current(chat, conn) {
            return;
        }
        // A process started for the preview while a `rewind` restarts the
        // conversation would make that `start` give up. This check has its
        // own lock, so a `rewind` can begin just after it; what covers that
        // gap is `working()` (`replacing`, from the `start`'s take of the
        // old process) and `pending_rewinds`, which `rewind_files` refuses.
        if chat.state.lock().unwrap().rewinding {
            with_conn(chat, conn, |state| busy().tell(state));
            return;
        }
        let mut started = None;
        let result = if claude_chat::valid_uuid(id) {
            self.rewind_files(chat, command, id, true, 0, &mut started)
                .await
        } else {
            Err(Failure::invalid("Not a message id."))
        };
        // The answer first: stopping a process started for it takes a moment.
        with_conn(chat, conn, |state| match result {
            Ok(body) => state.emit(
                &ServerEvent::RewindPreview {
                    user_message_id: id.to_string(),
                    files: Self::rewind_files_of(chat, &body),
                },
                false,
            ),
            Err(failure) => failure.tell(state),
        });
        if let Some(generation) = started {
            self.stop_rewind_proc(chat, generation);
        }
    }

    /// `rewind` (docs/design.md §61): the code first, then the conversation.
    async fn rewind(
        &self,
        chat: &Arc<Chat>,
        conn: u64,
        command: &str,
        id: &str,
        conversation: bool,
        files: bool,
    ) {
        if !is_current(chat, conn) {
            return;
        }
        // Held until `rewound` or the failure is told (§61).
        let Some(_rewinding) = RewindingGuard::try_new(chat) else {
            with_conn(chat, conn, |state| busy().tell(state));
            return;
        };
        if let Err(failure) = self
            .do_rewind(chat, conn, command, id, conversation, files)
            .await
        {
            with_conn(chat, conn, |state| failure.tell(state));
        }
    }

    /// The code half of a rewind: a dry run (it counts the files, which the
    /// answer of the real one does not, and finds out first whether `claude`
    /// can do it at all), then the real one. How many files changed.
    async fn rewind_code(
        &self,
        chat: &Arc<Chat>,
        command: &str,
        id: &str,
        started: &mut Option<u64>,
    ) -> Result<usize, Failure> {
        let preview = Self::rewind_files_of(
            chat,
            &self
                .rewind_files(chat, command, id, true, 0, started)
                .await?,
        );
        let cannot = |error: Option<String>| Failure {
            status: 409,
            code: "cannot_rewind_files",
            message: error.unwrap_or_else(|| "claude cannot rewind the files.".to_string()),
        };
        if !preview.can_rewind {
            return Err(cannot(preview.error));
        }
        let done = Self::rewind_files_of(
            chat,
            &self
                .rewind_files(chat, command, id, false, preview.changed.len(), started)
                .await?,
        );
        if !done.can_rewind {
            return Err(cannot(done.error));
        }
        Ok(preview.changed.len())
    }

    async fn do_rewind(
        &self,
        chat: &Arc<Chat>,
        conn: u64,
        command: &str,
        id: &str,
        conversation: bool,
        files: bool,
    ) -> Result<(), Failure> {
        if !claude_chat::valid_uuid(id) {
            return Err(Failure::invalid("Not a message id."));
        }
        if !conversation && !files {
            return Err(Failure::invalid("Nothing to rewind."));
        }
        let (session_id, model, mode, effort, at) = {
            let state = chat.state.lock().unwrap();
            if state.working() {
                return Err(busy());
            }
            let (Some(session_id), Some(model), Some(mode)) = (
                state.session_id.clone(),
                state.chosen_model.clone().or_else(|| state.model.clone()),
                state.mode.clone(),
            ) else {
                return Err(not_running());
            };
            let at = state
                .rewind_to
                .as_ref()
                .filter(|to| to.session_id == session_id)
                .map(|to| to.parent_uuid.clone());
            (session_id, model, mode, state.effort_or_default(), at)
        };

        // The message must be in the transcript, before anything is changed.
        let not_found = || Failure {
            status: 404,
            code: "message_not_found",
            message: "That message is not in the conversation.".to_string(),
        };
        let Some(home) = self.home.clone() else {
            return Err(not_found());
        };
        let message = {
            let (cwd, session_id, id) = (chat.cwd.clone(), session_id.clone(), id.to_string());
            tokio::task::spawn_blocking(move || {
                claude_chat::find_user_message(&home, &cwd, &session_id, &id, at.as_deref())
            })
            .await
            .ok()
            .flatten()
        }
        .ok_or_else(not_found)?;

        // A conversation rewind restarts on the session: refuse before
        // anything is changed when that cannot be done.
        let restarts = conversation && message.parent_uuid.is_some() && !message.first;
        if restarts && self.open_elsewhere(&session_id).await {
            return Err(session_running());
        }

        // A process started for the code is stopped once the answer is told
        // (a conversation rewind stops it by starting its own).
        let mut started = None;
        let mut files_changed = 0;
        if files {
            match self.rewind_code(chat, command, id, &mut started).await {
                Ok(n) => files_changed = n,
                Err(failure) => {
                    with_conn(chat, conn, |state| failure.tell(state));
                    if let Some(generation) = started {
                        self.stop_rewind_proc(chat, generation);
                    }
                    return Ok(());
                }
            }
        }

        let mut text = None;
        if conversation {
            // The first message: a new conversation; the old one stays as it
            // was.
            let parent = message.parent_uuid.clone().filter(|_| !message.first);
            let resume = parent.as_ref().map(|_| Resume {
                session_id: session_id.clone(),
                fork: false,
            });
            // `start` sets the rewind point once it is sure to start, and
            // tells why when it did not. It gives up silently only when
            // another connection replaced this one (the one that replaced it
            // tells its own state). The files may have been restored by then:
            // that is told.
            if !self
                .start(chat, conn, command, model, mode, effort, resume, parent)
                .await
            {
                if files {
                    tell_rewound(chat, conn, id, None, files_changed, true);
                }
                // A refusal before `start` stopped the old process.
                if let Some(generation) = started {
                    self.stop_rewind_proc(chat, generation);
                }
                return Ok(());
            }
            text = Some(message.text);
        }
        tell_rewound(chat, conn, id, text, files_changed, files);
        if let Some(generation) = started {
            self.stop_rewind_proc(chat, generation);
        }
        Ok(())
    }

    /// Stops the process of `chat`, if any: its stdin is closed and, if it
    /// has not ended after the grace period, it is killed with its process
    /// group. Whatever it still says is ignored, but the late answer of a real
    /// `rewind_files` (docs/design.md §61). Whether there was one, or a
    /// `start` that had not spawned it yet (`starting`): either way something
    /// ran that the web was told is running, so the caller tells it `exited`
    /// (docs/design.md §47).
    async fn stop_process(&self, chat: &Chat) -> bool {
        self.stop_process_if(chat, None).await
    }

    /// [`stop_process`](Self::stop_process), only if the chat is still at
    /// `generation` (nothing has started another process since); checked and
    /// done under one lock.
    async fn stop_process_if(&self, chat: &Chat, only: Option<u64>) -> bool {
        let (proc, was_starting) = Self::take_proc(chat, only);
        let Some(proc) = proc else {
            return was_starting;
        };
        reap(proc, self.stop_grace).await;
        true
    }

    /// Stops the process `rewind_files` started (of `generation`) without
    /// waiting for it to end: what the web is told next must not wait for a
    /// process that is slow to go (docs/design.md §61). Everything but the
    /// wait is done before this returns.
    fn stop_rewind_proc(&self, chat: &Chat, generation: u64) {
        if let (Some(proc), _) = Self::take_proc(chat, Some(generation)) {
            let grace = self.stop_grace;
            tokio::spawn(reap(proc, grace));
        }
    }

    /// The bookkeeping of a stop, under one lock: the process (when there is
    /// one, and when the chat is still at `only`) is taken, the generation
    /// moves on so nothing it still says counts (but the late answer of a real
    /// `rewind_files`, docs/design.md §61), and what waited on it ends. Also
    /// whether a `start` was cancelled before its spawn (`starting`).
    fn take_proc(chat: &Chat, only: Option<u64>) -> (Option<Proc>, bool) {
        let mut state = chat.state.lock().unwrap();
        Self::take_proc_locked(chat, &mut state, only)
    }

    /// [`take_proc`](Self::take_proc) under the caller's lock of the state.
    /// Also tells whether `starting` was set (a `start` waiting to spawn,
    /// which this cancels), read under the same lock.
    fn take_proc_locked(chat: &Chat, state: &mut State, only: Option<u64>) -> (Option<Proc>, bool) {
        if only.is_some_and(|g| state.generation != g) {
            return (None, false);
        }
        let was_starting = state.starting;
        // A stop of the process a scheduled run is waiting for ends the run.
        state.end_unattended(unattended::RunEnd::Stopped);
        state.generation += 1;
        state.rewind_proc = false;
        state.account_error = false;
        state.replacing = false;
        if state.busy {
            // An answer in progress is interrupted first: closing stdin alone
            // would wait for the turn to end (up to the grace period).
            let id = state.request_id();
            state.write(input::interrupt(&id));
        }
        state.starting = false;
        state.busy = false;
        state.tasks = 0;
        state.clear_working();
        // `exited` comes only after the wait, and a replay in between must
        // not show the cards as waiting.
        let mut ids: Vec<String> = state.permissions.drain().map(|(id, _)| id).collect();
        ids.sort();
        for request_id in ids {
            state.emit(&ServerEvent::PermissionCancelled { request_id }, true);
        }
        state.pending_controls.clear();
        // Dropping the senders ends the waits for a `rewind_files` answer.
        state.pending_rewinds.clear();
        let proc = state.proc.take();
        if let Some(proc) = &proc {
            Self::note_reaping(chat, proc);
        }
        (proc, was_starting)
    }

    /// Records that `proc`, taken out of the chat, is still ours until it
    /// has ended.
    fn note_reaping(chat: &Chat, proc: &Proc) {
        let mut reaping = chat.reaping.lock().unwrap();
        reaping.retain(|(_, ended)| !*ended.borrow());
        reaping.push((proc.pid, proc.reaped.clone()));
    }

    /// Waits until every process taken out of `chat` has ended.
    async fn wait_reaped(chat: &Chat) {
        let ending: Vec<_> = chat
            .reaping
            .lock()
            .unwrap()
            .iter()
            .map(|(_, r)| r.clone())
            .collect();
        for mut ended in ending {
            let _ = ended.wait_for(|r| *r).await;
        }
    }

    /// Removes `owner`'s chats from the hub and returns them.
    fn take_session(&self, owner: ChatOwner) -> Vec<Arc<Chat>> {
        let mut chats = self.chats.lock().unwrap();
        let keys: Vec<_> = chats.keys().filter(|(s, _)| *s == owner).copied().collect();
        keys.into_iter()
            .filter_map(|key| chats.remove(&key))
            .collect()
    }

    /// Stops the processes of all of `owner`'s chats and forgets them.
    /// Later attaches are refused (until [`allow_session`](Self::allow_session)).
    /// Called before the worktree is removed (docs/design.md §47 "server").
    pub async fn stop_session(&self, owner: impl Into<ChatOwner>) {
        self.stop_session_closing(owner, None).await;
    }

    /// [`stop_session`](Self::stop_session) that ends the connections with `reason` (a bot's
    /// deletion ends them as a closed chat, which the web does not reconnect to, docs/design.md
    /// §76).
    pub(crate) async fn stop_session_closing(
        &self,
        owner: impl Into<ChatOwner>,
        reason: Option<CloseReason>,
    ) {
        let owner = owner.into();
        self.stopped_sessions.lock().unwrap().insert(owner);
        // `ended` is kept (not cleared as in `stop_chat`): a connection may have
        // read its count before this and make its chat after `allow_session`;
        // a cleared count could then differ from the one it read and drop a
        // right restore. The chats of a closed session are never made again.
        let chats = self.take_session(owner);
        // The session is being deleted: its workers have stopped for good, and their reports are
        // made before anything of them goes (docs/design.md §80).
        self.end_workers_of_session(owner, &chats, WorkerEnd::Removed, None);
        let cwds: Vec<PathBuf> = chats.iter().map(|chat| chat.cwd.clone()).collect();
        self.stop_fetches(Some(&cwds)).await;
        futures_util::future::join_all(chats.iter().map(|chat| self.finish(chat, reason))).await;
    }

    /// Ends the armed workers of `owner`'s chats (`chats` are the ones the hub has; the rows of
    /// the others are ended in the store) and tells the one that gives the reports.
    fn end_workers_of_session(
        &self,
        owner: ChatOwner,
        chats: &[Arc<Chat>],
        end: WorkerEnd,
        reason: Option<&str>,
    ) {
        for chat in chats {
            chat.state
                .lock()
                .unwrap()
                .end_worker(end, reason.map(str::to_string));
            chat.flush();
        }
        let ChatOwner::Session(session) = owner else {
            return;
        };
        let service = self.service.lock().unwrap().clone();
        if let Some(service) = service.and_then(|w| w.upgrade()) {
            match service.store().end_workers_of_session(session, end, reason) {
                Ok(0) => {}
                Ok(_) => self.wake_workers(),
                Err(e) => {
                    tracing::warn!(error = %e, session = session.0, "failed to end the workers")
                }
            }
        }
    }

    /// The workers of `chats` were left behind by a Quit and are not going to be resumed
    /// (docs/design.md §80): they end as `interrupted`, unless the owner has gone on with the chat
    /// by hand since (the hub has it with a process or a start under way). A chat the hub has
    /// not is ended through its row. Returns the chats whose workers ended.
    pub(crate) fn interrupt_workers(&self, chats: &[ChatId]) -> usize {
        let mut ended = 0;
        for &chat_id in chats {
            // Looked for and, when the hub has none, written under one hold of the hub's lock: a
            // chat that is made meanwhile reads its row after this.
            let guard = self.chats.lock().unwrap();
            let found: Vec<Arc<Chat>> = guard
                .iter()
                .filter(|((_, id), _)| *id == chat_id)
                .map(|(_, chat)| Arc::clone(chat))
                .collect();
            if found.is_empty() {
                ended += self.interrupt_worker_rows(&[chat_id]);
                drop(guard);
                continue;
            }
            drop(guard);
            for chat in found {
                // Checked and taken under one lock: a start cannot slip in between.
                let mut state = chat.state.lock().unwrap();
                if state.proc.is_some() || state.starting || state.replacing || state.stopping > 0 {
                    continue;
                }
                // The row is ended too when the chat does not know its worker (its row could not
                // be read when the chat was made): it only touches an armed row.
                if state.worker.is_none() {
                    drop(state);
                    ended += self.interrupt_worker_rows(&[chat_id]);
                    continue;
                }
                state.end_worker(WorkerEnd::Interrupted, None);
                ended += 1;
                drop(state);
                chat.flush();
            }
        }
        if ended > 0 {
            self.wake_workers();
        }
        ended
    }

    /// The armed rows of `chats` end as interrupted; how many.
    fn interrupt_worker_rows(&self, chats: &[ChatId]) -> usize {
        let service = self.service.lock().unwrap().clone();
        let Some(service) = service.and_then(|w| w.upgrade()) else {
            return 0;
        };
        match service.store().interrupt_workers_of_chats(chats) {
            Ok(n) => n,
            Err(e) => {
                tracing::warn!(error = %e, "failed to interrupt the workers");
                0
            }
        }
    }

    /// Ends the armed worker of a chat the hub may not have (its row only).
    fn end_worker_row(&self, chat: ChatId, end: WorkerEnd, reason: Option<&str>) {
        let service = self.service.lock().unwrap().clone();
        if let Some(service) = service.and_then(|w| w.upgrade()) {
            match service.store().end_worker(chat, end, reason) {
                Ok(false) => {}
                Ok(true) => self.wake_workers(),
                Err(e) => tracing::warn!(error = %e, chat = chat.0, "failed to end the worker"),
            }
        }
    }

    /// Ends `chat`'s conversation (a `stop`, docs/design.md §47): the process
    /// is stopped, and the kept events and the row's session id and name are
    /// dropped. `asker` is the connection whose `stop` this answers (it gets
    /// `exited` and `stopped`); the others, and the connection (if any) when there
    /// is no asker (a close from the REST API, §59), are told `forgotten`.
    async fn end_conversation_of(&self, chat: &Arc<Chat>, asker: Option<u64>) {
        let (rewind_only, generation) = {
            let mut state = chat.state.lock().unwrap();
            if asker.is_none() && state.replacing {
                state.end_pending = true;
                // See below (`replacing`). Checked again where the process is
                // taken: the lock is taken anew in between, and a `start` may
                // set `replacing` meanwhile.
                return;
            }
            (state.rewind_proc, state.generation)
        };
        if rewind_only {
            // A process started only to rewind files is not the
            // conversation's: stop it quietly and treat the chat as
            // one with nothing running.
            self.stop_rewind_proc(chat, generation);
            let mut state = chat.state.lock().unwrap();
            state.forget_conversation();
            state.emit(
                &if asker.is_some() {
                    ServerEvent::Stopped
                } else {
                    ServerEvent::Forgotten
                },
                false,
            );
            drop(state);
            chat.flush();
        } else if let Some((proc, stopped, _stopping)) = {
            let mut state = chat.state.lock().unwrap();
            if asker.is_none() && state.replacing {
                // A `start` is replacing the old process (it set `replacing`,
                // and the web waits for its `started`). Taking the process
                // here would overtake it and leave the web "starting" for
                // ever: the switch wins over the close; the old conversation
                // is ended by that `start`, or by it giving up when overtaken
                // (`end_pending`, see `start_proc`).
                state.end_pending = true;
                return;
            }
            let (proc, was_starting) = Self::take_proc_locked(chat, &mut state, None);
            if proc.is_some() || was_starting {
                // Until `exited` is told, a `start_and_send` must not
                // take the chat: that `exited` would end its
                // conversation in the web.
                state.stopping += 1;
                Some((proc, state.generation - 1, Stopping(Arc::clone(chat))))
            } else {
                None
            }
        } {
            // `stopped` is the stopped process's generation: its
            // waits end now, not after the process is gone, and a
            // conversation started meanwhile is not ended by this
            // stop.
            chat.state
                .lock()
                .unwrap()
                .end_init_waits_upto(stopped, || WaitEnd::Exited("stopped".into()));
            if let Some(proc) = proc {
                reap(proc, self.stop_grace).await;
            }
            let mut state = chat.state.lock().unwrap();
            // A stop ends the conversation (Issue #1174): forget it
            // while `_stopping` still lives, so a `start` waiting for
            // `stopping == 0` cannot begin a new conversation that
            // this would wipe. The `exited` and the `stopped` are the
            // answer to this connection's stop; a connection that
            // took the chat while the process was being reaped did
            // not send it (and counts its own), so it is told only
            // that the conversation it was replayed is gone.
            let asked =
                asker.is_some_and(|conn| state.sub.as_ref().is_some_and(|sub| sub.id == conn));
            state.forget_conversation();
            if asked {
                state.emit(
                    &ServerEvent::Exited {
                        code: None,
                        reason: "stopped".to_string(),
                    },
                    false,
                );
                state.emit(&ServerEvent::Stopped, false);
            } else {
                state.emit(&ServerEvent::Forgotten, false);
            }
            drop(state);
            chat.flush();
        } else {
            // Nothing runs (not even a `start` before its spawn,
            // docs/design.md §47; a `start` waiting for the old
            // process to end, `replacing`, comes here too): this
            // forgets the last conversation ("new conversation"), its
            // kept events and session id.
            let mut state = chat.state.lock().unwrap();
            state.forget_conversation();
            state.emit(
                &if asker.is_some() {
                    ServerEvent::Stopped
                } else {
                    ServerEvent::Forgotten
                },
                false,
            );
            drop(state);
            chat.flush();
        }
    }

    /// Ends the conversation of chat `chat` without a connection asking
    /// (the last chat of a session closed through the REST API, docs/design.md
    /// §59): like a `stop`, but the connection (if any) is told `forgotten`.
    /// A chat the hub does not have has nothing to end (its row is emptied by
    /// the store). A chat whose `start` is replacing the old process
    /// (`replacing`) is left alone: that `start` ends the old conversation and
    /// the web waits for its `started`, which a stop here would overtake. If
    /// that `start` is overtaken instead, it ends the conversation itself
    /// (`end_pending`, in `start_proc`).
    pub async fn end_conversation(&self, owner: impl Into<ChatOwner>, chat: ChatId) {
        let owner = owner.into();
        let chat_id = chat;
        // Noted before the chat is looked up, under the lock `with_chat` makes
        // chats under: a connection that read the (already emptied) row
        // earlier and is about to make the chat from it drops what it read;
        // one that makes the chat first is found here.
        let chat = {
            let chats = self.chats.lock().unwrap();
            *self.ended.lock().unwrap().entry((owner, chat)).or_insert(0) += 1;
            chats.get(&(owner, chat)).cloned()
        };
        let had_chat = chat.is_some();
        if let Some(chat) = chat {
            self.end_conversation_of(&chat, None).await;
        }
        // A chat the hub does not have may still have a worker (docs/design.md §80); one it
        // has was dealt with above (or is left to the `start` that replaces its process).
        if !had_chat {
            self.end_worker_row(chat_id, WorkerEnd::Stopped, None);
        }
    }

    /// Stops chat `chat`'s process and forgets it (the chat is closed,
    /// docs/design.md §59); its connection ends as for a stopped chat.
    pub async fn stop_chat(&self, owner: impl Into<ChatOwner>, chat: ChatId) {
        let owner = owner.into();
        self.closed_chats.lock().unwrap().insert((owner, chat));
        // The chat is never made again (`closed_chats`), so its count is not
        // needed.
        self.ended.lock().unwrap().remove(&(owner, chat));
        let found = self.chats.lock().unwrap().remove(&(owner, chat));
        // The chat is closed: a bot's worker in it has stopped (docs/design.md §80).
        if let Some(found) = &found {
            found
                .state
                .lock()
                .unwrap()
                .end_worker(WorkerEnd::Stopped, None);
            found.flush();
        }
        if found.is_none() {
            self.end_worker_row(chat, WorkerEnd::Stopped, None);
        }
        if let Some(found) = found {
            self.finish(&found, Some(CloseReason::Closed)).await;
        }
    }

    /// Stops the processes of all of `owner`'s chats like
    /// [`stop_session`](Self::stop_session) but does not refuse later
    /// attaches: the session lives on and lost only its worktree
    /// (docs/design.md §42). The connections end ([`CloseReason::Released`]).
    pub async fn discard_session(&self, owner: impl Into<ChatOwner>) {
        let owner = owner.into();
        let chats = self.take_session(owner);
        // Its conversations are forgotten below: a bot's worker in it has stopped
        // (docs/design.md §80).
        self.end_workers_of_session(owner, &chats, WorkerEnd::Stopped, Some("released"));
        let cwds: Vec<PathBuf> = chats.iter().map(|chat| chat.cwd.clone()).collect();
        // The worktree goes (or is given to another session): what is being
        // asked in it is stopped, and so is the answer of a request of the
        // session that takes it over, which joined that fetch (it gets `null`;
        // the web asks again at the next `/`).
        self.stop_fetches(Some(&cwds)).await;
        futures_util::future::join_all(
            chats
                .iter()
                .map(|chat| self.finish(chat, Some(CloseReason::Released))),
        )
        .await;
        // The conversations were in the worktree that is gone (or given to
        // another session): the rows forget them, and what was noted for them
        // is dropped. After the processes ended, so nothing they said can
        // write the rows again (docs/design.md §59 "再起動後の復元").
        for chat in &chats {
            let _order = chat.flush_lock.lock().unwrap_or_else(|e| e.into_inner());
            chat.state.lock().unwrap().saves.clear();
        }
        // Only a session's worktree changes hands; a bot's folder stays its own
        // (docs/design.md §76).
        let service = self.service.lock().unwrap().clone();
        if let ChatOwner::Session(session) = owner
            && let Some(service) = service.and_then(|w| w.upgrade())
            && let Err(e) = service.store().forget_claude_conversations(session)
        {
            tracing::warn!(error = %e, session_id = session.0, "failed to forget the chats' conversations");
        }
    }

    /// Undoes the refusal [`stop_session`](Self::stop_session) leaves behind,
    /// for a deletion that then failed.
    pub fn allow_session(&self, owner: impl Into<ChatOwner>) {
        let owner = owner.into();
        self.stopped_sessions.lock().unwrap().remove(&owner);
    }

    /// [`stop_session`](Self::stop_session) for every session (server
    /// shutdown).
    pub async fn stop_all(&self) {
        self.closed.store(true, Ordering::SeqCst);
        // The tidy-ups of memory go down with the server (nothing is written).
        self.tidies.cancel_all_and_wait().await;
        let chats: Vec<_> = self.chats.lock().unwrap().drain().collect();
        // A worker that waits out the grace after its last task has finished: the next start
        // would find it cut by the quit (docs/design.md §80).
        for (_, chat) in &chats {
            {
                let mut state = chat.state.lock().unwrap();
                if state.worker_grace.take().is_some() {
                    state.end_worker(WorkerEnd::Finished, None);
                }
            }
            chat.flush();
        }
        self.stop_fetches(None).await;
        futures_util::future::join_all(chats.iter().map(|(_, chat)| self.finish(chat, None))).await;
    }

    /// The end of the server (docs/design.md §101 「いつ残し、いつ止めるか」). `keep` (an update's
    /// restart) and the processes in a host process: the chats' processes that a next server takes
    /// over are not stopped, and the connection to the host is let go of; the others (a scheduled
    /// run, a rewind going on, §61 / §76) are stopped with the grace as [`stop_all`](Self::stop_all)
    /// does. Otherwise (a Quit, a host of this process) every process is stopped with the grace.
    pub async fn end(&self, keep: bool) {
        if !(keep && self.link.is_external()) {
            self.stop_all().await;
            // A host of this process only stops the shells at a `StopAll`: what the stops above
            // did not end (a cut-off, a process that did not answer) is killed now, not left
            // to the drop of the link.
            self.link.kill_in_process_pipes();
            return;
        }
        self.closed.store(true, Ordering::SeqCst);
        self.tidies.cancel_all_and_wait().await;
        // The chats that are working now, to be marked below when they are kept.
        let interrupted = self.interrupted_chats();
        let chats: Vec<_> = self.chats.lock().unwrap().drain().collect();
        let mut stopping = Vec::new();
        let mut kept_keys = HashSet::new();
        for (key, chat) in &chats {
            let kept = chat.state.lock().unwrap().survives_update();
            if kept {
                kept_keys.insert(*key);
                chat.flush();
                continue;
            }
            {
                let mut state = chat.state.lock().unwrap();
                if state.worker_grace.take().is_some() {
                    state.end_worker(WorkerEnd::Finished, None);
                }
            }
            chat.flush();
            stopping.push(chat);
        }
        // The marks first, then the flag, then what takes time (the stops of the chats that
        // do not stay): if the end is cut off at its deadline, the marks are written and nothing
        // more is written to the processes that stay.
        // The app marks the working chats before its restart (docs/design.md §67); one that began
        // working after that and is kept would be lost with no mark if the next server cannot take
        // it over. The same marks, written again (a chat's mark is replaced).
        let late: Vec<_> = interrupted
            .into_iter()
            .filter(|c| kept_keys.contains(&(c.owner, c.chat)))
            .collect();
        let service = self.service.lock().unwrap().clone();
        if !late.is_empty()
            && let Some(service) = service.and_then(|w| w.upgrade())
            && let Err(e) = crate::chat_resume::write_marks(
                service,
                late,
                serpiff_core::store::ChatResumeKind::Update,
            )
            .await
        {
            tracing::warn!(error = %e, "failed to mark the chats that stay in the host");
        }
        // From here nothing is written to the processes that stay (a write after the connection
        // is let go of would be lost: `deliver` refuses and the state tells nothing of it).
        for (key, chat) in &chats {
            if kept_keys.contains(key) {
                chat.state.lock().unwrap().detached = true;
            }
        }
        self.stop_fetches(None).await;
        futures_util::future::join_all(stopping.into_iter().map(|chat| self.finish(chat, None)))
            .await;
        // What an earlier stop is still reaping is ours until it has ended.
        futures_util::future::join_all(chats.iter().map(|(_, chat)| Self::wait_reaped(chat))).await;
        // The notes and trims written last are in the host before the connection is let go of
        // (a closed client sends nothing more).
        self.link.sync(Duration::from_millis(500)).await;
        self.detach_host();
    }

    async fn finish(&self, chat: &Chat, reason: Option<CloseReason>) {
        end_connection(chat, reason);
        self.stop_process(chat).await;
        // Also one whose stop was left running by itself.
        Self::wait_reaped(chat).await;
    }

    /// Whether a `start` of the chat is replacing its process (tests).
    #[doc(hidden)]
    pub fn is_replacing(&self, owner: impl Into<ChatOwner>, chat: ChatId) -> bool {
        let owner = owner.into();
        self.get(owner, chat)
            .is_some_and(|c| c.state.lock().unwrap().replacing)
    }

    /// Whether any of `owner`'s chats has a `claude` that is answering a
    /// message (a `result` is awaited), or a rewind is being handled
    /// (docs/design.md §61); its worktree slot is in use (docs/design.md §42).
    pub fn busy(&self, owner: impl Into<ChatOwner>) -> bool {
        let owner = owner.into();
        self.resuming.lock().unwrap().contains_key(&owner)
            || self.of_session(owner).iter().any(|chat| {
                let state = chat.state.lock().unwrap();
                (state.proc.is_some() && state.busy)
                    || !state.pending_rewinds.is_empty()
                    || state.rewinding
            })
    }

    /// What chat `chat`'s `claude` is doing, for the Develop mode's list
    /// (docs/design.md §59): waiting for an answer to a permission card
    /// (`permission`; wins over `busy`, the turn is stuck on it), answering a
    /// message or running background tasks (`busy`), or alive and waiting
    /// (`idle`; `done` if the last answer ended unseen). `None`: no process.
    pub fn activity(&self, owner: impl Into<ChatOwner>, chat: ChatId) -> Option<ChatActivity> {
        let owner = owner.into();
        let chat = self.get(owner, chat)?;
        let state = chat.state.lock().unwrap();
        // A scheduled run is answering, whether or not its process is up yet.
        if state.unattended.is_some() {
            return Some(ChatActivity::Busy);
        }
        // A scheduled run that ended leaves no process, and `done` (docs/design.md §77).
        if state.proc.is_none() {
            return state.done.then_some(ChatActivity::Done);
        }
        if state.rewind_proc {
            return None;
        }
        Some(if !state.permissions.is_empty() {
            ChatActivity::Permission
        } else if state.busy || state.tasks > 0 {
            // Background tasks (sub-agents) keep the conversation going while
            // the turn is over (docs/design.md §65).
            ChatActivity::Busy
        } else if state.done {
            ChatActivity::Done
        } else {
            ChatActivity::Idle
        })
    }

    /// Counts `owner` as busy until the guard is dropped (a startup resume,
    /// docs/design.md §67). A resume is not a `starting` chat: the chat does not
    /// exist in the hub before the resume makes it, and the worktree must be
    /// safe from the first read of its location.
    pub(crate) fn resuming(self: &Arc<Self>, owner: impl Into<ChatOwner>) -> ResumingGuard {
        let owner = owner.into();
        *self.resuming.lock().unwrap().entry(owner).or_insert(0) += 1;
        ResumingGuard {
            hub: Arc::clone(self),
            owner,
        }
    }

    /// The chats an app update would interrupt (docs/design.md §67): the
    /// process answers (`result` awaited), waits for a permission answer, or
    /// has background tasks running (the turn may be over, but the restart
    /// stops the tasks and their report would never come). Not one that is
    /// idle with no task, nor one in a rewind, nor one in the middle of
    /// starting (`starting` / `replacing`: no `result` is awaited yet, and
    /// what it was told is not known). Chats whose conversation, model or
    /// mode is not known yet are left out: there is nothing to resume.
    pub(crate) fn interrupted_chats(&self) -> Vec<InterruptedChat> {
        let chats: Vec<_> = self
            .chats
            .lock()
            .unwrap()
            .iter()
            .map(|(key, chat)| (*key, Arc::clone(chat)))
            .collect();
        let mut found: Vec<InterruptedChat> = chats
            .into_iter()
            .filter_map(|((owner, chat_id), chat)| {
                let state = chat.state.lock().unwrap();
                let answering = (state.proc.is_some() && (state.busy || state.tasks > 0))
                    || !state.permissions.is_empty();
                // A scheduled run is cut by a quit; the next start fails it as `interrupted`
                // (docs/design.md §77), it is not resumed.
                if !answering || state.left_out_of_an_update() {
                    return None;
                }
                let claude_session_id = state.session_id.clone()?;
                let (model, mode) = (state.chosen_model.clone()?, state.mode.clone()?);
                let effort = state.effort_or_default();
                // What a resume would refuse is not marked.
                if !claude_chat::valid_session_id(&claude_session_id)
                    || !claude_chat::valid_model(&model)
                    || !claude_chat::valid_mode(&mode)
                {
                    return None;
                }
                let what = if !state.permissions.is_empty() {
                    ChatResumeState::Permission
                } else if state.busy {
                    ChatResumeState::Answering
                } else {
                    ChatResumeState::Tasks
                };
                Some(InterruptedChat {
                    owner,
                    chat: chat_id,
                    claude_session_id,
                    model,
                    mode,
                    effort,
                    state: what,
                })
            })
            .collect();
        found.sort_by_key(|c| (c.owner, c.chat.0));
        found
    }

    /// How many chats an app update would interrupt (tests).
    #[doc(hidden)]
    pub fn interrupted_chat_count(&self) -> usize {
        self.interrupted_chats().len()
    }

    /// The pids of the processes this hub started.
    pub fn own_pids(&self) -> HashSet<u32> {
        self.chats
            .lock()
            .unwrap()
            .values()
            .flat_map(|chat| {
                let running = chat.state.lock().unwrap().proc.as_ref().map(|p| p.pid);
                // Being stopped, still alive, and still ours.
                let reaping: Vec<u32> = chat
                    .reaping
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|(_, ended)| !*ended.borrow())
                    .map(|(pid, _)| *pid)
                    .collect();
                running.into_iter().chain(reaping)
            })
            .collect()
    }

    /// The Claude Code sessions of the worktree `cwd` (blocking: reads
    /// files).
    pub fn list_sessions(&self, cwd: &Path) -> Vec<SessionSummary> {
        match &self.home {
            Some(home) => claude_chat::list_sessions(home, cwd, &pid_alive, &self.own_pids()),
            None => Vec::new(),
        }
    }

    fn get(&self, owner: ChatOwner, chat: ChatId) -> Option<Arc<Chat>> {
        self.chats.lock().unwrap().get(&(owner, chat)).cloned()
    }

    /// Every chat the hub has of `owner`.
    fn of_session(&self, owner: ChatOwner) -> Vec<Arc<Chat>> {
        self.chats
            .lock()
            .unwrap()
            .iter()
            .filter(|((s, _), _)| *s == owner)
            .map(|(_, chat)| Arc::clone(chat))
            .collect()
    }
}

/// `events` without the oldest ones until the history fits the memory kept
/// for a conversation (half of it, so the conversation after it has room).
fn fit_history(mut events: Vec<ServerEvent>) -> Vec<ServerEvent> {
    let sizes: Vec<usize> = events.iter().map(|e| json_of(e).len() + 1).collect();
    let mut total: usize = sizes.iter().sum();
    let mut cut = 0;
    while total > EVENT_MEMORY / 2 && cut < sizes.len() {
        total -= sizes[cut];
        cut += 1;
    }
    events.drain(..cut);
    events
}

/// [`fit_history`] of a sub-agent's conversation, whose first event (the
/// instruction) is kept.
fn fit_agent_history(mut events: Vec<ServerEvent>) -> Vec<ServerEvent> {
    if !matches!(events.first(), Some(ServerEvent::AgentPrompt { .. })) {
        return fit_history(events);
    }
    let rest = events.split_off(1);
    events.extend(fit_history(rest));
    events
}

/// A rewind or start that did not happen (`status` as an `error` event has it).
pub(crate) struct Failure {
    pub(crate) status: u16,
    pub(crate) code: &'static str,
    pub(crate) message: String,
}

/// Keeps a session counted as busy ([`ClaudeChatHub::resuming`]).
pub(crate) struct ResumingGuard {
    hub: Arc<ClaudeChatHub>,
    owner: ChatOwner,
}

impl Drop for ResumingGuard {
    fn drop(&mut self) {
        let mut resuming = self.hub.resuming.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = resuming.get_mut(&self.owner) {
            *n -= 1;
            if *n == 0 {
                resuming.remove(&self.owner);
            }
        }
    }
}

/// Reads the transcript of conversation `id` for a resume in `cwd`: its history and first prompt,
/// and whether it is another worktree's (only looked for when neither is found).
async fn read_transcript(
    home: PathBuf,
    cwd: PathBuf,
    id: String,
    cut: Vec<String>,
) -> (Option<Vec<ServerEvent>>, Option<String>, bool) {
    tokio::task::spawn_blocking(move || {
        let (history, prompt) = if cut.is_empty() {
            claude_chat::read_history_and_prompt(&home, &cwd, &id, None)
        } else {
            claude_chat::read_history_and_prompt_before(&home, &cwd, &id, &cut)
        };
        let elsewhere = prompt.is_none()
            && history.is_none()
            && claude_chat::transcript_is_elsewhere(&home, &cwd, &id);
        (history, prompt, elsewhere)
    })
    .await
    .unwrap_or((None, None, false))
}

/// A chat that was answering, waiting for a permission answer or running background tasks
/// ([`ClaudeChatHub::interrupted_chats`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InterruptedChat {
    pub owner: ChatOwner,
    pub chat: ChatId,
    pub claude_session_id: String,
    pub model: String,
    pub mode: String,
    pub effort: String,
    /// Why it counts (permission > answering > tasks, docs/design.md §67).
    pub state: ChatResumeState,
}

/// How [`ClaudeChatHub::start_proc`] ended without a refusal.
enum Start {
    Spawned(u64),
    /// Replaced or stopped meanwhile (`None`), or `claude` could not be
    /// spawned (its reason; `exited` was told).
    NotStarted(Option<String>),
}

/// A process runs for the conversation, or one is being started.
fn chat_running(state: &State) -> bool {
    (state.proc.is_some() && !state.rewind_proc) || state.starting
}

fn replaced() -> Failure {
    Failure::new(
        409,
        "replaced",
        "The conversation was replaced by another one.",
    )
}

/// Why a chat of `owner` cannot be made or used any more (the `session_gone` of a bot is its
/// deletion too, docs/design.md §76).
fn gone_message(owner: ChatOwner) -> &'static str {
    match owner {
        ChatOwner::Session(_) => "the session was deleted or the server is shutting down",
        ChatOwner::Bot(_) => "the bot was deleted or the server is shutting down",
        ChatOwner::Standalone(_) => "the chat was deleted or the server is shutting down",
    }
}

fn session_gone(owner: ChatOwner) -> Failure {
    let message = gone_message(owner);
    // The first letter is a capital in the response, as it always was.
    let mut chars = message.chars();
    let first = chars
        .next()
        .map(|c| c.to_ascii_uppercase())
        .unwrap_or_default();
    Failure::new(409, "session_gone", &format!("{first}{}.", chars.as_str()))
}

fn exited(reason: &str) -> Failure {
    Failure::new(
        502,
        "claude_exited",
        if reason.is_empty() {
            "claude exited before it started."
        } else {
            reason
        },
    )
}

fn running() -> Failure {
    Failure::new(
        409,
        "running",
        "A conversation is already running in this worktree.",
    )
}

impl Failure {
    fn new(status: u16, code: &'static str, message: &str) -> Failure {
        Failure {
            status,
            code,
            message: message.to_string(),
        }
    }

    fn invalid(message: &str) -> Failure {
        Failure {
            status: 400,
            code: "invalid_request",
            message: message.to_string(),
        }
    }

    fn tell(&self, state: &mut State) {
        refuse(state, self.status, self.code, &self.message);
    }
}

fn busy() -> Failure {
    Failure {
        status: 409,
        code: "busy",
        message: "Claude is answering or waiting for an answer.".to_string(),
    }
}

fn scheduled_running() -> Failure {
    Failure {
        status: 409,
        code: "scheduled_running",
        message: "A scheduled run of this bot is going; wait for it to end.".to_string(),
    }
}

fn session_running() -> Failure {
    Failure {
        status: 409,
        code: "session_running",
        message: "Another Claude Code process is running this session.".to_string(),
    }
}

fn not_running() -> Failure {
    Failure {
        status: 409,
        code: "not_running",
        message: "No conversation is running.".to_string(),
    }
}

fn json_of(event: &ServerEvent) -> String {
    serde_json::to_string(event).expect("an event serializes")
}

/// The tool whose permission request is a question to the user (docs/design.md §87).
const ASK_USER_QUESTION: &str = "AskUserQuestion";
/// What one answer, and all answers together, may weigh in bytes (docs/design.md §87). Only the
/// values count: a key is one of the request's own questions.
const ANSWER_MAX_BYTES: usize = 4 * 1024;
const ANSWERS_MAX_BYTES: usize = 16 * 1024;

/// A `can_use_tool` request waiting for an answer.
struct PendingPermission {
    tool_name: String,
    input: Value,
    suggestions: Vec<Value>,
}

/// Checks the answers to an AskUserQuestion against its request (docs/design.md §87): every key
/// is one of the questions, every value a string within the limits, and there are not more
/// answers than questions.
fn check_answers(
    input: &Value,
    answers: serde_json::Map<String, Value>,
) -> Result<serde_json::Map<String, Value>, &'static str> {
    let questions: Vec<&str> = input
        .get("questions")
        .and_then(Value::as_array)
        .map(|qs| {
            qs.iter()
                .filter_map(|q| q.get("question").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();
    if answers.len() > questions.len() {
        return Err("More answers than questions.");
    }
    let mut total = 0;
    for (question, answer) in &answers {
        if !questions.contains(&question.as_str()) {
            return Err("An answer is to a question that was not asked.");
        }
        let Some(answer) = answer.as_str() else {
            return Err("An answer is not a string.");
        };
        if answer.len() > ANSWER_MAX_BYTES {
            return Err("An answer is too long.");
        }
        total += answer.len();
    }
    if total > ANSWERS_MAX_BYTES {
        return Err("The answers are too long.");
    }
    Ok(answers)
}

fn refuse(state: &mut State, status: u16, code: &str, message: &str) {
    state.emit(
        &ServerEvent::Error {
            status,
            code: code.to_string(),
            message: message.to_string(),
        },
        false,
    );
}

/// A user message ready to be sent: its text, its uuid, what the web shows
/// of its attachments, the line for `claude` and the text as HTML (made
/// outside the lock, docs/design.md §47).
type Prepared = (
    String,
    String,
    Vec<attachments::AttachmentInfo>,
    String,
    String,
);

/// Tells the web the user's message and writes it to `claude` (the part of
/// `send` that `start_and_send` shares). Refuses (to the connection) when no
/// process runs.
/// Whether the message reached the process (it was not refused).
fn deliver(state: &mut State, prepared: Result<Prepared, String>) -> bool {
    if state.proc.is_none() || state.detached {
        refuse(state, 409, "not_running", "No conversation is running.");
        return false;
    }
    let (text, uuid, infos, line, html) = match prepared {
        Ok(prepared) => prepared,
        Err(message) => {
            refuse(state, 400, "attachment_invalid", &message);
            return false;
        }
    };
    // The first message names a chat that has no name (docs/design.md §59).
    // Only what the user typed names it (not a tag), as the session list's
    // `first_prompt` does. A message that starts with `/` may be a skill,
    // which names the chat, or a built-in command, which does not: only the
    // transcript tells, so the `result` names the chat from it, and no
    // message names it itself until then. Meanwhile the command's label is
    // the chat's provisional name (the row is not left without one while the
    // command runs); the `result` replaces it with the name found, or takes
    // it back when none is.
    if state.title_empty {
        if claude_chat::rewindable_text(&text) {
            let title = claude_chat::transcript::prompt_label(&text);
            if !title.is_empty() {
                if state.title_at_result {
                    state.title_fallback.get_or_insert(title);
                } else {
                    state.saves.push(Save::Title(Some(title)));
                    state.title_empty = false;
                }
            }
        } else if text.trim_start().starts_with('/') && !state.title_at_result {
            state.title_at_result = true;
            let label = claude_chat::transcript::prompt_label(&text);
            if !label.is_empty() {
                state.saves.push(Save::Title(Some(label)));
                state.title_provisional = true;
            }
        }
    }
    // A message the transcript does not list as typed (a slash command,
    // attachments without text) cannot be rewound to: no id for the web.
    let shown = claude_chat::rewindable_text(&text).then(|| uuid.clone());
    let at = claude_chat::events::now_at();
    // What the host's log keeps of the line: the message as the web shows it, without the
    // attachments' contents (a PDF is tens of MB), which is what a server that takes the
    // process over needs to make the event again (docs/design.md §101 "記録").
    let logged = serde_json::json!({
        "serpiff": "user",
        "uuid": uuid,
        "shown": shown.is_some(),
        "text": text,
        "attachments": infos,
        "at": at,
    })
    .to_string();
    state.emit(
        &ServerEvent::User {
            html,
            text,
            uuid: shown.clone(),
            attachments: infos,
            at: Some(at),
        },
        true,
    );
    if state.busy {
        state.sent_mid_turn = true;
    }
    state.busy = true;
    state.track_working();
    let written = state.write_as(line, PipeLogForm::As(logged));
    if written {
        // The next start continues the transcript as it is: the message is
        // written under the rewound point.
        state.rewind_to = None;
        // Only a message that reached the process is in the transcript, so only it is what a
        // run's line may go after (docs/design.md §77). `rewindable_text` is stricter than the
        // history's `typed_user` (it also leaves out a text that starts with `/`), so the id
        // kept here is always one the history lists. The other way round can differ: a prompt
        // like `/tmp/x look`, which `claude` writes as plain text, is not kept here, so a line
        // goes after the message before it, a little early, never on a message the history
        // lacks (where the web would drop it).
        if shown.is_some() {
            state.last_user_uuid = shown;
        }
    }
    written
}

fn is_current(chat: &Chat, conn: u64) -> bool {
    chat.state
        .lock()
        .unwrap()
        .sub
        .as_ref()
        .is_some_and(|sub| sub.id == conn)
}

/// Runs `f` under the chat's lock if `conn` is the current connection.
fn with_conn(chat: &Chat, conn: u64, f: impl FnOnce(&mut State)) {
    let mut state = chat.state.lock().unwrap();
    if state.sub.as_ref().is_some_and(|sub| sub.id == conn) {
        f(&mut state);
    }
    drop(state);
    chat.flush();
}

/// Tells `rewound` to `conn` if it is the current connection. Otherwise (an
/// old connection's `rewind` ended after another attached), if `restored`
/// the code, tells the current connection (if any) `rewound` with `late` and
/// no `text`, so the files do not change silently (docs/design.md §61).
fn tell_rewound(
    chat: &Chat,
    conn: u64,
    id: &str,
    text: Option<String>,
    files_changed: usize,
    restored: bool,
) {
    let mut state = chat.state.lock().unwrap();
    if state.sub.as_ref().is_some_and(|sub| sub.id == conn) {
        state.emit(
            &ServerEvent::Rewound {
                user_message_id: id.to_string(),
                text,
                files_changed,
                late: false,
            },
            false,
        );
    } else if restored && state.sub.is_some() {
        state.emit(
            &ServerEvent::Rewound {
                user_message_id: id.to_string(),
                text: None,
                files_changed,
                late: true,
            },
            false,
        );
    }
}

/// Ends the chat's connection (`reason`: why it is told).
fn end_connection(chat: &Chat, reason: Option<CloseReason>) {
    let mut state = chat.state.lock().unwrap();
    state.stopped = true;
    state.end_init_waits(|| WaitEnd::Gone);
    if let Some(sub) = state.sub.take()
        && let Some(reason) = reason
    {
        sub.closed.store(reason_code(reason), Ordering::SeqCst);
    }
}

/// [`end_connection`] and a kill that does not wait (`attach` is not async).
fn discard_now(chat: &Chat, reason: Option<CloseReason>) {
    end_connection(chat, reason);
    let proc = {
        let mut state = chat.state.lock().unwrap();
        state.generation += 1;
        state.proc.take()
    };
    if let Some(proc) = proc {
        proc.kill.cancel();
    }
}

/// What the hub remembers of each worktree's slash commands (docs/design.md
/// §73). Memory only.
#[derive(Default)]
struct CommandsCache {
    inner: Mutex<CommandsInner>,
}

#[derive(Default)]
struct CommandsInner {
    /// The list and when it was had.
    fresh: HashMap<PathBuf, (Instant, Arc<Vec<SlashCommand>>)>,
    /// Worktrees a process is being asked in.
    fetching: HashMap<PathBuf, Fetch>,
}

/// A throwaway `claude` asking for a worktree's commands.
struct Fetch {
    /// Who waits for its answer.
    waiters: Vec<oneshot::Sender<Commands>>,
    /// Ends the process (a stop of the session or of the hub).
    cancel: CancellationToken,
    /// Becomes `true` when the process has been waited for.
    done: watch::Receiver<bool>,
}

/// Removes a [`Fetch`] when its task ends, however it ends: the waiters left
/// are dropped (they get `None`), and `done` is told.
struct FetchGuard {
    cache: Arc<CommandsCache>,
    cwd: PathBuf,
    done: watch::Sender<bool>,
}

impl Drop for FetchGuard {
    fn drop(&mut self) {
        let (waiters, fresh) = {
            let mut inner = self.cache.inner.lock().unwrap_or_else(|e| e.into_inner());
            let fetch = inner.fetching.remove(&self.cwd);
            let fresh = inner.fresh.get(&self.cwd).map(|(_, list)| Arc::clone(list));
            (fetch.map(|f| f.waiters).unwrap_or_default(), fresh)
        };
        // Someone who joined while the process was being ended (the list may
        // have expired meanwhile) gets what is known; with nothing, the
        // senders are dropped: `None`.
        if let Some(list) = fresh {
            for waiter in waiters {
                let _ = waiter.send(Some(Arc::clone(&list)));
            }
        }
        let _ = self.done.send(true);
    }
}

impl CommandsCache {
    /// Passes the answer of the fetch for `cwd`, asked at `asked_at`, to its
    /// waiters (`None`: it failed). A list a conversation told meanwhile is
    /// newer (it has what the hooks add): that is kept and given instead, also
    /// when the fetch failed.
    fn deliver(&self, cwd: &Path, asked_at: Instant, fetched: Option<Vec<SlashCommand>>) {
        let (list, waiters) = {
            let mut inner = self.inner.lock().unwrap();
            let newer = inner
                .fresh
                .get(cwd)
                .filter(|(at, _)| *at > asked_at)
                .map(|(_, list)| Arc::clone(list));
            let list = match (newer, fetched) {
                (Some(newer), _) => Some(newer),
                (None, Some(fetched)) => {
                    let list = Arc::new(fetched);
                    inner
                        .fresh
                        .insert(cwd.to_path_buf(), (Instant::now(), Arc::clone(&list)));
                    Some(list)
                }
                (None, None) => None,
            };
            let waiters = inner
                .fetching
                .get_mut(cwd)
                .map(|fetch| std::mem::take(&mut fetch.waiters))
                .unwrap_or_default();
            (list, waiters)
        };
        for waiter in waiters {
            let _ = waiter.send(list.clone());
        }
    }
}

/// Which models support which effort levels (docs/design.md §47
/// "エフォート"): one list for the whole server, from the answer of
/// `initialize`, with the aliases whose version an environment variable
/// changed put back. Memory only. Its lock is taken last: nothing is locked
/// under it.
#[derive(Default)]
struct ModelsHub {
    inner: Mutex<ModelsInner>,
}

#[derive(Default)]
struct ModelsInner {
    /// The list as `claude` answered it.
    list: Option<Vec<ModelInfo>>,
    /// The `model` the first `init` of a process started with each alias
    /// (`opus`) said.
    aliases: std::collections::BTreeMap<String, String>,
    /// What was last given out, so that an unchanged list is not sent again.
    sent: Option<Vec<ModelInfo>>,
}

impl ModelsHub {
    /// The aliases `--model` takes (docs/design.md §47).
    const ALIASES: [&str; 4] = ["opus", "sonnet", "haiku", "fable"];

    fn is_alias(model: &str) -> bool {
        Self::ALIASES.contains(&model)
    }

    /// The list as it is told to the web, if it is known.
    fn current(&self) -> Option<Vec<ModelInfo>> {
        let inner = self.inner.lock().unwrap();
        inner.list.as_ref().map(|list| inner.told(list))
    }

    /// Takes a new list and / or what an alias was seen to stand for. The
    /// list to tell the web, when there is one and it differs from the one
    /// last told.
    fn update(
        &self,
        list: Option<Vec<ModelInfo>>,
        alias: Option<(String, String)>,
    ) -> Option<Vec<ModelInfo>> {
        let mut inner = self.inner.lock().unwrap();
        if let Some(list) = list {
            inner.list = Some(list);
        }
        if let Some((alias, model)) = alias {
            inner.aliases.insert(alias, model);
        }
        let told = inner.list.as_ref().map(|list| inner.told(list))?;
        if inner.sent.as_ref() == Some(&told) {
            return None;
        }
        inner.sent = Some(told.clone());
        Some(told)
    }
}

impl ModelsInner {
    /// `list`, plus an entry for each alias it has none for whose remembered
    /// version it has (`value` or `resolved_model`, without a `[1m]`-like
    /// suffix), copied with `value` set to the alias.
    fn told(&self, list: &[ModelInfo]) -> Vec<ModelInfo> {
        fn bare(name: &str) -> &str {
            match (name.ends_with(']'), name.rfind('[')) {
                (true, Some(at)) => &name[..at],
                _ => name,
            }
        }
        let mut told = list.to_vec();
        for (alias, model) in &self.aliases {
            if list.iter().any(|m| &m.value == alias) {
                continue;
            }
            let model = bare(model);
            if let Some(found) = list
                .iter()
                .find(|m| bare(&m.value) == model || bare(&m.resolved_model) == model)
            {
                told.push(ModelInfo {
                    value: alias.clone(),
                    ..found.clone()
                });
            }
        }
        told
    }
}

/// A new list of models and / or a version an alias stands for: sent to
/// every connection of every chat when the list that results is a change
/// (docs/design.md §47 "エフォート"). Chats are collected first: no chat's
/// lock is taken under the hub's or the models'.
fn publish_models(
    models: &ModelsHub,
    chats: &ChatMap,
    list: Option<Vec<ModelInfo>>,
    alias: Option<(String, String)>,
) {
    let Some(told) = models.update(list, alias) else {
        return;
    };
    let peers: Vec<Arc<Chat>> = chats.lock().unwrap().values().cloned().collect();
    for peer in peers {
        let mut state = peer.state.lock().unwrap();
        // Read again under the chat's lock (as `attach` does): a list that
        // changed meanwhile is sent by its own publisher, and an older one
        // must not arrive after a newer.
        let models = models.current().unwrap_or_else(|| told.clone());
        state.emit(&ServerEvent::Models { models }, false);
    }
}

/// A conversation's `claude` told its commands (`commands_changed`): they
/// replace the worktree's list (and its time), and every chat of the worktree
/// that has a connection is sent them (docs/design.md §73).
fn publish_commands(chat: &Chat, list: Vec<SlashCommand>) {
    let list = Arc::new(list);
    chat.commands
        .inner
        .lock()
        .unwrap()
        .fresh
        .insert(chat.cwd.clone(), (Instant::now(), Arc::clone(&list)));
    // The chats are collected first: no chat's lock is taken under the hub's.
    let peers: Vec<Arc<Chat>> = chat
        .peers
        .upgrade()
        .map(|chats| {
            chats
                .lock()
                .unwrap()
                .values()
                .filter(|peer| peer.cwd == chat.cwd)
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    let event = ServerEvent::Commands {
        commands: Some(list.as_ref().clone()),
    };
    for peer in peers {
        peer.state.lock().unwrap().emit(&event, false);
    }
}

/// Starts `command` in `cwd` as a throwaway (docs/design.md §73), writes it
/// `initialize`, and sends the commands (and the models, docs/design.md §47
/// "エフォート") of its answer through `answer` as soon
/// as it has it (nothing is sent when it cannot be started, says an error,
/// ends without answering, or does not answer within `timeout`: it is killed).
/// Then the process is ended and waited for (closing stdin; killed after
/// `grace`, or when `cancel` says so), with what it started.
async fn fetch_commands(
    command: &str,
    cwd: &Path,
    timeout: Duration,
    grace: Duration,
    cancel: &CancellationToken,
    answer: oneshot::Sender<(Vec<SlashCommand>, Vec<ModelInfo>)>,
) {
    let Ok(Direct {
        mut child,
        mut stdin,
        stdout,
        mut stderr,
    }) = spawn_direct(command, &claude_chat::commands_args(), cwd)
    else {
        return;
    };
    let pid = child.id().unwrap_or(0);
    // Read to the end, so that it never blocks on a full pipe.
    let mut drain = tokio::spawn(async move {
        let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
    });
    let asked = async {
        let line = input::initialize(COMMANDS_REQUEST_ID);
        stdin.write_all(line.as_bytes()).await.ok()?;
        stdin.write_all(b"\n").await.ok()?;
        stdin.flush().await.ok()?;
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some((id, body)) = control_response_body(&line)
                && id == COMMANDS_REQUEST_ID
            {
                let body = body.ok()?;
                let commands = body.get("commands").filter(|c| c.is_array())?;
                let models = body.get("models").map(parse_models).unwrap_or_default();
                return Some((parse_commands(commands), models));
            }
        }
        None
    };
    let answered = tokio::select! {
        answered = tokio::time::timeout(timeout, asked) => answered.ok().flatten(),
        _ = cancel.cancelled() => None,
    };
    let answered_ok = answered.is_some();
    if let Some(commands) = answered {
        // Passed on before the process is ended.
        let _ = answer.send(commands);
    }
    // Closing stdin ends it; one that does not (or any that was not answered)
    // is killed.
    drop(stdin);
    let ended = answered_ok
        && tokio::select! {
            ended = tokio::time::timeout(grace, child.wait()) => ended.is_ok(),
            _ = cancel.cancelled() => false,
        };
    if !ended {
        kill_group(pid);
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
    // Whatever it started and left running goes too.
    kill_group(pid);
    if tokio::time::timeout(DRAIN_TIMEOUT, &mut drain)
        .await
        .is_err()
    {
        drain.abort();
    }
}

/// What the host is asked to write: a line, and what its log keeps of it
/// (docs/design.md §101).
type StdinLine = (String, PipeLogForm);

/// A process the host started for a chat, whose tasks are not running yet.
struct Spawned {
    proc: Proc,
    client: Arc<HostClient>,
    started: PipeStarted,
    stdin_rx: mpsc::UnboundedReceiver<StdinLine>,
    reaped: watch::Sender<bool>,
    /// Holds the connection, and kills the process if this is dropped without having been run.
    guard: KillUnlessRun,
}

struct KillUnlessRun {
    client: Arc<HostClient>,
    proc: u64,
    /// Taken by [`Spawned::run`].
    conn: Option<PipeConn>,
    armed: bool,
}

impl Drop for KillUnlessRun {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        self.client.pipe_kill(self.proc);
        // Its end is read before the connection is let go, which is what makes the host forget
        // it (as for a spawn that was cancelled, `HostClient::spawn_pipe`): a connection
        // dropped first would leave the process in the host, ended and with no one to ask.
        if let Some(mut conn) = self.conn.take()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            runtime.spawn(async move {
                while let Some(event) = conn.recv().await {
                    if matches!(event, PipeOut::Exited { .. }) {
                        break;
                    }
                }
            });
        }
    }
}

/// The throwaway `claude` of the commands fetch (docs/design.md §73): started
/// by the server itself, not through the host.
struct Direct {
    child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
    stderr: tokio::process::ChildStderr,
}

/// The `CLAUDE_CODE_ARTIFACT` to set on the child, given serpiffd's own value:
/// `1` when it is unset, nothing (the child inherits it as is, even empty or
/// `0`) when it is set (docs/design.md §47).
fn artifact_env(existing: Option<std::ffi::OsString>) -> Option<&'static str> {
    existing.is_none().then_some("1")
}

/// The arguments of a chat's `claude`: [`claude_chat::claude_args`], and for a bot's chat the
/// `--settings` that keep its memory in its folder (docs/design.md §76). Every start of a
/// conversation goes through here; the commands fetch (§73) does not. Always `--chrome`
/// (Claude in Chrome, docs/design.md §47): `claude -p` connects it only with that flag.
fn chat_args(
    owner: ChatOwner,
    model: &str,
    mode: &str,
    effort: &str,
    resume: Option<&Resume>,
    resume_at: Option<&str>,
) -> Vec<String> {
    let mut args = claude_chat::claude_args(model, mode, effort, resume, resume_at);
    args.push("--chrome".to_string());
    if matches!(owner, ChatOwner::Bot(_)) {
        args.push("--settings".to_string());
        args.push(serpiff_core::bot::BOT_SETTINGS.to_string());
    }
    args
}

/// The variable a bot's `claude` has so that `serp` knows who asks (docs/design.md §80).
pub(crate) const BOT_ID_ENV: &str = "SERPIFF_BOT_ID";

/// The whole environment of a chat's `claude`: `vars` (serpiffd's own), with
/// what the chat adds (docs/design.md §47, §61, §80). The files Claude changes are recorded, so
/// a rewind can restore them. `extra_env` is set over it. `bot`: the chat is a bot's, and its
/// `claude` gets `SERPIFF_BOT_ID`; any other `claude` has it removed, also when serpiffd's own
/// environment has it, so a worker of a bot never reports to the bot of its parent. Claude's
/// artifacts are enabled unless serpiffd's own environment already says otherwise.
///
/// The host is handed the environment as text: a variable whose name or value is not UTF-8 is
/// left out (and logged), as no variable `claude` reads is one.
fn claude_env(
    vars: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    bot: Option<BotId>,
    extra_env: &[(String, String)],
) -> Vec<(String, String)> {
    let mut env = std::collections::BTreeMap::new();
    let mut artifact = None;
    for (name, value) in vars {
        if name == "CLAUDE_CODE_ARTIFACT" {
            artifact = Some(value.clone());
        }
        match (name.into_string(), value.into_string()) {
            (Ok(name), Ok(value)) => {
                env.insert(name, value);
            }
            (name, _) => {
                let name = name.unwrap_or_else(|name| name.to_string_lossy().into_owned());
                tracing::warn!(%name, "an environment variable that is not UTF-8 is not given to claude");
            }
        }
    }
    env.insert(
        "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING".to_string(),
        "1".to_string(),
    );
    for (name, value) in extra_env {
        env.insert(name.clone(), value.clone());
    }
    match bot {
        Some(bot) => {
            env.insert(BOT_ID_ENV.to_string(), bot.0.to_string());
        }
        None => {
            env.remove(BOT_ID_ENV);
        }
    }
    if let Some(value) = artifact_env(artifact) {
        env.insert("CLAUDE_CODE_ARTIFACT".to_string(), value.to_string());
    }
    env.into_iter().collect()
}

/// The reason for a `claude` that was not found, as the `exited` event says it.
fn not_found_reason(command: &str) -> String {
    format!(
        "claude not found: `{command}` is not on PATH (install Claude Code, or set \
         [suggestions].command in config.toml)"
    )
}

/// The error of a directory that is not one a process can start in.
fn bad_cwd(cwd: &Path) -> Option<String> {
    (!cwd.is_absolute() || !cwd.is_dir()).then(|| {
        format!(
            "the chat's directory is not an existing absolute path: {}",
            cwd.display()
        )
    })
}

impl ClaudeChatHub {
    /// Ends a process that was started and is not wanted (the chat was replaced or stopped
    /// meanwhile). It is still the chat's until it has ended, so it is noted as reaping;
    /// nothing was sent to it, so it is killed at once instead of waiting out the grace period.
    fn discard_spawned(&self, chat: &Arc<Chat>, spawned: Spawned) {
        let proc = spawned.run(chat, DISCARDED, self.stop_grace);
        Self::note_reaping(chat, &proc);
        proc.kill.cancel();
    }

    /// Starts `command` with `args` in the chat's directory, in the host. For a bot the folder
    /// is checked once more right before: it must be a real directory, not one that went or
    /// became a link since it was prepared (docs/design.md §76). The error is the reason, one
    /// line, for the `exited` event.
    async fn spawn_for(
        &self,
        chat: &Chat,
        kind: PipeKind,
        command: &str,
        args: &[String],
    ) -> Result<Spawned, String> {
        if matches!(chat.owner, ChatOwner::Bot(_)) && !serpiff_core::bot::is_real_dir(&chat.cwd) {
            return Err(format!(
                "the bot's folder is missing: {}",
                chat.cwd.display()
            ));
        }
        if matches!(chat.owner, ChatOwner::Standalone(_))
            && !serpiff_core::bot::is_real_dir(&chat.cwd)
        {
            return Err(format!(
                "the chat's folder is missing: {}",
                chat.cwd.display()
            ));
        }
        if let Some(reason) = bad_cwd(&chat.cwd) {
            return Err(reason);
        }
        let bot = match chat.owner {
            ChatOwner::Bot(bot) => Some(bot),
            ChatOwner::Session(_) | ChatOwner::Standalone(_) => None,
        };
        let extra = chat.extra_env.lock().unwrap().clone();
        let spec = PipeSpec {
            chat: chat.id,
            kind,
            program: command.to_string(),
            args: args.to_vec(),
            cwd: chat.cwd.clone(),
            env: claude_env(std::env::vars_os(), bot, &extra),
        };
        let client = self.link.client().await;
        let (started, conn) = client.spawn_pipe(spec).await.map_err(|e| match e {
            PipeSpawnError::Failed {
                not_found: true, ..
            } => not_found_reason(command),
            PipeSpawnError::Failed { why, .. } => one_line(&why),
            PipeSpawnError::Gone => "the pty host is gone".to_string(),
        })?;
        let gate = self.spawn_gate.lock().unwrap().take();
        let spawned = Spawned::new(client, started, conn);
        if let Some((reached, go)) = gate {
            reached.notify_one();
            go.notified().await;
        }
        Ok(spawned)
    }

    /// Makes the next start of a process wait, once its process is started and before it is
    /// looked at again, until `go` is told; `reached` is told when it waits (tests).
    #[doc(hidden)]
    pub fn set_spawn_gate(&self, reached: Arc<Notify>, go: Arc<Notify>) {
        *self.spawn_gate.lock().unwrap() = Some((reached, go));
    }
}

/// Starts `command` in `cwd` for the commands fetch (docs/design.md §73), in a process group of
/// its own, not through the host. The error is the reason, one line.
fn spawn_direct(command: &str, args: &[String], cwd: &Path) -> Result<Direct, String> {
    if let Some(reason) = bad_cwd(cwd) {
        return Err(reason);
    }
    let mut cmd = serpiff_lsp::process::tokio_command(command);
    cmd.args(args)
        .current_dir(cwd)
        .env("CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING", "1")
        .env_remove(BOT_ID_ENV)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(value) = artifact_env(std::env::var_os("CLAUDE_CODE_ARTIFACT")) {
        cmd.env("CLAUDE_CODE_ARTIFACT", value);
    }
    // Its own process group, so a kill takes the tools it started with it.
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            not_found_reason(command)
        } else {
            one_line(&format!("failed to start `{command}`: {e}"))
        }
    })?;
    let stdin = child.stdin.take().expect("stdin was piped");
    let stdout = child.stdout.take().expect("stdout was piped");
    let stderr = child.stderr.take().expect("stderr was piped");
    Ok(Direct {
        child,
        stdin,
        stdout,
        stderr,
    })
}

impl Spawned {
    /// The process `started` in the host, whose events come on `conn`.
    fn new(client: Arc<HostClient>, started: PipeStarted, conn: PipeConn) -> Spawned {
        let (stdin_tx, stdin_rx) = mpsc::unbounded_channel();
        let (reaped_tx, reaped_rx) = watch::channel(false);
        Spawned {
            proc: Proc {
                pid: started.pid,
                stdin: stdin_tx,
                kill: CancellationToken::new(),
                reaped: reaped_rx,
                host: Arc::clone(&client),
                host_proc: started.proc,
            },
            guard: KillUnlessRun {
                client: Arc::clone(&client),
                proc: started.proc,
                conn: Some(conn),
                armed: true,
            },
            client,
            started,
            stdin_rx,
            reaped: reaped_tx,
        }
    }

    /// Starts the tasks around the process (needs a runtime) and returns its
    /// handle.
    fn run(self, chat: &Arc<Chat>, generation: u64, stop_grace: Duration) -> Proc {
        self.run_with(chat, generation, stop_grace, Translator::default())
    }

    /// [`run`](Self::run) with the memory of a translator that already read some of what the
    /// process said (a process taken over, whose log was played back).
    fn run_with(
        self,
        chat: &Arc<Chat>,
        generation: u64,
        stop_grace: Duration,
        mut translator: Translator,
    ) -> Proc {
        let Spawned {
            proc,
            client,
            started,
            mut stdin_rx,
            reaped,
            mut guard,
        } = self;
        guard.armed = false;
        let mut conn = guard
            .conn
            .take()
            .expect("a process that was not run has its connection");
        let kill = proc.kill.clone();
        let id = started.proc;
        let pid = started.pid;

        // The queue's only reader: stdin closes when its sender is gone, once
        // what was queued has been written.
        {
            let client = Arc::clone(&client);
            tokio::spawn(async move {
                while let Some((line, log)) = stdin_rx.recv().await {
                    client.pipe_write(id, line, log);
                }
                // Not when the client was let go of (an update: the process stays in the host).
                if !client.is_dead() {
                    client.pipe_close_stdin(id);
                }
            });
        }

        // The host reads stdout and stderr and tells the end after the last
        // line; the waiting, the kill of what the tools left and the drain
        // (docs/design.md §101) are its.
        let chat = Arc::clone(chat);
        tokio::spawn(async move {
            // Whether what `claude` says is still read: not for a process that
            // was replaced or stopped, once nothing is left to wait for.
            let mut reading = true;
            let mut last_stderr = String::new();
            let mut kill_sent = false;
            let ended = loop {
                let event = tokio::select! {
                    event = conn.recv() => event,
                    _ = kill.cancelled(), if !kill_sent => {
                        kill_sent = true;
                        client.pipe_kill(id);
                        continue;
                    }
                };
                match event {
                    Some(PipeOut::Stdout { seq, line }) => {
                        if reading {
                            reading = process_stdout_line(
                                &chat,
                                &mut translator,
                                generation,
                                stop_grace,
                                seq,
                                &line,
                            );
                        }
                    }
                    // Only in the replay of an attach, which was played back by the one that
                    // attached.
                    Some(PipeOut::Written { .. } | PipeOut::Replayed) => {}
                    Some(PipeOut::Stderr { line }) => {
                        if !line.trim().is_empty() {
                            last_stderr = one_line(&line);
                        }
                    }
                    Some(PipeOut::Exited {
                        code,
                        signal: _,
                        error,
                    }) => break Some((code, error)),
                    // The host was lost: nothing more will come. The process
                    // may still be alive: its group goes (the host, if it is
                    // there, is asked as well) before it counts as reaped.
                    None => {
                        // The server lets go of the host so that the process stays for the next
                        // one (docs/design.md §101): not an end, nothing is told.
                        if chat.leaving.load(Ordering::SeqCst) {
                            let _ = reaped.send(true);
                            return;
                        }
                        client.pipe_kill(id);
                        kill_group(pid);
                        break None;
                    }
                }
            };
            let _ = reaped.send(true);
            let (code, reason) = match ended {
                Some((code, error)) => {
                    let reason = if !last_stderr.is_empty() {
                        last_stderr
                    } else {
                        match (error, code) {
                            (Some(e), _) => one_line(&format!("failed to wait for claude: {e}")),
                            (None, Some(0)) => String::new(),
                            (None, Some(code)) => format!("claude exited with code {code}"),
                            (None, None) => "claude was terminated by a signal".to_string(),
                        }
                    };
                    (code, reason)
                }
                None => {
                    let reason = if !last_stderr.is_empty() {
                        last_stderr
                    } else {
                        "claude was lost: the pty host is gone".to_string()
                    };
                    (None, reason)
                }
            };
            let mut state = chat.state.lock().unwrap();
            // Nothing more can come from it (docs/design.md §61).
            state
                .late_rewinds
                .retain(|_, late| late.generation != generation);
            if state.generation != generation {
                return;
            }
            state.proc = None;
            state.busy = false;
            state.tasks = 0;
            state.clear_working();
            state.permissions.clear();
            state.pending_controls.clear();
            // The waits end (`not_running`); a process started only to rewind
            // files was never told of, so its end is not either.
            state.pending_rewinds.clear();
            state.account_error = false;
            if std::mem::take(&mut state.rewind_proc) {
                return;
            }
            // A scheduled run's process: the run says how it ended, and the web is told by
            // the run's end, not by an `exited` line (docs/design.md §77).
            if state.unattended.is_some() {
                state.end_unattended(unattended::RunEnd::Exited(reason));
                return;
            }
            // A process of a bot's worker that ends by itself before it finished is a report
            // (docs/design.md §80).
            state.end_worker(
                WorkerEnd::Exited,
                Some(reason.clone()).filter(|r| !r.is_empty()),
            );
            state.end_init_waits_upto(generation, || WaitEnd::Exited(reason.clone()));
            state.emit(&ServerEvent::Exited { code, reason }, true);
            drop(state);
            chat.flush();
        });
        proc
    }
}

/// One line of `claude`'s stdout (docs/design.md §47): what it says to the chat. `false`: the
/// process is no longer the chat's, and what it says from now on is not read.
fn process_stdout_line(
    chat: &Arc<Chat>,
    translator: &mut Translator,
    generation: u64,
    stop_grace: Duration,
    seq: u64,
    line: &str,
) -> bool {
    drop_partial_messages(chat, generation, seq, line);
    // The plan's windows belong to the account, whichever
    // chat (and generation) they came through.
    let windows = usage_windows(line);
    // What a log that is played back says is old news.
    if !windows.is_empty() && !chat.state.lock().unwrap().replaying {
        chat.usage
            .lock()
            .unwrap()
            .record(windows, crate::now_unix());
    }
    // The commands are the worktree's, whichever chat (and
    // generation) told them (docs/design.md §73).
    if let Some(list) = commands_changed(line) {
        // A scheduled run's process has no MCP servers or hooks: its list is
        // not the folder's.
        if chat.state.lock().unwrap().unattended.is_none() {
            publish_commands(chat, list);
        }
        return true;
    }
    let memory_before = translator.memory_len();
    let events = translator.translate(line);
    // The memory goes to the host with the note: the line that made it may be cut from the log.
    if translator.memory_len() != memory_before {
        {
            let mut state = chat.state.lock().unwrap();
            if state.generation == generation {
                state.translator_mem = translator.clone();
            }
        }
        chat.flush();
    }
    let turn = turn_result(line);
    let mut answered = control_response_body(line);
    // The answer to the `initialize` written after the first
    // `init`: the models are the server's, but only the
    // current process's answer is taken (a failure or a
    // shape not understood is nothing).
    let mut models_read = None;
    if answered
        .as_ref()
        .is_some_and(|(id, _)| id == MODELS_REQUEST_ID)
        && let Some((_, result)) = answered.take()
    {
        models_read = result
            .ok()
            .and_then(|body| body.get("models").map(parse_models))
            .filter(|models| !models.is_empty());
        if models_read.is_none() {
            return true;
        }
    }
    let unsupported = unsupported_control_response(line);
    let tasks = background_task_count(line);
    if events.is_empty()
        && unsupported.is_none()
        && answered.is_none()
        && tasks.is_none()
        && models_read.is_none()
    {
        return true;
    }
    let mut state = chat.state.lock().unwrap();
    if state.generation != generation {
        // A stopped process may still answer a real
        // `rewind_files` (docs/design.md §61); the rest it
        // says is dropped. With nothing left to wait for,
        // the pipe is let go.
        if !state
            .late_rewinds
            .values()
            .any(|late| late.generation == generation)
        {
            return false;
        }
        if let Some((id, result)) = answered
            && state
                .late_rewinds
                .get(&id)
                .is_some_and(|late| late.generation == generation)
        {
            state.resolve_late_rewind(&id, result, &chat.cwd);
        }
        return true;
    }
    if let Some((id, result)) = answered {
        state.resolve_control(&id, result.clone().map(|_| ()));
        state.resolve_rewind(&id, result, &chat.cwd);
    }
    if let Some(answer) = unsupported {
        if state.replaying {
            // The log may have its answer, which comes later in it; what is left unanswered
            // is answered when the log has been played.
            if let Some(id) = serde_json::from_str::<Value>(&answer)
                .ok()
                .and_then(|v| v["response"]["request_id"].as_str().map(str::to_string))
            {
                state.replay_unanswered.push((id, answer));
            }
        } else {
            state.write_kept(answer);
        }
    }
    // A process started only to rewind files says nothing to the web.
    if state.rewind_proc {
        return true;
    }
    state.last_seq = Some(seq);
    let tasks_changed = tasks.is_some();
    if let Some(tasks) = tasks {
        state.tasks = tasks;
        // The line a trim keeps (docs/design.md §101 "区切り").
        state.tasks_seq = Some(seq);
        state.track_working();
    }
    if events
        .iter()
        .any(|event| matches!(event, ServerEvent::Init { .. }))
    {
        state.init_seq = Some(seq);
    }
    let mut stop = false;
    let turn_ended = events
        .iter()
        .any(|event| matches!(event, ServerEvent::Result { .. }));
    // What a bot's worker said last is its report: noted before the events are
    // handled, which may find it finished (docs/design.md §80).
    // An empty one (a turn of tools only) does not blank what was said before.
    if turn_ended
        && !state.replaying
        && state.worker.is_some()
        && let Some(turn) = &turn
        && !turn.text.trim().is_empty()
    {
        state.saves.push(Save::WorkerResult(turn.text.clone()));
    }
    state.hide_cost = state.replaying && state.replay_cost_floor.is_some_and(|floor| seq <= floor);
    for event in events {
        stop |= state.handle_from_claude(event);
    }
    state.hide_cost = false;
    // The end of a turn in a log that is played back is acted on after it (see
    // `replay_turn_end`), not at once: the process may have gone on since.
    if state.replaying && turn_ended {
        let text = turn.as_ref().map(|t| t.text.clone()).unwrap_or_default();
        state.replay_turn_end = Some((text, std::mem::take(&mut stop)));
    }
    // The host's log needs no line before this `result` once nothing is waiting for an answer
    // (a permission, a request of ours): what is left to build the state again from is this
    // process's `init`, its last background tasks, and what comes after (docs/design.md §101
    // "区切り"). Not while the log is being played back, which is no new turn.
    if turn_ended
        && !state.replaying
        && state.unattended.is_none()
        && state.permissions.is_empty()
        && state.pending_controls.is_empty()
        && state.pending_rewinds.is_empty()
        // A message sent in the middle of this turn: `claude` may not have written it to its
        // transcript, and the log is where it is kept until the next turn's `result`.
        && !std::mem::take(&mut state.sent_mid_turn)
        && let Some(proc) = &state.proc
    {
        let pin = [state.init_seq, state.tasks_seq]
            .into_iter()
            .flatten()
            .collect();
        proc.host.pipe_trim(proc.host_proc, seq + 1, pin);
    }
    // A bot's worker that answered with nothing left running has finished, whoever
    // is connected (docs/design.md §80). A background task that ends is not the
    // end: the parent may go on by itself, so that waits out a grace.
    // (Playing the log back, a worker is not judged by what it says, nor is its report taken
    // from it: what is old is not news. Once the log has been played, a worker with nothing
    // going on waits for its parent's next turn.)
    let grace_epoch =
        if state.unattended.is_none() && !state.replaying && (turn_ended || tasks_changed) {
            state.judge_worker(turn_ended, stop)
        } else {
            None
        };
    // A scheduled run ends with its turn. Its process is not stopped as an
    // account error stops a chat's (that would tell `exited`): the run
    // stops it quietly, and says why it failed.
    if state.unattended.is_some() {
        let account_error = std::mem::take(&mut stop);
        if turn_ended && let Some(turn) = turn {
            state.end_unattended(unattended::RunEnd::Result {
                turn,
                account_error,
            });
        }
    }
    // A chat that waits for its name from the transcript:
    // read after the lock is released.
    let name_from = if turn_ended && state.title_at_result && state.title_empty {
        match (&chat.home, &state.session_id) {
            (Some(home), Some(id)) => Some((home.clone(), id.clone())),
            // No transcripts can be read: the provisional name
            // goes, and the next message names the chat, as
            // without the wait.
            (None, _) => {
                state.drop_provisional_title();
                state.clear_title_wait();
                None
            }
            // Not told of the conversation yet: the next
            // `result` reads.
            (Some(_), None) => None,
        }
    } else {
        None
    };
    // The turn failed for a reason only the user can fix
    // (logging in, paying): a process that is running does
    // not notice, so it is stopped, and the next message
    // resumes in a new one (docs/design.md §47). The process
    // is taken under the lock that checked the generation, so
    // only this one is taken, and `exited` is told at once:
    // no card waits (the `result` is in), and the web sees a
    // conversation that is not running, as after an exit of
    // its own. What follows (a `stop`, a `start`) is then the
    // usual one for a chat without a process.
    let stopping = stop
        .then(|| stop_for_account_error(chat, &mut state, generation))
        .flatten();
    let alias_seen = state.alias_seen.take();
    // The row is written outside the state's lock.
    drop(state);
    chat.flush();
    if let Some(epoch) = grace_epoch {
        spawn_worker_grace(chat, epoch, generation);
    }
    // After the lock: the chats (this one too) are locked to
    // be told.
    if (models_read.is_some() || alias_seen.is_some())
        && let Some(chats) = chat.peers.upgrade()
    {
        publish_models(&chat.models, &chats, models_read, alias_seen);
    }
    if let Some((home, id)) = name_from {
        tokio::spawn(name_from_transcript(Arc::clone(chat), home, id, generation));
    }
    if let Some((proc, stopping)) = stopping {
        // Not here: `reap` waits, and this task reads the
        // process's stdout.
        tokio::spawn(async move {
            let _stopping = stopping;
            reap(proc, stop_grace).await;
        });
    }
    true
}

/// Tells the host to drop the partial-message lines of the process's log as each run of them ends
/// (docs/design.md §101 "記録"): the whole message that follows says all of them, a server that
/// takes the process over makes nothing of them (a partial is only told to the connection that is
/// there), and one long turn has a line per few characters, which would fill the log's limit and
/// make the process one that cannot be taken over.
fn drop_partial_messages(chat: &Arc<Chat>, generation: u64, seq: u64, line: &str) {
    let partial = is_partial_message(line);
    let mut state = chat.state.lock().unwrap();
    // A process of a rewind or of a scheduled run has no log to drop from.
    if state.generation != generation
        || state.replaying
        || state.rewind_proc
        || state.unattended.is_some()
    {
        return;
    }
    let (end, run) = match (partial, state.stream_run) {
        (true, Some((from, to))) if seq == to + 1 => (None, Some((from, seq))),
        (true, run) => (run, Some((seq, seq))),
        (false, run) => (run, None),
    };
    state.stream_run = run;
    if let (Some((from, to)), Some(proc)) = (end, &state.proc) {
        proc.host.pipe_drop_range(proc.host_proc, from, to);
    }
}

/// Whether `line` is a `stream_event` of `claude` (a partial message): its top-level `type` says
/// so. Looked for in the first bytes only (Claude Code writes `type` first, and the lines are
/// large), and only where it is at the top level: a `"type":"stream_event"` that is the key of
/// a nested object (a tool's input, say) comes after a `{` or `[` of the line and does not
/// count, and inside a string the quotes are escaped, so it cannot be the text. A line this
/// misses is only kept in the host's log, which is harmless.
fn is_partial_message(line: &str) -> bool {
    const NEEDLE: &[u8] = br#""type":"stream_event""#;
    let bytes = line.as_bytes();
    let head = &bytes[..bytes.len().min(512)];
    let Some(at) = head.windows(NEEDLE.len()).position(|w| w == NEEDLE) else {
        return false;
    };
    head.first() == Some(&b'{') && !head[1..at].iter().any(|b| matches!(b, b'{' | b'['))
}

/// Takes the process of `chat` out for the stop an account error asks for after the turn's
/// `result`, and tells `exited` at once (see the comments in [`process_stdout_line`]). The
/// caller reaps it after the lock is released.
fn stop_for_account_error(
    chat: &Arc<Chat>,
    state: &mut State,
    generation: u64,
) -> Option<(Proc, Stopping)> {
    let proc = ClaudeChatHub::take_proc_locked(chat, state, Some(generation)).0?;
    // Until the process has ended, no other starts (`start_and_send`, a process for
    // `rewind_files`): two processes must not share the session id (docs/design.md §47). A
    // `start` of a connection waits for the end itself.
    state.stopping += 1;
    state.end_init_waits_upto(generation, || WaitEnd::Exited("account_error".into()));
    state.emit(
        &ServerEvent::Exited {
            code: None,
            reason: "account_error".to_string(),
        },
        true,
    );
    Some((proc, Stopping(Arc::clone(chat))))
}

/// Ends the wait of a bot's worker for its parent's next turn (docs/design.md §80) after the
/// grace, unless something worked again meanwhile or this is no longer the wait `epoch`.
fn spawn_worker_grace(chat: &Arc<Chat>, epoch: u64, generation: u64) {
    let chat = Arc::clone(chat);
    let grace = Duration::from_millis(chat.worker_grace_ms.load(Ordering::SeqCst));
    tokio::spawn(async move {
        tokio::time::sleep(grace).await;
        {
            let mut state = chat.state.lock().unwrap();
            // Nothing worked again meanwhile, and it is still this wait.
            if state.worker_grace == Some(epoch) && state.generation == generation && state.idle() {
                state.worker_grace = None;
                state.end_worker(WorkerEnd::Finished, None);
            }
        }
        chat.flush();
    });
}

/// Names a chat whose first message was a slash command from its
/// conversation's transcript (docs/design.md §59), with the rule of the
/// session list's `first_prompt`: a skill names it, a built-in command does
/// not. With no name found the wait goes on to the next `result` (which finds
/// the messages sent since), and the provisional name (the command's label,
/// written when it was sent) is taken back (once). Not named if the chat has
/// moved on (a name already, stopped) while the transcript was read. When the
/// generation has moved on (a stop, a failure that stopped the process), the
/// read is dropped: the next `start` reads the conversation's `first_prompt`
/// itself, and the provisional name stays until then.
async fn name_from_transcript(chat: Arc<Chat>, home: PathBuf, id: String, generation: u64) {
    let cwd = chat.cwd.clone();
    let session_id = id.clone();
    let name = tokio::task::spawn_blocking(move || {
        claude_chat::read_first_prompt(&home, &cwd, &session_id)
    })
    .await
    .ok()
    .flatten();
    {
        let mut state = chat.state.lock().unwrap();
        if state.generation != generation
            || !state.title_at_result
            || !state.title_empty
            || state.stopped
            || state.session_id.as_deref() != Some(id.as_str())
        {
            return;
        }
        let name = match name {
            Some(name) => Some(name).filter(|name| !name.is_empty()),
            // No transcript of the conversation (it is not where it is
            // looked for): the first message typed names the chat.
            None => state.title_fallback.clone(),
        };
        if let Some(name) = name {
            state.saves.push(Save::Title(Some(name)));
            state.title_empty = false;
            state.clear_title_wait();
        } else {
            state.drop_provisional_title();
        }
    }
    chat.flush();
}

/// Closes the process's stdin and waits for it to end; after `grace` it is
/// killed with its process group.
async fn reap(proc: Proc, grace: Duration) {
    let Proc {
        stdin,
        kill,
        mut reaped,
        ..
    } = proc;
    drop(stdin);
    let ended = tokio::time::timeout(grace, reaped.wait_for(|r| *r))
        .await
        .is_ok();
    if !ended {
        kill.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(5), reaped.wait_for(|r| *r)).await;
    }
}

/// Kills the process group of `pid` (the process started with its own).
pub(crate) fn kill_group(pid: u32) {
    #[cfg(unix)]
    if pid > 1 {
        // SAFETY: a plain signal to a process group this hub created.
        unsafe {
            libc::killpg(pid as libc::pid_t, libc::SIGKILL);
        }
    }
    #[cfg(not(unix))]
    let _ = pid;
}

/// Whether a process with this pid exists (`kill(pid, 0)`).
pub fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        // SAFETY: signal 0 only checks that the process exists.
        let r = unsafe { libc::kill(pid as libc::pid_t, 0) };
        r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

#[cfg(test)]
mod artifact_env_tests {
    use super::{BotId, artifact_env, claude_env};
    use std::ffi::OsString;

    #[test]
    fn artifact_is_set_only_when_unset() {
        assert_eq!(artifact_env(None), Some("1"));
        assert_eq!(artifact_env(Some(OsString::from("0"))), None);
        assert_eq!(artifact_env(Some(OsString::new())), None);
        assert_eq!(artifact_env(Some(OsString::from("1"))), None);
    }

    fn os(name: &str, value: &str) -> (OsString, OsString) {
        (OsString::from(name), OsString::from(value))
    }

    fn get<'a>(env: &'a [(String, String)], name: &str) -> Option<&'a str> {
        env.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }

    #[test]
    fn the_environment_is_serpiffds_with_what_a_chat_adds() {
        let vars = [
            os("PATH", "/bin"),
            os("SERPIFF_BOT_ID", "9"),
            os("CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING", "0"),
        ];
        let extra = [("PATH".to_string(), "/mine".to_string())];
        // Not a bot's: the id is gone, and the artifact default and the
        // checkpointing are set; what the chat adds goes over.
        let env = claude_env(vars.clone(), None, &extra);
        assert_eq!(get(&env, "PATH"), Some("/mine"));
        assert_eq!(get(&env, "SERPIFF_BOT_ID"), None);
        assert_eq!(get(&env, "CLAUDE_CODE_ARTIFACT"), Some("1"));
        assert_eq!(
            get(&env, "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING"),
            Some("1")
        );
        // A bot's own id goes over serpiffd's.
        let env = claude_env(vars.clone(), Some(BotId(4)), &[]);
        assert_eq!(get(&env, "SERPIFF_BOT_ID"), Some("4"));
        assert_eq!(get(&env, "PATH"), Some("/bin"));
        // An artifact setting serpiffd has is left as it is.
        let mut with_artifact = vars.to_vec();
        with_artifact.push(os("CLAUDE_CODE_ARTIFACT", "0"));
        let env = claude_env(with_artifact, None, &[]);
        assert_eq!(get(&env, "CLAUDE_CODE_ARTIFACT"), Some("0"));
    }

    #[cfg(unix)]
    #[test]
    fn a_variable_that_is_not_utf8_is_left_out_and_still_counts_as_set() {
        use std::os::unix::ffi::OsStringExt;
        let bad = OsString::from_vec(vec![0x66, 0xff]);
        let env = claude_env(
            [
                (OsString::from("BAD"), bad.clone()),
                (OsString::from("CLAUDE_CODE_ARTIFACT"), bad),
                os("PATH", "/bin"),
            ],
            None,
            &[],
        );
        assert_eq!(get(&env, "BAD"), None);
        assert_eq!(get(&env, "PATH"), Some("/bin"));
        assert_eq!(get(&env, "CLAUDE_CODE_ARTIFACT"), None);
    }
}

#[cfg(test)]
mod usage_tests {
    use super::*;

    fn w(key: &str, utilization: f64) -> UsageWindow {
        UsageWindow {
            key: key.into(),
            utilization,
            resets_at: 100,
            status: "allowed".into(),
        }
    }

    #[test]
    fn windows_are_overwritten_per_key_and_the_rest_stay_in_display_order() {
        let mut usage = UsageSnapshot::default();
        assert_eq!(usage.ordered(), (vec![], None));
        usage.record(vec![w("zzz", 0.1), w("seven_day", 0.2), w("aaa", 0.3)], 10);
        usage.record(vec![w("five_hour", 0.4), w("seven_day", 0.5)], 20);
        usage.record(vec![], 30);
        let (list, at) = usage.ordered();
        let keys: Vec<_> = list.iter().map(|w| w.key.as_str()).collect();
        assert_eq!(keys, ["five_hour", "seven_day", "aaa", "zzz"]);
        assert_eq!(list[1].utilization, 0.5);
        assert_eq!(at, Some(20));
    }
}

#[cfg(test)]
mod end_conversation_tests {
    use super::*;
    use serpiff_core::store::SessionId;

    fn restore(ended: u64) -> Restore {
        Restore {
            ended,
            title_empty: false,
            name: Some("old name".into()),
            clear_row: false,
            transcript_missing: false,
            conversation: Some(("old-session".into(), None)),
        }
    }

    /// The events and name a chat made from `restore` starts with.
    fn made_from(hub: &ClaudeChatHub, restore: Restore) -> (usize, bool) {
        let cwd = Path::new("/x");
        hub.with_chat(
            ChatOwner::Session(SessionId(1)),
            ChatId(1),
            cwd,
            Some(restore),
            |_, state| (state.events.len(), state.title_empty),
        )
        .unwrap()
    }

    #[tokio::test]
    async fn a_row_read_before_the_conversation_was_ended_is_not_restored() {
        let hub = ClaudeChatHub::with_options(None, Duration::from_secs(1));
        let read_before = hub.ended_count((ChatOwner::Session(SessionId(1)), ChatId(1)));
        // The conversation is ended (the row emptied) while the row was read.
        hub.end_conversation(SessionId(1), ChatId(1)).await;
        assert_eq!(made_from(&hub, restore(read_before)), (0, true));
    }

    #[tokio::test]
    async fn a_row_read_after_the_conversation_was_ended_is_restored() {
        let hub = ClaudeChatHub::with_options(None, Duration::from_secs(1));
        hub.end_conversation(SessionId(1), ChatId(1)).await;
        let read_after = hub.ended_count((ChatOwner::Session(SessionId(1)), ChatId(1)));
        let (events, title_empty) = made_from(&hub, restore(read_after));
        assert!(events > 0 && !title_empty);
    }

    #[tokio::test]
    async fn a_chat_remembers_the_newest_hundred_run_ends() {
        let hub = ClaudeChatHub::with_options(None, Duration::from_secs(1));
        let cwd = Path::new("/x");
        let (first, last, reset) = hub
            .with_chat(
                ChatOwner::Session(SessionId(1)),
                ChatId(1),
                cwd,
                None,
                |_, state| {
                    for n in 0..(MAX_RUN_ENDS as i64 + 5) {
                        state.last_user_uuid = Some(format!("u{n}"));
                        state.note_run_end(|after| EndedRun {
                            trigger: serpiff_core::claude_chat::RunTrigger::Schedule,
                            schedule_id: Some(n),
                            due: "2026-11-28 09:00".into(),
                            manual: false,
                            outcome: "ok".into(),
                            reason: None,
                            denials: Vec::new(),
                            disabled: false,
                            workers: Vec::new(),
                            events: Vec::new(),
                            after,
                        });
                    }
                    let len = state.run_ends.len();
                    let first = state.run_ends.front().unwrap().schedule_id;
                    let last = state.run_ends.back().unwrap().clone();
                    state.reset();
                    (
                        (len, first),
                        last,
                        (state.run_ends.len(), state.last_user_uuid.clone()),
                    )
                },
            )
            .unwrap();
        // The oldest five went; the newest is last, after the message that was last then.
        assert_eq!(first, (MAX_RUN_ENDS, Some(5)));
        assert_eq!(last.schedule_id, Some(MAX_RUN_ENDS as i64 + 4));
        assert_eq!(last.after.as_deref(), Some("u104"));
        // A reset (any start that is not the same conversation, a stop) drops them.
        assert_eq!(reset, (0, None));
    }

    #[tokio::test]
    async fn a_session_and_a_bot_with_the_same_number_are_different_chats() {
        use serpiff_core::store::BotId;
        let hub = ClaudeChatHub::with_options(None, Duration::from_secs(1));
        let (session, bot) = (ChatOwner::Session(SessionId(1)), ChatOwner::Bot(BotId(1)));
        let cwd = Path::new("/x");
        let made = |owner| {
            hub.with_chat(owner, ChatId(1), cwd, None, |chat, _| Arc::clone(chat))
                .unwrap()
        };
        let (a, b) = (made(session), made(bot));
        assert!(!Arc::ptr_eq(&a, &b));
        assert_eq!((a.owner, b.owner), (session, bot));
        assert!(hub.has_chat(session, ChatId(1)) && hub.has_chat(bot, ChatId(1)));
        // What happens to one owner does not touch the other.
        hub.end_conversation(BotId(1), ChatId(1)).await;
        assert_eq!(hub.ended_count((bot, ChatId(1))), 1);
        assert_eq!(hub.ended_count((session, ChatId(1))), 0);
        hub.stop_session(SessionId(1)).await;
        assert!(!hub.has_chat(session, ChatId(1)));
        assert!(hub.has_chat(bot, ChatId(1)));
        // A stopped session is refused; the bot with the same number is not.
        assert!(
            hub.with_chat(session, ChatId(1), cwd, None, |_, _| ())
                .is_err()
        );
        assert!(hub.with_chat(bot, ChatId(1), cwd, None, |_, _| ()).is_ok());
        hub.stop_chat(BotId(1), ChatId(1)).await;
        assert!(!hub.has_chat(bot, ChatId(1)));
        assert!(hub.with_chat(bot, ChatId(1), cwd, None, |_, _| ()).is_err());
        // Session 1's chat 1 was never closed, only its session stopped for good.
        hub.allow_session(SessionId(1));
        assert!(
            hub.with_chat(session, ChatId(1), cwd, None, |_, _| ())
                .is_ok()
        );
        hub.stop_all().await;
    }

    #[test]
    fn only_a_bots_conversation_gets_the_settings() {
        use serpiff_core::store::BotId;
        let session = chat_args(
            ChatOwner::Session(SessionId(1)),
            "opus",
            "default",
            "high",
            None,
            None,
        );
        assert!(!session.iter().any(|a| a == "--settings"));
        assert_eq!(session.iter().filter(|a| *a == "--chrome").count(), 1);
        assert!(
            !claude_chat::claude_args("opus", "default", "high", None, None)
                .iter()
                .any(|a| a == "--chrome")
        );
        let at = session.iter().position(|a| a == "--effort").unwrap();
        assert_eq!(session[at + 1], "high");
        let resume = Resume {
            session_id: "s".into(),
            fork: false,
        };
        let bot = chat_args(
            ChatOwner::Bot(BotId(1)),
            "opus",
            "default",
            "max",
            Some(&resume),
            Some("u"),
        );
        assert_eq!(bot.iter().filter(|a| *a == "--chrome").count(), 1);
        // A chat of no repository (§104) gets it too, and no `--settings`.
        let standalone = chat_args(
            ChatOwner::Standalone(serpiff_core::store::StandaloneId(1)),
            "opus",
            "default",
            "high",
            None,
            None,
        );
        assert_eq!(standalone.iter().filter(|a| *a == "--chrome").count(), 1);
        assert!(!standalone.iter().any(|a| a == "--settings"));
        // A bot's process gets the effort and the settings both.
        let at = bot.iter().position(|a| a == "--effort").unwrap();
        assert_eq!(bot[at + 1], "max");
        let at = bot.iter().position(|a| a == "--settings").unwrap();
        assert_eq!(bot[at + 1], serpiff_core::bot::BOT_SETTINGS);
        assert!(bot.iter().any(|a| a == "--resume-session-at"));
        assert!(!bot.iter().any(|a| a.starts_with("--append-system-prompt")));
        // The commands fetch (§73) keeps its own single `--settings`.
        let commands = claude_chat::commands_args();
        assert_eq!(commands.iter().filter(|a| *a == "--settings").count(), 1);
    }
}

#[cfg(test)]
mod models_tests {
    use super::{ModelInfo, ModelsHub};

    fn info(value: &str, resolved: &str, levels: &[&str]) -> ModelInfo {
        ModelInfo {
            value: value.to_string(),
            resolved_model: resolved.to_string(),
            effort_levels: levels.iter().map(|l| l.to_string()).collect(),
        }
    }

    #[test]
    fn an_alias_is_copied_from_the_version_it_stands_for_whichever_comes_first() {
        let list = vec![
            info("opus", "claude-opus-5-5", &["low", "high"]),
            info(
                "claude-haiku-4-5-20251001",
                "claude-haiku-4-5-20251001",
                &[],
            ),
        ];
        let alias = (
            "haiku".to_string(),
            "claude-haiku-4-5-20251001[1m]".to_string(),
        );
        let expected = {
            let mut e = list.clone();
            e.push(info("haiku", "claude-haiku-4-5-20251001", &[]));
            e
        };
        // The list first, then what the alias stands for.
        let hub = ModelsHub::default();
        assert_eq!(hub.update(Some(list.clone()), None), Some(list.clone()));
        assert_eq!(
            hub.update(None, Some(alias.clone())),
            Some(expected.clone())
        );
        assert_eq!(hub.current(), Some(expected.clone()));
        // The same again is nothing new.
        assert_eq!(hub.update(Some(list.clone()), None), None);
        assert_eq!(hub.update(None, Some(alias.clone())), None);
        // What the alias stands for first: nothing to tell until the list.
        let hub = ModelsHub::default();
        assert_eq!(hub.update(None, Some(alias.clone())), None);
        assert_eq!(hub.current(), None);
        assert_eq!(hub.update(Some(list.clone()), None), Some(expected));
        // A version that is not in the list adds nothing; an alias that is in it is left alone.
        let hub = ModelsHub::default();
        hub.update(
            None,
            Some(("sonnet".to_string(), "claude-sonnet-4-6".to_string())),
        );
        hub.update(
            None,
            Some(("opus".to_string(), "claude-haiku-4-5-20251001".to_string())),
        );
        assert_eq!(hub.update(Some(list.clone()), None), Some(list));
    }

    #[test]
    fn only_the_four_aliases_are_remembered() {
        for alias in ["opus", "sonnet", "haiku", "fable"] {
            assert!(ModelsHub::is_alias(alias));
        }
        assert!(!ModelsHub::is_alias("opus[1m]") && !ModelsHub::is_alias("claude-opus-5-5"));
    }
}

#[cfg(test)]
mod ask_answers_tests {
    use super::*;
    use serde_json::json;

    fn map(v: Value) -> serde_json::Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    fn input(n: usize) -> Value {
        let questions: Vec<Value> = (0..n)
            .map(|i| json!({"question": format!("Q{i}?")}))
            .collect();
        json!({ "questions": questions })
    }

    #[test]
    fn the_total_is_limited_in_bytes_of_the_values() {
        // 4 x 4096 = 16 KiB passes; a fifth byte over does not.
        let v = "x".repeat(4096);
        let ok = map(json!({"Q0?":v,"Q1?":v,"Q2?":v,"Q3?":v}));
        assert!(check_answers(&input(5), ok).is_ok());
        let over = map(json!({"Q0?":v,"Q1?":v,"Q2?":v,"Q3?":v,"Q4?":"x"}));
        assert!(check_answers(&input(5), over).is_err());
        // Multi-byte: 1366 chars is 4098 bytes.
        assert!(check_answers(&input(1), map(json!({"Q0?":"あ".repeat(1366)}))).is_err());
        assert!(check_answers(&input(1), map(json!({"Q0?":"あ".repeat(1365)}))).is_ok());
    }

    #[test]
    fn an_unreadable_request_takes_no_answers() {
        for input in [json!(null), json!({}), json!({"questions":"x"})] {
            assert!(check_answers(&input, map(json!({"Q?":"A"}))).is_err());
            assert!(check_answers(&input, serde_json::Map::new()).is_ok());
        }
    }
}
