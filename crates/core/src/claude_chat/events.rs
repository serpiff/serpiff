//! What the web is sent (docs/design.md §47 "server → web"): a line of
//! `claude`'s stdout repacked into just what the chat draws. The raw line is
//! never forwarded, so a change in `claude`'s internal shapes is absorbed
//! here.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::suggestions::render;

/// One slash command or skill of `claude` (docs/design.md §73), as the web
/// is sent it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SlashCommand {
    pub name: String,
    pub description: String,
    /// `claude`'s `argumentHint`; empty when it has none.
    pub argument_hint: String,
    /// Other names it answers to; empty when it has none.
    pub aliases: Vec<String>,
}

/// One model of `claude`'s `initialize` answer, as far as the effort choice
/// needs it (docs/design.md §47 "エフォート").
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ModelInfo {
    /// The alias or name `--model` takes (`opus`).
    pub value: String,
    /// The model it stands for now (`claude-opus-5-5`); empty when not given.
    pub resolved_model: String,
    /// The effort levels it supports, lowest first; empty: no effort.
    pub effort_levels: Vec<String>,
}

/// How much of a tool's result is sent (bytes, cut on a character boundary).
pub const TOOL_RESULT_LIMIT: usize = 2048;

/// One message to the web (a JSON text frame, `type` in snake case).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerEvent {
    /// `claude`'s `system`/`init`: the session it runs.
    Init {
        session_id: String,
        model: String,
        permission_mode: String,
        cwd: String,
    },
    /// A `start` was taken: everything before it in this connection's view
    /// belongs to the conversation that is gone, and everything after it to
    /// the new one. Kept, so a replay shows it in order. `resume` is what the
    /// `start` continued (the web has no other way to learn it before
    /// `init`, which `claude` prints only once the first message arrives).
    /// `ends`: the scheduled runs' ends of the conversation this `start` continued, oldest
    /// first (docs/design.md §77 "回の終わりの持ち越し"). A `start` clears the events the
    /// server kept, and a run's `ended` is not in the transcript, so a start that continues the
    /// same conversation carries them here. Only runs before this start: the `ended` of a run
    /// that ended earlier never comes again after it. Left out when empty.
    Started {
        resume: Option<super::Resume>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        ends: Vec<EndedRun>,
    },
    /// A message the user sent. `uuid` is the id the message has in Claude
    /// Code's transcript (docs/design.md §61): the one the server gave it
    /// when it was sent, or the one the transcript has for it. Without one
    /// (an old transcript) the message cannot be rewound to. `attachments`
    /// is left out when empty (no contents are carried, docs/design.md §63).
    /// `html` is `text` rendered as a Claude message is ([`render::render_chat`],
    /// docs/design.md §47); empty when `text` is.
    /// `at` is when it was said (UTC, ISO 8601 with milliseconds: [`at_string`]):
    /// when it was sent, or the transcript line's `timestamp`. Left out when
    /// unknown.
    User {
        text: String,
        html: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        uuid: Option<String>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<super::AttachmentInfo>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        at: Option<String>,
    },
    /// A finished message of the model. `text` blocks carry the Markdown and
    /// its HTML ([`render::render_chat`]: http / https links are clickable).
    ///
    /// `agent_id` and `uuid` are set on a sub-agent's message (docs/design.md
    /// §71): it is not kept, and is shown in that sub-agent's view.
    /// `at` is the line's `timestamp` as [`at_string`] reads it (a live line
    /// without one gets the time it was received); left out when unknown.
    Assistant {
        message_id: String,
        content: Vec<AssistantBlock>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        uuid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        at: Option<String>,
    },
    /// The result of a tool call (the first [`TOOL_RESULT_LIMIT`] bytes).
    /// `agent_id` and `uuid` as in [`ServerEvent::Assistant`].
    ToolResult {
        tool_use_id: String,
        content: String,
        truncated: bool,
        is_error: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        uuid: Option<String>,
    },
    /// What a sub-agent was told to do (its first message; docs/design.md
    /// §71). Not kept.
    AgentPrompt {
        agent_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        uuid: Option<String>,
        text: String,
    },
    /// The state of a sub-agent, from `claude`'s `task_started` /
    /// `task_progress` / `task_updated` / `task_notification` (docs/design.md
    /// §71). Only the values the line had are set; the web lays them over
    /// the earlier ones of the same `agent_id`. Kept.
    Task {
        agent_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_use_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        subagent_type: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        background: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        depth: Option<u64>,
        /// `running`, `completed`, `failed` or `killed`.
        status: String,
        /// What it is doing now (`task_progress`'s `description`).
        #[serde(skip_serializing_if = "Option::is_none")]
        activity: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_uses: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tokens: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
    /// The answer to an `agent_history` (docs/design.md §71): the sub-agent's
    /// conversation read from its transcript, tool results included. Not
    /// kept: it is for the connection that asked.
    AgentHistory {
        agent_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_use_id: Option<String>,
        events: Vec<ServerEvent>,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        subagent_type: Option<String>,
    },
    /// The sub-agent asked for by `agent_history` has no transcript to read.
    /// Not kept.
    AgentHistoryUnavailable {
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_use_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
    },
    /// The slash commands and skills of the worktree (docs/design.md §73),
    /// the answer to `list_commands` or a change `claude` told of. `None`:
    /// they could not be had. Not kept.
    Commands { commands: Option<Vec<SlashCommand>> },
    /// A fragment of the text being written; replaced by the `assistant`
    /// event that follows. Plain text.
    Partial { text: String },
    /// `claude` asks whether a tool may run. `always_mode` is the mode "Always
    /// allow" switches the session to, when `claude` offered one.
    PermissionRequest {
        request_id: String,
        tool_name: String,
        tool_use_id: String,
        description: String,
        input: Value,
        always_mode: Option<String>,
        /// What `claude` suggested; kept by the server for the answer.
        #[serde(skip)]
        suggestions: Vec<Value>,
    },
    /// The permission mode: it changed (`claude`'s `system`/`status`:
    /// "Always allow", or a `set_permission_mode`), or, once the
    /// `set_mode` requests that waited for `claude` were all answered, the
    /// mode the server settled on (also when one failed and it is unchanged).
    /// Not kept: the replay carries the mode (`replayed`).
    Mode { mode: String },
    /// The model the server settled on once the `set_model` requests that
    /// waited for `claude` were all answered. Not kept: the replay carries
    /// the model (`replayed`).
    Model { model: String },
    /// The effort the server settled on once the `set_effort` requests that
    /// waited for `claude` were all answered. Not kept: the replay carries
    /// the effort (`replayed`).
    Effort { effort: String },
    /// Which models support which effort levels (docs/design.md §47
    /// "エフォート"), read from `initialize`'s answer. One list for the whole
    /// server; not kept per chat.
    Models { models: Vec<ModelInfo> },
    /// A pending permission request no longer needs an answer.
    PermissionCancelled { request_id: String },
    /// A permission request was answered. Kept, so a replay shows what the
    /// answer was beside the request.
    PermissionAnswered {
        request_id: String,
        answer: PermissionAnswer,
        /// What the user answered to an AskUserQuestion (docs/design.md §87): question -> answer.
        #[serde(skip_serializing_if = "Option::is_none")]
        answers: Option<serde_json::Map<String, Value>>,
    },
    /// A turn ended. `message` is the text of a failed turn; `cost_usd` is
    /// that turn's cost (the server subtracts what `claude` reported before:
    /// its `total_cost_usd` adds up over the process).
    Result {
        subtype: String,
        is_error: bool,
        duration_ms: Option<u64>,
        cost_usd: Option<f64>,
        message: Option<String>,
    },
    /// An API failure `claude` reported as an `assistant` line
    /// (`is_api_error_message`; docs/design.md §47, Issue #1148). `error` is
    /// `claude`'s own value, `message` its text. Kept.
    ApiError { error: String, message: String },
    /// The process ended (or could not start).
    Exited { code: Option<i32>, reason: String },
    /// A `stop` is done: the conversation is forgotten, and whatever this
    /// connection is told after it belongs to the new one (Issue #1174).
    /// Sent once per `stop`, whether anything ran or not, so the web can
    /// drop what the ended conversation still says until then. Not kept.
    Stopped,
    /// A `stop` sent on an earlier connection forgot the conversation this
    /// connection was replayed while it was still being stopped: the web
    /// shows a new conversation. Not kept.
    Forgotten,
    /// The earlier conversation of a resumed session, read from its
    /// transcript.
    History { events: Vec<ServerEvent> },
    /// The transcript could not be read; the conversation goes on without it.
    HistoryUnavailable,
    /// Older events were dropped from the server's memory.
    Omitted,
    /// End of the replay on (re)connecting; the state the web continues from.
    Replayed {
        running: bool,
        busy: bool,
        session_id: Option<String>,
        model: Option<String>,
        permission_mode: Option<String>,
        /// `None` until a conversation is begun (and for one only restored
        /// after a restart): the web's own choice stands.
        effort: Option<String>,
    },
    /// The answer to a `rewind_preview` (docs/design.md §61). Not kept: it
    /// is for the dialog that asked.
    RewindPreview {
        user_message_id: String,
        files: RewindFiles,
    },
    /// A `rewind` was done. `text` is the rewound message's text when the
    /// conversation was rewound (the web puts it back in the input);
    /// `files_changed` how many files the code rewind restored. `late`: it
    /// is the answer that came after the wait for it ended (docs/design.md
    /// §61); no `text`. Not kept.
    Rewound {
        user_message_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        files_changed: usize,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        late: bool,
    },
    /// An unattended run of a bot began or ended (docs/design.md §77, §80). Kept. `trigger` says
    /// what woke the bot: `schedule` (§77: `schedule_id`, `due` the local wall time of the
    /// occurrence, `YYYY-MM-DD HH:MM`) or `worker` (§80: no `schedule_id`; `due` is the local time
    /// of the report, and `workers` lists whose reports the run was given). The end has `outcome`
    /// (`ok`, `no_reply`, `failed`, `denied`), `reason` (failed only), `denials`, and `disabled`
    /// when this failure turned the schedule off (a schedule's run only).
    ScheduledRun {
        phase: RunPhase,
        trigger: RunTrigger,
        #[serde(skip_serializing_if = "Option::is_none")]
        schedule_id: Option<i64>,
        due: String,
        manual: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        outcome: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        denials: Option<Vec<Denial>>,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        disabled: bool,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        workers: Vec<WorkerBrief>,
        /// What the events of a `github` run (§81) are, one by one.
        #[serde(skip_serializing_if = "Vec::is_empty")]
        events: Vec<GithubEventBrief>,
    },
    /// A request of the web was refused (`status` is the HTTP status it
    /// stands for: 400 invalid, 409 conflict).
    Error {
        status: u16,
        code: String,
        message: String,
    },
}

/// What woke the bot of a [`ServerEvent::ScheduledRun`]: a schedule (§77), a stopped worker (§80),
/// events on GitHub (§81) or its look-around (§84, `look_around`: no `schedule_id`, `due` is the
/// run's local time).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RunTrigger {
    Schedule,
    Worker,
    Github,
    LookAround,
}

/// One event of a GitHub run (docs/design.md §81): its kind (`review_requested`, `ci_failed`,
/// `ci_passed`, `comment`, `review`, `review_comment`), `owner/name` and the pull request's number.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GithubEventBrief {
    pub kind: String,
    pub repo: String,
    pub number: u64,
}

/// One worker of a worker report run (docs/design.md §80): the name of its worktree and how it
/// stopped (`finished`, `exited`, `stopped`, `removed`, `interrupted`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WorkerBrief {
    pub name: String,
    pub end: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// An unattended run's end as the chat remembers it (docs/design.md §77, §80): the fields of the
/// `ended` [`ServerEvent::ScheduledRun`] (serialized by the same rules), and `after`, the `uuid`
/// of the user message the run's line goes after (the run's own marker message when its prompt
/// was sent; otherwise the last message the conversation had, `None` when none is known).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EndedRun {
    pub trigger: RunTrigger,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schedule_id: Option<i64>,
    pub due: String,
    pub manual: bool,
    pub outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub denials: Vec<Denial>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub disabled: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub workers: Vec<WorkerBrief>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<GithubEventBrief>,
    pub after: Option<String>,
}

/// The two phases of [`ServerEvent::ScheduledRun`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RunPhase {
    Started,
    Ended,
}

/// A tool call an unattended run was denied (docs/design.md §77).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct Denial {
    pub tool: String,
    /// What it was about: a Bash command's first line, a file (relative to the bot's folder
    /// when inside it), or a short summary.
    pub target: String,
}

/// What an unattended run reads of the `result` line that ended its turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnResult {
    pub subtype: String,
    pub is_error: bool,
    /// The `result` text.
    pub text: String,
    /// `permission_denials`, as tool and input.
    pub denials: Vec<(String, Value)>,
}

/// Reads a stdout line as a turn's `result`; `None` for any other line.
pub fn turn_result(line: &str) -> Option<TurnResult> {
    // Cheap test first: only the result line has this.
    if !line.contains("\"result\"") {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    if str_of(&v, "type") != "result" {
        return None;
    }
    let subtype = str_of(&v, "subtype").to_string();
    let is_error =
        v.get("is_error").and_then(Value::as_bool).unwrap_or(false) || subtype.starts_with("error");
    let denials = v
        .get("permission_denials")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .map(|d| {
                    (
                        str_of(d, "tool_name").to_string(),
                        d.get("tool_input").cloned().unwrap_or(Value::Null),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    Some(TurnResult {
        subtype,
        is_error,
        text: str_of(&v, "result").to_string(),
        denials,
    })
}

/// The longest target of a [`Denial`], in characters.
const DENIAL_TARGET_CHARS: usize = 200;

/// A denied tool call as a [`Denial`]: Bash's command (first line), a file tool's path
/// (relative to `folder` when inside it), else a short summary of the input.
pub fn denial_of(tool: &str, input: &Value, folder: &std::path::Path) -> Denial {
    let string = |key: &str| {
        input
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    };
    let target = if tool == "Bash" {
        string("command")
            .map(|c| c.lines().next().unwrap_or("").to_string())
            .unwrap_or_default()
    } else if let Some(path) = string("file_path").or_else(|| string("notebook_path")) {
        let file = std::path::Path::new(path);
        // Inside the folder as given, or as the file system has it (a link on the way).
        let relative = |base: &std::path::Path| {
            file.strip_prefix(base)
                .ok()
                .and_then(|p| p.to_str())
                .filter(|p| !p.is_empty())
                .map(str::to_string)
        };
        relative(folder)
            .or_else(|| folder.canonicalize().ok().and_then(|real| relative(&real)))
            .unwrap_or_else(|| path.to_string())
    } else {
        [
            "url",
            "pattern",
            "query",
            "path",
            "command",
            "description",
            "prompt",
        ]
        .iter()
        .find_map(|key| string(key))
        .map(|v| v.lines().next().unwrap_or("").to_string())
        .unwrap_or_default()
    };
    let target = if target.chars().count() > DENIAL_TARGET_CHARS {
        let mut cut: String = target.chars().take(DENIAL_TARGET_CHARS).collect();
        cut.push('…');
        cut
    } else {
        target
    };
    Denial {
        tool: tool.to_string(),
        target,
    }
}

/// Whether a reply ends with the quiet word `NO_REPLY` (docs/design.md §77), as Orca reads it:
/// the last word, alone or wrapped in backticks, `*` or `_` and followed by `.` or `!`.
pub fn is_quiet_reply(text: &str) -> bool {
    static QUIET: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    QUIET
        .get_or_init(|| {
            regex::Regex::new(r"(?:^|\s)[`*_]*NO_REPLY[`*_.!]*\s*$").expect("a valid pattern")
        })
        .is_match(text)
}

/// What rewinding the code to a message would do (docs/design.md §61): the
/// answer of `claude`'s `rewind_files` with `dry_run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RewindFiles {
    pub can_rewind: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Paths relative to the worktree (absolute when outside it).
    pub changed: Vec<String>,
    pub insertions: u64,
    pub deletions: u64,
}

impl RewindFiles {
    /// Reads the body of a `rewind_files` answer (`canRewind`,
    /// `filesChanged`, `insertions`, `deletions`, `error`); `roots` are the
    /// forms of the worktree's path that `filesChanged` may be relative to.
    pub fn from_answer(answer: &Value, roots: &[&std::path::Path]) -> RewindFiles {
        let count = |key: &str| answer.get(key).and_then(Value::as_u64).unwrap_or(0);
        let can_rewind = answer
            .get("canRewind")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let error = answer
            .get("error")
            .and_then(Value::as_str)
            .filter(|e| !e.is_empty())
            .map(str::to_string);
        let changed = answer
            .get("filesChanged")
            .and_then(Value::as_array)
            .map(|files| {
                files
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|path| relative_path(path, roots))
                    .collect()
            })
            .unwrap_or_default();
        RewindFiles {
            can_rewind,
            error: if can_rewind {
                None
            } else {
                Some(error.unwrap_or_else(|| "claude cannot rewind the files.".to_string()))
            },
            changed,
            insertions: count("insertions"),
            deletions: count("deletions"),
        }
    }
}

/// `path` relative to the first of `roots` that contains it; as it is
/// otherwise.
fn relative_path(path: &str, roots: &[&std::path::Path]) -> String {
    let p = std::path::Path::new(path);
    for root in roots {
        if let Ok(rest) = p.strip_prefix(root)
            && !rest.as_os_str().is_empty()
        {
            return rest.to_string_lossy().into_owned();
        }
    }
    path.to_string()
}

/// How a permission request was answered. `Always` is "Always allow" that
/// `claude` offered a mode switch for (without one it is `Allowed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionAnswer {
    Allowed,
    Always,
    Denied,
}

/// A part of an `assistant` message.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AssistantBlock {
    Text {
        markdown: String,
        html: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// One usage window of the Claude plan (docs/design.md §60): a `unifiedWindows`
/// entry of a `rate_limit_event`.
#[derive(Debug, Clone, PartialEq)]
pub struct UsageWindow {
    /// `five_hour`, `seven_day`, `seven_day_opus`, ... (as `claude` names it).
    pub key: String,
    /// 0 to 1.
    pub utilization: f64,
    /// Unix seconds.
    pub resets_at: i64,
    /// `allowed` / `allowed_warning` / `rejected`.
    pub status: String,
}

fn usage_window(key: &str, v: &Value) -> Option<UsageWindow> {
    let utilization = v.get("utilization")?.as_f64()?;
    let resets_at = v
        .get("resetsAt")
        .and_then(|r| r.as_i64().or_else(|| r.as_f64().map(|f| f as i64)))?;
    Some(UsageWindow {
        key: key.to_string(),
        utilization,
        resets_at,
        status: str_of(v, "status").to_string(),
    })
}

/// The usage windows of a `rate_limit_event` line (docs/design.md §60).
/// Separate from [`translate_line`]: the web chat never sees them. Windows
/// whose shape cannot be read are skipped; empty for any other line.
pub fn usage_windows(line: &str) -> Vec<UsageWindow> {
    // Most lines are not this event: skip parsing them.
    if !line.contains("\"rate_limit_event\"") {
        return Vec::new();
    }
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    if str_of(&v, "type") != "rate_limit_event" {
        return Vec::new();
    }
    let Some(info) = v.get("rate_limit_info") else {
        return Vec::new();
    };
    let unified = info.get("unifiedWindows").and_then(Value::as_object);
    let mut out: Vec<UsageWindow> = unified
        .into_iter()
        .flatten()
        .filter_map(|(k, w)| usage_window(k, w))
        .collect();
    // `seven_day_opus` and the like come only as the top-level type.
    let top = str_of(info, "rateLimitType");
    if !top.is_empty()
        && !unified.is_some_and(|m| m.contains_key(top))
        && let Some(w) = usage_window(top, info)
    {
        out.push(w);
    }
    out
}

/// Repacks one line of `claude`'s stdout. Empty for lines that are of no
/// interest (hooks, rate limits, sub-agents' drafts, ...) and for ones that
/// are not JSON. Without the memory of [`Translator`]: a sub-agent's final
/// report is shown, but its (empty) tool result is not dropped.
pub fn translate_line(line: &str) -> Vec<ServerEvent> {
    Translator::default().translate(line)
}

/// [`translate_line`] with what it needs to remember between the lines of
/// one process (docs/design.md §71): which tool calls were a sub-agent's
/// `SubagentHandback` (their results are not sent), and which tasks are not
/// sub-agents (their `task_*` lines are not sent).
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Translator {
    handbacks: HashSet<String>,
    other_tasks: HashSet<String>,
    /// The latest tasks that are not sub-agents and ended (the last [`ENDED_TASKS`]): a line
    /// of theirs that comes late is not a sub-agent's either.
    #[serde(default)]
    ended_tasks: std::collections::VecDeque<String>,
}

/// How many ended tasks that are not sub-agents a [`Translator`] remembers.
const ENDED_TASKS: usize = 64;

impl Translator {
    /// How much is remembered (the hand-backs and the tasks that are not sub-agents): a line
    /// that changes the memory changes this, so a caller can tell cheaply.
    pub fn memory_len(&self) -> (usize, usize, usize) {
        (
            self.handbacks.len(),
            self.other_tasks.len(),
            self.ended_tasks.len(),
        )
    }

    pub fn translate(&mut self, line: &str) -> Vec<ServerEvent> {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            return Vec::new();
        };
        // A sub-agent's messages are shown in its own view (docs/design.md
        // §71); its drafts are not, and its permission requests still need
        // an answer (they are below, as the parent's).
        let sub_agent = v.get("parent_tool_use_id").is_some_and(|p| !p.is_null());
        match str_of(&v, "type") {
            "assistant" | "user" if sub_agent => match str_of(&v, "agent_id") {
                "" => Vec::new(),
                agent_id => self.agent_line(&v, agent_id),
            },
            "stream_event" if sub_agent => Vec::new(),
            "system" if str_of(&v, "subtype") == "init" => vec![ServerEvent::Init {
                session_id: str_of(&v, "session_id").to_string(),
                model: str_of(&v, "model").to_string(),
                permission_mode: str_of(&v, "permissionMode").to_string(),
                cwd: str_of(&v, "cwd").to_string(),
            }],
            "system" if str_of(&v, "subtype") == "status" => match str_of(&v, "permissionMode") {
                "" => Vec::new(),
                mode => vec![ServerEvent::Mode {
                    mode: mode.to_string(),
                }],
            },
            "system" => self.task_event(&v).into_iter().collect(),
            "assistant" => assistant_line_event(&v)
                .map(|mut e| {
                    // A live line without a readable time is stamped when received.
                    if let ServerEvent::Assistant { at, .. } = &mut e {
                        at.get_or_insert_with(now_at);
                    }
                    e
                })
                .into_iter()
                .collect(),
            "user" => tool_results(&v, None, None),
            "stream_event" => partial(&v).into_iter().collect(),
            "control_request" => permission_request(&v).into_iter().collect(),
            "control_cancel_request" => match v.get("request_id").and_then(Value::as_str) {
                Some(id) => vec![ServerEvent::PermissionCancelled {
                    request_id: id.to_string(),
                }],
                None => Vec::new(),
            },
            "result" => vec![result(&v)],
            _ => Vec::new(),
        }
    }

    /// An `assistant` / `user` line of sub-agent `agent_id` (a line of
    /// stdout, or of its transcript) as events with the `agent_id` and the
    /// line's `uuid`: the text and tool calls, the instruction as
    /// [`ServerEvent::AgentPrompt`], the final report (`SubagentHandback`) as
    /// text, the tool results too (docs/design.md §71). Lines Claude Code
    /// writes for itself (meta, compact summaries) are left out.
    pub fn agent_line(&mut self, v: &Value, agent_id: &str) -> Vec<ServerEvent> {
        let uuid = v.get("uuid").and_then(Value::as_str).map(str::to_string);
        match str_of(v, "type") {
            "assistant" => build_assistant(v, Some(&mut self.handbacks))
                .map(|(message_id, content)| ServerEvent::Assistant {
                    message_id,
                    content,
                    agent_id: Some(agent_id.to_string()),
                    uuid,
                    at: None,
                })
                .into_iter()
                .collect(),
            "user" => {
                if is_hidden_user_line(v) {
                    return Vec::new();
                }
                if let Some(text) = instruction_text(v) {
                    return vec![ServerEvent::AgentPrompt {
                        agent_id: agent_id.to_string(),
                        uuid,
                        text,
                    }];
                }
                let mut events = tool_results(v, Some(agent_id), uuid.as_deref());
                events.retain(|e| match e {
                    ServerEvent::ToolResult { tool_use_id, .. } => {
                        !self.handbacks.remove(tool_use_id)
                    }
                    _ => true,
                });
                events
            }
            _ => Vec::new(),
        }
    }

    /// A `task_started` / `task_progress` / `task_updated` /
    /// `task_notification` line as a [`ServerEvent::Task`] (docs/design.md
    /// §71). Tasks that are not sub-agents (`task_type` other than
    /// `local_agent`, as given by `task_started`) are left out.
    fn task_event(&mut self, v: &Value) -> Option<ServerEvent> {
        let subtype = str_of(v, "subtype");
        if !matches!(
            subtype,
            "task_started" | "task_progress" | "task_updated" | "task_notification"
        ) {
            return None;
        }
        let agent_id = str_of(v, "task_id");
        if self.other_tasks.contains(agent_id) {
            // The notification is its last word: it moves to the few that ended, which late
            // lines may still name (what is remembered stays small).
            if subtype == "task_notification" {
                self.other_tasks.remove(agent_id);
                self.ended_tasks.push_back(agent_id.to_string());
                if self.ended_tasks.len() > ENDED_TASKS {
                    self.ended_tasks.pop_front();
                }
            }
            return None;
        }
        if self.ended_tasks.iter().any(|ended| ended == agent_id) {
            return None;
        }
        if agent_id.is_empty() {
            return None;
        }
        let text = |key: &str| {
            Some(str_of(v, key))
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        let mut task = ServerEvent::Task {
            agent_id: agent_id.to_string(),
            tool_use_id: text("tool_use_id"),
            description: None,
            subagent_type: text("subagent_type"),
            background: None,
            depth: None,
            status: "running".to_string(),
            activity: None,
            tool_uses: None,
            tokens: None,
            duration_ms: None,
        };
        let ServerEvent::Task {
            description,
            background,
            depth,
            status,
            activity,
            tool_uses,
            tokens,
            duration_ms,
            ..
        } = &mut task
        else {
            unreachable!()
        };
        // `usage` comes with progress and with the end.
        let usage = v.get("usage");
        let num = |key: &str| usage.and_then(|u| u.get(key)).and_then(Value::as_u64);
        *tool_uses = num("tool_uses");
        *tokens = num("total_tokens");
        *duration_ms = num("duration_ms");
        match subtype {
            "task_started" => {
                if v.get("task_type")
                    .and_then(Value::as_str)
                    .is_some_and(|t| t != "local_agent")
                {
                    self.other_tasks.insert(agent_id.to_string());
                    return None;
                }
                *description = text("description");
                *background = v.get("is_backgrounded").and_then(Value::as_bool);
                *depth = v.get("spawn_depth").and_then(Value::as_u64);
            }
            "task_progress" => *activity = text("description"),
            "task_updated" => {
                *status = task_status(str_of(v.get("patch")?, "status"))?;
            }
            _ => {
                *status = task_status(str_of(v, "status"))?;
            }
        }
        Some(task)
    }
}

/// `claude`'s status of a task as [`ServerEvent::Task`]'s. `None` for one
/// that is not an end (a `task_updated` can patch other things).
fn task_status(s: &str) -> Option<String> {
    Some(
        match s {
            "running" | "pending" => "running",
            "completed" => "completed",
            "failed" | "error" => "failed",
            "killed" | "stopped" | "cancelled" => "killed",
            _ => return None,
        }
        .to_string(),
    )
}

/// Whether a `user` line is one Claude Code writes for itself (a system
/// reminder, a compact summary, ...): flagged `isMeta`, `isCompactSummary` or
/// `isVisibleInTranscriptOnly`, as the parent's history leaves them out.
pub fn is_hidden_user_line(v: &Value) -> bool {
    let flag = |key: &str| v.get(key).and_then(Value::as_bool).unwrap_or(false);
    flag("isMeta") || flag("isCompactSummary") || flag("isVisibleInTranscriptOnly")
}

/// The instruction a `user` line of a sub-agent gives (text, not tool
/// results): a string, or its `text` blocks joined. `None` when the line has
/// none (it is tool results).
fn instruction_text(v: &Value) -> Option<String> {
    let content = v.get("message")?.get("content")?;
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) if blocks.iter().any(|b| str_of(b, "type") == "tool_result") => {
            return None;
        }
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| str_of(b, "type") == "text")
            .map(|b| str_of(b, "text"))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    (!text.trim().is_empty()).then_some(text)
}

/// How many background tasks (sub-agents, ...) `claude` says it has, from a
/// `system`/`background_tasks_changed` line (docs/design.md §65). Not an
/// event for the web: [`translate_line`] says nothing for it.
pub fn background_task_count(line: &str) -> Option<usize> {
    let v: Value = serde_json::from_str(line).ok()?;
    if str_of(&v, "type") != "system" || str_of(&v, "subtype") != "background_tasks_changed" {
        return None;
    }
    Some(v.get("tasks").and_then(Value::as_array).map_or(0, Vec::len))
}

/// The commands of a `commands` array (the `initialize` answer's
/// `response.commands`, or `commands_changed`'s `commands`, docs/design.md
/// §73), in the order given. Items with no name are skipped, and so are the
/// internal ones (a name starting with `__`).
pub fn parse_commands(commands: &Value) -> Vec<SlashCommand> {
    let Some(items) = commands.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let name = str_of(item, "name");
            if name.is_empty() || name.starts_with("__") {
                return None;
            }
            let aliases = item
                .get("aliases")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            Some(SlashCommand {
                name: name.to_string(),
                description: str_of(item, "description").to_string(),
                argument_hint: str_of(item, "argumentHint").to_string(),
                aliases,
            })
        })
        .collect()
}

/// The models of an `initialize` answer's `response.models`
/// (docs/design.md §47 "エフォート"), in the order given. An item with no
/// `value` is skipped. `effort_levels` is empty unless `supportsEffort` is
/// true; then it is `supportedEffortLevels` (unknown levels dropped, in the
/// order of [`super::EFFORT_LEVELS`]), or all of them when that is absent.
pub fn parse_models(models: &Value) -> Vec<ModelInfo> {
    let Some(items) = models.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let value = str_of(item, "value");
            if value.is_empty() {
                return None;
            }
            let supports = item.get("supportsEffort").and_then(Value::as_bool) == Some(true);
            let effort_levels = if !supports {
                Vec::new()
            } else if let Some(levels) = item.get("supportedEffortLevels").and_then(Value::as_array)
            {
                super::EFFORT_LEVELS
                    .iter()
                    .filter(|l| levels.iter().any(|v| v.as_str() == Some(l)))
                    .map(|l| l.to_string())
                    .collect()
            } else {
                super::EFFORT_LEVELS.iter().map(|l| l.to_string()).collect()
            };
            Some(ModelInfo {
                value: value.to_string(),
                resolved_model: str_of(item, "resolvedModel").to_string(),
                effort_levels,
            })
        })
        .collect()
}

/// The commands a `system`/`commands_changed` line carries (docs/design.md
/// §73). Not an event for the web: [`translate_line`] says nothing for it.
pub fn commands_changed(line: &str) -> Option<Vec<SlashCommand>> {
    let v: Value = serde_json::from_str(line).ok()?;
    if str_of(&v, "type") != "system" || str_of(&v, "subtype") != "commands_changed" {
        return None;
    }
    Some(parse_commands(v.get("commands")?))
}

/// A `control_response` line of `claude`'s: the id of our request it answers
/// and its body, or `Err(message)` when it failed (docs/design.md §61: the
/// `rewind_files` answer is in the body).
pub fn control_response_body(line: &str) -> Option<(String, Result<Value, String>)> {
    let v: Value = serde_json::from_str(line).ok()?;
    if str_of(&v, "type") != "control_response" {
        return None;
    }
    let response = v.get("response")?;
    let result = if str_of(response, "subtype") == "error" {
        let message = str_of(response, "error");
        Err(if message.is_empty() {
            "claude refused the request.".to_string()
        } else {
            message.to_string()
        })
    } else {
        Ok(response.get("response").cloned().unwrap_or(Value::Null))
    };
    Some((str_of(response, "request_id").to_string(), result))
}

/// The answer to a `control_request` of `claude`'s that is not a permission
/// request (a hook callback, ...), which this chat does not support: without
/// an answer `claude` would wait for it. `None` for every other line.
pub fn unsupported_control_response(line: &str) -> Option<String> {
    let v: Value = serde_json::from_str(line).ok()?;
    if str_of(&v, "type") != "control_request"
        || v.get("request")
            .is_some_and(|r| str_of(r, "subtype") == "can_use_tool")
    {
        return None;
    }
    Some(
        serde_json::json!({
            "type": "control_response",
            "response": {
                "subtype": "error",
                "request_id": str_of(&v, "request_id"),
                "error": "unsupported",
            },
        })
        .to_string(),
    )
}

/// The `error` values that only the user can fix outside the chat (logging
/// in, paying, ...): the process is stopped after the turn so that the next
/// message resumes in a new one. `rate_limit`, `overloaded` and the like
/// pass when sent again, so they are not here (docs/design.md §47).
pub fn is_account_error(error: &str) -> bool {
    matches!(
        error,
        "authentication_failed"
            | "oauth_org_not_allowed"
            | "account_on_hold"
            | "verification_required"
            | "billing_error"
            | "cloud_credential_error"
    )
}

/// An `assistant` line of stdout (`is_api_error_message`) or of a transcript
/// (`isApiErrorMessage`) as [`ServerEvent::ApiError`]; any other line as
/// [`assistant_event`] does.
pub fn assistant_line_event(v: &Value) -> Option<ServerEvent> {
    let flagged = |key: &str| v.get(key).and_then(Value::as_bool).unwrap_or(false);
    if !(flagged("is_api_error_message") || flagged("isApiErrorMessage")) {
        return assistant_event(v);
    }
    let message = v
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .filter(|b| str_of(b, "type") == "text")
                .map(|b| str_of(b, "text"))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();
    let error = match str_of(v, "error") {
        "" => "unknown",
        e => e,
    };
    Some(ServerEvent::ApiError {
        error: error.to_string(),
        message,
    })
}

/// An `assistant` line (stdout or transcript) as an event, if it has text or
/// a tool call (thinking and the like are left out).
pub fn assistant_event(v: &Value) -> Option<ServerEvent> {
    build_assistant(v, None).map(|(message_id, content)| ServerEvent::Assistant {
        message_id,
        content,
        agent_id: None,
        uuid: None,
        at: line_at(v),
    })
}

/// `ts` as UTC with milliseconds and `Z`: `2026-12-03T01:11:02.123Z`.
fn fmt_at(ts: jiff::Timestamp) -> String {
    ts.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// `t` (ISO 8601 with an offset, as in a line's `timestamp`) as [`fmt_at`]
/// has it. `None` if unreadable (a date-time without an offset included).
pub fn at_string(t: &str) -> Option<String> {
    t.parse().ok().map(fmt_at)
}

/// The time of a transcript / stream-json line (its `timestamp`), if readable.
pub fn line_at(v: &Value) -> Option<String> {
    at_string(v.get("timestamp")?.as_str()?)
}

/// The server's clock now, as [`at_string`].
pub fn now_at() -> String {
    fmt_at(jiff::Timestamp::now())
}

/// The message id and blocks of an `assistant` line. With `handbacks` (a
/// sub-agent's line), a `SubagentHandback` call becomes a text block of its
/// `message` and its id is put in `handbacks`.
fn build_assistant(
    v: &Value,
    mut handbacks: Option<&mut HashSet<String>>,
) -> Option<(String, Vec<AssistantBlock>)> {
    let message = v.get("message")?;
    let mut content = Vec::new();
    for block in message.get("content")?.as_array()? {
        let mut text_block = |text: &str| {
            if !text.trim().is_empty() {
                content.push(AssistantBlock::Text {
                    markdown: text.to_string(),
                    html: render::render_chat(text).html,
                });
            }
        };
        match str_of(block, "type") {
            "text" => text_block(str_of(block, "text")),
            "tool_use" => {
                if let Some(handbacks) = handbacks.as_deref_mut()
                    && str_of(block, "name") == "SubagentHandback"
                {
                    handbacks.insert(str_of(block, "id").to_string());
                    text_block(block.get("input").map_or("", |i| str_of(i, "message")));
                    continue;
                }
                content.push(AssistantBlock::ToolUse {
                    id: str_of(block, "id").to_string(),
                    name: str_of(block, "name").to_string(),
                    input: block.get("input").cloned().unwrap_or(Value::Null),
                });
            }
            _ => {}
        }
    }
    if content.is_empty() {
        return None;
    }
    Some((str_of(message, "id").to_string(), content))
}

/// The `tool_result` blocks of a `user` line as events; `agent_id` and
/// `uuid` are put on each.
fn tool_results(v: &Value, agent_id: Option<&str>, uuid: Option<&str>) -> Vec<ServerEvent> {
    let Some(blocks) = v
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    blocks
        .iter()
        .filter(|b| str_of(b, "type") == "tool_result")
        .map(|b| {
            let text = match b.get("content") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Array(parts)) => parts
                    .iter()
                    .filter_map(|p| p.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n"),
                _ => String::new(),
            };
            let (content, truncated) = truncate(&text, TOOL_RESULT_LIMIT);
            ServerEvent::ToolResult {
                tool_use_id: str_of(b, "tool_use_id").to_string(),
                content,
                truncated,
                is_error: b.get("is_error").and_then(Value::as_bool).unwrap_or(false),
                agent_id: agent_id.map(str::to_string),
                uuid: uuid.map(str::to_string),
            }
        })
        .collect()
}

/// The first `limit` bytes of `s` (on a character boundary) and whether
/// anything was cut.
fn truncate(s: &str, limit: usize) -> (String, bool) {
    if s.len() <= limit {
        return (s.to_string(), false);
    }
    let mut end = limit;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    (s[..end].to_string(), true)
}

fn partial(v: &Value) -> Option<ServerEvent> {
    let event = v.get("event")?;
    if str_of(event, "type") != "content_block_delta" {
        return None;
    }
    let delta = event.get("delta")?;
    if str_of(delta, "type") != "text_delta" {
        return None;
    }
    let text = str_of(delta, "text");
    (!text.is_empty()).then(|| ServerEvent::Partial {
        text: text.to_string(),
    })
}

fn permission_request(v: &Value) -> Option<ServerEvent> {
    let request = v.get("request")?;
    if str_of(request, "subtype") != "can_use_tool" {
        return None;
    }
    let suggestions: Vec<Value> = request
        .get("permission_suggestions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    // AskUserQuestion is never "always allowed" (docs/design.md §87): the answer would not say so, and the web would draw it as always.
    let always_mode = if str_of(request, "tool_name") == "AskUserQuestion" {
        None
    } else {
        suggestions
            .iter()
            .find(|s| str_of(s, "type") == "setMode")
            .and_then(|s| s.get("mode").and_then(Value::as_str))
            .map(str::to_string)
    };
    Some(ServerEvent::PermissionRequest {
        request_id: v.get("request_id")?.as_str()?.to_string(),
        tool_name: str_of(request, "tool_name").to_string(),
        tool_use_id: str_of(request, "tool_use_id").to_string(),
        description: str_of(request, "description").to_string(),
        input: request.get("input").cloned().unwrap_or(Value::Null),
        always_mode,
        suggestions,
    })
}

fn result(v: &Value) -> ServerEvent {
    let subtype = str_of(v, "subtype").to_string();
    let is_error =
        v.get("is_error").and_then(Value::as_bool).unwrap_or(false) || subtype.starts_with("error");
    let message = if is_error {
        v.get("result")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    } else {
        None
    };
    ServerEvent::Result {
        subtype,
        is_error,
        duration_ms: v.get("duration_ms").and_then(Value::as_u64),
        cost_usd: v.get("total_cost_usd").and_then(Value::as_f64),
        message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::claude_chat::{AttachmentInfo, AttachmentKind};
    use serde_json::json;

    #[test]
    fn user_event_leaves_out_empty_attachments() {
        let v = serde_json::to_value(ServerEvent::User {
            text: "hi".into(),
            html: "<p>hi</p>\n".into(),
            uuid: None,
            attachments: vec![],
            at: None,
        })
        .unwrap();
        assert_eq!(v, json!({"type":"user","text":"hi","html":"<p>hi</p>\n"}));
        let v = serde_json::to_value(ServerEvent::User {
            text: String::new(),
            html: String::new(),
            uuid: None,
            at: None,
            attachments: vec![AttachmentInfo {
                name: Some("a.png".into()),
                kind: AttachmentKind::Image,
                size: Some(3),
                thumbnail: Some("data:image/jpeg;base64,AA".into()),
            }],
        })
        .unwrap();
        assert_eq!(
            v["attachments"],
            json!([{"name":"a.png","kind":"image","size":3,"thumbnail":"data:image/jpeg;base64,AA"}])
        );
    }

    fn one(line: Value) -> ServerEvent {
        let mut events = translate_line(&line.to_string());
        assert_eq!(events.len(), 1, "{events:?}");
        events.remove(0)
    }

    #[test]
    fn api_error_lines_become_api_error() {
        let line = json!({"type":"assistant","error":"authentication_failed","is_api_error_message":true,
            "message":{"model":"<synthetic>","content":[{"type":"text","text":"Not logged in · Please run /login"}]},
            "parent_tool_use_id":null});
        assert_eq!(
            one(line.clone()),
            ServerEvent::ApiError {
                error: "authentication_failed".into(),
                message: "Not logged in · Please run /login".into()
            }
        );
        assert_eq!(
            serde_json::to_value(one(line)).unwrap(),
            json!({"type":"api_error","error":"authentication_failed","message":"Not logged in · Please run /login"})
        );
        // No `error`: unknown. Transcript spelling too.
        let e = one(json!({"type":"assistant","isApiErrorMessage":true,
            "message":{"content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}}));
        assert_eq!(
            e,
            ServerEvent::ApiError {
                error: "unknown".into(),
                message: "ab".into()
            }
        );
        // A sub-agent's is dropped; an ordinary assistant line is unchanged.
        assert!(
            translate_line(
                r#"{"type":"assistant","is_api_error_message":true,"parent_tool_use_id":"t","message":{"content":[{"type":"text","text":"x"}]}}"#
            )
            .is_empty()
        );
        assert!(matches!(
            one(
                json!({"type":"assistant","is_api_error_message":false,"message":{"id":"m","content":[{"type":"text","text":"hi"}]}})
            ),
            ServerEvent::Assistant { .. }
        ));
    }

    #[test]
    fn account_errors_are_the_six_the_user_fixes() {
        for e in [
            "authentication_failed",
            "oauth_org_not_allowed",
            "account_on_hold",
            "verification_required",
            "billing_error",
            "cloud_credential_error",
        ] {
            assert!(is_account_error(e), "{e}");
        }
        for e in [
            "rate_limit",
            "overloaded",
            "invalid_request",
            "model_not_found",
            "server_error",
            "unknown",
            "max_output_tokens",
            "",
        ] {
            assert!(!is_account_error(e), "{e}");
        }
    }

    #[test]
    fn init() {
        let e = one(
            json!({"type":"system","subtype":"init","session_id":"s1","model":"claude-opus","permissionMode":"default","cwd":"/w","tools":[]}),
        );
        assert_eq!(
            e,
            ServerEvent::Init {
                session_id: "s1".into(),
                model: "claude-opus".into(),
                permission_mode: "default".into(),
                cwd: "/w".into()
            }
        );
        assert!(translate_line(r#"{"type":"system","subtype":"hook_started"}"#).is_empty());
        let tasks = r#"{"type":"system","subtype":"background_tasks_changed","tasks":[{"id":"a"},{"id":"b"}]}"#;
        assert!(translate_line(tasks).is_empty());
        assert_eq!(background_task_count(tasks), Some(2));
        assert_eq!(
            background_task_count(
                r#"{"type":"system","subtype":"background_tasks_changed","tasks":[]}"#
            ),
            Some(0)
        );
        assert_eq!(
            background_task_count(r#"{"type":"system","subtype":"init"}"#),
            None
        );
        // The mode "Always allow" switched to is told as it is.
        assert_eq!(
            one(json!({"type":"system","subtype":"status","permissionMode":"acceptEdits"})),
            ServerEvent::Mode {
                mode: "acceptEdits".into()
            }
        );
        assert!(translate_line(r#"{"type":"system","subtype":"status"}"#).is_empty());
    }

    #[test]
    fn assistant_text_is_rendered_and_tools_kept() {
        let e = one(json!({"type":"assistant","message":{"id":"m1","content":[
            {"type":"thinking","thinking":"hm"},
            {"type":"text","text":"**hi** <script>x</script>"},
            {"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"/a"}}
        ]}}));
        let ServerEvent::Assistant {
            message_id,
            content,
            ..
        } = e
        else {
            panic!()
        };
        assert_eq!(message_id, "m1");
        assert_eq!(content.len(), 2);
        let AssistantBlock::Text { markdown, html } = &content[0] else {
            panic!()
        };
        assert_eq!(markdown, "**hi** <script>x</script>");
        assert!(html.contains("<strong>hi</strong>"));
        assert!(!html.contains("<script>"));
        assert_eq!(
            content[1],
            AssistantBlock::ToolUse {
                id: "t1".into(),
                name: "Read".into(),
                input: json!({"file_path":"/a"})
            }
        );
        // Thinking only: nothing to draw.
        assert!(
            translate_line(
                &json!({"type":"assistant","message":{"id":"m","content":[{"type":"thinking","thinking":"x"}]}})
                    .to_string()
            )
            .is_empty()
        );
    }

    #[test]
    fn assistant_text_links_are_clickable() {
        let e = one(json!({"type":"assistant","message":{"id":"m1","content":[
            {"type":"text","text":"see https://example.com/a。 and [x](mailto:a@b)"}
        ]}}));
        let ServerEvent::Assistant { content, .. } = e else {
            panic!()
        };
        let AssistantBlock::Text { html, .. } = &content[0] else {
            panic!()
        };
        assert!(
            html.contains(r#"<a href="https://example.com/a""#),
            "{html}"
        );
        assert!(
            html.contains(crate::suggestions::render::LINK_CLASS),
            "{html}"
        );
        assert!(!html.contains("href=\"mailto"), "{html}");
    }

    #[test]
    fn tool_results_are_cut_to_2kb_on_a_char_boundary() {
        let long = "あ".repeat(1000); // 3000 bytes
        let e = one(json!({"type":"user","message":{"role":"user","content":[
            {"type":"tool_result","tool_use_id":"t1","content":long,"is_error":true}]}}));
        let ServerEvent::ToolResult {
            content,
            truncated,
            is_error,
            tool_use_id,
            ..
        } = e
        else {
            panic!()
        };
        assert_eq!(tool_use_id, "t1");
        assert!(truncated && is_error);
        assert_eq!(content.len(), 2046);
        // The array form, short.
        let e = one(json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"t2","content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}]}}));
        assert_eq!(
            e,
            ServerEvent::ToolResult {
                tool_use_id: "t2".into(),
                content: "a\nb".into(),
                truncated: false,
                is_error: false,
                agent_id: None,
                uuid: None,
            }
        );
        // A plain user line has nothing to show (the web draws what it sent).
        assert!(
            translate_line(r#"{"type":"user","message":{"role":"user","content":"hi"}}"#)
                .is_empty()
        );
    }

    #[test]
    fn only_text_deltas_are_partials() {
        let e = one(
            json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"He"}}}),
        );
        assert_eq!(e, ServerEvent::Partial { text: "He".into() });
        assert!(
            translate_line(r#"{"type":"stream_event","event":{"type":"message_start"}}"#)
                .is_empty()
        );
        assert!(
            translate_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"x"}}}"#)
                .is_empty()
        );
        // A sub-agent's permission request is still ours to answer.
        assert_eq!(
            translate_line(r#"{"type":"control_request","request_id":"r","parent_tool_use_id":"t","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{}}}"#).len(),
            1
        );
        assert_eq!(
            status_of(
                r#"{"type":"control_response","response":{"subtype":"success","request_id":"a"}}"#
            ),
            Some(("a".to_string(), Ok(())))
        );
        // A sub-agent's own stream is left out.
        assert!(
            translate_line(r#"{"type":"stream_event","parent_tool_use_id":"t","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}}"#)
                .is_empty()
        );
    }

    fn sub(line: Value) -> Vec<ServerEvent> {
        Translator::default().translate(&line.to_string())
    }

    fn assistant_at(line: Value) -> Option<String> {
        let events = sub(line);
        let [ServerEvent::Assistant { at, .. }] = &events[..] else {
            panic!("{events:?}")
        };
        at.clone()
    }

    #[test]
    fn at_of_a_live_assistant_line() {
        let msg = json!({"id":"m","content":[{"type":"text","text":"hi"}]});
        // The line's time, as UTC with milliseconds.
        assert_eq!(
            assistant_at(
                json!({"type":"assistant","timestamp":"2026-12-03T01:11:02.123Z","message":msg})
            ),
            Some("2026-12-03T01:11:02.123Z".into())
        );
        assert_eq!(
            assistant_at(
                json!({"type":"assistant","timestamp":"2026-12-03T10:11:02+09:00","message":msg})
            ),
            Some("2026-12-03T01:11:02.000Z".into())
        );
        // None or unreadable: the time it was received.
        for line in [
            json!({"type":"assistant","message":msg}),
            json!({"type":"assistant","timestamp":"yesterday","message":msg}),
            json!({"type":"assistant","timestamp":5,"message":msg}),
        ] {
            let at = assistant_at(line).expect("received time");
            assert_eq!(at_string(&at).as_deref(), Some(at.as_str()), "{at}");
        }
    }

    #[test]
    fn at_string_edges() {
        assert_eq!(
            at_string("2026-12-03T01:11:02.123456Z").as_deref(),
            Some("2026-12-03T01:11:02.123Z")
        );
        assert_eq!(at_string("2026-12-03T01:11:02"), None);
    }

    #[test]
    fn assistant_event_of_a_line_without_a_readable_time_has_no_at() {
        let msg = json!({"id":"m","content":[{"type":"text","text":"hi"}]});
        let Some(ServerEvent::Assistant { at, .. }) =
            assistant_event(&json!({"type":"assistant","timestamp":"x","message":msg}))
        else {
            panic!()
        };
        assert_eq!(at, None);
    }

    #[test]
    fn at_is_left_out_when_unknown() {
        let v = serde_json::to_value(ServerEvent::Assistant {
            message_id: "m".into(),
            content: vec![],
            agent_id: None,
            uuid: None,
            at: None,
        })
        .unwrap();
        assert!(v.get("at").is_none(), "{v}");
        let v = serde_json::to_value(ServerEvent::Assistant {
            message_id: "m".into(),
            content: vec![],
            agent_id: None,
            uuid: None,
            at: Some("2026-12-03T01:11:02.123Z".into()),
        })
        .unwrap();
        assert_eq!(v["at"], "2026-12-03T01:11:02.123Z");
    }

    #[test]
    fn sub_agent_lines_carry_the_agent_and_uuid() {
        let mut t = Translator::default();
        let mut line = |v: Value| t.translate(&v.to_string());
        // The instruction (text blocks on stdout).
        let events = line(
            json!({"type":"user","parent_tool_use_id":"tu","agent_id":"a1","uuid":"u1",
            "message":{"role":"user","content":[{"type":"text","text":"read a"}]}}),
        );
        assert_eq!(
            events,
            vec![ServerEvent::AgentPrompt {
                agent_id: "a1".into(),
                uuid: Some("u1".into()),
                text: "read a".into()
            }]
        );
        let events = line(
            json!({"type":"assistant","parent_tool_use_id":"tu","agent_id":"a1","uuid":"u2",
            "message":{"id":"m","content":[{"type":"text","text":"hi"},{"type":"thinking","thinking":""},
                {"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"a"}}]}}),
        );
        let [
            ServerEvent::Assistant {
                message_id,
                content,
                agent_id,
                uuid,
                at: _,
            },
        ] = &events[..]
        else {
            panic!("{events:?}")
        };
        assert_eq!((message_id.as_str(), content.len()), ("m", 2));
        assert_eq!(
            (agent_id.as_deref(), uuid.as_deref()),
            (Some("a1"), Some("u2"))
        );
        let events = line(
            json!({"type":"user","parent_tool_use_id":"tu","agent_id":"a1","uuid":"u3",
            "message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"x"}]}}),
        );
        assert!(
            matches!(&events[..], [ServerEvent::ToolResult { agent_id: Some(a), uuid: Some(u), .. }]
            if a == "a1" && u == "u3")
        );
        let json = serde_json::to_value(&events[0]).unwrap();
        assert_eq!(json["agent_id"], "a1");
        // The parent's own lines have neither.
        let json = serde_json::to_value(one(
            json!({"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"x"}]}}),
        ))
        .unwrap();
        assert!(json.get("agent_id").is_none() && json.get("uuid").is_none());
        // Without an agent id there is nowhere to put it; drafts are dropped.
        assert!(sub(json!({"type":"assistant","parent_tool_use_id":"tu","message":{"id":"m","content":[{"type":"text","text":"x"}]}})).is_empty());
    }

    #[test]
    fn the_final_report_is_text_and_its_result_is_not_sent() {
        let mut t = Translator::default();
        let events = t.translate(&json!({"type":"assistant","parent_tool_use_id":"tu","agent_id":"a1","uuid":"u1",
            "message":{"id":"m","content":[{"type":"tool_use","id":"h1","name":"SubagentHandback","input":{"message":"**done**"}}]}}).to_string());
        let [ServerEvent::Assistant { content, .. }] = &events[..] else {
            panic!("{events:?}")
        };
        let [AssistantBlock::Text { markdown, html }] = &content[..] else {
            panic!("{content:?}")
        };
        assert_eq!(markdown, "**done**");
        assert!(html.contains("<strong>done</strong>"));
        let result = json!({"type":"user","parent_tool_use_id":"tu","agent_id":"a1","uuid":"u2",
            "message":{"content":[{"type":"tool_result","tool_use_id":"h1","content":[{"type":"text","text":"{\"success\":true}"}]}]}});
        assert!(t.translate(&result.to_string()).is_empty());
    }

    #[test]
    fn task_lines_become_task_events() {
        let mut t = Translator::default();
        let mut task = |v: Value| t.translate(&v.to_string());
        let started = task(
            json!({"type":"system","subtype":"task_started","task_id":"a1","tool_use_id":"tu",
            "description":"read a","subagent_type":"general-purpose","is_backgrounded":true,"spawn_depth":1,
            "task_type":"local_agent","prompt":"p"}),
        );
        assert_eq!(
            serde_json::to_value(&started[0]).unwrap(),
            json!({"type":"task","agent_id":"a1","tool_use_id":"tu","description":"read a",
                "subagent_type":"general-purpose","background":true,"depth":1,"status":"running"})
        );
        let progress = task(
            json!({"type":"system","subtype":"task_progress","task_id":"a1","tool_use_id":"tu",
            "description":"Reading a.txt","subagent_type":"general-purpose",
            "usage":{"total_tokens":16697,"tool_uses":1,"duration_ms":1834},"last_tool_name":"Read"}),
        );
        assert_eq!(
            serde_json::to_value(&progress[0]).unwrap(),
            json!({"type":"task","agent_id":"a1","tool_use_id":"tu","subagent_type":"general-purpose",
                "status":"running","activity":"Reading a.txt","tool_uses":1,"tokens":16697,"duration_ms":1834})
        );
        let updated = task(
            json!({"type":"system","subtype":"task_updated","task_id":"a1",
            "patch":{"status":"completed","end_time":1}}),
        );
        assert_eq!(
            serde_json::to_value(&updated[0]).unwrap(),
            json!({"type":"task","agent_id":"a1","status":"completed"})
        );
        // A patch that is not a status says nothing.
        assert!(task(json!({"type":"system","subtype":"task_updated","task_id":"a1","patch":{"description":"x"}})).is_empty());
        let notified = task(
            json!({"type":"system","subtype":"task_notification","task_id":"a1",
            "tool_use_id":"tu","status":"failed","summary":"s"}),
        );
        assert_eq!(
            serde_json::to_value(&notified[0]).unwrap(),
            json!({"type":"task","agent_id":"a1","tool_use_id":"tu","status":"failed"})
        );
        // A task that is not a sub-agent is not shown, nor are its later lines.
        assert!(task(json!({"type":"system","subtype":"task_started","task_id":"b1","task_type":"local_bash"})).is_empty());
        assert!(
            task(
                json!({"type":"system","subtype":"task_progress","task_id":"b1","description":"x"})
            )
            .is_empty()
        );
    }

    #[test]
    fn a_task_that_is_not_a_sub_agent_is_forgotten_when_it_ends() {
        let mut translator = Translator::default();
        let mut say = |v: Value| translator.translate(&v.to_string());
        assert!(say(json!({"type":"system","subtype":"task_started","task_id":"b1","task_type":"local_bash"})).is_empty());
        assert!(say(json!({"type":"system","subtype":"task_started","task_id":"b2","task_type":"local_bash"})).is_empty());
        // An update that says it is done is not its end: the notification comes after.
        assert!(say(json!({"type":"system","subtype":"task_updated","task_id":"b1","patch":{"status":"completed"}})).is_empty());
        assert!(say(json!({"type":"system","subtype":"task_notification","task_id":"b1","status":"completed"})).is_empty());
        assert!(say(json!({"type":"system","subtype":"task_notification","task_id":"b2","status":"failed"})).is_empty());
        // Lines that come late are not a sub-agent's.
        assert!(
            say(
                json!({"type":"system","subtype":"task_progress","task_id":"b2","description":"x"})
            )
            .is_empty()
        );
        assert!(say(json!({"type":"system","subtype":"task_notification","task_id":"b1","status":"completed"})).is_empty());
        assert_eq!(translator.memory_len(), (0, 0, 2));
        // Only the latest are remembered.
        for n in 0..70 {
            let id = format!("c{n}");
            for subtype in ["task_started", "task_notification"] {
                let line = json!({"type":"system","subtype":subtype,"task_id":id,
                    "task_type":"local_bash","status":"completed"});
                translator.translate(&line.to_string());
            }
        }
        assert_eq!(translator.memory_len().2, 64);
    }

    #[test]
    fn permission_requests() {
        let e = one(
            json!({"type":"control_request","request_id":"r1","request":{
            "subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},
            "description":"List","tool_use_id":"t1",
            "permission_suggestions":[{"type":"addRules","rules":[]},{"type":"setMode","mode":"acceptEdits","destination":"session"}]}}),
        );
        let ServerEvent::PermissionRequest {
            request_id,
            tool_name,
            always_mode,
            suggestions,
            input,
            ..
        } = &e
        else {
            panic!()
        };
        assert_eq!(request_id, "r1");
        assert_eq!(tool_name, "Bash");
        assert_eq!(input, &json!({"command":"ls"}));
        assert_eq!(always_mode.as_deref(), Some("acceptEdits"));
        assert_eq!(suggestions.len(), 2);
        // AskUserQuestion offers no "always" to the web, whatever claude suggests.
        let ask = one(
            json!({"type":"control_request","request_id":"r2","request":{
            "subtype":"can_use_tool","tool_name":"AskUserQuestion","input":{"questions":[]},"tool_use_id":"t2",
            "permission_suggestions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}]}}),
        );
        let ServerEvent::PermissionRequest { always_mode, .. } = &ask else {
            panic!()
        };
        assert_eq!(always_mode, &None);
        // `suggestions` is not sent to the web.
        let sent = serde_json::to_value(&e).unwrap();
        assert!(sent.get("suggestions").is_none());
        assert_eq!(sent["type"], "permission_request");
        // Other control requests are not ours to answer.
        assert!(
            translate_line(r#"{"type":"control_request","request_id":"r","request":{"subtype":"hook_callback"}}"#)
                .is_empty()
        );
        assert_eq!(
            one(json!({"type":"control_cancel_request","request_id":"r1"})),
            ServerEvent::PermissionCancelled {
                request_id: "r1".into()
            }
        );
    }

    #[test]
    fn permission_answered_is_sent_in_snake_case() {
        for (answer, text) in [
            (PermissionAnswer::Allowed, "allowed"),
            (PermissionAnswer::Always, "always"),
            (PermissionAnswer::Denied, "denied"),
        ] {
            let sent = serde_json::to_value(ServerEvent::PermissionAnswered {
                request_id: "r1".into(),
                answer,
                answers: None,
            })
            .unwrap();
            assert_eq!(
                sent,
                json!({"type":"permission_answered","request_id":"r1","answer":text})
            );
        }
    }

    #[test]
    fn permission_answered_carries_the_answers_of_a_question() {
        let sent = serde_json::to_value(ServerEvent::PermissionAnswered {
            request_id: "r1".into(),
            answer: PermissionAnswer::Allowed,
            answers: json!({"Q?":"A"}).as_object().cloned(),
        })
        .unwrap();
        assert_eq!(
            sent,
            json!({"type":"permission_answered","request_id":"r1","answer":"allowed","answers":{"Q?":"A"}})
        );
    }

    #[test]
    fn the_quiet_word_is_the_last_word() {
        for yes in [
            "NO_REPLY",
            "nothing new.\n\nNO_REPLY",
            "ok `NO_REPLY`",
            "ok **NO_REPLY**.",
            "ok _NO_REPLY_!  \n",
            "x NO_REPLY\n",
        ] {
            assert!(is_quiet_reply(yes), "{yes:?}");
        }
        for no in [
            "",
            "NO_REPLY and more",
            "XNO_REPLY",
            "NO_REPLYX",
            "NO REPLY",
            "no_reply",
            "NO_REPLY first\nthen text",
        ] {
            assert!(!is_quiet_reply(no), "{no:?}");
        }
    }

    #[test]
    fn a_result_line_gives_its_text_and_denials() {
        let line = json!({"type":"result","subtype":"success","is_error":false,"result":"done. NO_REPLY",
            "permission_denials":[
              {"tool_name":"Edit","tool_use_id":"t1","tool_input":{"file_path":"/bots/ann/SOUL.md","old_string":"a"}},
              {"tool_name":"Bash","tool_use_id":"t2","tool_input":{"command":"touch t.txt\nrm x"}}]})
        .to_string();
        let r = turn_result(&line).unwrap();
        assert!(!r.is_error);
        assert_eq!(r.text, "done. NO_REPLY");
        assert_eq!(r.denials.len(), 2);
        let folder = std::path::Path::new("/bots/ann");
        assert_eq!(
            denial_of(&r.denials[0].0, &r.denials[0].1, folder),
            Denial {
                tool: "Edit".into(),
                target: "SOUL.md".into()
            }
        );
        assert_eq!(
            denial_of(&r.denials[1].0, &r.denials[1].1, folder),
            Denial {
                tool: "Bash".into(),
                target: "touch t.txt".into()
            }
        );
        // Outside the folder the path stays; a long command is cut; other tools are summarized.
        assert_eq!(
            denial_of("Write", &json!({"file_path":"/etc/x"}), folder).target,
            "/etc/x"
        );
        let long = denial_of("Bash", &json!({"command":"x".repeat(300)}), folder);
        assert_eq!(long.target.chars().count(), 201);
        assert_eq!(
            denial_of("WebFetch", &json!({"url":"https://a.test/"}), folder).target,
            "https://a.test/"
        );
        assert_eq!(denial_of("Task", &Value::Null, folder).target, "");
        #[cfg(unix)]
        {
            // The folder named through a link, the file by its real path (the folder's real path is tried too).
            let dir = tempfile::tempdir().unwrap();
            let real = dir.path().join("real");
            std::fs::create_dir(&real).unwrap();
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&real, &link).unwrap();
            let real = real.canonicalize().unwrap();
            assert_eq!(
                denial_of("Edit", &json!({"file_path": real.join("SOUL.md")}), &link).target,
                "SOUL.md"
            );
        }

        let bad =
            turn_result(r#"{"type":"result","subtype":"error_during_execution","result":"boom"}"#)
                .unwrap();
        assert!(bad.is_error && bad.denials.is_empty());
        assert!(turn_result(r#"{"type":"assistant","message":{"content":"result"}}"#).is_none());
        assert!(turn_result("not json \"result\"").is_none());
    }

    #[test]
    fn a_started_event_has_ends_only_when_it_carries_some() {
        let plain = serde_json::to_value(ServerEvent::Started {
            resume: None,
            ends: Vec::new(),
        })
        .unwrap();
        assert_eq!(plain, json!({"type":"started","resume":null}));
        let end = EndedRun {
            trigger: RunTrigger::Schedule,
            schedule_id: Some(3),
            due: "2026-11-28 09:00".into(),
            manual: false,
            outcome: "failed".into(),
            reason: Some("timeout".into()),
            denials: Vec::new(),
            disabled: false,
            workers: Vec::new(),
            events: Vec::new(),
            after: None,
        };
        let carried = serde_json::to_value(ServerEvent::Started {
            resume: None,
            ends: vec![end],
        })
        .unwrap();
        assert_eq!(
            carried["ends"],
            json!([{"trigger":"schedule","schedule_id":3,"due":"2026-11-28 09:00","manual":false,"outcome":"failed",
                "reason":"timeout","denials":[],"after":null}])
        );
    }

    #[test]
    fn a_scheduled_run_event_has_the_documented_shape() {
        let started = serde_json::to_value(ServerEvent::ScheduledRun {
            phase: RunPhase::Started,
            trigger: RunTrigger::Schedule,
            schedule_id: Some(3),
            due: "2026-11-28 09:00".into(),
            manual: false,
            outcome: None,
            reason: None,
            denials: None,
            disabled: false,
            workers: Vec::new(),
            events: Vec::new(),
        })
        .unwrap();
        assert_eq!(
            started,
            json!({"type":"scheduled_run","phase":"started","trigger":"schedule","schedule_id":3,"due":"2026-11-28 09:00","manual":false})
        );
        let ended = serde_json::to_value(ServerEvent::ScheduledRun {
            phase: RunPhase::Ended,
            trigger: RunTrigger::Schedule,
            schedule_id: Some(3),
            due: "2026-11-28 09:00".into(),
            manual: true,
            outcome: Some("failed".into()),
            reason: Some("timeout".into()),
            denials: Some(vec![Denial {
                tool: "Edit".into(),
                target: "SOUL.md".into(),
            }]),
            disabled: true,
            workers: Vec::new(),
            events: Vec::new(),
        })
        .unwrap();
        assert_eq!(
            ended,
            json!({"type":"scheduled_run","phase":"ended","trigger":"schedule","schedule_id":3,"due":"2026-11-28 09:00",
                   "manual":true,"outcome":"failed","reason":"timeout",
                   "denials":[{"tool":"Edit","target":"SOUL.md"}],"disabled":true})
        );
    }

    #[test]
    fn a_worker_report_run_event_has_no_schedule_and_lists_the_workers() {
        let started = serde_json::to_value(ServerEvent::ScheduledRun {
            phase: RunPhase::Started,
            trigger: RunTrigger::Worker,
            schedule_id: None,
            due: "2026-11-28 14:05".into(),
            manual: false,
            outcome: None,
            reason: None,
            denials: None,
            disabled: false,
            workers: vec![
                WorkerBrief {
                    name: "i55-callers".into(),
                    end: "finished".into(),
                    reason: None,
                },
                WorkerBrief {
                    name: "i56-x".into(),
                    end: "exited".into(),
                    reason: Some("claude exited with code 3".into()),
                },
            ],
            events: Vec::new(),
        })
        .unwrap();
        assert_eq!(
            started,
            json!({"type":"scheduled_run","phase":"started","trigger":"worker",
                   "due":"2026-11-28 14:05","manual":false,
                   "workers":[{"name":"i55-callers","end":"finished"},
                              {"name":"i56-x","end":"exited","reason":"claude exited with code 3"}]})
        );
    }

    #[test]
    fn a_github_run_event_has_no_schedule_and_lists_the_events() {
        let started = serde_json::to_value(ServerEvent::ScheduledRun {
            phase: RunPhase::Started,
            trigger: RunTrigger::Github,
            schedule_id: None,
            due: "2026-11-28 14:05".into(),
            manual: false,
            outcome: None,
            reason: None,
            denials: None,
            disabled: false,
            workers: Vec::new(),
            events: vec![GithubEventBrief {
                kind: "ci_failed".into(),
                repo: "noi/serpiff".into(),
                number: 1390,
            }],
        })
        .unwrap();
        assert_eq!(
            started,
            json!({"type":"scheduled_run","phase":"started","trigger":"github",
                   "due":"2026-11-28 14:05","manual":false,
                   "events":[{"kind":"ci_failed","repo":"noi/serpiff","number":1390}]})
        );
    }

    #[test]
    fn results() {
        let ok = one(
            json!({"type":"result","subtype":"success","is_error":false,"duration_ms":1234,"total_cost_usd":0.25,"result":"done"}),
        );
        assert_eq!(
            ok,
            ServerEvent::Result {
                subtype: "success".into(),
                is_error: false,
                duration_ms: Some(1234),
                cost_usd: Some(0.25),
                message: None
            }
        );
        let bad = one(
            json!({"type":"result","subtype":"error_during_execution","is_error":true,"result":"boom"}),
        );
        assert_eq!(
            bad,
            ServerEvent::Result {
                subtype: "error_during_execution".into(),
                is_error: true,
                duration_ms: None,
                cost_usd: None,
                message: Some("boom".into())
            }
        );
    }

    /// `control_response_body` as only the outcome.
    fn status_of(line: &str) -> Option<(String, Result<(), String>)> {
        control_response_body(line).map(|(id, r)| (id, r.map(|_| ())))
    }

    #[test]
    fn unsupported_requests_get_an_error_answer_and_failed_controls_are_told() {
        let line =
            r#"{"type":"control_request","request_id":"r9","request":{"subtype":"hook_callback"}}"#;
        let answer: Value =
            serde_json::from_str(&unsupported_control_response(line).unwrap()).unwrap();
        assert_eq!(answer["response"]["subtype"], "error");
        assert_eq!(answer["response"]["request_id"], "r9");
        let perm =
            r#"{"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool"}}"#;
        assert!(unsupported_control_response(perm).is_none());
        assert!(unsupported_control_response(r#"{"type":"result"}"#).is_none());
        let failed = status_of(
            r#"{"type":"control_response","response":{"subtype":"error","request_id":"serpiff-1","error":"bad model"}}"#,
        );
        assert_eq!(
            failed,
            Some(("serpiff-1".to_string(), Err("bad model".to_string())))
        );
        // Not an event for the web by itself.
        assert!(
            translate_line(
                r#"{"type":"control_response","response":{"subtype":"error","request_id":"a","error":"x"}}"#
            )
            .is_empty()
        );
        assert!(
            translate_line(
                r#"{"type":"control_response","response":{"subtype":"success","request_id":"a"}}"#
            )
            .is_empty()
        );
    }

    #[test]
    fn garbage_is_ignored() {
        assert!(translate_line("not json").is_empty());
        assert!(translate_line("").is_empty());
        assert!(translate_line(r#"{"type":"rate_limit_event"}"#).is_empty());
    }

    #[test]
    fn usage_windows_reads_the_measured_line() {
        let line = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1795028400,"rateLimitType":"seven_day","overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false,"unifiedWindows":{"seven_day":{"utilization":0.02,"resetsAt":1795028400,"status":"allowed"}}}}"#;
        assert_eq!(
            usage_windows(line),
            vec![UsageWindow {
                key: "seven_day".into(),
                utilization: 0.02,
                resets_at: 1795028400,
                status: "allowed".into()
            }]
        );
        assert!(translate_line(line).is_empty());
    }

    #[test]
    fn usage_windows_reads_several_and_skips_unreadable_ones() {
        let line = r#"{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"seven_day","unifiedWindows":{"seven_day":{"utilization":0.5,"resetsAt":10,"status":"allowed_warning"},"seven_day_overage_included":{"utilization":0.0,"resetsAt":20,"status":"allowed"},"five_hour":{"utilization":"x","resetsAt":5},"bad":{"utilization":0.1}}}}"#;
        let mut keys: Vec<_> = usage_windows(line).into_iter().map(|w| w.key).collect();
        keys.sort();
        assert_eq!(keys, ["seven_day", "seven_day_overage_included"]);
    }

    #[test]
    fn usage_windows_adds_the_top_level_type_when_it_is_not_in_unified_windows() {
        let with = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","resetsAt":99,"utilization":0.9,"rateLimitType":"seven_day_opus","unifiedWindows":{"seven_day":{"utilization":0.02,"resetsAt":10,"status":"allowed"}}}}"#;
        let w = usage_windows(with);
        assert_eq!(w.len(), 2);
        let opus = w.iter().find(|w| w.key == "seven_day_opus").unwrap();
        assert_eq!(
            (opus.utilization, opus.resets_at, opus.status.as_str()),
            (0.9, 99, "allowed_warning")
        );
        // No utilization: not added.
        let without = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":99,"rateLimitType":"seven_day_opus","unifiedWindows":{"seven_day":{"utilization":0.02,"resetsAt":10,"status":"allowed"}}}}"#;
        assert_eq!(usage_windows(without).len(), 1);
        // The name is in unifiedWindows: not doubled (and the inner value wins).
        let same = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":99,"utilization":0.9,"rateLimitType":"seven_day","unifiedWindows":{"seven_day":{"utilization":0.02,"resetsAt":10,"status":"allowed"}}}}"#;
        let w = usage_windows(same);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].utilization, 0.02);
    }

    #[test]
    fn usage_windows_reads_integer_utilization_and_fractional_resets_at() {
        let line = r#"{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"five_hour":{"utilization":0,"resetsAt":10.0,"status":"allowed"}}}}"#;
        let w = usage_windows(line);
        assert_eq!(w.len(), 1);
        assert_eq!((w[0].utilization, w[0].resets_at), (0.0, 10));
    }

    #[test]
    fn usage_windows_is_empty_for_other_lines() {
        assert!(usage_windows("not json").is_empty());
        assert!(usage_windows(r#"{"type":"result"}"#).is_empty());
        assert!(usage_windows(r#"{"type":"rate_limit_event"}"#).is_empty());
    }

    #[test]
    fn a_rewind_answer_becomes_files_relative_to_the_worktree() {
        use std::path::Path;
        let roots = [Path::new("/real/wt"), Path::new("/link/wt")];
        let files = RewindFiles::from_answer(
            &json!({"canRewind":true,"filesChanged":["/real/wt/a.txt","/link/wt/d/b.txt","/elsewhere/c"],"insertions":1,"deletions":2}),
            &roots,
        );
        assert_eq!(
            files,
            RewindFiles {
                can_rewind: true,
                error: None,
                changed: vec!["a.txt".into(), "d/b.txt".into(), "/elsewhere/c".into()],
                insertions: 1,
                deletions: 2
            }
        );
        let failed = RewindFiles::from_answer(
            &json!({"canRewind":false,"error":"No file checkpoint found for this message."}),
            &roots,
        );
        assert!(!failed.can_rewind && failed.changed.is_empty());
        assert_eq!(
            failed.error.as_deref(),
            Some("No file checkpoint found for this message.")
        );
        let json = serde_json::to_value(ServerEvent::RewindPreview {
            user_message_id: "u".into(),
            files,
        })
        .unwrap();
        assert_eq!(json["type"], "rewind_preview");
        assert_eq!(json["files"]["can_rewind"], true);
        assert!(json["files"].get("error").is_none());
    }

    #[test]
    fn control_response_bodies() {
        let ok = r#"{"type":"control_response","response":{"subtype":"success","request_id":"r","response":{"canRewind":true}}}"#;
        let (id, body) = control_response_body(ok).unwrap();
        assert_eq!(id, "r");
        assert_eq!(body.unwrap()["canRewind"], true);
        let err = r#"{"type":"control_response","response":{"subtype":"error","request_id":"r","error":"no"}}"#;
        assert_eq!(control_response_body(err).unwrap().1, Err("no".to_string()));
        assert!(control_response_body(r#"{"type":"result"}"#).is_none());
    }

    #[test]
    fn commands_are_read_from_a_change_and_from_an_initialize_answer() {
        let line = r#"{"type":"system","subtype":"commands_changed","commands":[
            {"name":"code-review","description":"Review (user)","argumentHint":"[level]","aliases":["review"],"builtin":true},
            {"name":"__internal","description":"x"},
            {"name":"docx"},
            {"description":"nameless"}]}"#
            .replace('\n', "");
        let commands = commands_changed(&line).unwrap();
        assert_eq!(
            commands,
            vec![
                SlashCommand {
                    name: "code-review".into(),
                    description: "Review (user)".into(),
                    argument_hint: "[level]".into(),
                    aliases: vec!["review".into()],
                },
                SlashCommand {
                    name: "docx".into(),
                    description: String::new(),
                    argument_hint: String::new(),
                    aliases: vec![],
                },
            ]
        );
        // Not an event for the web.
        assert!(translate_line(&line).is_empty());
        assert!(commands_changed(r#"{"type":"system","subtype":"init"}"#).is_none());
        assert!(commands_changed(r#"{"type":"system","subtype":"commands_changed"}"#).is_none());

        let answer = r#"{"type":"control_response","response":{"subtype":"success","request_id":"i","response":{"commands":[{"name":"a","description":"d","argumentHint":"h"},{"name":"__b"}]}}}"#;
        let (id, body) = control_response_body(answer).unwrap();
        assert_eq!(id, "i");
        let commands = parse_commands(&body.unwrap()["commands"]);
        assert_eq!(commands.len(), 1);
        assert_eq!(commands[0].name, "a");
        assert_eq!(commands[0].argument_hint, "h");
        assert!(parse_commands(&Value::Null).is_empty());
    }

    #[test]
    fn the_commands_event_serializes_with_null_for_a_failure() {
        let ok = ServerEvent::Commands {
            commands: Some(vec![SlashCommand {
                name: "a".into(),
                description: "d".into(),
                argument_hint: "h".into(),
                aliases: vec!["b".into()],
            }]),
        };
        assert_eq!(
            serde_json::to_value(&ok).unwrap(),
            serde_json::json!({"type":"commands","commands":[{"name":"a","description":"d","argument_hint":"h","aliases":["b"]}]})
        );
        assert_eq!(
            serde_json::to_value(ServerEvent::Commands { commands: None }).unwrap(),
            serde_json::json!({"type":"commands","commands":null})
        );
    }

    #[test]
    fn models_are_read_from_the_initialize_answer() {
        let body = serde_json::json!({"models":[
            {"value":"opus","resolvedModel":"claude-opus-5-5","supportsEffort":true,
             "supportedEffortLevels":["max","low","bogus","high"]},
            {"value":"sonnet","resolvedModel":"claude-sonnet-5-5","supportsEffort":true},
            {"value":"claude-haiku-4-5-20251001","resolvedModel":"claude-haiku-4-5-20251001"},
            {"value":"x","supportsEffort":false,"supportedEffortLevels":["low"]},
            {"resolvedModel":"nameless","supportsEffort":true},
            "junk"
        ]});
        let models = parse_models(&body["models"]);
        assert_eq!(models.len(), 4);
        assert_eq!(models[0].effort_levels, ["low", "high", "max"]);
        assert_eq!(models[1].effort_levels.len(), 5);
        assert_eq!(models[1].resolved_model, "claude-sonnet-5-5");
        assert!(models[2].effort_levels.is_empty());
        assert!(models[3].effort_levels.is_empty() && models[3].resolved_model.is_empty());
        assert!(parse_models(&Value::Null).is_empty());
    }

    #[test]
    fn effort_and_models_events_serialize() {
        assert_eq!(
            serde_json::to_value(ServerEvent::Effort {
                effort: "high".into()
            })
            .unwrap(),
            serde_json::json!({"type":"effort","effort":"high"})
        );
        assert_eq!(
            serde_json::to_value(ServerEvent::Models {
                models: vec![ModelInfo {
                    value: "opus".into(),
                    resolved_model: "claude-opus-5-5".into(),
                    effort_levels: vec!["low".into()],
                }]
            })
            .unwrap(),
            serde_json::json!({"type":"models","models":[{"value":"opus","resolved_model":"claude-opus-5-5","effort_levels":["low"]}]})
        );
        let replayed = serde_json::to_value(ServerEvent::Replayed {
            running: false,
            busy: false,
            session_id: None,
            model: None,
            permission_mode: None,
            effort: Some("medium".into()),
        })
        .unwrap();
        assert_eq!(replayed["effort"], "medium");
        let replayed = serde_json::to_value(ServerEvent::Replayed {
            running: false,
            busy: false,
            session_id: None,
            model: None,
            permission_mode: None,
            effort: None,
        })
        .unwrap();
        assert!(replayed["effort"].is_null());
    }
}
