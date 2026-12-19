//! Line-pair diff model used by the file diff view.
//!
//! The diff is computed in Rust (via the `similar` crate) rather than parsed
//! out of `git diff` output, so that we get a row-oriented model
//! ([`DiffRow`]) directly: each row pairs a left (base) line with a right
//! (head) line, which is what a split diff view renders one-to-one. Unified
//! rendering is a presentation-only transform on top of the same rows.

use std::collections::HashSet;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use similar::{Algorithm, ChangeTag, TextDiff};

use crate::decls::{DeclEntry, DeclsUnavailable};
use crate::git::Sha;
use crate::image::ImageInfo;
use crate::inline_similarity::similar_score;

/// The algorithm that aligns lines, in stage 1 and in every stage-2 region
/// (docs/design.md §2 "行の対応"). Patience anchors on lines that occur
/// exactly once on both sides, so a blank or boilerplate line repeated
/// across paragraphs can no longer pull an unrelated line into a match.
/// Inside it `similar` runs Myers (with the shared deadline) both to align
/// the unique lines and to fill the gaps between the anchors.
const LINE_ALGORITHM: Algorithm = Algorithm::Patience;

/// Upper bound on time spent in the line diff (Patience, which runs Myers
/// inside) per file, after which `similar` falls back to a faster (less
/// minimal) diff rather than hanging on pathological input. [`diff_text`]
/// turns this into a single [`Instant`] deadline shared by stage 1's own
/// diff and every stage-2 region's (docs/design.md §2 "正規化は 2 段階") —
/// not `DIFF_TIMEOUT` worth of budget PER call: a file whose stage-1 diff
/// already used up the whole budget hands every stage-2 region an
/// already-past deadline, which `similar` treats the same way it always treats a `.timeout()`
/// that's expired mid-diff (see [`region_ops`]'s own doc).
const DIFF_TIMEOUT: Duration = Duration::from_secs(2);

/// A single line of file content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Line {
    /// 1-based line number within its side of the diff.
    pub number: u32,
    /// The line's text, without the trailing newline.
    pub text: String,
}

/// What kind of change a [`DiffRow`] represents.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RowKind {
    /// Unchanged line, present on both sides.
    Context,
    /// Line added on the head side only.
    Added,
    /// Line removed from the base side only.
    Removed,
    /// A removed and an added line paired head-to-head.
    Modified,
    /// Present on both sides, with an identical row after leading
    /// whitespace is stripped from each side, but a different original
    /// line (docs/design.md §2 "インデントだけの変更", Issue #162): the
    /// content is unchanged, only its indentation is. `left`/`right` are
    /// both set, same as `Context`/`Modified` — both hold the ORIGINAL
    /// (not normalized) line text, so nothing about the row's display
    /// loses information. Counted as a real change everywhere a
    /// `Modified` row would be (`FileDiff.added`/`removed`, a
    /// declaration's [`crate::decls::DeclStatus`], hunk folding) — only
    /// the row PAIRING and how it's DRAWN change; `FileDiff.whitespace`
    /// separately tallies how many rows are `Whitespace` rather than some
    /// other real-change kind, purely as an informational breakdown.
    Whitespace,
}

/// One row of a split diff: a base-side line, a head-side line, or both.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffRow {
    /// The base-side line, if this row has one.
    pub left: Option<Line>,
    /// The head-side line, if this row has one.
    pub right: Option<Line>,
    /// The kind of change this row represents.
    pub kind: RowKind,
    /// True on the `Removed` / `Added` pair that
    /// [`crate::decls::split_mismatched_pairs`] made out of a `Context`
    /// pair (#1498). git still sees those lines as context, so the
    /// comment-range computation does not treat them as a change (never a
    /// ±3 origin); the lines themselves stay commentable. Omitted from
    /// JSON when false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub split_context: bool,
}

/// The full diff of one file between base and head.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDiff {
    /// The diff rows, in order. Empty when `binary` is true.
    pub rows: Vec<DiffRow>,
    /// Number of added lines (a `Modified` or `Whitespace` row counts as
    /// both added and removed — see `RowKind::Whitespace`'s own doc).
    pub added: u32,
    /// Number of removed lines (a `Modified` or `Whitespace` row counts as
    /// both added and removed).
    pub removed: u32,
    /// Number of `Whitespace` rows (docs/design.md §2 "インデントだけの変更",
    /// Issue #162): a row whose two sides differ only in leading
    /// whitespace. Already included in `added`/`removed` above (a
    /// `Whitespace` row is a real change, same as `Modified`) — this is
    /// purely an informational breakdown, e.g. so the UI can show
    /// `+302 -300 · 300 indent-only`. `0` for a `binary`/`too_large` diff.
    #[serde(default)]
    pub whitespace: u32,
    /// True if either side could not be treated as text.
    pub binary: bool,
    /// True if the diff was not computed because either side exceeded
    /// [`crate::config::Config::max_diff_lines`] or the combined base+head
    /// size exceeded [`crate::config::Config::max_diff_bytes`]. `rows` is
    /// empty and both counts are 0, same as for `binary`.
    #[serde(default)]
    pub too_large: bool,
    /// The session's tracked head at the time this diff was computed.
    /// Filled in by [`crate::session::SessionService::file_diff`] and
    /// [`crate::session::SessionService::all_diffs`] (always `Some` from
    /// either); `None` when `diff_bytes`/`diff_text`/`too_large` are used
    /// directly (there is no session, and so no head, to attribute the diff
    /// to).
    #[serde(default)]
    pub head_sha: Option<Sha>,
    /// Per-declaration outline of this diff, for a Go file that parsed
    /// cleanly on every side it has content on (see docs/design.md §5).
    /// `None` for a non-Go file, a Go file with a parse error on some side
    /// (see `decls_unavailable`), or a `binary`/`too_large` diff (never
    /// parsed at all — `decls_unavailable` stays `None` too in that case),
    /// or a file over the size caps fetched with `force` (docs/design.md §2
    /// "強制表示"; not parsed either).
    /// Filled in by `session.rs`'s private `build_file_diff` (shared by
    /// [`crate::session::SessionService::file_diff`] and
    /// [`crate::session::SessionService::all_diffs`]); `diff_bytes`/
    /// `diff_text` themselves never set it.
    #[serde(default)]
    pub decls: Option<Vec<DeclEntry>>,
    /// Why `decls` is `None`, when it's for a reason worth telling the UI
    /// about: `Some(Unsupported)` for a non-Go file, `Some(ParseError)` for
    /// a Go file that failed to parse. `None` both when `decls` is
    /// present, for a `binary`/`too_large` diff (never parsed, so there is
    /// no such reason to report), and for a file over the size caps fetched
    /// with `force` (likewise not parsed).
    #[serde(default)]
    pub decls_unavailable: Option<DeclsUnavailable>,
    /// Byte sizes (and an over-`max_image_bytes` flag) for a recognized
    /// image extension ([`crate::image::image_mime`]), `None` for anything
    /// else. Filled in by
    /// [`crate::session::SessionService::list_files`]/[`crate::session::SessionService::file_diff`]
    /// (docs/design.md §2 "画像", Issue #108): `rows`/`binary`/`too_large`
    /// above are computed the ordinary way for an SVG (still text), but for
    /// any other image extension are instead forced to the fixed "binary,
    /// not `too_large`" shape below — the text size caps and `diff_bytes`
    /// scan never even run for it, since only `image.too_large` (a separate
    /// cap, `max_image_bytes`) is meaningful for a raster image.
    #[serde(default)]
    pub image: Option<ImageInfo>,
}

impl FileDiff {
    /// The placeholder diff for a file whose size exceeds the configured
    /// limits: empty rows, zero counts, not `binary`, `too_large` set, no
    /// declaration info (never parsed), no image info (a caller filling in
    /// an SVG's own `image` field does so on the result, after this).
    pub fn too_large() -> FileDiff {
        FileDiff {
            rows: Vec::new(),
            added: 0,
            removed: 0,
            binary: false,
            too_large: true,
            head_sha: None,
            decls: None,
            decls_unavailable: None,
            image: None,
            whitespace: 0,
        }
    }
}

/// A removed/added run, or a finished row, in file order.
enum Item {
    Row(DiffRow),
    /// A run of consecutive removed and added lines, not paired yet:
    /// [`RowBuilder::finish_with`] pairs it once every line diff of the file
    /// is done (docs/design.md §2 "行内差分", stage p2).
    Run(Vec<Line>, Vec<Line>),
}

/// Incrementally builds the rows of a [`FileDiff`] from a stream of
/// Delete/Insert/Equal changes. Consecutive Removed/Added lines are kept as
/// a run, in place, and paired into `Modified` rows (leftovers stay
/// `Removed`/`Added`) by [`RowBuilder::finish_with`], so the search for similar
/// lines never spends the diff's own `DIFF_TIMEOUT`.
#[derive(Default)]
struct RowBuilder {
    items: Vec<Item>,
    added: u32,
    removed: u32,
    whitespace: u32,
    pending_removed: Vec<Line>,
    pending_added: Vec<Line>,
}

impl RowBuilder {
    fn push_removed(&mut self, line: Line) {
        self.pending_removed.push(line);
    }

    fn push_added(&mut self, line: Line) {
        self.pending_added.push(line);
    }

    /// Flushes any pending removed/added run, then pushes a `Context` row.
    fn push_context(&mut self, left: Line, right: Line) {
        self.flush_pending();
        self.items.push(Item::Row(DiffRow {
            left: Some(left),
            right: Some(right),
            kind: RowKind::Context,
            split_context: false,
        }));
    }

    /// Flushes any pending removed/added run, then pushes a `Whitespace`
    /// row (docs/design.md §2 "インデントだけの変更") — counted in both
    /// `added` and `removed`, exactly like a `Modified` row (a real
    /// change; only the row pairing/drawing differs), plus separately in
    /// `whitespace` as an informational breakdown.
    fn push_whitespace(&mut self, left: Line, right: Line) {
        self.flush_pending();
        self.items.push(Item::Row(DiffRow {
            left: Some(left),
            right: Some(right),
            kind: RowKind::Whitespace,
            split_context: false,
        }));
        self.added += 1;
        self.removed += 1;
        self.whitespace += 1;
    }

    /// Closes the buffered removed/added lines as a [`Item::Run`]. The
    /// counts are the same however the run is paired (a `Modified` row is
    /// one removed plus one added), so they are settled here.
    fn flush_pending(&mut self) {
        let removed = std::mem::take(&mut self.pending_removed);
        let added = std::mem::take(&mut self.pending_added);
        if removed.is_empty() && added.is_empty() {
            return;
        }
        self.removed += removed.len() as u32;
        self.added += added.len() as u32;
        self.items.push(Item::Run(removed, added));
    }

    /// [`Self::finish_with`] with `budget` counted from now (the whole file's
    /// pairing budget, see [`PAIRING_BUDGET`]).
    fn finish_with_budget(self, budget: Duration) -> FileDiff {
        let end = Instant::now() + budget;
        self.finish_with(&mut || Instant::now() >= end)
    }

    /// Pairs every run into `Modified` rows, choosing each removed line's
    /// partner by how alike the two lines are (docs/design.md §2 "行内差分",
    /// Issue #228 stage p2), see [`similar_pairs`]. What is left between the
    /// chosen pairs (and before the first / after the last) is paired
    /// head-to-head as before. The counts never change, only which lines sit
    /// side by side; the row count can grow over the head-to-head pairing
    /// when leftovers split on both sides of a pair (`similar_pairs` prefers
    /// fewer rows as its third criterion). `out_of_budget` says whether the
    /// pairing budget is spent (it must stay true once true); from the first
    /// run it interrupts on, every run is paired head-to-head.
    fn finish_with(mut self, out_of_budget: &mut dyn FnMut() -> bool) -> FileDiff {
        self.flush_pending();
        let mut rows = Vec::new();
        let mut exhausted = false;
        for item in std::mem::take(&mut self.items) {
            let (removed, added) = match item {
                Item::Row(row) => {
                    rows.push(row);
                    continue;
                }
                Item::Run(removed, added) => (removed, added),
            };
            let pairs = if exhausted {
                None
            } else {
                similar_pairs(&removed, &added, out_of_budget)
            };
            let pairs = pairs.unwrap_or_else(|| {
                exhausted = true;
                Vec::new()
            });
            let mut removed = removed.into_iter();
            let mut added = added.into_iter();
            let (mut prev_r, mut prev_a) = (0, 0);
            for (r, a) in pairs {
                let gap_removed: Vec<Line> = removed.by_ref().take(r - prev_r).collect();
                let gap_added: Vec<Line> = added.by_ref().take(a - prev_a).collect();
                push_head_to_head(&mut rows, gap_removed, gap_added);
                let (left, right) = (
                    removed.next().expect("pair index"),
                    added.next().expect("pair index"),
                );
                rows.push(modified_row(left, right));
                (prev_r, prev_a) = (r + 1, a + 1);
            }
            push_head_to_head(&mut rows, removed.collect(), added.collect());
        }
        FileDiff {
            rows,
            added: self.added,
            removed: self.removed,
            binary: false,
            too_large: false,
            head_sha: None,
            decls: None,
            decls_unavailable: None,
            image: None,
            whitespace: self.whitespace,
        }
    }
}

fn modified_row(left: Line, right: Line) -> DiffRow {
    DiffRow {
        left: Some(left),
        right: Some(right),
        kind: RowKind::Modified,
        split_context: false,
    }
}

/// Pairs `removed` and `added` head-to-head into `Modified` rows; any
/// leftover become plain `Removed`/`Added` rows.
fn push_head_to_head(rows: &mut Vec<DiffRow>, removed: Vec<Line>, added: Vec<Line>) {
    let paired = removed.len().min(added.len());
    let mut removed = removed.into_iter();
    let mut added = added.into_iter();
    for (l, r) in removed
        .by_ref()
        .take(paired)
        .zip(added.by_ref().take(paired))
    {
        rows.push(modified_row(l, r));
    }
    for l in removed {
        rows.push(DiffRow {
            left: Some(l),
            right: None,
            kind: RowKind::Removed,
            split_context: false,
        });
    }
    for r in added {
        rows.push(DiffRow {
            left: None,
            right: Some(r),
            kind: RowKind::Added,
            split_context: false,
        });
    }
}

/// Time the similarity pairing (`RowBuilder::finish_with_budget`) may take per `diff_text` call,
/// counted from when it starts, after every line diff has run (docs/design.md
/// §2 "行内差分" stage p2). Separate from [`DIFF_TIMEOUT`], which only bounds
/// the line diffs, so pairing can never make a later region's second stage
/// give up. A run pairing is interrupted by it, and every later run, is paired
/// head-to-head.
const PAIRING_BUDGET: Duration = Duration::from_millis(500);

/// A run of `removed` lines and `added` lines may pair up at most this many
/// (removed count times added count) candidate pairs; a bigger run is paired
/// head-to-head (docs/design.md §2 "行内差分", stage p2).
const MAX_PAIR_CANDIDATES: usize = 2_500;

/// The `(removed index, added index)` pairs of a removed/added run, strictly
/// increasing in both, all of them similar (`inline_similarity`, 0.5 or
/// more), chosen to maximize (1) the number of pairs, then (2) the sum of
/// their similarities (an integer score, so ties are exact), then (3) the
/// number of `Modified` rows the run ends up with (what is left between the
/// pairs is paired head-to-head; leftovers split on both sides of a pair
/// cost extra rows, so fewer rows wins the tie). Among equal choices the
/// earlier pair wins (deterministic). No pairs at all means the run is paired
/// head-to-head as before (also returned for a run over [`MAX_PAIR_CANDIDATES`]
/// or with a side with nothing to pair). `None` when `out_of_budget` turns
/// true at any point in the search (see [`PAIRING_BUDGET`]).
fn similar_pairs(
    removed: &[Line],
    added: &[Line],
    out_of_budget: &mut dyn FnMut() -> bool,
) -> Option<Vec<(usize, usize)>> {
    let (n, m) = (removed.len(), added.len());
    // A 1 x 1 run pairs the same either way.
    if n == 0 || m == 0 || (n == 1 && m == 1) || n * m > MAX_PAIR_CANDIDATES {
        return Some(Vec::new());
    }
    // The similar pairs, in (removed, added) order, with their scores.
    let mut candidates: Vec<(usize, usize, u64)> = Vec::new();
    for (i, l) in removed.iter().enumerate() {
        for (j, r) in added.iter().enumerate() {
            if out_of_budget() {
                return None;
            }
            if let Some(score) = similar_score(&l.text, &r.text) {
                candidates.push((i, j, score));
            }
        }
    }
    if candidates.is_empty() {
        return Some(Vec::new());
    }
    // best[i * (m + 1) + j]: the best (pairs, score sum, Modified rows) for
    // removed[i..] and added[j..] when a gap starts at (i, j); `next` is the
    // pair that best starts with (`None`: no more pairs, the rest is a gap).
    let w = m + 1;
    let mut best = vec![(0u32, 0u64, 0usize); (n + 1) * w];
    let mut next: Vec<Option<usize>> = vec![None; (n + 1) * w];
    for i in (0..=n).rev() {
        if out_of_budget() {
            return None;
        }
        for j in (0..=m).rev() {
            let mut top = (0u32, 0u64, (n - i).min(m - j));
            let mut choice = None;
            for (k, &(a, b, s)) in candidates.iter().enumerate() {
                if a < i || b < j {
                    continue;
                }
                let (pairs, sum, rows) = best[(a + 1) * w + b + 1];
                let value = (pairs + 1, sum + s, (a - i).min(b - j) + 1 + rows);
                if value > top {
                    top = value;
                    choice = Some(k);
                }
            }
            best[i * w + j] = top;
            next[i * w + j] = choice;
        }
    }
    let mut pairs = Vec::new();
    let (mut i, mut j) = (0, 0);
    while let Some(k) = next[i * w + j] {
        let (a, b, _) = candidates[k];
        pairs.push((a, b));
        (i, j) = (a + 1, b + 1);
    }
    Some(pairs)
}

/// Splits `s` into lines on `\n` only, each line including its trailing
/// `\n` where present (the last line may lack one). A lone `\r` (not part
/// of a `\r\n` pair) is left embedded in its line's text, never treated as
/// a terminator on its own.
///
/// This matches `serpiff_lang`'s own line-splitting convention exactly (a
/// [`crate::decls::Decl`]'s `start_line`/`end_line` are computed the same
/// way) — deliberately *not* `similar`'s own `diff_lines`/`tokenize_lines`,
/// which treats a lone `\r` as "universal newlines" would (its own line
/// terminator). If it were used here, a lone `\r` anywhere in the file
/// would silently shift every following row's line number relative to
/// `serpiff_lang`'s, desyncing [`crate::decls::align`]'s row-to-
/// declaration mapping (by 1-based line number) from that point on.
pub(crate) fn split_lines(s: &str) -> Vec<&str> {
    if s.is_empty() {
        return Vec::new();
    }
    let mut lines = Vec::new();
    let mut start = 0;
    for (i, b) in s.bytes().enumerate() {
        // `\n` is always a single-byte ASCII char, so `i`/`i + 1` are valid
        // UTF-8 char boundaries to slice at regardless of what other
        // (possibly multi-byte) characters surround it.
        if b == b'\n' {
            lines.push(&s[start..=i]);
            start = i + 1;
        }
    }
    if start < s.len() {
        lines.push(&s[start..]);
    }
    lines
}

/// Diffs two optional text contents, producing a row-oriented [`FileDiff`].
///
/// `base: None` means the file did not exist on the base side (e.g. an added
/// file); `head: None` means it does not exist on the head side (e.g. a
/// deleted file). Both absent yields an empty diff.
///
/// Normalizes leading whitespace in **two stages** (docs/design.md §2
/// "インデントだけの変更" "正規化は 2 段階", Issue #162), for every path —
/// there is no exclusion list, and a language where leading indentation is
/// itself meaningful syntax gets exactly the same treatment as any other:
///
/// 1. Diff `base`/`head`'s lines AS WRITTEN — no normalization at all, the
///    same plain line diff this function ran before #162 existed. An
///    `Equal` change here becomes a `Context` row.
/// 2. Within each contiguous run of `Delete`/`Insert` changes stage 1
///    produced (a "changed region"), diff THAT region's own base/head
///    lines again, this time on their leading-whitespace-stripped text. An
///    `Equal` change in this second pass becomes [`RowKind::Whitespace`] —
///    UNLESS the two original (non-stripped) lines are ALSO byte-identical,
///    in which case it's `Context` instead (see below for why that can
///    still happen here). `Delete`/`Insert` stay `Removed`/`Added`. Both
///    stages produce a list of [`Op`]s, which is streamed into the
///    [`RowBuilder`] at the very end ([`emit_ops`]), so the run pairing into
///    `Modified` (`RowBuilder::finish_with`) is unaffected either way.
///
/// Doing this in two stages — rather than normalizing once and diffing
/// only that — is what keeps `added`/`removed` no larger than the PLAIN
/// (un-normalized) diff's own counts (docs/design.md §2: same as the plain
/// diff for a small change; same or FEWER for a large one — except for the
/// lines [`slide_closing_lines`] moves, one `added`, `removed` and
/// `whitespace` each),
/// and what lets two IDENTICAL original lines end up paired as `Context`
/// even in a case stage 1's own pairing missed. A single-stage diff over
/// already-stripped lines has neither property — it can align an unrelated
/// pair of same-indentation lines ahead of a raw-identical pair sitting
/// right next to them, inflating the changed-line count past what GitHub
/// (or this same function pre-#162) would report for the exact same
/// content (e.g. wrapping a function body in a new block can make the
/// function's own closing brace look `Added` instead of `Context`, even
/// though it's byte-for-byte the same line).
///
/// The "two identical lines" carve-out inside stage 2 matters because
/// stage 1 does NOT always find every identical-line pairing it in
/// principle could: the Myers diff `similar`'s Patience runs inside (to
/// align the unique lines and to fill the gaps between them) uses a
/// heuristic mode that, for a large enough change, deliberately returns a
/// non-minimal (more-changes-than-necessary) edit script rather than
/// spending the time a fully minimal one would need — see [`DIFF_TIMEOUT`]'s own doc for the
/// shared deadline this is bounded by either way. When that happens over
/// the WHOLE file, two identical lines can end up stranded in the same
/// stage-1 region (each its own `Delete`/`Insert`) even though matching
/// them would have shortened the edit script. Stage 2 re-diffs just that
/// region — much smaller, so `similar` is far more likely to actually
/// complete an optimal search on it — and can recover the identical
/// pairing stage 1's heuristic missed, reporting it as `Context`, never
/// `Whitespace` (only a leading-whitespace-only difference is ever
/// `Whitespace`). For a small file/change, stage 1's Myers searches (for
/// the anchors and for the gaps between them) already run to completion
/// without any heuristic shortcuts, so this carve-out is a no-op and the
/// counts match the plain diff's exactly (except where regions are bridged,
/// which can leave fewer, and the lines slid, which add; see below).
///
/// Between the two stages, regions are bridged (docs/design.md §2 "区間を
/// つなぐ", Issue #206): when 1-2 structure-only `Context` lines (see
/// [`is_structural_line`]) sit between two regions, stage 2 is also tried
/// over both regions and those lines together, and kept only if it leaves
/// fewer `Removed`/`Added` lines without losing a `Context` line — so the
/// added/removed counts never grow (see [`stage2_ops`]). Both stages work on
/// a list of [`Op`]s, which [`slide_closing_lines`] then post-processes
/// (docs/design.md §2 "閉じ行のずらし") before it is streamed into the
/// [`RowBuilder`] at the very end.
pub fn diff_text(base: Option<&str>, head: Option<&str>) -> FileDiff {
    let base = base.unwrap_or("");
    let head = head.unwrap_or("");

    let base_lines = split_lines(base);
    let head_lines = split_lines(head);

    // One deadline, shared by stage 1's diff below and every stage-2
    // region's own (`region_ops`) — see `DIFF_TIMEOUT`'s own doc for why
    // this is a single shared `Instant`, not `DIFF_TIMEOUT` worth of fresh
    // budget per call.
    let deadline = Instant::now() + DIFF_TIMEOUT;

    let segments = stage1_segments(&base_lines, &head_lines, deadline);
    let mut ops = stage2_ops(&base_lines, &head_lines, &segments, deadline);
    slide_closing_lines(&base_lines, &head_lines, &mut ops);

    let mut builder = RowBuilder::default();
    emit_ops(&mut builder, &base_lines, &head_lines, &ops);
    builder.finish_with_budget(PAIRING_BUDGET)
}

/// One step of the stage-1 line diff, before stage 2 and the bridging of
/// regions (docs/design.md §2 "区間をつなぐ").
enum Segment {
    /// An `Equal` change: base index, head index.
    Context(usize, usize),
    /// A contiguous run of `Delete`/`Insert` changes ("changed region"):
    /// base indices and head indices, each increasing.
    Region(Vec<usize>, Vec<usize>),
}

/// What a line of the final op list is, before [`RowBuilder`] gets it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpKind {
    Removed,
    Added,
    Context,
    Whitespace,
}

/// One line-level result of stage 2 (or of an unchanged stage-1 line):
/// `base` is set for everything but `Added`, `head` for everything but
/// `Removed`. The whole file's op list is what gets streamed into the
/// [`RowBuilder`] last, so later passes over it (e.g. docs/design.md §2
/// "閉じ行のずらし") slot in just before that.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Op {
    kind: OpKind,
    base: Option<usize>,
    head: Option<usize>,
}

/// Stage 1 of [`diff_text`]'s own doc: the plain line diff as a list of
/// unchanged lines and changed regions.
fn stage1_segments(base_lines: &[&str], head_lines: &[&str], deadline: Instant) -> Vec<Segment> {
    let text_diff = TextDiff::configure()
        .algorithm(LINE_ALGORITHM)
        .deadline(deadline)
        // Our own `split_lines` tokenization plays the same role as
        // `diff_lines`'s internal one; set explicitly since `diff_slices`
        // (used to hand it our own tokenization instead) otherwise leaves
        // this `false`.
        .newline_terminated(true)
        .diff_slices(base_lines, head_lines);

    let mut segments = Vec::new();
    let mut region_base: Vec<usize> = Vec::new();
    let mut region_head: Vec<usize> = Vec::new();
    for change in text_diff.iter_all_changes() {
        match change.tag() {
            ChangeTag::Delete => {
                region_base.push(change.old_index().expect("delete has old_index"));
            }
            ChangeTag::Insert => {
                region_head.push(change.new_index().expect("insert has new_index"));
            }
            ChangeTag::Equal => {
                if !(region_base.is_empty() && region_head.is_empty()) {
                    segments.push(Segment::Region(
                        std::mem::take(&mut region_base),
                        std::mem::take(&mut region_head),
                    ));
                }
                segments.push(Segment::Context(
                    change.old_index().expect("equal has old_index"),
                    change.new_index().expect("equal has new_index"),
                ));
            }
        }
    }
    if !(region_base.is_empty() && region_head.is_empty()) {
        segments.push(Segment::Region(region_base, region_head));
    }
    segments
}

/// Most `Context` lines [`stage2_ops`] bridges between two changed regions
/// (docs/design.md §2 "区間をつなぐ").
const BRIDGE_MAX_CONTEXT: usize = 2;

/// Whether `line` carries only structure (docs/design.md §2 "区間をつなぐ"):
/// no letter or digit at all (a blank line, `}`, `);`), or a bare tag with
/// no attributes (`<a>`, `</a>`). `line` may still carry its trailing newline.
///
/// Letters and digits are judged by [`char::is_alphanumeric`] (Unicode), so a
/// line of Japanese text, say, has content; one of only `。` or `、` does not.
fn is_structural_line(line: &str) -> bool {
    let t = line.trim();
    if !t.chars().any(|c| c.is_alphanumeric()) {
        return true;
    }
    let inner = t
        .strip_prefix("</")
        .or_else(|| t.strip_prefix('<'))
        .and_then(|r| r.strip_suffix('>'));
    matches!(inner, Some(n) if !n.is_empty()
        && n.chars().all(|c| c.is_alphanumeric() || "-_.:".contains(c)))
}

/// The op for an unchanged line pair.
fn context_op(base: usize, head: usize) -> Op {
    Op {
        kind: OpKind::Context,
        base: Some(base),
        head: Some(head),
    }
}

/// Turns stage 1's `segments` into the file's op list: stage 2 inside each
/// changed region, with regions bridged where docs/design.md §2 "区間を
/// つなぐ" allows.
///
/// A run of 1 to [`BRIDGE_MAX_CONTEXT`] `Context` lines that are all
/// [`is_structural_line`] and sit between two regions joins them (and,
/// chained, any further such region after) into one group. For a group the
/// per-region result (A: each region on its own, the lines between stay
/// `Context`) is always built; unless `deadline` has passed, stage 2 is
/// also run once over the whole group, the lines between included (B). B
/// replaces A only when it leaves fewer `Removed`/`Added` lines and no
/// fewer `Context` lines, so the added/removed counts never grow.
///
/// The group is tried as a whole, all or nothing: a chain of three regions
/// is one B run, and if B is not taken, none of its bridges is (no partial
/// bridging of a prefix of the chain). B is not tried when it cannot win: A
/// has no `Removed`/`Added` line, or every region of the group is base-only
/// (or every one is head-only). Then the head (base) lines of B are just the
/// `Context` lines between the regions, B can pair no more lines than there
/// are of those, and A already pairs all of them, so the unpaired count
/// cannot drop.
///
/// Limit: B runs stage 2 over the whole group under the one shared
/// `deadline`, so a big group can use the budget up, and the stage 2 of the
/// regions after it then degrades to the plain replace (see [`region_ops`]).
fn stage2_ops(
    base_lines: &[&str],
    head_lines: &[&str],
    segments: &[Segment],
    deadline: Instant,
) -> Vec<Op> {
    let mut ops = Vec::new();
    let mut i = 0;
    while i < segments.len() {
        match &segments[i] {
            Segment::Context(b, h) => {
                ops.push(context_op(*b, *h));
                i += 1;
                continue;
            }
            Segment::Region(..) => {}
        }

        // Grow the group: the region at `i`, then every (bridgeable context
        // run, region) pair that follows.
        let mut end = i + 1; // exclusive end of the group in `segments`
        loop {
            let run = segments[end..]
                .iter()
                .take(BRIDGE_MAX_CONTEXT + 1)
                .take_while(|s| matches!(s, Segment::Context(..)))
                .count();
            let bridgeable = (1..=BRIDGE_MAX_CONTEXT).contains(&run)
                && matches!(segments.get(end + run), Some(Segment::Region(..)))
                && segments[end..end + run].iter().all(
                    |s| matches!(s, Segment::Context(b, _) if is_structural_line(base_lines[*b])),
                );
            if !bridgeable {
                break;
            }
            end += run + 1;
        }
        let group = &segments[i..end];
        i = end;

        if let [Segment::Region(rb, rh)] = group {
            region_ops(base_lines, head_lines, rb, rh, deadline, &mut ops);
            continue;
        }

        // A: each region on its own.
        let mut a_ops = Vec::new();
        for seg in group {
            match seg {
                Segment::Region(rb, rh) => {
                    region_ops(base_lines, head_lines, rb, rh, deadline, &mut a_ops)
                }
                Segment::Context(b, h) => a_ops.push(context_op(*b, *h)),
            }
        }

        let regions = || {
            group.iter().filter_map(|s| match s {
                Segment::Region(rb, rh) => Some((rb, rh)),
                Segment::Context(..) => None,
            })
        };
        let can_win = a_ops
            .iter()
            .any(|o| matches!(o.kind, OpKind::Removed | OpKind::Added))
            && !regions().all(|(_, rh)| rh.is_empty())
            && !regions().all(|(rb, _)| rb.is_empty());
        if can_win && Instant::now() < deadline {
            // B: the whole group, in-between lines included.
            let (mut gb, mut gh) = (Vec::new(), Vec::new());
            for seg in group {
                match seg {
                    Segment::Region(rb, rh) => {
                        gb.extend_from_slice(rb);
                        gh.extend_from_slice(rh);
                    }
                    Segment::Context(b, h) => {
                        gb.push(*b);
                        gh.push(*h);
                    }
                }
            }
            let mut b_ops = Vec::new();
            region_ops(base_lines, head_lines, &gb, &gh, deadline, &mut b_ops);
            if bridged_is_better(&a_ops, &b_ops) {
                a_ops = b_ops;
            }
        }
        ops.extend(a_ops);
    }
    ops
}

/// Whether the bridged result `b` replaces the per-region result `a`
/// (docs/design.md §2 "区間をつなぐ"): strictly fewer `Removed`/`Added`
/// lines and no fewer `Context` lines.
fn bridged_is_better(a: &[Op], b: &[Op]) -> bool {
    let count = |ops: &[Op]| {
        let unpaired = ops
            .iter()
            .filter(|o| matches!(o.kind, OpKind::Removed | OpKind::Added))
            .count();
        let context = ops.iter().filter(|o| o.kind == OpKind::Context).count();
        (unpaired, context)
    };
    let ((a_unpaired, a_context), (b_unpaired, b_context)) = (count(a), count(b));
    b_unpaired < a_unpaired && b_context >= a_context
}

/// `line` without its trailing newline.
fn without_newline(line: &str) -> &str {
    line.strip_suffix('\n')
        .map(|s| s.strip_suffix('\r').unwrap_or(s))
        .unwrap_or(line)
}

/// The leading spaces and tabs of `line`.
fn indent_of(line: &str) -> &str {
    &line[..line.len() - strip_leading_indent(line).len()]
}

/// The indentation difference of a pair: both indents with their common
/// prefix removed.
fn indent_delta<'a>(base: &'a str, head: &'a str) -> (&'a str, &'a str) {
    let (b, h) = (indent_of(base), indent_of(head));
    let common = b.bytes().zip(h.bytes()).take_while(|(p, q)| p == q).count();
    (&b[common..], &h[common..])
}

/// Whether the run of `Removed`/`Added` ops at the start of `ops` (it ends at
/// the first `Context`/`Whitespace` op) has one of `kind`.
fn run_has(ops: &[Op], kind: OpKind) -> bool {
    ops.iter()
        .take_while(|o| matches!(o.kind, OpKind::Removed | OpKind::Added))
        .any(|o| o.kind == kind)
}

/// Slides closing lines (docs/design.md §2 "閉じ行のずらし", Issue #206).
///
/// After a `Whitespace` op `W`, an `Added` op `X` followed by a `Context` op
/// `C` whose base line equals `X`'s line once both lose their leading
/// whitespace (compared as stage 2 does, newline included), with the lines
/// adjacent on both sides and the same indentation difference as `W`:
/// pair `X` with `C`'s base line as `Whitespace` and make `C`'s head line
/// `Added`. `Removed` is the mirror image. Chains, since the new
/// `Whitespace` is the next op's predecessor. The op count and order stay
/// the same.
///
/// One more condition: the opening side of the closing line must be in the
/// reindented range, i.e. some line of the run of `Whitespace` ops ending at
/// `W` (slid ones included) has the same indentation as `C`'s base line (for
/// `Removed`, the run's head lines against `C`'s head line). Blank lines do
/// not count, and a blank `Context` line does not end the run. The
/// indentations seen in the current run are kept in two sets that are
/// cleared when the run ends, so the pass stays linear.
///
/// And no slide when the run of `Removed`/`Added` ops right after `C` has
/// the opposite kind (a `Removed` for an `Added` slide, an `Added` for a
/// `Removed` one): `C`'s head (base) line becomes `Added` (`Removed`) and
/// would join that run in the [`RowBuilder`], where the pairing could make
/// it a `Modified` with a line that differs by indentation only (against
/// §2) or take a partner away from another line. In a chain the op after
/// `C` is the next closing `Context` for every step but the last, so only
/// the last step can stop: the inner steps stay slid and the outermost
/// closing line looks `Added` one level off, as it would with no slide.
///
/// Why: when a block gets wrapped, its last line is a closing bracket, and
/// stage 1 pairs it with the identical outer one, so the inner closing
/// bracket looks `Added`. Which of the two is the change makes no difference
/// to the number of unpaired lines, so the one that keeps the indentation
/// flow consistent is chosen. Each moved line turns a `Context` into a
/// `Whitespace`, so each slide adds one to `added`, `removed` and
/// `whitespace`. When the opening side is not in the range (only a
/// statement of a function body got wrapped), the outer closing line did
/// not move and stays `Context`.
fn slide_closing_lines<'a>(base_lines: &[&'a str], head_lines: &[&'a str], ops: &mut [Op]) {
    let same_content = |b: usize, h: usize| {
        strip_leading_indent(base_lines[b]) == strip_leading_indent(head_lines[h])
    };
    // Indentations of the non-blank lines of the current `Whitespace` run,
    // base side and head side.
    let mut run_base: HashSet<&'a str> = HashSet::new();
    let mut run_head: HashSet<&'a str> = HashSet::new();
    let note = |op: Op, run_base: &mut HashSet<&'a str>, run_head: &mut HashSet<&'a str>| {
        if let (OpKind::Whitespace, Some(b), Some(h)) = (op.kind, op.base, op.head) {
            if !strip_leading_indent(without_newline(base_lines[b])).is_empty() {
                run_base.insert(indent_of(base_lines[b]));
            }
            if !strip_leading_indent(without_newline(head_lines[h])).is_empty() {
                run_head.insert(indent_of(head_lines[h]));
            }
        } else if let (OpKind::Context, Some(b)) = (op.kind, op.base)
            && strip_leading_indent(without_newline(base_lines[b])).is_empty()
        {
            // A blank line does not end the run.
        } else {
            run_base.clear();
            run_head.clear();
        }
    };
    if let Some(&first) = ops.first() {
        note(first, &mut run_base, &mut run_head);
    }
    let mut i = 1;
    while i + 1 < ops.len() {
        let (p, x, c) = (ops[i - 1], ops[i], ops[i + 1]);
        if let (OpKind::Whitespace, OpKind::Context, Some(bp), Some(hp), Some(by), Some(hy)) =
            (p.kind, c.kind, p.base, p.head, c.base, c.head)
        {
            let want = indent_delta(base_lines[bp], head_lines[hp]);
            match (x.kind, x.base, x.head) {
                (OpKind::Added, _, Some(hx))
                    if hx == hp + 1
                        && by == bp + 1
                        && same_content(by, hx)
                        && indent_delta(base_lines[by], head_lines[hx]) == want
                        && run_base.contains(indent_of(base_lines[by]))
                        && !run_has(&ops[i + 2..], OpKind::Removed) =>
                {
                    ops[i] = Op {
                        kind: OpKind::Whitespace,
                        base: Some(by),
                        head: Some(hx),
                    };
                    ops[i + 1] = Op {
                        kind: OpKind::Added,
                        base: None,
                        head: Some(hy),
                    };
                }
                (OpKind::Removed, Some(bx), _)
                    if bx == bp + 1
                        && hy == hp + 1
                        && same_content(bx, hy)
                        && indent_delta(base_lines[bx], head_lines[hy]) == want
                        && run_head.contains(indent_of(head_lines[hy]))
                        && !run_has(&ops[i + 2..], OpKind::Added) =>
                {
                    ops[i] = Op {
                        kind: OpKind::Whitespace,
                        base: Some(bx),
                        head: Some(hy),
                    };
                    ops[i + 1] = Op {
                        kind: OpKind::Removed,
                        base: Some(by),
                        head: None,
                    };
                }
                _ => {}
            }
        }
        i += 1;
        // After a slide `ops[i - 1]` is the new `Whitespace`, which extends
        // the run; otherwise it is whatever op comes next.
        note(ops[i - 1], &mut run_base, &mut run_head);
    }
}

/// Streams `ops` into `builder`, in order.
fn emit_ops(builder: &mut RowBuilder, base_lines: &[&str], head_lines: &[&str], ops: &[Op]) {
    let base_line = |i: usize| Line {
        number: i as u32 + 1,
        text: strip_newline(base_lines[i]),
    };
    let head_line = |i: usize| Line {
        number: i as u32 + 1,
        text: strip_newline(head_lines[i]),
    };
    for op in ops {
        match (op.kind, op.base, op.head) {
            (OpKind::Removed, Some(b), _) => builder.push_removed(base_line(b)),
            (OpKind::Added, _, Some(h)) => builder.push_added(head_line(h)),
            (OpKind::Context, Some(b), Some(h)) => builder.push_context(base_line(b), head_line(h)),
            (OpKind::Whitespace, Some(b), Some(h)) => {
                builder.push_whitespace(base_line(b), head_line(h))
            }
            _ => unreachable!("op without the lines its kind needs: {op:?}"),
        }
    }
}

/// Stage 2 of [`diff_text`]'s own doc: re-diffs one changed region —
/// `region_base`/`region_head` are indices into `base_lines`/`head_lines`,
/// not lines themselves — on that region's own leading-whitespace-stripped
/// text, appending the result to `ops`. (Also used on a bridged group, see
/// [`stage2_ops`].) A no-op when both are empty.
///
/// `deadline` is `diff_text`'s own single shared [`Instant`] (see
/// [`DIFF_TIMEOUT`]'s own doc) — NOT a fresh `DIFF_TIMEOUT` per region:
/// normalizing can only ever make MORE lines compare equal to each other
/// (never fewer), so a region's own re-diff is not guaranteed to be
/// cheaper than stage 1's already was over the same lines — sharing one
/// deadline, rather than budgeting each region independently, is what
/// actually bounds the total time spent across the whole file. A region
/// whose deadline has already passed by the time this runs still gets
/// diffed (there is no separate "skip stage 2" check here): `similar`
/// itself already treats an exhausted deadline as "stop searching and
/// fall back to a plain replace" (checked against 3.2.0: Patience's
/// preflight sees the expired deadline before looking for any unique
/// line and reports the whole range as one replace, and the
/// `Replace`/`Compact` hooks `TextDiff` wraps around it still split the
/// range's common leading/trailing lines off as `Equal`), which is
/// exactly the "flow the whole region as `Removed`/`Added`" behavior
/// docs/design.md §2 wants once time is up — while still reporting the
/// region's own common leading/trailing lines (compared normalized) — as
/// `Whitespace`, or `Context` when the original lines are identical too.
fn region_ops(
    base_lines: &[&str],
    head_lines: &[&str],
    region_base: &[usize],
    region_head: &[usize],
    deadline: Instant,
    ops: &mut Vec<Op>,
) {
    if region_base.is_empty() && region_head.is_empty() {
        return;
    }

    let base_norm: Vec<&str> = region_base
        .iter()
        .map(|&i| strip_leading_indent(base_lines[i]))
        .collect();
    let head_norm: Vec<&str> = region_head
        .iter()
        .map(|&i| strip_leading_indent(head_lines[i]))
        .collect();

    let region_diff = TextDiff::configure()
        .algorithm(LINE_ALGORITHM)
        .deadline(deadline)
        .newline_terminated(true)
        .diff_slices(&base_norm, &head_norm);

    for change in region_diff.iter_all_changes() {
        match change.tag() {
            ChangeTag::Delete => {
                let bi = region_base[change.old_index().expect("delete has old_index")];
                ops.push(Op {
                    kind: OpKind::Removed,
                    base: Some(bi),
                    head: None,
                });
            }
            ChangeTag::Insert => {
                let hi = region_head[change.new_index().expect("insert has new_index")];
                ops.push(Op {
                    kind: OpKind::Added,
                    base: None,
                    head: Some(hi),
                });
            }
            ChangeTag::Equal => {
                let bi = region_base[change.old_index().expect("equal has old_index")];
                let hi = region_head[change.new_index().expect("equal has new_index")];
                // Two byte-identical original lines are `Context`, even
                // discovered here — see `diff_text`'s own doc for why this
                // can happen (stage 1's own diff, run over the WHOLE file,
                // can fall back to a heuristic, non-minimal alignment for
                // a large enough change and leave them unmatched; this
                // region's own smaller re-diff can then find the match
                // stage 1's heuristic missed).
                let kind = if strip_newline(base_lines[bi]) == strip_newline(head_lines[hi]) {
                    OpKind::Context
                } else {
                    OpKind::Whitespace
                };
                ops.push(Op {
                    kind,
                    base: Some(bi),
                    head: Some(hi),
                });
            }
        }
    }
}

/// Diffs two optional byte contents.
///
/// If either side is present but is not valid UTF-8, or contains a NUL byte,
/// the file is treated as binary: `rows` is empty and both counts are 0.
/// Otherwise just [`diff_text`] over the decoded content — see that
/// function's own doc for the leading-whitespace normalization every
/// caller gets, regardless of path.
pub fn diff_bytes(base: Option<&[u8]>, head: Option<&[u8]>) -> FileDiff {
    match (as_text(base), as_text(head)) {
        (Ok(base_str), Ok(head_str)) => diff_text(base_str, head_str),
        _ => binary_file_diff(),
    }
}

/// The fixed `binary: true` shape [`diff_bytes`] reports for non-UTF-8/
/// NUL-containing content: empty `rows`, every count 0.
fn binary_file_diff() -> FileDiff {
    FileDiff {
        rows: Vec::new(),
        added: 0,
        removed: 0,
        binary: true,
        too_large: false,
        head_sha: None,
        decls: None,
        decls_unavailable: None,
        image: None,
        whitespace: 0,
    }
}

/// Strips leading spaces and tabs (only) from `line` — the "行頭の空白" of
/// docs/design.md §2 "インデントだけの変更". Trailing whitespace is left
/// alone even when `line` still carries its trailing `\n` (as every
/// element of `split_lines`'s output does): trimming only ever removes
/// characters from the front, so this is safe to call before
/// `strip_newline`, not just after.
fn strip_leading_indent(line: &str) -> &str {
    line.trim_start_matches([' ', '\t'])
}

/// Checks `bytes` for binary content in a single pass: `Ok(None)` for an
/// absent side, `Ok(Some(text))` for valid UTF-8 without embedded NULs, or
/// `Err(())` if the side should be treated as binary.
fn as_text(bytes: Option<&[u8]>) -> std::result::Result<Option<&str>, ()> {
    let Some(b) = bytes else {
        return Ok(None);
    };
    if b.contains(&0) {
        return Err(());
    }
    std::str::from_utf8(b).map(Some).map_err(|_| ())
}

/// Prefix of a file-level `viewed_hash` that is a hash of the PR's diff
/// (docs/design.md §6 "保存", Issue #1263). A hash without it is the older
/// whole-file hash.
pub const CHANGE_HASH_PREFIX: &str = "d1:";

/// The hash of one file's merge-base to head line diff (docs/design.md §6
/// "保存"): `d1:` + blake3 hex of, for each run of changed lines, the one
/// unchanged line before it (or a start marker), its `-` lines, its `+`
/// lines, and the one unchanged line after it (or an end marker). No line
/// numbers, so lines the PR does not touch moving around does not change
/// it. Line bytes include their `\n`, so a missing trailing newline counts.
///
/// `None` when the hash cannot be taken: a side is not text (the rule of
/// [`diff_bytes`]) or the diff ran past [`DIFF_TIMEOUT`] (`similar` falls
/// back to a less minimal diff then, which would vary the hash). Uses its
/// own single stage-1 style diff, never [`diff_text`] (its stage 2 and
/// bridging vary the result).
pub fn change_hash(base: Option<&[u8]>, head: Option<&[u8]>) -> Option<String> {
    let base_text = as_text(base).ok()?.unwrap_or("");
    let head_text = as_text(head).ok()?.unwrap_or("");
    let base_lines = split_lines(base_text);
    let head_lines = split_lines(head_text);

    let deadline = Instant::now() + DIFF_TIMEOUT;
    let text_diff = TextDiff::configure()
        .algorithm(LINE_ALGORITHM)
        .deadline(deadline)
        .newline_terminated(true)
        .diff_slices(&base_lines, &head_lines);

    const BEFORE: u8 = b'b';
    const START: u8 = b's';
    const MINUS: u8 = b'-';
    const PLUS: u8 = b'+';
    const AFTER: u8 = b'a';
    const END: u8 = b'e';

    fn put(hasher: &mut blake3::Hasher, tag: u8, line: &str) {
        hasher.update(&[tag]);
        hasher.update(&(line.len() as u64).to_le_bytes());
        hasher.update(line.as_bytes());
    }
    fn finish_hunk(
        hasher: &mut blake3::Hasher,
        before: Option<&str>,
        dels: &mut Vec<&str>,
        ins: &mut Vec<&str>,
        after: Option<&str>,
    ) {
        match before {
            Some(l) => put(hasher, BEFORE, l),
            None => {
                hasher.update(&[START]);
            }
        }
        for l in dels.drain(..) {
            put(hasher, MINUS, l);
        }
        for l in ins.drain(..) {
            put(hasher, PLUS, l);
        }
        match after {
            Some(l) => put(hasher, AFTER, l),
            None => {
                hasher.update(&[END]);
            }
        }
    }

    let mut hasher = blake3::Hasher::new();
    let mut prev_equal: Option<&str> = None;
    let mut hunk_before: Option<&str> = None;
    let mut in_hunk = false;
    let mut dels: Vec<&str> = Vec::new();
    let mut ins: Vec<&str> = Vec::new();
    for change in text_diff.iter_all_changes() {
        let line: &str = change.value();
        match change.tag() {
            ChangeTag::Equal => {
                if in_hunk {
                    finish_hunk(&mut hasher, hunk_before, &mut dels, &mut ins, Some(line));
                    in_hunk = false;
                }
                prev_equal = Some(line);
            }
            tag => {
                if !in_hunk {
                    in_hunk = true;
                    hunk_before = prev_equal;
                }
                if tag == ChangeTag::Delete {
                    dels.push(line);
                } else {
                    ins.push(line);
                }
            }
        }
    }
    if in_hunk {
        finish_hunk(&mut hasher, hunk_before, &mut dels, &mut ins, None);
    }
    // `similar` does not report a deadline hit: treat it as one here.
    if Instant::now() >= deadline {
        return None;
    }
    Some(format!(
        "{CHANGE_HASH_PREFIX}{}",
        hasher.finalize().to_hex()
    ))
}

/// How the lines that changed since a declaration was marked Viewed split
/// between the PR and the base branch (docs/design.md §6 "rebase で base 側だけが
/// 変わった宣言", Issue #1430). Line numbers are 0-based within the unit's own
/// text (`viewed_text` or the current head unit).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ViewedBaseClassification {
    /// Lines of the current head unit that are on the right side of
    /// `viewed_text -> head`, are in the current base too, and that the base
    /// branch added since the Viewed time (`viewed_base_text -> base`): the
    /// base branch added or changed them. A right-side line that is not here
    /// is the PR's (including a base line the PR had removed and restored).
    pub main_right: HashSet<usize>,
    /// Lines of `viewed_text` that are only on the left side of
    /// `viewed_text -> head` and that are the PR's (not in `main_left`).
    pub pr_left: HashSet<usize>,
    /// Lines of `viewed_text` that are only on the left side of
    /// `viewed_text -> head` and that the base branch removed (they were in
    /// `viewed_base_text` and are gone from the current base).
    pub main_left: HashSet<usize>,
    /// Whether any changed line is the PR's: a right-side line the PR added,
    /// or a left-side line the base branch did not remove.
    pub pr_changed: bool,
}

/// One line-level edit of a stage-1 diff: its tag and the line's index on
/// each side that has it.
struct LineOp {
    tag: ChangeTag,
    old: Option<usize>,
    new: Option<usize>,
}

/// The same single stage-1 line diff [`change_hash`] takes (Patience, with
/// `deadline`), as a flat list of edits.
fn line_ops(old: &[&str], new: &[&str], deadline: Instant) -> Vec<LineOp> {
    TextDiff::configure()
        .algorithm(LINE_ALGORITHM)
        .deadline(deadline)
        .newline_terminated(true)
        .diff_slices(old, new)
        .iter_all_changes()
        .map(|c| LineOp {
            tag: c.tag(),
            old: c.old_index(),
            new: c.new_index(),
        })
        .collect()
}

/// Splits the lines that changed from `viewed_text` to `head_now` into the
/// PR's and the base branch's (docs/design.md §6 "行の分類"). With
/// V = `viewed_text` -> `head_now`, P = `base_now` -> `head_now` and
/// B = `viewed_base_text` -> `base_now`:
///
/// - a right-side line of V is the PR's when P also shows it as added, else
///   the base branch's;
/// - a left-side-only line of V is the base branch's when it is in
///   `viewed_base_text` (matched through a `viewed_base_text -> viewed_text`
///   diff, its unchanged lines) and B removed it; otherwise the PR's.
///
/// The fourth diff (`viewed_base_text -> viewed_text`) is the correspondence
/// between a line of `viewed_text` and a line of `viewed_base_text`: lines
/// that stay equal between the two are the same line (a line the PR added
/// before it was viewed has no counterpart and so is the PR's).
///
/// `None` when a side is not text (the rule of [`diff_bytes`]) or a diff ran
/// past [`DIFF_TIMEOUT`] (which would vary the result; the caller then treats
/// the unit as changed by the PR).
pub fn classify_viewed_base(
    viewed_text: &[u8],
    viewed_base_text: &[u8],
    base_now: &[u8],
    head_now: &[u8],
) -> Option<ViewedBaseClassification> {
    classify_viewed_base_until(
        viewed_text,
        viewed_base_text,
        base_now,
        head_now,
        Instant::now() + DIFF_TIMEOUT,
    )
}

/// [`classify_viewed_base`] with its `deadline` given (shared by the four
/// diffs, like [`change_hash`]'s one); a test passes one already past.
pub(crate) fn classify_viewed_base_until(
    viewed_text: &[u8],
    viewed_base_text: &[u8],
    base_now: &[u8],
    head_now: &[u8],
    deadline: Instant,
) -> Option<ViewedBaseClassification> {
    let v = as_text(Some(viewed_text)).ok()??;
    let vb = as_text(Some(viewed_base_text)).ok()??;
    let b = as_text(Some(base_now)).ok()??;
    let h = as_text(Some(head_now)).ok()??;
    let (v, vb, b, h) = (
        split_lines(v),
        split_lines(vb),
        split_lines(b),
        split_lines(h),
    );

    let ops_v = line_ops(&v, &h, deadline);
    let ops_p = line_ops(&b, &h, deadline);
    let ops_b = line_ops(&vb, &b, deadline);
    let ops_vv = line_ops(&vb, &v, deadline);
    // `similar` does not report a deadline hit: treat it as one here.
    if Instant::now() >= deadline {
        return None;
    }

    // Head line -> the current base line it is equal to (P's unchanged lines).
    let head_to_base: std::collections::HashMap<usize, usize> = ops_p
        .iter()
        .filter(|o| o.tag == ChangeTag::Equal)
        .filter_map(|o| Some((o.new?, o.old?)))
        .collect();
    // Current base lines the base branch added since the Viewed time.
    let main_added: HashSet<usize> = ops_b
        .iter()
        .filter(|o| o.tag == ChangeTag::Insert)
        .filter_map(|o| o.new)
        .collect();
    let main_removed: HashSet<usize> = ops_b
        .iter()
        .filter(|o| o.tag == ChangeTag::Delete)
        .filter_map(|o| o.old)
        .collect();
    let viewed_to_viewed_base: std::collections::HashMap<usize, usize> = ops_vv
        .iter()
        .filter(|o| o.tag == ChangeTag::Equal)
        .filter_map(|o| Some((o.new?, o.old?)))
        .collect();

    let mut out = ViewedBaseClassification::default();
    for op in &ops_v {
        match op.tag {
            ChangeTag::Insert => {
                let Some(k) = op.new else { continue };
                if head_to_base.get(&k).is_some_and(|j| main_added.contains(j)) {
                    out.main_right.insert(k);
                } else {
                    out.pr_changed = true;
                }
            }
            ChangeTag::Delete => {
                let Some(i) = op.old else { continue };
                match viewed_to_viewed_base.get(&i) {
                    Some(j) if main_removed.contains(j) => {
                        out.main_left.insert(i);
                    }
                    _ => {
                        out.pr_left.insert(i);
                        out.pr_changed = true;
                    }
                }
            }
            ChangeTag::Equal => {}
        }
    }
    Some(out)
}

/// Strips a single trailing `\n` (and a preceding `\r`, for CRLF input) from
/// a line as produced by `similar`'s line splitting.
fn strip_newline(s: &str) -> String {
    without_newline(s).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Stage 2 over one hand-fed region, straight into `builder`; both
    /// index lists are cleared afterwards.
    fn flush_region(
        builder: &mut RowBuilder,
        base_lines: &[&str],
        head_lines: &[&str],
        region_base: &mut Vec<usize>,
        region_head: &mut Vec<usize>,
        deadline: Instant,
    ) {
        let mut ops = Vec::new();
        region_ops(
            base_lines,
            head_lines,
            region_base,
            region_head,
            deadline,
            &mut ops,
        );
        emit_ops(builder, base_lines, head_lines, &ops);
        region_base.clear();
        region_head.clear();
    }

    #[test]
    fn identical_is_all_context() {
        let d = diff_text(Some("a\nb\nc\n"), Some("a\nb\nc\n"));
        assert_eq!(d.added, 0);
        assert_eq!(d.removed, 0);
        assert!(d.rows.iter().all(|r| r.kind == RowKind::Context));
        assert_eq!(d.rows.len(), 3);
    }

    #[test]
    fn pure_add() {
        let d = diff_text(None, Some("a\nb\n"));
        assert_eq!(d.added, 2);
        assert_eq!(d.removed, 0);
        assert!(d.rows.iter().all(|r| r.kind == RowKind::Added));
        assert!(d.rows.iter().all(|r| r.left.is_none()));
    }

    #[test]
    fn pure_remove() {
        let d = diff_text(Some("a\nb\n"), None);
        assert_eq!(d.added, 0);
        assert_eq!(d.removed, 2);
        assert!(d.rows.iter().all(|r| r.kind == RowKind::Removed));
        assert!(d.rows.iter().all(|r| r.right.is_none()));
    }

    #[test]
    fn both_none_is_empty() {
        let d = diff_text(None, None);
        assert_eq!(d.rows.len(), 0);
        assert_eq!(d.added, 0);
        assert_eq!(d.removed, 0);
    }

    #[test]
    fn modify_pairing_even_runs() {
        // 2 removed lines, 2 added lines -> 2 Modified rows.
        let d = diff_text(Some("x\ny\nz\n"), Some("x\nY\nZ\n"));
        let non_context: Vec<_> = d
            .rows
            .iter()
            .filter(|r| r.kind != RowKind::Context)
            .collect();
        assert_eq!(non_context.len(), 2);
        assert!(non_context.iter().all(|r| r.kind == RowKind::Modified));
        assert_eq!(d.added, 2);
        assert_eq!(d.removed, 2);
    }

    #[test]
    fn modify_pairing_uneven_runs_more_removed() {
        // base has 3 unique lines, head has 1 unique line in that run.
        let d = diff_text(Some("a\nx\ny\nz\nb\n"), Some("a\nX\nb\n"));
        let kinds: Vec<RowKind> = d
            .rows
            .iter()
            .filter(|r| r.kind != RowKind::Context)
            .map(|r| r.kind)
            .collect();
        assert_eq!(
            kinds,
            vec![RowKind::Modified, RowKind::Removed, RowKind::Removed]
        );
        assert_eq!(d.added, 1);
        assert_eq!(d.removed, 3);
    }

    #[test]
    fn modify_pairing_uneven_runs_more_added() {
        let d = diff_text(Some("a\nx\nb\n"), Some("a\nX\nY\nZ\nb\n"));
        let kinds: Vec<RowKind> = d
            .rows
            .iter()
            .filter(|r| r.kind != RowKind::Context)
            .map(|r| r.kind)
            .collect();
        assert_eq!(
            kinds,
            vec![RowKind::Modified, RowKind::Added, RowKind::Added]
        );
        assert_eq!(d.added, 3);
        assert_eq!(d.removed, 1);
    }

    #[test]
    fn trailing_newline_difference_is_a_change() {
        let d = diff_text(Some("a\nb"), Some("a\nb\n"));
        assert!(!d.rows.iter().all(|r| r.kind == RowKind::Context));
    }

    #[test]
    fn lone_carriage_return_does_not_split_a_line() {
        // A lone `\r` (not part of a `\r\n` pair) inside a line must NOT be
        // treated as a line terminator — matching `serpiff_lang`'s own
        // line-splitting (only `\n` ends a line), so declaration row
        // numbers never desync from this diff's. `similar`'s own
        // `diff_lines` would otherwise split "a\rb" into two lines.
        let d = diff_text(Some("a\rb\n"), Some("a\rb\n"));
        assert_eq!(d.rows.len(), 1, "a lone \\r must not start a new row");
        assert_eq!(d.rows[0].left.as_ref().unwrap().text, "a\rb");
        assert_eq!(d.rows[0].right.as_ref().unwrap().text, "a\rb");
        assert!(d.rows[0].kind == RowKind::Context);
    }

    #[test]
    fn lone_carriage_return_line_can_still_be_detected_as_changed() {
        let d = diff_text(Some("a\rb\n"), Some("a\rc\n"));
        assert_eq!(d.rows.len(), 1, "still a single line/row on each side");
        assert_ne!(d.rows[0].kind, RowKind::Context);
    }

    #[test]
    fn diff_bytes_detects_non_utf8_as_binary() {
        let d = diff_bytes(Some(&[0xff, 0xfe]), Some(b"hello"));
        assert!(d.binary);
        assert!(d.rows.is_empty());
        assert_eq!(d.added, 0);
        assert_eq!(d.removed, 0);
    }

    #[test]
    fn diff_bytes_detects_nul_byte_as_binary() {
        let d = diff_bytes(Some(b"a\0b"), None);
        assert!(d.binary);
    }

    #[test]
    fn diff_bytes_valid_utf8_is_text() {
        let d = diff_bytes(Some(b"a\n"), Some(b"a\nb\n"));
        assert!(!d.binary);
        assert_eq!(d.added, 1);
    }

    #[test]
    fn too_large_constructor_is_empty_and_not_binary() {
        let d = FileDiff::too_large();
        assert!(d.too_large);
        assert!(!d.binary);
        assert!(d.rows.is_empty());
        assert_eq!(d.added, 0);
        assert_eq!(d.removed, 0);
    }

    #[test]
    fn ordinary_diffs_are_not_too_large() {
        assert!(!diff_text(Some("a\n"), Some("a\nb\n")).too_large);
        assert!(!diff_bytes(Some(&[0xff]), Some(b"a")).too_large);
    }

    // docs/design.md §2 "インデントだけの変更" (Issue #162).
    mod whitespace_rows {
        use super::*;

        /// The design doc's own example: wrapping an existing element in a
        /// new outer tag reindents everything inside it. Only the two new
        /// tag lines are `Added` in the sense of NOT being paired with any
        /// base line at all — the four reindented lines keep their
        /// content and become `Whitespace`, not `Context` (they're not
        /// byte-identical), but a `Whitespace` row is still a real change,
        /// counted in `added`/`removed` exactly like `Modified` (docs/
        /// design.md §2 "表示だけを変える": counts/status/folding keep
        /// their pre-#162 meaning — only the row pairing and how a
        /// `Whitespace` row is DRAWN change).
        #[test]
        fn wrapping_in_a_new_tag_is_two_added_lines_and_the_rest_whitespace() {
            let base = "<a>\n  <b>x</b>\n  <c>y</c>\n</a>\n";
            let head = "<x>\n  <a>\n    <b>x</b>\n    <c>y</c>\n  </a>\n</x>\n";
            let d = diff_text(Some(base), Some(head));

            // 2 real additions (<x>, </x>) + 4 `Whitespace` rows, each
            // counted in both `added` and `removed`.
            assert_eq!(d.added, 6);
            assert_eq!(d.removed, 4);
            assert_eq!(d.whitespace, 4, "the four reindented lines");

            let added_texts: Vec<&str> = d
                .rows
                .iter()
                .filter(|r| r.kind == RowKind::Added)
                .map(|r| r.right.as_ref().unwrap().text.as_str())
                .collect();
            assert_eq!(added_texts, vec!["<x>", "</x>"]);

            // Every `Whitespace` row keeps each side's ORIGINAL text (not
            // normalized), so nothing about the actual indentation is
            // lost.
            let ws: Vec<(&str, &str)> = d
                .rows
                .iter()
                .filter(|r| r.kind == RowKind::Whitespace)
                .map(|r| {
                    (
                        r.left.as_ref().unwrap().text.as_str(),
                        r.right.as_ref().unwrap().text.as_str(),
                    )
                })
                .collect();
            assert_eq!(
                ws,
                vec![
                    ("<a>", "  <a>"),
                    ("  <b>x</b>", "    <b>x</b>"),
                    ("  <c>y</c>", "    <c>y</c>"),
                    ("</a>", "  </a>"),
                ]
            );
        }

        /// There is no exclusion list (docs/design.md §2): every path
        /// normalizes, including languages where leading indentation is
        /// itself meaningful syntax — normalizing never hides a change
        /// (counts/status/folding already treat `Whitespace` as real), so
        /// there's no reason left to skip it. A reindent that would
        /// actually be WRONG for such a language stands out as its own
        /// `Whitespace` row instead of disappearing into a wall of
        /// unrelated `Modified` rows.
        #[test]
        fn python_like_content_is_normalized_the_same_as_anything_else() {
            let d = diff_text(Some("if x:\n    y\n"), Some("if x:\n        y\n"));
            assert_eq!(d.rows.len(), 2);
            assert_eq!(d.rows[0].kind, RowKind::Context);
            assert_eq!(d.rows[1].kind, RowKind::Whitespace);
            assert_eq!(d.added, 1);
            assert_eq!(d.removed, 1);
            assert_eq!(d.whitespace, 1);
        }

        /// Same for Markdown content: a changed indentation level can
        /// change what's rendered — a separate concern for
        /// `rendered_diff.rs`'s own BLOCK-level pairing (docs/design.md
        /// §19), not for this raw LINE diff, which normalizes
        /// unconditionally like every other path (docs/design.md §2).
        #[test]
        fn markdown_like_content_is_normalized_the_same_as_anything_else() {
            let d = diff_text(Some("- a\n  - b\n"), Some("- a\n    - b\n"));
            assert_eq!(d.rows.len(), 2);
            assert_eq!(d.rows[0].kind, RowKind::Context);
            assert_eq!(d.rows[1].kind, RowKind::Whitespace);
        }

        /// Same for a Makefile-shaped recipe line, where a *leading tab*
        /// is meaningful Make syntax — reindenting the tab away is
        /// exactly the kind of change a reviewer sees flagged as
        /// `Whitespace` rather than having it pass as a plain `Modified`
        /// line with no special callout at all.
        #[test]
        fn makefile_like_content_is_normalized_the_same_as_anything_else() {
            let d = diff_text(Some("target:\n\tcmd\n"), Some("target:\n\t\tcmd\n"));
            assert_eq!(d.rows.len(), 2);
            assert_eq!(d.rows[0].kind, RowKind::Context);
            assert_eq!(d.rows[1].kind, RowKind::Whitespace);
        }

        /// Swapping a leading tab for leading spaces (or vice versa) is
        /// exactly the kind of indentation-only change `Whitespace` exists
        /// to surface as a real change, just not one a reviewer needs to
        /// re-read line by line.
        #[test]
        fn tab_to_space_swap_is_whitespace_and_still_a_real_change() {
            let d = diff_text(Some("\tfoo\n"), Some("    foo\n"));
            assert_eq!(d.added, 1);
            assert_eq!(d.removed, 1);
            assert_eq!(d.whitespace, 1);
            assert_eq!(d.rows.len(), 1);
            assert_eq!(d.rows[0].kind, RowKind::Whitespace);
            assert_eq!(d.rows[0].left.as_ref().unwrap().text, "\tfoo");
            assert_eq!(d.rows[0].right.as_ref().unwrap().text, "    foo");
        }

        /// Trailing whitespace is never stripped for the comparison — a
        /// line whose only difference is TRAILING whitespace stays a plain
        /// `Modified` row (not `Whitespace`), matching docs/design.md §2's
        /// explicit carve-out ("行末の空白は除かない").
        #[test]
        fn trailing_whitespace_only_change_is_a_plain_modified_row() {
            let d = diff_text(Some("foo \n"), Some("foo\n"));
            assert_eq!(d.whitespace, 0);
            assert_eq!(d.added, 1);
            assert_eq!(d.removed, 1);
            assert_eq!(d.rows[0].kind, RowKind::Modified);
        }

        /// A blank line that's ALL whitespace still counts: `"   \n"`
        /// normalizes to the same empty content as `"\n"` (leading-only
        /// stripping removes the whole line), so the pair is `Whitespace`,
        /// not `Context` — the row's own text still keeps the real
        /// (non-empty) original, and it's still counted as a real change.
        #[test]
        fn a_blank_line_that_is_all_whitespace_is_still_a_whitespace_row() {
            let d = diff_text(Some("   \n"), Some("\n"));
            assert_eq!(d.rows.len(), 1);
            assert_eq!(d.rows[0].kind, RowKind::Whitespace);
            assert_eq!(d.rows[0].left.as_ref().unwrap().text, "   ");
            assert_eq!(d.rows[0].right.as_ref().unwrap().text, "");
            assert_eq!(d.whitespace, 1);
            assert_eq!(d.added, 1);
            assert_eq!(d.removed, 1);
        }

        /// CRLF line endings: `strip_newline` already strips a trailing
        /// `\r` before a `\n` (see its own doc) regardless of whether this
        /// diff normalizes leading whitespace, so a `\r\n`-terminated pair
        /// that differs only in LEADING indentation is still correctly
        /// detected as `Whitespace`, with the `\r` never leaking into
        /// either side's `Line.text`.
        #[test]
        fn crlf_line_endings_do_not_break_whitespace_detection() {
            let d = diff_text(Some("  foo\r\n"), Some("    foo\r\n"));
            assert_eq!(d.rows.len(), 1);
            assert_eq!(d.rows[0].kind, RowKind::Whitespace);
            assert_eq!(d.rows[0].left.as_ref().unwrap().text, "  foo");
            assert_eq!(d.rows[0].right.as_ref().unwrap().text, "    foo");
        }

        /// A final line that only gained/lost its trailing newline (on top
        /// of a leading-whitespace difference) is NOT collapsed into
        /// `Whitespace`: normalizing only ever strips LEADING characters,
        /// so `"foo"` (no trailing `\n` at all — this is the file's last,
        /// newline-less line) and `"foo\n"` remain unequal even after
        /// stripping the base side's leading spaces, and the pair is
        /// diffed as a plain change (paired into `Modified` by
        /// `RowBuilder::finish_with`), never `Whitespace`.
        #[test]
        fn trailing_newline_presence_keeps_a_reindented_final_line_as_a_plain_modified_row() {
            let d = diff_text(Some("  foo"), Some("foo\n"));
            assert_eq!(d.rows.len(), 1);
            assert_eq!(d.rows[0].kind, RowKind::Modified);
            assert_eq!(d.whitespace, 0);
            assert_eq!(d.added, 1);
            assert_eq!(d.removed, 1);
        }

        /// `RowBuilder`'s Removed/Added run (`finish_with`) is a run interrupted by
        /// ANY non-pending row — a `Whitespace` row (an `Equal` change,
        /// same as `Context`) must flush and separate a pending run the
        /// same way `Context` already does, so a `Removed` row followed by
        /// a reindented-but-otherwise-unchanged line followed by an
        /// `Added` row stays three distinct rows (`Removed`, `Whitespace`,
        /// `Added`) rather than the `Removed`/`Added` accidentally pairing
        /// across the `Whitespace` row into a single `Modified` row.
        #[test]
        fn a_whitespace_row_flushes_pending_between_a_removed_and_an_added_row() {
            // base: "x" (removed) then "  y" (reindented to "    y" on head).
            // head: "    y" then "z" (added).
            let d = diff_text(Some("x\n  y\n"), Some("    y\nz\n"));
            let kinds: Vec<RowKind> = d.rows.iter().map(|r| r.kind).collect();
            assert_eq!(
                kinds,
                vec![RowKind::Removed, RowKind::Whitespace, RowKind::Added],
                "a Whitespace row must not let Removed/Added pair across it: {:#?}",
                d.rows
            );
            // 1 real removal ("x") + 1 from the Whitespace row = 2; same
            // for added ("z" + the Whitespace row).
            assert_eq!(d.added, 2);
            assert_eq!(d.removed, 2);
            assert_eq!(d.whitespace, 1);
        }

        /// `diff_bytes` normalizes the same way `diff_text` does, once
        /// both sides are confirmed to be text.
        #[test]
        fn diff_bytes_normalizes_too() {
            let d = diff_bytes(Some(b"\tfoo\n"), Some(b"    foo\n"));
            assert_eq!(d.whitespace, 1);
            assert_eq!(d.added, 1);
            assert_eq!(d.removed, 1);
            assert!(!d.binary);
        }

        /// A binary `diff_bytes` reports `whitespace: 0`, same as every
        /// other count.
        #[test]
        fn diff_bytes_binary_has_zero_whitespace() {
            let d = diff_bytes(Some(&[0xff, 0xfe]), Some(b"hello"));
            assert!(d.binary);
            assert_eq!(d.whitespace, 0);
        }
    }

    // docs/design.md §2 "インデントだけの変更" "正規化は 2 段階": stage 1
    // (a plain, un-normalized diff) decides row PAIRING first; stage 2
    // only ever refines the pairing WITHIN a region stage 1 already
    // called "changed" — never touching an `Equal` (`Context`) stage 1
    // already found. These tests exercise that split directly (review
    // a1: a single-stage, normalized-only diff can pair an unrelated line
    // ahead of a raw-identical one sitting right next to it, inflating
    // the changed-line count past what a plain diff — and GitHub — would
    // report for the exact same content).
    mod two_stage_pairing {
        use super::*;

        /// The plain, un-normalized line diff's own added/removed counts
        /// — `diff_text`'s exact configuration (algorithm/tokenization),
        /// just with no stage 2 at all. Used below to check `diff_text`'s
        /// own counts against "the plain diff"'s (docs/design.md §2: the
        /// same count for a small change, the same OR FEWER for a large
        /// one where `similar`'s own heuristic mode returns a non-minimal
        /// stage-1 alignment — plus one `added`, `removed` and `whitespace`
        /// per line `slide_closing_lines` moves; see `diff_text`'s own doc). A
        /// deliberately separate reimplementation (not a refactor of
        /// `diff_text` into a `normalize: bool` parameter), so this cross-
        /// check doesn't just compare a shared bug against itself.
        fn raw_added_removed(base: &str, head: &str) -> (u32, u32) {
            let base_lines = split_lines(base);
            let head_lines = split_lines(head);
            let text_diff = TextDiff::configure()
                .algorithm(LINE_ALGORITHM)
                .timeout(DIFF_TIMEOUT)
                .newline_terminated(true)
                .diff_slices(&base_lines, &head_lines);
            let mut added = 0u32;
            let mut removed = 0u32;
            for change in text_diff.iter_all_changes() {
                match change.tag() {
                    ChangeTag::Delete => removed += 1,
                    ChangeTag::Insert => added += 1,
                    ChangeTag::Equal => {}
                }
            }
            (added, removed)
        }

        /// Wrapping a function body's one statement in a new `if` block:
        /// only `if c {`/the if-block's own closing `}` are real additions
        /// — the function's OWN closing `}` (byte-identical on both
        /// sides) must stay `Context`, not turn into `Added` the way a
        /// single-stage normalized-only diff would (it can't tell "this
        /// `}` matches that `}`" once both have been stripped down to the
        /// same normalized `}`, alongside a DIFFERENT normalized `}` one
        /// line up — it's free to pair either one first). `a();`'s
        /// reindent is the only `Whitespace` row.
        #[test]
        fn wrapping_a_statement_in_a_new_block_keeps_the_unrelated_closing_brace_as_context() {
            let base = "fn f() {\n    a();\n}\n";
            let head = "fn f() {\n    if c {\n        a();\n    }\n}\n";
            let d = diff_text(Some(base), Some(head));

            assert_eq!(d.added, 3, "if-open, if-close, and a();'s reindent");
            assert_eq!(d.removed, 1, "just a();'s reindent");
            assert_eq!(d.whitespace, 1);
            assert_eq!(
                raw_added_removed(base, head),
                (3, 1),
                "must match the plain diff's own counts"
            );

            let kinds: Vec<RowKind> = d.rows.iter().map(|r| r.kind).collect();
            assert_eq!(
                kinds,
                vec![
                    RowKind::Context,    // fn f() {
                    RowKind::Added,      // if c {
                    RowKind::Whitespace, // a();
                    RowKind::Added,      // (if-block's) }
                    RowKind::Context,    // (fn's own) }
                ],
                "{:#?}",
                d.rows
            );
            let last = d.rows.last().unwrap();
            assert_eq!(last.kind, RowKind::Context);
            assert_eq!(last.left.as_ref().unwrap().text, "}");
            assert_eq!(last.right.as_ref().unwrap().text, "}");
        }

        /// The exact reverse of the above (unwrapping instead of
        /// wrapping): the function's own closing `}` is STILL `Context`,
        /// symmetrically.
        #[test]
        fn unwrapping_a_statement_from_a_block_keeps_the_unrelated_closing_brace_as_context() {
            let base = "fn f() {\n    if c {\n        a();\n    }\n}\n";
            let head = "fn f() {\n    a();\n}\n";
            let d = diff_text(Some(base), Some(head));

            assert_eq!(d.added, 1);
            assert_eq!(d.removed, 3);
            assert_eq!(d.whitespace, 1);
            assert_eq!(raw_added_removed(base, head), (1, 3));

            let last = d.rows.last().unwrap();
            assert_eq!(last.kind, RowKind::Context);
            assert_eq!(last.left.as_ref().unwrap().text, "}");
            assert_eq!(last.right.as_ref().unwrap().text, "}");
        }

        /// A second, more minimal version of the same bug (review a1's own
        /// example): base has TWO closing-brace-ish lines already
        /// (`"}"` and `"  }"`); head drops the first, keeping the SECOND
        /// one byte-identical. A plain diff removes exactly the first `"}"`
        /// (GitHub would show `-1`); a single-stage normalized-only diff
        /// instead matches base's `"  }"` against head's `"  }"` by
        /// POSITION-after-stripping rather than by content, leaving the
        /// truly-identical `"  }"` pair unrecognized and reporting the
        /// wrong shape.
        #[test]
        fn dropping_a_line_ahead_of_an_identical_survivor_only_removes_the_dropped_line() {
            let base = "a\n}\n  }\nb\n";
            let head = "a\n  }\nb\n";
            let d = diff_text(Some(base), Some(head));

            assert_eq!(d.added, 0);
            assert_eq!(d.removed, 1);
            assert_eq!(
                d.whitespace, 0,
                "no reindent here at all, just a plain removal"
            );
            assert_eq!(raw_added_removed(base, head), (0, 1));

            let kinds: Vec<RowKind> = d.rows.iter().map(|r| r.kind).collect();
            assert_eq!(
                kinds,
                vec![
                    RowKind::Context,
                    RowKind::Removed,
                    RowKind::Context,
                    RowKind::Context
                ],
                "{:#?}",
                d.rows
            );
            assert_eq!(d.rows[2].left.as_ref().unwrap().text, "  }");
            assert_eq!(d.rows[2].right.as_ref().unwrap().text, "  }");
        }

        /// The exact reverse: ADDING a line ahead of the identical survivor.
        #[test]
        fn adding_a_line_ahead_of_an_identical_survivor_only_adds_the_new_line() {
            let base = "a\n  }\nb\n";
            let head = "a\n}\n  }\nb\n";
            let d = diff_text(Some(base), Some(head));

            assert_eq!(d.added, 1);
            assert_eq!(d.removed, 0);
            assert_eq!(d.whitespace, 0);
            assert_eq!(raw_added_removed(base, head), (1, 0));
        }

        /// Two identical lines ("dup") in the base: the first gets
        /// reindented (a genuine `Whitespace` pair against head's own
        /// first line), the second is left byte-identical to head's own
        /// second line. Confirms the two "dup" occurrences don't get
        /// cross-matched — each pairs with its own counterpart, and the
        /// byte-identical pair is `Context`, never `Whitespace` or
        /// anything else, even though a same-content line appears twice
        /// nearby.
        #[test]
        fn two_identical_lines_each_pair_with_their_own_counterpart() {
            let base = "dup\ndup\n";
            let head = "  dup\ndup\n";
            let d = diff_text(Some(base), Some(head));

            assert_eq!(d.added, 1);
            assert_eq!(d.removed, 1);
            assert_eq!(d.whitespace, 1);
            assert_eq!(raw_added_removed(base, head), (1, 1));

            let context_rows: Vec<&DiffRow> = d
                .rows
                .iter()
                .filter(|r| r.kind == RowKind::Context)
                .collect();
            assert_eq!(context_rows.len(), 1, "{:#?}", d.rows);
            assert_eq!(context_rows[0].left.as_ref().unwrap().text, "dup");
            assert_eq!(context_rows[0].right.as_ref().unwrap().text, "dup");

            let ws_rows: Vec<&DiffRow> = d
                .rows
                .iter()
                .filter(|r| r.kind == RowKind::Whitespace)
                .collect();
            assert_eq!(ws_rows.len(), 1, "{:#?}", d.rows);
            assert_eq!(ws_rows[0].left.as_ref().unwrap().text, "dup");
            assert_eq!(ws_rows[0].right.as_ref().unwrap().text, "  dup");
        }

        /// docs/design.md §2's own HTML example, with counts/shape now
        /// pinned exactly (the `whitespace_rows` module's own copy of this
        /// example only checks `added`/`removed`/`whitespace` and the
        /// `Whitespace` rows' texts — this one additionally cross-checks
        /// against the plain diff's own counts).
        #[test]
        fn the_design_docs_html_example_matches_the_plain_diff() {
            let base = "<a>\n  <b>x</b>\n  <c>y</c>\n</a>\n";
            let head = "<x>\n  <a>\n    <b>x</b>\n    <c>y</c>\n  </a>\n</x>\n";
            let d = diff_text(Some(base), Some(head));
            assert_eq!((d.added, d.removed), raw_added_removed(base, head));
        }

        /// Same example, with a blank line inserted in the middle of the
        /// wrapped content (between the two originally-adjacent child
        /// elements) — a blank line is itself unchanged content (`""` on
        /// both sides, once normalized — but also unchanged even RAW,
        /// since an empty line has no leading whitespace to begin with),
        /// so it must land as `Context`, splitting the wrapped content
        /// into two separate changed regions rather than one.
        #[test]
        fn the_design_docs_html_example_with_a_blank_line_in_the_middle() {
            let base = "<a>\n  <b>x</b>\n\n  <c>y</c>\n</a>\n";
            let head = "<x>\n  <a>\n    <b>x</b>\n\n    <c>y</c>\n  </a>\n</x>\n";
            let d = diff_text(Some(base), Some(head));

            assert_eq!((d.added, d.removed), raw_added_removed(base, head));
            assert_eq!(d.whitespace, 4);

            let blank_row = d
                .rows
                .iter()
                .find(|r| r.left.as_ref().is_some_and(|l| l.text.is_empty()))
                .expect("a blank-line row");
            assert_eq!(blank_row.kind, RowKind::Context);
            assert_eq!(blank_row.right.as_ref().unwrap().text, "");
        }

        /// A `Context` row stage 1 already decided is never revisited by
        /// stage 2 — a genuinely unrelated, unchanged line sitting right
        /// next to a real change stays `Context` regardless of what else
        /// in the file gets reindented.
        #[test]
        fn a_context_row_next_to_a_real_change_stays_context() {
            let base = "unchanged\nfn f() {\n    a();\n}\n";
            let head = "unchanged\nfn f() {\n    if c {\n        a();\n    }\n}\n";
            let d = diff_text(Some(base), Some(head));
            assert_eq!(d.rows[0].kind, RowKind::Context);
            assert_eq!(d.rows[0].left.as_ref().unwrap().text, "unchanged");
            assert_eq!(d.rows[0].right.as_ref().unwrap().text, "unchanged");
        }

        /// `added`/`removed` matching the plain diff's own counts, across
        /// a spread of small inputs (the ones above, plus a couple more).
        /// docs/design.md §2: the general relationship is "same or fewer"
        /// (plus the lines `slide_closing_lines` moves, none in these
        /// inputs) — these inputs are all small enough that stage 1
        /// never needs `similar`'s heuristic shortcut, so exact equality
        /// is expected for every one of them (see `raw_added_removed`'s
        /// own doc for when it can legitimately drop below this).
        #[test]
        fn added_removed_always_matches_the_plain_diff_across_many_inputs() {
            let cases: &[(&str, &str)] = &[
                (
                    "fn f() {\n    a();\n}\n",
                    "fn f() {\n    if c {\n        a();\n    }\n}\n",
                ),
                (
                    "fn f() {\n    if c {\n        a();\n    }\n}\n",
                    "fn f() {\n    a();\n}\n",
                ),
                ("a\n}\n  }\nb\n", "a\n  }\nb\n"),
                ("a\n  }\nb\n", "a\n}\n  }\nb\n"),
                (
                    "<a>\n  <b>x</b>\n  <c>y</c>\n</a>\n",
                    "<x>\n  <a>\n    <b>x</b>\n    <c>y</c>\n  </a>\n</x>\n",
                ),
                (
                    "<a>\n  <b>x</b>\n\n  <c>y</c>\n</a>\n",
                    "<x>\n  <a>\n    <b>x</b>\n\n    <c>y</c>\n  </a>\n</x>\n",
                ),
                ("a\nb\nc\n", "a\nb\nc\n"),
                ("a\nb\nc\n", "x\ny\nz\n"),
                (
                    "unchanged\nfn f() {\n    a();\n}\n",
                    "unchanged\nfn f() {\n    if c {\n        a();\n    }\n}\n",
                ),
            ];
            for (base, head) in cases {
                let d = diff_text(Some(base), Some(head));
                assert_eq!(
                    (d.added, d.removed),
                    raw_added_removed(base, head),
                    "base={base:?} head={head:?}"
                );
            }
        }
    }

    /// Bridging two changed regions over 1-2 structure-only `Context` lines
    /// (docs/design.md §2 "区間をつなぐ", Issue #206).
    mod bridging_regions {
        use super::*;

        /// Plain `diff_text`, but with stage 2 (and the bridging) running
        /// against `stage2_deadline` instead of the shared live one.
        fn diff_with_stage2_deadline(base: &str, head: &str, stage2_deadline: Instant) -> FileDiff {
            let base_lines = split_lines(base);
            let head_lines = split_lines(head);
            let live = Instant::now() + DIFF_TIMEOUT;
            let segments = stage1_segments(&base_lines, &head_lines, live);
            let ops = stage2_ops(&base_lines, &head_lines, &segments, stage2_deadline);
            let mut builder = RowBuilder::default();
            emit_ops(&mut builder, &base_lines, &head_lines, &ops);
            builder.finish_with_budget(PAIRING_BUDGET)
        }

        fn kinds(d: &FileDiff) -> Vec<RowKind> {
            d.rows.iter().map(|r| r.kind).collect()
        }

        const UNWRAP_BASE: &str = "<x>\n  <a>\n    <b/>\n  </a>\n</x>\n<a>\n  <c/>\n</a>\n";
        const UNWRAP_HEAD: &str = "<a>\n  <b/>\n</a>\n<a>\n  <c/>\n</a>\n";

        /// Removing a wrapper whose neighbour is a lone `<a>` Context line:
        /// stage 1 splits the change in two around that line; bridged, the
        /// `<a>` `<b/>` `</a>` block is found as indentation-only rows.
        #[test]
        fn a_structural_line_between_two_regions_lets_them_be_bridged() {
            let d = diff_text(Some(UNWRAP_BASE), Some(UNWRAP_HEAD));
            assert_eq!(
                kinds(&d),
                vec![
                    RowKind::Removed,    // <x>
                    RowKind::Whitespace, // <a>
                    RowKind::Whitespace, // <b/>
                    RowKind::Whitespace, // </a>
                    RowKind::Removed,    // </x>
                    RowKind::Context,    // <a>
                    RowKind::Context,    // <c/>
                    RowKind::Context,    // </a>
                ],
                "{:#?}",
                d.rows
            );
            assert_eq!((d.added, d.removed, d.whitespace), (3, 5, 3));
        }

        /// Regression test: the reverse (wrapping instead of unwrapping) has
        /// a single stage-1 changed region, so the bridging never comes into
        /// play; it was already as good as it gets and stays the same.
        #[test]
        fn wrapping_is_unchanged_by_bridging() {
            let (base, head) = (UNWRAP_HEAD, UNWRAP_BASE);
            assert_eq!(runs_between_regions(base, head), Vec::<usize>::new());
            let d = diff_text(Some(base), Some(head));
            assert_eq!((d.added, d.removed, d.whitespace), (5, 3, 3));
        }

        /// Three regions joined by two bridges are one group, tried as a
        /// whole: both `<a>` blocks come out as indentation-only rows.
        #[test]
        fn a_chain_of_regions_is_bridged_as_one_group() {
            let base = "<x>\n  <a>\n    <b/>\n  </a>\n</x>\n<a>\n</a>\n\
                        <x>\n  <a>\n    <d/>\n  </a>\n</x>\n<a>\n</a>\n";
            let head = "<a>\n  <b/>\n</a>\n<a>\n</a>\n<a>\n  <d/>\n</a>\n<a>\n</a>\n";
            assert_eq!(runs_between_regions(base, head), vec![1, 1]);
            let d = diff_text(Some(base), Some(head));
            use RowKind::*;
            assert_eq!(
                kinds(&d),
                vec![
                    Removed, Whitespace, Whitespace, Whitespace,
                    Removed, // <x> <a> <b/> </a> </x>
                    Context, Context, // <a> </a>
                    Removed, Whitespace, Whitespace, Whitespace,
                    Removed, // <x> <a> <d/> </a> </x>
                    Context, Context, // <a> </a>
                ],
                "{:#?}",
                d.rows
            );
            assert_eq!((d.added, d.removed, d.whitespace), (6, 10, 6));
            let off = unbridged(base, head);
            assert_eq!((off.added, off.removed, off.whitespace), (6, 10, 0));
        }

        /// Bridging that leaves the same number of `Removed`/`Added` lines
        /// is not taken, even when its rows differ. Stage 1 gives
        /// `Region([], [a, "  }"])`, `Context(})`, `Region(["", a, a], [])`;
        /// A leaves 5 unpaired lines and 1 `Context` line (the `}`), and B
        /// also does, but with different lines. So only the "strictly fewer"
        /// condition keeps the rows those of the unbridged diff, with the
        /// `}` still the `Context` row.
        #[test]
        fn a_bridge_that_pairs_no_more_lines_is_not_taken() {
            let base = "}\n\na\na\n";
            let head = "a\n  }\n}\n";
            assert_eq!(runs_between_regions(base, head), vec![1]);
            let d = diff_text(Some(base), Some(head));
            assert_eq!(d.rows, unbridged(base, head).rows);
            assert_eq!(d.rows[2].kind, RowKind::Context, "{:#?}", d.rows);
            assert_eq!(d.rows[2].left.as_ref().unwrap().text, "}");
        }

        /// The lengths of the `Context` runs stage 1 leaves directly between
        /// two changed regions, so the tests below can show they really
        /// build the shape they claim to.
        fn runs_between_regions(base: &str, head: &str) -> Vec<usize> {
            let (bl, hl) = (split_lines(base), split_lines(head));
            let segments = stage1_segments(&bl, &hl, Instant::now() + DIFF_TIMEOUT);
            let mut runs = Vec::new();
            let mut i = 0;
            while i < segments.len() {
                if matches!(segments[i], Segment::Region(..)) {
                    let run = segments[i + 1..]
                        .iter()
                        .take_while(|s| matches!(s, Segment::Context(..)))
                        .count();
                    if matches!(segments.get(i + 1 + run), Some(Segment::Region(..))) {
                        runs.push(run);
                    }
                }
                i += 1;
            }
            runs
        }

        /// The diff with the bridging attempt switched off (an expired
        /// deadline skips it).
        fn unbridged(base: &str, head: &str) -> FileDiff {
            diff_with_stage2_deadline(base, head, Instant::now() - Duration::from_secs(1))
        }

        /// A `Context` line with content between the regions is never
        /// bridged: same rows as without the bridging, for the very input
        /// shape that bridges when that line is a bare tag.
        #[test]
        fn a_context_line_with_content_is_not_bridged() {
            let shape = |between: &str| {
                (
                    format!("<x>\n  {between}\n    <b/>\n  </a>\n</x>\n{between}\n  <c/>\n</a>\n"),
                    format!("{between}\n  <b/>\n</a>\n{between}\n  <c/>\n</a>\n"),
                )
            };
            let (base, head) = shape("<a>");
            assert_ne!(
                diff_text(Some(&base), Some(&head)).rows,
                unbridged(&base, &head).rows,
                "control: a bare tag bridges"
            );
            for between in ["foo();", "<a href=\"x\">"] {
                let (base, head) = shape(between);
                assert_eq!(runs_between_regions(&base, &head), vec![1], "{between}");
                let d = diff_text(Some(&base), Some(&head));
                let off = unbridged(&base, &head);
                assert_eq!(d.rows, off.rows, "{between}");
                assert_eq!(
                    (d.added, d.removed, d.whitespace),
                    (off.added, off.removed, off.whitespace)
                );
            }
        }

        /// Three `Context` lines between the regions are too many, even if
        /// all of them are structural; with two lines the same shape
        /// bridges.
        #[test]
        fn three_context_lines_between_the_regions_are_not_bridged() {
            let two = (
                "<x>\n  <a>\n  <q>\n    <b/>\n  </a>\n</x>\n<a>\n<q>\n  <c/>\n</a>\n",
                "<a>\n<q>\n  <b/>\n</a>\n<a>\n<q>\n  <c/>\n</a>\n",
            );
            assert_eq!(runs_between_regions(two.0, two.1), vec![2]);
            assert_ne!(
                diff_text(Some(two.0), Some(two.1)).rows,
                unbridged(two.0, two.1).rows,
                "control: two lines bridge"
            );

            let three = (
                "<x>\n  <a>\n  <q>\n  <r>\n    <b/>\n  </a>\n</x>\n<a>\n<q>\n<r>\n  <c/>\n</a>\n",
                "<a>\n<q>\n<r>\n  <b/>\n</a>\n<a>\n<q>\n<r>\n  <c/>\n</a>\n",
            );
            assert_eq!(runs_between_regions(three.0, three.1), vec![3]);
            assert_eq!(
                diff_text(Some(three.0), Some(three.1)).rows,
                unbridged(three.0, three.1).rows
            );
        }

        /// With the deadline already passed, the bridging is not even tried:
        /// the result is the per-region one (here: no `Whitespace` at all
        /// for the `<a>` block), while a live deadline finds the bridge.
        #[test]
        fn an_expired_deadline_skips_the_bridging_attempt() {
            let live =
                diff_with_stage2_deadline(UNWRAP_BASE, UNWRAP_HEAD, Instant::now() + DIFF_TIMEOUT);
            assert_eq!(live.whitespace, 3);

            let past = Instant::now() - Duration::from_secs(1);
            let late = diff_with_stage2_deadline(UNWRAP_BASE, UNWRAP_HEAD, past);
            assert_eq!(late.whitespace, 0, "{:#?}", late.rows);
            assert_eq!((late.added, late.removed), (3, 5));
        }

        /// Bridging would leave fewer `Removed`/`Added` lines here (the
        /// `<b>` lines would line up as indentation-only changes), but only
        /// by giving up the `<b>` `Context` row, so it is not taken: that
        /// row stays `Context`, and nothing becomes `Whitespace`.
        #[test]
        fn a_bridge_that_would_cost_a_context_row_is_not_taken() {
            let base = "  <b>\n  <b>\n  <a>\n<b>\n";
            let head = "  }\n<b>\n}\n<a>\n}\n\n  }\n  x\n";
            assert_eq!(runs_between_regions(base, head), vec![1]);
            let d = diff_text(Some(base), Some(head));
            assert_eq!(d.whitespace, 0, "{:#?}", d.rows);
            assert_eq!(
                kinds(&d),
                vec![
                    RowKind::Modified,
                    RowKind::Removed,
                    RowKind::Removed,
                    RowKind::Context,
                    RowKind::Added,
                    RowKind::Added,
                    RowKind::Added,
                    RowKind::Added,
                    RowKind::Added,
                    RowKind::Added,
                ]
            );
            assert_eq!(d.rows[3].left.as_ref().unwrap().text, "<b>");
        }

        fn op(kind: OpKind) -> Op {
            Op {
                kind,
                base: None,
                head: None,
            }
        }

        /// The bridged result is taken only for strictly fewer
        /// `Removed`/`Added` lines AND no fewer `Context` lines.
        #[test]
        fn the_bridged_result_must_not_lose_context_lines_or_gain_unpaired_ones() {
            use OpKind::*;
            let a = [op(Removed), op(Added), op(Context), op(Context)];
            // fewer unpaired, same context: taken
            assert!(bridged_is_better(
                &a,
                &[op(Removed), op(Context), op(Context)]
            ));
            // fewer unpaired but one Context line fewer: not taken
            assert!(!bridged_is_better(
                &a,
                &[op(Removed), op(Whitespace), op(Context)]
            ));
            // same unpaired count: not taken, whatever the rest
            assert!(!bridged_is_better(
                &a,
                &[
                    op(Removed),
                    op(Added),
                    op(Context),
                    op(Context),
                    op(Context)
                ]
            ));
            // more Context and fewer unpaired: taken
            assert!(bridged_is_better(
                &a,
                &[op(Context), op(Context), op(Context)]
            ));
        }

        /// Structure-only lines: no letters or digits, or a bare tag.
        #[test]
        fn structural_lines() {
            for l in [
                "}",
                "  };\n",
                "",
                "\n",
                "   ",
                ")",
                "<a>",
                "</a>",
                "  <div>\n",
                "</div>",
                "<my-tag.x:y_z>",
                "<>",
                "}\r\n",
                "。",
            ] {
                assert!(is_structural_line(l), "{l:?}");
            }
            for l in [
                "foo",
                "foo();",
                "<a href=\"x\">",
                "<a/>",
                "<a b>",
                "</a b>",
                "<br />",
                "x = 1",
                "} else {",
                "<!-- c -->",
                "</>x",
                "あ",
            ] {
                assert!(!is_structural_line(l), "{l:?}");
            }
        }
    }

    /// Sliding closing lines (docs/design.md §2 "閉じ行のずらし", Issue #206).
    mod closing_line_slide {
        use super::*;

        fn kinds(d: &FileDiff) -> Vec<RowKind> {
            d.rows.iter().map(|r| r.kind).collect()
        }

        fn counts(d: &FileDiff) -> (u32, u32, u32) {
            (d.added, d.removed, d.whitespace)
        }

        const GO_BASE: &str = "func Sum(xs []int) int {\n\ts := 0\n\tfor _, x := range xs {\n\t\ts += x\n\t}\n\treturn s\n}\n";
        const GO_WRAPPED: &str = "func Sum(xs []int) int {\n\ts := 0\n\tif len(xs) > 0 {\n\t\tfor _, x := range xs {\n\t\t\ts += x\n\t\t}\n\t}\n\treturn s\n}\n";

        fn texts(r: &DiffRow) -> (Option<&str>, Option<&str>) {
            (
                r.left.as_ref().map(|l| l.text.as_str()),
                r.right.as_ref().map(|l| l.text.as_str()),
            )
        }

        /// Wrapping the `for` in an `if`: the head's `\t}` closing the `if`
        /// is `Added` and the base's `\t}` (closing the `for`) pairs with
        /// the head's `\t\t}` as `Whitespace`; without the slide it would be
        /// (4, 2, 2) with the `\t\t}` as `Added`.
        #[test]
        fn wrapping_a_go_loop_pairs_its_closing_brace_with_the_indented_one() {
            let d = diff_text(Some(GO_BASE), Some(GO_WRAPPED));
            use RowKind::*;
            assert_eq!(
                kinds(&d),
                vec![
                    Context, Context, Added, Whitespace, Whitespace, Whitespace, Added, Context,
                    Context
                ],
                "{:#?}",
                d.rows
            );
            assert_eq!(counts(&d), (5, 3, 3));
            assert_eq!(texts(&d.rows[5]), (Some("\t}"), Some("\t\t}")));
            assert_eq!(texts(&d.rows[6]), (None, Some("\t}")));
        }

        /// The reverse: (3, 5, 3) instead of (2, 4, 2).
        #[test]
        fn unwrapping_a_go_loop_is_the_mirror_image() {
            let d = diff_text(Some(GO_WRAPPED), Some(GO_BASE));
            use RowKind::*;
            assert_eq!(
                kinds(&d),
                vec![
                    Context, Context, Removed, Whitespace, Whitespace, Whitespace, Removed,
                    Context, Context
                ],
                "{:#?}",
                d.rows
            );
            assert_eq!(counts(&d), (3, 5, 3));
            assert_eq!(texts(&d.rows[5]), (Some("\t\t}"), Some("\t}")));
            assert_eq!(texts(&d.rows[6]), (Some("\t}"), None));
        }

        /// Two nested blocks wrapped at once: both closing braces slide
        /// (the chain), so five lines are `Whitespace` instead of three.
        #[test]
        fn two_closing_braces_slide_in_a_chain() {
            let base = "func F() {\n\tfor {\n\t\tif x {\n\t\t\ta()\n\t\t}\n\t}\n\treturn\n}\n";
            let head = "func F() {\n\tif c {\n\t\tfor {\n\t\t\tif x {\n\t\t\t\ta()\n\t\t\t}\n\t\t}\n\t}\n\treturn\n}\n";
            let d = diff_text(Some(base), Some(head));
            use RowKind::*;
            assert_eq!(
                kinds(&d),
                vec![
                    Context, Added, Whitespace, Whitespace, Whitespace, Whitespace, Whitespace,
                    Added, Context, Context
                ],
                "{:#?}",
                d.rows
            );
            assert_eq!(counts(&d), (7, 5, 5));
            assert_eq!(texts(&d.rows[5]), (Some("\t\t}"), Some("\t\t\t}")));
            assert_eq!(texts(&d.rows[6]), (Some("\t}"), Some("\t\t}")));
            assert_eq!(texts(&d.rows[7]), (None, Some("\t}")));

            let r = diff_text(Some(head), Some(base));
            assert_eq!(counts(&r), (5, 7, 5));
            assert_eq!(r.rows[7].kind, RowKind::Removed);
        }

        /// Wrapping a JSX `<div>` in another `<div className="w">`: the
        /// wrapper's `  </div>` is the `Added` one, and the inner
        /// `</div>` pairs with the base's, since the base's `<div>` (the
        /// opening side) is in the reindented range.
        #[test]
        fn wrapping_jsx_in_a_div_slides_the_closing_tag() {
            let base = "<main>\n  <div>\n    <p/>\n  </div>\n</main>\n";
            let head = "<main>\n  <div className=\"w\">\n    <div>\n      <p/>\n    </div>\n  </div>\n</main>\n";
            let d = diff_text(Some(base), Some(head));
            use RowKind::*;
            assert_eq!(
                kinds(&d),
                vec![
                    Context, Added, Whitespace, Whitespace, Whitespace, Added, Context
                ],
                "{:#?}",
                d.rows
            );
            assert_eq!(counts(&d), (5, 3, 3));
            assert_eq!(texts(&d.rows[4]), (Some("  </div>"), Some("    </div>")));

            let r = diff_text(Some(head), Some(base));
            assert_eq!(counts(&r), (3, 5, 3));
        }

        /// The b1 XML examples, whose closing line has no equal `Context`
        /// to slide onto, keep their counts.
        #[test]
        fn the_xml_wrap_and_unwrap_are_unchanged() {
            let wrapped = "<x>\n  <a>\n    <b/>\n  </a>\n</x>\n<a>\n  <c/>\n</a>\n";
            let plain = "<a>\n  <b/>\n</a>\n<a>\n  <c/>\n</a>\n";
            assert_eq!(counts(&diff_text(Some(plain), Some(wrapped))), (5, 3, 3));
            assert_eq!(counts(&diff_text(Some(wrapped), Some(plain))), (3, 5, 3));
        }

        /// Only a statement of a function body wrapped: the opening side of
        /// the function's `}` (`fn f() {`) is not in the reindented range, so
        /// the `}` stays `Context` (see also the `two_stage_pairing` tests of
        /// the same shape, in both directions).
        #[test]
        fn a_closing_line_whose_opening_side_is_outside_the_range_is_not_slid() {
            let plain = "fn f() {\n    a();\n}\n";
            let wrapped = "fn f() {\n    if c {\n        a();\n    }\n}\n";
            let d = diff_text(Some(plain), Some(wrapped));
            assert_eq!(counts(&d), (3, 1, 1));
            assert_eq!(d.rows.last().unwrap().kind, RowKind::Context);
            let r = diff_text(Some(wrapped), Some(plain));
            assert_eq!(counts(&r), (1, 3, 1));
            assert_eq!(r.rows.last().unwrap().kind, RowKind::Context);
        }

        /// `diff_text` without the closing-line slide.
        fn without_slide(base: &str, head: &str) -> FileDiff {
            let (bl, hl) = (split_lines(base), split_lines(head));
            let deadline = Instant::now() + DIFF_TIMEOUT;
            let segments = stage1_segments(&bl, &hl, deadline);
            let ops = stage2_ops(&bl, &hl, &segments, deadline);
            let mut builder = RowBuilder::default();
            emit_ops(&mut builder, &bl, &hl, &ops);
            builder.finish_with_budget(PAIRING_BUDGET)
        }

        /// A slide would make the `Context` line's other side join the
        /// `Removed`/`Added` run that follows it (of the opposite kind) in the
        /// `RowBuilder`, where it can be paired by mistake. So no slide: the
        /// rows are those without the slide.
        #[test]
        fn no_slide_when_an_opposite_run_follows_the_context_line() {
            let cases = [
                (
                    "    if c {\n        x();\n    }\n    }\n}\n",
                    "    <s>\n        if c {\n            x();\n        }\n        }\n    }\n    </s>\n",
                ),
                (
                    "    if c\n        x\n    end\n    end\nend\n",
                    "    begin\n        if c\n            x\n        end\n        end\n    end\n    rescue\n",
                ),
                (
                    "fn a() {\n    x();\n}\n})\n",
                    "mod m {\n    fn a() {\n        x();\n    }\n}\n}]\n",
                ),
            ];
            for (base, head) in cases {
                let d = diff_text(Some(base), Some(head));
                assert_eq!(d.rows, without_slide(base, head).rows, "{base:?} {head:?}");
            }
            // The third one keeps `})` against `}]` as a pair.
            let d = diff_text(Some(cases[2].0), Some(cases[2].1));
            assert!(
                d.rows
                    .iter()
                    .any(|r| r.kind == RowKind::Modified && texts(r) == (Some("})"), Some("}]"))),
                "{:#?}",
                d.rows
            );
            // And no `Modified` row pairs lines that differ by indentation only.
            for (base, head) in &cases[..2] {
                let d = diff_text(Some(base), Some(head));
                assert!(
                    d.rows.iter().all(|r| r.kind != RowKind::Modified
                        || r.left
                            .as_ref()
                            .unwrap()
                            .text
                            .trim_start_matches([' ', '\t'])
                            != r.right
                                .as_ref()
                                .unwrap()
                                .text
                                .trim_start_matches([' ', '\t'])),
                    "{:#?}",
                    d.rows
                );
            }
        }

        /// A run of the SAME kind right after (an `Added` line after an
        /// `Added` slide) does not stop the slide.
        #[test]
        fn a_following_run_of_the_same_kind_does_not_stop_the_slide() {
            let head = GO_WRAPPED.replace("\t}\n\treturn", "\t}\n\tlog()\n\treturn");
            let d = diff_text(Some(GO_BASE), Some(&head));
            assert_eq!(counts(&d), (6, 3, 3), "{:#?}", d.rows);
            assert_eq!(texts(&d.rows[5]), (Some("\t}"), Some("\t\t}")));
            assert_eq!(counts(&without_slide(GO_BASE, &head)), (5, 2, 2));
        }

        /// The bridging of regions (b1) runs first, and the slide works on
        /// its result: the two regions here are joined over the structural
        /// `</a>` line, which leaves `  </a>` `Whitespace` and then a
        /// `Removed` `  <a>` before the identical `<a>`.
        #[test]
        fn the_slide_runs_on_a_bridged_result() {
            let base = "</a>\n  </a>\n  <a>\n<a>\n";
            let head = "<c/>\n</a>\n</a>\n</a>\n<a>\n";
            let (bl, hl) = (split_lines(base), split_lines(head));
            let deadline = Instant::now() + DIFF_TIMEOUT;
            let segments = stage1_segments(&bl, &hl, deadline);
            let mut per_region = Vec::new();
            for seg in &segments {
                match seg {
                    Segment::Context(b, h) => per_region.push(context_op(*b, *h)),
                    Segment::Region(rb, rh) => {
                        region_ops(&bl, &hl, rb, rh, deadline, &mut per_region)
                    }
                }
            }
            let bridged = stage2_ops(&bl, &hl, &segments, deadline);
            assert_ne!(bridged, per_region, "control: the bridge is taken");

            let d = diff_text(Some(base), Some(head));
            use RowKind::*;
            assert_eq!(
                kinds(&d),
                vec![Added, Added, Context, Whitespace, Whitespace, Removed],
                "{:#?}",
                d.rows
            );
            assert_eq!(counts(&d), (4, 3, 2));
            assert_eq!(counts(&without_slide(base, head)), (3, 2, 1));
        }

        /// A blank line inside the wrapped block does not end the
        /// `Whitespace` run, so the `if`'s closing brace still slides.
        #[test]
        fn a_blank_line_inside_the_block_does_not_stop_the_slide() {
            let base = "fn f() {\n    if x {\n        a();\n\n        b();\n    }\n}\n";
            let head = "fn f() {\n    if c {\n        if x {\n            a();\n\n            b();\n        }\n    }\n}\n";
            let d = diff_text(Some(base), Some(head));
            assert_eq!(counts(&d), (6, 4, 4), "{:#?}", d.rows);
            assert_eq!(texts(&d.rows[6]), (Some("    }"), Some("        }")));
            assert_eq!(texts(&d.rows[7]), (None, Some("    }")));
            let r = diff_text(Some(head), Some(base));
            assert_eq!(counts(&r), (4, 6, 4), "{:#?}", r.rows);
        }

        /// The run of `Whitespace` rows is forgotten once it ends: here the
        /// only indentation changed is that of `x();` far above, so the
        /// closing `}` (no indentation) has no opening side in the range.
        #[test]
        fn a_whitespace_run_that_has_ended_is_forgotten() {
            let base = "x();\nfn f() {\n    a();\n}\n";
            let head = "  x();\nfn f() {\n    if c {\n        a();\n    }\n}\n";
            let d = diff_text(Some(base), Some(head));
            let last = d.rows.last().unwrap();
            assert_eq!(last.kind, RowKind::Context, "{:#?}", d.rows);
            assert_eq!(texts(last), (Some("}"), Some("}")));
            assert_eq!(counts(&d), (4, 2, 2));
        }

        /// A blank line's own indentation is not counted as the opening
        /// side's: the head's blank line has 8 spaces, the closing `}` none.
        #[test]
        fn the_indentation_of_a_blank_line_is_not_counted() {
            let base = "fn f() {\n    a();\n\n    b();\n}\n";
            let head = "fn f() {\n    if c {\n        a();\n        \n        b();\n    }\n}\n";
            let d = diff_text(Some(base), Some(head));
            let last = d.rows.last().unwrap();
            assert_eq!(last.kind, RowKind::Context, "{:#?}", d.rows);
            assert_eq!(texts(last), (Some("}"), Some("}")));
            assert_eq!(counts(&d), (5, 3, 3));
        }

        /// Appending a function after a `}` is no slide: no `Whitespace`
        /// row precedes.
        #[test]
        fn a_new_function_after_a_closing_brace_is_not_slid() {
            let d = diff_text(
                Some("fn f() {\n    a();\n}\n"),
                Some("fn f() {\n    a();\n}\nfn g() {\n    b();\n}\n"),
            );
            assert_eq!(counts(&d), (3, 0, 0));
        }

        /// A closing line whose indentation difference differs from the
        /// preceding `Whitespace` row's (4 for `a();`, 2 for the `}`) stays
        /// as it is.
        #[test]
        fn a_different_indent_difference_is_not_slid() {
            let d = diff_text(
                Some("fn f() {\n    a();\n}\n"),
                Some("fn f() {\n    if c {\n        a();\n  }\n}\n"),
            );
            use RowKind::*;
            assert_eq!(
                kinds(&d),
                vec![Context, Added, Whitespace, Added, Context],
                "{:#?}",
                d.rows
            );
            assert_eq!(counts(&d), (3, 1, 1));
        }

        /// A new line after a `Whitespace` row only slides when a `Context`
        /// line with the same content follows (here `z();` follows).
        #[test]
        fn a_following_context_line_with_other_content_is_not_slid() {
            let d = diff_text(
                Some("fn f() {\n    a();\n    z();\n}\n"),
                Some("fn f() {\n    if c {\n        a();\n    }\n    z();\n}\n"),
            );
            assert_eq!(counts(&d), (3, 1, 1));
        }
    }

    // Line alignment (docs/design.md §2 "行の対応", Issue #660).
    mod line_alignment {
        use super::*;

        /// Issue #660: removing one paragraph and adding a same-shaped one
        /// further down. Myers keeps the blank lines matched instead, which
        /// pairs `The banner goes after this line.` against both image
        /// lines and turns it into a change; Patience
        /// anchors on the lines that are unique on both sides, so the
        /// sentence stays `Context` and only the two image lines change.
        /// Reduced from noi/serpiff-examples `md-image-marks/guide.md`
        /// (8c93964 -> 20e2c83).
        #[test]
        fn a_removed_paragraph_and_an_added_one_do_not_drag_a_shared_line_into_the_change() {
            let base = "## b5\n\nThe old logo is below.\n\n![logo](images/logo-old.png)\n\n\
                        The banner goes after this line.\n\n## b6\n";
            let head = "## b5\n\nThe old logo is below.\n\nThe banner goes after this line.\n\n\
                        ![banner](images/banner.png)\n\n## b6\n";
            let d = diff_text(Some(base), Some(head));

            let kind_of = |text: &str| {
                d.rows
                    .iter()
                    .find(|r| {
                        [&r.left, &r.right]
                            .iter()
                            .any(|l| l.as_ref().is_some_and(|l| l.text == text))
                    })
                    .map(|r| r.kind)
            };
            assert_eq!(
                kind_of("The banner goes after this line."),
                Some(RowKind::Context),
                "{:#?}",
                d.rows
            );
            assert_eq!(
                kind_of("![logo](images/logo-old.png)"),
                Some(RowKind::Removed)
            );
            assert_eq!(
                kind_of("![banner](images/banner.png)"),
                Some(RowKind::Added)
            );
            assert_eq!((d.removed, d.added), (2, 2));
        }
    }

    // Calls `region_ops` (stage 2, via the `flush_region` helper at the top of this
    // module) directly, rather than through `diff_text`, so these can hand it a
    // region/deadline shape that would be awkward to coax `diff_text`'s own
    // stage-1 pass into producing.
    mod region_ops_directly {
        use super::*;

        /// A region containing a byte-identical base/head pair (`"dup"`
        /// on both sides) that stage 1 left unmatched (hand-fed here
        /// directly, standing in for whatever reason stage 1 didn't pair
        /// them — see `diff_text`'s own doc for the real one: its
        /// heuristic mode, for a large enough change) becomes `Context`,
        /// not counted in `added`/`removed` — same as `diff_text`'s own
        /// Context branch, exercised directly rather than through a
        /// contrived whole-file input.
        #[test]
        fn a_region_with_a_byte_identical_pair_promotes_it_to_context() {
            let base_lines = vec!["a\n", "dup\n"];
            let head_lines = vec!["dup\n", "c\n"];
            let deadline = Instant::now() + DIFF_TIMEOUT;
            let mut builder = RowBuilder::default();
            let mut region_base = vec![0usize, 1usize];
            let mut region_head = vec![0usize, 1usize];
            flush_region(
                &mut builder,
                &base_lines,
                &head_lines,
                &mut region_base,
                &mut region_head,
                deadline,
            );
            let diff = builder.finish_with_budget(PAIRING_BUDGET);

            assert_eq!(diff.rows.len(), 3, "{:#?}", diff.rows);
            assert_eq!(diff.rows[0].kind, RowKind::Removed);
            assert_eq!(diff.rows[0].left.as_ref().unwrap().text, "a");
            assert_eq!(
                diff.rows[1].kind,
                RowKind::Context,
                "the byte-identical dup/dup pair must be Context, not Whitespace/Removed/Added: {:#?}",
                diff.rows
            );
            assert_eq!(diff.rows[1].left.as_ref().unwrap().text, "dup");
            assert_eq!(diff.rows[1].right.as_ref().unwrap().text, "dup");
            assert_eq!(diff.rows[2].kind, RowKind::Added);
            assert_eq!(diff.rows[2].right.as_ref().unwrap().text, "c");
            assert_eq!(diff.added, 1, "the Context row must not count");
            assert_eq!(diff.removed, 1);
            assert_eq!(diff.whitespace, 0);

            // Both index lists are cleared once the region's been flushed.
            assert!(region_base.is_empty());
            assert!(region_head.is_empty());
        }

        /// A region whose shared `deadline` has ALREADY passed by the
        /// time `region_ops` runs still gets diffed (there is no "skip
        /// stage 2 outright" branch — see `region_ops`'s own doc), but
        /// `similar` itself gives up searching for a match once its own
        /// deadline check fires and falls back to a plain replace: the
        /// whole region flows straight through as `Removed`/`Added`, with
        /// no `Context`/`Whitespace` at all — even for a pair (`"a"`/`"b"`
        /// swapped) a LIVE deadline would have paired one side of. This
        /// leans on `similar` 3.2's Patience preflight checking the
        /// deadline before it looks for any unique line (and so before any
        /// Myers search); if an upgrade changes that order, this test is
        /// the one that notices.
        #[test]
        fn a_region_past_its_deadline_flows_as_removed_and_added_with_no_match_found() {
            let base_lines = vec!["a\n", "b\n"];
            let head_lines = vec!["b\n", "a\n"];
            let past_deadline = Instant::now() - Duration::from_secs(1);
            let mut builder = RowBuilder::default();
            let mut region_base = vec![0usize, 1usize];
            let mut region_head = vec![0usize, 1usize];
            flush_region(
                &mut builder,
                &base_lines,
                &head_lines,
                &mut region_base,
                &mut region_head,
                past_deadline,
            );
            let diff = builder.finish_with_budget(PAIRING_BUDGET);

            assert!(
                diff.rows.iter().all(|r| matches!(
                    r.kind,
                    RowKind::Removed | RowKind::Added | RowKind::Modified
                )),
                "an already-expired deadline must never produce Context/Whitespace: {:#?}",
                diff.rows
            );
            assert_eq!(diff.added, 2);
            assert_eq!(diff.removed, 2);
            assert_eq!(diff.whitespace, 0);
        }

        /// Sanity check for the test above: the SAME swapped region, with
        /// a live (far-future) deadline, DOES find a match — confirming
        /// the expired-deadline test isn't just describing this input's
        /// only possible outcome.
        #[test]
        fn the_same_swapped_region_with_a_live_deadline_finds_a_match() {
            let base_lines = vec!["a\n", "b\n"];
            let head_lines = vec!["b\n", "a\n"];
            let deadline = Instant::now() + DIFF_TIMEOUT;
            let mut builder = RowBuilder::default();
            let mut region_base = vec![0usize, 1usize];
            let mut region_head = vec![0usize, 1usize];
            flush_region(
                &mut builder,
                &base_lines,
                &head_lines,
                &mut region_base,
                &mut region_head,
                deadline,
            );
            let diff = builder.finish_with_budget(PAIRING_BUDGET);

            assert!(
                diff.rows.iter().any(|r| r.kind == RowKind::Context),
                "a live deadline should find the shared line as Context: {:#?}",
                diff.rows
            );
        }
    }

    /// Which removed line pairs with which added line by how alike they are
    /// (docs/design.md §2 "行内差分", Issue #228 stage p2).
    mod similar_pairing {
        use super::*;

        fn lines(texts: &[&str], first_number: u32) -> Vec<Line> {
            texts
                .iter()
                .zip(first_number..)
                .map(|(t, number)| Line {
                    number,
                    text: t.to_string(),
                })
                .collect()
        }

        /// Runs one removed/added run through `RowBuilder::finish_with` and shows each
        /// row as `left | right` (a missing side empty).
        fn pair_up(removed: &[&str], added: &[&str]) -> Vec<String> {
            pair_up_with(removed, added, &mut || false)
        }

        fn pair_up_with(
            removed: &[&str],
            added: &[&str],
            out_of_budget: &mut dyn FnMut() -> bool,
        ) -> Vec<String> {
            let mut builder = RowBuilder::default();
            for l in lines(removed, 1) {
                builder.push_removed(l);
            }
            for r in lines(added, 1) {
                builder.push_added(r);
            }
            let diff = builder.finish_with(out_of_budget);
            diff.rows
                .iter()
                .map(|r| {
                    let side =
                        |l: &Option<Line>| l.as_ref().map_or(String::new(), |l| l.text.clone());
                    format!("{} | {}", side(&r.left), side(&r.right))
                })
                .collect()
        }

        #[test]
        fn an_inserted_line_no_longer_shifts_every_pair() {
            let rows = pair_up(
                &["alpha one", "beta two", "gamma three"],
                &[
                    "something else entirely",
                    "alpha one!",
                    "beta two!",
                    "gamma three!",
                ],
            );
            assert_eq!(
                rows,
                [
                    " | something else entirely",
                    "alpha one | alpha one!",
                    "beta two | beta two!",
                    "gamma three | gamma three!",
                ]
            );
        }

        #[test]
        fn a_run_without_similar_lines_pairs_head_to_head_as_before() {
            let rows = pair_up(&["alpha", "beta"], &["one", "two", "three"]);
            assert_eq!(rows, ["alpha | one", "beta | two", " | three"]);
        }

        #[test]
        fn what_is_left_between_chosen_pairs_pairs_from_the_top() {
            let rows = pair_up(
                &["first line", "qq", "rr", "last line"],
                &["first line!", "zz", "last line!"],
            );
            assert_eq!(
                rows,
                [
                    "first line | first line!",
                    "qq | zz",
                    "rr | ",
                    "last line | last line!"
                ]
            );
        }

        #[test]
        fn equal_counts_prefer_the_larger_similarity_sum() {
            // One pair either way; the identical line is the more similar one.
            let rows = pair_up(&["abcd ef"], &["abcd xx", "abcd ef"]);
            assert_eq!(rows, [" | abcd xx", "abcd ef | abcd ef"]);
        }

        #[test]
        fn the_pair_count_comes_before_the_similarity_sum() {
            // Two 0.5 pairs (r0~a0, r1~a1) beat the one identical pair
            // (r0~a1) that would cross them.
            let rows = pair_up(&["xx.yy!", "abcd ef"], &["xx.zz?", "abcd ef"]);
            assert_eq!(rows, ["xx.yy! | xx.zz?", "abcd ef | abcd ef"]);
            // Crossing candidates: one pair either way, the identical one
            // has the larger similarity.
            let rows = pair_up(&["abcd ef", "xx.yy!"], &["xx.zz?", "abcd ef"]);
            assert_eq!(rows, [" | xx.zz?", "abcd ef | abcd ef", "xx.yy! | "]);
        }

        /// `k` unrelated added lines, then `n` added lines each a little
        /// changed from the `n` removed lines: matched, the unrelated ones
        /// stand alone; head to head, every removed line meets an unrelated one.
        fn shifted(n: usize, k: usize) -> (Vec<String>, Vec<String>) {
            let removed: Vec<String> = (0..n)
                .map(|i| format!("item number {i} of the list"))
                .collect();
            let mut added = vec!["zzz qqq".to_string(); k];
            added.extend(removed.iter().map(|r| format!("{r}!")));
            (removed, added)
        }

        fn refs(v: &[String]) -> Vec<&str> {
            v.iter().map(String::as_str).collect()
        }

        #[test]
        fn a_run_of_2500_candidates_is_matched_and_2525_is_not() {
            for (k, matched) in [(75, true), (76, false)] {
                let (removed, added) = shifted(25, k);
                let rows = pair_up(&refs(&removed), &refs(&added));
                assert_eq!(rows.len(), 25 + k);
                let first_pair = "item number 0 of the list | item number 0 of the list!";
                assert_eq!(rows.iter().any(|r| r == first_pair), matched, "k = {k}");
            }
        }

        /// The lines that belong together are paired even when that leaves
        /// a lone added line before the pair and a lone removed line after it
        /// (one more Split row than head to head).
        #[test]
        fn a_pair_may_leave_lone_lines_on_both_sides() {
            let rows = pair_up(&["abcd ef", "uu"], &["vv", "abcd ef!"]);
            assert_eq!(rows, [" | vv", "abcd ef | abcd ef!", "uu | "]);
        }

        /// A line inserted at the top and one removed at the bottom: the
        /// changed lines still meet their new versions.
        #[test]
        fn an_insert_at_the_top_and_a_delete_at_the_bottom_still_pair_by_similarity() {
            let rows = pair_up(
                &["alpha one", "beta two", "gamma three"],
                &["zzz qqq", "alpha one!", "beta two!"],
            );
            assert_eq!(
                rows,
                [
                    " | zzz qqq",
                    "alpha one | alpha one!",
                    "beta two | beta two!",
                    "gamma three | ",
                ]
            );
        }

        /// For small runs, the chosen pairs reach the best (similar pairs,
        /// similarity sum, `Modified` rows) over every monotone choice of
        /// similar pairs, found here by brute force.
        /// (similar pairs, similarity sum, `Modified` rows) of a choice.
        type PairsValue = (u32, u64, usize);
        type ValueOf<'a> = dyn Fn(&[(usize, usize)]) -> PairsValue + 'a;

        #[test]
        fn small_runs_get_the_best_choice_by_brute_force() {
            let mut seed: u64 = 7;
            let mut next = move |bound: usize| {
                seed = seed
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                (seed >> 33) as usize % bound
            };
            let words = ["alpha", "beta", "x", "=", "(", "12"];
            for round in 0..300 {
                let (n, m) = (1 + next(5), 1 + next(5));
                let mut text = || -> String {
                    (0..(1 + next(3)))
                        .map(|_| words[next(words.len())])
                        .collect::<Vec<_>>()
                        .join(" ")
                };
                let removed_texts: Vec<String> = (0..n).map(|_| text()).collect();
                let added_texts: Vec<String> = (0..m).map(|_| text()).collect();
                let removed = lines(
                    &removed_texts.iter().map(String::as_str).collect::<Vec<_>>(),
                    1,
                );
                let added = lines(
                    &added_texts.iter().map(String::as_str).collect::<Vec<_>>(),
                    1,
                );
                let score = |i: usize, j: usize| similar_score(&removed[i].text, &added[j].text);
                // The value of a list of pairs (strictly increasing in both).
                let value = |pairs: &[(usize, usize)]| {
                    let sum: u64 = pairs.iter().map(|&(i, j)| score(i, j).unwrap()).sum();
                    let (mut pi, mut pj, mut rows) = (0, 0, 0);
                    for &(i, j) in pairs {
                        rows += (i - pi).min(j - pj) + 1;
                        (pi, pj) = (i + 1, j + 1);
                    }
                    rows += (n - pi).min(m - pj);
                    (pairs.len() as u32, sum, rows)
                };
                // Best value over every strictly increasing subset of the
                // similar cells.
                fn best(
                    n: usize,
                    m: usize,
                    from: (usize, usize),
                    chosen: &mut Vec<(usize, usize)>,
                    cells: &dyn Fn(usize, usize) -> bool,
                    value: &ValueOf,
                ) -> PairsValue {
                    let mut top = value(chosen);
                    for i in from.0..n {
                        for j in from.1..m {
                            if cells(i, j) {
                                chosen.push((i, j));
                                top = top.max(best(n, m, (i + 1, j + 1), chosen, cells, value));
                                chosen.pop();
                            }
                        }
                    }
                    top
                }
                let want = best(
                    n,
                    m,
                    (0, 0),
                    &mut Vec::new(),
                    &|i, j| score(i, j).is_some(),
                    &value,
                );
                let got = similar_pairs(&removed, &added, &mut || false).unwrap();
                assert!(got.windows(2).all(|w| w[0].0 < w[1].0 && w[0].1 < w[1].1));
                // A 1 x 1 run is left to head-to-head (same result either way).
                if n == 1 && m == 1 {
                    continue;
                }
                assert_eq!(value(&got), want, "round {round}: {removed:?} {added:?}");
            }
        }

        #[test]
        fn a_spent_budget_pairs_head_to_head() {
            let rows = pair_up_with(
                &["alpha one", "beta two"],
                &["something else entirely", "alpha one!", "beta two!"],
                &mut || true,
            );
            assert_eq!(
                rows,
                [
                    "alpha one | something else entirely",
                    "beta two | alpha one!",
                    " | beta two!",
                ]
            );
        }

        /// Two runs; the budget runs out during the second run's search: the
        /// first run is paired by similarity, the second and all after head
        /// to head.
        #[test]
        fn a_budget_that_runs_out_midway_keeps_the_earlier_runs_and_stops_the_rest() {
            let mut builder = RowBuilder::default();
            let run = |b: &mut RowBuilder, base: u32| {
                b.push_removed(Line {
                    number: base,
                    text: "alpha one".into(),
                });
                b.push_removed(Line {
                    number: base + 1,
                    text: "beta two".into(),
                });
                for (k, t) in ["something else entirely", "alpha one!", "beta two!"]
                    .iter()
                    .enumerate()
                {
                    b.push_added(Line {
                        number: base + k as u32,
                        text: t.to_string(),
                    });
                }
            };
            run(&mut builder, 1);
            builder.push_context(
                Line {
                    number: 3,
                    text: "same".into(),
                },
                Line {
                    number: 4,
                    text: "same".into(),
                },
            );
            run(&mut builder, 10);
            builder.push_context(
                Line {
                    number: 12,
                    text: "same".into(),
                },
                Line {
                    number: 13,
                    text: "same".into(),
                },
            );
            run(&mut builder, 20);
            // The first run's search asks 9 times (2 x 3 pairs, 3 rows of the
            // table); allow 12.
            let mut asked = 0;
            let diff = builder.finish_with(&mut || {
                asked += 1;
                asked > 12
            });
            let shape: Vec<(RowKind, Option<u32>, Option<u32>)> = diff
                .rows
                .iter()
                .map(|r| {
                    (
                        r.kind,
                        r.left.as_ref().map(|l| l.number),
                        r.right.as_ref().map(|l| l.number),
                    )
                })
                .collect();
            assert_eq!(
                shape,
                [
                    // Run 1: matched by similarity.
                    (RowKind::Added, None, Some(1)),
                    (RowKind::Modified, Some(1), Some(2)),
                    (RowKind::Modified, Some(2), Some(3)),
                    (RowKind::Context, Some(3), Some(4)),
                    // Run 2: the budget ran out in it, head to head.
                    (RowKind::Modified, Some(10), Some(10)),
                    (RowKind::Modified, Some(11), Some(11)),
                    (RowKind::Added, None, Some(12)),
                    (RowKind::Context, Some(12), Some(13)),
                    // Run 3: head to head without asking again.
                    (RowKind::Modified, Some(20), Some(20)),
                    (RowKind::Modified, Some(21), Some(21)),
                    (RowKind::Added, None, Some(22)),
                ]
            );
            assert!(asked <= 13, "no search after the budget ran out: {asked}");
            assert_eq!((diff.removed, diff.added), (6, 9));
        }

        /// The similarity search runs after every line diff, on its own
        /// budget: a spent pairing budget does not touch stage 2's
        /// whitespace detection.
        #[test]
        fn a_spent_pairing_budget_does_not_affect_the_whitespace_stage() {
            let base = "fn a() {\n    x();\n}\nfoo bar baz\n";
            let head = "fn a() {\n        x();\n}\nfoo bar qux\n";
            let mut builder = RowBuilder::default();
            let deadline = Instant::now() + DIFF_TIMEOUT;
            let base_lines = split_lines(base);
            let head_lines = split_lines(head);
            let (mut rb, mut rh) = (vec![1usize, 3], vec![1usize, 3]);
            flush_region(
                &mut builder,
                &base_lines,
                &head_lines,
                &mut rb,
                &mut rh,
                deadline,
            );
            let diff = builder.finish_with(&mut || true);
            assert_eq!(diff.whitespace, 1);
        }

        /// Generated runs (fixed seed, a small linear congruential generator):
        /// whatever the pairing picks, the rows hold the same lines in the
        /// same order per side, the same counts and row total as the
        /// head-to-head pairing, and `Modified` pairs never cross.
        #[test]
        fn generated_runs_keep_counts_and_order() {
            let mut seed: u64 = 20260929;
            let mut next = move |bound: usize| {
                seed = seed
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                (seed >> 33) as usize % bound
            };
            let words = [
                "alpha", "beta", "gamma", "x", "(", ")", "=", "日本", "  ", "12",
            ];
            for round in 0..60 {
                let mut builder = RowBuilder::default();
                let mut reference = RowBuilder::default();
                let (mut left_no, mut right_no) = (1u32, 1u32);
                for _ in 0..(1 + next(4)) {
                    // Every so often a run over the 2,500 candidate cap.
                    let (n, m) = if round % 15 == 14 {
                        (60, 50)
                    } else {
                        (next(9), next(9))
                    };
                    let mut text = || -> String {
                        (0..(1 + next(5)))
                            .map(|_| words[next(words.len())])
                            .collect::<Vec<_>>()
                            .join(" ")
                    };
                    for _ in 0..n {
                        let l = Line {
                            number: left_no,
                            text: text(),
                        };
                        left_no += 1;
                        builder.push_removed(l.clone());
                        reference.push_removed(l);
                    }
                    for _ in 0..m {
                        let r = Line {
                            number: right_no,
                            text: text(),
                        };
                        right_no += 1;
                        builder.push_added(r.clone());
                        reference.push_added(r);
                    }
                    let (l, r) = (
                        Line {
                            number: left_no,
                            text: "same".into(),
                        },
                        Line {
                            number: right_no,
                            text: "same".into(),
                        },
                    );
                    left_no += 1;
                    right_no += 1;
                    builder.push_context(l.clone(), r.clone());
                    reference.push_context(l, r);
                }
                let got = builder.finish_with(&mut || false);
                let want = reference.finish_with(&mut || true);
                assert_eq!(
                    (got.added, got.removed, got.whitespace),
                    (want.added, want.removed, want.whitespace),
                    "round {round}"
                );
                // At least as many rows as head to head (which has the fewest:
                // max(removed, added) per run), at most one per line.
                let contexts = got
                    .rows
                    .iter()
                    .filter(|r| r.kind == RowKind::Context)
                    .count();
                assert!(got.rows.len() >= want.rows.len(), "round {round}");
                assert!(
                    got.rows.len() <= contexts + (got.added + got.removed) as usize,
                    "round {round}"
                );
                let lefts = |d: &FileDiff| -> Vec<u32> {
                    d.rows
                        .iter()
                        .filter_map(|r| r.left.as_ref().map(|l| l.number))
                        .collect()
                };
                let rights = |d: &FileDiff| -> Vec<u32> {
                    d.rows
                        .iter()
                        .filter_map(|r| r.right.as_ref().map(|l| l.number))
                        .collect()
                };
                let similar_pairs_in = |d: &FileDiff| {
                    d.rows
                        .iter()
                        .filter(|r| r.kind == RowKind::Modified)
                        .filter(|r| {
                            similar_score(
                                &r.left.as_ref().unwrap().text,
                                &r.right.as_ref().unwrap().text,
                            )
                            .is_some()
                        })
                        .count()
                };
                assert!(
                    similar_pairs_in(&got) >= similar_pairs_in(&want),
                    "round {round}"
                );
                for r in &got.rows {
                    let sides = (r.left.is_some(), r.right.is_some());
                    let want_sides = match r.kind {
                        RowKind::Removed => (true, false),
                        RowKind::Added => (false, true),
                        _ => (true, true),
                    };
                    assert_eq!(sides, want_sides, "round {round}: {:?}", r.kind);
                }
                for numbers in [lefts(&got), rights(&got)] {
                    assert!(
                        numbers.windows(2).all(|w| w[0] < w[1]),
                        "round {round}: {numbers:?}"
                    );
                }
                // Same lines per side as the head-to-head pairing.
                assert_eq!(lefts(&got), lefts(&want), "round {round}");
                assert_eq!(rights(&got), rights(&want), "round {round}");
            }
        }

        #[test]
        fn counts_and_row_totals_do_not_change() {
            let base = "alpha one\nbeta two\ngamma three\n";
            let head = "something else entirely\nalpha one!\nbeta two!\ngamma three!\n";
            let diff = diff_text(Some(base), Some(head));
            assert_eq!((diff.removed, diff.added, diff.whitespace), (3, 4, 0));
            assert_eq!(diff.rows.len(), 4);
            let kinds: Vec<RowKind> = diff.rows.iter().map(|r| r.kind).collect();
            assert_eq!(
                kinds,
                [
                    RowKind::Added,
                    RowKind::Modified,
                    RowKind::Modified,
                    RowKind::Modified
                ]
            );
            assert_eq!(diff.rows[1].left.as_ref().unwrap().text, "alpha one");
            assert_eq!(diff.rows[1].right.as_ref().unwrap().text, "alpha one!");
        }
    }

    mod change_hash_tests {
        use super::super::*;

        fn h(base: &str, head: &str) -> String {
            change_hash(Some(base.as_bytes()), Some(head.as_bytes())).expect("hash")
        }

        const BASE: &str = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n";

        #[test]
        fn prefixed_and_stable() {
            let x = h(BASE, &BASE.replace("e\n", "E\n"));
            assert!(x.starts_with(CHANGE_HASH_PREFIX));
            assert_eq!(x, h(BASE, &BASE.replace("e\n", "E\n")));
        }

        #[test]
        fn unrelated_lines_far_away_do_not_matter() {
            let a = h(BASE, &BASE.replace("e\n", "E\n"));
            let b = h(
                &BASE.replace("a\n", "A\n").replace("j\n", "J\n"),
                &BASE
                    .replace("e\n", "E\n")
                    .replace("a\n", "A\n")
                    .replace("j\n", "J\n"),
            );
            assert_eq!(a, b);
        }

        #[test]
        fn a_changed_plus_line_changes_the_hash() {
            assert_ne!(
                h(BASE, &BASE.replace("e\n", "E\n")),
                h(BASE, &BASE.replace("e\n", "F\n"))
            );
        }

        #[test]
        fn the_same_lines_in_another_place_differ() {
            let base = "p1:\n  x: 1\np2:\n  y: 2\n";
            let a = h(base, "p1:\n  x: 1\n  k: v\np2:\n  y: 2\n");
            let b = h(base, "p1:\n  x: 1\np2:\n  y: 2\n  k: v\n");
            assert_ne!(a, b);
        }

        #[test]
        fn a_changed_neighbour_of_a_hunk_differs() {
            let a = h(BASE, &BASE.replace("e\n", "E\n"));
            let b = h(
                &BASE.replace("d\n", "D\n"),
                &BASE.replace("d\n", "D\n").replace("e\n", "E\n"),
            );
            assert_ne!(a, b);
        }

        #[test]
        fn binary_is_none() {
            assert_eq!(change_hash(Some(b"a\0b"), Some(b"a\0c")), None);
            assert_eq!(change_hash(Some(b"ok\n"), Some(&[0xff, 0xfe])), None);
        }

        #[test]
        fn a_missing_trailing_newline_matters() {
            assert_ne!(h("a\nb\n", "a\nc\n"), h("a\nb\n", "a\nc"));
        }

        #[test]
        fn added_and_deleted_files_work() {
            let added = change_hash(None, Some(b"x\ny\n")).expect("added");
            let deleted = change_hash(Some(b"x\ny\n"), None).expect("deleted");
            assert!(added.starts_with(CHANGE_HASH_PREFIX));
            assert_ne!(added, deleted);
            assert_ne!(
                added,
                change_hash(None, Some(b"x\nz\n")).expect("added another")
            );
        }

        #[test]
        fn no_change_is_the_hash_of_the_empty_sequence() {
            let same = h(BASE, BASE);
            assert!(same.starts_with(CHANGE_HASH_PREFIX));
            assert_eq!(same, change_hash(None, None).expect("none"));
            assert_ne!(same, h(BASE, &BASE.replace("e\n", "E\n")));
        }

        #[test]
        fn line_numbers_are_not_part_of_the_hash() {
            let a = h(BASE, &BASE.replace("e\n", "E\n"));
            let b = h(
                &format!("x\ny\nz\n{BASE}"),
                &format!("x\ny\nz\n{}", BASE.replace("e\n", "E\n")),
            );
            assert_eq!(a, b);
        }
    }

    // -- classify_viewed_base (Issue #1430) --------------------------------

    fn classify(v: &str, vb: &str, b: &str, h: &str) -> ViewedBaseClassification {
        classify_viewed_base(v.as_bytes(), vb.as_bytes(), b.as_bytes(), h.as_bytes())
            .expect("classifiable")
    }

    fn set(items: &[usize]) -> HashSet<usize> {
        items.iter().copied().collect()
    }

    #[test]
    fn classify_a_base_side_addition_is_main_right_and_not_a_pr_change() {
        // viewed: a b pr c (base then: a b c); now base a b m c, head a b m pr c.
        let c = classify(
            "a\nb\npr\nc\n",
            "a\nb\nc\n",
            "a\nb\nm\nc\n",
            "a\nb\nm\npr\nc\n",
        );
        assert_eq!(c.main_right, set(&[2]));
        assert!(c.main_left.is_empty());
        assert!(!c.pr_changed);
    }

    #[test]
    fn classify_a_base_side_removal_of_a_context_line_is_main_left() {
        let c = classify("a\nb\npr\nc\n", "a\nb\nc\n", "a\nb\n", "a\nb\npr\n");
        assert_eq!(c.main_left, set(&[3]));
        assert!(c.main_right.is_empty());
        assert!(!c.pr_changed);
    }

    #[test]
    fn classify_a_base_side_edit_of_a_context_line_is_both_sides_main() {
        let c = classify("a\nb\npr\n", "a\nb\n", "a2\nb\n", "a2\nb\npr\n");
        assert_eq!(c.main_left, set(&[0]));
        assert_eq!(c.main_right, set(&[0]));
        assert!(!c.pr_changed);
    }

    #[test]
    fn classify_a_line_the_pr_added_and_withdrew_is_a_pr_change() {
        // main moved a line too, so nothing is simply unchanged.
        let c = classify("a\nb\npr\n", "a\nb\n", "a2\nb\n", "a2\nb\n");
        assert!(c.pr_changed);
    }

    #[test]
    fn classify_a_new_pr_line_and_a_base_line_in_one_push() {
        let c = classify(
            "a\nb\npr\nc\n",
            "a\nb\nc\n",
            "a\nb\nm\nc\n",
            "a\nb\nm\npr\npr2\nc\n",
        );
        assert!(c.pr_changed);
        assert_eq!(c.main_right, set(&[2]), "m is the base's, pr2 is the PR's");
    }

    #[test]
    fn classify_a_base_line_the_pr_removed_and_restored_is_a_pr_change() {
        // base a b c; viewed head a c pr (the PR dropped b); now head a b c pr.
        let c = classify("a\nc\npr\n", "a\nb\nc\n", "a\nb\nc\n", "a\nb\nc\npr\n");
        assert!(c.pr_changed);
        assert!(c.main_right.is_empty());
    }

    #[test]
    fn classify_an_added_unit_has_an_empty_base_and_every_change_is_the_prs() {
        let c = classify("a\nb\n", "", "", "a\nb\nc\n");
        assert!(c.pr_changed);
        assert!(c.main_right.is_empty());
    }

    #[test]
    fn classify_is_none_for_non_utf8_and_for_an_expired_deadline() {
        assert_eq!(
            classify_viewed_base(b"a\n", b"a\n", b"a\n", &[0xff, 0xfe, b'\n']),
            None
        );
        assert_eq!(
            classify_viewed_base(b"a\n", b"a\n", b"a\0\n", b"a\n"),
            None,
            "an embedded NUL counts as binary"
        );
        let past = Instant::now() - Duration::from_secs(1);
        assert_eq!(
            classify_viewed_base_until(b"a\nb\n", b"a\n", b"a\n", b"a\nb\n", past),
            None
        );
    }
}
