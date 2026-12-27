//! The language server's own work, followed from `$/progress` for display
//! only (docs/design.md §8 "言語サーバーの進捗", Issue #1691). Readiness never
//! looks at it.

use serde_json::Value;

use crate::types::LspProgress;

/// A `$/progress` token (a string or an integer in LSP) as a string key.
pub(crate) fn progress_token_key(token: &Value) -> Option<String> {
    match token {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// How many works are kept at once. A `begin` past this is dropped, so that a
/// server which never sends `end` cannot grow the list without bound.
const MAX_WORKS: usize = 64;

/// The works that have begun and not ended, in the order they began.
#[derive(Debug, Default)]
pub(crate) struct WorkList(Vec<(String, LspProgress)>);

impl WorkList {
    pub(crate) fn clear(&mut self) {
        self.0.clear();
    }

    /// The oldest work still running.
    pub(crate) fn oldest(&self) -> Option<LspProgress> {
        self.0.first().map(|(_, work)| work.clone())
    }

    /// Folds one `$/progress` notification's `params` in. Anything that is
    /// not a `begin` / `report` / `end` of work done progress (a partial
    /// result, say) changes nothing. `message` is only read for its leading
    /// count and never kept: it can hold absolute paths.
    pub(crate) fn apply(&mut self, params: &Value) {
        let Some(token) = params.get("token").and_then(progress_token_key) else {
            return;
        };
        let Some(value) = params.get("value") else {
            return;
        };
        let position = self.0.iter().position(|(t, _)| *t == token);
        match value.get("kind").and_then(Value::as_str) {
            Some("begin") => {
                // A token begun again without an `end` is a new work.
                if let Some(position) = position {
                    self.0.remove(position);
                }
                let title = value.get("title").and_then(Value::as_str).unwrap_or("");
                if title.is_empty() || self.0.len() >= MAX_WORKS {
                    return;
                }
                let mut work = LspProgress {
                    title: title.to_string(),
                    done: None,
                    total: None,
                    percentage: None,
                };
                update(&mut work, value);
                self.0.push((token, work));
            }
            Some("report") => {
                if let Some(position) = position {
                    update(&mut self.0[position].1, value);
                }
            }
            Some("end") => {
                if let Some(position) = position {
                    self.0.remove(position);
                }
            }
            _ => {}
        }
    }
}

/// Takes the count and the percentage of a `begin` / `report`. A field that is
/// absent keeps the earlier value; a `message` without a count drops the count.
fn update(work: &mut LspProgress, value: &Value) {
    if let Some(message) = value.get("message").and_then(Value::as_str) {
        (work.done, work.total) = leading_count(message).unzip();
    }
    if let Some(percentage) = value.get("percentage") {
        work.percentage = percentage
            .as_u64()
            .and_then(|p| u32::try_from(p).ok())
            .filter(|p| *p <= 100);
    }
}

/// `(n, m)` of a message starting with `n/m` (`0 / 1`, `1/1 files`,
/// `0/503: <path>`). `None` for anything else, including `m == 0`, `n > m`,
/// numbers past `u32` and a longer run such as `2026/12/26`.
fn leading_count(message: &str) -> Option<(u32, u32)> {
    fn number(text: &str) -> Option<(u32, &str)> {
        let end = text
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(text.len());
        Some((text[..end].parse().ok()?, &text[end..]))
    }
    let (done, rest) = number(message)?;
    let rest = rest.trim_start_matches(' ').strip_prefix('/')?;
    let (total, rest) = number(rest.trim_start_matches(' '))?;
    let ends = rest
        .chars()
        .next()
        .is_none_or(|c| c.is_whitespace() || c == ':');
    (ends && total > 0 && done <= total).then_some((done, total))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_count_is_read_only_from_the_start_of_a_message() {
        for (message, count) in [
            ("0 / 1", Some((0, 1))),
            ("1/3", Some((1, 3))),
            ("1/1 files", Some((1, 1))),
            ("0/503: /Users/someone/repo/src/lib.rs", Some((0, 503))),
            ("", None),
            ("Loading packages...", None),
            ("50% Building", None),
            (" 1/2", None),
            ("files 1/2", None),
            ("/Users/someone/1/2", None),
            ("1/", None),
            ("/2", None),
            ("-1/2", None),
            ("1.5/2", None),
            ("1/2.5", None),
            ("2026/12/26", None),
            ("1/2abc", None),
            ("0/0", None),
            ("3/2", None),
            ("1/99999999999999999999", None),
            ("99999999999999999999/99999999999999999999", None),
        ] {
            assert_eq!(leading_count(message), count, "{message:?}");
        }
    }

    fn begin(token: Value, title: &str) -> Value {
        json!({"token": token, "value": {"kind": "begin", "title": title}})
    }

    fn report(token: Value, mut value: Value) -> Value {
        value["kind"] = json!("report");
        json!({"token": token, "value": value})
    }

    fn end(token: Value) -> Value {
        json!({"token": token, "value": {"kind": "end"}})
    }

    fn work(
        title: &str,
        count: Option<(u32, u32)>,
        percentage: Option<u32>,
    ) -> Option<LspProgress> {
        let (done, total) = count.unzip();
        Some(LspProgress {
            title: title.to_string(),
            done,
            total,
            percentage,
        })
    }

    #[test]
    fn the_oldest_running_work_is_the_one_shown() {
        let mut works = WorkList::default();
        assert_eq!(works.oldest(), None);
        works.apply(&begin(json!("a"), "Initialize Workspace"));
        works.apply(&begin(json!(2), "Building"));
        assert_eq!(works.oldest(), work("Initialize Workspace", None, None));
        // A later work's report does not take over.
        works.apply(&report(json!(2), json!({"percentage": 40})));
        assert_eq!(works.oldest(), work("Initialize Workspace", None, None));
        works.apply(&end(json!("a")));
        assert_eq!(works.oldest(), work("Building", None, Some(40)));
        works.apply(&end(json!("unknown")));
        works.apply(&end(json!(2)));
        assert_eq!(works.oldest(), None);
    }

    #[test]
    fn a_report_updates_the_count_and_keeps_what_it_leaves_out() {
        let mut works = WorkList::default();
        works.apply(&json!({"token": "t", "value": {
            "kind": "begin", "title": "Roots Scanned", "message": "0/3: /a/b", "percentage": 0,
        }}));
        assert_eq!(works.oldest(), work("Roots Scanned", Some((0, 3)), Some(0)));
        works.apply(&report(json!("t"), json!({"message": "1/3: /a/c"})));
        assert_eq!(works.oldest(), work("Roots Scanned", Some((1, 3)), Some(0)));
        // The title of a report is not taken.
        works.apply(&report(json!("t"), json!({"title": "x", "percentage": 66})));
        assert_eq!(
            works.oldest(),
            work("Roots Scanned", Some((1, 3)), Some(66))
        );
        // A message without a count and an out-of-range percentage drop them.
        works.apply(&report(
            json!("t"),
            json!({"message": "/a/d", "percentage": 101}),
        ));
        assert_eq!(works.oldest(), work("Roots Scanned", None, None));
    }

    #[test]
    fn a_begin_past_the_limit_is_dropped() {
        let mut works = WorkList::default();
        for i in 0..MAX_WORKS {
            works.apply(&begin(json!(i), &format!("work {i}")));
        }
        works.apply(&begin(json!("over"), "over"));
        assert_eq!(works.0.len(), MAX_WORKS);
        assert!(works.0.iter().all(|(token, _)| token != "over"));
        // An `end` makes room again.
        works.apply(&end(json!(0)));
        works.apply(&begin(json!("late"), "late"));
        assert_eq!(works.0.len(), MAX_WORKS);
        assert_eq!(
            works.0.last().map(|(token, _)| token.as_str()),
            Some("late")
        );
    }

    #[test]
    fn other_progress_values_change_nothing() {
        let mut works = WorkList::default();
        works.apply(&json!({"token": "t", "value": [{"uri": "file:///a"}]}));
        works.apply(&json!({"value": {"kind": "begin", "title": "no token"}}));
        works.apply(&json!({"token": "t", "value": {"kind": "begin"}}));
        works.apply(&report(json!("t"), json!({"message": "1/2"})));
        assert_eq!(works.oldest(), None);
        // Begun again: the new work, at the end of the order.
        works.apply(&begin(json!("a"), "first"));
        works.apply(&begin(json!("b"), "second"));
        works.apply(&begin(json!("a"), "third"));
        assert_eq!(works.oldest(), work("second", None, None));
    }
}
