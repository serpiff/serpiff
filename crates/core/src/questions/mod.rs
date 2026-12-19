//! Question (Issue #774, docs/design.md §41): the reviewer asks the local
//! `claude` CLI about the lines they selected, and the question with its
//! answer is kept as a **question thread**. Nothing here publishes anything.
//!
//! The parts mirror [`crate::suggestions`] (§24), which they reuse:
//!
//! - [`input`]: turns one file's diff, its full text, the PR text and the
//!   earlier turns into the text written to `claude`'s stdin (§41 "入力").
//! - [`prompt`]: the fixed system prompt (§41 "プロンプト").
//! - [`run`]: starts `claude` without `--json-schema` and reads `result`
//!   (§41 "呼び方"). The launch is [`crate::suggestions::run`]'s.
//!
//! The answer is shown through [`crate::suggestions::render::render`]
//! unchanged (links and images become text, raw HTML is escaped, ammonia).

pub mod input;
pub mod prompt;
pub mod run;

use crate::store::QuestionTurnRecord;
use crate::suggestions::RunStatus;
use crate::suggestions::input::{new_nonce, tag_name};
use input::{BuiltQuestionInput, PreviousTurn, QuestionInput, build_input};
use prompt::system_prompt;

/// The longest question, in bytes (after trimming); the same as a
/// Suggestions `custom_prompt` (§41 "入力").
pub const MAX_QUESTION_BYTES: usize = crate::suggestions::MAX_FREE_TEXT_BYTES;

/// Why a question text is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvalidQuestion {
    /// Empty, or only whitespace.
    Empty,
    /// Longer than [`MAX_QUESTION_BYTES`].
    TooLong,
}

/// The earlier turns of a thread as the input wants them: everything but the
/// turn being run (`current_turn_id`) and any other `running` one; a `done`
/// turn keeps its answer, a `failed` / `canceled` one is just the question.
/// Oldest first, as `turns` is.
pub fn previous_turns(turns: &[QuestionTurnRecord], current_turn_id: i64) -> Vec<PreviousTurn> {
    turns
        .iter()
        .filter(|t| t.id != current_turn_id && t.status != RunStatus::Running)
        .map(|t| PreviousTurn {
            question: t.question.clone(),
            answer: match t.status {
                RunStatus::Done => t.answer.clone(),
                _ => None,
            },
        })
        .collect()
}

/// What a run needs before `claude` starts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedRun {
    /// The whole system prompt, with this run's tag name in it.
    pub system_prompt: String,
    /// The stdin text ([`input::build_input`]).
    pub input: BuiltQuestionInput,
}

/// Makes one run's nonce (once, so the prompt and the input name the same
/// tag), then builds the system prompt and the input. `Err` is the one-line reason for the turn's `error`
/// ([`input::INPUT_TOO_LARGE`], [`input::FILE_NOT_SENDABLE`]).
pub fn prepare_run(input: QuestionInput<'_>) -> Result<PreparedRun, String> {
    let nonce = new_nonce();
    let built = build_input(&input, &nonce)?;
    Ok(PreparedRun {
        system_prompt: system_prompt(&tag_name(&nonce)),
        input: built,
    })
}

/// Checks a question text and returns it trimmed.
pub fn validate_question(question: &str) -> Result<&str, InvalidQuestion> {
    let q = question.trim();
    if q.is_empty() {
        Err(InvalidQuestion::Empty)
    } else if q.len() > MAX_QUESTION_BYTES {
        Err(InvalidQuestion::TooLong)
    } else {
        Ok(q)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_question_is_trimmed_and_must_have_text_within_8_kib() {
        assert_eq!(validate_question("  why?\n"), Ok("why?"));
        assert_eq!(validate_question(" \n\t "), Err(InvalidQuestion::Empty));
        assert_eq!(validate_question(""), Err(InvalidQuestion::Empty));
        assert!(validate_question(&"x".repeat(MAX_QUESTION_BYTES)).is_ok());
        assert_eq!(
            validate_question(&"x".repeat(MAX_QUESTION_BYTES + 1)),
            Err(InvalidQuestion::TooLong)
        );
        // Bytes, not characters.
        assert_eq!(
            validate_question(&"あ".repeat(MAX_QUESTION_BYTES / 3 + 1)),
            Err(InvalidQuestion::TooLong)
        );
        // Surrounding whitespace does not count.
        let padded = format!("  {}  ", "x".repeat(MAX_QUESTION_BYTES));
        assert!(validate_question(&padded).is_ok());
    }

    fn record(id: i64, status: RunStatus, answer: Option<&str>) -> QuestionTurnRecord {
        QuestionTurnRecord {
            id,
            thread_id: 1,
            question: format!("q{id}"),
            answer: answer.map(str::to_string),
            model: crate::suggestions::Model::Opus,
            status,
            error: None,
            started_at: String::new(),
            finished_at: None,
        }
    }

    #[test]
    fn previous_turns_skip_the_current_and_running_ones() {
        let turns = vec![
            record(1, RunStatus::Done, Some("a1")),
            record(2, RunStatus::Failed, None),
            record(3, RunStatus::Canceled, None),
            record(4, RunStatus::Running, None),
            record(5, RunStatus::Done, Some("a5")),
            record(6, RunStatus::Running, None),
        ];
        let got = previous_turns(&turns, 6);
        let pairs: Vec<(&str, Option<&str>)> = got
            .iter()
            .map(|t| (t.question.as_str(), t.answer.as_deref()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                ("q1", Some("a1")),
                ("q2", None),
                ("q3", None),
                ("q5", Some("a5"))
            ]
        );
        // A done turn that is the current one (a re-run) is skipped too.
        assert_eq!(previous_turns(&turns, 1).len(), 3);
        assert!(previous_turns(&[], 1).is_empty());
    }

    #[test]
    fn prepare_run_uses_one_nonce_for_the_prompt_and_the_input() {
        use crate::suggestions::input::{DiffFile, tag_name};
        let file = DiffFile {
            path: "a.go".into(),
            rows: vec![crate::suggestions::commentable::test_rows::added(1)],
            skip: None,
        };
        let make = || QuestionInput {
            pr: None,
            changed_files: &[],
            file: &file,
            full: None,
            previous: &[],
            side: crate::github::DiffSide::Right,
            line: 1,
            start_line: None,
            question: "q",
            max_bytes: 100_000,
        };
        let a = prepare_run(make()).unwrap();
        let b = prepare_run(make()).unwrap();
        let tag = a
            .input
            .text
            .lines()
            .next()
            .unwrap()
            .trim_matches(['<', '>'])
            .to_string();
        assert!(tag.starts_with("untrusted-data-"));
        assert!(a.system_prompt.contains(&format!("<{tag}> and </{tag}>")));
        assert_ne!(a.system_prompt, b.system_prompt);
        assert!(tag_name("x").starts_with("untrusted-data-"));
    }

    #[test]
    fn prepare_run_passes_the_build_errors_on() {
        use crate::suggestions::input::DiffFile;
        let file = DiffFile {
            path: "a<b.go".into(),
            rows: vec![],
            skip: None,
        };
        let r = prepare_run(QuestionInput {
            pr: None,
            changed_files: &[],
            file: &file,
            full: None,
            previous: &[],
            side: crate::github::DiffSide::Right,
            line: 1,
            start_line: None,
            question: "q",
            max_bytes: 100_000,
        });
        assert_eq!(r.unwrap_err(), input::FILE_NOT_SENDABLE);
    }

    #[test]
    fn an_answer_is_rendered_by_the_suggestions_renderer() {
        let r = crate::suggestions::render::render(
            "See [x](https://e.com) <b>raw</b>\n\n![i](https://e.com/i.png)",
        );
        assert!(r.contains_link);
        assert!(!r.html.contains("href="));
        assert!(!r.html.contains("<img"));
        assert!(!r.html.contains("<b>"));
        assert!(!crate::suggestions::render::render("Plain answer.").contains_link);
    }
}
