//! Markdown declaration extraction via `comrak` (M4 "Markdown" k2,
//! docs/design.md §19): a Markdown file's declaration units are its
//! *heading sections*, not headings and text as a flat sequence.
//!
//! ## Unit boundaries
//!
//! **Every heading starts its own [`DeclKind::Section`], whatever its
//! level** — no absorption by level (the one exception: headings that land
//! on the same `\n` line because of a lone `\r` share a section, see
//! "Lone `\r` line endings" below). A section runs from its heading line
//! to the line before the *next heading, of any level* (or, for the last
//! heading in the file, to the file's last line). A `#` followed by two
//! `##`s and a `###` is four separate sections in source order, each
//! ending exactly where the next one begins; a `###` right after a `##` is
//! its own `Section`, not folded into the `##`'s. This is deliberately
//! simpler than genuine hierarchical nesting (which a flat, non-overlapping
//! `Decl` list the same shape as Go's has no way to represent anyway,
//! short of adding a parent/depth field) — every heading is equally a
//! reviewable unit, regardless of level or what precedes it. (An earlier
//! version of this rule had a *shallower-or-equal* heading absorb deeper
//! ones — "a `##` belongs to the `#` section above it" — which reads
//! plausibly for one `#`/`##` pair in isolation, but collapses any
//! ordinary `#`-titled document with `##` sections into a *single* unit,
//! since the `#` never recurs to close itself: measured directly against
//! this repo's own `docs/design.md`, 2026-09-23, that produced one
//! 1467-line section for the whole file. The current rule treats a
//! `#`-titled document and a `##`-only one identically.)
//!
//! Anything before the first heading (front matter, a lead paragraph, or
//! the whole file if it has no headings at all) is the [`DeclKind::Header`]
//! unit — present whenever there's at least one line of it, same as Go.
//! Unlike Go, Markdown has no requirement that content precede the first
//! declaration (no equivalent of a package clause), so a file whose very
//! first line is already a heading has *nothing* before it: rather than
//! emit a genuinely empty (`start_line: 1, end_line: 0`) `Header`, this
//! module suppresses it entirely — that empty unit would still count as
//! an *added* `Decl` on a brand-new such file (it has no counterpart on
//! the base side), which a reviewer can never view (no name, no text, no
//! row to click) and which would permanently keep the file from reading
//! as Viewed. Line 1 then simply belongs to the first `Section`, which
//! already starts there — the partition still holds either way.
//!
//! Unlike Go, there is no separate "extend over the following blank run"
//! step: a section's end is defined directly as "the line before the next
//! heading", which already includes any blank lines and non-heading
//! content between the two — the same outcome Go reaches by extending a
//! declaration node's own end over a trailing blank run, reached here for
//! free because a heading (unlike a Go declaration node) is itself always
//! the very next unit's own unambiguous start marker: Markdown has nothing
//! that plays the role of Go's "leading doc comment belongs to the
//! following declaration" (there is no comment construct that visually
//! precedes a heading yet semantically belongs to it), so there is no
//! ownership tie-break left to make.
//!
//! Only *top-level* headings (`comrak`'s `root.children()`, not
//! `descendants()`) are considered at all — a heading-looking line inside
//! a blockquote or list item does not start a section, matching the fact
//! that a `#` inside a fenced code block is not even parsed as a heading
//! node in the first place (both are just "don't walk into every
//! subtree", the ordinary consequence of only inspecting direct children
//! of the document root).
//!
//! ## Name, key, and `name_span`
//!
//! A section's `name` is the heading's own rendered text content — via
//! `heading_text` (`comrak`'s `collect_text`, plus a `:name:` shortcode kept
//! as written: the concatenated literal text of the heading's inline
//! descendants, e.g. `Design Notes` for `## Design *Notes*`, not
//! `## Design *Notes*` itself) — trimmed of any leading/trailing whitespace
//! `heading_text` itself doesn't already strip. `key` is `h<level>:<slug>`, where `slug` is built from `name`:
//! lowercase, any Unicode whitespace becomes `-`, ASCII punctuation/control
//! characters are dropped, and everything else — non-ASCII included, so
//! `## 設計` slugs to `設計` rather than throwing it away — is kept as-is;
//! runs of `-` collapse to one, and the result is trimmed of leading/
//! trailing `-` (see [`slugify`]). A heading whose text is only ASCII
//! punctuation/whitespace (or literally empty, `#` alone) still slugs to
//! `""`, giving a key like `h2:` — same shape as Go's empty grouped
//! `type:`/`const:`/`var:` keys — with [`dedupe_keys`]'s `#2`/`#3`
//! suffixes doing the disambiguation between multiple such headings.
//!
//! `name_span` covers the heading's own text — not the leading `#`s (or,
//! for a *closed* ATX heading, the trailing `#`s) — as the union of its
//! inline children's own source spans, in **char** columns. `comrak` is
//! asked for byte columns (its `parse.sourcepos_chars` option is not used:
//! in 0.55 it breaks the columns of a line that starts after a lone `\r`
//! and is followed by more lines) and
//! [`LineMap::char_column`] converts them, like Go's byte-to-char
//! re-decoding of tree-sitter columns. `None` only for a heading with no inline content at all
//! (`#` alone) — mirroring Go's empty-grouped-declaration `None`.
//! `name_span`, like Go's, is always confined to a single line: for a
//! multi-line setext heading (`Title\ncontinued\n===`), only children
//! `comrak` reports as starting *and* ending on the heading's own first
//! line are unioned into it, and the result is additionally clamped to
//! that first line's own char length — `comrak` attributes a `SoftBreak`
//! between two lines to the line it's *leaving*, one column past that
//! line's last real character, so without the clamp `end_char` would land
//! one char past the line's actual text (see [`heading_name_span`]'s own
//! doc comment).
//!
//! ## Never a `ParseError`
//!
//! Markdown always parses — [`MarkdownLanguage::decls`] never returns
//! [`ParseError`] except for what every [`Language`](crate::Language) impl
//! must reject up front: invalid UTF-8 or a NUL byte.
//!
//! ## Lone `\r` line endings (#98)
//!
//! `comrak` counts a lone `\r` (not just `\r\n` or `\n`) as a line
//! ending, but serpiff's line numbers (`line_starts`, `DiffRow`, git) are
//! `\n`-based. The source is handed to `comrak` unmodified (normalising it
//! would change what counts as a heading), and every `comrak` line number
//! is mapped onto the `\n`-based line containing that line's first byte with
//! [`crate::partition::LineMap`] (the identity when the file has no lone
//! `\r`). `name_span` columns are re-based onto the `\n` line the same way,
//! and the end column is clamped to the `comrak` line's own text
//! (`LineMap::line_end_column`). `comrak` counts the lines of a front matter
//! block by `\n` only, so the map is built with
//! `LineMap::with_lf_only_prefix` over the block's byte length.
//! Headings that map to the same `\n` line cannot be split into two units,
//! so the later one is absorbed into the earlier section (`"# A\r## B\n"` is
//! one section); a first heading that maps to line 1 emits no empty
//! `header`. After mapping, every range handed to
//! [`crate::partition::unit_bytes`] is valid; the `unwrap_or(&[])` and
//! [`line_char_len`]'s out-of-range fallback remain only as a `debug_assert!`-
//! guarded safety net so Markdown still never surfaces a `ParseError`.

use comrak::nodes::{NodeHeading, NodeValue};
use comrak::{Arena, Options, parse_document};

use crate::partition::{LineMap, content_hash, line_starts, unit_bytes, validate_text};
use crate::{Decl, DeclKind, NameSpan, ParseError, dedupe_keys};

/// Comrak's own node reference type (`&'a AstNode<'a>`).
type Node<'a> = comrak::nodes::Node<'a>;

/// [`crate::Language`] implementation for Markdown, backed by `comrak`.
pub struct MarkdownLanguage;

impl crate::Language for MarkdownLanguage {
    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        // Markdown source is UTF-8 text; reject anything else up front,
        // same as Go — comrak itself requires `&str`.
        let text = validate_text(src)?;

        let line_starts = line_starts(src);
        let line_count = line_starts.len() as u32;

        let options = comrak_options();
        let arena = Arena::new();
        let root = parse_document(&arena, text, &options);
        let map = LineMap::with_lf_only_prefix(src, front_matter_len(root, text));

        // Every top-level heading becomes its own `Section`, whatever its
        // level — see this module's own doc comment on why there is no
        // level-based absorption/filtering step here at all. Each heading's
        // start is mapped onto a `\n` line; a heading that lands on the
        // same `\n` line as the previous kept one (lone `\r`, see this
        // module's "Lone `\r` line endings" doc) is absorbed into it.
        let mut headings: Vec<(Node, u32)> = Vec::new();
        for n in root.children() {
            if !matches!(n.data.borrow().value, NodeValue::Heading(_)) {
                continue;
            }
            let line = map.line(heading_start_line(n));
            if headings.last().is_some_and(|&(_, prev)| prev >= line) {
                continue;
            }
            headings.push((n, line));
        }

        let mut out = Vec::with_capacity(1 + headings.len());

        // The ranges below are always valid after mapping (`debug_assert!`);
        // `unwrap_or(&[])` only keeps the "never a `ParseError`" promise if
        // that invariant is ever broken.
        let hash_of = |start: u32, end: u32| {
            let bytes = unit_bytes(src, &line_starts, start, end);
            debug_assert!(bytes.is_ok(), "invalid range {start}..={end}");
            content_hash(bytes.unwrap_or(&[]))
        };

        match headings.first() {
            // A file whose very first line is already a heading has
            // nothing before it at all — no `Header` `Decl` at line 1
            // belongs to the first `Section`, which already starts there
            // (see this module's own doc comment on why a zero-line unit
            // would otherwise be actively harmful, not just pointless).
            Some(&(_, first_line)) if first_line > 1 => {
                let header_end = first_line - 1;
                out.push(Decl {
                    kind: DeclKind::Header,
                    name: String::new(),
                    key: "header".to_string(),
                    start_line: 1,
                    end_line: header_end,
                    hash: hash_of(1, header_end),
                    name_span: None,
                    receiver: None,
                });
            }
            Some(_) => {}
            None => out.push(Decl {
                kind: DeclKind::Header,
                name: String::new(),
                key: "header".to_string(),
                start_line: 1,
                end_line: line_count,
                hash: hash_of(1, line_count),
                name_span: None,
                receiver: None,
            }),
        }

        let last_index = headings.len().saturating_sub(1);
        for (i, &(node, start)) in headings.iter().enumerate() {
            let level = heading_level(node);
            let end = if i == last_index {
                line_count
            } else {
                headings[i + 1].1 - 1
            };
            let name = heading_text(node).trim().to_string();
            let key = format!("h{level}:{}", slugify(&name));
            out.push(Decl {
                kind: DeclKind::Section,
                name,
                key,
                start_line: start,
                end_line: end,
                hash: hash_of(start, end),
                name_span: heading_name_span(node, src, &line_starts, &map),
                receiver: None,
            });
        }

        dedupe_keys(&mut out);
        Ok(out)
    }
}

/// The extension set `serpiff_core::markdown` renders with (see its own
/// `comrak_options`): GFM table/strikethrough/tasklist/autolink, `smart`
/// off, `front_matter_delimiter` on — kept aligned between the two crates
/// so they agree on what counts as a heading. `front_matter_delimiter`
/// specifically matters here: without it, a leading `---\n...\n---\n` block
/// isn't recognized as front matter at all — its first `---` parses as a
/// `ThematicBreak` (nothing precedes it to make it a setext underline),
/// but its *closing* `---` sits right after the front matter body's last
/// line (an ordinary paragraph, as far as comrak is concerned at that
/// point), which a setext heading underline can legally close — turning
/// the whole front matter body into a bogus level-2 `Section` (e.g. a
/// YAML `title: x\ndate: y` block becomes a section literally named
/// `title: x date: y`). With it on, `---\n...\n---\n` at the very start of
/// the file becomes one opaque `NodeValue::FrontMatter` node instead —
/// not a heading, not a paragraph, just part of the `Header` unit like
/// any other lead-in content. `parse.sourcepos_chars` is deliberately left
/// off: `comrak` 0.55 breaks the chars columns of a line that starts after a
/// lone `\r`, so `name_span` takes byte columns and converts them with
/// [`LineMap::char_column`]. No `render.*` options: this module never formats HTML,
/// only walks the AST.
fn comrak_options() -> Options<'static> {
    let mut options = Options::default();
    options.extension.table = true;
    options.extension.strikethrough = true;
    options.extension.tasklist = true;
    options.extension.autolink = true;
    options.extension.shortcodes = true;
    options.extension.front_matter_delimiter = Some("---".into());
    options.parse.smart = false;
    options
}

/// Byte length of the front matter block at the start of `text` (a leading
/// BOM plus the `NodeValue::FrontMatter` text), 0 if there is none.
/// `comrak` strips a leading BOM before looking for the delimiter and its
/// `FrontMatter` text is the block's own bytes (through the line ending after
/// the closing delimiter). `root` must have been parsed with
/// `front_matter_delimiter = "---"` (otherwise this is always 0).
pub fn front_matter_len<'a>(root: Node<'a>, text: &str) -> usize {
    let Some(first) = root.first_child() else {
        return 0;
    };
    let ast = first.data.borrow();
    let NodeValue::FrontMatter(fm) = &ast.value else {
        return 0;
    };
    let bom = text.len() - text.strip_prefix('\u{feff}').unwrap_or(text).len();
    debug_assert!(text[bom..].starts_with(fm.as_str()));
    bom + fm.len()
}

/// `node`'s heading level (1-6). Panics if `node` isn't a
/// [`NodeValue::Heading`] — every caller only ever passes nodes already
/// filtered to that variant.
fn heading_level(node: Node) -> u8 {
    let ast = node.data.borrow();
    let NodeValue::Heading(NodeHeading { level, .. }) = &ast.value else {
        unreachable!("heading_level called on non-heading node {:?}", ast.value);
    };
    *level
}

/// `comrak`'s `collect_text`, except (a) that a `:name:` shortcode (parsed with
/// `extension.shortcodes`, docs/design.md §19 「絵文字ショートコード」) is
/// kept as its source text. `collect_text` skips a `ShortCode` node, which
/// would drop `:tada:` from the name and change the key (and so the viewed
/// state) of every heading that had one before the extension was on. (b) Math
/// is not collected: `extension.math_*` is off in this crate.
fn heading_text(node: Node) -> String {
    fn push(node: Node, out: &mut String) {
        match &node.data.borrow().value {
            NodeValue::Text(literal) => out.push_str(literal),
            NodeValue::Code(code) => out.push_str(&code.literal),
            NodeValue::LineBreak | NodeValue::SoftBreak => out.push(' '),
            NodeValue::ShortCode(sc) => {
                out.push(':');
                out.push_str(&sc.code);
                out.push(':');
            }
            _ => {
                for child in node.children() {
                    push(child, out);
                }
            }
        }
    }
    let mut out = String::new();
    push(node, &mut out);
    out
}

/// `node`'s own first line, 1-based — for an ATX heading, the line the
/// leading `#` is on; for a setext heading, the first line of its text
/// (the underline itself is not part of the node's start).
fn heading_start_line(node: Node) -> u32 {
    node.data.borrow().sourcepos.start.line as u32
}

/// The span of `node` (a heading)'s own rendered text, as the union of its
/// inline children's source spans — see this module's doc comment for why
/// this (rather than the heading node's own `sourcepos`, which includes
/// the `#` markers) is what `name_span` wants, and how a child that would
/// cross onto a later line is handled. `None` if the heading has no
/// inline content at all.
///
/// The returned span is on the `\n` line `map` maps the first child's
/// `comrak` line onto, with columns converted by [`LineMap::char_column`].
///
/// The raw union is clamped to the `comrak` line's own char length (its
/// text without the line ending, as a column on the `\n` line) before
/// returning:
/// a [`NodeValue::SoftBreak`] between two lines of a multi-line setext
/// heading (`Title\ncontinued\n===`) reports BOTH its `start.line` and
/// `end.line` as the line it's leaving (not the one it's entering) — so
/// the loop above doesn't recognize it as crossing a line boundary and
/// folds it into `end` like any other same-line child — but its `column`
/// is one past that line's last real character (comrak attributes the
/// newline itself a column, the position right after `continued`'s `d`).
/// Left uncorrected, `end_char` would point one char past the line's own
/// text, which can mis-classify e.g. a hover at the true end of the line
/// as still inside the span. Clamping to the line's own char length fixes
/// this without needing to special-case [`NodeValue::SoftBreak`]/
/// [`NodeValue::LineBreak`] by name (a future comrak inline node with the
/// same off-by-one quirk would be covered too).
fn heading_name_span(node: Node, src: &[u8], starts: &[usize], map: &LineMap) -> Option<NameSpan> {
    let mut children = node.children();
    let first = children.next()?;
    let first_pos = first.data.borrow().sourcepos;
    let line = first_pos.start.line as u32;
    let mut end = if first_pos.end.line as u32 == line {
        first_pos.end
    } else {
        first_pos.start
    };
    for child in children {
        let pos = child.data.borrow().sourcepos;
        if pos.start.line as u32 != line || pos.end.line as u32 != line {
            break;
        }
        end = pos.end;
    }
    let nl_line = map.line(line);
    // The end is clamped to the `comrak` line's own text, as a column on
    // the `\n` line. Without a lone `\r` that is the `\n` line's own length.
    let line_len = map
        .line_end_column(line)
        .unwrap_or_else(|| line_char_len(src, starts, nl_line));
    Some(NameSpan {
        line: nl_line,
        // `comrak` reports 1-based BYTE columns; `char_column` turns a
        // column into the 0-based char offset from the `\n` line's start.
        // `start` points AT the first byte of the first char, so that is
        // the inclusive 0-based start. `end` points AT the last byte of the
        // LAST char, so `end.column + 1` is the boundary just after it, the
        // 0-based-EXCLUSIVE `NameSpan::end_char`. `start` is always a real
        // character already on `line` (the first child's own start), so
        // only `end` needs the `line_len` clamp — see this function's own
        // doc comment on why.
        start_char: map.char_column(src, line, first_pos.start.column),
        end_char: map.char_column(src, line, end.column + 1).min(line_len),
    })
}

/// The number of `char`s on 1-based line `n` — its own content only,
/// excluding a trailing `\n` (and, for a CRLF line, the `\r` right before
/// it too, matching how a terminal line terminator is never counted as
/// part of the line's own text elsewhere in this codebase). Used solely to
/// clamp [`heading_name_span`]'s end position when `comrak` lines and `\n`
/// lines coincide (no lone `\r`); see its own doc comment.
///
/// `usize::MAX` (meaning "don't actually clamp", the same fallback already
/// used below when the line's own bytes don't decode as UTF-8) if `n` is
/// out of `starts`' own range. Mapped line numbers are always in range
/// (`debug_assert!`); failing open only keeps release builds from panicking.
fn line_char_len(src: &[u8], starts: &[usize], n: u32) -> usize {
    let idx = n as usize - 1;
    debug_assert!(idx < starts.len(), "line {n} out of range");
    let Some(&from) = starts.get(idx) else {
        return usize::MAX;
    };
    let mut to = if idx + 1 < starts.len() {
        starts[idx + 1]
    } else {
        src.len()
    };
    if to > from && src[to - 1] == b'\n' {
        to -= 1;
        if to > from && src[to - 1] == b'\r' {
            to -= 1;
        }
    }
    std::str::from_utf8(&src[from..to])
        .map(|s| s.chars().count())
        .unwrap_or(usize::MAX)
}

/// Lowercase; any Unicode whitespace (`char::is_whitespace` — not just
/// U+0020: an ideographic space U+3000 or a tab must dash too, the same as
/// an ordinary space) becomes `-`; ASCII punctuation and ASCII control
/// characters are dropped (without inserting a separator in their place);
/// **everything else is kept as-is**, non-ASCII included. A slug is
/// opaque — SQLite text, JSON bodies, and an `encodeURIComponent`'d DOM id
/// (`web/src/lib/domId.ts`) all carry Unicode fine — so there is no reason
/// to throw a Japanese/Chinese/Korean/accented heading's own text away the
/// way an ASCII-only URL slug would have to; an earlier ASCII-only version
/// of this function did exactly that, making every non-Latin heading in a
/// file slug to `""` and collide on the same `dedupe_keys` `#N` suffix —
/// which then encodes the section's *position*, not its identity, so
/// inserting one heading near the top renumbers, and so un-views and
/// flags-as-changed, every non-Latin section after it: exactly the
/// failure a stable [`Decl::key`] exists to prevent. Runs of `-` collapse
/// to one; leading/trailing `-` is trimmed. A name that is only ASCII
/// punctuation/whitespace (or empty) still slugs to `""` —
/// [`dedupe_keys`] disambiguates those the same way it always has.
fn slugify(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut last_dash = false;
    for ch in name.chars() {
        for lc in ch.to_lowercase() {
            let mapped = if lc.is_whitespace() || lc == '_' {
                Some('-')
            } else if lc == '-' {
                // Kept, not dropped with the rest of ASCII punctuation: a
                // hyphen is part of the word in a heading like
                // `serpiff-examples`, and dropping it collided `a-b` with
                // `ab` (2026-09-23, from the real app).
                Some('-')
            } else if lc.is_ascii_punctuation() || lc.is_ascii_control() {
                None
            } else {
                Some(lc)
            };
            let Some(c) = mapped else { continue };
            if c == '-' {
                if last_dash {
                    continue;
                }
                last_dash = true;
            } else {
                last_dash = false;
            }
            out.push(c);
        }
    }
    out.trim_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Language, Outline, outline};

    fn decls(src: &str) -> Vec<Decl> {
        match MarkdownLanguage.decls(src.as_bytes()) {
            Ok(d) => d,
            Err(e) => panic!("expected successful parse, got {e:?}\nsrc:\n{src}"),
        }
    }

    fn find<'a>(decls: &'a [Decl], key: &str) -> &'a Decl {
        decls
            .iter()
            .find(|d| d.key == key)
            .unwrap_or_else(|| panic!("no decl with key {key:?} in {decls:#?}"))
    }

    fn line_count(src: &str) -> u32 {
        line_starts(src.as_bytes()).len() as u32
    }

    /// Property: the decls returned for any source are sorted, contiguous,
    /// gap-free, start at line 1, and end at the file's line count — same
    /// shape as `go.rs`'s own `assert_partitions`, except the header is
    /// allowed `end_line == start_line - 1` (zero lines) here, which Go's
    /// grammar never produces but Markdown's can (a file whose first line
    /// is already a heading).
    fn assert_partitions(decls: &[Decl], line_count: u32) {
        // Unlike Go, `decls[0]` is not always a `Header` any more: it's
        // omitted entirely when it would be zero lines wide (a file whose
        // very first line is already a heading) — see `decls`' own doc
        // comment. Whichever kind decls[0] is, it must still start at
        // line 1.
        assert!(!decls.is_empty(), "must have at least one unit");
        assert_eq!(decls[0].start_line, 1, "first unit must start at line 1");
        for d in decls {
            if d.kind == DeclKind::Header {
                assert!(
                    d.end_line + 1 >= d.start_line,
                    "header must not be negative-width"
                );
            } else {
                assert!(
                    d.start_line <= d.end_line,
                    "non-header unit {:?} has start_line > end_line",
                    d.key
                );
            }
        }
        for pair in decls.windows(2) {
            let [a, b] = pair else { unreachable!() };
            assert_eq!(
                b.start_line,
                a.end_line + 1,
                "gap or overlap between {:?} (ends {}) and {:?} (starts {})",
                a.key,
                a.end_line,
                b.key,
                b.start_line
            );
        }
        assert_eq!(
            decls.last().unwrap().end_line,
            line_count,
            "last unit must end at the file's line count"
        );
    }

    #[test]
    fn no_headings_at_all_is_a_single_header_unit() {
        let src = "Just some text.\n\nMore text.\n";
        let d = decls(src);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].start_line, 1);
        assert_eq!(d[0].end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn empty_file_is_a_single_header_unit() {
        let d = decls("");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].start_line, 1);
        assert_eq!(d[0].end_line, 1);
        assert_partitions(&d, 1);
    }

    #[test]
    fn lead_paragraph_before_the_first_heading_is_the_header() {
        // Plain lead-in prose (not literal YAML front matter — see
        // `literal_front_matter_lands_in_the_header_not_a_section` below
        // for that).
        let src = "Some lead-in text.\n\nMore of it.\n\n# First Heading\n\nbody\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.start_line, 1);
        assert_eq!(h.end_line, 4);
        let first = find(&d, "h1:first-heading");
        assert_eq!(first.start_line, 5);
        assert_eq!(first.name, "First Heading");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn literal_front_matter_lands_in_the_header_not_a_section() {
        // Without `front_matter_delimiter`, the closing `---` here would
        // be read as a setext underline for the paragraph
        // "title: x\ndate: y" right above it, producing a bogus level-2
        // section named "title: x date: y" — see `comrak_options`'s own
        // doc comment. With it on, the whole `---`/`---` block is opaque
        // front matter: part of the header, no section of its own.
        let src = "---\ntitle: x\ndate: y\n---\n\n# Real\n\nbody\n";
        let d = decls(src);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        assert_eq!(
            kinds_keys,
            vec![(DeclKind::Header, "header"), (DeclKind::Section, "h1:real")]
        );
        let h = find(&d, "header");
        assert_eq!(h.start_line, 1);
        assert_eq!(h.end_line, 5, "front matter plus the blank line after it");
        let real = find(&d, "h1:real");
        assert_eq!(real.start_line, 6);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn heading_on_the_first_line_has_no_header_unit_at_all() {
        // The "added-file" shape: a brand-new `.md` file whose very first
        // line is already a heading. A zero-line `Header` here would have
        // no base-side counterpart (so it renders `Added`), no name and no
        // text to view, and no row of its own to click — permanently
        // blocking the file from reading as Viewed. There must be no
        // `Header` `Decl` at all; the first unit is the section itself,
        // starting at line 1.
        let src = "# Title\n\nbody\n";
        let d = decls(src);
        assert!(
            d.iter().all(|x| x.kind != DeclKind::Header),
            "no Header unit at all: {d:#?}"
        );
        assert_eq!(d.len(), 1, "just the one section, nothing else");
        let title = find(&d, "h1:title");
        assert_eq!(title.start_line, 1);
        assert_eq!(title.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn sibling_headings_at_the_same_level_are_each_their_own_section() {
        let src = "## Design Notes\n\ntext\n\n## Testing\n\nmore\n";
        let d = decls(src);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        assert_eq!(
            kinds_keys,
            vec![
                (DeclKind::Section, "h2:design-notes"),
                (DeclKind::Section, "h2:testing"),
            ]
        );
        let dn = find(&d, "h2:design-notes");
        assert_eq!(dn.start_line, 1);
        assert_eq!(dn.end_line, 4, "text belongs to Design Notes, not Testing");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn every_heading_gets_its_own_section_regardless_of_nesting() {
        // No absorption: `## B` and `### C`, though deeper than `# A`, are
        // each their own `Section` — not folded into `# A`'s. Each section
        // ends exactly where the next heading (of any level) begins.
        let src = "# A\n\n## B\n\ntext under B\n\n### C\n\ntext under C\n\n# D\n";
        let d = decls(src);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        assert_eq!(
            kinds_keys,
            vec![
                (DeclKind::Section, "h1:a"),
                (DeclKind::Section, "h2:b"),
                (DeclKind::Section, "h3:c"),
                (DeclKind::Section, "h1:d"),
            ]
        );
        let a = find(&d, "h1:a");
        assert_eq!(a.start_line, 1);
        assert_eq!(a.end_line, 2, "A ends right before B begins, not at D");
        let b = find(&d, "h2:b");
        assert_eq!(b.start_line, 3);
        assert_eq!(b.end_line, 6, "B ends right before C begins");
        let c = find(&d, "h3:c");
        assert_eq!(c.start_line, 7);
        assert_eq!(c.end_line, 10, "C ends right before D begins");
        let dd = find(&d, "h1:d");
        assert_eq!(dd.start_line, 11);
        assert_eq!(
            dd.end_line,
            line_count(src),
            "D (the last heading) reaches EOF"
        );
        assert_partitions(&d, line_count(src));
    }

    /// Pins the decided rule directly: a `#` followed by two `##`s and a
    /// `###` — four sections in source order, each ending exactly where
    /// the next begins (the last one at EOF).
    #[test]
    fn hash_then_two_h2s_then_h3_is_four_sections_each_ending_at_the_next() {
        let src = "# One\n\n## Two\n\n## Three\n\n### Four\n\nbody\n";
        let d = decls(src);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        assert_eq!(
            kinds_keys,
            vec![
                (DeclKind::Section, "h1:one"),
                (DeclKind::Section, "h2:two"),
                (DeclKind::Section, "h2:three"),
                (DeclKind::Section, "h3:four"),
            ]
        );
        let one = find(&d, "h1:one");
        assert_eq!((one.start_line, one.end_line), (1, 2));
        let two = find(&d, "h2:two");
        assert_eq!((two.start_line, two.end_line), (3, 4));
        let three = find(&d, "h2:three");
        assert_eq!((three.start_line, three.end_line), (5, 6));
        let four = find(&d, "h3:four");
        assert_eq!(four.start_line, 7);
        assert_eq!(
            four.end_line,
            line_count(src),
            "the last section reaches EOF"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn sections_alternate_levels_freely_in_source_order() {
        // Level order doesn't matter at all: `### C` (deeper than `# A`)
        // and `## B` (shallower than `### C` but still deeper than `# A`)
        // each get their own section, in source order, regardless of how
        // levels move up and down between them.
        let src = "# A\n\n### C\n\n## B\n\n# D\n";
        let d = decls(src);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        assert_eq!(
            kinds_keys,
            vec![
                (DeclKind::Section, "h1:a"),
                (DeclKind::Section, "h3:c"),
                (DeclKind::Section, "h2:b"),
                (DeclKind::Section, "h1:d"),
            ]
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn a_deeper_heading_mid_run_still_gets_its_own_section() {
        let src = "## B\n\n### C\n\n## D\n";
        let d = decls(src);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        assert_eq!(
            kinds_keys,
            vec![
                (DeclKind::Section, "h2:b"),
                (DeclKind::Section, "h3:c"),
                (DeclKind::Section, "h2:d"),
            ]
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn setext_headings_are_recognized_at_both_levels() {
        let src = "Title\n=====\n\nbody\n\nSubtitle\n--------\n\nmore\n";
        let d = decls(src);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        assert_eq!(
            kinds_keys,
            vec![
                (DeclKind::Section, "h1:title"),
                (DeclKind::Section, "h2:subtitle"),
            ]
        );
        let title = find(&d, "h1:title");
        assert_eq!(
            title.start_line, 1,
            "starts at the text line, not the underline"
        );
        let subtitle = find(&d, "h2:subtitle");
        assert_eq!(
            subtitle.start_line, 6,
            "starts at the text line, not the underline"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn a_hash_inside_a_fenced_code_block_is_not_a_heading() {
        let src = "# Real Heading\n\n```\n# not a heading\n```\n\nmore text\n";
        let d = decls(src);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        assert_eq!(kinds_keys, vec![(DeclKind::Section, "h1:real-heading")]);
        let real = find(&d, "h1:real-heading");
        assert_eq!(real.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn a_heading_inside_a_blockquote_does_not_start_a_section() {
        let src = "# Real\n\n> # Not a section\n> body\n\nmore\n";
        let d = decls(src);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        assert_eq!(kinds_keys, vec![(DeclKind::Section, "h1:real")]);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn blank_lines_before_the_next_heading_belong_to_the_preceding_section() {
        let src = "# A\n\ntext\n\n\n# B\n";
        let d = decls(src);
        let a = find(&d, "h1:a");
        assert_eq!(a.end_line, 5, "both blank lines belong to A, not B");
        let b = find(&d, "h1:b");
        assert_eq!(b.start_line, 6);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn slug_lowercases_and_dashes_spaces() {
        let src = "## Design Notes\n";
        let d = decls(src);
        assert_eq!(find(&d, "h2:design-notes").name, "Design Notes");
    }

    #[test]
    fn slug_drops_punctuation_and_collapses_repeated_dashes() {
        let src = "## Foo!!!   Bar??\n";
        let d = decls(src);
        assert_eq!(find(&d, "h2:foo-bar").name, "Foo!!!   Bar??");
    }

    #[test]
    fn slug_keeps_a_hyphen_inside_a_word() {
        // Dropping it with the rest of ASCII punctuation collided
        // `a-b` with `ab` — and mangled real headings like this one.
        let src = "# serpiff-examples\n\n## a-b\n\n## ab\n";
        let d = decls(src);
        assert_eq!(find(&d, "h1:serpiff-examples").name, "serpiff-examples");
        assert_eq!(find(&d, "h2:a-b").name, "a-b");
        assert_eq!(find(&d, "h2:ab").name, "ab");
    }

    #[test]
    fn slug_maps_an_underscore_to_a_dash() {
        let src = "## snake_case name\n";
        let d = decls(src);
        assert_eq!(find(&d, "h2:snake-case-name").name, "snake_case name");
    }

    #[test]
    fn a_japanese_heading_gets_a_non_empty_distinct_key() {
        let src = "## 設計\n";
        let d = decls(src);
        let s = find(&d, "h2:設計");
        assert_eq!(s.name, "設計");
        assert_ne!(s.key, "h2:", "must not fall back to the empty-slug key");
    }

    #[test]
    fn two_different_japanese_headings_dont_collide() {
        let src = "## 設計\n\ntext\n\n## 実装\n";
        let d = decls(src);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        // Distinct keys, in particular no `#2` suffix — the whole point:
        // an earlier ASCII-only slug dropped every Japanese character,
        // so both of these collided on the same empty `h2:` key instead.
        assert_eq!(
            kinds_keys,
            vec![
                (DeclKind::Section, "h2:設計"),
                (DeclKind::Section, "h2:実装"),
            ]
        );
    }

    #[test]
    fn inserting_a_heading_in_the_middle_keeps_the_other_keys_stable() {
        // The exact failure the fix targets: with a *content*-based
        // (rather than position-based) key, a heading inserted near the
        // top must not renumber/change the key of any other section —
        // which is exactly what happened when every Japanese heading
        // slugged to the same empty string and `dedupe_keys` numbered
        // them by position instead.
        let before = "# Title\n\n## あ\n\n## い\n\n## う\n";
        let after = "# Title\n\n## 新規\n\n## あ\n\n## い\n\n## う\n";

        let d_before = decls(before);
        let d_after = decls(after);

        for key in ["h2:あ", "h2:い", "h2:う"] {
            let b = find(&d_before, key);
            let a = find(&d_after, key);
            assert_eq!(
                b.key, a.key,
                "{key} must keep the same key across the insertion"
            );
        }
        // And the newly inserted heading gets its own key, distinct from
        // all the others (no collision-driven renumbering of anything).
        let inserted = find(&d_after, "h2:新規");
        assert_eq!(inserted.name, "新規");
    }

    #[test]
    fn slug_of_punctuation_only_heading_is_empty_and_dedupes() {
        // Only ASCII punctuation slugs to `""` now (see `slugify`'s own
        // doc on why emoji no longer does) — two such headings collide on
        // the same `h2:` key and fall back to `dedupe_keys`' `#2`/`#3`,
        // same as ever.
        let src = "## !!!\n\ntext\n\n## ???\n";
        let d = decls(src);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        assert_eq!(
            kinds_keys,
            vec![(DeclKind::Section, "h2:"), (DeclKind::Section, "h2:#2")]
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn emoji_only_heading_is_kept_not_treated_as_punctuation() {
        // Emoji is not ASCII punctuation, so — unlike `slug_of_punctuation_
        // only_heading_is_empty_and_dedupes` above — it is kept in the
        // slug rather than dropped to `""`.
        let src = "## 🎉🎉\n";
        let d = decls(src);
        let s = find(&d, "h2:🎉🎉");
        assert_eq!(s.name, "🎉🎉");
    }

    #[test]
    fn a_shortcode_in_a_heading_keeps_its_name_key_and_name_span() {
        // `:tada:` is a `ShortCode` node (not `Text`) once
        // `extension.shortcodes` is on; the name, the key and the span must
        // not change from before (docs/design.md §19 「絵文字ショートコード」).
        let src = "## Release :tada: notes\n";
        let d = decls(src);
        let s = find(&d, "h2:release-tada-notes");
        assert_eq!(s.name, "Release :tada: notes");
        let span = s.name_span.expect("name_span");
        let line = "## Release :tada: notes";
        assert_eq!(span.line, 1);
        assert_eq!(span.start_char, line.find("Release").unwrap());
        assert_eq!(span.end_char, line.len());

        // First and last children, and a heading that is only a shortcode.
        let src = "# :tada: Start\n\n# End :+1:\n\n# :smile:\n";
        let d = decls(src);
        let a = find(&d, "h1:tada-start");
        assert_eq!(a.name, ":tada: Start");
        let span = a.name_span.expect("name_span");
        assert_eq!((span.line, span.start_char, span.end_char), (1, 2, 14));
        let b = find(&d, "h1:end-1");
        let span = b.name_span.expect("name_span");
        assert_eq!((span.line, span.start_char, span.end_char), (3, 2, 10));
        let c = find(&d, "h1:smile");
        let span = c.name_span.expect("name_span");
        assert_eq!((span.line, span.start_char, span.end_char), (5, 2, 9));
    }

    #[test]
    fn name_span_covers_the_text_not_the_hash_markers() {
        let src = "## Design Notes\n";
        let d = decls(src);
        let s = find(&d, "h2:design-notes");
        let span = s.name_span.expect("name_span");
        let line = "## Design Notes";
        let start = line.find("Design").unwrap();
        assert_eq!(span.line, 1);
        assert_eq!(span.start_char, start);
        assert_eq!(span.end_char, line.len());
    }

    #[test]
    fn name_span_on_a_heading_with_emphasis_covers_the_markers_too() {
        // The span is a source range, not a substring equal to `name`:
        // `name` is the rendered text (`Design Notes`, via `heading_text`,
        // no `*`s), but `name_span` still points at the heading's own
        // TEXT in the source, `*`s included — only the leading `##` (and,
        // for a closed heading, a trailing one) is excluded.
        let src = "## Design *Notes*\n";
        let d = decls(src);
        let s = find(&d, "h2:design-notes");
        assert_eq!(s.name, "Design Notes");
        let span = s.name_span.expect("name_span");
        let line = "## Design *Notes*";
        let start = line.find("Design").unwrap();
        assert_eq!(span.line, 1);
        assert_eq!(span.start_char, start);
        assert_eq!(span.end_char, line.len());
    }

    #[test]
    fn name_span_on_a_closed_atx_heading_excludes_the_trailing_hashes() {
        let src = "## Design Notes ##\n";
        let d = decls(src);
        let s = find(&d, "h2:design-notes");
        let span = s.name_span.expect("name_span");
        let line = "## Design Notes ##";
        let start = line.find("Design").unwrap();
        let end = line.find(" ##").unwrap();
        assert_eq!(span.start_char, start);
        assert_eq!(span.end_char, end);
    }

    #[test]
    fn name_span_on_a_multi_line_setext_heading_does_not_overrun_the_first_line() {
        // "AB\nCD\n=\n": a level-1 setext heading whose text spans two
        // physical lines ("AB" then "CD"). `heading_text` joins them with
        // a space ("AB CD"), but `name_span` must stay confined to line 1
        // ("AB" only, 2 chars) — comrak's `SoftBreak` between the two
        // lines reports its own `end.column` as 3 (one past "AB"'s last
        // real char, col 2), which the naive union would otherwise accept
        // as `end_char` since the `SoftBreak` also reports `line: 1` for
        // both its start and end (see `heading_name_span`'s own doc
        // comment on why this needs an explicit clamp).
        let src = "AB\nCD\n=\n";
        let d = decls(src);
        let s = find(&d, "h1:ab-cd");
        assert_eq!(s.name, "AB CD");
        let span = s.name_span.expect("name_span");
        assert_eq!(span.line, 1);
        assert_eq!(span.start_char, 0);
        assert_eq!(span.end_char, 2, "must not overrun \"AB\"'s own 2 chars");
    }

    #[test]
    fn name_span_on_a_setext_heading_after_a_lead_in_paragraph_is_still_exact() {
        // Regression check: the `line_char_len` clamp must not shorten an
        // ordinary single-physical-line setext heading (no `SoftBreak`
        // child at all here) even when it isn't the first thing in the
        // file.
        let src = "Intro text.\n\nTitle\n=====\n\nbody\n";
        let d = decls(src);
        let s = find(&d, "h1:title");
        let span = s.name_span.expect("name_span");
        assert_eq!(span.line, 3);
        assert_eq!(span.start_char, 0);
        assert_eq!(span.end_char, "Title".len());
    }

    #[test]
    fn empty_heading_has_no_name_and_no_name_span() {
        let src = "#\n\ntext\n";
        let d = decls(src);
        let s = find(&d, "h1:");
        assert_eq!(s.name, "");
        assert_eq!(s.name_span, None);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn header_has_no_name_span() {
        let src = "text\n\n# A\n";
        let d = decls(src);
        assert_eq!(find(&d, "header").name_span, None);
    }

    #[test]
    fn syntax_never_yields_parse_error() {
        // Deliberately weird/unbalanced Markdown — never a ParseError.
        for src in [
            "# unterminated *emphasis\n",
            "> nested\n> > quotes\n\n# H\n",
            "|broken|table\n|-\n",
            "[link](\n\n# H\n",
        ] {
            let result = MarkdownLanguage.decls(src.as_bytes());
            assert!(result.is_ok(), "expected Ok for {src:?}, got {result:?}");
        }
    }

    #[test]
    fn lone_cr_heading_on_the_first_line_after_a_paragraph() {
        // comrak: paragraph 1, H1 2:1; both are `\n` line 1.
        let src = "a\r# A\r";
        let d = decls(src);
        assert_eq!(d.len(), 1, "{d:#?}");
        let s = &d[0];
        assert_eq!(s.kind, DeclKind::Section);
        assert_eq!(s.key, "h1:a");
        assert_eq!((s.start_line, s.end_line), (1, 1));
        assert_eq!(s.hash, content_hash(src.as_bytes()));
        assert_eq!(
            s.name_span,
            Some(NameSpan {
                line: 1,
                start_char: 4,
                end_char: 5
            })
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn lone_cr_second_heading_is_absorbed_into_the_first_section() {
        let src = "# A\r## B\r";
        let d = decls(src);
        assert_eq!(d.len(), 1, "{d:#?}");
        assert_eq!(d[0].key, "h1:a");
        assert_eq!((d[0].start_line, d[0].end_line), (1, 1));
        assert_eq!(d[0].hash, content_hash(src.as_bytes()));
        assert_eq!(
            d[0].name_span,
            Some(NameSpan {
                line: 1,
                start_char: 2,
                end_char: 3
            })
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn lone_cr_after_an_lf_line_gives_header_and_one_section() {
        let src = "a\n# A\r## B\n";
        let d = decls(src);
        assert_eq!(d.len(), 2, "{d:#?}");
        assert_eq!(d[0].key, "header");
        assert_eq!((d[0].start_line, d[0].end_line), (1, 1));
        assert_eq!(d[0].hash, content_hash(b"a\n"));
        assert_eq!(d[1].key, "h1:a");
        assert_eq!((d[1].start_line, d[1].end_line), (2, 2));
        assert_eq!(d[1].hash, content_hash(b"# A\r## B\n"));
        assert_eq!(
            d[1].name_span,
            Some(NameSpan {
                line: 2,
                start_char: 2,
                end_char: 3
            })
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn lone_cr_sections_on_separate_lf_lines_stay_separate() {
        let src = "# A\rx\n## B\ry\n";
        let d = decls(src);
        assert_eq!(d.len(), 2, "{d:#?}");
        assert_eq!((d[0].start_line, d[0].end_line), (1, 1));
        assert_eq!((d[1].start_line, d[1].end_line), (2, 2));
        assert_eq!(d[1].hash, content_hash(b"## B\ry\n"));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn lone_cr_setext_heading_spanning_cr_lines() {
        let src = "Title\rcont\r===\r";
        let d = decls(src);
        assert_eq!(d.len(), 1, "{d:#?}");
        assert_eq!(d[0].key, "h1:title-cont");
        assert_eq!((d[0].start_line, d[0].end_line), (1, 1));
        assert_eq!(
            d[0].name_span,
            Some(NameSpan {
                line: 1,
                start_char: 0,
                end_char: 5
            })
        );
    }

    #[test]
    fn lone_cr_name_span_counts_chars_from_the_lf_line_start() {
        // "あい\r" is 3 chars, so the heading text starts at char 3 + 2.
        let src = "あい\r# 見出し\n";
        let d = decls(src);
        let s = d.last().unwrap();
        assert_eq!(s.key, "h1:見出し");
        assert_eq!(
            s.name_span,
            Some(NameSpan {
                line: 1,
                start_char: 5,
                end_char: 8
            })
        );
        assert_partitions(&d, line_count(src));
    }

    fn ns(line: u32, start_char: usize, end_char: usize) -> Option<NameSpan> {
        Some(NameSpan {
            line,
            start_char,
            end_char,
        })
    }

    #[test]
    fn crlf_and_cr_free_sources_are_unchanged_by_the_line_map() {
        let src = "a\r\n# A\r\nbody\r\n## B\r\n";
        let d = decls(src);
        assert_eq!(d.len(), 3);
        assert_eq!(d[0].hash, content_hash(b"a\r\n"));
        assert_eq!((d[1].start_line, d[1].end_line), (2, 3));
        assert_eq!(d[1].hash, content_hash(b"# A\r\nbody\r\n"));
        assert_eq!(d[1].name_span, ns(2, 2, 3));
        assert_eq!((d[2].start_line, d[2].end_line), (4, 4));
        assert_eq!(d[2].hash, content_hash(b"## B\r\n"));
        assert_eq!(d[2].name_span, ns(4, 3, 4));
        assert_partitions(&d, line_count(src));
        let lf = decls("a\n# A\nbody\n## B\n");
        let spans: Vec<_> = lf.iter().map(|d| (d.start_line, d.end_line)).collect();
        let crlf: Vec<_> = d.iter().map(|d| (d.start_line, d.end_line)).collect();
        assert_eq!(spans, crlf);
        assert_eq!(lf[1].name_span, ns(2, 2, 3));
    }

    #[test]
    fn name_span_end_is_clamped_to_the_line_without_a_lone_cr() {
        // Unchanged from before the lone-CR mapping existed.
        assert_eq!(decls("Title \ncont\n===\n")[0].name_span, ns(1, 0, 6));
        assert_eq!(decls("Title  \ncont\n===\n")[0].name_span, ns(1, 0, 7));
    }

    #[test]
    fn lone_cr_setext_name_span_is_clamped_to_the_comrak_line() {
        assert_eq!(decls("Title\rcont\r===\r")[0].name_span, ns(1, 0, 5));
        assert_eq!(decls("Title  \rcont\r===\r")[0].name_span, ns(1, 0, 7));
        assert_eq!(decls("Title \rcont\r===\r")[0].name_span, ns(1, 0, 6));
    }

    #[test]
    fn lone_cr_inside_front_matter_does_not_shift_lines() {
        let src = "---\nx\ry\n---\n# H\n";
        let d = decls(src);
        assert_eq!(d.len(), 2, "{d:#?}");
        assert_eq!(d[0].key, "header");
        assert_eq!((d[0].start_line, d[0].end_line), (1, 3));
        assert_eq!(d[0].hash, content_hash(b"---\nx\ry\n---\n"));
        assert_eq!(d[1].key, "h1:h");
        assert_eq!((d[1].start_line, d[1].end_line), (4, 4));
        assert_eq!(d[1].name_span, ns(4, 2, 3));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn lone_cr_after_front_matter_still_maps() {
        let src = "---\nx: 1\n---\na\r# H\n";
        let d = decls(src);
        let h = find(&d, "h1:h");
        assert_eq!((h.start_line, h.end_line), (4, 4));
        assert_eq!(h.name_span, ns(4, 4, 5));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn lone_cr_with_bom_and_front_matter() {
        let src = "\u{feff}---\nx\ry\n---\n# H\n";
        let d = decls(src);
        let h = find(&d, "h1:h");
        assert_eq!((h.start_line, h.end_line), (4, 4));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn lone_cr_blank_line_then_crlf() {
        let src = "\r\r\n# A\r\n";
        let d = decls(src);
        assert_eq!(d.len(), 2, "{d:#?}");
        assert_eq!(
            (d[0].key.as_str(), d[0].start_line, d[0].end_line),
            ("header", 1, 1)
        );
        assert_eq!(
            (d[1].key.as_str(), d[1].start_line, d[1].end_line),
            ("h1:a", 2, 2)
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn three_headings_on_one_lf_line_merge_into_the_first() {
        let src = "# A\r## B\r### C\rx\n#### D\n";
        let d = decls(src);
        assert_eq!(d.len(), 2, "{d:#?}");
        assert_eq!(
            (d[0].key.as_str(), d[0].start_line, d[0].end_line),
            ("h1:a", 1, 1)
        );
        assert_eq!(
            (d[1].key.as_str(), d[1].start_line, d[1].end_line),
            ("h4:d", 2, 2)
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn lone_cr_heading_followed_by_more_lines_has_the_right_name_span() {
        // comrak's `sourcepos_chars` gets these wrong (a line that starts
        // after a lone CR, ends in `\n` and is followed by more lines).
        let d = decls("b\r## Mid\nc\n");
        let h = find(&d, "h2:mid");
        assert_eq!((h.start_line, h.end_line), (1, 2));
        assert_eq!(h.name_span, ns(1, 5, 8));

        let d = decls("a\n\n## A\r## B\nc\n");
        let h = find(&d, "h2:a");
        assert_eq!(h.name_span, ns(3, 3, 4));

        let d = decls("x\nSee.\r## Mid-line heading\nBody\n");
        let h = find(&d, "h2:mid-line-heading");
        assert_eq!(h.name_span, ns(2, 8, 24));
    }

    #[test]
    fn lone_cr_multibyte_heading_name_span_counts_chars() {
        let d = decls("あ\r## 日本語\nx\n");
        let h = find(&d, "h2:日本語");
        assert_eq!(h.name_span, ns(1, 5, 8));
    }

    #[test]
    fn lone_cr_sources_always_partition() {
        for src in [
            "a\r# A\r",
            "# A\r## B\r",
            "a\n# A\r## B\n",
            "\r\r# A\r\r## B\n\r",
            "x\r# A\ry\n## B\rz\n### C\n",
        ] {
            let d = decls(src);
            assert_partitions(&d, line_count(src));
        }
    }

    #[test]
    fn non_utf8_input_yields_parse_error() {
        let mut src = b"# Title ".to_vec();
        src.push(0xff);
        src.push(0xfe);
        assert!(std::str::from_utf8(&src).is_err());
        let err = MarkdownLanguage.decls(&src).unwrap_err();
        assert_eq!(err, ParseError);
    }

    #[test]
    fn nul_byte_input_yields_parse_error() {
        let src = b"# Title\n\0\n";
        let err = MarkdownLanguage.decls(src).unwrap_err();
        assert_eq!(err, ParseError);
    }

    #[test]
    fn outline_dispatches_md_and_markdown_extensions() {
        assert!(matches!(
            outline("README.md", b"# Title\n"),
            Outline::Decls(_)
        ));
        assert!(matches!(
            outline("docs/design.markdown", b"# Title\n"),
            Outline::Decls(_)
        ));
        assert_eq!(outline("README.MD", b"# Title\n"), Outline::Unsupported);
    }

    #[test]
    fn partition_property_holds_for_all_fixtures() {
        for src in [
            "",
            "text only, no headings at all\n",
            "# Title\n",
            "# Title\nno trailing newline",
            "# A\n\n## B\n\n### C\n\n## D\n\n# E\n",
            "Title\n=====\n\nbody\n",
            "#\n\n##\n",
        ] {
            let d = decls(src);
            assert_partitions(&d, line_count(src));
        }
    }
}
