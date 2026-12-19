//! Reads `claude`'s answer and checks it against the diff that was sent
//! (docs/design.md §24 "出力の照合").
//!
//! The model is told which lines it may comment on, but nothing it says is
//! trusted: every comment is checked against the same rows
//! ([`super::commentable`]) the input was built from, and whatever does not
//! fit is dropped and counted, never guessed at or moved.

use std::collections::{HashMap, HashSet};

use serde::Deserialize;

use super::commentable::{commentable_rows, hunks};
use super::input::DiffFile;
use crate::diff::DiffRow;
use crate::github::DiffSide;

/// `claude`'s answer, as the schema ([`super::prompt::output_schema`])
/// describes it.
#[derive(Debug, Clone, Deserialize)]
pub struct ModelOutput {
    pub summary: String,
    pub comments: Vec<ModelComment>,
}

/// One comment as the model wrote it. `side` stays a string here so a
/// lower-case `right` is still understood ([`reconcile`] parses it).
#[derive(Debug, Clone, Deserialize)]
pub struct ModelComment {
    pub path: String,
    pub side: String,
    pub line: i64,
    #[serde(default)]
    pub start_line: Option<i64>,
    pub body: String,
}

/// What a run keeps: the checked comments and the summary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reconciled {
    /// Trimmed summary, cut to [`Limits::max_summary_chars`].
    pub summary: String,
    /// Comments that landed on a commentable line, in the model's order.
    pub comments: Vec<ProposedComment>,
    /// How many of the model's comments were thrown away (bad position,
    /// empty or overlong body, a repeat of an existing suggestion or of an
    /// earlier comment of the answer, or beyond the limit).
    pub dropped: u32,
}

/// A comment that passed the checks. `side` uses the same values as the
/// comments API (`left` / `right`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProposedComment {
    pub path: String,
    pub side: DiffSide,
    pub line: u32,
    pub start_line: Option<u32>,
    pub body: String,
}

/// A suggestion that already exists for the diff being reviewed, as
/// [`reconcile`] needs it to recognise a repeat.
#[derive(Debug, Clone)]
pub struct KnownComment {
    pub path: String,
    pub side: DiffSide,
    pub line: u32,
    pub body: String,
}

/// The size limits from `[suggestions]`.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub max_comments: usize,
    pub max_body_chars: usize,
    /// The summary is cut (not dropped) past this.
    pub max_summary_chars: usize,
}

impl Limits {
    /// Limits for a config: the summary gets twice a comment's room.
    pub fn from_config(c: &crate::config::SuggestionsConfig) -> Limits {
        Limits {
            max_comments: c.max_comments,
            max_body_chars: c.max_body_chars,
            max_summary_chars: c.max_body_chars.saturating_mul(2),
        }
    }
}

/// `(side, line)` -> the hunk it is in, for one file.
pub(super) type PositionMap = HashMap<(DiffSide, u32), usize>;

pub(super) fn positions(rows: &[DiffRow]) -> PositionMap {
    let commentable = commentable_rows(rows);
    let mut map = PositionMap::new();
    for (hunk_index, hunk) in hunks(rows).into_iter().enumerate() {
        for i in hunk {
            let Some(sides) = commentable.get(&i) else {
                continue;
            };
            let row = &rows[i];
            if sides.left
                && let Some(l) = &row.left
            {
                map.insert((DiffSide::Left, l.number), hunk_index);
            }
            if sides.right
                && let Some(r) = &row.right
            {
                map.insert((DiffSide::Right, r.number), hunk_index);
            }
        }
    }
    map
}

/// Whether `(side, line)` is a row that accepts a comment in `rows`, and, for
/// a range, `start_line` is an earlier commentable row of the same side in
/// the same hunk: the test a comment from the model passes in [`reconcile`],
/// which Question applies to the lines the reader picked (docs/design.md §41).
pub fn is_commentable_position(
    rows: &[DiffRow],
    side: DiffSide,
    line: u32,
    start_line: Option<u32>,
) -> bool {
    let pos = positions(rows);
    let Some(hunk) = pos.get(&(side, line)) else {
        return false;
    };
    start_line.is_none_or(|s| s < line && pos.get(&(side, s)) == Some(hunk))
}

fn parse_side(s: &str) -> Option<DiffSide> {
    match s.trim().to_ascii_uppercase().as_str() {
        "LEFT" => Some(DiffSide::Left),
        "RIGHT" => Some(DiffSide::Right),
        _ => None,
    }
}

fn to_line(n: i64) -> Option<u32> {
    u32::try_from(n).ok().filter(|&n| n >= 1)
}

/// A body for comparing: surrounding whitespace removed and every run of
/// whitespace (newlines included) made one space.
fn normalize_body(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

type Identity = (String, DiffSide, u32, String);

fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// Checks `output` against `sent` (the files whose hunks were actually
/// written to the input; anything else is "not in the diff" as far as the
/// model's answer goes).
///
/// - a comment whose `path` is not a sent file, or whose `side` / `line` is
///   not a commentable row, is dropped;
/// - a bad `start_line` (not before `line`, not a commentable row on the
///   same side, or in a different hunk) only loses the range: the comment
///   stays as a single-line one;
/// - an empty body, a body past `max_body_chars`, and every comment past
///   `max_comments` (counted in the model's order) are dropped;
/// - a comment with the same path, side, line and body (whitespace-insensitive,
///   `start_line` ignored) as one of `known`, or as an earlier comment of this
///   answer, is dropped. It counts in `dropped` but does not use up a
///   `max_comments` place.
pub fn reconcile(
    output: ModelOutput,
    sent: &[&DiffFile],
    known: &[KnownComment],
    limits: Limits,
) -> Reconciled {
    let by_path: HashMap<&str, PositionMap> = sent
        .iter()
        .map(|f| (f.path.as_str(), positions(&f.rows)))
        .collect();

    let mut seen: HashSet<Identity> = known
        .iter()
        .map(|k| (k.path.clone(), k.side, k.line, normalize_body(&k.body)))
        .collect();
    let mut comments = Vec::new();
    let mut dropped = 0u32;
    for c in output.comments {
        let body = c.body.trim();
        let checked = (|| {
            if body.is_empty() || body.chars().count() > limits.max_body_chars {
                return None;
            }
            let pos = by_path.get(c.path.as_str())?;
            let side = parse_side(&c.side)?;
            let line = to_line(c.line)?;
            let hunk = *pos.get(&(side, line))?;
            let start_line = c
                .start_line
                .and_then(to_line)
                .filter(|&s| s < line && pos.get(&(side, s)) == Some(&hunk));
            Some(ProposedComment {
                path: c.path.clone(),
                side,
                line,
                start_line,
                body: body.to_string(),
            })
        })();
        let Some(p) = checked else {
            dropped += 1;
            continue;
        };
        let identity = (p.path.clone(), p.side, p.line, normalize_body(&p.body));
        if seen.contains(&identity) || comments.len() >= limits.max_comments {
            dropped += 1;
            continue;
        }
        seen.insert(identity);
        comments.push(p);
    }

    Reconciled {
        summary: truncate_chars(output.summary.trim(), limits.max_summary_chars),
        comments,
        dropped,
    }
}

/// Parses `claude -p --output-format json`'s stdout into its one `result`
/// object (`{"type":"result","is_error":…,"result":"…",…}`); an array of
/// messages (older CLIs) is accepted too, taking its `result` element.
/// `is_error` becomes `Err("claude failed: …")`. `Err` is the one-line reason
/// shown in the run's `error`. Shared by Suggestions ([`parse_claude_stdout`])
/// and Question (docs/design.md §41 "呼び方").
pub fn parse_claude_result(stdout: &str) -> Result<serde_json::Value, String> {
    let value: serde_json::Value = serde_json::from_str(stdout.trim())
        .map_err(|e| format!("claude printed invalid JSON: {e}"))?;
    let result = match value {
        serde_json::Value::Array(items) => items
            .into_iter()
            .rev()
            .find(|v| v.get("type").and_then(|t| t.as_str()) == Some("result"))
            .ok_or_else(|| "claude printed no result message".to_string())?,
        other => other,
    };
    if result.get("is_error").and_then(|v| v.as_bool()) == Some(true) {
        let text = result
            .get("result")
            .and_then(|v| v.as_str())
            .unwrap_or("claude reported an error");
        return Err(one_line(&format!("claude failed: {text}")));
    }
    Ok(result)
}

/// Parses `claude -p --output-format json`'s stdout into the model's
/// answer: the `structured_output` of the result object
/// (docs/design.md §24 "呼び方"). `Err` is the one-line reason shown in the
/// run's `error`.
pub fn parse_claude_stdout(stdout: &str) -> Result<ModelOutput, String> {
    let result = parse_claude_result(stdout)?;
    let structured = result
        .get("structured_output")
        .filter(|v| !v.is_null())
        .ok_or_else(|| "claude returned no structured output".to_string())?;
    serde_json::from_value(structured.clone())
        .map_err(|e| one_line(&format!("claude's output did not match the schema: {e}")))
}

/// Collapses `s` to one line of at most [`MAX_ERROR_CHARS`] characters — the
/// shape every run `error` has.
pub fn one_line(s: &str) -> String {
    let joined = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if joined.chars().count() > MAX_ERROR_CHARS {
        let mut cut: String = joined.chars().take(MAX_ERROR_CHARS).collect();
        cut.push('…');
        cut
    } else {
        joined
    }
}

/// The longest run `error` kept, in characters.
pub const MAX_ERROR_CHARS: usize = 300;

#[cfg(test)]
mod tests {
    use super::super::commentable::test_rows::*;
    use super::*;

    fn file(path: &str, rows: Vec<DiffRow>) -> DiffFile {
        DiffFile {
            path: path.to_string(),
            rows,
            skip: None,
        }
    }

    fn limits() -> Limits {
        Limits {
            max_comments: 10,
            max_body_chars: 100,
            max_summary_chars: 50,
        }
    }

    fn comment(path: &str, side: &str, line: i64, start: Option<i64>, body: &str) -> ModelComment {
        ModelComment {
            path: path.to_string(),
            side: side.to_string(),
            line,
            start_line: start,
            body: body.to_string(),
        }
    }

    fn out(comments: Vec<ModelComment>) -> ModelOutput {
        ModelOutput {
            summary: "  sum  ".to_string(),
            comments,
        }
    }

    /// Rows: ctx(1,1) removed(2) added(2) ctx(3,3); one hunk.
    fn sample() -> DiffFile {
        file(
            "a.go",
            vec![context(1, 1), removed(2), added(2), context(3, 3)],
        )
    }

    #[test]
    fn a_position_must_be_a_commentable_row_and_a_range_must_stay_in_one_hunk() {
        // Rows: R1 (added) ... a long run of context ... R20 (added). The
        // two changes are more than 2 * CONTEXT rows apart, so two hunks.
        let mut rows = vec![added(1)];
        rows.extend((2..=19).map(|n| context(n, n)));
        rows.push(added(20));
        let ok = |side, line, start| is_commentable_position(&rows, side, line, start);
        assert!(ok(DiffSide::Right, 1, None));
        assert!(ok(DiffSide::Right, 3, None)); // context within 3 rows
        assert!(!ok(DiffSide::Right, 10, None)); // folded away
        assert!(!ok(DiffSide::Right, 99, None));
        assert!(!ok(DiffSide::Left, 1, None)); // an added row has no left half
        assert!(ok(DiffSide::Right, 3, Some(1)));
        assert!(!ok(DiffSide::Right, 3, Some(3))); // not before
        assert!(!ok(DiffSide::Right, 3, Some(10))); // start on a folded row
        assert!(!ok(DiffSide::Right, 20, Some(1))); // across the gap
    }

    #[test]
    fn a_comment_on_a_commentable_row_is_kept_with_a_normalized_side() {
        let f = sample();
        let r = reconcile(
            out(vec![
                comment("a.go", "RIGHT", 2, None, " fix "),
                comment("a.go", "left", 2, None, "gone"),
            ]),
            &[&f],
            &[],
            limits(),
        );
        assert_eq!(r.dropped, 0);
        assert_eq!(r.summary, "sum");
        assert_eq!(
            r.comments,
            vec![
                ProposedComment {
                    path: "a.go".into(),
                    side: DiffSide::Right,
                    line: 2,
                    start_line: None,
                    body: "fix".into()
                },
                ProposedComment {
                    path: "a.go".into(),
                    side: DiffSide::Left,
                    line: 2,
                    start_line: None,
                    body: "gone".into()
                },
            ]
        );
    }

    #[test]
    fn unknown_paths_uncommentable_sides_and_lines_are_dropped_and_counted() {
        let f = sample();
        let r = reconcile(
            out(vec![
                comment("b.go", "RIGHT", 2, None, "x"),  // no such file
                comment("a.go", "LEFT", 1, None, "x"),   // a context row has no left half
                comment("a.go", "RIGHT", 99, None, "x"), // not in the diff
                comment("a.go", "RIGHT", 0, None, "x"),  // line 0
                comment("a.go", "RIGHT", -3, None, "x"), // negative
                comment("a.go", "SIDEWAYS", 2, None, "x"),
                comment("a.go", "RIGHT", 3, None, "ok"),
            ]),
            &[&f],
            &[],
            limits(),
        );
        assert_eq!(r.dropped, 6);
        assert_eq!(r.comments.len(), 1);
        assert_eq!(r.comments[0].line, 3);
    }

    #[test]
    fn a_path_that_was_not_sent_is_not_in_the_diff() {
        let sent = sample();
        let r = reconcile(
            out(vec![comment("other.go", "RIGHT", 2, None, "x")]),
            &[&sent],
            &[],
            limits(),
        );
        assert_eq!(r.dropped, 1);
        assert!(r.comments.is_empty());
    }

    #[test]
    fn a_bad_start_line_only_loses_the_range() {
        // ctx(1,1) added(2) added(3) added(4), ten context rows, a second hunk.
        let mut rows = vec![context(1, 1), added(2), added(3), added(4)];
        rows.extend((4..=13).map(|n| context(n, n + 1)));
        rows.push(added(15));
        let f = file("a.go", rows);
        let cases = [
            (Some(2), Some(2)), // fine
            (Some(4), None),    // not before line
            (Some(9), None),    // after line
            (Some(1), Some(1)), // a context row is a valid start
            (Some(50), None),   // not a row
            (Some(0), None),
            (Some(-1), None),
            (None, None),
        ];
        for (start, expected) in cases {
            let r = reconcile(
                out(vec![comment("a.go", "RIGHT", 4, start, "b")]),
                &[&f],
                &[],
                limits(),
            );
            assert_eq!(r.dropped, 0, "start {start:?}");
            assert_eq!(r.comments[0].start_line, expected, "start {start:?}");
        }
        // A start in another hunk is not a range.
        let r = reconcile(
            out(vec![comment("a.go", "RIGHT", 15, Some(3), "b")]),
            &[&f],
            &[],
            limits(),
        );
        assert_eq!(r.comments.len(), 1);
        assert_eq!(r.comments[0].start_line, None);
    }

    #[test]
    fn a_range_must_stay_on_one_side() {
        // removed(5..=7): LEFT lines only.
        let f = file("a.go", vec![removed(5), removed(6), removed(7)]);
        let r = reconcile(
            out(vec![comment("a.go", "LEFT", 7, Some(5), "b")]),
            &[&f],
            &[],
            limits(),
        );
        assert_eq!(r.comments[0].start_line, Some(5));
        // RIGHT has no such lines at all.
        let r = reconcile(
            out(vec![comment("a.go", "RIGHT", 7, Some(5), "b")]),
            &[&f],
            &[],
            limits(),
        );
        assert_eq!(r.dropped, 1);
        // A RIGHT comment whose start exists only on the left is a single line.
        let f = file("a.go", vec![removed(1), added(1), added(2)]);
        let r = reconcile(
            out(vec![comment("a.go", "RIGHT", 2, Some(1), "b")]),
            &[&f],
            &[],
            limits(),
        );
        assert_eq!(r.comments[0].start_line, Some(1)); // R1 exists (added)
        let f = file("a.go", vec![removed(1), removed(2), added(3)]);
        let r = reconcile(
            out(vec![comment("a.go", "RIGHT", 3, Some(2), "b")]),
            &[&f],
            &[],
            limits(),
        );
        assert_eq!(r.comments[0].start_line, None); // R2 does not exist
    }

    #[test]
    fn empty_and_overlong_bodies_are_dropped_and_the_count_limit_drops_the_rest() {
        let f = sample();
        let long = "x".repeat(101);
        let just = "x".repeat(100);
        let r = reconcile(
            out(vec![
                comment("a.go", "RIGHT", 2, None, "   "),
                comment("a.go", "RIGHT", 2, None, &long),
                comment("a.go", "RIGHT", 2, None, &just),
            ]),
            &[&f],
            &[],
            limits(),
        );
        assert_eq!(r.dropped, 2);
        assert_eq!(r.comments.len(), 1);

        let many: Vec<_> = (0..5)
            .map(|i| comment("a.go", "RIGHT", 2, None, &format!("b{i}")))
            .collect();
        let r = reconcile(
            out(many),
            &[&f],
            &[],
            Limits {
                max_comments: 2,
                ..limits()
            },
        );
        assert_eq!(r.comments.len(), 2);
        assert_eq!(r.dropped, 3);
    }

    #[test]
    fn a_long_summary_is_cut_not_dropped() {
        let f = sample();
        let mut o = out(vec![]);
        o.summary = "s".repeat(80);
        let r = reconcile(o, &[&f], &[], limits());
        assert_eq!(r.summary.chars().count(), 50);
        assert_eq!(r.dropped, 0);
    }

    #[test]
    fn whitespace_and_modified_rows_accept_both_sides() {
        let f = file("a.go", vec![modified(4, 4), whitespace(5, 5)]);
        let r = reconcile(
            out(vec![
                comment("a.go", "LEFT", 4, None, "b"),
                comment("a.go", "RIGHT", 4, None, "b"),
                comment("a.go", "LEFT", 5, None, "b"),
                comment("a.go", "RIGHT", 5, None, "b"),
            ]),
            &[&f],
            &[],
            limits(),
        );
        assert_eq!(r.comments.len(), 4);
    }

    #[test]
    fn parses_the_result_object() {
        let json = r#"{"type":"result","subtype":"success","is_error":false,"result":"ok",
            "structured_output":{"summary":"S","comments":[{"path":"a","side":"RIGHT","line":3,"body":"b"}]}}"#;
        let o = parse_claude_stdout(json).expect("parse");
        assert_eq!(o.summary, "S");
        assert_eq!(o.comments[0].line, 3);
        assert_eq!(o.comments[0].start_line, None);
    }

    #[test]
    fn parses_an_array_of_messages_by_its_result_element() {
        let json = r#"[{"type":"system"},{"type":"result","is_error":false,
            "structured_output":{"summary":"S","comments":[]}}]"#;
        assert_eq!(parse_claude_stdout(json).unwrap().summary, "S");
        assert!(parse_claude_stdout(r#"[{"type":"system"}]"#).is_err());
    }

    #[test]
    fn errors_are_one_line_reasons() {
        let e = parse_claude_stdout(
            r#"{"type":"result","is_error":true,"result":"Not logged in\n· Please run /login"}"#,
        )
        .unwrap_err();
        assert_eq!(e, "claude failed: Not logged in · Please run /login");
        assert!(
            parse_claude_stdout("not json")
                .unwrap_err()
                .starts_with("claude printed invalid JSON")
        );
        assert_eq!(
            parse_claude_stdout(r#"{"type":"result","is_error":false}"#).unwrap_err(),
            "claude returned no structured output"
        );
        let e = parse_claude_stdout(
            r#"{"type":"result","is_error":false,"structured_output":{"summary":1,"comments":[]}}"#,
        )
        .unwrap_err();
        assert!(
            e.starts_with("claude's output did not match the schema"),
            "{e}"
        );
        assert!(!e.contains('\n'));
    }

    #[test]
    fn one_line_collapses_whitespace_and_truncates() {
        assert_eq!(one_line("a\n  b\t c"), "a b c");
        let long = "x".repeat(400);
        let cut = one_line(&long);
        assert_eq!(cut.chars().count(), MAX_ERROR_CHARS + 1);
        assert!(cut.ends_with('…'));
    }

    fn known(path: &str, side: DiffSide, line: u32, body: &str) -> KnownComment {
        KnownComment {
            path: path.to_string(),
            side,
            line,
            body: body.to_string(),
        }
    }

    #[test]
    fn a_comment_equal_to_an_existing_suggestion_up_to_whitespace_is_dropped() {
        let f = sample();
        let existing = [known("a.go", DiffSide::Right, 2, "  Fix\n this   now ")];
        let r = reconcile(
            out(vec![
                comment("a.go", "RIGHT", 2, None, "Fix this\tnow"), // same
                comment("a.go", "RIGHT", 2, Some(1), "Fix this now"), // start_line ignored
                comment("a.go", "RIGHT", 3, None, "Fix this now"),  // other line
                comment("a.go", "LEFT", 2, None, "Fix this now"),   // other side
                comment("a.go", "RIGHT", 2, None, "Fix this now!"), // other body
            ]),
            &[&f],
            &existing,
            limits(),
        );
        assert_eq!(r.dropped, 2);
        let lines: Vec<_> = r.comments.iter().map(|c| (c.side, c.line)).collect();
        assert_eq!(
            lines,
            vec![
                (DiffSide::Right, 3),
                (DiffSide::Left, 2),
                (DiffSide::Right, 2)
            ]
        );
    }

    #[test]
    fn a_repeat_inside_the_answer_is_dropped_and_uses_no_place() {
        let f = sample();
        let r = reconcile(
            out(vec![
                comment("a.go", "RIGHT", 2, None, "same"),
                comment("a.go", "RIGHT", 2, None, " same "),
                comment("a.go", "RIGHT", 3, None, "other"),
            ]),
            &[&f],
            &[],
            Limits {
                max_comments: 2,
                ..limits()
            },
        );
        assert_eq!(r.dropped, 1);
        assert_eq!(r.comments.len(), 2);
    }
}
