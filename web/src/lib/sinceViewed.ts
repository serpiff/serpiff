// Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "表示"): the
// pure post-processing pass that replaces a `since_viewed` unit's own
// row/gap/folded/peek/comments items with its OWN diff against
// `viewed_text` (the default "from viewed" display). `SplitDiff.tsx` applies
// this to its `displayItems` AFTER `insertPeeks`/`insertComments` (and, for
// Markdown, `splitMarkdownGaps`) — never rows/gaps/folds are DECIDED here,
// only replaced, and a peek/comment already spliced onto one of the unit's
// rows survives the replacement rather than needing its own separate
// wiring. Framework-free, like `hunks.ts`, so this is unit-testable without
// React or the virtualizer.

import type { DiffRow, DiffSide } from '../api/types';
import { CONTEXT, type CommentsDisplayItem, type DisplayItem, type Range, type UnifiedDisplayItem, type UnifiedSide } from './hunks';

/** One `since_viewed` unit CURRENTLY shown `from viewed` — a unit toggled to
 * `from base` (docs/design.md §6 "トグル") is simply never passed to
 * {@link applySinceViewed} at all, and renders exactly as it did before this
 * feature existed. Everything the replacement needs, precomputed by the
 * caller (`SplitDiff.tsx`) from `DeclEntry`/the fetched
 * `SinceViewedResponse`/`placedThreads`. */
export interface SinceViewedUnit {
  key: string;
  /** The unit's FIRST segment (`DeclEntry.segments[0]`, i.e. `anchorRow`'s
   * own row) — where the replacement is anchored. A unit with more than one
   * segment (rare — a moved declaration, `core::decls::align`'s own doc)
   * shows its replacement at this position only; every OTHER segment is
   * dropped entirely, same as `extraSegments` below (docs/design.md §6:
   * "複数 segment の単位は先頭の segment の位置に1つの区間として出し、残り
   * の segment は出さない"). */
  start: number;
  end: number;
  /** `DeclEntry.segments.slice(1)` — dropped entirely (no item at all, not
   * even a gap), like a `hidden` range in `computeDisplayItems`. */
  extraSegments: Range[];
  /** `SinceViewedDecl.rows` — already offset server-side so `right.number`
   * matches this file's own HEAD line numbers (`unit.start - 1`, the same
   * offset the server added). */
  rows: DiffRow[];
  /** Comments/threads on this unit's BASE side, across every segment — see
   * `SinceViewedHeaderItem.baseCommentCount`'s own doc (`hunks.ts`). */
  baseCommentCount: number;
  /** `SinceViewedDecl.base_changed_lines` — see `SinceViewedHeaderItem.baseChangedLines` (`hunks.ts`). */
  baseChangedLines: number;
}

/**
 * Maps a HEAD line number to the original `rows` index that carries it, for
 * every row in `rows[start, end)` that has a `right` side — the "right-side
 * row present in both the base diff and the since-viewed diff" bijection
 * docs/design.md §6 relies on (both diff HEAD's exact same
 * `start_line..=end_line` slice, just against different left content), used
 * to carry a `since_viewed` unit's replacement rows back to the index
 * peek/comment/selection/hover/jump already key off. Exported for tests and
 * for `SplitDiff.tsx`'s own token-index-key reuse of the right side.
 */
export function rowIndexByHeadLine(rows: DiffRow[], start: number, end: number): Map<number, number> {
  const map = new Map<number, number>();
  const lo = Math.max(0, start);
  const hi = Math.min(rows.length, end);
  for (let i = lo; i < hi; i++) {
    const right = rows[i].right;
    if (right) map.set(right.number, i);
  }
  return map;
}

/**
 * Review m2: the SAME map as {@link rowIndexByHeadLine}, but built from
 * EVERY one of `unit`'s segments (its main range AND `extraSegments`), not
 * just the main one — a moved declaration (`core::decls::align`'s own doc;
 * `crates/core/src/decls.rs` around its "moved" test) can have its HEAD-side
 * rows land entirely in a segment OTHER than the first: `segments[0]` is
 * sometimes the base-only (no `right`) half of the row range, with the
 * actual HEAD content in `segments[1]`. Using only `unit.start`/`unit.end`
 * there left every one of `unit.rows`' right-side lines unable to find a
 * match at all — `rowIndex` came back `null` for every row, breaking
 * selection/hover/jump/peek/comments for the whole unit. The unit's
 * replacement is still spliced in at `unit.start` alone (only ONE segment's
 * position ever shows the block, docs/design.md §6) — this only widens
 * where the ORIGINAL row index for a given HEAD line is looked UP, not
 * where the block itself renders.
 */
function unitRowIndexMap(rows: DiffRow[], unit: SinceViewedUnit): Map<number, number> {
  return headLineIndexOfSegments(rows, [{ start: unit.start, end: unit.end }, ...unit.extraSegments]);
}

/** {@link unitRowIndexMap} for a plain list of segments (`lib/useSearch.ts`
 * has the declaration's segments, not a `SinceViewedUnit`). */
export function headLineIndexOfSegments(rows: DiffRow[], segments: Range[]): Map<number, number> {
  const map = new Map<number, number>();
  for (const seg of segments) {
    for (const [line, idx] of rowIndexByHeadLine(rows, seg.start, seg.end)) map.set(line, idx);
  }
  return map;
}

/**
 * Issue #1200 (docs/design.md §6 "表示"): the rows a since-viewed gap must not
 * swallow, as original `rows` indices — what has something to show on the
 * RIGHT of the since-viewed display: a right-side thread, suggestion,
 * question, annotation (always right) or new draft, and an open peek. A
 * base-side-only card draws nothing in `from viewed`, so pinning its row would
 * leave one unexplained line between two gaps. `SplitDiff.tsx` and the
 * search (`computeRawDisplayedRows`) both build their pinned set here;
 * search has no peeks or draft of its own (its own top doc), so it leaves
 * those out.
 */
export function sinceViewedPinnedRows(parts: {
  threads?: ReadonlyMap<number, readonly { side: DiffSide }[]>;
  suggestions?: ReadonlyMap<number, readonly { side: DiffSide }[]>;
  questions?: ReadonlyMap<number, readonly { side: DiffSide }[]>;
  annotations?: Iterable<number>;
  draft?: { row: number; side: DiffSide } | null;
  peeks?: Iterable<number>;
}): Set<number> {
  const out = new Set<number>();
  for (const map of [parts.threads, parts.suggestions, parts.questions]) {
    if (!map) continue;
    for (const [row, list] of map) if (list.some((x) => x.side === 'right')) out.add(row);
  }
  for (const row of parts.annotations ?? []) out.add(row);
  if (parts.draft && parts.draft.side === 'right') out.add(parts.draft.row);
  for (const row of parts.peeks ?? []) out.add(row);
  return out;
}

/**
 * Issue #1200: `pinned` plus, for every pinned row inside the unit that no
 * since-viewed row resolves to (a `start_line`/`end_line` mismatch at the
 * margin; `applySinceViewed` hangs such an item after the nearest preceding
 * resolved row), that nearest row — it must stay visible for the item to have
 * somewhere to hang. Shared by the display and the search.
 */
export function pinWithLeftoverAnchors(
  pinned: ReadonlySet<number>,
  svRows: DiffRow[],
  byHeadLine: Map<number, number>,
  isWithinUnit: (index: number) => boolean,
): Set<number> {
  const consumed = new Set<number>();
  for (const row of svRows) {
    if (!row.right) continue;
    const idx = byHeadLine.get(row.right.number);
    if (idx !== undefined) consumed.add(idx);
  }
  const sorted = [...consumed].sort((a, b) => a - b);
  const out = new Set(pinned);
  for (const idx of pinned) {
    if (!isWithinUnit(idx) || consumed.has(idx)) continue;
    let anchor: number | null = null;
    for (const r of sorted) {
      if (r <= idx) anchor = r;
      else break;
    }
    if (anchor !== null) out.add(anchor);
  }
  return out;
}

/** One gap {@link planSinceViewedGaps} decides: `[from, to)` indexes the
 * unit's since-viewed `rows`; `[start, end)` is the same stretch as original
 * `rows` indices (what the gap item and `expandGap` use); `hidden` is the
 * number of since-viewed rows it hides; `rows` lists their original indices. */
export interface SinceViewedGapPlan {
  from: number;
  to: number;
  start: number;
  end: number;
  hidden: number;
  rows: number[];
}

/**
 * Issue #1200 (docs/design.md §6 "表示"): which stretches of a since-viewed
 * unit's own `svRows` fold into a gap — the same rule as §2 "hunk 折りたたみ"
 * (`computeDisplayItems`), over the since-viewed rows: a row with
 * `kind !== 'context'` (`whitespace` included) keeps `context` rows around it,
 * and the remaining runs of context rows become gaps unless they are
 * `context * 2` rows or fewer. Never folded: a row whose original index is in
 * `pinned` (a right-side thread, an open peek), one inside an `expanded`
 * range, and a row with no original index (`byHeadLine` can't resolve it, so
 * a gap range couldn't name it) — each also ends the run it sits in. Pure, so
 * the display (`applySinceViewed`) and the search (`computeRawDisplayedRows`)
 * decide the same thing.
 */
export function planSinceViewedGaps(
  svRows: DiffRow[],
  byHeadLine: Map<number, number>,
  pinned: ReadonlySet<number>,
  expanded: Range[],
  context = CONTEXT,
): SinceViewedGapPlan[] {
  const n = svRows.length;
  const indexOf = svRows.map((row) => (row.right ? (byHeadLine.get(row.right.number) ?? null) : null));
  const visible = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (svRows[i].kind !== 'context') visible.fill(1, Math.max(0, i - context), Math.min(n, i + context + 1));
    const idx = indexOf[i];
    if (idx === null || pinned.has(idx) || expanded.some((r) => idx >= r.start && idx < r.end)) visible[i] = 1;
  }
  const plans: SinceViewedGapPlan[] = [];
  let i = 0;
  while (i < n) {
    if (visible[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && !visible[j]) j++;
    if (j - i > context * 2) {
      const rows = indexOf.slice(i, j) as number[];
      plans.push({ from: i, to: j, start: rows[0], end: rows[rows.length - 1] + 1, hidden: j - i, rows });
    }
    i = j;
  }
  return plans;
}

/** Whether original row index `idx` falls in any of `unit`'s segments (main
 * range or an extra one) — review m2/a8's own "look across every segment"
 * rule, reused to scope a leftover peek/comments extra to its own unit. */
function isWithinUnit(unit: SinceViewedUnit, idx: number): boolean {
  if (idx >= unit.start && idx < unit.end) return true;
  return unit.extraSegments.some((seg) => idx >= seg.start && idx < seg.end);
}

function rowIndexOf(item: DisplayItem): number | null {
  if (item.type === 'row') return item.index;
  if (item.type === 'peek') return item.row;
  if (item.type === 'comments') return item.index;
  return null;
}

/**
 * `range` with every overlapping piece of `cuts` removed — used to keep a
 * `gap` item from re-showing rows a `since_viewed` unit's replacement
 * already covers (its own main range) or has dropped entirely (an extra
 * segment), when only PART of that gap actually falls inside one (its tail
 * runs into the next declaration's own untouched context, say — the START
 * of a unit's main range is never inside a `gap` in the first place, since
 * its anchor row is always pinned; see {@link applySinceViewed}'s own doc).
 * Returns the remaining sub-ranges, in ascending order, each non-empty.
 */
function subtractRanges(range: Range, cuts: Range[]): Range[] {
  let pieces: Range[] = [range];
  for (const cut of cuts) {
    const next: Range[] = [];
    for (const p of pieces) {
      const lo = Math.max(p.start, cut.start);
      const hi = Math.min(p.end, cut.end);
      if (hi <= lo) {
        next.push(p); // No overlap with this cut.
        continue;
      }
      if (p.start < lo) next.push({ start: p.start, end: lo });
      if (hi < p.end) next.push({ start: hi, end: p.end });
    }
    pieces = next;
  }
  return pieces;
}

/**
 * Replaces each of `units`' own row/gap/folded/peek/comments items in
 * `items` with its "from viewed" display (docs/design.md §6) — a heading item
 * (`SinceViewedHeaderItem`) plus one item per row of its own diff against
 * `viewed_text` (`SinceViewedRowItem`), spliced in at the unit's anchor
 * position. `path` is stamped onto every produced item (both item types'
 * own `path` field) — `SplitDiff.tsx` calls this once per file, so it's the
 * same for the whole call.
 *
 * - The unit's MAIN range (`unit.start`/`unit.end`) is replaced the first
 *   time this walk reaches ANY item touching it — always its own anchor
 *   `{ type: 'row' }` item: a `since_viewed` unit is never `unchanged`
 *   (docs/design.md §6 "対象": only `added`/`modified`), and a changed
 *   unit's anchor is always pinned out of a hunk gap (docs/design.md §7),
 *   and a FOLDED unit is simply never passed here at all (its own
 *   `{ type: 'folded' }` row keeps rendering unchanged — docs/design.md §6
 *   "表示": "宣言が畳まれている...ときは今どおり畳んだ行"). Every OTHER item
 *   touching that same range (later rows, or a `gap`/`peek`/`comments`
 *   further into it) is then silently dropped, having already been
 *   absorbed into that one replacement.
 * - A `gap` item that only PARTIALLY overlaps a unit's main or extra range
 *   is clipped to what's left OUTSIDE it, rather than dropped outright
 *   ({@link subtractRanges}) — `anchorCount`/`headingRow` are dropped from a
 *   clipped piece (a deliberate simplification: recomputing them would need
 *   the caller's own `anchors`/heading data, which this pure function
 *   doesn't have; an UNCLIPPED gap keeps its own object, `anchorCount`/
 *   `headingRow` included). A `folded` item never needs this: `align()`
 *   partitions rows disjointly across declarations, and an ACTIVE unit is
 *   never itself folded (above), so a `folded` item in `items` always
 *   belongs to some other, non-overlapping declaration.
 * - Every row within a unit's OWN diff that maps back to an original row
 *   index (`rowIndex`, via HEAD line number, looked up across EVERY one of
 *   the unit's segments — review m2, {@link unitRowIndexMap}) carries
 *   forward whatever `peek`/right-side-only `comments` item followed that
 *   row's `{ type: 'row' }` item in `items` — this is what keeps a
 *   right-side comment/peek/hover/jump working unmodified (docs/design.md
 *   §6: "右側の行コメント...ピークは既存の仕組みのまま動かす"). A `comments`
 *   item's `left` threads/editor are stripped before carrying it at all
 *   (review m1) — the unit's BASE side has no row left to attach them to.
 * - Review a8: a peek/comments extra whose own origin row never turns up as
 *   any `unit.rows` entry's `rowIndex` (a `start_line`/`end_line` mismatch
 *   at the margin — see `buildReplacement`'s own doc) is attached to the
 *   nearest PRECEDING row that DID resolve, or right after the heading when
 *   none did, rather than silently dropped.
 */
export function applySinceViewed(
  items: DisplayItem[],
  path: string,
  rows: DiffRow[],
  units: SinceViewedUnit[],
  /** Issue #1200: rows that never fold into a since-viewed gap —
   * `sinceViewedPinnedRows`' set (right-side cards and open peeks), NOT
   * `computeDisplayItems`' `pinned`: a base-side-only card draws nothing in
   * "from viewed", so pinning its row would leave one unexplained line
   * between two gaps. */
  pinned: ReadonlySet<number> = new Set(),
  /** Issue #1200: the store's `gapExpanded` ranges for this file. */
  expanded: Range[] = [],
): DisplayItem[] {
  if (units.length === 0) return items;

  const mainRangeByRow = new Map<number, SinceViewedUnit>();
  const extraRows = new Set<number>();
  const allCuts: Range[] = [];
  for (const unit of units) {
    allCuts.push({ start: unit.start, end: unit.end });
    for (let i = Math.max(0, unit.start); i < Math.min(rows.length, unit.end); i++) mainRangeByRow.set(i, unit);
    for (const seg of unit.extraSegments) {
      allCuts.push(seg);
      for (let i = Math.max(0, seg.start); i < Math.min(rows.length, seg.end); i++) extraRows.add(i);
    }
  }

  // Every trailing `peek`/`comments` item currently following a given row's
  // `{ type: 'row' }` item — carried onto that row's replacement below.
  //
  // Review m1: a `comments` item is carried RIGHT-SIDE ONLY — its `left`
  // threads (and a left-side draft `editor`) are on the unit's BASE side,
  // which `from viewed` doesn't show a row for at all (docs/design.md §6:
  // "左側にはコメントもホバーも付けず"). Rendering them here would both
  // double-count against the heading's own `baseCommentCount` note AND
  // disagree with `lib/useSearch.ts`'s `isCommentDisplayed` (which already
  // treats a base-side thread in an active range as not displayed — see
  // that module's own `sinceViewedActiveRanges`). An item left with nothing
  // on either side once `left`/a left `editor` are stripped is dropped
  // entirely, same as `insertComments` itself never producing an empty one.
  const extrasAfterRow = new Map<number, DisplayItem[]>();
  let lastRow: number | null = null;
  for (const item of items) {
    if (item.type === 'row') {
      lastRow = item.index;
    } else if (item.type === 'peek' && lastRow !== null) {
      const list = extrasAfterRow.get(lastRow);
      if (list) list.push(item);
      else extrasAfterRow.set(lastRow, [item]);
    } else if (item.type === 'comments' && lastRow !== null) {
      const rightOnly: CommentsDisplayItem = {
        ...item,
        left: [],
        leftSuggestions: [],
        leftQuestions: [],
        editor: item.editor?.side === 'left' ? null : item.editor,
      };
      if (
        rightOnly.right.length > 0 ||
        (rightOnly.rightSuggestions?.length ?? 0) > 0 ||
        (rightOnly.rightQuestions?.length ?? 0) > 0 ||
        (rightOnly.annotations?.length ?? 0) > 0 ||
        rightOnly.editor !== null
      ) {
        const list = extrasAfterRow.get(lastRow);
        if (list) list.push(rightOnly);
        else extrasAfterRow.set(lastRow, [rightOnly]);
      }
    } else {
      lastRow = null;
    }
  }

  function buildReplacement(unit: SinceViewedUnit): DisplayItem[] {
    const byHeadLine = unitRowIndexMap(rows, unit); // Review m2.

    // The original row indices `unit.rows` ACTUALLY resolves to below (via
    // each row's own `right.number` looked up in `byHeadLine`) — NOT every
    // index `byHeadLine` merely knows about: those can disagree at the
    // margins (docs/design.md §6's own "後ろの空行がぶら下がる"
    // `start_line`/`end_line` mismatch), which is exactly what review a8's
    // leftover handling below needs to detect.
    const consumed = new Set<number>();
    for (const row of unit.rows) {
      if (!row.right) continue;
      const idx = byHeadLine.get(row.right.number);
      if (idx !== undefined) consumed.add(idx);
    }
    const consumedSorted = [...consumed].sort((a, b) => a - b);

    // Review a8: a peek/comments extra whose origin row falls somewhere in
    // THIS unit (main range or an extra segment) but never turns up as any
    // `unit.rows` entry's own `rowIndex` above. Rather than silently
    // dropping it, attach it right after whichever ALREADY-PLACED row is
    // nearest to it (the largest consumed original index still `<=` its
    // own), or right after the heading when there isn't one — grouped up
    // front so the forEach below can splice each group in without
    // re-scanning.
    const leftoverAfter = new Map<number | null, DisplayItem[][]>();
    for (const [idx, extras] of extrasAfterRow) {
      if (!isWithinUnit(unit, idx) || consumed.has(idx)) continue;
      let anchor: number | null = null;
      for (const r of consumedSorted) {
        if (r <= idx) anchor = r;
        else break;
      }
      const group = leftoverAfter.get(anchor);
      if (group) group.push(extras);
      else leftoverAfter.set(anchor, [extras]);
    }

    // Issue #1200: a leftover extra hangs after its anchor row, so that row
    // must stay visible.
    const pins = pinWithLeftoverAnchors(
      new Set([...pinned, ...extrasAfterRow.keys()]),
      unit.rows,
      byHeadLine,
      (idx) => isWithinUnit(unit, idx),
    );
    const plans = new Map<number, SinceViewedGapPlan>();
    for (const plan of planSinceViewedGaps(unit.rows, byHeadLine, pins, expanded)) plans.set(plan.from, plan);

    const result: DisplayItem[] = [
      { type: 'since-viewed-header', path, key: unit.key, baseCommentCount: unit.baseCommentCount, baseChangedLines: unit.baseChangedLines },
    ];
    for (const extras of leftoverAfter.get(null) ?? []) result.push(...extras);
    let skipTo = 0;
    unit.rows.forEach((row, svIndex) => {
      if (svIndex < skipTo) return;
      const plan = plans.get(svIndex);
      if (plan) {
        result.push({ type: 'gap', start: plan.start, end: plan.end, hiddenLines: plan.hidden, hiddenRows: plan.rows });
        skipTo = plan.to;
        return;
      }
      const rowIndex = row.right ? (byHeadLine.get(row.right.number) ?? null) : null;
      result.push({ type: 'since-viewed-row', path, key: unit.key, svIndex, row, rowIndex });
      if (rowIndex !== null) {
        const extras = extrasAfterRow.get(rowIndex);
        if (extras) result.push(...extras);
        for (const leftover of leftoverAfter.get(rowIndex) ?? []) result.push(...leftover);
      }
    });
    return result;
  }

  const visited = new Set<string>();
  const result: DisplayItem[] = [];
  for (const item of items) {
    const idx = rowIndexOf(item);
    if (idx !== null) {
      if (extraRows.has(idx)) continue; // An extra segment's row — dropped, like `hidden`.
      const unit = mainRangeByRow.get(idx);
      if (unit) {
        if (!visited.has(unit.key)) {
          visited.add(unit.key);
          result.push(...buildReplacement(unit));
        }
        continue; // Already emitted above (or by an earlier item of the same unit) — drop.
      }
      result.push(item);
      continue;
    }
    if (item.type === 'gap') {
      // Issue #1510: the whole-file unit (key `""`) has no pinned anchor row, so when the base diff has no `row`
      // item at all (every row is context: one gap over the file) the gap is the first item to touch the unit.
      for (const unit of units) {
        if (unit.key !== '' || visited.has(unit.key)) continue;
        if (item.start < unit.end && item.end > unit.start) {
          visited.add(unit.key);
          result.push(...buildReplacement(unit));
        }
      }
      const pieces = subtractRanges({ start: item.start, end: item.end }, allCuts);
      for (const p of pieces) {
        result.push(p.start === item.start && p.end === item.end ? item : { type: 'gap', start: p.start, end: p.end });
      }
      continue;
    }
    result.push(item);
  }
  return result;
}

/** {@link buildRowDisplayIndex}'s result — `SplitDiff.tsx`'s own
 * `rowDisplayIndex`/`foldedDisplayIndexByKey`/`peekDisplayIndexByRow`/
 * `sinceViewedHeaderDisplayIndexByKey`, computed once per `displayItems`
 * array so the sticky strip's "is the anchor already visible" check and the
 * scroll-to-declaration effect can translate something row/declaration-
 * shaped into a concrete virtualizer index. */
export interface RowDisplayIndexes {
  /** Row index -> its position in `displayItems`: a `{ type: 'row' }`
   * item's own `index`, a `{ type: 'since-viewed-row' }` item's own
   * `rowIndex` (when it has one), OR — review m3 — a unit's ANCHOR row
   * index, pinned to its `{ type: 'since-viewed-header' }` item's position
   * REGARDLESS of what a `since-viewed-row` mapping for that SAME index
   * would otherwise say.
   *
   * Issue #229 (docs/design.md §2 "Unified 表示"): in the Unified list, a
   * `uline`/`since-viewed-uline` item counts the same way, and a row split
   * into `-`/`+` resolves to its `+` (head) item — the `-` only when it's
   * the row's only item (a `removed` row). */
  rowDisplayIndex: Map<number, number>;
  /** Issue #229 (docs/design.md §2 "Unified 表示" "行 → 表示位置の索引"):
   * row index -> the FIRST item it appears as — its `-` line when a Unified
   * run puts that ahead of its `+` line, otherwise the same item as
   * `rowDisplayIndex` (always so in Split). What a declaration's anchor is
   * drawn on and landed at (DOM id, ▾, `DeclControls`, scroll-to-declaration,
   * the sticky strip's "anchor visible" check), so the declaration starts
   * where its first line does. Same since-viewed heading pin as
   * `rowDisplayIndex`. */
  firstRowDisplayIndex: Map<number, number>;
  /** Issue #229: row index -> its base (`-`) line's item, for rows the
   * Unified list splits (or a `removed` row's only line) — where a search
   * match on the LEFT side lands. Empty in Split (a row is one item there;
   * callers fall back to `rowDisplayIndex`). */
  baseRowDisplayIndex: Map<number, number>;
  foldedDisplayIndexByKey: Map<string, number>;
  peekDisplayIndexByRow: Map<number, number>;
  sinceViewedHeaderDisplayIndexByKey: Map<string, number>;
}

/**
 * Review m3 (docs/design.md §6's own "アンカー = 見出しの行...として扱う"):
 * a unit's own anchor row index (`unit.start`) always resolves to its
 * `{ type: 'since-viewed-header' }` item's position, NEVER a
 * `{ type: 'since-viewed-row' }`'s — even when the anchor's own HEAD line
 * survives (the overwhelmingly common case) and would otherwise win by
 * running later in the forward pass below. The heading fully REPLACES the
 * anchor row while active (not merely "whichever row happens to end up
 * there"), so a jump/sticky-strip target for the unit must land exactly on
 * it; landing one row low instead scrolls the heading itself out from under
 * the sticky chrome, which then reads as "the anchor isn't visible" and
 * draws the strip right over that first content row — the bug this
 * function's own final pass exists to fix (it runs AFTER the main forEach,
 * so it always wins regardless of iteration order).
 *
 * Extracted out of `SplitDiff.tsx` as its own pure function specifically so
 * this rule has a test that doesn't need to mount the component.
 */
export function buildRowDisplayIndex(displayItems: UnifiedDisplayItem[], units: SinceViewedUnit[]): RowDisplayIndexes {
  const rowDisplayIndex = new Map<number, number>();
  const firstRowDisplayIndex = new Map<number, number>();
  const baseRowDisplayIndex = new Map<number, number>();
  const foldedDisplayIndexByKey = new Map<string, number>();
  const peekDisplayIndexByRow = new Map<number, number>();
  const sinceViewedHeaderDisplayIndexByKey = new Map<string, number>();
  // A Split item: the row's one item for all three.
  function setRow(rowIndex: number, i: number) {
    rowDisplayIndex.set(rowIndex, i);
    if (!firstRowDisplayIndex.has(rowIndex)) firstRowDisplayIndex.set(rowIndex, i);
  }
  // Issue #229: a base (`-`) line never displaces its row's head line, in
  // whichever order the two come.
  function setLine(rowIndex: number, side: UnifiedSide, i: number) {
    if (!firstRowDisplayIndex.has(rowIndex)) firstRowDisplayIndex.set(rowIndex, i);
    if (side === 'left') baseRowDisplayIndex.set(rowIndex, i);
    if (side === 'left' && rowDisplayIndex.has(rowIndex)) return;
    rowDisplayIndex.set(rowIndex, i);
  }
  displayItems.forEach((item, i) => {
    if (item.type === 'row') setRow(item.index, i);
    else if (item.type === 'folded' && !foldedDisplayIndexByKey.has(item.key)) foldedDisplayIndexByKey.set(item.key, i);
    else if (item.type === 'peek') peekDisplayIndexByRow.set(item.row, i);
    else if (item.type === 'since-viewed-header') sinceViewedHeaderDisplayIndexByKey.set(item.key, i);
    else if (item.type === 'since-viewed-row' && item.rowIndex !== null) setRow(item.rowIndex, i);
    else if (item.type === 'uline') setLine(item.index, item.side, i);
    else if (item.type === 'since-viewed-uline' && item.rowIndex !== null) setLine(item.rowIndex, item.side, i);
  });
  for (const unit of units) {
    // Issue #1510: the whole-file unit (key `""`) has no declaration anchor — its first row stays its own content
    // row (a search match or a jump to line 1 lands on the line, not on the heading).
    if (unit.key === '') continue;
    const headerIndex = sinceViewedHeaderDisplayIndexByKey.get(unit.key);
    if (headerIndex !== undefined) {
      rowDisplayIndex.set(unit.start, headerIndex);
      firstRowDisplayIndex.set(unit.start, headerIndex);
    }
  }
  return {
    rowDisplayIndex,
    firstRowDisplayIndex,
    baseRowDisplayIndex,
    foldedDisplayIndexByKey,
    peekDisplayIndexByRow,
    sinceViewedHeaderDisplayIndexByKey,
  };
}

/**
 * Review m5 (docs/design.md §6 "取得"): whether a fetched
 * `SinceViewedResponse` is safe to use as authoritative RIGHT NOW — its own
 * `head_sha` must match the file diff's, or it's a STALE response left over
 * from before a push. A `head_updated` push invalidates both
 * `keys.fileDiff`/`keys.sinceViewed` under the shared `keys.session(id)`
 * prefix, but the two queries settle independently, so this file's
 * `since-viewed` response can still be sitting on the PREVIOUS head for a
 * moment after `diffQuery.data` has already moved to the new one (or vice
 * versa) — pairing one head's rows with the other's declarations would be
 * wrong. `undefined` on either side (not yet fetched) answers `false` too.
 */
export function sinceViewedHeadMatches(
  responseHeadSha: string | null | undefined,
  fileDiffHeadSha: string | null | undefined,
): boolean {
  return responseHeadSha != null && fileDiffHeadSha != null && responseHeadSha === fileDiffHeadSha;
}

/**
 * Review m4/m5 (docs/design.md §6 "取得"): whether `FileDiffSection.tsx`
 * should keep showing its "Loading diff…" placeholder for a candidate
 * file's own since-viewed fetch rather than rendering the diff — TRUE only
 * while genuinely nothing usable exists yet:
 * - The fetch hasn't landed even once (`isPending`) — review m4: this can
 *   never flip back to `true` once real data has arrived, since a Viewed PUT
 *   no longer removes the query from the cache the instant a unit stops
 *   being `since_viewed` (that used to force an immediate, visible refetch —
 *   `d.since_viewed` alone already excludes a just-viewed unit from the
 *   toggle, so dropping the cache too was never needed).
 * - OR the response IS in hand but STALE (`!headMatches` — {@link
 *   sinceViewedHeadMatches}) AND a fresh one is actually in flight
 *   (`isFetching`) to replace it — a push invalidates both queries
 *   together, so the mismatch is almost always momentary.
 *
 * A stale response with nothing currently fetching falls through instead
 * (renders the base diff, no toggle at all) rather than waiting forever —
 * same "取得に失敗したら base で出す" fallback an outright fetch failure
 * already gets.
 */
export function sinceViewedStillLoading(params: {
  hasCandidate: boolean;
  isPending: boolean;
  headMatches: boolean;
  isFetching: boolean;
}): boolean {
  if (!params.hasCandidate) return false;
  return params.isPending || (!params.headMatches && params.isFetching);
}

/**
 * Issue #1200 (docs/design.md §6 "検索"): the number shown on a since-viewed
 * gap's match badge — only the matches a reader could reach by opening it:
 * right-side (`right` / `both`) line matches on the since-viewed rows it
 * hides (`hiddenRows`). A base-only row inside the span, or the left side of a
 * row that is context in the since-viewed diff, never shows there.
 */
export function countSinceViewedGapMatches(
  hiddenRows: readonly number[],
  matchesForRow: (row: number) => readonly { side: string }[],
): number {
  let n = 0;
  for (const row of hiddenRows) for (const m of matchesForRow(row)) if (m.side === 'right' || m.side === 'both') n++;
  return n;
}

/**
 * Whether a file's `since-viewed` response is worth fetching (docs/design.md §6 "取得"): the declaration UI is on,
 * the diff is not the forced (too large) one, and the file list flags something to show — a declaration's
 * `since_viewed`, or (Issue #1510) the file's own `since_viewed` for a file without declaration units. The same
 * condition for both, so one fetch serves either. `FileDiffBody` is only mounted for an unfolded file.
 */
export function hasSinceViewedCandidate(
  entry: { since_viewed: boolean; decls?: readonly { since_viewed: boolean }[] | null },
  force: boolean,
): boolean {
  return !force && ((entry.since_viewed && entry.decls == null) || (entry.decls?.some((d) => d.since_viewed) ?? false));
}
