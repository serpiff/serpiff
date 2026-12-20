// Converts a file's full `DiffRow[]` into a "display item" list — the
// virtualized split diff (SplitDiff.tsx) renders *this*, not `rows`
// directly, so long runs of unchanged context can be folded into a single
// fixed-height "N lines hidden" row instead of virtualizing thousands of
// context lines no one is looking at.
//
// Pure and framework-free (see docs/design.md §2, "hunk 折りたたみ") so
// it's cheap to unit test without touching React or the virtualizer at all.

import type { CheckAnnotation, DiffRow, DiffSide, QuestionThread, Suggestion, LineThread } from '../api/types';
import type { Note } from './worktreeNotes';

/** A half-open range of indices into `rows`: `[start, end)`. */
export interface Range {
  start: number;
  end: number;
}

/** One item in the flattened, foldable view of a file's rows. A `gap`'s
 * `anchorCount` — only present (and only ever `> 0`) when at least one
 * declaration unit's anchor row (M2's `anchors` option below) falls inside
 * it, e.g. an `unchanged` unit that's no longer folded by default (see
 * `decls.ts`'s `isFolded`) and so flows into the gap as ordinary context —
 * lets the gap's own label say how many: "⋯ 420 lines hidden
 * (84 declarations)". Omitted (not `0`) when there's nothing to report, so
 * a plain (non-M2) gap's shape is unchanged from before this field existed.
 *
 * `headingRow` — set only by {@link splitMarkdownGaps} (M4 "Markdown" k3b,
 * docs/design.md §7), never by `computeDisplayItems` itself — is the row
 * index of the Markdown section heading this particular gap PIECE starts
 * with, when it's the result of splitting a longer gap at one or more
 * heading rows. `anchorCount` and `headingRow` never both appear on the same
 * item: a Markdown gap's pieces are produced by a wholly separate pass (see
 * that function's own doc for why) that drops `anchorCount` entirely rather
 * than trying to keep it meaningful per-piece. */
/** One open peek panel (M3 stage 3, docs/design.md §10 "ピーク")
 * inserted immediately after the row it was opened from —
 * unlike `gap`/`folded`, a peek's own height is genuinely variable (its
 * body can be a handful of lines or a whole declaration) and IS
 * `measureRef`'d by the virtualizer, the same as an ordinary `row` item —
 * see `SplitDiff.tsx`'s `estimateSize`. Never produced by
 * `computeDisplayItems` itself (see {@link insertPeeks}). */
export interface PeekDisplayItem {
  type: 'peek';
  /** The row (index into `rows`) this peek was opened from. */
  row: number;
  /** Stable identity for the virtualizer's `getItemKey` and React's own
   * reconciliation — `SplitDiff.tsx` derives this from the same `row`, so
   * the two always agree. */
  key: string;
}

/** Every review thread AND the open NEW-draft editor anchored to one row
 * (M4 段階 4b, docs/design.md §16 "スレッド" "表示項目"), inserted
 * immediately after the row it belongs to — same "variable-height item
 * spliced after a row" shape as `PeekDisplayItem`, measured by the
 * virtualizer the same way. Never produced by `computeDisplayItems` itself;
 * see {@link insertComments}. **At most one per row** — unlike a `folded`
 * segment or a `peek`, everything that lands on a given row (both sides'
 * threads, plus a NEW draft's editor) shares this single item, so
 * `SplitDiff.tsx` can render both sides' cards inside ONE `.half` grid row
 * and keep their top edges aligned (before this — stage 4b through #93 —
 * each thread was its own `{ type: 'comment' }` item and a draft its own
 * `{ type: 'comment-editor' }`, one full-width `.half` apiece, so the left
 * and right cards on the same row landed in different `.half`s and drifted
 * out of vertical sync — #93).
 *
 * `index` is the row it belongs to (into `rows`, matching
 * `PeekDisplayItem.row`'s naming for a `row`/`gap`/`folded` item's own
 * field, not renamed to `row` here only because `lib/comments.ts`'s
 * `PlacedThreads.inline` already calls that same number a row INDEX — kept
 * consistent with that map's key). `left`/`right` are each that side's
 * threads in `Thread[]` order (already server-sorted — see
 * `placeThreads`'s own doc), stacked top-to-bottom within their side;
 * either can be empty (never both, together with `editor === null` — see
 * {@link insertComments}, which never produces an item with nothing in
 * it). `editor` is set only for a plain NEW draft on this row (an EDIT/
 * REPLY renders inside its own `ThreadCard`, not here — see
 * `insertComments`'s own doc) and, when set, its `side` names which of
 * `left`/`right` the editor stacks after; `line` is the editor's own target
 * line (not read off `index`/`rows` by the renderer — a NEW draft's `line`
 * is what was clicked), so the header can show it without a `rows` lookup
 * of its own. */
export interface CommentsDisplayItem {
  type: 'comments';
  index: number;
  left: LineThread[];
  right: LineThread[];
  editor: { side: DiffSide; line: number } | null;
  /** Issue #347 (docs/design.md §24 "画面"): Claude's suggestions anchored to
   * this row (open and current only — `lib/suggestions.ts`'s
   * `placeableSuggestions`), per side, drawn UNDER that side's threads
   * (before a NEW draft's editor). They share this one item with the row's
   * threads (rather than getting an item of their own) so a thread and a
   * suggestion on the same line stack in one `.half` and keep their top
   * edges aligned, exactly as both sides' threads already do (#93). Optional
   * — absent (like `[]`) for every item built without suggestions; an item
   * may now have `left`/`right` both empty when only suggestions are there. */
  leftSuggestions?: Suggestion[];
  rightSuggestions?: Suggestion[];
  /** Issue #774 (docs/design.md §41 "表示（web）"): the question threads
   * anchored to this row (current ones only — `lib/questions.ts`'s
   * `placeableQuestions`), per side, drawn after that side's suggestions and
   * before annotations and a NEW draft's editor, in the same item for the
   * same alignment reason as the suggestions. Absent (like `[]`) when there
   * are none. */
  leftQuestions?: QuestionThread[];
  rightQuestions?: QuestionThread[];
  /** docs/design.md §103 (the Develop changes): the worktree notes for Claude anchored to this row, per side, drawn after that side's
   * questions and before a NEW draft's editor. Absent (like `[]`) when there are none. */
  leftNotes?: Note[];
  rightNotes?: Note[];
  /** Issue #427 (docs/design.md §29 "差分の上の annotation"): CI annotations
   * under this row's `end_line` (`lib/checks.ts`'s `placeAnnotations`, heavier
   * level first). RIGHT side only — they belong to the head commit's file — so
   * a single list, drawn after the RIGHT threads and suggestions and before a
   * NEW draft's editor. Absent (like `[]`) when there are none. */
  annotations?: CheckAnnotation[];
  /** Issue #229 (docs/design.md §2 "Unified 表示"): set only by
   * `lib/unified.ts`'s `unifyDisplayItems` when it splits one row's item into
   * its LEFT half (placed after the `-` line) and RIGHT half (after the `+`
   * line) — both halves share `index`, so this keeps their virtualizer keys
   * apart (see {@link commentsItemKey}). Absent in Split, and on a row
   * `unifyDisplayItems` leaves as one item. */
  part?: 'left' | 'right';
}

/**
 * Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "表示"): the
 * "⟲ Since last viewed" heading that replaces a `since_viewed` unit's own
 * row/gap/folded items while showing `from viewed` (the default) rather than
 * `from base` — a fixed-height item, same convention as `folded`/`gap`
 * (`SplitDiff.tsx`'s `FOLD_ROW_HEIGHT`). Never produced by
 * `computeDisplayItems` itself — `lib/sinceViewed.ts`'s `applySinceViewed`
 * is the separate pass that inserts it (and the `since-viewed-row` items
 * below), same "separate pass over already-computed items" shape as
 * {@link insertPeeks}/{@link insertComments}, applied AFTER both of those so
 * a peek/comment already spliced onto one of the unit's rows survives the
 * replacement (see `applySinceViewed`'s own doc). */
export interface SinceViewedHeaderItem {
  type: 'since-viewed-header';
  path: string;
  key: string;
  /** Comments/threads on the unit's BASE (`from base`) side — can't be shown
   * at all while `from viewed` is active (there is no base-side row left to
   * attach them to), so the heading reports a count instead ("N comments on
   * base side"). `0` shows no such note. */
  baseCommentCount: number;
  /** `SinceViewedDecl.base_changed_lines` (Issue #1430): lines a rebase changed on the base side that
   * `from viewed` leaves out of this unit's rows. The heading says "N lines changed on base" when it is 1 or more. */
  baseChangedLines: number;
}

/**
 * One row of a `since_viewed` unit's OWN diff (`viewed_text` vs. HEAD, from
 * `SinceViewedDecl.rows`) — see {@link SinceViewedHeaderItem}'s own doc.
 * `rowIndex` is the ORIGINAL file `rows` index `row.right` corresponds to
 * (matched by HEAD line number — see `lib/sinceViewed.ts`), so selection/
 * hover/jump/peek/right-side comments keep working off the SAME row index
 * they always have; `null` for a left-only row (a `viewed_text` line no
 * longer on HEAD at all — a display-only row with no index, no comments, no
 * hover, no line number). `svIndex` is this row's own position within the
 * unit's `SinceViewedDecl.rows` — a stable identity for `getItemKey`/
 * `measureRef` that doesn't depend on `rowIndex` (a left-only row has
 * none).
 */
export interface SinceViewedRowItem {
  type: 'since-viewed-row';
  path: string;
  key: string;
  svIndex: number;
  row: DiffRow;
  rowIndex: number | null;
}

/**
 * Issue #229 (docs/design.md §2 "Unified 表示" "行の並べ方"): one line of the
 * one-column layout, produced only by `lib/unified.ts`'s `unifyDisplayItems`
 * (the last pass, Unified only — Split never sees this type). `index` is the
 * row (into `rows`) it comes from, like a `row` item's; `side` says which of
 * that row's two lines it draws: `'left'` the base line (`-`), `'right'` the
 * head line (`+`), `'both'` a `context`/`whitespace` row drawn once. A
 * `modified` row becomes two of these (`'left'` then, after the rest of its
 * changed run's `-` lines, `'right'`).
 */
export interface UnifiedLineItem {
  type: 'uline';
  index: number;
  side: UnifiedSide;
}

/** Which line(s) of a row a Unified item draws — see {@link UnifiedLineItem}. */
export type UnifiedSide = 'left' | 'right' | 'both';

/** {@link SinceViewedRowItem}'s Unified counterpart (Issue #229, docs/design.md
 * §2 "Unified 表示": the since-viewed diff is laid out by the same rule, with
 * `viewed_text` as base and HEAD as head) — same fields, plus `side` exactly
 * as {@link UnifiedLineItem}'s. */
export interface SinceViewedUnifiedLineItem extends Omit<SinceViewedRowItem, 'type'> {
  type: 'since-viewed-uline';
  side: UnifiedSide;
}

export type DisplayItem =
  | { type: 'row'; index: number }
  | {
      type: 'gap';
      start: number;
      end: number;
      anchorCount?: number;
      headingRow?: number;
      /** Issue #1200: set only on a gap `applySinceViewed` makes inside a
       * since-viewed range — how many since-viewed rows it actually hides
       * (the range can also span base-only rows that never show there), which
       * `GapRow`'s "⋯ N lines hidden" prints instead of `end - start`. */
      hiddenLines?: number;
      /** Issue #1200: the original `rows` indices of those since-viewed rows
       * (set with `hiddenLines`) — what the gap's search-match badge counts. */
      hiddenRows?: number[];
    }
  | { type: 'folded'; key: string; start: number; end: number }
  | PeekDisplayItem
  | CommentsDisplayItem
  | SinceViewedHeaderItem
  | SinceViewedRowItem;

/** Issue #229: the item list after `lib/unified.ts`'s `unifyDisplayItems` —
 * {@link DisplayItem} plus the two Unified-only line types. Kept a separate
 * union (not folded into `DisplayItem`) while Split is the only layout that
 * renders, so every `DisplayItem` consumer keeps compiling and behaving
 * exactly as before; the Unified renderer is what widens to this. */
export type UnifiedDisplayItem = DisplayItem | UnifiedLineItem | SinceViewedUnifiedLineItem;

/** Default number of unchanged rows kept visible immediately before/after a
 * changed row — same meaning as unified diff's `-U3`. */
export const CONTEXT = 3;

/** Number of rows revealed by one click of a gap's ▲/▼ button. */
export const EXPAND_STEP = 20;

/** A row range standing in for one collapsed declaration unit (M2) — see
 * `decls.ts`'s `isFolded`. Unlike a `gap`, a `folded` range is an explicit
 * caller decision, not something this module derives from `rows` itself. */
export interface FoldedRange extends Range {
  key: string;
}

export interface ComputeDisplayItemsOptions {
  /** Ranges of row indices the user has explicitly expanded (via
   * {@link expandGap}) — never folded into a gap, even if they'd otherwise
   * qualify. Defaults to `[]`. */
  expanded?: Range[];
  /** Context window size; see {@link CONTEXT}. Defaults to `CONTEXT`. */
  context?: number;
  /** Row ranges belonging to collapsed declaration units (M2) — always
   * rendered as a single `{ type: 'folded' }` item, regardless of the
   * context/expanded computation below (a `folded` range wins over both:
   * see the note on the final `visible` pass below). Assumed disjoint and
   * given in ascending `start` order, matching how `decls.ts` builds them
   * from a file's (already row-ordered) declaration segments. Defaults to
   * `[]`. */
  folded?: FoldedRange[];
  /** Individual row indices that must always render as their own
   * `{ type: 'row' }` item, splitting a gap around them if needed — for M2,
   * an *expanded* declaration unit's anchor row (`decls.ts`'s `anchorRow`),
   * so it's never swallowed into a hunk gap just because the nearest actual
   * change is far away inside a long declaration (e.g. a 60-line function
   * whose only edit is on line 55 — the doc comment/signature on line 1
   * would otherwise land inside "⋯ 51 lines hidden", losing its ▾ toggle,
   * `DeclControls`, and DOM id). Not subject to `folded` the way `expanded`
   * is: the caller is responsible for never pinning a row that's also
   * inside a `folded` range (an anchor belonging to a *collapsed* unit
   * isn't pinned in the first place — see `SplitDiff.tsx`'s `anchorByRow`),
   * but if it ever happened anyway, `folded` still wins (same final pass).
   * Defaults to `[]`. */
  pinned?: number[];
  /** Row indices of every declaration unit's anchor row (M2), in ascending
   * order — used purely to count how many land inside each resulting `gap`
   * (see `DisplayItem`'s own doc on `anchorCount`), NOT to affect
   * visibility the way `pinned` does: an anchor listed here that isn't also
   * `pinned` (an `unchanged` unit's — see `SplitDiff.tsx`'s `pinnedRows`)
   * can and normally does end up inside a gap. Must be sorted ascending —
   * counting is a single forward sweep matched against the row-scanning
   * loop below, not a search. Defaults to `[]`. */
  anchors?: number[];
  /** Row ranges to drop from the output ENTIRELY (M3's hide-viewed toggle,
   * `lib/hideViewed.ts`) — unlike `folded`, which still renders one
   * `{ type: 'folded' }` summary row per range, a `hidden` range produces
   * NO item at all: the reader asked to hide what's already reviewed, not
   * to see a placeholder for it. Wins over context/`expanded`/`pinned` the
   * same way `folded` does (a final pass forces those rows back out of
   * `visible`), and is treated as the same kind of "stop a gap run here"
   * boundary in the row-scanning loop, so a gap never spans across a
   * hidden range either. Assumed disjoint from `folded` (a caller decides,
   * per unit, to fold XOR hide it — never both) but, unlike `folded`,
   * doesn't need a `key`: nothing ever needs to look a hidden range back up
   * by identity, since there's no row/DOM id left to attach one to.
   * Adjacent/overlapping ranges are simply merged away, not an error.
   * Defaults to `[]`. */
  hidden?: Range[];
}

/**
 * Flattens `rows` into a `DisplayItem[]`: every row within `context` of a
 * changed (non-`'context'`) row, or covered by an `expanded` range, is kept
 * as a `{ type: 'row' }`; the remaining maximal runs of rows are folded into
 * a single `{ type: 'gap' }` — but only when doing so actually hides
 * something worth hiding: a run of `context * 2` rows or fewer is shown as
 * plain rows instead, since a gap that size would save less than it costs
 * (see the module-level rationale in the follow-up plan, section (c)).
 *
 * A gap's `[start, end)` are indices into `rows`, exactly like `Range` —
 * `expandGap` below takes one of these gaps directly.
 *
 * A `folded` range (M2 declaration folding) always wins over both context
 * visibility and `expanded`: every index it covers is forced back out of
 * `visible` in one final pass below, *after* the context/expanded passes
 * have run, specifically so an `expanded` range that happens to overlap a
 * folded declaration (e.g. "Expand all" on a hunk gap that abuts one)
 * can't leak any of that declaration's rows back into view — the fold has
 * to be re-collapsed (by the caller, via `decls.ts`'s `isFolded`) before
 * its rows can show again. The row-scanning loop then treats a folded
 * index exactly like a "must stop the current gap here" boundary, the same
 * way it already stops at a visible row: gap runs are never computed
 * *across* a folded range, only up to its edge — outside a folded range,
 * gap computation works exactly as it did before folding existed.
 */
export function computeDisplayItems(rows: DiffRow[], options: ComputeDisplayItemsOptions = {}): DisplayItem[] {
  const { expanded = [], context = CONTEXT, folded = [], pinned = [], anchors = [], hidden = [] } = options;
  const n = rows.length;
  if (n === 0) return [];

  // Consumes (and counts) every `anchors` entry strictly before `end`,
  // advancing a shared pointer forward as `items` are produced below in
  // ascending row order — each item (`row`/`gap`/`folded`) covers exactly
  // the anchors between the previous item's end and its own, so calling
  // this once per item, using that item's own end boundary, partitions
  // `anchors` across them with a single forward sweep (no re-scanning),
  // and naturally yields `0` for every item type this doesn't bother
  // reading the result of (only a `gap` item uses it — see below).
  let anchorPtr = 0;
  function consumeAnchorsBefore(end: number): number {
    let count = 0;
    while (anchorPtr < anchors.length && anchors[anchorPtr] < end) {
      count++;
      anchorPtr++;
    }
    return count;
  }

  // `isFolded[i]` / `foldedRangeAt[i]` (set only where a range *starts*)
  // mark the row ranges a `folded` entry covers — computed once up front so
  // both the `visible` pass and the item-scanning loop below can treat them
  // as an opaque boundary without re-deriving anything from `folded` itself.
  const isFolded = new Uint8Array(n);
  const foldedRangeAt = new Map<number, FoldedRange>();
  for (const range of folded) {
    const lo = Math.max(0, Math.min(n, range.start));
    const hi = Math.max(0, Math.min(n, range.end));
    if (hi <= lo) continue;
    isFolded.fill(1, lo, hi);
    foldedRangeAt.set(lo, { start: lo, end: hi, key: range.key });
  }

  // Same boundary bookkeeping as `isFolded` above, for `hidden` — see that
  // option's own doc for why this doesn't also need a `Map` back to a
  // range's identity the way `foldedRangeAt` does.
  const isHidden = new Uint8Array(n);
  for (const range of hidden) {
    const lo = Math.max(0, Math.min(n, range.start));
    const hi = Math.max(0, Math.min(n, range.end));
    if (hi > lo) isHidden.fill(1, lo, hi);
  }

  // `visible[i]` is true when row i must be rendered outright: either it's
  // within `context` of a changed row, or an `expanded` range covers it.
  const visible = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    if (isFolded[i] || isHidden[i] || rows[i].kind === 'context') continue;
    const lo = Math.max(0, i - context);
    const hi = Math.min(n - 1, i + context);
    visible.fill(1, lo, hi + 1);
  }

  for (const range of expanded) {
    const lo = Math.max(0, Math.min(n, range.start));
    const hi = Math.max(0, Math.min(n, range.end));
    if (hi > lo) visible.fill(1, lo, hi);
  }

  for (const index of pinned) {
    if (index >= 0 && index < n) visible[index] = 1;
  }

  // Folded/hidden rows are never individually visible, regardless of what
  // the context/expanded passes above just set — see this function's doc
  // comment for why this has to run last.
  for (let i = 0; i < n; i++) {
    if (isFolded[i] || isHidden[i]) visible[i] = 0;
  }

  const items: DisplayItem[] = [];
  let i = 0;
  while (i < n) {
    if (isHidden[i]) {
      // No item at all — this is the one place `hidden` differs from
      // `folded`. Ranges are merged away rather than tracked individually
      // (no key to preserve), so this just walks to the end of the
      // contiguous hidden run.
      let j = i;
      while (j < n && isHidden[j]) j++;
      consumeAnchorsBefore(j);
      i = j;
      continue;
    }
    if (isFolded[i]) {
      const range = foldedRangeAt.get(i);
      // `i` is only ever a folded index because some `folded` range's
      // (clamped) `start` covers it, and every such range recorded its
      // `start` in `foldedRangeAt` above — so this is always found; the
      // fallback is just to keep the loop provably total for the type
      // checker, not a case this can actually hit.
      const end = range?.end ?? i + 1;
      items.push({ type: 'folded', key: range?.key ?? '', start: i, end });
      consumeAnchorsBefore(end); // Not counted anywhere — this range owns its own item already.
      i = end;
      continue;
    }
    if (visible[i]) {
      items.push({ type: 'row', index: i });
      consumeAnchorsBefore(i + 1);
      i++;
      continue;
    }
    let j = i;
    while (j < n && !visible[j] && !isFolded[j] && !isHidden[j]) j++;
    const len = j - i;
    if (len <= context * 2) {
      // Not worth folding — show the rows themselves. Deliberately NOT
      // merged with a `gap` immediately before this run even when that gap
      // was only separated from it by a `hidden` range: a short island of
      // real, visible context between two hidden declarations is honest —
      // it's actually there, unlike the empty space a `hidden` range
      // leaves behind — so it stays its own plain rows rather than getting
      // swallowed into a bigger "N lines hidden" bar.
      for (let k = i; k < j; k++) items.push({ type: 'row', index: k });
      consumeAnchorsBefore(j);
    } else {
      const anchorCount = consumeAnchorsBefore(j);
      // A `hidden` range produces no item of its own (see the `isHidden[i]`
      // branch above), so when the run immediately before THIS gap was also
      // a `gap` — which can only happen when nothing but a `hidden` range
      // sat between them, since any visible row, `folded` range, or
      // short (`<= context*2`) island would have pushed something else in
      // between first — two "⋯ N lines hidden" bars would otherwise stack
      // with nothing to explain the gap between them, and their row counts
      // would silently omit the hidden declaration's own rows from the
      // total (M3 hide-viewed, 2026-09-19: measured live as two adjacent
      // bars summing to less than the true span). Extending the previous
      // gap's `end` to this one's `end` instead folds the hidden run's own
      // span into the same bar and gets the count right, without needing
      // to track `hidden` ranges as their own display concept at all.
      const prev = items[items.length - 1];
      if (prev !== undefined && prev.type === 'gap') {
        prev.end = j;
        if (anchorCount > 0) prev.anchorCount = (prev.anchorCount ?? 0) + anchorCount;
      } else {
        items.push(anchorCount > 0 ? { type: 'gap', start: i, end: j, anchorCount } : { type: 'gap', start: i, end: j });
      }
    }
    i = j;
  }
  return items;
}

/**
 * Merges a run of ranges sorted by `start` into the minimal equivalent set:
 * overlapping or touching (`a.end >= b.start`) ranges collapse into one.
 * Exported alongside `expandGap` (which uses it) since `computeDisplayItems`
 * callers may also want to keep an `expanded` array tidy.
 */
export function mergeRanges(ranges: Range[]): Range[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: Range[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const last = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur.start <= last.end) {
      last.end = Math.max(last.end, cur.end);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

/**
 * Returns a new `expanded` array with part (or all) of `gap` revealed:
 *  - `'up'`: the first `step` rows of the gap (its top, i.e. the rows
 *    immediately following the context already shown above it) — this is
 *    what the gap row's ▲ button reveals.
 *  - `'down'`: the last `step` rows of the gap (its bottom, immediately
 *    preceding the context already shown below it) — the ▼ button.
 *  - `'all'`: the entire gap.
 * The newly revealed range is clamped to the gap's own bounds (expanding
 * "beyond" a small gap just reveals the whole thing), then merged with any
 * existing `expanded` ranges it now overlaps or touches.
 *
 * Never needs to know about `folded` ranges itself: a `gap` only ever
 * exists over rows `computeDisplayItems` already excluded every folded
 * index from (its gap-scanning loop stops at a folded boundary — see that
 * function's doc comment), so `gap` here can never overlap a folded
 * declaration in the first place, and neither can whatever this reveals
 * from it.
 */
export function expandGap(expanded: Range[], gap: Range, where: 'up' | 'down' | 'all', step = EXPAND_STEP): Range[] {
  let revealed: Range;
  if (where === 'all') {
    revealed = { start: gap.start, end: gap.end };
  } else if (where === 'up') {
    revealed = { start: gap.start, end: Math.min(gap.end, gap.start + step) };
  } else {
    revealed = { start: Math.max(gap.start, gap.end - step), end: gap.end };
  }
  return mergeRanges([...expanded, revealed]);
}

/**
 * Inserts one `{ type: 'peek' }` item immediately after the `{ type: 'row' }`
 * item for each row in `peekKeysByRow` — the M3 stage-3 counterpart of
 * `folded`/`gap`, but kept as a SEPARATE pass over `computeDisplayItems`'
 * output rather than an option of that function itself: a peek never
 * changes which rows are visible (its target row always stays a plain
 * `row` item — `SplitDiff.tsx` includes the peeked row in `pinned`, same
 * reasoning as a changed unit's own anchor), so `computeDisplayItems`'
 * own contract (and its existing tests) don't need to know peeks exist at
 * all.
 *
 * `peekKeysByRow` maps a row INDEX (into `rows`) to that peek's stable
 * item key — at most one open peek chain per row (matches `SplitDiff.tsx`'s
 * `Map<rowIndex, PeekChain>`, 2026-09-19's chain/window model — see
 * `lib/peekChain.ts`; reopening a peek on the same row replaces the whole
 * chain rather than stacking two). Multiple peeks on DIFFERENT rows are
 * each inserted after their own row, independent of one another.
 *
 * A row named in `peekKeysByRow` that ISN'T currently a `{ type: 'row' }`
 * item in `items` — folded away, still inside an un-expanded gap, or (M3
 * hide-viewed, 2026-09-19) hidden by the `hideViewed` toggle — simply gets
 * no peek inserted, rather than landing somewhere misleading: opening a
 * peek always requires clicking an already-visible row in the first
 * place, but `computeDisplayItems`'s own output can shift under an
 * already-open peek on a later render (an unrelated fold elsewhere
 * changing a gap's bounds, or a Viewed toggle hiding the peek's own origin
 * row), and this is what coexisting with folding means in practice — the
 * peek doesn't error or crash, it just
 * stops rendering until its row is visible again.
 *
 * `hidden` specifically: `SplitDiff.tsx` pins a peeked row (`pinnedRows`)
 * precisely so folding never strands its peek without a row to attach
 * to — but a `hidden` range wins over `pinned` too (see
 * `computeDisplayItems`'s own doc on its final visibility pass), so that
 * pin does NOT save a peek whose origin row sits inside a declaration the
 * reader just hid. This is deliberate, not an oversight: hiding a
 * declaration's rows and leaving a peek floating disconnected from any of
 * them would be far more confusing than the peek simply disappearing with
 * its row, the same as any other content inside that declaration. Nothing
 * about the peek itself is lost — `SplitDiff.tsx`'s `peeks` state stays
 * keyed by row index regardless, so toggling `hideViewed` back off
 * restores the row and this function goes right back to inserting the
 * peek after it, exactly where the reader left it.
 */
export function insertPeeks(items: DisplayItem[], peekKeysByRow: Map<number, string>): DisplayItem[] {
  if (peekKeysByRow.size === 0) return items;
  const result: DisplayItem[] = [];
  for (const item of items) {
    result.push(item);
    if (item.type === 'row') {
      const key = peekKeysByRow.get(item.index);
      if (key !== undefined) result.push({ type: 'peek', row: item.index, key });
    }
  }
  return result;
}

/**
 * Inserts one `{ type: 'comments' }` item — BOTH sides' threads plus (if
 * present) a NEW draft's editor — right after the `{ type: 'row' }` item
 * for a row, for every row that has at least one of those. M4 段階 4b's
 * counterpart of {@link insertPeeks}, same separate-pass shape and same
 * reasoning: neither `computeDisplayItems` nor its existing tests need to
 * know threads exist. Widened from one item PER THREAD (plus a separate
 * editor item) to one item PER ROW by #93 — see `CommentsDisplayItem`'s own
 * doc for why (the previous shape let the same row's left/right cards drift
 * out of vertical sync, since each was its own full-width `.half`).
 *
 * `threadsByRow` still maps a row index to that row's threads UNSPLIT by
 * side (`lib/comments.ts`'s `placeThreads` output, or `SplitDiff.tsx`'s
 * `hideComments`-filtered view of it) — this function does the left/right
 * split itself (`thread.side`), rather than asking every caller to split it
 * first, since every caller needs the unsplit map anyway for its own
 * `commentPinnedRows`-style bookkeeping.
 *
 * "NEW draft after threads on the same row" (docs/design.md §16, "スレッド"
 * "表示項目"): the caller (`SplitDiff.tsx`) leaves a thread currently being
 * replied to/edited/resolved unaffected here — a reply lives inside its
 * own `ThreadCard`'s foot (swapping the buttons for a textarea), and an
 * EDIT lives inside that same card's matching comment slot (swapping its
 * header+body), neither as a separate display item, so there is nothing to
 * filter out of `threadsByRow` for either one — unlike stage 3, where
 * every comment WAS its own card. Only a genuinely NEW draft (no existing
 * thread to attach to yet) still uses the separate `editor` field below.
 *
 * A row named in either map that ISN'T currently a `{ type: 'row' }` item —
 * folded away, inside an un-expanded gap, or hidden — gets nothing
 * inserted, the same "coexisting with folding" behavior {@link insertPeeks}
 * documents: the caller is responsible for pinning any row it wants a
 * thread/editor to survive on (`SplitDiff.tsx`'s `pinnedRows`), the same
 * way it already pins a peeked row.
 */
export function insertComments(
  items: DisplayItem[],
  threadsByRow: Map<number, LineThread[]>,
  editor: { row: number; side: DiffSide; line: number } | null,
  suggestionsByRow?: ReadonlyMap<number, Suggestion[]>,
  annotationsByRow?: ReadonlyMap<number, CheckAnnotation[]>,
  questionsByRow?: ReadonlyMap<number, QuestionThread[]>,
  notesByRow?: ReadonlyMap<number, Note[]>,
): DisplayItem[] {
  if (
    threadsByRow.size === 0 &&
    editor === null &&
    (suggestionsByRow?.size ?? 0) === 0 &&
    (annotationsByRow?.size ?? 0) === 0 &&
    (questionsByRow?.size ?? 0) === 0 &&
    (notesByRow?.size ?? 0) === 0
  ) {
    return items;
  }
  const result: DisplayItem[] = [];
  for (const item of items) {
    result.push(item);
    if (item.type !== 'row') continue;
    const threads = threadsByRow.get(item.index);
    const onThisRow = editor && editor.row === item.index ? editor : null;
    // `threads?.length` (not just `threads`): `threadsByRow` is a caller-
    // supplied map, and an entry that happens to be `[]` (rather than
    // simply absent) must still be treated as "nothing here" — otherwise
    // this would insert an empty `{ left: [], right: [], editor: null }`
    // item for a row with neither a thread nor an editor, which nothing
    // downstream expects (`CommentsDisplayItem`'s own doc: `editor === null`
    // only ever pairs with at least one non-empty side).
    const suggestions = suggestionsByRow?.get(item.index);
    const annotations = annotationsByRow?.get(item.index);
    const questions = questionsByRow?.get(item.index);
    const notes = notesByRow?.get(item.index);
    if (!threads?.length && !onThisRow && !suggestions?.length && !annotations?.length && !questions?.length && !notes?.length) continue;
    const left = threads ? threads.filter((t) => t.side === 'left') : [];
    const right = threads ? threads.filter((t) => t.side === 'right') : [];
    const comments: CommentsDisplayItem = {
      type: 'comments',
      index: item.index,
      left,
      right,
      editor: onThisRow ? { side: onThisRow.side, line: onThisRow.line } : null,
    };
    if (suggestions?.length) {
      comments.leftSuggestions = suggestions.filter((sg) => sg.side === 'left');
      comments.rightSuggestions = suggestions.filter((sg) => sg.side === 'right');
    }
    if (questions?.length) {
      comments.leftQuestions = questions.filter((q) => q.side === 'left');
      comments.rightQuestions = questions.filter((q) => q.side === 'right');
    }
    if (notes?.length) {
      comments.leftNotes = notes.filter((n) => n.side === 'left');
      comments.rightNotes = notes.filter((n) => n.side === 'right');
    }
    if (annotations?.length) comments.annotations = annotations;
    result.push(comments);
  }
  return result;
}

/**
 * The virtualizer key for a `{ type: 'comments' }` item (M4 段階 4b review
 * fix, #93 a1): `'comments:editor'` whenever this item carries the open
 * NEW-draft editor (`item.editor !== null`), regardless of which row it's
 * on — unique app-wide since there's only ever ONE open draft
 * (`store.ts`'s `commentDraft`), so at most one item in a given
 * `displayItems` array can ever have `editor !== null` at a time. Every
 * other item (no editor) keeps the ordinary row-based `comments:<index>`.
 *
 * This is what keeps `CommentEditor`'s own DOM node — and so its focus,
 * cursor position, and in-progress submit error — mounted across a
 * range drag (`SplitDiff.tsx`'s `onPlusPointerDown` ->
 * `setCommentDraftRange`), which can move `draft.line` (and so
 * `draftRowIndex`, re-resolved from `(draft.side, draft.line)` every
 * render) onto a DIFFERENT row's item than before. A row-based key alone
 * would treat that as a brand new item at the new row and remount the
 * editor from scratch — the same regression the pre-#93 `{ type:
 * 'comment-editor' }` item's own `side`-only key (M4 段階 4b review fix S5)
 * already fixed once, reintroduced by #93's row-based `comments:<index>`
 * key until this function special-cased the editor's own item again.
 *
 * Issue #229 (docs/design.md §2 "Unified 表示"): a Unified split half (`part`
 * set) keys as `comments:u:<index>:<part>` so the two halves of one row never
 * collide. Every Unified key carries `u:` — a context row's item isn't split
 * but stacks LEFT above RIGHT in Unified instead of side by side, so its
 * height differs, and the virtualizer must not carry a Split measurement
 * over to it (or back) on a switch. The editor's own item stays fixed
 * WITHIN a layout (`'comments:editor'` / `'comments:u:editor'`), whatever
 * row it's on.
 */
export function commentsItemKey(item: CommentsDisplayItem, unified = false): string {
  const prefix = unified ? 'comments:u:' : 'comments:';
  if (item.editor) return `${prefix}editor`;
  // Issue #229: a Unified split's two halves share `index` — see `part`'s own doc.
  return item.part ? `${prefix}${item.index}:${item.part}` : `${prefix}${item.index}`;
}

/**
 * MARKDOWN raw mode only (M4 "Markdown" k3b, docs/design.md §7 "hunk 折り
 * たたみ" / §19 "レンダー差分"): splits every `gap` in `items` at each
 * `headingRows` entry (a Markdown file's `DeclKind::Section` anchor rows)
 * that falls inside it, so a folded run that happens to cross one or more
 * section headings shows each heading's own name instead of hiding it
 * inside one opaque "⋯ N lines hidden" bar.
 *
 * `computeDisplayItems` itself stays entirely unaware Markdown sections
 * exist — same "separate pass over its output" shape as
 * {@link insertPeeks}/{@link insertComments}, and for the same reason: a
 * CHANGED section's anchor row simply isn't in `pinned` for a Markdown file
 * in the first place (`SplitDiff.tsx`'s own `pinnedRows` doc explains why —
 * pinning it, the way Go pins a changed declaration's anchor, is exactly
 * what used to fragment a Markdown file's context runs into pieces too
 * short to ever fold), so gap folding already ran over the WHOLE context
 * run, undivided by heading boundaries, before this function ever sees it.
 * This is purely a presentation split of an already-decided gap, never a
 * second folding decision.
 *
 * A gap `[start, end)` with heading rows `h1 < h2 < ... < hk` inside it
 * (`start <= hI < end`) becomes `[start, h1), [h1, h2), ..., [hk, end)` —
 * the leading `[start, h1)` piece is omitted when `start === h1` (a gap
 * starting exactly on a heading has no headless piece before it). Every
 * piece from `hI` onward carries `headingRow: hI`; a piece with no heading
 * inside it (including the whole gap, unchanged, when no heading falls in
 * it at all) carries none. `anchorCount` is dropped from every piece
 * regardless — see `DisplayItem`'s own doc on why a Markdown gap never
 * shows it. Non-`gap` items pass through untouched.
 *
 * `headingRows` must be sorted ascending, same convention as
 * `computeDisplayItems`'s own `anchors` option; both walk `items` and
 * `headingRows` forward together in a single sweep (items already come out
 * of `computeDisplayItems` in ascending row order), never re-scanning from
 * the start. A row named in `headingRows` that never lands inside any `gap`
 * (folded away, hidden, or already an ordinary visible `row`) is simply
 * skipped over — this function only ever narrows existing gaps, never
 * invents a boundary that folding itself didn't already produce.
 */
export function splitMarkdownGaps(items: DisplayItem[], headingRows: number[]): DisplayItem[] {
  if (headingRows.length === 0) return items;
  const result: DisplayItem[] = [];
  let ptr = 0;
  for (const item of items) {
    if (item.type !== 'gap') {
      result.push(item);
      continue;
    }
    while (ptr < headingRows.length && headingRows[ptr] < item.start) ptr++;
    let pieceStart = item.start;
    let pieceHeading: number | undefined;
    while (ptr < headingRows.length && headingRows[ptr] < item.end) {
      const heading = headingRows[ptr];
      ptr++;
      if (heading > pieceStart) {
        result.push(
          pieceHeading !== undefined
            ? { type: 'gap', start: pieceStart, end: heading, headingRow: pieceHeading }
            : { type: 'gap', start: pieceStart, end: heading },
        );
      }
      pieceStart = heading;
      pieceHeading = heading;
    }
    result.push(
      pieceHeading !== undefined
        ? { type: 'gap', start: pieceStart, end: item.end, headingRow: pieceHeading }
        : { type: 'gap', start: pieceStart, end: item.end },
    );
  }
  return result;
}
