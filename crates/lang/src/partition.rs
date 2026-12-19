//! Language-independent machinery for building a [`Decl`] partition.
//!
//! Every supported header-plus-declarations language partitions a file
//! into a gap-free run of units (docs/design.md §4): a `header` followed
//! by one unit per top-level declaration, each unit's end extended over
//! the run of blank lines that immediately follows it, the last unit
//! stretched to the file's last line. `build_decls` implements this
//! rule once, for every such language (`go`,
//! `typescript`, and `rust`) to
//! share; `typescript` and `rust`
//! further share a handful of node-level helpers and the same-line-join/
//! header-clamp logic below, since both sit on grammars with looser
//! shapes than Go's (overloads, packed one-liners, a header-ish node that
//! can share its own line with the first real unit).
//!
//! `markdown` needs some of the same low-level byte/line arithmetic (this
//! module's other functions) but not the partition rule itself — a
//! Markdown *section* ends at the next heading, not at "syntactic end plus
//! trailing blanks" — so it calls the shared helpers directly rather than
//! going through `build_decls`.
//!
//! [`Decl`]: crate::Decl

use tree_sitter::Node;

use crate::{Decl, DeclKind, NameSpan, ParseError, dedupe_keys};

/// Rejects anything that isn't valid UTF-8 or contains a NUL byte, the
/// up-front check every [`Language`](crate::Language) impl performs before
/// doing any language-specific parsing at all (see [`Decl::hash`]'s doc:
/// content is hashed as exact bytes, so the source must first be known-good
/// text to make sense of "a line" in the first place).
pub(crate) fn validate_text(src: &[u8]) -> Result<&str, ParseError> {
    let text = std::str::from_utf8(src).map_err(|_| ParseError)?;
    if text.contains('\0') {
        return Err(ParseError);
    }
    Ok(text)
}

/// Byte offset of the start of each 1-based line: `starts[i]` is the start
/// of line `i + 1`. A trailing `\n` at end-of-file does not start a new
/// (empty) line, so `starts.len()` is the file's line count per the same
/// rule `Decl::start_line`/`end_line` use: an empty file has 1 line, and a
/// file ending without a trailing newline still counts its last (partial)
/// line.
pub(crate) fn line_starts(src: &[u8]) -> Vec<usize> {
    let mut starts = vec![0usize];
    for (i, &b) in src.iter().enumerate() {
        if b == b'\n' && i + 1 != src.len() {
            starts.push(i + 1);
        }
    }
    starts
}

/// Maps line numbers from a parser that treats a lone `\r` as a line ending
/// (CommonMark, so `comrak`) onto serpiff's `\n`-based line numbers
/// (`line_starts`, `DiffRow`, git).
///
/// A "parser line" is delimited by `\r\n`, a lone `\r`, or `\n`, each counted
/// as one line ending. [`LineMap::line`] returns the `\n`-based line that
/// contains the first byte of a parser line, and [`LineMap::char_column`]
/// converts a 1-based **byte** column on a parser line into a 0-based char
/// column on the `\n` line.
/// For a source with no lone `\r` (outside a front matter prefix, see
/// [`LineMap::with_lf_only_prefix`]) the line numbers are the identity and
/// only the `\n` line starts are kept.
#[derive(Debug, Clone)]
pub struct LineMap {
    /// Byte offset of the start of each `\n`-based line (`line_starts`);
    /// its length is the line count (a trailing `\n` starts no new line).
    starts: Vec<usize>,
    /// `None` for the identity. Otherwise one entry per parser line.
    entries: Option<Vec<Entry>>,
}

/// One parser line of a non-identity [`LineMap`].
#[derive(Debug, Clone, Copy)]
struct Entry {
    /// The `\n`-based line (1-based) containing the parser line's first byte.
    line: u32,
    /// Byte offset of the parser line's first byte.
    start_byte: usize,
    /// Chars from that `\n` line's start to the parser line's start.
    prefix_chars: usize,
    /// Chars of the parser line's own content, excluding its line ending.
    len_chars: usize,
}

impl LineMap {
    /// Builds the map for `src` (a prefix of 0, see
    /// [`with_lf_only_prefix`](Self::with_lf_only_prefix)). `src` should be
    /// valid UTF-8 (a non-UTF-8 byte only makes the char counts
    /// approximate; nothing panics).
    pub fn new(src: &[u8]) -> Self {
        Self::with_lf_only_prefix(src, 0)
    }

    /// Like [`new`](Self::new), but the first `prefix_len` bytes are split
    /// into parser lines by `\n` only: a lone `\r` there is an ordinary char.
    ///
    /// Use this for a parser configured with `comrak`'s
    /// `front_matter_delimiter`: `comrak` counts the lines of the front
    /// matter block by `\n` only (a lone `\r` inside it does not advance its
    /// line counter), so everything after the block is numbered as if the
    /// block's lone `\r`s were not line endings. `prefix_len` is the byte
    /// length of the block from the start of `src` (a leading BOM plus the
    /// `NodeValue::FrontMatter` text); it should end right after a `\n` or at
    /// the end of `src`. A `prefix_len` beyond `src.len()` is clamped.
    pub fn with_lf_only_prefix(src: &[u8], prefix_len: usize) -> Self {
        let prefix_len = prefix_len.min(src.len());
        let starts = line_starts(src);
        let has_lone_cr = src
            .iter()
            .enumerate()
            .any(|(i, &b)| b == b'\r' && i >= prefix_len && src.get(i + 1) != Some(&b'\n'));
        if !has_lone_cr {
            return Self {
                starts,
                entries: None,
            };
        }
        let mut entries = vec![Entry {
            line: 1,
            start_byte: 0,
            prefix_chars: 0,
            len_chars: 0,
        }];
        let mut nl_line = 1u32;
        // Chars since the `\n` line's start / since the parser line's start.
        let mut chars = 0usize;
        let mut cur_len = 0usize;
        for (i, &b) in src.iter().enumerate() {
            let has_next = i + 1 < src.len();
            let is_char_start = b & 0xC0 != 0x80;
            match b {
                b'\n' => {
                    entries.last_mut().expect("non-empty").len_chars = cur_len;
                    if has_next {
                        nl_line += 1;
                        chars = 0;
                        cur_len = 0;
                        entries.push(Entry {
                            line: nl_line,
                            start_byte: i + 1,
                            prefix_chars: 0,
                            len_chars: 0,
                        });
                    }
                }
                // Half of a CRLF: not content of the parser line.
                b'\r' if src.get(i + 1) == Some(&b'\n') => chars += 1,
                b'\r' if i >= prefix_len => {
                    chars += 1;
                    entries.last_mut().expect("non-empty").len_chars = cur_len;
                    if has_next {
                        cur_len = 0;
                        entries.push(Entry {
                            line: nl_line,
                            start_byte: i + 1,
                            prefix_chars: chars,
                            len_chars: 0,
                        });
                    }
                }
                _ => {
                    if is_char_start {
                        chars += 1;
                        cur_len += 1;
                    }
                }
            }
        }
        entries.last_mut().expect("non-empty").len_chars = cur_len;
        Self {
            starts,
            entries: Some(entries),
        }
    }

    /// Whether parser lines and `\n` lines coincide (no lone `\r` outside a
    /// front matter prefix), so [`line`](Self::line) is the identity.
    pub fn is_identity(&self) -> bool {
        self.entries.is_none()
    }

    /// The `\n`-based 1-based line containing the first byte of parser line
    /// `comrak_line` (1-based). `0` counts as line 1 and a line past the end
    /// clamps to the last line, identically for the identity map.
    pub fn line(&self, comrak_line: u32) -> u32 {
        match &self.entries {
            None => comrak_line.clamp(1, self.starts.len() as u32),
            Some(_) => self.entry(comrak_line).line,
        }
    }

    /// Converts a 1-based **byte** column `byte_col` on parser line
    /// `comrak_line` (as `comrak` reports it with `parse.sourcepos_chars`
    /// off) into a 0-based char column counted from the start of the `\n`
    /// line [`line`](Self::line) returns: the number of chars between that
    /// line's start and the byte `byte_col` points at.
    ///
    /// `comrak`'s own `parse.sourcepos_chars` must not be used: in 0.55 it
    /// breaks the columns of a parser line that starts after a lone `\r`,
    /// ends in `\n` and is followed by more lines. Byte columns are right in
    /// every case, so take them and convert here.
    ///
    /// For an exclusive end column pass the end column + 1 (comrak's end
    /// points at the last byte of the last char, so the position just after
    /// it is the boundary). `src` must be the text the map was built from.
    pub fn char_column(&self, src: &[u8], comrak_line: u32, byte_col: usize) -> usize {
        let (line, start_byte) = match &self.entries {
            None => {
                let line = self.line(comrak_line);
                (line, self.starts[line as usize - 1])
            }
            Some(_) => {
                let e = self.entry(comrak_line);
                (e.line, e.start_byte)
            }
        };
        let from = self.starts[line as usize - 1].min(src.len());
        let pos = (start_byte + byte_col.saturating_sub(1)).clamp(from, src.len());
        src[from..pos].iter().filter(|&&b| b & 0xC0 != 0x80).count()
    }

    /// The column (as in [`char_column`](Self::char_column), a 0-based
    /// exclusive end) just past the last content char of parser line
    /// `comrak_line`, i.e. before its `\r\n` / `\r` / `\n`. Use it to clamp an
    /// end column to the parser line's own text. `None` for the identity
    /// map, where the parser line is the `\n` line itself.
    pub fn line_end_column(&self, comrak_line: u32) -> Option<usize> {
        self.entries.as_ref()?;
        let e = self.entry(comrak_line);
        Some(e.prefix_chars + e.len_chars)
    }

    fn entry(&self, comrak_line: u32) -> Entry {
        let e = self.entries.as_deref().expect("non-identity map");
        e[(comrak_line.max(1) as usize - 1).min(e.len() - 1)]
    }
}

/// The text of 1-based line `n`, excluding its trailing `\n` (a CRLF
/// line's trailing `\r` is kept as content, since `str::trim` already
/// treats `\r` as whitespace — see [`extend_over_blank_run`]). `n` must be
/// in `1..=starts.len()`. `src` is assumed already validated as UTF-8 by
/// [`validate_text`], and every cut point is at an ASCII `\n`, so `None` is
/// unreachable in practice — but [`extend_over_blank_run`] treats it as
/// "not blank" rather than unwrapping, so a caller bug here can only ever
/// stop a blank run early, never silently swallow a line into the wrong
/// unit.
pub(crate) fn line_text<'a>(src: &'a [u8], starts: &[usize], n: u32) -> Option<&'a str> {
    let idx = n as usize - 1;
    let from = starts[idx];
    let to = if idx + 1 < starts.len() {
        // `starts[idx + 1]` is the byte right after line `n`'s trailing
        // `\n` (see `line_starts`'s doc), so the `\n` itself sits one
        // byte before it — always a valid UTF-8 boundary, since `\n` is
        // itself ASCII.
        starts[idx + 1] - 1
    } else {
        src.len()
    };
    std::str::from_utf8(&src[from..to]).ok()
}

/// The last line of the run of blank lines (`line.trim().is_empty()`)
/// starting right after `end` — i.e. at line `end + 1` — or `end` itself
/// if line `end + 1` doesn't exist (`end == line_count`) or isn't blank.
/// Never returns more than `line_count`. A spaces/tabs-only line counts as
/// blank, and so does a lone `\r` before a CRLF line's `\n`. A line whose
/// text [`line_text`] couldn't decode counts as NOT blank — failing
/// closed rather than open, so a decoding failure can only make a unit's
/// boundary land earlier than it should, never absorb lines it has no
/// evidence are actually blank.
pub(crate) fn extend_over_blank_run(
    src: &[u8],
    starts: &[usize],
    end: u32,
    line_count: u32,
) -> u32 {
    let mut last = end;
    let mut next = end + 1;
    while next <= line_count {
        match line_text(src, starts, next) {
            Some(text) if text.trim().is_empty() => {
                last = next;
                next += 1;
            }
            _ => break,
        }
    }
    last
}

/// The exact bytes of 1-based inclusive line range `start..=end`,
/// including each line's trailing `\n` where present (the file's last
/// line may lack one).
///
/// Returns [`ParseError`] instead of silently clamping if the range is
/// invalid (`start` is 0, `start > end`, or `end` exceeds the file's line
/// count) — a caller bug (e.g. an inverted range from a header/decl
/// boundary miscalculation) should surface as a parse failure, not a
/// wrong-but-in-bounds hash. [`markdown`](crate::markdown) instead falls
/// back to an empty slice (`unwrap_or(&[])`) at its own call sites rather
/// than propagate this error: comrak counts a lone `\r` as its own line
/// ending but [`line_starts`] does not, so an invalid range here is a real
/// (if rare) case for Markdown, not just a theoretical caller bug — see
/// its own module doc.
pub(crate) fn unit_bytes<'a>(
    src: &'a [u8],
    starts: &[usize],
    start: u32,
    end: u32,
) -> Result<&'a [u8], ParseError> {
    let total = starts.len();
    if start == 0 || start > end || end as usize > total {
        return Err(ParseError);
    }
    let from = starts[start as usize - 1];
    let to = if (end as usize) < total {
        starts[end as usize]
    } else {
        src.len()
    };
    Ok(&src[from..to])
}

/// `blake3` hex digest, identical to `serpiff_core::hash::content_hash`.
/// `lang` cannot depend on `serpiff-core` (stage 2 has `core` depend on
/// `lang` instead), so this is a direct `blake3` dependency computing the
/// same digest rather than a shared helper.
pub(crate) fn content_hash(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

/// Converts `node`'s own position to a [`NameSpan`]: tree-sitter reports
/// `start_position()`/`end_position()` as `(row, byte column)`, but this
/// codebase counts columns in `char`s everywhere outside `serpiff-lsp`'s
/// UTF-16 boundary (see [`Decl::name_span`]'s doc), so the byte column is
/// turned into a char count by re-decoding the line's bytes up to it.
///
/// `node` must be a single-line name node (`start`/`end` sharing one row)
/// — true of every name node Go's grammar produces, but not a guarantee
/// this function can make on a caller's behalf for every grammar: a
/// future language whose own *computed* name/key can span lines must not
/// call this on such a node. A multi-line `node` returns [`ParseError`]
/// rather than panicking.
pub(crate) fn name_span_of(node: Node, src: &[u8]) -> Result<NameSpan, ParseError> {
    let start = node.start_position();
    let end = node.end_position();
    if start.row != end.row {
        return Err(ParseError);
    }
    let line_start_byte = node.start_byte() - start.column;
    let start_char = std::str::from_utf8(&src[line_start_byte..node.start_byte()])
        .map_err(|_| ParseError)?
        .chars()
        .count();
    let end_char = std::str::from_utf8(&src[line_start_byte..node.end_byte()])
        .map_err(|_| ParseError)?
        .chars()
        .count();
    Ok(NameSpan {
        line: start.row as u32 + 1,
        start_char,
        end_char,
    })
}

/// Like [`name_span_of`], but lenient: a multi-line name node degrades to
/// `None` here rather than failing the whole file's parse. Used by every
/// grammar where a name-shaped node isn't guaranteed single-line the way
/// Go's grammar guarantees ([`typescript`](crate::typescript) and
/// [`rust`](crate::rust)); Go itself calls [`name_span_of`] directly and
/// propagates its `Err`, since a multi-line name there would indicate a
/// caller bug worth surfacing, not a grammar shape worth degrading over.
pub(crate) fn maybe_span(node: Node, src: &[u8]) -> Option<NameSpan> {
    name_span_of(node, src).ok()
}

/// A declaration node's named field, as a node rather than text — every
/// caller immediately wants both the field's own text (via [`text`]) and
/// its position (via [`name_span_of`]/[`maybe_span`]), so this is the one
/// lookup both are built from. Shared by [`typescript`](crate::typescript)
/// and [`rust`](crate::rust).
pub(crate) fn field<'a>(node: Node<'a>, name: &str) -> Option<Node<'a>> {
    node.child_by_field_name(name)
}

/// `node`'s own source text. Shared by [`typescript`](crate::typescript)
/// and [`rust`](crate::rust).
pub(crate) fn text(node: Node, src: &[u8]) -> Result<String, ParseError> {
    node.utf8_text(src)
        .map(str::to_string)
        .map_err(|_| ParseError)
}

/// 1-based first line of `node`'s own span. Shared by
/// [`typescript`](crate::typescript) and [`rust`](crate::rust).
pub(crate) fn start_line(node: Node) -> u32 {
    node.start_position().row as u32 + 1
}

/// 1-based last line of `node`'s own span — the line its last actual
/// character sits on. Shared by [`typescript`](crate::typescript) and
/// [`rust`](crate::rust).
///
/// Normally this is just `end.row + 1`, but some grammar rules report an
/// `end` position of column 0 on the row *following* the node's last real
/// character — tree-sitter-rust's `///`/`//!` line comment is the concrete
/// case this module was built to handle: its own `doc_comment` child node
/// deliberately includes the comment's trailing newline in its span (see
/// [`rust`](crate::rust)'s module doc), so the comment's own `end_position`
/// lands at column 0 of the *next* row even though nothing on that row was
/// actually consumed. Naively adding 1 there would make a header/unit
/// swallow a line it never touched. When `end.column == 0` and the node
/// spans more than one row, the last row it actually touched is `end.row`
/// itself (not `end.row + 1`) — so this function returns that instead.
pub(crate) fn end_line(node: Node) -> u32 {
    let start = node.start_position();
    let end = node.end_position();
    if end.column == 0 && end.row > start.row {
        end.row as u32
    } else {
        end.row as u32 + 1
    }
}

/// The first child of `node` (named or not) with kind `kind` — used to
/// find an unnamed token (e.g. `impl`, `{`, `!`) as well as a named one.
/// Shared by [`typescript`](crate::typescript) and [`rust`](crate::rust).
pub(crate) fn find_child_kind<'a>(node: Node<'a>, kind: &str) -> Option<Node<'a>> {
    (0..node.child_count())
        .filter_map(|i| node.child(i))
        .find(|c| c.kind() == kind)
}

/// Clamps a header/head-unit's own end-candidate line down to just before
/// `first_unit_start` whenever the candidate would reach at or past it —
/// concretely, a header-ish node sharing its own source line with the
/// scope's first real unit (`import a from 'a'; function f() {}` in
/// TypeScript, `use a; fn f() {}` in Rust). Left uncorrected,
/// `header_end_candidate` would be `>=` the first unit's own start line,
/// which [`build_decls`] treats as an inverted range and rejects outright.
/// Clamping it down instead leaves that shared line entirely to the unit
/// that follows, same as any other content sharing a unit's own line.
///
/// Returns `None` if the clamped end would be line 0 — i.e. the first
/// unit's own start already *is* line 1, with nothing at all before it.
/// Shared by [`typescript`](crate::typescript) and [`rust`](crate::rust).
pub(crate) fn clamp_header_end(end: u32, first_unit_start: u32) -> Option<u32> {
    if end >= first_unit_start {
        first_unit_start.checked_sub(1).filter(|&e| e > 0)
    } else {
        Some(end)
    }
}

/// What [`merge_same_line`] needs from a language's own raw-unit type:
/// enough to detect a same-line collision (`start_line`/`syntactic_end`)
/// and to extend the surviving unit's end to absorb the one that merges
/// into it. Each language keeps its own raw-unit struct (they carry
/// different extra fields — e.g. TypeScript's overload-merge `func_name`)
/// and just implements this trait for it, rather than share the struct
/// itself.
pub(crate) trait SameLineUnit {
    fn start_line(&self) -> u32;
    fn syntactic_end(&self) -> u32;
    fn set_syntactic_end(&mut self, end: u32);
}

/// Folds a unit into the previous one whenever it would start on the same
/// source line as the previous unit's own syntactic end (`const a = 1;
/// const b = 2;` in TypeScript, `struct A; struct B;` in Rust, or a whole
/// class/impl packed onto one line) — required by [`build_decls`], which
/// treats two such units as a hard [`ParseError`] rather than guess how to
/// join them. Shared by [`typescript`](crate::typescript) and
/// [`rust`](crate::rust): each passes its own `Vec` of raw units (in
/// source order), having implemented [`SameLineUnit`] for its own raw-unit
/// type.
pub(crate) fn merge_same_line<T: SameLineUnit>(units: Vec<T>) -> Vec<T> {
    let mut out: Vec<T> = Vec::with_capacity(units.len());
    for unit in units {
        if let Some(prev) = out.last_mut()
            && unit.start_line() <= prev.syntactic_end()
        {
            let new_end = prev.syntactic_end().max(unit.syntactic_end());
            prev.set_syntactic_end(new_end);
            continue;
        }
        out.push(unit);
    }
    out
}

/// One unit as [`rust`](crate::rust), [`swift`](crate::swift) and
/// [`python`](crate::python) see it,
/// before the final [`merge_same_line`] pass decides whether it survives as
/// its own [`UnitSpec`] or gets folded into a neighbor.
/// ([`typescript`](crate::typescript) keeps its own, with an extra
/// overload-merge field.)
#[derive(Debug)]
pub(crate) struct RawUnit {
    pub kind: DeclKind,
    pub name: String,
    pub key: String,
    pub name_span: Option<NameSpan>,
    /// 1-based first line of this unit's own syntactic node — used only by
    /// [`merge_same_line`] (never by [`build_decls`], which computes a
    /// unit's actual start itself).
    pub start_line: u32,
    pub syntactic_end: u32,
    /// A disambiguator appended to `key` only when another unit ends up
    /// with the same key — Swift's argument labels (`(x:_:)`) on an
    /// overloaded function/method. Always `None` for Rust.
    pub overload_suffix: Option<String>,
}

impl RawUnit {
    /// A unit spanning exactly `pos`'s own lines.
    pub fn simple(
        kind: DeclKind,
        name: String,
        key: String,
        name_span: Option<NameSpan>,
        pos: Node,
    ) -> RawUnit {
        RawUnit {
            kind,
            name,
            key,
            name_span,
            start_line: start_line(pos),
            syntactic_end: end_line(pos),
            overload_suffix: None,
        }
    }

    pub fn into_unit_spec(self) -> UnitSpec {
        UnitSpec {
            kind: self.kind,
            name: self.name,
            key: self.key,
            name_span: self.name_span,
            receiver: None,
            syntactic_end: self.syntactic_end,
        }
    }
}

impl SameLineUnit for RawUnit {
    fn start_line(&self) -> u32 {
        self.start_line
    }

    fn syntactic_end(&self) -> u32 {
        self.syntactic_end
    }

    fn set_syntactic_end(&mut self, end: u32) {
        self.syntactic_end = end;
    }
}

/// Collapses every run of whitespace (including newlines) to a single
/// space and trims the ends — for a name built from source text that may
/// span lines (a Rust impl's `Type`/`Trait`, a Swift extension's
/// conformance list), so it still keys/displays as one line.
pub(crate) fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Removes every whitespace character, so a callee written across lines
/// (`focusManager\n  .setEventListener(...)`) keys and displays the same
/// as one written on one line. Shared by [`typescript`](crate::typescript)
/// and [`swift`](crate::swift).
pub(crate) fn strip_whitespace(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).collect()
}

/// First node in `node`'s subtree (preorder, `node` itself excluded) whose
/// kind is one of `kinds`. Shared by [`go`](crate::go) (the first spec of
/// a possibly grouped declaration — see its call site),
/// [`python`](crate::python) and [`swift`](crate::swift) (the first
/// identifier a binding pattern binds).
pub(crate) fn first_descendant_of_kinds<'a>(node: Node<'a>, kinds: &[&str]) -> Option<Node<'a>> {
    // An explicit stack, not a recursion: a binding pattern can nest tens of
    // thousands of levels (docs/design.md, Swift, "構文木のたどり方（スタック）",
    // #414). Children are pushed in reverse so they pop in source order.
    let mut stack = Vec::new();
    let push_children = |node: Node<'a>, stack: &mut Vec<Node<'a>>| {
        let mut cursor = node.walk();
        let children: Vec<Node<'a>> = node.children(&mut cursor).collect();
        stack.extend(children.into_iter().rev());
    };
    push_children(node, &mut stack);
    while let Some(n) = stack.pop() {
        if kinds.contains(&n.kind()) {
            return Some(n);
        }
        push_children(n, &mut stack);
    }
    None
}

/// The file's leading unit, before it is extended over its own trailing
/// blank run by [`build_decls`].
pub(crate) struct HeaderSpec {
    /// [`Decl::name`] for the header (e.g. `package foo`). Never read if
    /// [`build_decls`] ends up emitting no `Header` `Decl` at all (see its
    /// own doc for when that happens).
    pub name: String,
    /// 1-based last line of the header's own syntactic end (for Go, the
    /// last import, or the package clause if there are no imports), or
    /// `None` for a language with nothing that must precede its first
    /// declaration — see [`build_decls`]'s own doc for exactly how each
    /// case is handled. Ignored — the whole file is used instead — when
    /// `units` passed to [`build_decls`] is empty, since there is then
    /// nothing after the header to bound it against.
    pub syntactic_end: Option<u32>,
}

/// One declaration unit as a language sees it, before [`build_decls`]
/// works out where it actually starts and ends.
pub(crate) struct UnitSpec {
    pub kind: DeclKind,
    pub name: String,
    /// This unit's key before [`dedupe_keys`] resolves collisions
    /// (e.g. `func:Foo`).
    pub key: String,
    pub name_span: Option<NameSpan>,
    /// See [`Decl::receiver`]; only Go methods set it.
    pub receiver: Option<String>,
    /// 1-based last line of the unit's own syntactic node (e.g. a Go
    /// declaration node's own last line), before extension over its
    /// trailing blank run. For a unit built from a split container (e.g.
    /// a class's head plus its members, or a Rust `impl` block's head
    /// plus its functions), the *last* member's `syntactic_end` must be
    /// the container's own closing line, not the member's own — otherwise
    /// the container's closing brace would be left dangling for whatever
    /// unit follows to (wrongly) claim.
    pub syntactic_end: u32,
}

/// Builds the gap-free [`Decl`] list for a header-plus-declarations
/// language ([`go`](crate::go) and [`typescript`](crate::typescript)).
///
/// The header's end line is, before extension over its own trailing blank
/// run (`extend`, i.e. [`extend_over_blank_run`]):
/// - the file's last line, if `units` is empty (there is then nothing
///   after the header to bound it against);
/// - `extend(e)`, if `header.syntactic_end` is `Some(e)`;
/// - `extend(0)` otherwise — i.e. the file's own leading run of blank
///   lines, if any. If that comes back `0` (the first unit's own start
///   *is* line 1, with no leading blank line either), no `Header` `Decl`
///   is emitted at all — the same suppression [`markdown`](crate::markdown)
///   already does for its own header; see its module doc for why a
///   genuinely empty `Header` is actively harmful, not just pointless.
///
/// Each unit in turn starts right after the previous one ends (line 1, if
/// there is no header) and ends at `extend(unit.syntactic_end)`; the last
/// unit is additionally stretched to the file's own last line. See
/// [`extend_over_blank_run`]'s own doc, and [`go`](crate::go)'s module
/// doc, for why blank lines join the *preceding* unit rather than the
/// following one.
///
/// Returns [`ParseError`] on an inverted range — concretely, two units
/// whose source ranges overlap because the first one's syntactic end
/// swallows the line the second one starts on (see [`go`](crate::go)'s
/// `two_declarations_packed_onto_one_line_is_still_a_parse_error` test) —
/// rather than silently clamping it into something wrong-but-in-bounds.
/// Callers must therefore never pass two `units` whose boundary falls
/// mid-line: a language that wants such units to *join* into one instead
/// (TypeScript's `const a = 1; const b = 2;`, or a whole Rust `impl`
/// packed onto one line) must merge them itself first, before converting
/// to [`UnitSpec`] — see [`merge_same_line`], run before every call to
/// `build_decls` by both [`typescript`](crate::typescript) and
/// [`rust`](crate::rust) — which always keeps Go's all-or-nothing
/// behavior.
pub(crate) fn build_decls(
    src: &[u8],
    header: HeaderSpec,
    units: Vec<UnitSpec>,
) -> Result<Vec<Decl>, ParseError> {
    let starts = line_starts(src);
    let line_count = starts.len() as u32;

    let header_end: Option<u32> = if units.is_empty() {
        Some(line_count)
    } else {
        match header.syntactic_end {
            Some(e) => Some(extend_over_blank_run(src, &starts, e, line_count)),
            None => {
                let blank_end = extend_over_blank_run(src, &starts, 0, line_count);
                (blank_end > 0).then_some(blank_end)
            }
        }
    };

    let mut out = Vec::with_capacity(1 + units.len());
    let mut prev_end = 0;
    if let Some(header_end) = header_end {
        out.push(Decl {
            kind: DeclKind::Header,
            name: header.name,
            key: "header".to_string(),
            start_line: 1,
            end_line: header_end,
            hash: content_hash(unit_bytes(src, &starts, 1, header_end)?),
            // No single name node to point at for the header unit.
            name_span: None,
            receiver: None,
        });
        prev_end = header_end;
    }

    let last_index = units.len().saturating_sub(1);
    for (i, unit) in units.into_iter().enumerate() {
        let start = prev_end + 1;
        let mut end = extend_over_blank_run(src, &starts, unit.syntactic_end, line_count);
        if i == last_index {
            end = end.max(line_count);
        }
        out.push(Decl {
            kind: unit.kind,
            name: unit.name,
            key: unit.key,
            start_line: start,
            end_line: end,
            hash: content_hash(unit_bytes(src, &starts, start, end)?),
            name_span: unit.name_span,
            receiver: unit.receiver,
        });
        prev_end = end;
    }

    dedupe_keys(&mut out);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit(syntactic_end: u32) -> UnitSpec {
        UnitSpec {
            kind: DeclKind::Func,
            name: "Foo".to_string(),
            key: "func:Foo".to_string(),
            name_span: None,
            receiver: None,
            syntactic_end,
        }
    }

    #[test]
    fn line_map_is_identity_without_lone_cr() {
        for src in ["", "a\nb\n", "a\r\nb\r\n", "no newline"] {
            let m = LineMap::new(src.as_bytes());
            assert_eq!(m.line(1), 1, "{src:?}");
            assert_eq!(m.line_end_column(1), None, "{src:?}");
        }
        let m = LineMap::new(b"a\nb\n");
        assert_eq!((m.line(2), m.line(3), m.line(99), m.line(0)), (2, 2, 2, 1));
        let m = LineMap::new(b"a\n");
        assert_eq!((m.line(1), m.line(99)), (1, 1));
        let src = "あb\nc\n".as_bytes();
        let m = LineMap::new(src);
        assert_eq!(m.char_column(src, 1, 1), 0);
        assert_eq!(m.char_column(src, 1, 4), 1);
        assert_eq!(m.char_column(src, 2, 2), 1);
        // Past the end clamps.
        assert_eq!(m.char_column(src, 2, 99), 2);
    }

    #[test]
    fn line_map_maps_lone_cr_onto_lf_lines() {
        // parser lines: "a\r" "# A\r" "## B\n" "c\r\n" "d"
        let m = LineMap::new("a\r# A\r## B\nc\r\nd".as_bytes());
        assert_eq!(
            (1..=5).map(|k| m.line(k)).collect::<Vec<_>>(),
            [1, 1, 1, 2, 3]
        );
        let src = "a\r# A\r## B\nc\r\nd".as_bytes();
        assert_eq!(m.char_column(src, 1, 1), 0);
        assert_eq!(m.char_column(src, 2, 1), 2);
        assert_eq!(m.char_column(src, 3, 1), 6);
        assert_eq!(m.char_column(src, 4, 2), 1);
        // Out of range clamps; 0 counts as line 1.
        assert_eq!(m.line(99), 3);
        assert_eq!(m.line(0), 1);
    }

    #[test]
    fn line_map_line_end_column_excludes_the_line_ending() {
        let m = LineMap::new("a\r# A\r## B\nc\r\nd".as_bytes());
        // "a" ends at 1, "# A" at 2 + 3, "## B" at 6 + 4, "c" at 1, "d" at 1.
        assert_eq!(
            (1..=5).map(|k| m.line_end_column(k)).collect::<Vec<_>>(),
            [Some(1), Some(5), Some(10), Some(1), Some(1)]
        );
        let m = LineMap::new("あい\r# x".as_bytes());
        assert_eq!(m.line_end_column(1), Some(2));
        assert_eq!(m.line_end_column(2), Some(3 + 3));
    }

    #[test]
    fn line_map_counts_chars_not_bytes() {
        let src = "あい\r# x\n".as_bytes();
        let m = LineMap::new(src);
        assert_eq!(m.line(2), 1);
        assert_eq!(m.char_column(src, 2, 1), 3);
        assert_eq!(m.char_column(src, 2, 3), 5);
    }

    #[test]
    fn line_map_trailing_newline_does_not_start_a_line() {
        let m = LineMap::new(b"a\r# A\r");
        assert_eq!(m.line(3), 1);
        let m = LineMap::new(b"a\n# A\r");
        assert_eq!(m.line(5), 2);
    }

    #[test]
    fn line_map_lf_only_prefix_ignores_lone_cr_inside_it() {
        // The front matter block "---\nx\ry\n---\n" is the prefix.
        let src = b"---\nx\ry\n---\n# H\n";
        let prefix = "---\nx\ry\n---\n".len();
        let m = LineMap::with_lf_only_prefix(src, prefix);
        assert_eq!(m.line(4), 4);
        assert_eq!(m.line_end_column(4), None, "no lone CR outside: identity");
        // Without the prefix the lone CR would shift the numbering.
        assert_eq!(LineMap::new(src).line(4), 3);
        // A lone CR after the prefix still counts.
        let src = b"---\nx: 1\n---\na\r# H\n";
        let m = LineMap::with_lf_only_prefix(src, "---\nx: 1\n---\n".len());
        assert_eq!((m.line(4), m.line(5)), (4, 4));
        assert_eq!(m.char_column(src, 5, 3), 4);
    }

    /// The `None` header case, first shape: the first unit's own start is
    /// already line 1 (no leading blank line either) — mirrors Markdown's
    /// own suppression of a would-be-empty header (a file whose first line
    /// is already a heading gets no `Header` `Decl` at all).
    #[test]
    fn header_none_with_no_leading_blank_emits_no_header_decl() {
        let src = b"func Foo() {}\n";
        let decls = build_decls(
            src,
            HeaderSpec {
                name: String::new(),
                syntactic_end: None,
            },
            vec![unit(1)],
        )
        .unwrap();
        assert!(
            decls.iter().all(|d| d.kind != DeclKind::Header),
            "no Header decl at all: {decls:#?}"
        );
        assert_eq!(decls.len(), 1);
        assert_eq!(decls[0].start_line, 1);
        assert_eq!(decls[0].end_line, 1);
    }

    /// The `None` header case, second shape: leading blank lines with no
    /// other header content — the header becomes exactly those blank
    /// lines, so the partition still holds and the first real unit still
    /// starts at its own node.
    #[test]
    fn header_none_with_leading_blank_lines_becomes_just_those_blanks() {
        let src = b"\n\nfunc Foo() {}\n";
        let decls = build_decls(
            src,
            HeaderSpec {
                name: String::new(),
                syntactic_end: None,
            },
            vec![unit(3)],
        )
        .unwrap();
        assert_eq!(decls.len(), 2);
        assert_eq!(decls[0].kind, DeclKind::Header);
        assert_eq!(decls[0].start_line, 1);
        assert_eq!(decls[0].end_line, 2);
        assert_eq!(decls[1].start_line, 3);
        assert_eq!(decls[1].end_line, 3);
    }
}
