//! Widening a zero-width range to the identifier that starts there
//! ([`crate::LspConfig::widen_empty_ranges`], docs/design.md §8 "Swift" →
//! "応答の掃除", Issue #246).
//!
//! sourcekit-lsp answers `definition` with a plain `Location` whose range is
//! empty and sits on the name's first character, and does the same for a
//! `callHierarchy` item's `range`/`selectionRange`. Roslyn (C#) does so for
//! `implementation` (Issue #714), so it is on for C# too and covers
//! `LspServer::implementation` as well as `definition`. The rest of serpiff
//! expects a name's range there: hover's "own declaration" check
//! (`definition_site`) needs the request position to fall INSIDE the
//! definition's range, and §12's narrowing cuts the callee's name out of
//! `selection`. So the range is widened here, by reading the target file,
//! to the identifier (a backtick-quoted one included) starting at it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::position::{char_index_from_position, position_from_char};
use crate::types::{Location, Range};

/// Reads (and remembers, for one response's worth of locations) the text of
/// files under `root`, for [`FileCache::widen`].
pub(crate) struct FileCache<'a> {
    root: &'a Path,
    files: HashMap<PathBuf, Option<String>>,
}

impl<'a> FileCache<'a> {
    pub(crate) fn new(root: &'a Path) -> Self {
        FileCache {
            root,
            files: HashMap::new(),
        }
    }

    /// `range` in `path`, widened by [`widen_empty_range`] — or unchanged
    /// when `path` is absolute (outside `root`: an SDK `.swiftinterface`,
    /// say — never read) or can't be read as UTF-8 text.
    /// Reads with `tokio::fs` (Issue #246 review "b8") — this runs on the
    /// request path of an async server.
    pub(crate) async fn widen(&mut self, path: &Path, range: Range) -> Range {
        if range.start != range.end || path.is_absolute() {
            return range;
        }
        if !self.files.contains_key(path) {
            let text = tokio::fs::read_to_string(self.root.join(path)).await.ok();
            self.files.insert(path.to_path_buf(), text);
        }
        match &self.files[path] {
            Some(text) => widen_empty_range(text, range),
            None => range,
        }
    }

    /// [`FileCache::widen`] applied to a whole [`Location`] (its `range`,
    /// and its `target_range` if any).
    pub(crate) async fn widen_location(&mut self, mut location: Location) -> Location {
        location.range = self.widen(&location.path, location.range).await;
        if let Some(target_range) = location.target_range {
            location.target_range = Some(self.widen(&location.path, target_range).await);
        }
        location
    }
}

/// `range` widened to the (Swift or C#) identifier starting at its (zero-width)
/// position in `text`: `[A-Za-z_]` or any other letter, then letters,
/// digits and `_` — or a backtick-quoted identifier (`` `default` ``), both
/// backticks included. Unchanged when `range` isn't empty, its line doesn't
/// exist, or no identifier starts at that position (a computed property's
/// `{`, an operator, a C# verbatim `@class`, which stays zero-width).
pub(crate) fn widen_empty_range(text: &str, range: Range) -> Range {
    if range.start != range.end {
        return range;
    }
    let Some(line) = text.split('\n').nth(range.start.line as usize) else {
        return range;
    };
    let line = line.strip_suffix('\r').unwrap_or(line);
    let start = char_index_from_position(range.start, line);
    let chars: Vec<char> = line.chars().collect();
    let Some(len) = identifier_len(&chars[start.min(chars.len())..]) else {
        return range;
    };
    let end = position_from_char(range.start.line + 1, start + len, line);
    Range {
        start: range.start,
        end,
    }
}

/// The length (in `char`s) of the identifier at the very start of `chars`,
/// or `None` if none starts there.
fn identifier_len(chars: &[char]) -> Option<usize> {
    let first = *chars.first()?;
    if first == '`' {
        let body = chars[1..]
            .iter()
            .take_while(|c| is_identifier_continue(**c))
            .count();
        let closed = chars.get(1 + body) == Some(&'`');
        return (body > 0 && is_identifier_start(chars[1]) && closed).then_some(body + 2);
    }
    if !is_identifier_start(first) {
        return None;
    }
    Some(
        1 + chars[1..]
            .iter()
            .take_while(|c| is_identifier_continue(**c))
            .count(),
    )
}

fn is_identifier_start(c: char) -> bool {
    c == '_' || c.is_alphabetic()
}

fn is_identifier_continue(c: char) -> bool {
    c == '_' || c.is_alphanumeric()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Position;

    fn empty(line: u32, character: u32) -> Range {
        let pos = Position { line, character };
        Range {
            start: pos,
            end: pos,
        }
    }

    fn span(line: u32, start: u32, end: u32) -> Range {
        Range {
            start: Position {
                line,
                character: start,
            },
            end: Position {
                line,
                character: end,
            },
        }
    }

    const TEXT: &str = "struct Point {\n    func `default`() {}\n    var length: Double {\n    func 日本(x: Int) {}\n}\n";

    #[test]
    fn widens_to_a_plain_identifier() {
        assert_eq!(widen_empty_range(TEXT, empty(0, 7)), span(0, 7, 12));
    }

    #[test]
    fn widens_to_a_backtick_identifier_including_both_backticks() {
        assert_eq!(widen_empty_range(TEXT, empty(1, 9)), span(1, 9, 18));
    }

    #[test]
    fn leaves_a_position_on_a_brace_alone() {
        // A computed property's call-hierarchy item points at its `{`.
        assert_eq!(widen_empty_range(TEXT, empty(2, 23)), empty(2, 23));
    }

    #[test]
    fn widens_a_non_ascii_identifier_in_utf16_units() {
        assert_eq!(widen_empty_range(TEXT, empty(3, 9)), span(3, 9, 11));
    }

    #[test]
    fn leaves_a_non_empty_range_alone() {
        assert_eq!(widen_empty_range(TEXT, span(0, 7, 9)), span(0, 7, 9));
    }

    #[test]
    fn leaves_a_line_past_the_end_alone() {
        assert_eq!(widen_empty_range(TEXT, empty(40, 0)), empty(40, 0));
    }

    #[test]
    fn leaves_an_unclosed_backtick_alone() {
        assert_eq!(widen_empty_range("`abc\n", empty(0, 0)), empty(0, 0));
    }

    #[test]
    fn leaves_a_position_past_the_end_of_the_line_alone() {
        assert_eq!(widen_empty_range("ab\n", empty(0, 5)), empty(0, 5));
    }

    #[tokio::test]
    async fn file_cache_skips_absolute_paths_and_unreadable_files() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        std::fs::write(dir.path().join("a.swift"), "func f() {}\n").unwrap();
        let mut cache = FileCache::new(dir.path());
        assert_eq!(
            cache.widen(Path::new("a.swift"), empty(0, 5)).await,
            span(0, 5, 6)
        );
        assert_eq!(
            cache.widen(Path::new("missing.swift"), empty(0, 5)).await,
            empty(0, 5)
        );
        let absolute = dir.path().join("a.swift");
        assert_eq!(cache.widen(&absolute, empty(0, 5)).await, empty(0, 5));
    }
}
