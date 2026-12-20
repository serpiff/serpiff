//! Matching file paths against the repository's Viewed patterns (Issue #773,
//! docs/design.md §40 "パターン").
//!
//! The patterns are written like a `.gitignore`: one per line, blank lines
//! and `#` lines ignored, `/`-less patterns match at any depth, `**`, a
//! trailing `/` for a directory (so the files under it match), a leading `/`
//! anchoring to the root, `!` re-including, the last matching line winning.
//! The `ignore` crate does the matching.

use ignore::gitignore::{Gitignore, GitignoreBuilder};

use crate::error::{Error, Result};

/// Compiled Viewed patterns.
pub struct ViewedPatterns {
    gitignore: Gitignore,
    /// Whether any line is a pattern (not blank, not a comment).
    empty: bool,
}

impl ViewedPatterns {
    /// Compiles `text`, one pattern per line. A line that is not a valid
    /// pattern is [`Error::InvalidPattern`] with its 1-based line number.
    pub fn compile(text: &str) -> Result<ViewedPatterns> {
        // The root is empty: the paths given to `matches` are relative to the
        // repository root, so a leading `/` anchors there.
        let mut builder = GitignoreBuilder::new("");
        // An unclosed `[` is an error (the crate would take it literally),
        // so the reader finds a typo instead of a pattern that matches nothing.
        builder.allow_unclosed_class(false);
        let mut empty = true;
        for (index, line) in text.lines().enumerate() {
            let line_no = u32::try_from(index + 1).unwrap_or(u32::MAX);
            builder
                .add_line(None, line)
                .map_err(|e| Error::InvalidPattern {
                    line: Some(line_no),
                    message: e.to_string(),
                })?;
            let trimmed = line.trim();
            if !trimmed.is_empty() && !trimmed.starts_with('#') {
                empty = false;
            }
        }
        // No single line to blame here.
        let gitignore = builder.build().map_err(|e| Error::InvalidPattern {
            line: None,
            message: e.to_string(),
        })?;
        Ok(ViewedPatterns { gitignore, empty })
    }

    /// Whether there is no pattern at all (blank or comment lines only).
    /// Nothing matches then.
    pub fn is_empty(&self) -> bool {
        self.empty
    }

    /// Whether the file at `path` (`/`-separated, relative to the repository
    /// root) matches. Like git: the ancestor directories are judged from the
    /// root down, and a file under an ignored directory matches whatever a
    /// later `!` line says (git cannot re-include it); otherwise the file
    /// itself is judged, the last matching line winning.
    pub fn matches(&self, path: &str) -> bool {
        if self.empty || path.is_empty() {
            return false;
        }
        let mut end = 0;
        while let Some(slash) = path[end..].find('/') {
            end += slash;
            if end > 0 && self.gitignore.matched(&path[..end], true).is_ignore() {
                return true;
            }
            end += 1;
        }
        self.gitignore.matched(path, false).is_ignore()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(patterns: &str, path: &str) -> bool {
        ViewedPatterns::compile(patterns)
            .expect("valid patterns")
            .matches(path)
    }

    #[test]
    fn a_pattern_without_a_slash_matches_at_any_depth() {
        assert!(m("*_test.go", "a_test.go"));
        assert!(m("*_test.go", "pkg/a_test.go"));
        assert!(m("*_test.go", "a/b/c/d/e/a_test.go"));
        assert!(!m("*_test.go", "a.go"));
        assert!(!m("*_test.go", "a_test.go.bak"));
        assert!(m("*.snap", "web/src/__snapshots__/x.test.ts.snap"));
    }

    #[test]
    fn a_trailing_slash_matches_the_files_under_the_directory() {
        assert!(m("testdata/", "testdata/a.txt"));
        assert!(m("testdata/", "pkg/testdata/a.txt"));
        assert!(m("testdata/", "pkg/testdata/deep/er/a.txt"));
        assert!(!m("testdata/", "testdata"));
        assert!(!m("testdata/", "mytestdata/a.txt"));
        assert!(!m("testdata/", "pkg/testdata.txt"));
    }

    #[test]
    fn a_leading_slash_anchors_to_the_root() {
        assert!(m("/vendor/", "vendor/a.go"));
        assert!(!m("/vendor/", "pkg/vendor/a.go"));
        assert!(m("/Makefile", "Makefile"));
        assert!(!m("/Makefile", "sub/Makefile"));
    }

    #[test]
    fn a_pattern_with_a_middle_slash_is_anchored_too() {
        assert!(m("docs/*.md", "docs/a.md"));
        assert!(!m("docs/*.md", "x/docs/a.md"));
        assert!(!m("docs/*.md", "docs/sub/a.md"));
    }

    #[test]
    fn double_star_spans_directories() {
        assert!(m("**/generated/*.go", "a/b/generated/x.go"));
        assert!(m("**/generated/*.go", "generated/x.go"));
        assert!(m("src/**/*.snap", "src/a/b/c/x.snap"));
        assert!(m("src/**/*.snap", "src/x.snap"));
        assert!(!m("src/**/*.snap", "lib/x.snap"));
        assert!(m("docs/**", "docs/a/b.md"));
    }

    #[test]
    fn a_bang_line_re_includes_and_the_later_line_wins() {
        let p = "*_test.go\n!keep_test.go";
        assert!(m(p, "a_test.go"));
        assert!(!m(p, "keep_test.go"));
        assert!(!m(p, "pkg/keep_test.go"));
        // The order matters: a later pattern wins over an earlier `!`.
        let p = "!keep_test.go\n*_test.go";
        assert!(m(p, "keep_test.go"));
    }

    #[test]
    fn a_bang_line_can_re_include_inside_a_directory_pattern() {
        let p = "testdata/*\n!testdata/keep.txt";
        assert!(m(p, "testdata/a.txt"));
        assert!(!m(p, "testdata/keep.txt"));
    }

    #[test]
    fn a_file_under_an_ignored_directory_cannot_be_re_included() {
        // Like git: "It is not possible to re-include a file if a parent
        // directory of that file is excluded."
        let p = "testdata/\n!testdata/keep.txt";
        assert!(m(p, "testdata/keep.txt"));
        assert!(m(p, "testdata/a.txt"));
        assert!(m(p, "pkg/testdata/deep/keep.txt"));
        // With the directory's contents ignored instead, `!` works.
        let p = "testdata/*\n!testdata/keep.txt";
        assert!(m(p, "testdata/a.txt"));
        assert!(!m(p, "testdata/keep.txt"));
        // A whitelisted ancestor does not stop the judging of the file.
        let p = "*.txt\n!sub/\n";
        assert!(m(p, "sub/a.txt"));
        assert!(!m(p, "sub/a.go"));
    }

    #[test]
    fn blank_and_comment_lines_are_ignored() {
        let p = "# generated\n\n   \n*.snap\n";
        assert!(m(p, "a.snap"));
        assert!(!m(p, "# generated"));
        assert!(!m("# only a comment", "# only a comment"));
    }

    #[test]
    fn no_pattern_matches_nothing() {
        let p = ViewedPatterns::compile("").unwrap();
        assert!(p.is_empty());
        assert!(!p.matches("a.go"));
        let p = ViewedPatterns::compile("# c\n\n").unwrap();
        assert!(p.is_empty());
        assert!(!p.matches("a.go"));
        assert!(!ViewedPatterns::compile("*.go").unwrap().is_empty());
    }

    #[test]
    fn a_character_class_and_a_question_mark_work() {
        assert!(m("a[0-9].txt", "dir/a1.txt"));
        assert!(!m("a[0-9].txt", "dir/ab.txt"));
        assert!(m("?.md", "x.md"));
        assert!(!m("?.md", "xy.md"));
    }

    #[test]
    fn an_invalid_line_reports_its_one_based_line_number() {
        for (text, line) in [
            ("*.go\n[abc\n", 2),
            ("[oops", 1),
            ("# c\n\n*.snap\na/***b/[\n", 4),
        ] {
            match ViewedPatterns::compile(text) {
                Err(Error::InvalidPattern { line: got, .. }) => {
                    assert_eq!(got, Some(line), "{text:?}")
                }
                Err(e) => panic!("unexpected error for {text:?}: {e}"),
                Ok(_) => panic!("{text:?} should be invalid"),
            }
        }
    }
}
