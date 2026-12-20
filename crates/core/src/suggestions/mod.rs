//! Suggestions (Issue #347, docs/design.md §24): the local `claude` CLI
//! reviews a session's diff, and what comes back is kept as **suggestions**
//! — line comments and a summary — that a person Accepts or Denies. Nothing
//! here publishes anything: Accept goes through the ordinary pending-review
//! path (`crate::github::add_comment`, docs/design.md §16).
//!
//! The pure parts and the process launch are kept apart so the former can be
//! pinned down by unit tests:
//!
//! - [`commentable`]: which diff rows accept a comment (a port of the web's
//!   `commentableRows`, docs/design.md §16 "配置"), used both to pick the
//!   hunks that are sent and to check what comes back.
//! - [`heading`]: the optional "AI comment" heading put on an accepted
//!   suggestion (docs/design.md §24 "AI のコメントの見出し").
//! - [`input`]: turns a session's diff into the text written to `claude`'s
//!   stdin, with `L<旧>` / `R<新>` line numbers (docs/design.md §24 "入力").
//! - [`prompt`]: the fixed system prompt, the presets and the output schema
//!   (docs/design.md §24 "プロンプト").
//! - [`output`]: parses `claude`'s JSON and checks every comment against
//!   the diff that was sent (docs/design.md §24 "出力の照合").
//! - [`render`]: body/summary Markdown to HTML through a sanitizer that
//!   never lets a link or an image reach the page alive (docs/design.md §24
//!   "描画").
//! - [`run`]: starts `claude` (docs/design.md §24 "呼び方").
//!
//! The wire/DB enums shared by those and by [`crate::store`] live here.

pub mod commentable;
pub mod heading;
pub mod input;
pub mod output;
pub mod prompt;
pub mod render;
pub mod run;

use serde::{Deserialize, Serialize};

/// The longest free text a person types for `claude`, in bytes (after trimming): a Suggestions
/// `custom_prompt` (§24) and a Question's text (§41) share it.
pub const MAX_FREE_TEXT_BYTES: usize = 8 * 1024;

/// Which instruction follows the fixed part of the system prompt
/// (docs/design.md §24 "プロンプト"). Stored as its snake_case name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Preset {
    /// A general code review, in English (the default).
    ReviewEn,
    /// The same review, written in Japanese (`summary` and every `body`).
    ReviewJa,
    /// The user's own text, appended after the fixed part.
    Custom,
}

impl Preset {
    /// The name stored in the database and sent over the wire.
    pub fn as_str(self) -> &'static str {
        match self {
            Preset::ReviewEn => "review_en",
            Preset::ReviewJa => "review_ja",
            Preset::Custom => "custom",
        }
    }

    /// The inverse of [`Preset::as_str`].
    pub fn parse(s: &str) -> Option<Preset> {
        match s {
            "review_en" => Some(Preset::ReviewEn),
            "review_ja" => Some(Preset::ReviewJa),
            "custom" => Some(Preset::Custom),
            _ => None,
        }
    }
}

/// The model handed to `claude --model` (docs/design.md §24 "プロンプト").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Model {
    Opus,
    Sonnet,
}

impl Model {
    /// The value passed to `--model` (and stored, and sent over the wire).
    pub fn as_str(self) -> &'static str {
        match self {
            Model::Opus => "opus",
            Model::Sonnet => "sonnet",
        }
    }

    /// The inverse of [`Model::as_str`].
    pub fn parse(s: &str) -> Option<Model> {
        match s {
            "opus" => Some(Model::Opus),
            "sonnet" => Some(Model::Sonnet),
            _ => None,
        }
    }
}

/// How a run ended up (`suggestion_runs.status`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Running,
    Done,
    Failed,
    Canceled,
}

impl RunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            RunStatus::Running => "running",
            RunStatus::Done => "done",
            RunStatus::Failed => "failed",
            RunStatus::Canceled => "canceled",
        }
    }

    pub fn parse(s: &str) -> Option<RunStatus> {
        match s {
            "running" => Some(RunStatus::Running),
            "done" => Some(RunStatus::Done),
            "failed" => Some(RunStatus::Failed),
            "canceled" => Some(RunStatus::Canceled),
            _ => None,
        }
    }
}

/// A suggestion's decision state (`suggestions.state`). `Accepted` is only
/// ever set by a successful Accept; `Denied` is reversible (Restore).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SuggestionState {
    Open,
    Accepted,
    Denied,
}

impl SuggestionState {
    pub fn as_str(self) -> &'static str {
        match self {
            SuggestionState::Open => "open",
            SuggestionState::Accepted => "accepted",
            SuggestionState::Denied => "denied",
        }
    }

    pub fn parse(s: &str) -> Option<SuggestionState> {
        match s {
            "open" => Some(SuggestionState::Open),
            "accepted" => Some(SuggestionState::Accepted),
            "denied" => Some(SuggestionState::Denied),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enums_round_trip_through_their_stored_names() {
        for p in [Preset::ReviewEn, Preset::ReviewJa, Preset::Custom] {
            assert_eq!(Preset::parse(p.as_str()), Some(p));
            assert_eq!(
                serde_json::to_string(&p).unwrap(),
                format!("\"{}\"", p.as_str())
            );
        }
        for m in [Model::Opus, Model::Sonnet] {
            assert_eq!(Model::parse(m.as_str()), Some(m));
        }
        for s in [
            RunStatus::Running,
            RunStatus::Done,
            RunStatus::Failed,
            RunStatus::Canceled,
        ] {
            assert_eq!(RunStatus::parse(s.as_str()), Some(s));
        }
        for s in [
            SuggestionState::Open,
            SuggestionState::Accepted,
            SuggestionState::Denied,
        ] {
            assert_eq!(SuggestionState::parse(s.as_str()), Some(s));
        }
        assert_eq!(Preset::parse("nope"), None);
    }
}
