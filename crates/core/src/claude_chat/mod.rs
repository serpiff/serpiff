//! The Claude chat of the right panel (docs/design.md §47, Issue #960): the
//! pure side of it. `serpiff-server` owns the `claude` processes; this module
//! knows the shapes — what the web sends ([`ClientMessage`]), what is written
//! to `claude`'s stdin ([`input`]), how a line of its stdout becomes an event
//! for the web ([`events::translate_line`]) and how the existing Claude Code
//! sessions of a worktree are found ([`transcript`]).
//!
//! Nothing here starts a process or keeps state, so all of it is tested
//! without `claude`. The transcript format is Claude Code's own and may
//! change: everything that reads it skips what it cannot read.

pub mod attachments;
pub mod events;
pub mod input;
pub mod transcript;

use serde::Deserialize;

pub use attachments::{Attachment, AttachmentInfo, AttachmentKind};
pub use events::{
    AssistantBlock, Denial, EndedRun, GithubEventBrief, ModelInfo, PermissionAnswer, RewindFiles,
    RunPhase, RunTrigger, ServerEvent, SlashCommand, Translator, TurnResult, UsageWindow,
    WorkerBrief, background_task_count, commands_changed, control_response_body, denial_of,
    is_account_error, is_quiet_reply, parse_commands, parse_models, translate_line, turn_result,
    unsupported_control_response, usage_windows,
};
pub use transcript::{
    AgentHistory, SessionSummary, TranscriptKept, UserMessage, find_user_message, list_sessions,
    prompt_label, read_agent_history, read_first_prompt, read_history, read_history_and_prompt,
    read_history_and_prompt_before, remove_project_dir, rewindable_text, running_session_ids,
    transcript_is_elsewhere,
};

/// What the web sends (one JSON object per text frame, docs/design.md §47).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    Start {
        model: String,
        mode: String,
        /// `claude --effort` (docs/design.md §47 "エフォート", Issue #1345);
        /// [`DEFAULT_EFFORT`] when left out.
        #[serde(default = "default_effort")]
        effort: String,
        #[serde(default)]
        resume: Option<Resume>,
    },
    Send {
        text: String,
        #[serde(default)]
        attachments: Vec<Attachment>,
    },
    Permission {
        request_id: String,
        allow: bool,
        #[serde(default)]
        always: bool,
        /// The answers to an AskUserQuestion (docs/design.md §87): question -> answer. Taken as
        /// a plain map so that a value that is not a string is refused by the server
        /// (400 `invalid_request`) instead of failing the whole message and the connection.
        #[serde(default)]
        answers: Option<serde_json::Map<String, serde_json::Value>>,
    },
    SetModel {
        model: String,
    },
    SetMode {
        mode: String,
    },
    SetEffort {
        effort: String,
    },
    Interrupt,
    Stop,
    /// The slash commands and skills of the worktree (docs/design.md §73);
    /// answered with `commands`.
    ListCommands,
    /// What rewinding the code to before message `user_message_id` would
    /// change (docs/design.md §61).
    RewindPreview {
        user_message_id: String,
    },
    /// A sub-agent's conversation, read from its transcript (docs/design.md
    /// §71): by `agent_id`, or by the `tool_use_id` of the `Agent` call that
    /// started it.
    AgentHistory {
        #[serde(default)]
        agent_id: Option<String>,
        #[serde(default)]
        tool_use_id: Option<String>,
    },
    /// Rewind to before message `user_message_id`: the conversation, the
    /// code, or both (at least one).
    Rewind {
        user_message_id: String,
        #[serde(default)]
        conversation: bool,
        #[serde(default)]
        files: bool,
    },
}

/// Continue an existing Claude Code session (`--resume <id>`), as a branch
/// of it (`--fork-session`) when `fork`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, serde::Serialize)]
pub struct Resume {
    pub session_id: String,
    #[serde(default)]
    pub fork: bool,
}

/// The arguments of the throwaway `claude` that is only asked for its slash
/// commands (docs/design.md §73): no model, no permission prompts (nothing is
/// said to it), and no hooks, so that a `/` typed in a worktree runs none of
/// the project's `SessionStart` hooks, and no MCP servers from the project's
/// settings (`--strict-mcp-config` with no `--mcp-config`).
pub fn commands_args() -> Vec<String> {
    [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--settings",
        r#"{"disableAllHooks":true}"#,
        "--strict-mcp-config",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

/// The permission modes the web may choose (`claude --permission-mode`).
pub const PERMISSION_MODES: &[&str] = &[
    "default",
    "acceptEdits",
    "plan",
    "auto",
    "dontAsk",
    "bypassPermissions",
];

/// Whether `mode` is one of [`PERMISSION_MODES`].
pub fn valid_mode(mode: &str) -> bool {
    PERMISSION_MODES.contains(&mode)
}

/// The effort levels the web may choose (`claude --effort`, docs/design.md
/// §47 "エフォート"), lowest first.
pub const EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

/// The effort of a `start` that names none.
pub const DEFAULT_EFFORT: &str = "medium";

fn default_effort() -> String {
    DEFAULT_EFFORT.to_string()
}

/// Whether `effort` is one of [`EFFORT_LEVELS`]. `claude` answers `success`
/// to any value (it ignores a bad one), so the server checks.
pub fn valid_effort(effort: &str) -> bool {
    EFFORT_LEVELS.contains(&effort)
}

/// Whether `model` is fit to be an argument of `--model`: an alias
/// (`opus`) or a full name (`claude-sonnet-5-5`, `opus[1m]`) — never
/// something that looks like a flag.
pub fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 100
        && !model.starts_with('-')
        && model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '[' | ']'))
}

/// Whether `id` can be the uuid of a transcript entry (it becomes an
/// argument, so only a UUID-like shape is let through).
pub fn valid_uuid(id: &str) -> bool {
    valid_session_id(id)
}

/// Whether `id` can be a Claude Code session id (it becomes a file name and
/// an argument, so only a UUID-like shape is let through).
pub fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('-')
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// The arguments of the long-lived `claude` process (everything after the
/// executable; docs/design.md §47 "server"). Unlike Suggestions' and
/// Question's, no isolation flag is among them: this is the user's own
/// Claude Code session, with their CLAUDE.md, MCP servers and settings.
///
/// `resume_at` is the uuid of the transcript entry a resumed conversation
/// ends at (`--resume-session-at`, docs/design.md §61); only with `resume`.
pub fn claude_args(
    model: &str,
    mode: &str,
    effort: &str,
    resume: Option<&Resume>,
    resume_at: Option<&str>,
) -> Vec<String> {
    let mut args: Vec<String> = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
        "--model",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    args.push(model.to_string());
    args.push("--permission-mode".to_string());
    args.push(mode.to_string());
    // Always passed: a model without effort support ignores it (§47).
    args.push("--effort".to_string());
    args.push(effort.to_string());
    if let Some(resume) = resume {
        args.push("--resume".to_string());
        args.push(resume.session_id.clone());
        if resume.fork {
            args.push("--fork-session".to_string());
        }
        if let Some(at) = resume_at {
            args.push("--resume-session-at".to_string());
            args.push(at.to_string());
        }
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_messages_parse() {
        let start: ClientMessage = serde_json::from_str(
            r#"{"type":"start","model":"opus","mode":"default","resume":{"session_id":"abc","fork":true}}"#,
        )
        .unwrap();
        assert_eq!(
            start,
            ClientMessage::Start {
                model: "opus".into(),
                mode: "default".into(),
                effort: "medium".into(),
                resume: Some(Resume {
                    session_id: "abc".into(),
                    fork: true
                })
            }
        );
        let start: ClientMessage =
            serde_json::from_str(r#"{"type":"start","model":"opus","mode":"auto","effort":"max"}"#)
                .unwrap();
        assert_eq!(
            start,
            ClientMessage::Start {
                model: "opus".into(),
                mode: "auto".into(),
                effort: "max".into(),
                resume: None
            }
        );
        assert_eq!(
            serde_json::from_str::<ClientMessage>(r#"{"type":"set_effort","effort":"high"}"#)
                .unwrap(),
            ClientMessage::SetEffort {
                effort: "high".into()
            }
        );
        let perm: ClientMessage =
            serde_json::from_str(r#"{"type":"permission","request_id":"r","allow":true}"#).unwrap();
        assert_eq!(
            perm,
            ClientMessage::Permission {
                request_id: "r".into(),
                allow: true,
                always: false,
                answers: None
            }
        );
        let perm: ClientMessage = serde_json::from_str(
            r#"{"type":"permission","request_id":"r","allow":true,"answers":{"Q?":"A, B"}}"#,
        )
        .unwrap();
        assert_eq!(
            perm,
            ClientMessage::Permission {
                request_id: "r".into(),
                allow: true,
                always: false,
                answers: Some(
                    serde_json::json!({"Q?":"A, B"})
                        .as_object()
                        .unwrap()
                        .clone()
                )
            }
        );
        // A value that is not a string still parses (the server refuses it).
        assert!(
            serde_json::from_str::<ClientMessage>(
                r#"{"type":"permission","request_id":"r","allow":true,"answers":{"Q?":["A"]}}"#
            )
            .is_ok()
        );
        assert_eq!(
            serde_json::from_str::<ClientMessage>(r#"{"type":"interrupt"}"#).unwrap(),
            ClientMessage::Interrupt
        );
        assert_eq!(
            serde_json::from_str::<ClientMessage>(
                r#"{"type":"rewind","user_message_id":"u","conversation":true}"#
            )
            .unwrap(),
            ClientMessage::Rewind {
                user_message_id: "u".into(),
                conversation: true,
                files: false
            }
        );
        assert_eq!(
            serde_json::from_str::<ClientMessage>(
                r#"{"type":"rewind_preview","user_message_id":"u"}"#
            )
            .unwrap(),
            ClientMessage::RewindPreview {
                user_message_id: "u".into()
            }
        );
        assert_eq!(
            serde_json::from_str::<ClientMessage>(r#"{"type":"agent_history","tool_use_id":"t"}"#)
                .unwrap(),
            ClientMessage::AgentHistory {
                agent_id: None,
                tool_use_id: Some("t".into())
            }
        );
        assert_eq!(
            serde_json::from_str::<ClientMessage>(r#"{"type":"list_commands"}"#).unwrap(),
            ClientMessage::ListCommands
        );
        assert!(serde_json::from_str::<ClientMessage>(r#"{"type":"nope"}"#).is_err());
    }

    #[test]
    fn validation_keeps_flags_and_paths_out() {
        assert!(valid_model("opus") && valid_model("claude-sonnet-5-5") && valid_model("opus[1m]"));
        assert!(!valid_model("--dangerously-skip-permissions") && !valid_model("a b"));
        assert!(!valid_model(""));
        assert!(EFFORT_LEVELS.iter().all(|e| valid_effort(e)));
        assert!(!valid_effort("") && !valid_effort("bogus") && !valid_effort("Max"));
        assert!(valid_effort(DEFAULT_EFFORT));
        assert!(valid_mode("acceptEdits") && !valid_mode("bypass"));
        assert!(valid_session_id("630c377f-8fc1-46c3-a281-53b9f5a47f60"));
        assert!(!valid_session_id("../x") && !valid_session_id("--x") && !valid_session_id(""));
    }

    #[test]
    fn args_follow_the_design() {
        let args = claude_args("opus", "default", "medium", None, Some("x"));
        assert_eq!(args[0], "-p");
        assert!(
            args.windows(2)
                .any(|w| w == ["--permission-prompt-tool", "stdio"])
        );
        assert!(args.windows(2).any(|w| w == ["--model", "opus"]));
        assert!(args.windows(2).any(|w| w == ["--effort", "medium"]));
        assert!(!args.iter().any(|a| a == "--resume" || a == "--tools"));
        assert!(!args.iter().any(|a| a == "--resume-session-at"));
        let resume = Resume {
            session_id: "s1".into(),
            fork: true,
        };
        let args = commands_args();
        assert!(
            args.windows(2)
                .any(|w| w == ["--settings", r#"{"disableAllHooks":true}"#])
        );
        assert!(args.iter().any(|a| a == "--strict-mcp-config"));
        assert!(
            !args
                .iter()
                .any(|a| a == "--resume" || a == "--model" || a == "--mcp-config")
        );
        let args = claude_args("opus", "plan", "high", Some(&resume), None);
        assert!(args.windows(2).any(|w| w == ["--resume", "s1"]));
        assert_eq!(args.last().unwrap(), "--fork-session");
        let plain = Resume {
            session_id: "s1".into(),
            fork: false,
        };
        assert!(
            !claude_args("opus", "plan", "high", Some(&plain), None)
                .contains(&"--fork-session".to_string())
        );
        let args = claude_args("opus", "plan", "high", Some(&plain), Some("u-1"));
        assert!(args.windows(2).any(|w| w == ["--resume-session-at", "u-1"]));
    }
}
