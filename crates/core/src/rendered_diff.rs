//! Pairs a Markdown file's base/head [`Block`] lists into rows for the
//! rendered split diff (M4 "Markdown" k3, docs/design.md §19 "レンダー差分"
//! — Issue #37's 2026-09-23 design comment).
//!
//! [`pair_blocks`] is the whole of this module: a pure function over an
//! already-computed [`FileDiff`] (the LINE diff `crate::diff::diff_bytes`
//! already produces, with its mismatched pairs split when the file has a
//! declaration outline — docs/design.md §5, #650; the caller passes the
//! rows it shows in the raw pane) plus the two sides' [`Block`] lists
//! (`crate::markdown::render_blocks`) — no git, no store, so it's unit
//! tested directly against hand-built diffs. `crate::session::SessionService`
//! (`rendered_diff`, `all_diffs`) is the only real caller: it reads both
//! blobs, builds the (split) line diff and runs `render_blocks` on each
//! side, and hands the three straight to this function.

use serde::{Deserialize, Serialize};

use crate::diff::{FileDiff, RowKind};
use crate::markdown::Block;

/// Whether a [`RenderedRow`] is unchanged, added (head-only), removed
/// (base-only), or modified (paired, with at least one added/removed line
/// in its range, or with a block also linked to a block outside the pair
/// because a block was split or merged) — see [`pair_blocks`]'s own doc
/// for exactly how each is decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RenderedRowStatus {
    Unchanged,
    Added,
    Removed,
    Modified,
}

/// One row of the rendered split diff: a base-side block, a head-side
/// block, or both (one-to-one: each block appears in exactly one row) —
/// the rendered-diff counterpart to [`crate::diff::DiffRow`], but at
/// block granularity. `added`/`removed` are LINE counts (not a boolean) so
/// the UI can show an A badge and a D badge together on the same row
/// (Issue #37's design comment: "A と D が両方あるブロックは両方のアイコンを
/// 出す（M にまとめない）") rather than collapsing them into one `modified`
/// glyph.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenderedRow {
    pub base: Option<Block>,
    pub head: Option<Block>,
    pub status: RenderedRowStatus,
    /// Head-side lines within `head`'s own range that the diff marks
    /// added (an `Added`, `Modified`, or `Whitespace`
    /// [`crate::diff::DiffRow`] — a `Whitespace` row is a real change too,
    /// docs/design.md §2). Always 0 when `head` is `None`.
    pub added: u32,
    /// Base-side lines within `base`'s own range that the diff marks
    /// removed (a `Removed`, `Modified`, or `Whitespace`
    /// [`crate::diff::DiffRow`]). Always 0 when `base` is `None`.
    pub removed: u32,
}

/// Pairs `base_blocks`/`head_blocks` (each in source order, from
/// `crate::markdown::render_blocks`) into [`RenderedRow`]s, using `diff`
/// (`crate::diff::diff_bytes`/`diff_text` over the SAME base/head content
/// the blocks were rendered from) as the base-line ↔ head-line
/// correspondence.
///
/// The correspondence: a [`crate::diff::DiffRow`] with BOTH `left` and
/// `right` set (`Context`, `Modified`, or `Whitespace` — the only three
/// kinds that pair a base line to a head line at all) says "base line
/// `left.number` corresponds to head line `right.number`".
///
/// **Pairs are made first come, first served.** Walk `diff.rows` top to
/// bottom; when a correspondence row links a base block and a head block
/// that are both still unpaired, those two become a pair (a row whose
/// line falls in a gap between blocks, e.g. a blank line, does nothing).
/// Diff rows are in order on both sides, so pairs never cross, and every
/// block lands in at most one pair. (Matching each block to "any
/// overlapping partner" instead let one base block claim two head blocks
/// when a paragraph is split by a blank line, dropping or duplicating
/// blocks — #249.)
///
/// From there:
/// - a **paired** row (`base: Some`, `head: Some`) is `modified` if either
///   side's range contains an `Added`/`Removed`/`Modified`/`Whitespace`
///   line (docs/design.md §2 "インデントだけの変更": a reindent is a real
///   change), or if either block of the pair is also linked, by a
///   correspondence row, to a block OUTSIDE the pair (a split or merged
///   block has different content even when every line in range is
///   context, and the web folds `unchanged` rows); otherwise `unchanged`;
/// - a base block left unpaired is a **removed** row (`head: None`);
/// - a head block left unpaired is an **added** row (`base: None`).
///
/// `added`/`removed` are counted by line kind in every case
/// ([`count_kind`]); an unpaired block may contain context lines, which
/// do not count.
///
/// Rows come back in document order on BOTH sides: base blocks appear in
/// their own order, and so do head blocks (pairs never cross). An unpaired
/// block slots in between pairs; when a removed and an added block compete
/// for the same slot, the one whose first touching diff row
/// (`diff.rows` index) is earlier goes first, base on a tie. A block added
/// above everything else (shifting every later block's line numbers) still
/// sorts first — the correspondence is line-number-based, not
/// position-based.
pub fn pair_blocks(
    diff: &FileDiff,
    base_blocks: &[Block],
    head_blocks: &[Block],
) -> Vec<RenderedRow> {
    // Every diff row that touches each block, by index into `diff.rows` —
    // "touches" meaning the row has a line on that side falling inside the
    // block's own `start_line..=end_line`. Rows are visited in ascending
    // order, so each block's own `Vec` is already ascending too.
    let mut base_touch: Vec<Vec<usize>> = vec![Vec::new(); base_blocks.len()];
    let mut head_touch: Vec<Vec<usize>> = vec![Vec::new(); head_blocks.len()];
    // Correspondence rows that link two blocks, as (base, head) indices.
    let mut links: Vec<(usize, usize)> = Vec::new();

    for (i, row) in diff.rows.iter().enumerate() {
        let bi = row
            .left
            .as_ref()
            .and_then(|l| find_block(base_blocks, l.number));
        let hi = row
            .right
            .as_ref()
            .and_then(|r| find_block(head_blocks, r.number));
        if let Some(bi) = bi {
            base_touch[bi].push(i);
        }
        if let Some(hi) = hi {
            head_touch[hi].push(i);
        }
        // `left`/`right` are both `Some` only for Context/Modified/Whitespace.
        if let (Some(bi), Some(hi)) = (bi, hi) {
            links.push((bi, hi));
        }
    }

    // First come, first served (see this function's own doc).
    let mut base_pair: Vec<Option<usize>> = vec![None; base_blocks.len()];
    let mut head_pair: Vec<Option<usize>> = vec![None; head_blocks.len()];
    for &(bi, hi) in &links {
        if base_pair[bi].is_none() && head_pair[hi].is_none() {
            base_pair[bi] = Some(hi);
            head_pair[hi] = Some(bi);
        }
    }

    // A block linked to a block outside its own pair.
    let mut base_split = vec![false; base_blocks.len()];
    let mut head_split = vec![false; head_blocks.len()];
    for &(bi, hi) in &links {
        if base_pair[bi] != Some(hi) {
            base_split[bi] = true;
            head_split[hi] = true;
        }
    }

    let first_touch = |touches: &[usize]| touches.first().copied().unwrap_or(usize::MAX);
    let removed_kind = |k: RowKind| {
        matches!(
            k,
            RowKind::Removed | RowKind::Modified | RowKind::Whitespace
        )
    };
    let added_kind =
        |k: RowKind| matches!(k, RowKind::Added | RowKind::Modified | RowKind::Whitespace);

    let paired_row = |bi: usize, hi: usize| {
        let removed = count_kind(&diff.rows, &base_touch[bi], removed_kind);
        let added = count_kind(&diff.rows, &head_touch[hi], added_kind);
        let status = if added > 0 || removed > 0 || base_split[bi] || head_split[hi] {
            RenderedRowStatus::Modified
        } else {
            RenderedRowStatus::Unchanged
        };
        RenderedRow {
            base: Some(base_blocks[bi].clone()),
            head: Some(head_blocks[hi].clone()),
            status,
            added,
            removed,
        }
    };

    // Merge the two block lists with one pointer each, so both sides come
    // out in their own document order. Pairs never cross, so every step
    // advances: the fronts are each other's pair (emit the pair), or at
    // least one front is unpaired (emit it; with two unpaired fronts, the
    // one whose first touching diff row is earlier goes first, base on a
    // tie). Two fronts that are paired, but not to each other, cannot
    // happen: that would make two pairs cross.
    let mut rows = Vec::with_capacity(base_blocks.len().max(head_blocks.len()));
    let (mut i, mut j) = (0, 0);
    while i < base_blocks.len() || j < head_blocks.len() {
        if i < base_blocks.len() && j < head_blocks.len() && base_pair[i] == Some(j) {
            rows.push(paired_row(i, j));
            i += 1;
            j += 1;
            continue;
        }
        let base_free = i < base_blocks.len() && base_pair[i].is_none();
        let head_free = j < head_blocks.len() && head_pair[j].is_none();
        let take_base = match (base_free, head_free) {
            (true, true) => first_touch(&base_touch[i]) <= first_touch(&head_touch[j]),
            (true, false) => true,
            (false, true) => false,
            (false, false) => {
                debug_assert!(false, "pairs never cross, so a front is always free");
                break;
            }
        };
        if take_base {
            rows.push(RenderedRow {
                base: Some(base_blocks[i].clone()),
                head: None,
                status: RenderedRowStatus::Removed,
                added: 0,
                removed: count_kind(&diff.rows, &base_touch[i], removed_kind),
            });
            i += 1;
        } else {
            rows.push(RenderedRow {
                base: None,
                head: Some(head_blocks[j].clone()),
                status: RenderedRowStatus::Added,
                added: count_kind(&diff.rows, &head_touch[j], added_kind),
                removed: 0,
            });
            j += 1;
        }
    }
    rows
}

/// The index of the block in `blocks` (an ordered, non-overlapping list —
/// [`crate::markdown::render_blocks`]'s own contract) covering 1-based
/// `line`, or `None` if `line` falls in a gap between blocks (e.g. a blank
/// line separating two top-level nodes, which belongs to neither).
fn find_block(blocks: &[Block], line: u32) -> Option<usize> {
    blocks
        .iter()
        .position(|b| b.start_line() <= line && line <= b.end_line())
}

/// Counts how many of `indices` (into `rows`) have a `kind` matching
/// `pred` — shared by [`pair_blocks`]'s `added`/`removed` computation for
/// every kind of row (paired or not: an unpaired block can include context
/// lines, which `pred` leaves out).
fn count_kind(
    rows: &[crate::diff::DiffRow],
    indices: &[usize],
    pred: impl Fn(RowKind) -> bool,
) -> u32 {
    indices.iter().filter(|&&i| pred(rows[i].kind)).count() as u32
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::diff_text;

    fn html(start_line: u32, end_line: u32) -> Block {
        Block::Html {
            html: format!("<p>{start_line}</p>"),
            start_line,
            end_line,
            units: vec![crate::markdown::Unit {
                start_line,
                end_line,
            }],
        }
    }

    #[test]
    fn an_unchanged_file_is_all_unchanged_paired_rows() {
        let text = "# Title\n\nBody text.\n";
        let diff = diff_text(Some(text), Some(text));
        let blocks = vec![html(1, 1), html(3, 3)];
        let rows = pair_blocks(&diff, &blocks, &blocks);
        assert_eq!(rows.len(), 2);
        for row in &rows {
            assert_eq!(row.status, RenderedRowStatus::Unchanged);
            assert!(row.base.is_some() && row.head.is_some());
            assert_eq!((row.added, row.removed), (0, 0));
        }
    }

    #[test]
    fn a_block_edited_in_place_is_modified() {
        let base = "# Title\n\nOld body.\n";
        let head = "# Title\n\nNew body.\n";
        let diff = diff_text(Some(base), Some(head));
        let base_blocks = vec![html(1, 1), html(3, 3)];
        let head_blocks = vec![html(1, 1), html(3, 3)];
        let rows = pair_blocks(&diff, &base_blocks, &head_blocks);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].status, RenderedRowStatus::Unchanged); // the heading
        assert_eq!(rows[1].status, RenderedRowStatus::Modified); // the body
        assert_eq!(rows[1].added, 1);
        assert_eq!(rows[1].removed, 1);
    }

    #[test]
    fn a_block_added_is_an_added_row() {
        let base = "# Title\n\nBody.\n";
        let head = "# Title\n\nBody.\n\nNew paragraph.\n";
        let diff = diff_text(Some(base), Some(head));
        let base_blocks = vec![html(1, 1), html(3, 3)];
        let head_blocks = vec![html(1, 1), html(3, 3), html(5, 5)];
        let rows = pair_blocks(&diff, &base_blocks, &head_blocks);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].status, RenderedRowStatus::Unchanged);
        assert_eq!(rows[1].status, RenderedRowStatus::Unchanged);
        assert_eq!(rows[2].status, RenderedRowStatus::Added);
        assert!(rows[2].base.is_none());
        assert_eq!(rows[2].added, 1);
        assert_eq!(rows[2].removed, 0);
    }

    #[test]
    fn a_block_removed_is_a_removed_row() {
        let base = "# Title\n\nBody.\n\nGone soon.\n";
        let head = "# Title\n\nBody.\n";
        let diff = diff_text(Some(base), Some(head));
        let base_blocks = vec![html(1, 1), html(3, 3), html(5, 5)];
        let head_blocks = vec![html(1, 1), html(3, 3)];
        let rows = pair_blocks(&diff, &base_blocks, &head_blocks);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[2].status, RenderedRowStatus::Removed);
        assert!(rows[2].head.is_none());
        assert_eq!(rows[2].removed, 1);
        assert_eq!(rows[2].added, 0);
    }

    #[test]
    fn several_changes_in_one_file() {
        // heading unchanged / para1 removed / para2 modified / para3 added.
        let base = "# T\n\nP1 gone.\n\nP2 old.\n";
        let head = "# T\n\nP2 new.\n\nP3 new.\n";
        let diff = diff_text(Some(base), Some(head));
        let base_blocks = vec![html(1, 1), html(3, 3), html(5, 5)];
        let head_blocks = vec![html(1, 1), html(3, 3), html(5, 5)];
        let rows = pair_blocks(&diff, &base_blocks, &head_blocks);

        assert_eq!(rows[0].status, RenderedRowStatus::Unchanged);
        // The removed/modified/added shape of the middle is exercised by
        // the counts adding up correctly rather than by exact row
        // identity — `similar`'s own pairing of the replaced lines can
        // legitimately go either way (a removed+added pair vs. one
        // modified row) depending on how it aligns "P1 gone."/"P2 old." vs
        // "P2 new."/"P3 new.".
        let total_added: u32 = rows.iter().map(|r| r.added).sum();
        let total_removed: u32 = rows.iter().map(|r| r.removed).sum();
        assert_eq!(total_added, 2);
        assert_eq!(total_removed, 2);
    }

    #[test]
    fn a_block_added_at_the_top_shifts_everything_after_it() {
        let base = "# Title\n\nBody.\n";
        let head = "Intro first.\n\n# Title\n\nBody.\n";
        let diff = diff_text(Some(base), Some(head));
        let base_blocks = vec![html(1, 1), html(3, 3)];
        let head_blocks = vec![html(1, 1), html(3, 3), html(5, 5)];
        let rows = pair_blocks(&diff, &base_blocks, &head_blocks);
        assert_eq!(rows.len(), 3);
        // The new intro paragraph sorts first (it's the very first diff row).
        assert_eq!(rows[0].status, RenderedRowStatus::Added);
        assert!(rows[0].base.is_none());
        // The heading and body, despite having moved to head lines 3/5,
        // still pair up as unchanged against their ORIGINAL base blocks.
        assert_eq!(rows[1].status, RenderedRowStatus::Unchanged);
        assert!(rows[1].base.is_some() && rows[1].head.is_some());
        assert_eq!(rows[2].status, RenderedRowStatus::Unchanged);
        assert!(rows[2].base.is_some() && rows[2].head.is_some());
    }

    /// A nested list item reindented from 2 spaces to 4 (content
    /// unchanged, only its indentation) is a `RowKind::Whitespace` row at
    /// the line-diff level — leading-whitespace normalization applies to
    /// every path, Markdown included (docs/design.md §2). `pair_blocks`
    /// treats that row exactly like a `Modified` one: the block it falls
    /// in is `modified`, with
    /// `added`/`removed` reflecting the reindented line — a reindent is
    /// still a real change to call out, not something to quietly render
    /// as `unchanged`.
    #[test]
    fn a_whitespace_only_reindent_makes_its_block_modified() {
        let base = "- a\n  - b\n";
        let head = "- a\n    - b\n";
        let diff = diff_text(Some(base), Some(head));
        assert_eq!(
            diff.rows[1].kind,
            RowKind::Whitespace,
            "sanity: a pure reindent is Whitespace, not Modified/Context: {:#?}",
            diff.rows
        );

        let blocks = vec![html(1, 2)];
        let rows = pair_blocks(&diff, &blocks, &blocks);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, RenderedRowStatus::Modified);
        assert_eq!(rows[0].added, 1);
        assert_eq!(rows[0].removed, 1);
    }

    /// docs/design.md §2's "正規化は 2 段階" fix changes which lines PAIR
    /// UP, not just how an already-paired line is drawn — and that shows
    /// up in `pair_blocks`'s own `added`/`removed` counts too. `base` has
    /// a spurious duplicate closing-brace-ish line; `head` drops the
    /// first one, keeping the second BYTE-IDENTICAL. A single-stage,
    /// normalized-only diff would pair base's `"  }"` by POSITION rather
    /// than by content once both are stripped down to the same normalized
    /// `"}"`, reporting `removed: 2, added: 1` for the block (and,
    /// incidentally, an extra `Whitespace` row that isn't a real
    /// indentation change at all); the two-stage diff instead removes
    /// exactly the dropped line and leaves the byte-identical `"  }"` as
    /// `Context`, so the block reports `removed: 1, added: 0`.
    #[test]
    fn two_stage_pairing_changes_which_lines_a_block_counts_as_changed() {
        let base = "a\n}\n  }\nb\n";
        let head = "a\n  }\nb\n";
        let diff = diff_text(Some(base), Some(head));
        assert_eq!(
            diff.rows.iter().map(|r| r.kind).collect::<Vec<_>>(),
            vec![
                RowKind::Context,
                RowKind::Removed,
                RowKind::Context,
                RowKind::Context
            ],
            "sanity: only the dropped line is a real change: {:#?}",
            diff.rows
        );

        let base_blocks = vec![html(1, 4)];
        let head_blocks = vec![html(1, 3)];
        let rows = pair_blocks(&diff, &base_blocks, &head_blocks);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, RenderedRowStatus::Modified);
        assert_eq!(rows[0].removed, 1);
        assert_eq!(rows[0].added, 0);
    }

    #[test]
    fn a_heading_change_leaves_the_paragraph_under_it_unchanged() {
        let base = "# Old Title\n\nSame body.\n";
        let head = "# New Title\n\nSame body.\n";
        let diff = diff_text(Some(base), Some(head));
        let base_blocks = vec![html(1, 1), html(3, 3)];
        let head_blocks = vec![html(1, 1), html(3, 3)];
        let rows = pair_blocks(&diff, &base_blocks, &head_blocks);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].status, RenderedRowStatus::Modified);
        assert_eq!(rows[1].status, RenderedRowStatus::Unchanged);
    }

    /// Runs the real line diff and a one-block-per-paragraph block list
    /// (blank-line separated; `Block` lines are 1-based) through
    /// `pair_blocks`.
    fn pair_text(base: &str, head: &str) -> Vec<RenderedRow> {
        fn paragraphs(text: &str) -> Vec<Block> {
            let mut blocks = Vec::new();
            let mut start = None;
            for (i, line) in text.lines().enumerate() {
                let n = i as u32 + 1;
                match (line.is_empty(), start) {
                    (false, None) => start = Some(n),
                    (true, Some(s)) => {
                        blocks.push(html(s, n - 1));
                        start = None;
                    }
                    _ => {}
                }
            }
            if let Some(s) = start {
                blocks.push(html(s, text.lines().count() as u32));
            }
            blocks
        }
        let diff = diff_text(Some(base), Some(head));
        pair_blocks(&diff, &paragraphs(base), &paragraphs(head))
    }

    /// Every block of both sides appears exactly once.
    ///
    /// The counts in these tests are all 0 on purpose: the only changed
    /// line is the inserted/deleted BLANK line, which belongs to no block;
    /// every block line is context, and `count_kind` counts by line kind.
    fn assert_one_to_one(rows: &[RenderedRow], base_n: usize, head_n: usize) {
        let mut bases: Vec<u32> = rows
            .iter()
            .filter_map(|r| r.base.as_ref().map(|b| b.start_line()))
            .collect();
        let mut heads: Vec<u32> = rows
            .iter()
            .filter_map(|r| r.head.as_ref().map(|b| b.start_line()))
            .collect();
        assert_eq!(bases.len(), base_n, "{rows:#?}");
        assert_eq!(heads.len(), head_n, "{rows:#?}");
        bases.sort_unstable();
        heads.sort_unstable();
        bases.dedup();
        heads.dedup();
        assert_eq!((bases.len(), heads.len()), (base_n, head_n), "{rows:#?}");
    }

    fn shape(rows: &[RenderedRow]) -> Vec<(RenderedRowStatus, Option<u32>, Option<u32>)> {
        rows.iter()
            .map(|r| {
                (
                    r.status,
                    r.base.as_ref().map(|b| b.start_line()),
                    r.head.as_ref().map(|b| b.start_line()),
                )
            })
            .collect()
    }

    #[test]
    fn a_split_paragraph_pairs_the_first_half_and_adds_the_second() {
        let rows = pair_text("a\nb\n", "a\n\nb\n");
        assert_one_to_one(&rows, 1, 2);
        assert_eq!(
            shape(&rows),
            vec![
                (RenderedRowStatus::Modified, Some(1), Some(1)),
                (RenderedRowStatus::Added, None, Some(3)),
            ]
        );
        let added: u32 = rows.iter().map(|r| r.added).sum();
        let removed: u32 = rows.iter().map(|r| r.removed).sum();
        assert_eq!((added, removed), (0, 0));
    }

    #[test]
    fn merged_paragraphs_pair_the_first_and_remove_the_second() {
        let rows = pair_text("a\n\nb\n", "a\nb\n");
        assert_one_to_one(&rows, 2, 1);
        assert_eq!(
            shape(&rows),
            vec![
                (RenderedRowStatus::Modified, Some(1), Some(1)),
                (RenderedRowStatus::Removed, Some(3), None),
            ]
        );
        let added: u32 = rows.iter().map(|r| r.added).sum();
        let removed: u32 = rows.iter().map(|r| r.removed).sum();
        assert_eq!((added, removed), (0, 0));
    }

    #[test]
    fn a_table_split_by_a_blank_line_keeps_every_paragraph() {
        let base = "| a |\n|---|\n| 1 |\n| 2 |\n";
        let head = "| a |\n|---|\n| 1 |\n\n| 2 |\n";
        let rows = pair_text(base, head);
        assert_one_to_one(&rows, 1, 2);
        assert_eq!(
            shape(&rows),
            vec![
                (RenderedRowStatus::Modified, Some(1), Some(1)),
                (RenderedRowStatus::Added, None, Some(5)),
            ]
        );
        let added: u32 = rows.iter().map(|r| r.added).sum();
        assert_eq!(added, 0);
    }

    #[test]
    fn one_paragraph_split_in_three() {
        let rows = pair_text("a\nb\nc\n", "a\n\nb\n\nc\n");
        assert_one_to_one(&rows, 1, 3);
        assert_eq!(
            shape(&rows),
            vec![
                (RenderedRowStatus::Modified, Some(1), Some(1)),
                (RenderedRowStatus::Added, None, Some(3)),
                (RenderedRowStatus::Added, None, Some(5)),
            ]
        );
        let added: u32 = rows.iter().map(|r| r.added).sum();
        let removed: u32 = rows.iter().map(|r| r.removed).sum();
        assert_eq!((added, removed), (0, 0));
    }

    /// Both sides' blocks come out in their own source order.
    fn assert_monotonic(rows: &[RenderedRow]) {
        let bases: Vec<u32> = rows
            .iter()
            .filter_map(|r| r.base.as_ref().map(|b| b.start_line()))
            .collect();
        let heads: Vec<u32> = rows
            .iter()
            .filter_map(|r| r.head.as_ref().map(|b| b.start_line()))
            .collect();
        assert!(bases.windows(2).all(|w| w[0] < w[1]), "{rows:#?}");
        assert!(heads.windows(2).all(|w| w[0] < w[1]), "{rows:#?}");
    }

    #[test]
    fn a_split_with_an_edit_counts_the_changed_lines() {
        let rows = pair_text("a\nb\n", "a\n\nB changed\n");
        assert_one_to_one(&rows, 1, 2);
        assert_eq!(
            shape(&rows),
            vec![
                (RenderedRowStatus::Modified, Some(1), Some(1)),
                (RenderedRowStatus::Added, None, Some(3)),
            ]
        );
        assert_eq!((rows[0].added, rows[0].removed), (0, 1));
        assert_eq!((rows[1].added, rows[1].removed), (1, 0));
    }

    #[test]
    fn a_split_after_an_unrelated_addition() {
        let rows = pair_text("x\n\na\nb\n", "new\n\nx\n\na\n\nb\n");
        assert_one_to_one(&rows, 2, 4);
        assert_monotonic(&rows);
        assert_eq!(
            shape(&rows),
            vec![
                (RenderedRowStatus::Added, None, Some(1)),
                (RenderedRowStatus::Unchanged, Some(1), Some(3)),
                (RenderedRowStatus::Modified, Some(3), Some(5)),
                (RenderedRowStatus::Added, None, Some(7)),
            ]
        );
    }

    #[test]
    fn a_split_and_a_merge_in_the_same_file() {
        let rows = pair_text("a\nb\n\nc\n", "a\n\nb\nc\n");
        assert_one_to_one(&rows, 2, 2);
        assert_monotonic(&rows);
        assert_eq!(
            shape(&rows),
            vec![
                (RenderedRowStatus::Modified, Some(1), Some(1)),
                (RenderedRowStatus::Modified, Some(4), Some(3)),
            ]
        );
    }

    /// A heading and a paragraph in base against one list block in head
    /// (and the mirror image): an unpaired block must not jump ahead of a
    /// paired one on either side.
    #[test]
    fn unpaired_blocks_never_break_either_sides_order() {
        let diff = diff_text(Some("\n# old\nbody\n"), Some("- new\n\n  body\n"));
        let rows = pair_blocks(&diff, &[html(2, 2), html(3, 3)], &[html(1, 3)]);
        assert_one_to_one(&rows, 2, 1);
        assert_monotonic(&rows);
        assert_eq!(
            shape(&rows),
            vec![
                (RenderedRowStatus::Removed, Some(2), None),
                (RenderedRowStatus::Modified, Some(3), Some(1)),
            ]
        );

        let diff = diff_text(Some("- old\n\n  body\n"), Some("\n# new\nbody\n"));
        let rows = pair_blocks(&diff, &[html(1, 3)], &[html(2, 2), html(3, 3)]);
        assert_one_to_one(&rows, 1, 2);
        assert_monotonic(&rows);
        assert_eq!(
            shape(&rows),
            vec![
                (RenderedRowStatus::Added, None, Some(2)),
                (RenderedRowStatus::Modified, Some(1), Some(3)),
            ]
        );
    }
}
