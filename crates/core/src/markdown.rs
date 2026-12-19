//! Server-side Markdown rendering (M4 "Markdown" k1, docs/design.md §19):
//! turns a raw Markdown string (a review thread comment, a hover doc) into
//! a sequence of [`Segment`]s the web layer can render directly — sanitized
//! HTML for everything except code blocks, which are kept as raw text so
//! the web side can tokenize them with Shiki (the same highlighter every
//! other code view in the app already uses; comrak's own syntax
//! highlighting is never built, see this crate's `Cargo.toml`).
//!
//! [`render_blocks`] (k3, docs/design.md §19 "レンダー差分") is the second
//! entry point this module exposes: same underlying comrak parse and
//! sanitizer, but ONE [`Block`] per top-level node (never merged into a
//! run the way [`render`]'s [`Segment::Html`] is) so each one carries its
//! own source range — [`crate::rendered_diff::pair_blocks`] pairs a base
//! [`Block`] list against a head one through the file's line diff to build
//! the rendered split view.
//!
//! Two libraries, two different jobs:
//! - [`comrak`] parses GFM (tables, strikethrough, task lists, autolink —
//!   deliberately NOT footnotes, out of scope for a review comment or a Go
//!   doc comment) into an AST, with `sourcepos` on so a future stage (k3)
//!   can map rendered HTML back to source positions, and `r#unsafe` on so
//!   any raw HTML the author wrote (or GitHub's own comment body includes)
//!   reaches the formatter instead of being replaced with an HTML comment.
//! - [`ammonia`] is the actual trust boundary: it sanitizes comrak's HTML
//!   output against an explicit allowlist (tags/attributes/URL schemes)
//!   before it ever reaches `dangerouslySetInnerHTML` on the web side (see
//!   `web/src/components/Markdown/Markdown.tsx`). `render.r#unsafe = true`
//!   above is only safe because of this second pass.

use std::borrow::Cow;
use std::collections::HashSet;

use comrak::nodes::{AstNode, NodeValue};
use comrak::{Arena, Options, format_html, parse_document};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use serpiff_lang::partition::LineMap;

/// The result of [`render`]: a Markdown document broken into segments, in
/// source order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rendered {
    pub segments: Vec<Segment>,
}

/// One piece of a [`Rendered`] document — either sanitized HTML ready to
/// inject as-is, or a fenced/indented code block's raw text for the web
/// side to tokenize itself.
///
/// Internally tagged (`{"type": "html", "html": "..."}` /
/// `{"type": "code", "lang": "go", "text": "..."}`) — mirrored on the web
/// side by `api/types.ts`'s `RenderedMarkdown`/`MarkdownSegment`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Segment {
    /// Sanitized HTML (comrak → ammonia), possibly containing
    /// `data-sourcepos` attributes (kept for k3; see this module's own doc
    /// comment). A code block *nested* inside a list/blockquote/etc. stays
    /// inside this HTML as a plain `<pre><code class="language-x">` — not
    /// tokenized by Shiki, only a TOP-LEVEL fence becomes its own [`Code`]
    /// segment (see [`render`]'s doc). Fine for k1; revisited if it turns
    /// out to matter in practice.
    ///
    /// [`Code`]: Segment::Code
    Html { html: String },
    /// One top-level fenced or indented code block, literal/unescaped —
    /// `lang` is the fence's info string's first word (`None` for an
    /// unfenced/indented block, or a fenced block with no info string at
    /// all). `start_line`/`end_line` (1-based, inclusive, comrak's own
    /// `sourcepos` — free once `render.sourcepos = true` is already on for
    /// [`Segment::Html`]'s `data-sourcepos`) are for k3, which needs a code
    /// segment's own source range to map a click/selection back to source;
    /// nothing in k1 reads them yet.
    Code {
        lang: Option<String>,
        text: String,
        start_line: u32,
        end_line: u32,
    },
}

/// Whether `path` is a Markdown file, for [`crate::rendered_diff`]/
/// `crate::session::SessionService::rendered_diff`'s own 404 (a path that
/// isn't Markdown has no rendered view at all — deliberately NOT
/// `serpiff_lang::is_supported`, which also answers `true` for a `.go`
/// file). Case-sensitive `.md`/`.markdown`, matching
/// `serpiff_lang::language_for`'s own (private) rule for the same two
/// extensions — kept as its own small check here, the one place k3's route
/// needs it, rather than exposing `serpiff_lang`'s internal dispatch.
pub fn is_markdown(path: &str) -> bool {
    path.ends_with(".md") || path.ends_with(".markdown")
}

/// One top-level node of a Markdown document, as produced by
/// [`render_blocks`] — unlike [`Segment`], never merged with a neighbor:
/// every block keeps its own `start_line`/`end_line` (1-based, inclusive,
/// comrak's own `sourcepos`), which [`crate::rendered_diff::pair_blocks`]
/// needs to line a base block up against a head one through the file's line
/// diff (docs/design.md §19 "レンダー差分").
///
/// Shaped just like [`Segment`] otherwise (same two variants, same field
/// names for `html`/`lang`/`text`) — mirrored on the web side by
/// `api/types.ts`'s `RenderedBlock`. `units` (k3 stage b, #37) is the
/// block's own comment-attachable [`Unit`]s — see that type's doc.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Block {
    /// Sanitized HTML for one top-level non-code node (a paragraph, a
    /// heading, a list, a table, a blockquote, ...) — same sanitizer as
    /// [`Segment::Html`], and the same caveat about a code fence *nested*
    /// inside this node (a list item, a blockquote) staying plain
    /// `<pre><code>` rather than becoming its own [`Block::Code`].
    Html {
        html: String,
        start_line: u32,
        end_line: u32,
        units: Vec<Unit>,
    },
    /// One top-level fenced or indented code block, literal/unescaped —
    /// same fields as [`Segment::Code`], plus `first_line` (the file line
    /// of `text`'s first content line — see [`Unit`]'s doc on why this
    /// isn't just `start_line`) and `units` (one per content line).
    Code {
        lang: Option<String>,
        text: String,
        start_line: u32,
        end_line: u32,
        first_line: u32,
        units: Vec<Unit>,
    },
}

/// One comment-attachable location inside a [`Block`] (k3 stage b, #37,
/// docs/design.md §19 "レンダー差分" — Issue #37's design comment): a
/// paragraph/heading/blockquote/etc. attaches a comment to the WHOLE block
/// (one `Unit` covering `start_line..=end_line`), a top-level list to EACH
/// item (at any depth — a nested item is its own `Unit`; a parent item's
/// own `Unit` still covers its children's lines, the web side picks the
/// innermost one a click/selection falls into), a top-level table to EACH
/// row (header included, the delimiter row excluded — see
/// [`render_blocks`]'s list/table branch for why). 1-based, inclusive, same
/// line space as the owning [`Block`]'s own `start_line`/`end_line` —
/// GitHub itself stores a review comment by file line, so a unit is just
/// that line range, nothing more.
///
/// Computed from the comrak AST directly, never from the sanitized HTML's
/// `data-sourcepos` — raw HTML a comment author wrote (`render.r#unsafe`)
/// can carry its own `data-sourcepos` attribute that has nothing to do with
/// the real source (see this module's own doc comment and
/// `sanitizer`'s doc on the same attribute).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Unit {
    pub start_line: u32,
    pub end_line: u32,
}

impl Block {
    /// 1-based, inclusive start line (comrak's own `sourcepos`).
    pub fn start_line(&self) -> u32 {
        match self {
            Block::Html { start_line, .. } | Block::Code { start_line, .. } => *start_line,
        }
    }

    /// 1-based, inclusive end line (comrak's own `sourcepos`).
    pub fn end_line(&self) -> u32 {
        match self {
            Block::Html { end_line, .. } | Block::Code { end_line, .. } => *end_line,
        }
    }
}

/// Renders `markdown` into one [`Block`] per top-level AST node, in source
/// order — the k3 counterpart to [`render`]: where [`render`] merges a run
/// of non-code siblings into one [`Segment::Html`], this keeps every node
/// separate (never merged, even two paragraphs back to back) specifically
/// so each one keeps its own source range for [`crate::rendered_diff::pair_blocks`]
/// to pair against the other side of a diff. Same comrak options, same
/// sanitizer, same top-level-only walk (a code fence nested inside a list/
/// blockquote/etc. is NOT pulled out — see [`render`]'s own doc, which
/// applies here unchanged) as [`render`]; the two functions share every
/// helper below (`code_block_lang`, `strip_one_trailing_newline`,
/// `comrak_options`, `sanitizer`) so they can never silently disagree on
/// what either one means by "sanitized" or "a code block".
///
/// Each block's [`Unit`]s (stage b, #37) are computed here too, from the
/// same AST — a code block gets one per content line (`first_line` is that
/// first line's own file line: `start_line + 1` for a fenced block, whose
/// `start_line` is the opening fence's own line, or `start_line` itself for
/// an indented block, which has no marker line at all; zero lines is fine,
/// e.g. an empty fence or one left unclosed at EOF), everything else via
/// [`block_units`].
///
/// `file_path` (Issue #109 a1, docs/design.md §19 "ファイル内の相対 URL")
/// is the repo-relative path of `markdown` ITSELF, on whichever side (base/
/// head) is being rendered — a relative `href`/`src`/`srcset` inside the
/// document resolves against `file_path`'s directory, the way GitHub
/// resolves a relative link inside a repo file. [`SessionService::rendered_diff`]
/// passes the BASE-side path (the old path, for a rename) when calling this
/// for base blocks and the head-side path for head blocks — never the same
/// string for both sides of a rename. [`render`] (comment bodies, hover
/// docs — no repo file of their own) has no equivalent parameter and keeps
/// resolving every relative URL against GitHub instead (see [`sanitizer`]'s
/// own doc); this split is exactly why this function needs its own
/// sanitizer builder ([`sanitizer_for_file`]) rather than sharing
/// [`sanitizer`]'s.
pub fn render_blocks(markdown: &str, file_path: &str) -> Vec<Block> {
    let options = comrak_options();
    let arena = Arena::new();
    let root = parse_document(&arena, markdown, &options);
    restore_image_shortcodes(root);
    // Built once and reused for every block in this file (unlike `render`'s
    // `sanitizer()`, rebuilt per HTML run) — `file_path` is the same for
    // every block here, so there's nothing to gain from rebuilding it,
    // and `Builder::clean` only borrows `&self`.
    let sanitizer = sanitizer_for_file(file_path);

    // Lone `\r` (docs/design.md §19 "単独の CR", #519): comrak counts a lone
    // `\r` as a line ending, `\n`-based file lines do not. Remember each
    // top-level node's own comrak start line (a code block's `first_line`
    // is computed from it) and then rewrite every node's `sourcepos` lines
    // onto `\n` lines, so ranges, units and `data-sourcepos` agree with
    // `FileDiff.rows`.
    let map = LineMap::with_lf_only_prefix(
        markdown.as_bytes(),
        serpiff_lang::front_matter_len(root, markdown),
    );
    let comrak_starts: Vec<u32> = root
        .children()
        .map(|n| n.data.borrow().sourcepos.start.line as u32)
        .collect();
    remap_sourcepos(root, &map);

    // Top-level nodes on the same `\n` line as the previous one (only
    // possible with a lone `\r`) form one group, rendered as one block.
    let mut groups: Vec<Vec<(&AstNode, u32)>> = Vec::new();
    let mut group_end = 0u32;
    for (node, comrak_start) in root.children().zip(comrak_starts) {
        let (start, end) = {
            let ast = node.data.borrow();
            (
                ast.sourcepos.start.line as u32,
                ast.sourcepos.end.line as u32,
            )
        };
        match groups.last_mut() {
            Some(group) if start <= group_end => {
                group.push((node, comrak_start));
                group_end = group_end.max(end);
            }
            _ => {
                groups.push(vec![(node, comrak_start)]);
                group_end = end;
            }
        }
    }

    let mut blocks = Vec::new();
    for group in groups {
        if group.len() > 1 {
            blocks.push(merged_block(&group, &options, &sanitizer));
            continue;
        }
        let (node, comrak_start) = group[0];
        // Mirrors `render`'s own two-step borrow (a short read to decide,
        // dropped before `format_html` below reborrows the same `RefCell`
        // to walk the node's subtree).
        let (start_line, end_line, is_code_block) = {
            let ast = node.data.borrow();
            (
                ast.sourcepos.start.line as u32,
                ast.sourcepos.end.line as u32,
                matches!(ast.value, NodeValue::CodeBlock(_)),
            )
        };
        if is_code_block {
            let ast = node.data.borrow();
            if let NodeValue::CodeBlock(code_block) = &ast.value {
                let text = strip_one_trailing_newline(&code_block.literal);
                // Found on comrak's own lines, then mapped: with a lone
                // `\r` ending the opening fence, `start_line + 1` would be
                // one `\n` line too far.
                let comrak_first = if code_block.fenced {
                    comrak_start + 1
                } else {
                    comrak_start
                };
                // The identity keeps comrak's own number (`map.line` clamps
                // to the file's last line, e.g. for an unclosed "```\n").
                let first_line = if map.is_identity() {
                    comrak_first
                } else {
                    map.line(comrak_first)
                };
                // NOT `text.lines().count()` (review fix, #37 stage b):
                // `.lines()` silently drops a trailing EMPTY line (`"a\n"`,
                // already one `\n` short of `literal` via
                // `strip_one_trailing_newline` above, has exactly one
                // fewer line under `.lines()` than the block actually
                // shows — e.g. `"a\n\n"` → text `"a\n"` → `.lines()` sees
                // only `"a"`, silently losing the blank second line).
                // Counting `literal`'s own `\n`-terminated (or final
                // unterminated) chunks instead always agrees with
                // `text.split('\n').count()` (the web side's own line
                // count) whenever there's at least one line: `literal`
                // either ends in one line terminator matching `text` sans
                // that terminator (so both counts are "terminators in text
                // plus one"), or has none at all (both stay as-is) — only
                // an entirely empty `literal` (zero units, `text == ""`)
                // disagrees, harmlessly.
                let line_count = code_block.literal.split_inclusive('\n').count() as u32;
                let units = (0..line_count)
                    .map(|i| Unit {
                        start_line: first_line + i,
                        end_line: first_line + i,
                    })
                    .collect();
                blocks.push(Block::Code {
                    lang: code_block_lang(&code_block.info),
                    text,
                    start_line,
                    end_line,
                    first_line,
                    units,
                });
            }
        } else {
            let mut html = String::new();
            format_html(node, &options, &mut html).expect("writing to a String never fails");
            let mut units = block_units(node, start_line, end_line);
            if !map.is_identity() {
                units = normalize_units(units);
            }
            blocks.push(Block::Html {
                html: sanitizer.clean(&html).to_string(),
                start_line,
                end_line,
                units,
            });
        }
    }
    blocks
}

/// Turns every `ShortCode` node under an `Image` back into the text that was
/// written (`:tada:`). comrak writes an image's alt as plain text and drops a
/// `ShortCode` there, so `![:tada:](y.png)` would get `alt=""` (docs/design.md
/// §19 「絵文字ショートコード」). The position is kept; only the value changes.
pub(crate) fn restore_image_shortcodes<'a>(root: &'a AstNode<'a>) {
    for image in root
        .descendants()
        .filter(|n| matches!(n.data.borrow().value, NodeValue::Image(_)))
    {
        for node in image.descendants() {
            let mut ast = node.data.borrow_mut();
            if let NodeValue::ShortCode(sc) = &ast.value {
                let text = format!(":{}:", sc.code);
                ast.value = NodeValue::Text(text.into());
            }
        }
    }
}

/// Rewrites the line numbers (not the columns) of every node's `sourcepos`
/// from comrak's lines to `\n` lines, see [`render_blocks`].
fn remap_sourcepos<'a>(root: &'a AstNode<'a>, map: &LineMap) {
    if map.is_identity() {
        return;
    }
    for n in root.descendants() {
        let mut ast = n.data.borrow_mut();
        ast.sourcepos.start.line = map.line(ast.sourcepos.start.line as u32) as usize;
        ast.sourcepos.end.line = map.line(ast.sourcepos.end.line as u32) as usize;
    }
}

/// One [`Block::Html`] for several top-level nodes that share a `\n` line
/// (`group`: node + its comrak start line, in order). The members' HTML is
/// sanitized one by one (so an unbalanced tag of a raw HTML member cannot
/// escape the wrapper) and joined inside a `<div>`; a code block member is
/// drawn as comrak's plain `<pre><code>`. The block has ONE unit, whole.
fn merged_block<'a>(
    group: &[(&'a AstNode<'a>, u32)],
    options: &Options,
    sanitizer: &ammonia::Builder<'static>,
) -> Block {
    let mut html = String::from("<div>");
    let mut start_line = u32::MAX;
    let mut end_line = 0;
    for (node, _) in group {
        let (s, e) = {
            let ast = node.data.borrow();
            (
                ast.sourcepos.start.line as u32,
                ast.sourcepos.end.line as u32,
            )
        };
        if start_line == u32::MAX {
            start_line = s;
        }
        end_line = end_line.max(e);
        let mut member = String::new();
        format_html(node, options, &mut member).expect("writing to a String never fails");
        html.push_str(&sanitizer.clean(&member).to_string());
    }
    html.push_str("</div>");
    Block::Html {
        html,
        start_line,
        end_line,
        units: vec![Unit {
            start_line,
            end_line,
        }],
    }
}

/// Merges units that share `\n` lines (the web finds a unit's element by
/// its start line, so two units with one start line cannot be told apart):
/// equal ranges, ranges with the same start line and partly overlapping
/// ranges become their union (a chain collapses). A range that contains
/// another with a different start line (a parent item and its child) stays.
/// Only used for a file with a lone `\r`, see [`render_blocks`].
///
/// `units` is in document (pre-)order, so start lines never decrease, and
/// the output keeps that order. One pass with a stack of the open units
/// (strictly nested, each starting on a later line than the one below).
fn normalize_units(units: Vec<Unit>) -> Vec<Unit> {
    debug_assert!(units.windows(2).all(|w| w[0].start_line <= w[1].start_line));
    let mut out: Vec<Option<Unit>> = Vec::with_capacity(units.len());
    // Indices into `out`.
    let mut stack: Vec<usize> = Vec::new();
    for u in units {
        while let Some(&top) = stack.last() {
            if out[top].expect("open unit").end_line < u.start_line {
                stack.pop();
            } else {
                break;
            }
        }
        let Some(&top) = stack.last() else {
            stack.push(out.len());
            out.push(Some(u));
            continue;
        };
        let t = out[top].expect("open unit");
        if t.start_line == u.start_line || t.end_line < u.end_line {
            let mut end = t.end_line.max(u.end_line);
            out[top] = Some(Unit {
                start_line: t.start_line,
                end_line: end,
            });
            // The widened unit may now overlap the ones below it.
            while stack.len() > 1 {
                let below = stack[stack.len() - 2];
                let b = out[below].expect("open unit");
                if b.end_line >= end {
                    break;
                }
                end = end.max(b.end_line);
                out[below] = Some(Unit {
                    start_line: b.start_line,
                    end_line: end,
                });
                let cur = stack.pop().expect("non-empty");
                out[cur] = None;
            }
        } else {
            stack.push(out.len());
            out.push(Some(u));
        }
    }
    out.into_iter().flatten().collect()
}

/// [`render_blocks`]'s [`Unit`] computation for one non-code top-level
/// `node` — see [`Unit`]'s own doc for what each kind decomposes into. A
/// top-level [`NodeValue::List`] walks every [`NodeValue::Item`]/
/// [`NodeValue::TaskItem`] in its subtree (comrak gives a task-list item a
/// DIFFERENT node value than a plain one, never nesting the checkbox state
/// inside `Item` — both count), trimming each item's own trailing blank
/// lines via [`item_end_line`] (see its own doc — comrak's `sourcepos` on
/// the `Item`/`TaskItem` node itself over-includes them in some cases); a
/// top-level [`NodeValue::Table`] walks every [`NodeValue::TableRow`] in
/// its subtree (the header row included — its `bool` field just says
/// which; the delimiter row between them has no node of its own at all, so
/// it's excluded for free). `descendants()` yields `node` itself first,
/// then its subtree in document order — never matches either pattern
/// itself, so it's harmless to include. Anything else (a paragraph, a
/// heading, a blockquote, an HTML block, a thematic break, ...) is one
/// `Unit` spanning the block's own range, whole.
fn block_units<'a>(node: &'a AstNode<'a>, start_line: u32, end_line: u32) -> Vec<Unit> {
    enum Kind {
        List,
        Table,
        Other,
    }
    let kind = {
        let ast = node.data.borrow();
        match ast.value {
            NodeValue::List(_) => Kind::List,
            NodeValue::Table(_) => Kind::Table,
            _ => Kind::Other,
        }
    };
    match kind {
        Kind::List => node
            .descendants()
            .filter_map(|n| {
                let is_item = {
                    let ast = n.data.borrow();
                    matches!(ast.value, NodeValue::Item(_) | NodeValue::TaskItem(_))
                };
                if !is_item {
                    return None;
                }
                let item_start = n.data.borrow().sourcepos.start.line as u32;
                Some(Unit {
                    start_line: item_start,
                    end_line: item_end_line(n, item_start, end_line),
                })
            })
            .collect(),
        Kind::Table => node
            .descendants()
            .filter_map(|n| {
                let ast = n.data.borrow();
                matches!(ast.value, NodeValue::TableRow(_)).then(|| Unit {
                    start_line: ast.sourcepos.start.line as u32,
                    end_line: ast.sourcepos.end.line as u32,
                })
            })
            .collect(),
        Kind::Other => vec![Unit {
            start_line,
            end_line,
        }],
    }
}

/// A list item's true end line (review fix, #37 stage b): comrak sets
/// `sourcepos.end.line` on the `Item`/`TaskItem` node itself to include
/// trailing BLANK lines after the item's own content whenever the list is
/// followed by a sibling block that isn't a paragraph (a fence, a heading,
/// `---`, an HTML block, a blockquote, ...) — e.g. `"- a\n\n```\nx\n```\n"`
/// gives the (sole) item a `sourcepos` of lines 1-2, even though line 2 is
/// blank and belongs to neither the item nor the list.
///
/// The true end is instead the largest `end.line` among `item`'s own
/// descendants that are neither `List` nor `Item`/`TaskItem` — i.e. actual
/// content (a paragraph, a nested blockquote, ...), at ANY depth: a nested
/// item's own content still counts towards its PARENT's end line too
/// (`descendants()` walks through the nested `List`/`Item` wrapper nodes
/// even though they're excluded themselves), which is how a parent item's
/// `Unit` legitimately keeps covering its children's lines. Falls back to
/// `item_start` for an item with no content at all (`"-\n"`), and is
/// capped at `block_end_line` as a backstop against ever running past the
/// owning `Block`'s own range.
fn item_end_line<'a>(item: &'a AstNode<'a>, item_start: u32, block_end_line: u32) -> u32 {
    item.descendants()
        .filter_map(|n| {
            let ast = n.data.borrow();
            if matches!(
                ast.value,
                NodeValue::List(_) | NodeValue::Item(_) | NodeValue::TaskItem(_)
            ) {
                None
            } else {
                Some(ast.sourcepos.end.line as u32)
            }
        })
        .max()
        .unwrap_or(item_start)
        .min(block_end_line)
}

/// Renders `markdown` (GFM: table/strikethrough/tasklist/autolink) into a
/// sequence of [`Segment`]s.
///
/// Walks the AST's TOP-LEVEL nodes only (`root.children()`, not
/// `descendants()`): a top-level [`NodeValue::CodeBlock`] becomes its own
/// [`Segment::Code`] (so the web side can Shiki-highlight it, matching
/// every other code view in the app); every other top-level node is
/// rendered to HTML via comrak's own [`format_html`] and merged into the
/// surrounding run of non-code siblings, so `text\n\ncode\n\ntext` becomes
/// exactly three segments rather than one HTML segment per paragraph.
/// `format_html` is called once per node in a run rather than on some
/// synthetic wrapper document — comrak's formatter only inspects the node
/// it's given and its subtree, so the concatenation of several such calls
/// is byte-for-byte the same as one call over a document containing just
/// those nodes, without the trouble of splicing them into one.
///
/// A code block nested inside e.g. a list item is NOT special-cased this
/// way — only ever comrak's own `<pre><code>` inside the surrounding HTML
/// segment (see [`Segment::Html`]'s doc): telling those apart from the
/// *top-level* fences this function does pull out would need walking the
/// whole tree rather than just its top level, for a case serpiff doesn't
/// expect to matter (a Go-relevant code block inside a list is rare in
/// practice, and un-highlighted is still readable).
pub fn render(markdown: &str) -> Rendered {
    render_with(markdown, &comrak_options())
}

/// [`render`] for a review comment's body (a thread comment, a draft, a
/// Conversation item): identical, except a line break inside a paragraph
/// becomes `<br>` (comrak's `render.hardbreaks`) — what GitHub draws for a
/// comment, whereas a file's Markdown (hover docs, check output, the
/// rendered diff) keeps the break as a space (docs/design.md §19, #934).
pub fn render_comment(markdown: &str) -> Rendered {
    render_with(markdown, &comment_options())
}

/// The body of [`render`] / [`render_comment`], which differ only in `options`.
fn render_with(markdown: &str, options: &Options<'_>) -> Rendered {
    let arena = Arena::new();
    let root = parse_document(&arena, markdown, options);
    restore_image_shortcodes(root);

    let mut segments = Vec::new();
    let mut html_run = String::new();

    for node in root.children() {
        let is_code_block = matches!(node.data.borrow().value, NodeValue::CodeBlock(_));
        if is_code_block {
            flush_html_run(&mut html_run, &mut segments);
            let ast = node.data.borrow();
            if let NodeValue::CodeBlock(code_block) = &ast.value {
                segments.push(Segment::Code {
                    lang: code_block_lang(&code_block.info),
                    text: strip_one_trailing_newline(&code_block.literal),
                    start_line: ast.sourcepos.start.line as u32,
                    end_line: ast.sourcepos.end.line as u32,
                });
            }
        } else {
            format_html(node, options, &mut html_run).expect("writing to a String never fails");
        }
    }
    flush_html_run(&mut html_run, &mut segments);

    Rendered { segments }
}

/// Sanitizes `html` (via [`sanitizer`]) into a [`Segment::Html`] and pushes
/// it onto `segments`, then clears `html` — a no-op if `html` is empty (no
/// non-code top-level nodes since the last flush, e.g. two fences back to
/// back with nothing between them).
fn flush_html_run(html: &mut String, segments: &mut Vec<Segment>) {
    if html.is_empty() {
        return;
    }
    segments.push(Segment::Html {
        html: sanitizer().clean(html).to_string(),
    });
    html.clear();
}

/// A fenced code block's language tag: the info string's first
/// whitespace-separated word (e.g. `go` out of `go` or `go copy`), or
/// `None` for an indented block or a fence with no info string at all.
/// Lowercasing is deliberately NOT applied — matches
/// `web/src/lib/hoverMarkdown.ts`'s prior behavior (the web side already
/// compares against the literal `'go'`), and GitHub itself doesn't
/// normalize case either.
fn code_block_lang(info: &str) -> Option<String> {
    info.split_whitespace().next().map(str::to_string)
}

/// comrak's `NodeCodeBlock::literal` always ends in exactly one line
/// terminator (the line the closing fence — or the last indented line —
/// ended with: `\n`, or `\r\n` when the source uses CRLF line endings),
/// which would otherwise show up as a trailing blank line once the web
/// side splits this into lines for Shiki. Strips exactly that one
/// terminator, not `trim_end` (which would also eat blank lines the author
/// put at the very end of the block on purpose) — `\r\n` is tried first so
/// a CRLF source doesn't leave a stray trailing `\r` behind (review fix,
/// #37 stage b: seen with `"a\r\nb\r\n"`, which `strip_suffix('\n')` alone
/// turned into `"a\r\nb\r"`).
fn strip_one_trailing_newline(literal: &str) -> String {
    literal
        .strip_suffix("\r\n")
        .or_else(|| literal.strip_suffix('\n'))
        .unwrap_or(literal)
        .to_string()
}

/// comrak options behind [`render`], [`render_blocks`] and (via
/// [`comment_options`]) [`render_comment`] and the suggestion renderer: GFM
/// table/strikethrough/tasklist/autolink (NOT footnotes — out of scope,
/// see this module's own doc comment), `sourcepos` on (kept through to the
/// sanitizer for k3), `smart` off (curly quotes/dashes would silently
/// rewrite a reviewer's or gopls' own text), `front_matter_delimiter` on
/// (kept aligned with `serpiff_lang::markdown`'s own `comrak_options`,
/// which needs it to keep a leading `---`/`---` block from being
/// misparsed as a setext heading underline — see its own doc comment for
/// the full story; a review comment or a Go doc comment never legitimately
/// starts with literal front matter, so this has no practical effect
/// here, it just keeps the two crates' extension sets from silently
/// drifting apart), and `r#unsafe` on — safe only because [`sanitizer`]
/// runs on every bit of HTML this produces before it reaches the wire.
pub(crate) fn comrak_options() -> Options<'static> {
    let mut options = Options::default();
    options.extension.table = true;
    options.extension.strikethrough = true;
    options.extension.tasklist = true;
    options.extension.autolink = true;
    options.extension.shortcodes = true;
    options.extension.front_matter_delimiter = Some("---".into());
    options.parse.smart = false;
    options.render.sourcepos = true;
    options.render.r#unsafe = true;
    options
}

/// [`comrak_options`] plus `render.hardbreaks`, for a review comment's body
/// ([`render_comment`]) and a suggestion ([`crate::suggestions::render`]).
pub(crate) fn comment_options() -> Options<'static> {
    let mut options = comrak_options();
    options.render.hardbreaks = true;
    options
}

/// The ammonia allowlist [`flush_html_run`] sanitizes every HTML segment
/// through — the actual trust boundary this module exists to enforce (see
/// the module's own doc comment). Built fresh per call rather than cached:
/// `ammonia::Builder` isn't `Send`/`Sync` in a way that's worth fighting
/// for one `clean()` call each, and this is never hot enough to matter.
///
/// Starts from [`ammonia::Builder::default`] (which already allow-lists
/// most of GFM's output — `<table>`, `<del>` for strikethrough,
/// `<details>`/`<summary>`, links with `rel="noopener noreferrer"` — and
/// strips `<script>`/`<style>` content, any attribute not on an allowlist
/// (which is how `onclick`-style event handlers and inline `style` are
/// dropped: there is no allow rule for them at all), and any URL scheme
/// not explicitly allowed), then [`configure_shared_allowlist`] adds
/// exactly what GFM (and, since Issue #109, a repo file's own images) need
/// that the default doesn't already cover — see that function's own doc
/// for the tag/attribute list, including `<picture>`/`<source>`/`srcset`.
///
/// What's specific to THIS sanitizer (as opposed to [`sanitizer_for_file`],
/// its Issue #109 sibling): `url_relative` resolves a relative URL
/// (`/noi/serpiff/blob/main/README.md`, `#a`) against `https://github.com/`
/// — the absolute github.com URL GitHub itself would resolve it to when
/// rendering the same comment, so a repo-relative link in a comment opens
/// the same page here as on GitHub (2026-09-22, from the real app:
/// dropping them left a link that went nowhere). A protocol-relative
/// `//evil.example/x` resolves against that base's scheme to
/// `https://evil.example/x` — an ordinary external link, which is what it
/// was on GitHub too. Nothing ever resolves against serpiff's own origin,
/// so no relative link can reach the app's routes; `Markdown.tsx`'s click
/// handler ignores same-origin hrefs regardless. The SAME resolution rule
/// now also governs a `srcset` candidate (Issue #109 a3, [`UrlMode::Github`])
/// — ammonia itself never touches `srcset` at all (see [`filter_attribute`]'s
/// doc), so without this a `<picture>`'s dark-mode `<source srcset>` would
/// keep whatever relative path a comment author wrote, unresolved.
///
/// Review n10 (security re-review): `url_relative` is
/// [`ammonia::UrlRelative::Custom`] (via [`GithubUrlResolver`]) rather than
/// the plain [`ammonia::UrlRelative::RewriteWithBase`] this used before —
/// functionally the exact same `base.join(url)` `RewriteWithBase` does
/// internally, but wrapped so the JOINED RESULT can be checked against
/// [`is_serpiff_invalid_host`] before it's ever returned.
/// [`filter_attribute`]'s own pre-join check (on the RAW, un-joined author
/// value) only catches a value `ammonia::Url::parse` already accepts
/// standalone or with a `//` prefix — an oddly-shaped relative value (a
/// tab or other whitespace folded into `/\t/repo.serpiff.invalid/x` by
/// the `url` crate's own parsing/normalization while `base.join` resolves
/// it) could in principle still land on the sentinel host only once
/// JOINED, which only this second check catches.
fn sanitizer() -> ammonia::Builder<'static> {
    // The base GitHub resolves a comment's relative links against — see
    // this function's doc on `url_relative`. Parsed here rather than once
    // in a static: `Builder` takes an owned `Url`, and this runs per
    // request anyway.
    let github_base = ammonia::Url::parse("https://github.com/").expect("a valid base url");
    let mut builder = ammonia::Builder::default();
    configure_shared_allowlist(&mut builder);
    let mode = UrlMode::Github(github_base.clone());
    builder
        .attribute_filter(move |element, attribute, value| {
            filter_attribute(&mode, element, attribute, value)
        })
        .url_relative(ammonia::UrlRelative::Custom(Box::new(GithubUrlResolver {
            base: github_base,
        })));
    builder
}

/// [`sanitizer`]'s `url_relative` evaluator (review n10) — see that
/// function's own doc on why this is a named `Custom` evaluator rather
/// than the plain `RewriteWithBase` it replaces. A named type rather than
/// a closure for the same HRTB-inference reason [`FileUrlResolver`] is
/// (`Fn(&str) -> Option<Cow<'_, str>>` doesn't reliably infer as
/// higher-ranked from a `move` closure here — see that struct's own doc).
struct GithubUrlResolver {
    base: ammonia::Url,
}

impl ammonia::UrlRelativeEvaluate<'static> for GithubUrlResolver {
    fn evaluate<'url>(&self, url: &'url str) -> Option<Cow<'url, str>> {
        let joined = self.base.join(url).ok()?.to_string();
        if is_serpiff_invalid_host(&joined) {
            None
        } else {
            Some(Cow::Owned(joined))
        }
    }
}

/// [`render_blocks`]'s sanitizer (Issue #109) — everything
/// [`configure_shared_allowlist`] sets up is identical to [`sanitizer`]'s,
/// but a relative `href`/`src`/`srcset` resolves against `file_path` (the
/// rendered file's own repo-relative path) instead of GitHub, via
/// [`resolve_file_url`]/[`UrlMode::File`]. `url_relative` here is
/// [`ammonia::UrlRelative::Custom`] rather than `RewriteWithBase`, because
/// the target isn't a plain `Url::join` — it has to turn into one of the
/// two `*.serpiff.invalid` sentinels [`resolve_file_url`]'s own doc
/// explains, for `web/src/lib/markdownUrls.ts` to pick up later (there is
/// no `session_id`/`side` to build a real blob URL with here — this module
/// only ever sees a Markdown string and a path).
fn sanitizer_for_file(file_path: &str) -> ammonia::Builder<'static> {
    let file_path = file_path.to_string();
    let mut builder = ammonia::Builder::default();
    configure_shared_allowlist(&mut builder);
    let mode = UrlMode::File(file_path.clone());
    builder
        .attribute_filter(move |element, attribute, value| {
            filter_attribute(&mode, element, attribute, value)
        })
        .url_relative(ammonia::UrlRelative::Custom(Box::new(FileUrlResolver {
            file_path,
        })));
    builder
}

/// [`sanitizer_for_file`]'s `UrlRelative::Custom` evaluator — a named type
/// rather than a closure, because a plain `move |url: &str| ...` closure
/// here doesn't infer as the higher-ranked
/// `for<'url> Fn(&'url str) -> Option<Cow<'url, str>>`
/// [`ammonia::UrlRelativeEvaluate`]'s blanket impl needs (rustc reports
/// "one type is more general than the other"); a named `fn`/method is
/// automatically higher-ranked, so implementing the trait directly sidesteps
/// the inference gap entirely. `file_path` is the same repo-relative path
/// [`resolve_file_url`] resolves every URL against — see that function's
/// own doc.
struct FileUrlResolver {
    file_path: String,
}

impl ammonia::UrlRelativeEvaluate<'static> for FileUrlResolver {
    fn evaluate<'url>(&self, url: &'url str) -> Option<Cow<'url, str>> {
        resolve_file_url(url, &self.file_path).map(Cow::Owned)
    }
}

/// The allow-list rules [`sanitizer`] and [`sanitizer_for_file`] share —
/// everything about EITHER sanitizer that isn't URL resolution (that part
/// is set by each caller afterwards: `url_relative`, and the resolution
/// mode baked into its `attribute_filter` — see both functions' own docs).
///
/// - `data-sourcepos` as a generic attribute (every tag) — comrak's own
///   `render.sourcepos` output, kept for k3. Untrusted as a POSITION once
///   it reaches k3, though: this HTML can come from someone else's raw
///   `<... data-sourcepos="...">` written directly into a GitHub comment
///   (`render.r#unsafe`), not only from comrak's own AST walk — k3 must
///   treat the attribute as a hint, not ground truth.
/// - `<input>` (task list checkboxes; not in ammonia's default tag list at
///   all), with `checked`/`disabled` as ordinary allowed attributes and
///   `type` restricted to exactly `checkbox`
///   ([`ammonia::Builder::add_tag_attribute_values`], not
///   `add_tag_attributes` — a plain attribute allowlist has no way to
///   restrict *values*, so `<input type="text">`/`type="password">`/etc.,
///   written directly by a comment author via `render.r#unsafe`, would
///   otherwise survive unchanged into `dangerouslySetInnerHTML`). comrak
///   always renders a task item's checkbox `disabled` (serpiff has no
///   server-side "toggle this box" endpoint), so `disabled` surviving is
///   what makes the sanitized checkbox still look disabled rather than an
///   editable one. An `<input>` whose `type` isn't `checkbox` (or has none)
///   still passes ammonia with `type` stripped — ammonia has no "drop the
///   whole element" rule keyed on a single attribute failing — so
///   `web/src/components/Markdown/Markdown.module.css` hides a typeless
///   `<input>` client-side as defense in depth.
/// - `class` on `<code>`, restricted by [`filter_attribute`] to comrak's
///   own `language-xyz` shape — comrak emits this on a *nested* code
///   block's `<code>` (a top-level one never reaches the sanitizer at all;
///   see [`render`]'s doc); a bare `add_tag_attributes` allowlist would let
///   an author-written `class="anything"` through unchanged via
///   `render.r#unsafe` too. Harmless either way as far as XSS goes (`class`
///   can't execute anything), but nothing client-side should have to
///   trust an arbitrary class string either.
/// - `open` on `<details>` — comrak/GFM lets a `<details>` block start
///   expanded; without this ammonia's default (`<details>`/`<summary>` tags
///   allowed, no attributes) would silently always collapse it.
/// - `<picture>`/`<source>` (Issue #109 b2 — neither is in ammonia's default
///   tag list at all), with `srcset`/`media`/`type`/`sizes`/`width`/
///   `height` on `<source>` and `srcset` added to `<img>`'s own (already
///   allowed) attribute set — the shape a README needs for a light/dark
///   logo swap (`<picture><source media="(prefers-color-scheme: dark)"
///   srcset="...">`). `srcset`'s own values are handled entirely by
///   [`filter_attribute`]/[`rewrite_srcset`] — ammonia's `url_schemes`/
///   `url_relative` never look at it (see that function's own doc), so
///   allow-listing the attribute name alone would otherwise let a
///   `javascript:`/relative-and-unresolved candidate straight through.
/// - `align` (Issue #109 follow-up: PR #16's README, `<p align="center">`
///   around the logo `<picture>`, rendered centered by GitHub but left by
///   serpiff) on `p`/`div`/`h1`..`h6`/`img`/`table`/`td`/`th`/`tr`/
///   `thead`/`tbody`/`tfoot` — the elements GitHub itself lets `align`
///   through on. `img`/`table`/`td`/`th`/`tr`/`thead`/`tbody`/`tfoot`
///   already default-allow the attribute in ammonia (verified against
///   ammonia 4.2.0's own `lib.rs`), but unrestricted (any string value) —
///   `p`/`div`/`h1`..`h6` don't have it at all by default. Added explicitly
///   here for all of them regardless, same reasoning as `link_rel` above:
///   visible in this one place rather than depending on which of these a
///   future ammonia version happens to default-allow. [`filter_attribute`]
///   is what actually restricts the VALUE (case-insensitively, to the
///   keywords a browser's own presentational-hint mapping understands) —
///   without that, `align="javascript:x"` (harmless here since `align`
///   isn't a URL attribute, but still not a real keyword) would otherwise
///   survive unchanged.
///
/// `url_schemes` is narrowed (not added to) from ammonia's much larger
/// default (`ftp`, `irc`, `sms`, `tel`, ...) to just `http`/`https`/
/// `mailto` — the schemes a GitHub-flavored comment or a Go doc comment's
/// link could legitimately use; this also governs `<img src>` (ammonia
/// applies `url_schemes` to every URL-valued attribute, not just `href`),
/// so an `http://`/`https://` image survives same as GitHub's own
/// rendering (images are not upgraded/restricted to `https`-only), in a
/// rendered repo file exactly as much as in a comment (Issue #109 b3: "a
/// remote image is shown"). `link_rel` is set explicitly even though it
/// matches ammonia's own default, to make the choice visible here rather
/// than relying on a library default that could change.
fn configure_shared_allowlist(builder: &mut ammonia::Builder) {
    builder
        .add_generic_attributes(["data-sourcepos"])
        .add_tags(["input", "picture", "source"])
        .add_tag_attributes("input", ["checked", "disabled"])
        .add_tag_attribute_values("input", "type", ["checkbox"])
        .add_tag_attributes("code", ["class"])
        .add_tag_attributes("details", ["open"])
        .add_tag_attributes("img", ["srcset", "align"])
        .add_tag_attributes(
            "source",
            ["srcset", "media", "type", "sizes", "width", "height"],
        )
        .add_tag_attributes("p", ["align"])
        .add_tag_attributes("div", ["align"])
        .add_tag_attributes("h1", ["align"])
        .add_tag_attributes("h2", ["align"])
        .add_tag_attributes("h3", ["align"])
        .add_tag_attributes("h4", ["align"])
        .add_tag_attributes("h5", ["align"])
        .add_tag_attributes("h6", ["align"])
        .add_tag_attributes("table", ["align"])
        .add_tag_attributes("td", ["align"])
        .add_tag_attributes("th", ["align"])
        .add_tag_attributes("tr", ["align"])
        .add_tag_attributes("thead", ["align"])
        .add_tag_attributes("tbody", ["align"])
        .add_tag_attributes("tfoot", ["align"])
        .url_schemes(HashSet::from(["http", "https", "mailto"]))
        .link_rel(Some("noopener noreferrer"));
}

/// Which base a relative URL resolves against — [`sanitizer`] (comments/
/// hover docs) vs [`sanitizer_for_file`] (a rendered repo file, Issue
/// #109) share the same `srcset` handling ([`rewrite_srcset`]) but not the
/// same resolution rule, so it's threaded through as this enum instead of
/// duplicating that logic once per mode.
enum UrlMode {
    /// [`sanitizer`]'s own resolution: a fixed GitHub base, exactly what
    /// its `url_relative(RewriteWithBase(..))` does for `href`/`src` —
    /// [`UrlMode::resolve`] calls the identical `Url::join` so a `srcset`
    /// candidate lands on the same URL an equivalent `src` would.
    Github(ammonia::Url),
    /// [`sanitizer_for_file`]'s resolution (Issue #109) — the rendered
    /// file's own repo-relative path, via [`resolve_file_url`].
    File(String),
}

impl UrlMode {
    /// Resolves one already-relative URL the way this mode's sanitizer
    /// resolves `href`/`src` — used by [`resolve_srcset_url`] so a
    /// `srcset` candidate never disagrees with an equivalent `src`.
    ///
    /// Review m1: [`UrlMode::Github`]'s own resolution (`Url::join`) has no
    /// equivalent of [`resolve_file_url`]'s own sentinel-host check — a
    /// protocol-relative `srcset` candidate (`//repo.serpiff.invalid/../..`)
    /// resolves through `base.join` here, never through `resolve_file_url`
    /// at all, so the check has to be repeated on the JOINED result before
    /// it's returned (this is IN ADDITION to [`filter_attribute`]'s own
    /// check on the pre-join author value, which only catches a value
    /// `ammonia::Url::parse` accepts standalone or with a `//` prefix —
    /// belt and suspenders, since `base.join` can in principle produce a
    /// sentinel host from an input that alone wouldn't parse either way).
    fn resolve(&self, url: &str) -> Option<String> {
        match self {
            UrlMode::Github(base) => {
                let joined = base.join(url).ok()?.to_string();
                if is_serpiff_invalid_host(&joined) {
                    None
                } else {
                    Some(joined)
                }
            }
            UrlMode::File(file_path) => resolve_file_url(url, file_path),
        }
    }
}

/// Review m1 (security): whether `value` — parsed either as an absolute URL
/// or as a protocol-relative one (`//host/...`, prefixed with `https:` to
/// parse standalone) — names the `serpiff.invalid` host or any
/// subdomain of it, case-insensitively. An author-written `href`/`src`/
/// `srcset` candidate pointing here is never legitimate: the ONLY things
/// that ever legitimately carry this host are [`REPO_SENTINEL_PREFIX`]/
/// [`OUTSIDE_SENTINEL`] THIS module itself produces from a genuinely
/// relative input — never from something [`ammonia::Url::parse`] already
/// accepts as absolute (an absolute URL never reaches [`resolve_file_url`]/
/// [`UrlMode::resolve`] at all; ammonia's own `url_relative` is only ever
/// invoked for a URL `Url::parse` rejects with `RelativeUrlWithoutBase` —
/// see [`resolve_srcset_url`]'s own doc). So an ABSOLUTE (or protocol-
/// relative) URL naming this host in a comment or a rendered file's own
/// Markdown can only be a forgery — the moment the web side classifies it
/// as an in-repo sentinel, a crafted path (`../../../api/sessions/1/events`)
/// would let the BROWSER's own dot-segment collapsing turn an
/// `<img src>`/`srcset` GET into a request against an arbitrary same-
/// origin route, startup token and all (a real gap this module had before
/// this check: an absolute sentinel bypasses `url_relative`/
/// `resolve_file_url` entirely, since those only ever see a RELATIVE URL —
/// see [`filter_attribute`]'s own doc for where this actually gets
/// enforced). Called from three places: [`filter_attribute`] (the author's
/// OWN `href`/`src` value, before anything resolves it), [`resolve_srcset_url`]'s
/// own absolute-URL branch, and [`UrlMode::resolve`]'s `Github` branch
/// above (a `srcset` candidate resolved through a comment's GitHub base).
fn is_serpiff_invalid_host(value: &str) -> bool {
    let candidate: Cow<'_, str> = if value.starts_with("//") {
        Cow::Owned(format!("https:{value}"))
    } else {
        Cow::Borrowed(value)
    };
    let Ok(parsed) = ammonia::Url::parse(&candidate) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    host == "serpiff.invalid" || host.ends_with(".serpiff.invalid")
}

/// [`sanitizer`]/[`sanitizer_for_file`]'s one `attribute_filter` callback
/// (ammonia panics if a `Builder` gets two — [`ammonia::Builder::attribute_filter`]'s
/// own doc) — covers several unrelated rules that all have to live in this
/// one place: the original `<code class>` shape check, `srcset` handling
/// (Issue #109 a3), the `href`/`src` sentinel-host check (review m1,
/// below), and `align`'s own value restriction (Issue #109 follow-up,
/// below).
///
/// `srcset` needs its own handling here because ammonia's OWN URL
/// machinery — `url_schemes` (scheme allow-list) and `url_relative`
/// (relative-URL resolution) — only ever looks at `href`/`src`/(`object`'s)
/// `data` (verified against ammonia 4.2.0's own source, `is_url_attr`);
/// `srcset` is invisible to both, so without this closure a `javascript:`
/// candidate in a `srcset` would survive sanitization untouched, and a
/// relative one would stay relative (never resolved to a blob/GitHub URL
/// at all).
///
/// The `href`/`src` sentinel-host check (review m1, security) needs to
/// live HERE rather than in `url_relative` for the opposite reason: ammonia
/// only ever calls `url_relative.evaluate` for a value `Url::parse` rejects
/// as relative — an ABSOLUTE `href`/`src` (`https://repo.serpiff.invalid/
/// ../../../api/sessions/1/events`, written directly by a comment/Markdown
/// author) skips `url_relative` entirely and would otherwise reach the web
/// side completely unchecked, indistinguishable from a genuine sentinel
/// this module produced itself — the web side then trusts it as an in-repo
/// blob path, and the BROWSER's own dot-segment collapsing turns the
/// resulting `<img>`/`<a>` request into a GET against an arbitrary
/// same-origin `/api/...` route (with the startup token, since `blobUrl`
/// always attaches it). `attribute_filter` is the one place that sees the
/// value BEFORE any resolution happens, for every element/attribute, in
/// BOTH sanitizer modes — so it's the only correct place to reject it,
/// regardless of scheme (an absolute URL is checked directly;
/// [`is_serpiff_invalid_host`] also covers the protocol-relative `//host`
/// shape, which IS "relative" by ammonia's own definition and so would
/// otherwise reach `url_relative` — checking it here too, rather than only
/// in `resolve_file_url`'s/`UrlMode::resolve`'s own `//` handling, closes
/// the gap for `sanitizer()`'s comment mode, whose `href`/`src` resolution
/// is ammonia's own `RewriteWithBase` and never runs through either of
/// those functions at all).
///
/// This whole closure runs strictly BEFORE ammonia's own `url_relative`
/// pass — confirmed both by `attribute_filter`'s own doc comment
/// ("Rewriting of attributes with URLs is done before `url_relative()`")
/// and by reading ammonia 4.2.0's `adjust_node_attributes`: the
/// `attribute_filter` callback runs first, and only afterwards does a
/// separate loop call `url_relative.evaluate` on `href`/`src`.
fn filter_attribute<'v>(
    mode: &UrlMode,
    element: &str,
    attribute: &str,
    value: &'v str,
) -> Option<Cow<'v, str>> {
    if element == "code" && attribute == "class" {
        return if is_language_class(value) {
            Some(Cow::Borrowed(value))
        } else {
            None
        };
    }
    if (element == "img" || element == "source") && attribute == "srcset" {
        return rewrite_srcset(value, mode).map(Cow::Owned);
    }
    if (attribute == "href" || attribute == "src") && is_serpiff_invalid_host(value) {
        return None;
    }
    if attribute == "align" {
        return if is_allowed_align_value(element, value) {
            Some(Cow::Borrowed(value))
        } else {
            None
        };
    }
    Some(Cow::Borrowed(value))
}

/// Whether `align="value"` on `element` is a keyword worth keeping
/// (Issue #109 follow-up — [`configure_shared_allowlist`]'s own doc has
/// the full element list and why) — matches how GitHub's own
/// sanitizer treats the same attribute: `left`/`center`/`right`/`justify`
/// on every element the attribute survives on at all, plus `top`/`middle`/
/// `bottom` only on `img`/`td`/`th`, where a browser's own presentational-
/// hint mapping treats `align` as `vertical-align` rather than
/// `text-align` (a `top`/`middle`/`bottom` value elsewhere — `p`, say —
/// isn't a real keyword there and would just do nothing, so it's dropped
/// same as any other unrecognized value). Checked case-insensitively,
/// matching how HTML itself matches this attribute's value (an author
/// writing `align="CENTER"` gets the same rendering as `align="center"` in
/// any browser); the ORIGINAL casing is kept when the value is allowed
/// (`filter_attribute` returns `value` unchanged) rather than normalized,
/// since a browser doesn't care either way.
fn is_allowed_align_value(element: &str, value: &str) -> bool {
    match value.to_ascii_lowercase().as_str() {
        "left" | "center" | "right" | "justify" => true,
        "top" | "middle" | "bottom" => matches!(element, "img" | "td" | "th"),
        _ => false,
    }
}

/// Whether `value` is exactly `language-` followed by one or more of the
/// characters a fenced code block's info string/language id can contain —
/// see [`filter_attribute`]'s own doc for the exact set and why.
fn is_language_class(value: &str) -> bool {
    let Some(lang) = value.strip_prefix("language-") else {
        return false;
    };
    !lang.is_empty()
        && lang
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'+' | b'#' | b'-'))
}

/// Rewrites a `srcset` attribute's candidate list, resolving each
/// candidate's URL via `mode` and keeping its descriptor unchanged —
/// [`filter_attribute`]'s own doc explains why this exists at all. Tokenized
/// by [`parse_srcset`] (review n3 — NOT a plain `split(',')`, which breaks
/// on a URL that legitimately contains a comma, e.g. a `data:` URI's own
/// `;base64,`). A candidate whose descriptor doesn't match
/// [`is_valid_srcset_descriptor`]'s own allowlist (review m1', re-review:
/// defense in depth ON TOP OF [`parse_srcset`]'s own non-nesting
/// parenthesis fix, which is what actually keeps this tokenizer agreeing
/// with a real browser's about candidate boundaries — see that function's
/// own doc) is dropped WHOLE, url included — not just its descriptor. A
/// candidate whose URL fails to resolve (see [`resolve_srcset_url`]) is
/// also dropped entirely rather than kept malformed. `None` (the whole
/// attribute dropped) only when every candidate is — ammonia's usual
/// convention for "nothing legitimate survived" (compare
/// [`filter_attribute`]'s own `None` for a disallowed `<code class>`).
fn rewrite_srcset(value: &str, mode: &UrlMode) -> Option<String> {
    let candidates: Vec<String> = parse_srcset(value)
        .into_iter()
        .filter(|(_, descriptor)| is_valid_srcset_descriptor(descriptor))
        .filter_map(|(url, descriptor)| {
            let resolved = resolve_srcset_url(url, mode)?;
            Some(if descriptor.is_empty() {
                resolved
            } else {
                format!("{resolved} {descriptor}")
            })
        })
        .collect();
    if candidates.is_empty() {
        None
    } else {
        Some(candidates.join(", "))
    }
}

/// Review m1' (security, re-review): whether `descriptor` (the whitespace-
/// separated token list [`parse_srcset`] collected after one candidate's
/// URL) is one of the shapes HTML itself actually defines — empty (no
/// descriptor at all), or 1-2 tokens each matching EXACTLY a width
/// (`123w`), a height (`123h`), or a density (`2x`/`1.5x`/`2e1x`)
/// descriptor, never a `w` token together with an `x` token (a
/// combination HTML itself never produces). Anything else — in particular
/// anything containing the `(`/`)` [`parse_srcset`]'s own "in parens"
/// state lets through as literal descriptor text — fails validation, and
/// [`rewrite_srcset`] drops the WHOLE candidate over it. This is layered
/// ON TOP OF [`parse_srcset`]'s own non-nesting-parens fix, not a
/// replacement for it: the parens fix is what makes this tokenizer agree
/// with a real browser about WHERE one candidate ends and the next
/// begins (the actual security property); this allowlist is an
/// independent second guard against trusting whatever ends up in a
/// descriptor slot once boundaries agree.
fn is_valid_srcset_descriptor(descriptor: &str) -> bool {
    if descriptor.is_empty() {
        return true;
    }
    let tokens: Vec<&str> = descriptor.split_whitespace().collect();
    if tokens.is_empty() || tokens.len() > 2 {
        return false;
    }
    let mut has_w = false;
    let mut has_x = false;
    for token in &tokens {
        if is_w_descriptor(token) {
            has_w = true;
        } else if is_h_descriptor(token) {
            // Neither flag — `h` combining with `w`/`x` isn't restricted
            // by this allowlist (mirrors the exact rule as specified: only
            // "not both w and x" is disallowed).
        } else if is_x_descriptor(token) {
            has_x = true;
        } else {
            return false;
        }
    }
    !(has_w && has_x)
}

/// `^\d+w$` — a width descriptor (e.g. `480w`).
fn is_w_descriptor(token: &str) -> bool {
    let Some(digits) = token.strip_suffix('w') else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

/// `^\d+h$` — a height descriptor (e.g. `320h`).
fn is_h_descriptor(token: &str) -> bool {
    let Some(digits) = token.strip_suffix('h') else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

/// `^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?x$` — a pixel-density descriptor
/// (`2x`, `1.5x`, `.5x`, `2e1x`). Hand-written rather than pulled in via
/// the `regex` crate (not already a workspace dependency, and this is a
/// small enough grammar not to be worth adding one for) — a `Peekable`
/// char scanner that walks the mantissa (an integer part with an optional
/// fractional part, OR a bare fractional part with no leading digit) and
/// then an optional exponent, requiring the whole `x`-stripped string to
/// be consumed.
fn is_x_descriptor(token: &str) -> bool {
    let Some(body) = token.strip_suffix('x') else {
        return false;
    };
    let mut chars = body.chars().peekable();

    if chars.peek() == Some(&'.') {
        chars.next();
        let mut frac_digits = 0u32;
        while chars.peek().is_some_and(char::is_ascii_digit) {
            chars.next();
            frac_digits += 1;
        }
        if frac_digits == 0 {
            return false;
        }
    } else {
        let mut int_digits = 0u32;
        while chars.peek().is_some_and(char::is_ascii_digit) {
            chars.next();
            int_digits += 1;
        }
        if int_digits == 0 {
            return false;
        }
        if chars.peek() == Some(&'.') {
            chars.next();
            while chars.peek().is_some_and(char::is_ascii_digit) {
                chars.next();
            }
        }
    }

    if matches!(chars.peek(), Some('e') | Some('E')) {
        chars.next();
        if matches!(chars.peek(), Some('+') | Some('-')) {
            chars.next();
        }
        let mut exp_digits = 0u32;
        while chars.peek().is_some_and(char::is_ascii_digit) {
            chars.next();
            exp_digits += 1;
        }
        if exp_digits == 0 {
            return false;
        }
    }

    chars.next().is_none()
}

/// Tokenizes a `srcset` attribute value into `(url, descriptor)` pairs,
/// following the WHATWG "parse a srcset attribute" algorithm closely enough
/// for this module's purposes (review n3) — the naive `value.split(',')`
/// this module started with treats EVERY comma as a candidate separator,
/// which silently mangles a URL that legitimately contains one: a bare
/// filename like `a,b.png` (kept here as ONE url, `a,b.png`, not split into
/// `a` and `b.png`) or a `data:image/png;base64,AAAA` URI (its own `,`
/// isn't a separator either — though `resolve_srcset_url` drops `data:`
/// candidates outright regardless, this tokenizer still has to not mangle
/// one on the way there, or the dropped-vs-kept boundary would land in the
/// wrong place for a candidate that follows it).
///
/// The algorithm: skip leading whitespace/commas; collect non-whitespace
/// characters as the URL (a comma is NOT whitespace, so it survives inside
/// the URL token); if that URL ends in one or more commas, strip them and
/// treat it as a URL-only candidate with no descriptor (a comma directly
/// after a URL, no space, ends that candidate immediately — the one place a
/// comma DOES act as a separator while still adjacent to the URL token);
/// otherwise skip whitespace and collect the descriptor up to the next
/// comma that isn't inside a parenthesized group — review m1' (re-review):
/// NON-nesting, matching the spec/every real browser exactly (`(` enters
/// "in parens", the FIRST `)` after that leaves it — a `(` seen while
/// already in parens does nothing special, see the "in parens" loop's own
/// doc below for why a NESTING depth counter here was a real security bug,
/// not just a spec nicety). Byte-indexed (not char-indexed) — safe here
/// because every
/// delimiter this function looks for (whitespace, comma, parens) is a
/// single ASCII byte, and a multi-byte UTF-8 sequence's continuation bytes
/// are all `>= 0x80`, so they can never be mistaken for one; every slice
/// point this function computes therefore always falls on a real char
/// boundary.
fn parse_srcset(value: &str) -> Vec<(&str, &str)> {
    fn is_ascii_whitespace(b: u8) -> bool {
        matches!(b, b' ' | b'\t' | b'\n' | b'\x0c' | b'\r')
    }

    let bytes = value.as_bytes();
    let len = bytes.len();
    let mut pos = 0;
    let mut candidates = Vec::new();
    while pos < len {
        while pos < len && (is_ascii_whitespace(bytes[pos]) || bytes[pos] == b',') {
            pos += 1;
        }
        if pos >= len {
            break;
        }
        let url_start = pos;
        while pos < len && !is_ascii_whitespace(bytes[pos]) {
            pos += 1;
        }
        let mut url_end = pos;
        let mut had_trailing_commas = false;
        while url_end > url_start && bytes[url_end - 1] == b',' {
            url_end -= 1;
            had_trailing_commas = true;
        }
        let url = &value[url_start..url_end];
        if had_trailing_commas {
            if !url.is_empty() {
                candidates.push((url, ""));
            }
            continue;
        }
        while pos < len && is_ascii_whitespace(bytes[pos]) {
            pos += 1;
        }
        let desc_start = pos;
        // Review m1' (security, re-review): a single boolean, NOT a nesting
        // depth counter — the spec's descriptor tokenizer has exactly two
        // states, "in descriptor" and "in parens", and `(` while ALREADY in
        // parens does nothing but get consumed as ordinary text (it does
        // NOT increment anything); only the FIRST `)` after entering parens
        // exits back to "in descriptor". A depth COUNTER (the original,
        // wrong version of this function) disagrees with every real
        // browser the moment a descriptor contains more `(` than `)` before
        // the next comma — `"1x((),/api/sessions/1/events 2x"` is one
        // candidate to a depth counter (comma at depth 1, so not a
        // separator) but TWO to a real browser (and to this corrected
        // version): `("a.png", "1x(()")` then `("/api/sessions/1/events",
        // "2x")`. The security consequence: a URL a depth-counting version
        // of this function folded into what it thought was an opaque,
        // never-resolved descriptor string is, to the browser that later
        // re-parses THIS FUNCTION'S OWN OUTPUT, a live second candidate —
        // one [`resolve_srcset_url`] never got a chance to validate/resolve
        // at all, fetched by the browser exactly as written (relative to
        // the PAGE's own origin if it has no scheme, `javascript:`/`data:`
        // included if it has one).
        let mut in_parens = false;
        while pos < len {
            let b = bytes[pos];
            if in_parens {
                if b == b')' {
                    in_parens = false;
                }
            } else if b == b'(' {
                in_parens = true;
            } else if b == b',' {
                break;
            }
            pos += 1;
        }
        let descriptor = value[desc_start..pos].trim();
        if pos < len {
            pos += 1; // Consume the separating comma itself.
        }
        if !url.is_empty() {
            candidates.push((url, descriptor));
        }
    }
    candidates
}

/// Resolves one `srcset` candidate URL: an absolute `http`/`https` URL
/// passes through unchanged UNLESS it names the sentinel host (review m1,
/// security — see [`is_serpiff_invalid_host`]'s own doc: this closes the
/// same forged-sentinel gap `filter_attribute` closes for `href`/`src`,
/// applied to a `srcset` candidate instead) — deliberately narrower than
/// [`configure_shared_allowlist`]'s `url_schemes`, since `mailto:` makes no
/// sense as an image source; any other absolute scheme (`javascript:`,
/// `data:`, ...) is dropped, same as ammonia's own `url_schemes` check
/// would do for `href`/`src`; a relative URL (ammonia's own definition —
/// `Url::parse` fails with `RelativeUrlWithoutBase`, see `is_url_relative`
/// in ammonia's source) resolves via [`UrlMode::resolve`], which carries
/// its OWN sentinel-host check for the protocol-relative shape. Any other
/// parse failure (a genuinely malformed candidate) is dropped.
fn resolve_srcset_url(url: &str, mode: &UrlMode) -> Option<String> {
    match ammonia::Url::parse(url) {
        Ok(parsed) if parsed.scheme() == "http" || parsed.scheme() == "https" => {
            if is_serpiff_invalid_host(url) {
                None
            } else {
                Some(url.to_string())
            }
        }
        Ok(_) => None,
        Err(ammonia::url::ParseError::RelativeUrlWithoutBase) => mode.resolve(url),
        Err(_) => None,
    }
}

/// Sentinel prefix [`resolve_file_url`] rewrites an in-repo relative
/// `href`/`src`/`srcset` URL to (Issue #109 a2/b3): this module only ever
/// sees a Markdown string and a file path, never a `session_id`/`side`, so
/// it can't build a real blob URL itself — `web/src/lib/markdownUrls.ts`'s
/// `rewriteMarkdownBlockHtml` does that second pass once it knows which
/// side and session it's rendering into (docs/design.md §19 "ファイル内の
/// 相対 URL"). `.invalid` is the TLD RFC 2606 reserves to never resolve on
/// the real internet, so this can never collide with a real remote host a
/// Markdown author might reference.
///
/// May carry a trailing `/` (a directory reference — review n1, e.g.
/// `docs/`) and/or a `#fragment` (review n2, carried through unchanged so a
/// resolved LINK can re-append it to the GitHub URL it becomes — see
/// [`resolve_file_url`]'s own doc). Never a `?query` — that's always
/// stripped (there's nowhere sensible for it to go once this becomes a
/// blob/GitHub URL).
///
/// Review m1 (security, re-reviewed): an author COULD still write this
/// exact host as a literal absolute (or protocol-relative) URL directly in
/// their own Markdown/comment — that is NOT harmless on its own, and is
/// rejected before it ever reaches this constant's OWN use: `filter_attribute`
/// drops any `href`/`src` naming the `serpiff.invalid` host (or a
/// subdomain of it) outright, [`resolve_srcset_url`]/[`UrlMode::resolve`]
/// do the same for a `srcset` candidate — see [`is_serpiff_invalid_host`]'s
/// own doc for why a forged sentinel is genuinely dangerous (an
/// `/api/...` route reachable through the startup token via dot-segment
/// collapsing in the browser), NOT merely "404s like a bad path" the way an
/// earlier version of this comment claimed — the web side's OWN
/// `classifyMarkdownUrl` also re-validates a decoded path against the same
/// rules `is_safe_blob_path` uses, as a second, independent layer (defense
/// in depth: this module's own check is the one that actually matters,
/// since it runs BEFORE the sentinel-shaped value ever leaves the server).
const REPO_SENTINEL_PREFIX: &str = "https://repo.serpiff.invalid/";
/// Sentinel [`resolve_file_url`] rewrites a relative URL to when resolving
/// it would escape the repository root (`../../secret`, past the
/// worktree) — carries no path (the web side never fetches this one;
/// unwraps a link or shows the "outside the repository" placeholder
/// instead — see `REPO_SENTINEL_PREFIX`'s own doc for the sibling case and
/// [`resolve_repo_path`]'s `Outside` variant for how this is reached).
const OUTSIDE_SENTINEL: &str = "https://outside.serpiff.invalid/";
/// Sentinel [`resolve_file_url`] rewrites a relative URL to when there's no
/// PATH at all to resolve in the first place — a query-only `?x=1`, or a
/// genuinely empty `href=""`/`src=""` (review n9: `![i]()`) — distinct from
/// [`OUTSIDE_SENTINEL`], which means "resolved, but past the root". This
/// case never resolved to anything at all, which reads differently:
/// "outside the repository" is misleading for a link that never named a
/// path. Web side: a link unwraps (same as outside — there was never
/// anywhere to link to), an image gets the placeholder with
/// `markdownUrls.ts`'s `brokenImageInfo`'s `'invalid'` reason ("not an
/// image path") instead of `'outside'` — the web side ALSO uses that same
/// `'invalid'` reason for a DIRECTORY repo sentinel used as an image `src`
/// (review n9: `![i](docs/)`), which is a different case from this one
/// (that one DOES resolve, to a real repo path, just not a file — see
/// `ResolvedPath::Inside`'s own `is_dir` doc) but reads the same to a
/// reader: "this isn't a usable image path".
const INVALID_SENTINEL: &str = "https://invalid.serpiff.invalid/";

/// [`sanitizer_for_file`]'s `url_relative` evaluator (Issue #109 a2) —
/// resolves one relative `href`/`src` URL (or, via [`UrlMode::File`]'s
/// [`UrlMode::resolve`], a `srcset` candidate) found while rendering a
/// Markdown FILE against `file_path`, the repo-relative path of the
/// Markdown file THIS html came from, on the same side (base/head) being
/// rendered — the base GitHub itself would resolve a relative link in a
/// repo file against, as opposed to [`sanitizer`]'s fixed
/// `https://github.com/` base for a comment (see that function's own doc).
///
/// - `#frag` alone is returned unchanged — not a path, nothing to resolve.
/// - `//host/x` (protocol-relative — still "relative" by ammonia's own
///   definition, since it has no scheme of its own) becomes `https://host/x`,
///   the same rewrite [`sanitizer`]'s `RewriteWithBase` does for a comment —
///   UNLESS it names the sentinel host itself (review m1, security; see
///   [`is_serpiff_invalid_host`]'s own doc), in which case the whole
///   attribute is dropped (`None`), same as ammonia's own `url_relative`
///   would do for a scheme it disallows.
/// - A query-only (`?x=1`, no path at all before the `?`) or otherwise
///   entirely-empty relative URL resolves to [`INVALID_SENTINEL`] (review
///   n1/n9) — there's no path to fetch either way, and (like
///   [`OUTSIDE_SENTINEL`]) the web-side handling already does the right
///   thing for both an `<img>` (placeholder, `'invalid'` reason) and an
///   `<a>` (unwrap).
/// - Anything else is a path, with an optional `#fragment` carried through
///   (review n2 — captured here, BEFORE the path itself is isolated, and
///   re-appended to whichever sentinel this resolves to; `?query` is always
///   dropped, fragment is not): percent-decoded, then resolved via
///   [`resolve_repo_path`] against `file_path`'s directory (or the repo
///   root, for a leading `/` — GitHub's own convention for a repo-relative
///   link, the same one [`sanitizer`] already uses for a comment's
///   `/owner/repo/...` link). A trailing `/` (or a path that normalizes to
///   `.`/`..` at the very end) marks a DIRECTORY reference (review n1) —
///   carried into the sentinel as its own trailing `/`, so the web side can
///   tell a directory apart from a file (a directory link becomes a GitHub
///   `tree/` URL instead of `blob/`; a directory used as an image `src` has
///   nothing to fetch at all and becomes the placeholder).
///
/// Returns `None` — ammonia drops the attribute, same as `UrlRelative::Deny`
/// would for it — only for an unparseable percent-encoding, a forged
/// sentinel host (review m1), or a path [`resolve_repo_path`] rejects
/// outright (empty segment / backslash / control character, mirroring
/// #108's `is_safe_blob_path`).
fn resolve_file_url(url: &str, file_path: &str) -> Option<String> {
    if url.starts_with('#') {
        return Some(url.to_string());
    }
    if url.starts_with("//") {
        return if is_serpiff_invalid_host(url) {
            None
        } else {
            Some(format!("https:{url}"))
        };
    }
    let fragment = url.split_once('#').map(|(_, frag)| frag);
    let path_part = url.split(['?', '#']).next().unwrap_or("");
    if path_part.is_empty() {
        // Query-only (`?x=1`) or a genuinely empty `href=""`/`src=""` —
        // review n9: `INVALID_SENTINEL`, not `OUTSIDE_SENTINEL` — see that
        // constant's own doc on why the two read differently.
        return Some(INVALID_SENTINEL.to_string());
    }
    let decoded = percent_decode_str(path_part).decode_utf8().ok()?;
    match resolve_repo_path(&decoded, file_path)? {
        ResolvedPath::Inside { path, is_dir } => {
            let encoded = encode_repo_path(&path);
            let body = if is_dir && !encoded.is_empty() {
                format!("{encoded}/")
            } else {
                encoded
            };
            let frag_suffix = fragment.map(|f| format!("#{f}")).unwrap_or_default();
            Some(format!("{REPO_SENTINEL_PREFIX}{body}{frag_suffix}"))
        }
        ResolvedPath::Outside => Some(OUTSIDE_SENTINEL.to_string()),
    }
}

/// [`resolve_file_url`]'s result: either a `/`-joined path still inside the
/// repository (`is_dir`: review n1 — whether the ORIGINAL relative URL
/// named a directory, e.g. a trailing `/`, or resolved to exactly `.`/`..`
/// at its very end), or a marker that resolution walked past the root.
enum ResolvedPath {
    Inside { path: String, is_dir: bool },
    Outside,
}

/// Resolves `decoded_path` (already percent-decoded, no query/fragment,
/// never empty — [`resolve_file_url`]'s own empty-path-part check runs
/// first) against `file_path`'s directory, normalizing `.`/`..` segments —
/// [`resolve_file_url`]'s own doc has the surrounding rules (leading `/`,
/// what's stripped before this runs). Rejects (`None`) a path with an
/// INTERIOR empty segment (`a//b`), a segment containing a backslash, or a
/// segment containing a control character — the same shapes #108's
/// `is_safe_blob_path` rejects for the blob route itself, applied here to
/// the RESULT of resolving `..`/`.` rather than to a path already assumed
/// flat, since a Markdown author's relative link is exactly as free to
/// contain `../` as any other relative URL. A TRAILING empty segment
/// (`docs/`, or bare `/` alone) is NOT rejected (review n1) — it's a
/// directory reference, not a malformed path; see [`ResolvedPath::Inside`]'s
/// own doc on `is_dir`. A bare `.`/`..` in the LAST position also counts as
/// a directory reference for the same reason (`docs/..`/`docs/.` both name
/// a real directory, they just don't end in a literal `/`).
fn resolve_repo_path(decoded_path: &str, file_path: &str) -> Option<ResolvedPath> {
    // A leading `/` means the repo root (GitHub's own convention for a
    // repo file's relative link) — otherwise resolve against `file_path`'s
    // own directory (everything before its last `/`; a top-level file like
    // `README.md` has an empty one, i.e. the repo root too).
    let (segments, mut stack): (&str, Vec<&str>) =
        if let Some(root_relative) = decoded_path.strip_prefix('/') {
            (root_relative, Vec::new())
        } else {
            let dir_stack = match file_path.rsplit_once('/') {
                Some((dir, _)) => dir.split('/').collect(),
                None => Vec::new(),
            };
            (decoded_path, dir_stack)
        };

    let parts: Vec<&str> = segments.split('/').collect();
    let last_index = parts.len() - 1;
    let mut is_dir = false;
    for (i, segment) in parts.into_iter().enumerate() {
        let is_last = i == last_index;
        if segment.is_empty() {
            if is_last {
                // A trailing `/` (or a bare `/` alone, once the leading `/`
                // above was already stripped down to an empty string) —
                // review n1: a directory reference, not an invalid path.
                is_dir = true;
                continue;
            }
            return None;
        }
        if segment.contains('\\') || segment.chars().any(char::is_control) {
            return None;
        }
        match segment {
            "." => {
                if is_last {
                    is_dir = true;
                }
            }
            ".." => {
                if stack.pop().is_none() {
                    // One `..` past the root — nothing further to check;
                    // the caller never keeps the original path anyway
                    // (`resolve_file_url`'s doc on `OUTSIDE_SENTINEL`).
                    return Some(ResolvedPath::Outside);
                }
                if is_last {
                    is_dir = true;
                }
            }
            other => stack.push(other),
        }
    }
    Some(ResolvedPath::Inside {
        path: stack.join("/"),
        is_dir,
    })
}

/// The percent-encoding [`resolve_file_url`] applies to a resolved repo
/// path before embedding it in [`REPO_SENTINEL_PREFIX`] — the exact
/// inverse of `web/src/lib/markdownUrls.ts`'s own decode (split on `/`,
/// `decodeURIComponent` each segment, rejoin), and the exact scheme
/// `web/src/lib/paths.ts`'s `encodePathSegments` already uses for every
/// other `*path` route this app has (`blobUrl` included) — matching it
/// here means a path with a space/`#`/non-ASCII character round-trips
/// through the sentinel exactly like it already does through `blobUrl`.
fn encode_repo_path(path: &str) -> String {
    path.split('/')
        .map(|segment| utf8_percent_encode(segment, PATH_SEGMENT_ENCODE_SET).to_string())
        .collect::<Vec<_>>()
        .join("/")
}

/// `encodeURIComponent`'s own unreserved set (`A-Za-z0-9 - _ . ! ~ * ' ( )`)
/// — see [`encode_repo_path`]'s doc for why matching it matters.
const PATH_SEGMENT_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

#[cfg(test)]
mod tests {
    use super::*;

    /// `render_blocks`, for every existing test in this module that isn't
    /// itself testing Issue #109's URL resolution — a plausible top-level
    /// file path so `resolve_file_url` has SOMETHING to resolve a relative
    /// URL against (none of these tests reference one).
    fn render_blocks_at_root(markdown: &str) -> Vec<Block> {
        render_blocks(markdown, "doc.md")
    }

    fn html_segments(rendered: &Rendered) -> Vec<&str> {
        rendered
            .segments
            .iter()
            .filter_map(|s| match s {
                Segment::Html { html } => Some(html.as_str()),
                Segment::Code { .. } => None,
            })
            .collect()
    }

    fn joined_html(rendered: &Rendered) -> String {
        html_segments(rendered).join("")
    }

    #[test]
    fn render_comment_turns_a_line_break_into_br_everywhere() {
        for src in ["a\nb", "- a\n  b", "> a\n> b"] {
            let html = joined_html(&render_comment(src));
            // `a<br data-sourcepos="…">\nb`: ammonia keeps the tag, and the
            // newline after it stays.
            let after_a = html.split_once("a<br").map(|(_, rest)| rest);
            let after_tag = after_a
                .and_then(|rest| rest.split_once('>'))
                .map(|(_, r)| r);
            assert!(
                after_tag.is_some_and(|r| r.starts_with("\nb")),
                "{src:?}: {html}"
            );
        }
    }

    #[test]
    fn render_and_render_blocks_keep_a_line_break_as_a_space() {
        for src in ["a\nb", "- a\n  b", "> a\n> b"] {
            let html = joined_html(&render(src));
            assert!(!html.contains("<br"), "{src:?}: {html}");
            assert!(html.contains("a\n"), "{src:?}: {html}");
            let mut html_blocks = 0;
            for block in render_blocks(src, "doc.md") {
                let Block::Html { html, .. } = block else {
                    continue;
                };
                html_blocks += 1;
                assert!(!html.contains("<br"), "{src:?}: {html}");
                assert!(html.contains("a\n"), "{src:?}: {html}");
            }
            assert!(html_blocks >= 1, "{src:?}: no Html block");
        }
    }

    #[test]
    fn heading_and_paragraph_become_one_html_segment() {
        let rendered = render("# Title\n\nSome text.");
        assert_eq!(rendered.segments.len(), 1);
        let Segment::Html { html } = &rendered.segments[0] else {
            panic!("expected an Html segment: {:?}", rendered.segments[0]);
        };
        assert!(html.contains("<h1"));
        assert!(html.contains("Title"));
        assert!(html.contains("<p"));
        assert!(html.contains("Some text."));
    }

    #[test]
    fn a_fenced_go_block_becomes_a_code_segment() {
        let rendered = render("```go\nfunc F()\n```");
        assert_eq!(
            rendered.segments,
            vec![Segment::Code {
                lang: Some("go".to_string()),
                text: "func F()".to_string(),
                start_line: 1,
                end_line: 3,
            }]
        );
    }

    #[test]
    fn a_fence_with_no_info_string_has_no_lang() {
        let rendered = render("```\nplain\n```");
        assert_eq!(
            rendered.segments,
            vec![Segment::Code {
                lang: None,
                text: "plain".to_string(),
                start_line: 1,
                end_line: 3,
            }]
        );
    }

    #[test]
    fn text_code_text_is_three_segments() {
        let rendered = render("before\n\n```go\ncode\n```\n\nafter");
        assert_eq!(rendered.segments.len(), 3);
        assert!(matches!(rendered.segments[0], Segment::Html { .. }));
        assert_eq!(
            rendered.segments[1],
            Segment::Code {
                lang: Some("go".to_string()),
                text: "code".to_string(),
                start_line: 3,
                end_line: 5,
            }
        );
        assert!(matches!(rendered.segments[2], Segment::Html { .. }));
    }

    #[test]
    fn code_segment_start_and_end_line_track_two_separate_blocks() {
        // Review fix c12: `start_line`/`end_line` are per-segment, not a
        // running/document-wide count — two top-level fences at different
        // offsets get their OWN, independently-correct ranges.
        let rendered = render("one\n\n```go\nfirst\n```\n\ntwo\n\n```go\nsecond\n```\n");
        let code_segments: Vec<&Segment> = rendered
            .segments
            .iter()
            .filter(|s| matches!(s, Segment::Code { .. }))
            .collect();
        assert_eq!(
            code_segments,
            vec![
                &Segment::Code {
                    lang: Some("go".to_string()),
                    text: "first".to_string(),
                    start_line: 3,
                    end_line: 5,
                },
                &Segment::Code {
                    lang: Some("go".to_string()),
                    text: "second".to_string(),
                    start_line: 9,
                    end_line: 11,
                },
            ]
        );
    }

    #[test]
    fn script_tags_are_stripped() {
        let rendered = render("<script>alert(1)</script>\n\nhello");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("<script"));
        assert!(!html.contains("alert"));
        assert!(html.contains("hello"));
    }

    #[test]
    fn onclick_handlers_are_stripped() {
        let rendered = render("<p onclick=\"evil()\">hi</p>");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("onclick"));
        assert!(html.contains("hi"));
    }

    #[test]
    fn a_paragraph_carries_data_sourcepos() {
        let rendered = render("hello world");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("data-sourcepos="), "{html}");
    }

    #[test]
    fn a_task_list_keeps_checked_and_disabled() {
        let rendered = render("- [x] done\n- [ ] not done");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("type=\"checkbox\""));
        assert!(html.contains("checked"));
        assert!(html.contains("disabled"));
    }

    #[test]
    fn a_table_renders() {
        let rendered = render("| a | b |\n| - | - |\n| 1 | 2 |\n");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("<table"));
        assert!(html.contains("<th"));
        assert!(html.contains("<td"));
    }

    #[test]
    fn a_bare_url_autolinks() {
        let rendered = render("see https://example.com/x for more");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("<a "));
        assert!(html.contains("href=\"https://example.com/x\""));
    }

    #[test]
    fn a_javascript_href_is_dropped() {
        let rendered = render("[click me](javascript:alert(1))");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("javascript:"));
    }

    #[test]
    fn an_https_image_is_kept() {
        let rendered = render("![alt](https://example.com/x.png)");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("src=\"https://example.com/x.png\""));
    }

    #[test]
    fn an_http_image_is_kept_too() {
        // GitHub itself doesn't upgrade/restrict images to https-only —
        // see `sanitizer`'s own doc comment.
        let rendered = render("![alt](http://example.com/x.png)");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("src=\"http://example.com/x.png\""));
    }

    #[test]
    fn a_data_uri_image_is_dropped() {
        let rendered = render("![alt](data:image/png;base64,AAAA)");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("data:image"));
    }

    #[test]
    fn strikethrough_renders_as_del() {
        let rendered = render("~~gone~~");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("<del"), "{html}");
        assert!(html.contains(">gone</del>"), "{html}");
    }

    #[test]
    fn details_and_summary_survive() {
        let rendered = render("<details><summary>More</summary>\n\nhidden text\n\n</details>");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("<details>"));
        assert!(html.contains("<summary>"));
        assert!(html.contains("hidden text"));
    }

    #[test]
    fn smart_quotes_are_not_applied() {
        // `parse.smart = false`: a straight quote must stay a straight
        // quote, not become a curly one — this is a reviewer's or gopls'
        // own text, not prose serpiff should "improve".
        let rendered = render("it's \"quoted\"");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("it's"));
        assert!(html.contains("&quot;quoted&quot;") || html.contains("\"quoted\""));
    }

    #[test]
    fn footnotes_are_not_rendered_as_footnotes() {
        // Footnotes are deliberately NOT enabled (see `comrak_options`'s
        // doc). Without the extension, `[^1]: a note` is not a footnote
        // definition — and not a link reference definition either, since
        // `a note` (a space, no angle brackets) is not a valid link
        // destination — so both lines come out as literal paragraph text:
        // no footnote markup, no link at all.
        let rendered = render("See[^1] this.\n\n[^1]: a note");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("footnote"), "{html}");
        assert!(!html.contains("href"), "{html}");
        assert!(html.contains("[^1]: a note"), "{html}");
    }

    #[test]
    fn front_matter_is_stripped_not_rendered_as_a_heading() {
        // Without `front_matter_delimiter`, the closing `---` here would
        // be read as a setext heading underline for the paragraph right
        // above it (`title: x`), rendering a bogus `<h2>title: x</h2>` —
        // see `comrak_options`'s own doc comment. With it on, the whole
        // `---`/`---` block is opaque front matter and renders as nothing
        // at all; the real body still renders normally right after it.
        let rendered = render("---\ntitle: x\n---\n\nBody text.\n");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("<h"), "must not become a heading: {html}");
        assert!(!html.contains("title: x"), "{html}");
        assert!(html.contains("Body text."), "{html}");
    }

    #[test]
    fn an_unknown_url_scheme_link_is_dropped() {
        let rendered = render("[call](tel:+15555550100)");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("tel:"));
    }

    #[test]
    fn a_relative_link_resolves_against_github() {
        let rendered = render("[docs](/noi/serpiff/blob/main/README.md)");
        let html = html_segments(&rendered).join("");
        assert!(
            html.contains(r#"href="https://github.com/noi/serpiff/blob/main/README.md""#),
            "{html}"
        );
    }

    #[test]
    fn a_fragment_only_link_resolves_against_github_too() {
        let rendered = render("[jump](#a)");
        let html = html_segments(&rendered).join("");
        assert!(html.contains(r#"href="https://github.com/#a""#), "{html}");
    }

    #[test]
    fn a_protocol_relative_link_becomes_an_ordinary_https_link() {
        let rendered = render("[other](//other.example/x)");
        let html = html_segments(&rendered).join("");
        assert!(html.contains(r#"href="https://other.example/x""#), "{html}");
    }

    #[test]
    fn nothing_resolves_against_the_app_itself() {
        // Whatever the base, a relative `src`/`href` must never come out
        // pointing at serpiff's own origin (a `/api/...` GET from the
        // viewer's browser, say).
        let rendered = render("[api](/api/sessions) ![x](/api/x)");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains(r#"="/api"#), "{html}");
        assert!(html.contains("https://github.com/api/sessions"), "{html}");
    }

    #[test]
    fn an_input_with_a_non_checkbox_type_keeps_the_element_but_drops_type() {
        // No Markdown construct produces this on its own — this is
        // `render.r#unsafe = true` raw HTML written directly into a comment
        // (or a hover doc, in principle). ammonia has no "drop the whole
        // element" rule keyed on one attribute's value failing, so the
        // `<input>` survives with `type` stripped; the CSS-level defense
        // (`Markdown.module.css`'s `input:not([type='checkbox' i])`) is
        // what actually hides it client-side.
        let rendered = render("<input type=\"text\" value=\"x\">");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("<input"), "{html}");
        assert!(!html.contains("type="), "{html}");
    }

    #[test]
    fn a_checkbox_input_keeps_its_type() {
        let rendered = render("<input type=\"checkbox\" checked disabled>");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("type=\"checkbox\""), "{html}");
    }

    #[test]
    fn a_language_class_on_code_survives() {
        // A fence NESTED inside a blockquote — comrak renders it as a
        // plain `<pre><code class="language-go">` inside the surrounding
        // HTML segment (see `render`'s own doc: only a TOP-LEVEL fence
        // becomes its own `Code` segment).
        let rendered = render("> ```go\n> func F()\n> ```");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("class=\"language-go\""), "{html}");
    }

    #[test]
    fn an_arbitrary_class_on_code_is_dropped() {
        let rendered = render("<code class=\"evil-payload\">x</code>");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("class"), "{html}");
        assert!(html.contains("<code>x</code>"), "{html}");
    }

    #[test]
    fn a_details_block_keeps_its_open_attribute() {
        let rendered = render("<details open><summary>s</summary>\n\nbody\n\n</details>");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("<details open"), "{html}");
    }

    // -- Issue #109 follow-up: `align` (PR #16's README, `<p align="center">`
    // around the logo — GitHub centers it, serpiff used to strip `align`
    // entirely and leave it flush left). -----------------------------------

    #[test]
    fn a_p_with_a_centered_align_keeps_it() {
        let rendered = render("<p align=\"center\">x</p>");
        let html = html_segments(&rendered).join("");
        assert!(html.contains("<p align=\"center\">"), "{html}");
    }

    #[test]
    fn align_is_kept_case_insensitively_and_on_every_documented_element() {
        let rendered = render(concat!(
            "<div align=\"Right\">x</div>\n\n",
            "<h1 align=\"CENTER\">x</h1>\n\n",
            "<table><tr align=\"left\"><td align=\"middle\">x</td>",
            "<th align=\"TOP\">x</th></tr></table>\n\n",
            "<img src=\"https://example.com/x.png\" align=\"bottom\">\n",
        ));
        let html = html_segments(&rendered).join("");
        assert!(html.contains("align=\"Right\""), "{html}");
        assert!(html.contains("align=\"CENTER\""), "{html}");
        assert!(html.contains("align=\"left\""), "{html}");
        assert!(html.contains("align=\"middle\""), "{html}");
        assert!(html.contains("align=\"TOP\""), "{html}");
        assert!(html.contains("align=\"bottom\""), "{html}");
    }

    #[test]
    fn an_unrecognized_align_value_is_dropped() {
        let rendered = render("<p align=\"javascript:x\">x</p><div align=\"foo\">y</div>");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("align="), "{html}");
    }

    #[test]
    fn top_middle_bottom_align_is_dropped_where_it_is_not_meaningful() {
        // `top`/`middle`/`bottom` only mean something as `align` on
        // `img`/`td`/`th` (`vertical-align`) — everywhere else (a `p`, say)
        // it isn't a real keyword, same as any other unrecognized value.
        let rendered = render("<p align=\"middle\">x</p>");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("align="), "{html}");
    }

    // -- render_blocks (M4 "Markdown" k3) -----------------------------

    #[test]
    fn render_blocks_is_one_block_per_top_level_node() {
        // Two paragraphs that `render` would merge into ONE `Segment::Html`
        // (`heading_and_paragraph_become_one_html_segment`, above) come out
        // as TWO separate `Block`s here, each with its own range.
        let blocks = render_blocks_at_root("# Title\n\nSome text.");
        assert_eq!(blocks.len(), 2);
        let Block::Html {
            html,
            start_line,
            end_line,
            units,
        } = &blocks[0]
        else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        assert!(html.contains("<h1"));
        assert!(html.contains("Title"));
        assert_eq!((*start_line, *end_line), (1, 1));
        // A heading is "anything else" — one Unit, the block's own range.
        assert_eq!(
            units,
            &[Unit {
                start_line: 1,
                end_line: 1
            }]
        );
        let Block::Html {
            html,
            start_line,
            end_line,
            units,
        } = &blocks[1]
        else {
            panic!("expected an Html block: {:?}", blocks[1]);
        };
        assert!(html.contains("<p"));
        assert!(html.contains("Some text."));
        assert_eq!((*start_line, *end_line), (3, 3));
        assert_eq!(
            units,
            &[Unit {
                start_line: 3,
                end_line: 3
            }]
        );
    }

    #[test]
    fn render_blocks_pulls_out_a_top_level_fence_with_its_own_range() {
        let blocks = render_blocks_at_root("before\n\n```go\ncode\n```\n\nafter");
        assert_eq!(blocks.len(), 3);
        assert!(matches!(blocks[0], Block::Html { .. }));
        assert_eq!(
            blocks[1],
            Block::Code {
                lang: Some("go".to_string()),
                text: "code".to_string(),
                start_line: 3,
                end_line: 5,
                first_line: 4,
                units: vec![Unit {
                    start_line: 4,
                    end_line: 4
                }],
            }
        );
        assert!(matches!(blocks[2], Block::Html { .. }));
    }

    #[test]
    fn render_blocks_renders_a_table_as_its_own_block() {
        let blocks = render_blocks_at_root("before\n\n| a | b |\n| - | - |\n| 1 | 2 |\n");
        assert_eq!(blocks.len(), 2);
        let Block::Html { html, .. } = &blocks[1] else {
            panic!("expected an Html block: {:?}", blocks[1]);
        };
        assert!(html.contains("<table"));
        assert!(html.contains("<th"));
        assert!(html.contains("<td"));
    }

    #[test]
    fn render_blocks_renders_a_list_as_one_block_with_its_full_range() {
        let blocks = render_blocks_at_root("intro\n\n- one\n- two\n- three\n");
        assert_eq!(blocks.len(), 2);
        let Block::Html {
            html,
            start_line,
            end_line,
            units,
        } = &blocks[1]
        else {
            panic!("expected an Html block: {:?}", blocks[1]);
        };
        assert!(html.contains("<ul"));
        assert!(html.contains("one"));
        assert!(html.contains("three"));
        assert_eq!((*start_line, *end_line), (3, 5));
        assert_eq!(
            units,
            &[
                Unit {
                    start_line: 3,
                    end_line: 3
                },
                Unit {
                    start_line: 4,
                    end_line: 4
                },
                Unit {
                    start_line: 5,
                    end_line: 5
                },
            ]
        );
    }

    // -- Lone `\r` (#519, docs/design.md §19 "単独の CR") -------------

    fn lines_of(b: &Block) -> (u32, u32, Vec<(u32, u32)>) {
        let units = match b {
            Block::Html { units, .. } | Block::Code { units, .. } => units,
        };
        (
            b.start_line(),
            b.end_line(),
            units.iter().map(|u| (u.start_line, u.end_line)).collect(),
        )
    }

    fn html_of(b: &Block) -> &str {
        match b {
            Block::Html { html, .. } => html,
            Block::Code { .. } => panic!("expected an Html block: {b:?}"),
        }
    }

    #[test]
    fn a_file_that_is_one_lf_line_is_one_block_and_one_unit() {
        let blocks = render_blocks_at_root("# T\rpara\r- a\r- b\n");
        assert_eq!(blocks.len(), 1);
        assert_eq!(lines_of(&blocks[0]), (1, 1, vec![(1, 1)]));
        let html = html_of(&blocks[0]);
        assert!(html.starts_with("<div>") && html.ends_with("</div>"));
        assert!(html.contains("<h1") && html.contains("<p") && html.contains("<ul"));
    }

    #[test]
    fn headings_on_one_lf_line_merge_into_one_block() {
        let blocks = render_blocks_at_root("a\n# A\r## B\n");
        assert_eq!(blocks.len(), 2);
        assert_eq!(lines_of(&blocks[0]), (1, 1, vec![(1, 1)]));
        assert_eq!(lines_of(&blocks[1]), (2, 2, vec![(2, 2)]));
        let html = html_of(&blocks[1]);
        assert!(html.contains("<h1") && html.contains("<h2"));
    }

    #[test]
    fn a_fence_merged_with_its_neighbours_is_drawn_as_pre_code() {
        let blocks = render_blocks_at_root("p\r```\rc\r```\n");
        assert_eq!(blocks.len(), 1);
        assert_eq!(lines_of(&blocks[0]), (1, 1, vec![(1, 1)]));
        let html = html_of(&blocks[0]);
        assert!(html.starts_with("<div>") && html.ends_with("</div>"));
        assert!(html.contains("<pre") && html.contains("<code>c\n</code>"));

        let blocks = render_blocks_at_root("```\ra\rb\r```\rx\n");
        assert_eq!(blocks.len(), 1);
        assert_eq!(lines_of(&blocks[0]), (1, 1, vec![(1, 1)]));
        assert!(html_of(&blocks[0]).contains("<p"));
    }

    #[test]
    fn a_fence_opened_by_a_lone_cr_has_its_first_line_on_the_opening_lf_line() {
        // LF lines: 1 `x`, 2 "```\ra", 3 `b`, 4 "```". comrak sees the
        // fence on line 2 and `a` on line 3, but `a` is on LF line 2.
        let blocks = render_blocks_at_root("x\n```\ra\nb\n```\n");
        assert_eq!(blocks.len(), 2);
        let Block::Code {
            start_line,
            end_line,
            first_line,
            units,
            text,
            ..
        } = &blocks[1]
        else {
            panic!("expected a Code block: {:?}", blocks[1]);
        };
        assert_eq!(text, "a\nb");
        assert_eq!((*start_line, *end_line, *first_line), (2, 4, 2));
        assert_eq!(
            units.iter().map(|u| u.start_line).collect::<Vec<_>>(),
            vec![2, 3]
        );
    }

    #[test]
    fn list_items_on_one_lf_line_are_one_unit() {
        let blocks = render_blocks_at_root("- a\r- b\n- c\n");
        assert_eq!(blocks.len(), 1);
        assert_eq!(lines_of(&blocks[0]), (1, 2, vec![(1, 1), (2, 2)]));
    }

    #[test]
    fn table_rows_on_one_lf_line_are_one_unit() {
        let blocks = render_blocks_at_root("| a |\r|---|\r| b |\n| c |\n");
        assert_eq!(blocks.len(), 1);
        assert_eq!(lines_of(&blocks[0]), (1, 2, vec![(1, 1), (2, 2)]));
    }

    #[test]
    fn data_sourcepos_uses_lf_lines() {
        let blocks = render_blocks_at_root("- a\r- b\n- c\n");
        let html = html_of(&blocks[0]);
        assert!(html.contains("<li data-sourcepos=\"1:1-1:3\">a</li>"));
        assert!(html.contains("<li data-sourcepos=\"1:1-1:3\">b</li>"));
        assert!(html.contains("<li data-sourcepos=\"2:1-2:3\">c</li>"));
    }

    #[test]
    fn a_lone_cr_in_the_front_matter_does_not_shift_lines() {
        let blocks = render_blocks_at_root("---\ntitle: a\rb\n---\n# H\r## I\n\n- a\n- b\n");
        assert_eq!(blocks.len(), 3);
        assert_eq!(blocks[0].start_line(), 1);
        assert_eq!(blocks[0].end_line(), 3);
        assert_eq!(lines_of(&blocks[1]), (4, 4, vec![(4, 4)]));
        assert_eq!(lines_of(&blocks[2]), (6, 7, vec![(6, 6), (7, 7)]));
    }

    #[test]
    fn lf_only_files_keep_their_units() {
        // Not normalized: an LF-only file has no lone CR.
        let blocks = render_blocks_at_root("- - a\n");
        assert_eq!(lines_of(&blocks[0]), (1, 1, vec![(1, 1), (1, 1)]));
    }

    #[test]
    fn normalize_units_merges_shared_starts_and_overlaps_but_keeps_containment() {
        let u = |s, e| Unit {
            start_line: s,
            end_line: e,
        };
        assert_eq!(
            normalize_units(vec![u(1, 1), u(1, 1), u(2, 2)]),
            [u(1, 1), u(2, 2)]
        );
        // Partial overlap: union.
        assert_eq!(normalize_units(vec![u(1, 2), u(2, 3)]), [u(1, 3)]);
        // Chain: 1-2, 2-3, 3-4 all collapse.
        assert_eq!(normalize_units(vec![u(1, 2), u(2, 3), u(3, 4)]), [u(1, 4)]);
        // A widened inner unit widens the ones below it too (here 2-3 and
        // 3-6 overlap, then 1-5 overlaps the result).
        assert_eq!(normalize_units(vec![u(1, 5), u(2, 3), u(3, 6)]), [u(1, 6)]);
        // Same start line: union, whichever is first.
        assert_eq!(normalize_units(vec![u(1, 3), u(1, 1)]), [u(1, 3)]);
        assert_eq!(normalize_units(vec![u(1, 1), u(1, 3)]), [u(1, 3)]);
        // True containment (different start lines) stays.
        assert_eq!(normalize_units(vec![u(1, 3), u(2, 2)]), [u(1, 3), u(2, 2)]);
    }

    #[test]
    fn a_sibling_item_with_a_continuation_does_not_nest_under_the_previous_one() {
        let blocks = render_blocks_at_root("- a\r- b\n  c\n- d\n");
        assert_eq!(lines_of(&blocks[0]), (1, 3, vec![(1, 2), (3, 3)]));
    }

    #[test]
    fn a_parent_and_child_item_starting_on_one_lf_line_merge() {
        let blocks = render_blocks_at_root("- a\r  - b\n\n  c\n");
        assert_eq!(lines_of(&blocks[0]), (1, 3, vec![(1, 3)]));
    }

    #[test]
    fn normalizing_many_units_is_not_quadratic() {
        let mut src = String::new();
        for i in 0..4000 {
            src.push_str(&format!("- s{i}\n"));
        }
        for i in 0..4000 {
            src.push_str(&format!("- x{i}\r- y{i}\n"));
        }
        let blocks = render_blocks_at_root(&src);
        let (start, end, units) = lines_of(&blocks[0]);
        assert_eq!((start, end), (1, 8000));
        assert_eq!(units.len(), 8000);
    }

    #[test]
    fn a_raw_html_member_cannot_break_the_merge_wrapper() {
        let blocks = render_blocks_at_root("<div>\r\r<script>alert(1)</script>\rp\n");
        assert_eq!(blocks.len(), 1);
        let html = html_of(&blocks[0]);
        assert!(html.starts_with("<div>") && html.ends_with("</div>"));
        assert!(!html.contains("script") && !html.contains("alert"));
        assert!(html.contains("<p"));
    }

    #[test]
    fn a_chain_of_merges_spans_several_lf_lines() {
        let blocks = render_blocks_at_root("a\r```\nx\n```\rb\n\nc\n");
        assert_eq!(blocks.len(), 2);
        assert_eq!(lines_of(&blocks[0]), (1, 3, vec![(1, 3)]));
        assert_eq!(lines_of(&blocks[1]), (5, 5, vec![(5, 5)]));
    }

    #[test]
    fn an_indented_code_block_after_a_lone_cr_has_its_first_line_mapped() {
        let blocks = render_blocks_at_root("x\n\n    a\r    b\n");
        let Block::Code {
            first_line, units, ..
        } = blocks.last().unwrap()
        else {
            panic!("expected a Code block: {blocks:?}");
        };
        assert_eq!(*first_line, 3);
        assert_eq!(units.iter().map(|u| u.start_line).collect::<Vec<_>>(), [3]);
    }

    #[test]
    fn an_empty_fence_ended_by_a_lone_cr_does_not_panic() {
        let blocks = render_blocks_at_root("x\n```\r");
        assert!(!blocks.is_empty());
        let blocks = render_blocks_at_root("```\n");
        let Block::Code { first_line, .. } = &blocks[0] else {
            panic!("expected a Code block: {blocks:?}");
        };
        assert_eq!(*first_line, 2);
    }

    // -- Unit (M4 "Markdown" k3 stage b, #37) --------------------------

    #[test]
    fn a_fenced_code_block_has_one_unit_per_content_line() {
        let blocks = render_blocks_at_root("```go\nfirst\nsecond\nthird\n```\n");
        let Block::Code {
            first_line, units, ..
        } = &blocks[0]
        else {
            panic!("expected a Code block: {:?}", blocks[0]);
        };
        // Line 1 is the opening fence itself — content starts at line 2.
        assert_eq!(*first_line, 2);
        assert_eq!(
            units,
            &[
                Unit {
                    start_line: 2,
                    end_line: 2
                },
                Unit {
                    start_line: 3,
                    end_line: 3
                },
                Unit {
                    start_line: 4,
                    end_line: 4
                },
            ]
        );
    }

    #[test]
    fn an_unclosed_fence_still_gets_one_unit_per_content_line() {
        // No closing fence at all — comrak still parses the rest of the
        // document as the code block's content, up to EOF.
        let blocks = render_blocks_at_root("```go\none\ntwo\n");
        let Block::Code {
            first_line, units, ..
        } = &blocks[0]
        else {
            panic!("expected a Code block: {:?}", blocks[0]);
        };
        assert_eq!(*first_line, 2);
        assert_eq!(
            units,
            &[
                Unit {
                    start_line: 2,
                    end_line: 2
                },
                Unit {
                    start_line: 3,
                    end_line: 3
                },
            ]
        );
    }

    #[test]
    fn an_empty_fenced_code_block_has_zero_units() {
        let blocks = render_blocks_at_root("```go\n```\n");
        let Block::Code {
            first_line, units, ..
        } = &blocks[0]
        else {
            panic!("expected a Code block: {:?}", blocks[0]);
        };
        // Still points at where a first content line WOULD start.
        assert_eq!(*first_line, 2);
        assert!(units.is_empty(), "{units:?}");
    }

    #[test]
    fn an_indented_code_block_has_no_marker_line_offset() {
        let blocks = render_blocks_at_root("    first\n    second\n");
        let Block::Code {
            first_line,
            units,
            start_line,
            ..
        } = &blocks[0]
        else {
            panic!("expected a Code block: {:?}", blocks[0]);
        };
        // No fence line to skip — the block's own start IS the first
        // content line.
        assert_eq!(*first_line, *start_line);
        assert_eq!(
            units,
            &[
                Unit {
                    start_line: 1,
                    end_line: 1
                },
                Unit {
                    start_line: 2,
                    end_line: 2
                },
            ]
        );
    }

    #[test]
    fn a_nested_list_has_one_unit_per_item_at_any_depth() {
        let blocks = render_blocks_at_root("- one\n  - nested a\n  - nested b\n- two\n");
        let Block::Html { units, .. } = &blocks[0] else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        // Document order: "one" (lines 1-3, covers its nested children),
        // "nested a" (line 2), "nested b" (line 3), "two" (line 4).
        assert_eq!(
            units,
            &[
                Unit {
                    start_line: 1,
                    end_line: 3
                },
                Unit {
                    start_line: 2,
                    end_line: 2
                },
                Unit {
                    start_line: 3,
                    end_line: 3
                },
                Unit {
                    start_line: 4,
                    end_line: 4
                },
            ]
        );
    }

    #[test]
    fn a_task_list_gets_one_unit_per_task_item_too() {
        // comrak gives a task item a different NodeValue (`TaskItem`, not
        // `Item`) than a plain list item — `block_units` has to match both.
        let blocks = render_blocks_at_root("- [x] done\n- [ ] not done\n");
        let Block::Html { units, .. } = &blocks[0] else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        assert_eq!(
            units,
            &[
                Unit {
                    start_line: 1,
                    end_line: 1
                },
                Unit {
                    start_line: 2,
                    end_line: 2
                },
            ]
        );
    }

    #[test]
    fn a_table_gets_one_unit_per_row_delimiter_excluded() {
        let blocks = render_blocks_at_root("| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n");
        let Block::Html { units, .. } = &blocks[0] else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        // Header row (line 1) + 2 body rows (lines 3, 4) — the delimiter
        // row (line 2) has no node of its own, so it's excluded for free.
        assert_eq!(
            units,
            &[
                Unit {
                    start_line: 1,
                    end_line: 1
                },
                Unit {
                    start_line: 3,
                    end_line: 3
                },
                Unit {
                    start_line: 4,
                    end_line: 4
                },
            ]
        );
    }

    #[test]
    fn a_paragraph_spanning_several_lines_is_one_unit() {
        let blocks = render_blocks_at_root("line one\nline two\nline three\n");
        let Block::Html {
            start_line,
            end_line,
            units,
            ..
        } = &blocks[0]
        else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        assert_eq!((*start_line, *end_line), (1, 3));
        assert_eq!(
            units,
            &[Unit {
                start_line: 1,
                end_line: 3
            }]
        );
    }

    #[test]
    fn a_blockquote_is_one_unit_whole_even_with_several_paragraphs() {
        let blocks = render_blocks_at_root("> first paragraph\n>\n> second paragraph\n");
        let Block::Html {
            start_line,
            end_line,
            units,
            ..
        } = &blocks[0]
        else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        assert_eq!((*start_line, *end_line), (1, 3));
        assert_eq!(
            units,
            &[Unit {
                start_line: 1,
                end_line: 3
            }]
        );
    }

    // -- Unit review fixes (#37 stage b, comrak 0.55 confirmed) --------

    #[test]
    fn a_list_item_before_a_fence_does_not_absorb_the_blank_line_between() {
        // comrak's own `sourcepos` on the (sole) item runs onto the blank
        // line 2 here, since the list is followed by a fence rather than
        // another paragraph — `item_end_line` trims it back to the item's
        // real content (line 1), matching the block's own range.
        let blocks = render_blocks_at_root("- a\n\n```\nx\n```\n");
        let Block::Html {
            start_line,
            end_line,
            units,
            ..
        } = &blocks[0]
        else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        assert_eq!((*start_line, *end_line), (1, 1));
        assert_eq!(
            units,
            &[Unit {
                start_line: 1,
                end_line: 1
            }]
        );
    }

    #[test]
    fn several_blank_lines_before_a_fence_are_all_trimmed() {
        let blocks = render_blocks_at_root("- a\n\n\n\n```\nx\n```\n");
        let Block::Html { units, .. } = &blocks[0] else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        assert_eq!(
            units,
            &[Unit {
                start_line: 1,
                end_line: 1
            }]
        );
    }

    #[test]
    fn a_task_item_before_a_fence_is_trimmed_too() {
        let blocks = render_blocks_at_root("- [ ] a\n\n```\nx\n```\n");
        let Block::Html { units, .. } = &blocks[0] else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        assert_eq!(
            units,
            &[Unit {
                start_line: 1,
                end_line: 1
            }]
        );
    }

    #[test]
    fn a_parent_item_before_a_fence_is_trimmed_but_still_covers_its_nested_item() {
        let blocks = render_blocks_at_root("- a\n  - b\n\n```\nx\n```\n");
        let Block::Html { units, .. } = &blocks[0] else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        assert_eq!(
            units,
            &[
                Unit {
                    start_line: 1,
                    end_line: 2
                },
                Unit {
                    start_line: 2,
                    end_line: 2
                },
            ]
        );
    }

    #[test]
    fn a_nested_blockquote_before_a_heading_is_trimmed() {
        let blocks = render_blocks_at_root("- a\n  > q\n\n# h\n");
        let Block::Html { units, .. } = &blocks[0] else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        assert_eq!(
            units,
            &[Unit {
                start_line: 1,
                end_line: 2
            }]
        );
    }

    #[test]
    fn a_parent_item_still_legitimately_spans_a_lazy_continuation_paragraph() {
        // NOT a trailing-blank-line artifact: "more" is real content of
        // the TOP item (a second paragraph, after a blank-line gap, still
        // indented under it) — the item's Unit must keep covering it.
        let blocks = render_blocks_at_root("- a\n  - b\n\n\n  more\n");
        let Block::Html { units, .. } = &blocks[0] else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        assert_eq!(
            units,
            &[
                Unit {
                    start_line: 1,
                    end_line: 5
                },
                Unit {
                    start_line: 2,
                    end_line: 2
                },
            ]
        );
    }

    #[test]
    fn an_empty_list_item_falls_back_to_its_own_start_line() {
        let blocks = render_blocks_at_root("-\n");
        let Block::Html { units, .. } = &blocks[0] else {
            panic!("expected an Html block: {:?}", blocks[0]);
        };
        assert_eq!(
            units,
            &[Unit {
                start_line: 1,
                end_line: 1
            }]
        );
    }

    #[test]
    fn a_fenced_block_with_a_blank_last_content_line_gets_a_unit_for_it() {
        let blocks = render_blocks_at_root("```\na\n\n```\n");
        let Block::Code { text, units, .. } = &blocks[0] else {
            panic!("expected a Code block: {:?}", blocks[0]);
        };
        assert_eq!(
            units,
            &[
                Unit {
                    start_line: 2,
                    end_line: 2
                },
                Unit {
                    start_line: 3,
                    end_line: 3
                },
            ]
        );
        // The web side numbers rows by splitting `text` on `\n` — must
        // stay in lockstep with `units.len()`, including the blank final
        // row (`text` keeps it: `"a\n"`, not `"a"`).
        assert_eq!(text, "a\n");
        assert_eq!(text.split('\n').count(), units.len());
    }

    #[test]
    fn a_fenced_block_that_is_only_a_blank_line_still_gets_one_unit() {
        let blocks = render_blocks_at_root("```\n\n```\n");
        let Block::Code { text, units, .. } = &blocks[0] else {
            panic!("expected a Code block: {:?}", blocks[0]);
        };
        assert_eq!(
            units,
            &[Unit {
                start_line: 2,
                end_line: 2
            }]
        );
        assert_eq!(text, "");
        // The empty-`text`/`units.len() == 1` mismatch other cases would
        // hit doesn't apply here: `text.split('\n').count()` is 1 for `""`
        // too, so it still agrees.
        assert_eq!(text.split('\n').count(), units.len());
    }

    #[test]
    fn crlf_source_does_not_leave_a_trailing_cr_in_code_text() {
        let blocks = render_blocks_at_root("```\r\na\r\nb\r\n```\r\n");
        let Block::Code { text, units, .. } = &blocks[0] else {
            panic!("expected a Code block: {:?}", blocks[0]);
        };
        assert!(!text.ends_with('\r'), "{text:?}");
        assert_eq!(text, "a\r\nb");
        assert_eq!(text.split('\n').count(), units.len());
    }

    #[test]
    fn units_len_matches_the_number_of_rows_text_splits_into() {
        // General consistency check beyond the blank-line edge cases above
        // — the web side numbers a code block's rendered rows by
        // `text.split('\n')`, so it must always agree with `units.len()`
        // whenever there's at least one unit (an entirely empty block, 0
        // units, is the one legitimate exception — see
        // `a_fenced_block_that_is_only_a_blank_line_still_gets_one_unit`'s
        // doc comment on the empty-`literal` case).
        for markdown in [
            "```go\nfunc F()\n```\n",
            "```\n```\n",
            "```\na\nb\nc\n```\n",
            "    indented\n    two lines\n",
        ] {
            let blocks = render_blocks_at_root(markdown);
            let Block::Code { text, units, .. } = &blocks[0] else {
                panic!("expected a Code block: {:?}", blocks[0]);
            };
            if !units.is_empty() {
                assert_eq!(
                    text.split('\n').count(),
                    units.len(),
                    "{markdown:?} -> {text:?}"
                );
            }
        }
    }

    // -- Issue #109: relative URLs inside a rendered FILE --------------

    /// The sole non-code `Html` block's sanitized HTML, rendered with
    /// [`sanitizer_for_file`] as `file_path` itself would be — the
    /// integration-level counterpart to the `resolve_file_url`/
    /// `resolve_repo_path` unit tests below (this exercises the whole
    /// `render_blocks` → ammonia path, including tag/attribute
    /// allow-listing, not just the resolver in isolation).
    fn file_html(markdown: &str, file_path: &str) -> String {
        let blocks = render_blocks(markdown, file_path);
        let Block::Html { html, .. } = &blocks[0] else {
            panic!("expected an Html block: {blocks:?}");
        };
        html.clone()
    }

    #[test]
    fn a_relative_image_resolves_to_the_repo_sentinel_under_the_files_own_directory() {
        // `docs/guide.md` referencing `images/a.png` resolves against
        // `docs/` (the file's own directory), landing on `docs/images/a.png`
        // — NOT `images/a.png` (which would be wrong: that's relative to
        // the repo root, not the file).
        let html = file_html("![alt](images/a.png)", "docs/guide.md");
        assert!(
            html.contains(r#"src="https://repo.serpiff.invalid/docs/images/a.png""#),
            "{html}"
        );
    }

    #[test]
    fn a_top_level_files_relative_image_resolves_against_the_repo_root() {
        // `README.md` has no directory of its own (`rsplit_once('/')` finds
        // no `/`) — a relative reference resolves straight against the repo
        // root.
        let html = file_html("![alt](docs/images/a.gif)", "README.md");
        assert!(
            html.contains(r#"src="https://repo.serpiff.invalid/docs/images/a.gif""#),
            "{html}"
        );
    }

    #[test]
    fn a_leading_slash_means_the_repo_root_even_from_a_nested_file() {
        let html = file_html("![alt](/docs/images/a.png)", "sub/dir/file.md");
        assert!(
            html.contains(r#"src="https://repo.serpiff.invalid/docs/images/a.png""#),
            "{html}"
        );
    }

    #[test]
    fn dot_dot_walks_up_the_files_own_directory() {
        let html = file_html("![alt](../images/a.png)", "docs/guide/usage.md");
        // `docs/guide/` minus one level is `docs/`, then `images/a.png`.
        assert!(
            html.contains(r#"src="https://repo.serpiff.invalid/docs/images/a.png""#),
            "{html}"
        );
    }

    #[test]
    fn escaping_the_repo_root_shows_the_outside_sentinel_not_the_original_path() {
        // `docs/x.md` has ONE directory level (`docs`) — two `..` walks
        // past the repo root entirely (Issue #109 b3: "a path outside the
        // repository isn't read").
        let html = file_html("![alt](../../secret.png)", "docs/x.md");
        assert!(
            html.contains(r#"src="https://outside.serpiff.invalid/""#),
            "{html}"
        );
        // The original path must not leak into the sanitized HTML at all.
        assert!(!html.contains("secret.png"), "{html}");
    }

    #[test]
    fn percent_encoded_spaces_decode_before_resolution_and_re_encode_after() {
        let html = file_html("![alt](docs/a%20b.png)", "README.md");
        assert!(
            html.contains(r#"src="https://repo.serpiff.invalid/docs/a%20b.png""#),
            "{html}"
        );
    }

    #[test]
    fn a_query_on_a_relative_image_is_stripped_but_a_fragment_is_kept_in_the_sentinel() {
        // `?query` never means anything once the path is turned into a blob
        // request. `#fragment` IS kept in the sentinel now (review n2) —
        // the SERVER doesn't know whether this is an `<img>` or an `<a>`,
        // so it always carries it through; the WEB side re-appends it to
        // the blob URL for an image (#188, e.g. `#gh-dark-mode-only`) and to
        // the GitHub URL for a link.
        let html = file_html("![alt](docs/a.png?raw=1#x)", "README.md");
        assert!(
            html.contains(r#"src="https://repo.serpiff.invalid/docs/a.png#x""#),
            "{html}"
        );
        assert!(!html.contains("raw=1"), "{html}");
    }

    #[test]
    fn a_fragment_only_link_in_a_file_is_left_alone() {
        let html = file_html("[jump](#section)", "README.md");
        assert!(html.contains(r##"href="#section""##), "{html}");
    }

    #[test]
    fn a_protocol_relative_url_in_a_file_becomes_https() {
        let html = file_html("![alt](//example.com/x.png)", "README.md");
        assert!(
            html.contains(r#"src="https://example.com/x.png""#),
            "{html}"
        );
    }

    #[test]
    fn a_remote_https_image_in_a_file_is_kept_unchanged() {
        // Issue #109 b3: a remote image is still shown, same as `render`.
        let html = file_html("![alt](https://example.com/x.png)", "README.md");
        assert!(
            html.contains(r#"src="https://example.com/x.png""#),
            "{html}"
        );
    }

    #[test]
    fn a_relative_link_in_a_file_resolves_to_the_repo_sentinel_too() {
        // `<a href>` goes through the exact same resolver as `<img src>` —
        // the web side (Issue #109 a4) is what decides whether that turns
        // into a GitHub blob link or gets unwrapped, not this module.
        let html = file_html("[usage](docs/usage.md)", "README.md");
        assert!(
            html.contains(r#"href="https://repo.serpiff.invalid/docs/usage.md""#),
            "{html}"
        );
    }

    #[test]
    fn the_picture_source_readme_pattern_resolves_both_the_img_and_the_source_srcset() {
        // The exact shape Issue #109 b2 names: a light/dark logo swap.
        let html = file_html(
            "<picture><source media=\"(prefers-color-scheme: dark)\" srcset=\"docs/images/a-dark.gif\"><img src=\"docs/images/a-light.gif\" alt=\"logo\"></picture>",
            "README.md",
        );
        assert!(html.contains("<picture>"), "{html}");
        assert!(
            html.contains(r#"media="(prefers-color-scheme: dark)""#),
            "{html}"
        );
        assert!(
            html.contains(r#"srcset="https://repo.serpiff.invalid/docs/images/a-dark.gif""#),
            "{html}"
        );
        assert!(
            html.contains(r#"src="https://repo.serpiff.invalid/docs/images/a-light.gif""#),
            "{html}"
        );
    }

    #[test]
    fn a_srcset_with_width_descriptors_keeps_them_after_resolving_each_url() {
        let html = file_html(
            "<img src=\"a.png\" srcset=\"images/small.png 480w, images/large.png 800w\">",
            "README.md",
        );
        assert!(
            html.contains(
                r#"srcset="https://repo.serpiff.invalid/images/small.png 480w, https://repo.serpiff.invalid/images/large.png 800w""#
            ),
            "{html}"
        );
    }

    #[test]
    fn a_javascript_url_in_srcset_is_dropped_in_a_file() {
        let html = file_html(
            "<img src=\"a.png\" srcset=\"javascript:alert(1) 1x, images/ok.png 2x\">",
            "README.md",
        );
        assert!(!html.contains("javascript:"), "{html}");
        assert!(
            html.contains(r#"srcset="https://repo.serpiff.invalid/images/ok.png 2x""#),
            "{html}"
        );
    }

    #[test]
    fn a_srcset_entirely_of_dropped_candidates_is_removed() {
        let html = file_html(
            "<img src=\"a.png\" srcset=\"javascript:alert(1) 1x\">",
            "README.md",
        );
        assert!(!html.contains("srcset"), "{html}");
    }

    #[test]
    fn a_javascript_url_in_srcset_is_dropped_in_a_comment_too() {
        // Same `filter_attribute`/`rewrite_srcset` path as the file-mode
        // test above, but through `render` (GitHub-base mode) — Issue #109
        // a3's own test list.
        let rendered = render(
            "<img src=\"a.png\" srcset=\"javascript:alert(1) 1x, /o/r/blob/main/b.png 2x\">",
        );
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("javascript:"), "{html}");
        assert!(
            html.contains(r#"srcset="https://github.com/o/r/blob/main/b.png 2x""#),
            "{html}"
        );
    }

    #[test]
    fn a_comment_still_resolves_relative_urls_against_github_unaffected_by_109() {
        // `render` (comments/hover) is explicitly unchanged by Issue #109 —
        // same assertion as the pre-existing
        // `a_relative_link_resolves_against_github`, kept here to pin the
        // behavior alongside the new file-mode tests above.
        let rendered = render("[docs](docs/guide.md)");
        let html = html_segments(&rendered).join("");
        assert!(
            html.contains(r#"href="https://github.com/docs/guide.md""#),
            "{html}"
        );
        assert!(!html.contains("serpiff.invalid"), "{html}");
    }

    // -- resolve_file_url / resolve_repo_path (pure, Issue #109 a2) ----

    #[test]
    fn resolve_file_url_leaves_a_fragment_only_url_unchanged() {
        assert_eq!(
            resolve_file_url("#a", "docs/guide.md"),
            Some("#a".to_string())
        );
    }

    #[test]
    fn resolve_file_url_rewrites_protocol_relative_to_https() {
        assert_eq!(
            resolve_file_url("//example.com/x", "docs/guide.md"),
            Some("https://example.com/x".to_string())
        );
    }

    #[test]
    fn resolve_file_url_resolves_a_plain_relative_path_against_the_files_directory() {
        assert_eq!(
            resolve_file_url("images/a.png", "docs/guide.md"),
            Some(format!("{REPO_SENTINEL_PREFIX}docs/images/a.png"))
        );
    }

    #[test]
    fn resolve_file_url_treats_a_leading_slash_as_the_repo_root() {
        assert_eq!(
            resolve_file_url("/a.png", "docs/deeply/nested/file.md"),
            Some(format!("{REPO_SENTINEL_PREFIX}a.png"))
        );
    }

    #[test]
    fn resolve_file_url_normalizes_dot_and_dot_dot_segments() {
        assert_eq!(
            resolve_file_url("./a/../b.png", "docs/guide.md"),
            Some(format!("{REPO_SENTINEL_PREFIX}docs/b.png"))
        );
    }

    #[test]
    fn resolve_file_url_reports_outside_once_dot_dot_passes_the_root() {
        assert_eq!(
            resolve_file_url("../../x.png", "docs/guide.md"),
            Some(OUTSIDE_SENTINEL.to_string())
        );
    }

    #[test]
    fn resolve_file_url_percent_decodes_before_resolving() {
        assert_eq!(
            resolve_file_url("a%20b.png", "README.md"),
            Some(format!("{REPO_SENTINEL_PREFIX}a%20b.png"))
        );
    }

    #[test]
    fn resolve_file_url_strips_the_query_but_keeps_the_fragment() {
        assert_eq!(
            resolve_file_url("a.png?raw=1#x", "README.md"),
            Some(format!("{REPO_SENTINEL_PREFIX}a.png#x"))
        );
    }

    #[test]
    fn resolve_file_url_keeps_a_fragment_with_no_query() {
        assert_eq!(
            resolve_file_url("docs/guide.md#usage", "README.md"),
            Some(format!("{REPO_SENTINEL_PREFIX}docs/guide.md#usage"))
        );
    }

    #[test]
    fn resolve_file_url_rejects_an_empty_segment() {
        assert_eq!(resolve_file_url("a//b.png", "README.md"), None);
    }

    #[test]
    fn resolve_file_url_rejects_a_backslash() {
        assert_eq!(resolve_file_url("a%5Cb.png", "README.md"), None);
    }

    #[test]
    fn resolve_file_url_rejects_a_control_character() {
        assert_eq!(resolve_file_url("a%0Ab.png", "README.md"), None);
    }

    // -- Review m1 (security): a forged `*.serpiff.invalid` sentinel ---

    #[test]
    fn is_serpiff_invalid_host_matches_both_sentinel_hosts_case_insensitively() {
        assert!(is_serpiff_invalid_host("https://repo.serpiff.invalid/x"));
        assert!(is_serpiff_invalid_host("https://REPO.SERPIFF.INVALID/x"));
        assert!(is_serpiff_invalid_host("https://outside.serpiff.invalid/"));
        assert!(is_serpiff_invalid_host("https://serpiff.invalid/x"));
        assert!(is_serpiff_invalid_host("//repo.serpiff.invalid/x"));
        assert!(is_serpiff_invalid_host("http://repo.serpiff.invalid/"));
    }

    #[test]
    fn is_serpiff_invalid_host_does_not_match_a_lookalike_or_a_relative_url() {
        assert!(!is_serpiff_invalid_host("https://example.com/x"));
        // Ends with "serpiff.invalid" as a SUBSTRING but not as a real
        // subdomain — the `.` right before it belongs to the attacker's
        // own label, not a dot-separator.
        assert!(!is_serpiff_invalid_host("https://notserpiff.invalid/x"));
        assert!(!is_serpiff_invalid_host(
            "https://evil.example.com/repo.serpiff.invalid"
        ));
        // Genuinely relative — never reaches this check in practice (only
        // an absolute or protocol-relative value does), but must still not
        // false-positive if it somehow did.
        assert!(!is_serpiff_invalid_host("docs/x.png"));
    }

    #[test]
    fn a_literal_forged_sentinel_img_src_is_dropped_in_a_file() {
        let html = file_html(
            "![alt](https://repo.serpiff.invalid/../../../api/sessions/1/events)",
            "README.md",
        );
        assert!(!html.contains("serpiff.invalid"), "{html}");
        assert!(!html.contains("src="), "{html}");
    }

    #[test]
    fn a_literal_forged_sentinel_href_is_dropped_in_a_file() {
        let html = file_html(
            "[text](https://repo.serpiff.invalid/../../../api/sessions/1/events)",
            "README.md",
        );
        assert!(!html.contains("serpiff.invalid"), "{html}");
        assert!(!html.contains("href="), "{html}");
    }

    #[test]
    fn a_literal_forged_sentinel_href_is_dropped_in_a_comment_too() {
        // The same forgery through `render` (GitHub-base mode) — `href`
        // resolution there is ammonia's own `RewriteWithBase`, which never
        // sees the ORIGINAL value at all; `filter_attribute` has to be the
        // one that rejects it, since it runs first.
        let rendered =
            render("[text](https://repo.serpiff.invalid/../../../api/sessions/1/events)");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("serpiff.invalid"), "{html}");
        assert!(!html.contains("href="), "{html}");
    }

    #[test]
    fn a_protocol_relative_forged_sentinel_href_is_dropped_in_a_comment() {
        // Review m1: a protocol-relative value is "relative" by ammonia's
        // own definition (no scheme), but it still names a real host —
        // `filter_attribute` has to special-case the `//` shape too, or
        // this would sail through to `url_relative`'s `RewriteWithBase`
        // unrejected.
        let rendered = render("[text](//repo.serpiff.invalid/../../../api/sessions/1/events)");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("serpiff.invalid"), "{html}");
        assert!(!html.contains("href="), "{html}");
    }

    #[test]
    fn a_percent_encoded_dot_dot_still_escapes_the_root() {
        // `%2e%2e` decodes to `..` before `resolve_repo_path` ever sees it
        // — percent-encoding the traversal segments must not bypass the
        // same walked-past-the-root detection a literal `../../` gets.
        let html = file_html("![alt](%2e%2e/%2e%2e/secret.png)", "docs/x.md");
        assert!(
            html.contains(r#"src="https://outside.serpiff.invalid/""#),
            "{html}"
        );
        assert!(!html.contains("secret.png"), "{html}");
    }

    #[test]
    fn a_percent_encoded_slash_mixed_with_literal_dot_dot_still_escapes_the_root() {
        // `..%2F` decodes to `../` — same outcome as a literal `../`.
        let html = file_html("![alt](..%2F..%2Fsecret.png)", "docs/x.md");
        assert!(
            html.contains(r#"src="https://outside.serpiff.invalid/""#),
            "{html}"
        );
    }

    #[test]
    fn a_forged_sentinel_srcset_candidate_is_dropped_in_a_file() {
        let html = file_html(
            "<img src=\"a.png\" srcset=\"https://repo.serpiff.invalid/../../../api/sessions/1/events 1x, images/ok.png 2x\">",
            "README.md",
        );
        assert!(!html.contains("api/sessions"), "{html}");
        assert!(
            html.contains(r#"srcset="https://repo.serpiff.invalid/images/ok.png 2x""#),
            "{html}"
        );
    }

    #[test]
    fn a_protocol_relative_forged_sentinel_srcset_candidate_is_dropped_in_a_file() {
        let html = file_html(
            "<img src=\"a.png\" srcset=\"//repo.serpiff.invalid/../../etc 1x\">",
            "README.md",
        );
        assert!(!html.contains("srcset"), "{html}");
    }

    #[test]
    fn a_protocol_relative_forged_sentinel_srcset_candidate_is_dropped_in_a_comment() {
        // Review m1: this specific path (comment mode, `srcset`, a
        // protocol-relative forged candidate) goes through
        // `UrlMode::Github`'s OWN `resolve` (`base.join`), never through
        // `resolve_file_url` at all — `UrlMode::resolve`'s `Github` arm has
        // to carry its own host check, not just `filter_attribute`'s.
        let rendered = render("<img src=\"a.png\" srcset=\"//repo.serpiff.invalid/../../etc 1x\">");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("srcset"), "{html}");
    }

    // -- Review n1: directory links and query-only links ----------------

    #[test]
    fn a_trailing_slash_resolves_to_a_directory_sentinel() {
        assert_eq!(
            resolve_file_url("docs/", "README.md"),
            Some(format!("{REPO_SENTINEL_PREFIX}docs/"))
        );
    }

    #[test]
    fn a_bare_root_slash_resolves_to_the_root_directory_sentinel() {
        assert_eq!(
            resolve_file_url("/", "docs/guide.md"),
            Some(REPO_SENTINEL_PREFIX.to_string())
        );
    }

    #[test]
    fn a_bare_dot_dot_at_the_end_is_also_a_directory_reference() {
        // `docs/..` names the SAME directory `..` alone would from `docs/`
        // — no trailing `/`, but still a directory, not a file.
        assert_eq!(
            resolve_file_url("sub/..", "docs/x.md"),
            Some(format!("{REPO_SENTINEL_PREFIX}docs/"))
        );
    }

    #[test]
    fn a_query_only_link_resolves_to_the_invalid_sentinel() {
        // Review n9: distinct from `OUTSIDE_SENTINEL` — see that
        // constant's own doc.
        assert_eq!(
            resolve_file_url("?tab=1", "README.md"),
            Some(INVALID_SENTINEL.to_string())
        );
    }

    #[test]
    fn an_entirely_empty_relative_url_resolves_to_the_invalid_sentinel() {
        assert_eq!(
            resolve_file_url("", "README.md"),
            Some(INVALID_SENTINEL.to_string())
        );
    }

    // -- Review n3: srcset tokenization ----------------------------------

    #[test]
    fn a_comma_inside_a_url_does_not_split_the_candidate() {
        // `a,b.png` is ONE url with a literal comma in its filename (kept
        // as one candidate, resolved as one relative path — `encode_repo_path`
        // then percent-encodes the comma like any other reserved character,
        // same as `encodeURIComponent(',')`), not two candidates `a` and
        // `b.png`.
        let html = file_html("<img src=\"x.png\" srcset=\"a,b.png 1x\">", "README.md");
        assert!(
            html.contains(r#"srcset="https://repo.serpiff.invalid/a%2Cb.png 1x""#),
            "{html}"
        );
    }

    #[test]
    fn a_data_url_with_a_comma_in_srcset_is_dropped_as_one_candidate() {
        // The `,` inside the `data:` URI's own `;base64,` must not be
        // mistaken for a candidate separator — this is still dropped (any
        // non-`http`/`https` absolute scheme is), but as ONE candidate, not
        // split into a bogus `data:image/png;base64` + `AAA 2x` pair.
        let html = file_html(
            "<img src=\"x.png\" srcset=\"data:image/png;base64,AAA 2x, images/ok.png 1x\">",
            "README.md",
        );
        assert!(!html.contains("data:"), "{html}");
        assert!(!html.contains("AAA"), "{html}");
        assert!(
            html.contains(r#"srcset="https://repo.serpiff.invalid/images/ok.png 1x""#),
            "{html}"
        );
    }

    #[test]
    fn parse_srcset_splits_multiple_plain_candidates_with_descriptors() {
        assert_eq!(
            parse_srcset("a.png 1x, b.png 2x"),
            vec![("a.png", "1x"), ("b.png", "2x")]
        );
    }

    #[test]
    fn parse_srcset_handles_a_url_with_no_descriptor() {
        assert_eq!(parse_srcset("a.png"), vec![("a.png", "")]);
    }

    #[test]
    fn parse_srcset_handles_a_url_immediately_followed_by_a_comma_and_space() {
        // A comma directly attached to the URL (no space in between) ends
        // that candidate right there, with no descriptor — the WHATWG
        // "collect non-whitespace into url, then strip trailing commas"
        // rule, exercised via the everyday `url, url` shape.
        assert_eq!(
            parse_srcset("a.png, b.png 2x"),
            vec![("a.png", ""), ("b.png", "2x")]
        );
    }

    #[test]
    fn parse_srcset_keeps_a_comma_with_no_surrounding_space_inside_the_url() {
        // Without a space after it, the comma is just another non-
        // whitespace character — "collect non-whitespace into url" reads
        // straight through it, and the result does NOT end in a comma (it
        // ends in "png"), so the trailing-comma rule above never triggers.
        // This is the same case `a_comma_inside_a_url_does_not_split_the_candidate`
        // exercises end-to-end through `rewrite_srcset`.
        assert_eq!(parse_srcset("a.png,b.png 2x"), vec![("a.png,b.png", "2x")]);
    }

    // -- Review m1' (security, re-review): non-nesting parens + the
    // descriptor allowlist ------------------------------------------------

    #[test]
    fn parse_srcset_does_not_nest_parens() {
        // The exact shape review m1' names: a depth-counting version of
        // this function sees ONE candidate here (the comma sits at depth
        // 1, "inside parens"); the corrected non-nesting version — and any
        // real browser — sees TWO, splitting right after the first `)`.
        assert_eq!(
            parse_srcset("a.png 1x((),/api/sessions/1/events 2x"),
            vec![("a.png", "1x(()"), ("/api/sessions/1/events", "2x")]
        );
    }

    #[test]
    fn is_valid_srcset_descriptor_accepts_width_height_density() {
        assert!(is_valid_srcset_descriptor(""));
        assert!(is_valid_srcset_descriptor("480w"));
        assert!(is_valid_srcset_descriptor("320h"));
        assert!(is_valid_srcset_descriptor("2x"));
        assert!(is_valid_srcset_descriptor("1.5x"));
        assert!(is_valid_srcset_descriptor(".5x"));
        assert!(is_valid_srcset_descriptor("2e1x"));
        assert!(is_valid_srcset_descriptor("2E+1x"));
        // A trailing bare `.` with no fractional digits IS a valid
        // mantissa per the given grammar (`\d+\.?\d*` allows zero digits
        // after the dot) — surprising, but exactly what was specified.
        assert!(is_valid_srcset_descriptor("1.x"));
    }

    #[test]
    fn is_valid_srcset_descriptor_rejects_more_than_two_tokens_or_w_with_x() {
        assert!(!is_valid_srcset_descriptor("1x 2x 3x"));
        assert!(!is_valid_srcset_descriptor("480w 2x"));
    }

    #[test]
    fn is_valid_srcset_descriptor_rejects_anything_with_parens_or_garbage() {
        assert!(!is_valid_srcset_descriptor("1x(()"));
        assert!(!is_valid_srcset_descriptor("1x(,)x"));
        assert!(!is_valid_srcset_descriptor("()"));
        assert!(!is_valid_srcset_descriptor("x"));
        assert!(!is_valid_srcset_descriptor("-1x"));
        assert!(!is_valid_srcset_descriptor("1xx"));
    }

    /// The three exact regression cases review m1' names, verified against
    /// `render_blocks` (a file). Each drops the FIRST candidate for its
    /// invalid descriptor (the parens-smuggled text never matches the
    /// allowlist even once boundaries are correctly identified) and either
    /// keeps a SAFELY resolved second candidate or drops it too — the
    /// second candidate's raw URL never survives unresolved in the output
    /// either way, which is the actual property under test (a depth-
    /// counting parser would have hidden it inside an opaque, never-
    /// resolved "descriptor" instead).
    #[test]
    fn m1_prime_case_parens_smuggled_api_path_is_never_left_unresolved_in_a_file() {
        let html = file_html(
            "<img src=\"a.png\" srcset=\"a.png 1x((),/api/sessions/1/events 2x\">",
            "README.md",
        );
        assert!(!html.contains("1x(("), "{html}");
        assert!(!html.contains("\"/api/sessions"), "{html}");
        assert!(
            html.contains(r#"srcset="https://repo.serpiff.invalid/api/sessions/1/events 2x""#),
            "{html}"
        );
    }

    #[test]
    fn m1_prime_case_comma_paren_smuggled_path_is_never_left_unresolved_in_a_file() {
        let html = file_html(
            "<img src=\"a.png\" srcset=\"a.png 1x(,)x,/api/x 2x\">",
            "README.md",
        );
        assert!(!html.contains("1x(,)"), "{html}");
        assert!(!html.contains("\"/api/x"), "{html}");
        assert!(
            html.contains(r#"srcset="https://repo.serpiff.invalid/api/x 2x""#),
            "{html}"
        );
    }

    #[test]
    fn m1_prime_case_javascript_candidate_after_a_bad_descriptor_is_dropped_in_a_file() {
        let html = file_html(
            "<img src=\"a.png\" srcset=\"a.png 1x (),javascript:x 1x\">",
            "README.md",
        );
        assert!(!html.contains("javascript:"), "{html}");
        // Both candidates were invalid (bad descriptor, then a rejected
        // scheme) — nothing survives, so the attribute is gone entirely.
        assert!(!html.contains("srcset"), "{html}");
    }

    #[test]
    fn m1_prime_case_parens_smuggled_api_path_is_never_left_unresolved_in_a_comment() {
        let rendered =
            render("<img src=\"a.png\" srcset=\"a.png 1x((),/api/sessions/1/events 2x\">");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("1x(("), "{html}");
        assert!(!html.contains("\"/api/sessions"), "{html}");
        assert!(
            html.contains(r#"srcset="https://github.com/api/sessions/1/events 2x""#),
            "{html}"
        );
    }

    #[test]
    fn m1_prime_case_comma_paren_smuggled_path_is_never_left_unresolved_in_a_comment() {
        let rendered = render("<img src=\"a.png\" srcset=\"a.png 1x(,)x,/api/x 2x\">");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("1x(,)"), "{html}");
        assert!(!html.contains("\"/api/x"), "{html}");
        assert!(
            html.contains(r#"srcset="https://github.com/api/x 2x""#),
            "{html}"
        );
    }

    #[test]
    fn m1_prime_case_javascript_candidate_after_a_bad_descriptor_is_dropped_in_a_comment() {
        let rendered = render("<img src=\"a.png\" srcset=\"a.png 1x (),javascript:x 1x\">");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("javascript:"), "{html}");
        assert!(!html.contains("srcset"), "{html}");
    }

    // -- Review n10 (security): comment-mode href, checked AFTER the join -

    #[test]
    fn a_tab_folded_forged_sentinel_href_is_dropped_in_a_comment_via_the_joined_result() {
        // `filter_attribute`'s own pre-join check on the RAW value doesn't
        // catch this: "/\t/repo.serpiff.invalid/x" doesn't parse as an
        // absolute URL, and doesn't start with a literal "//" either. Once
        // `GithubUrlResolver` joins it against the github base, the `url`
        // crate's own WHATWG-mandated tab-stripping turns it into a
        // protocol-relative "//repo.serpiff.invalid/x" mid-parse, landing
        // on the forged host — only the join-RESULT check catches this.
        let rendered = render("<a href=\"/\t/repo.serpiff.invalid/x\">click</a>");
        let html = html_segments(&rendered).join("");
        assert!(!html.contains("serpiff.invalid"), "{html}");
        assert!(!html.contains("href="), "{html}");
    }

    // -- Real-app repro (post-#109, rebase): the exact
    // noi/serpiff-examples PR #16 README, verified end to end against a
    // real server + headless Chromium (see the task report) — this pins
    // the SERVER half in a unit test: raw HTML `<picture>`/`<source>`/
    // `<img>` (not just Markdown `![]()` syntax) wrapped in a `<p
    // align="center">`, alongside ordinary `![]()` images (existing,
    // missing, outside the repo, root-relative). --------------------------

    #[test]
    fn the_examples_repo_readme_probe_block_resolves_every_image_correctly() {
        // Verbatim `mdimg/README.md` from noi/serpiff-examples branch
        // `md-image` (PR #16) — a real file authored outside this repo,
        // not a synthetic fixture.
        let markdown = "# Markdown image probe\n\n\
<p align=\"center\">\n  \
<picture>\n    \
<source media=\"(prefers-color-scheme: dark)\" srcset=\"images/logo-dark.png\">\n    \
<img src=\"images/logo-light.png\" alt=\"probe logo\" width=\"120\">\n  \
</picture>\n\
</p>\n\n\
A demo image (updated): ![demo](images/demo.png)\n\n\
An inline icon that does not exist: ![gear](images/gear.png) opens the settings.\n\n\
![](images/flow.png)\n\n\
An image outside the repository: ![secret](../../outside.png)\n\n\
A root-relative image: ![demo from root](/mdimg/images/demo.png)\n\n\
See the [usage guide](docs/usage.md#install) and the [docs folder](docs/).\n";
        let blocks = render_blocks(markdown, "mdimg/README.md");
        let html: String = blocks
            .iter()
            .map(|b| match b {
                Block::Html { html, .. } => html.as_str(),
                Block::Code { .. } => "",
            })
            .collect();

        // The raw-HTML `<picture>`/`<source>`/`<img>` block — NOT a
        // Markdown `![]()` — resolves exactly like the Markdown images do.
        assert!(
            html.contains(r#"srcset="https://repo.serpiff.invalid/mdimg/images/logo-dark.png""#),
            "{html}"
        );
        assert!(
            html.contains(r#"src="https://repo.serpiff.invalid/mdimg/images/logo-light.png""#),
            "{html}"
        );
        // Issue #109 follow-up: `align="center"` is kept (matches GitHub's
        // own rendering of this exact README — the logo is centered there,
        // not flush left).
        assert!(html.contains(r#"<p align="center">"#), "{html}");

        // An existing Markdown image, a nonexistent one (server-side this
        // is indistinguishable from an existing one — both just resolve to
        // a repo path; "not found" is a web-side, load-failure concern),
        // the outside-the-repo one, and the root-relative one.
        assert!(
            html.contains(r#"src="https://repo.serpiff.invalid/mdimg/images/demo.png""#),
            "{html}"
        );
        assert!(
            html.contains(r#"src="https://repo.serpiff.invalid/mdimg/images/gear.png""#),
            "{html}"
        );
        assert!(
            html.contains(r#"src="https://repo.serpiff.invalid/mdimg/images/flow.png""#),
            "{html}"
        );
        assert!(
            html.contains(r#"src="https://outside.serpiff.invalid/""#),
            "{html}"
        );
        assert!(!html.contains("../../outside.png"), "{html}");

        // The two links at the bottom.
        assert!(
            html.contains(r#"href="https://repo.serpiff.invalid/mdimg/docs/usage.md#install""#),
            "{html}"
        );
        assert!(
            html.contains(r#"href="https://repo.serpiff.invalid/mdimg/docs/""#),
            "{html}"
        );
    }

    // docs/design.md §19 「絵文字ショートコード」: `extension.shortcodes`.

    fn all_html(markdown: &str) -> String {
        html_segments(&render(markdown)).join("")
    }

    #[test]
    fn shortcodes_become_emoji_characters() {
        let html = all_html("Ship it :+1: :tada:");
        assert!(html.contains("Ship it 👍 🎉"), "{html}");
        assert!(!html.contains(":tada:"), "{html}");
    }

    #[test]
    fn shortcodes_in_code_stay_as_written() {
        let html = all_html("a `:smile:` b");
        assert!(html.contains(">:smile:</code>"), "{html}");
        let rendered = render("```\n:smile:\n```\n");
        assert!(
            rendered
                .segments
                .iter()
                .any(|s| matches!(s, Segment::Code { text, .. } if text == ":smile:")),
            "{rendered:?}"
        );
    }

    #[test]
    fn unknown_and_custom_shortcodes_stay_as_written() {
        let html = all_html(":not_an_emoji: :octocat: :shipit:");
        assert!(html.contains(":not_an_emoji: :octocat: :shipit:"), "{html}");
    }

    #[test]
    fn render_blocks_converts_shortcodes_and_keeps_lines() {
        let src = "# Party :tada:\n\nHello :+1:\nworld :smile:\n\n- one :tada:\n- two\n  - nested :+1:\n\n```\n:tada:\n```\n";
        let blocks = render_blocks(src, "doc.md");
        let ranges: Vec<(u32, u32)> = blocks
            .iter()
            .map(|b| (b.start_line(), b.end_line()))
            .collect();
        assert_eq!(ranges, vec![(1, 1), (3, 4), (6, 8), (10, 12)]);
        let Block::Html { html, .. } = &blocks[0] else {
            panic!("{blocks:?}");
        };
        assert!(html.contains("Party 🎉"), "{html}");
        let Block::Html { html, .. } = &blocks[1] else {
            panic!("{blocks:?}");
        };
        assert!(
            html.contains("Hello 👍") && html.contains("world 😄"),
            "{html}"
        );
        let Block::Html { html, units, .. } = &blocks[2] else {
            panic!("{blocks:?}");
        };
        assert!(
            html.contains("one 🎉") && html.contains("nested 👍"),
            "{html}"
        );
        let unit_lines: Vec<(u32, u32)> =
            units.iter().map(|u| (u.start_line, u.end_line)).collect();
        assert_eq!(unit_lines, vec![(6, 6), (7, 8), (8, 8)]);
        let Block::Code { text, .. } = &blocks[3] else {
            panic!("{blocks:?}");
        };
        assert_eq!(text, ":tada:");
    }

    #[test]
    fn a_shortcode_after_a_lone_cr_keeps_the_lf_lines() {
        // The `ShortCode` inline carries a sourcepos too, and
        // `remap_sourcepos` rewrites every descendant's lines.
        let blocks = render_blocks("a :tada:\rb :tada:\n\n- x :+1:\r- y\n", "doc.md");
        let ranges: Vec<(u32, u32)> = blocks
            .iter()
            .map(|b| (b.start_line(), b.end_line()))
            .collect();
        assert_eq!(ranges.len(), 2, "{blocks:?}");
        assert_eq!(ranges, vec![(1, 1), (3, 3)]);
    }

    #[test]
    fn an_image_alt_keeps_its_shortcode_as_written() {
        let html = all_html("![:tada: party](y.png)");
        assert!(html.contains(r#"alt=":tada: party""#), "{html}");
        let blocks = render_blocks("![:+1:](y.png)\n", "doc.md");
        let Block::Html { html, .. } = &blocks[0] else {
            panic!("{blocks:?}");
        };
        assert!(html.contains(r#"alt=":+1:""#), "{html}");
    }

    #[test]
    fn a_shortcode_on_a_later_line_keeps_the_line_mapping() {
        let src = "first line\nsecond :tada: line\nthird :+1:\n\n- item one\n  continued :smile:\n- item two :tada:\n";
        let blocks = render_blocks(src, "doc.md");
        let ranges: Vec<(u32, u32)> = blocks
            .iter()
            .map(|b| (b.start_line(), b.end_line()))
            .collect();
        assert_eq!(ranges, vec![(1, 3), (5, 7)]);
        let Block::Html { html, units, .. } = &blocks[1] else {
            panic!("{blocks:?}");
        };
        assert!(html.contains("continued 😄"), "{html}");
        let unit_lines: Vec<(u32, u32)> =
            units.iter().map(|u| (u.start_line, u.end_line)).collect();
        assert_eq!(unit_lines, vec![(5, 6), (7, 7)]);
    }
}
