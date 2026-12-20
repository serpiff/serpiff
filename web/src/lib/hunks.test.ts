import { describe, expect, it } from 'vitest';

import type { DiffRow, RowKind, LineThread } from '../api/types';
import {
  CONTEXT,
  commentsItemKey,
  computeDisplayItems,
  expandGap,
  insertComments,
  insertPeeks,
  mergeRanges,
  splitMarkdownGaps,
} from './hunks';
import type { DisplayItem, FoldedRange, Range } from './hunks';
import type { CheckAnnotation, QuestionThread, Suggestion } from '../api/types';

/** Builds a minimal `DiffRow[]` from a list of kinds — this module's logic
 * only ever looks at `row.kind`, so line text/numbers are irrelevant and
 * left constant. */
function rowsOf(kinds: RowKind[]): DiffRow[] {
  return kinds.map((kind, i) => ({
    left: { number: i + 1, text: '' },
    right: { number: i + 1, text: '' },
    kind,
  }));
}

/** `'.'` = context, `'x'` = changed (kind doesn't matter beyond `!== 'context'`,
 * so every non-context row uses `'added'`) — lets test tables read as a
 * single compact string instead of a verbose kind array. */
function rows(spec: string): DiffRow[] {
  return rowsOf([...spec].map((c) => (c === '.' ? 'context' : 'added')));
}

function gaps(items: DisplayItem[]): Range[] {
  return items.filter((it): it is Extract<DisplayItem, { type: 'gap' }> => it.type === 'gap').map(({ start, end }) => ({ start, end }));
}

function rowIndices(items: DisplayItem[]): number[] {
  return items.filter((it): it is Extract<DisplayItem, { type: 'row' }> => it.type === 'row').map((it) => it.index);
}

function foldedItems(items: DisplayItem[]): Array<{ key: string; start: number; end: number }> {
  return items
    .filter((it): it is Extract<DisplayItem, { type: 'folded' }> => it.type === 'folded')
    .map(({ key, start, end }) => ({ key, start, end }));
}

/** Invariant every `computeDisplayItems` result must satisfy regardless of
 * inputs: every row index 0..n-1 is accounted for exactly once, either as
 * its own `row` item or inside exactly one `gap`'s/`folded`'s `[start,
 * end)`. Used as an extra sanity check alongside the exact-shape assertions
 * below. */
function assertCovers(items: DisplayItem[], n: number) {
  const covered = new Array<number>(n).fill(0);
  for (const item of items) {
    if (item.type === 'row') {
      covered[item.index]++;
    } else if (item.type === 'peek' || item.type === 'comments' || item.type === 'since-viewed-header' || item.type === 'since-viewed-row') {
      // `computeDisplayItems` itself never produces any of these (only
      // `insertPeeks`/`insertComments`/`lib/sinceViewed.ts`'s `applySinceViewed`
      // do, in their own describe blocks/test files) — never reached here,
      // kept only so this stays exhaustive for the type checker.
      continue;
    } else {
      for (let i = item.start; i < item.end; i++) covered[i]++;
    }
  }
  expect(covered.every((c) => c === 1)).toBe(true);
}

describe('computeDisplayItems', () => {
  it('yields a single gap when the file has no changes at all', () => {
    // 20 context rows, well over context*2 (6) so it's guaranteed to fold.
    const r = rows('.'.repeat(20));
    const items = computeDisplayItems(r);
    assertCovers(items, 20);
    expect(items).toEqual([{ type: 'gap', start: 0, end: 20 }]);
  });

  it('keeps a change at the very start of the file with only a trailing gap', () => {
    // change at index 0; context 0..3 visible; rest (4..19) is a 16-row
    // run, > context*2 (6), so it folds.
    const r = rows('x' + '.'.repeat(19));
    const items = computeDisplayItems(r);
    assertCovers(items, 20);
    expect(rowIndices(items)).toEqual([0, 1, 2, 3]);
    expect(gaps(items)).toEqual([{ start: 4, end: 20 }]);
  });

  it('keeps a change at the very end of the file with only a leading gap', () => {
    const r = rows('.'.repeat(19) + 'x');
    const items = computeDisplayItems(r);
    assertCovers(items, 20);
    expect(gaps(items)).toEqual([{ start: 0, end: 16 }]);
    expect(rowIndices(items)).toEqual([16, 17, 18, 19]);
  });

  it('keeps a change in the middle with gaps on both sides', () => {
    // 30 rows, change at index 15.
    const r = rows('.'.repeat(15) + 'x' + '.'.repeat(14));
    const items = computeDisplayItems(r);
    assertCovers(items, 30);
    expect(gaps(items)).toEqual([
      { start: 0, end: 12 },
      { start: 19, end: 30 },
    ]);
    expect(rowIndices(items)).toEqual([12, 13, 14, 15, 16, 17, 18]);
  });

  /** docs/design.md §2 "インデントだけの変更" "折りたたみ": a `whitespace`
   * row is a ±`CONTEXT` origin exactly like any other change — it's a
   * real change (counted in `added`/`removed`, same as `modified`), so
   * hiding it (or the context around it) would be wrong. Same shape as
   * "keeps a change in the middle with gaps on both sides" just above,
   * with the middle row's kind swapped to `whitespace`. */
  it('a whitespace row is a ±CONTEXT origin, same as any other change', () => {
    const r = rowsOf([
      ...Array<RowKind>(15).fill('context'),
      'whitespace',
      ...Array<RowKind>(14).fill('context'),
    ]);
    const items = computeDisplayItems(r);
    assertCovers(items, 30);
    expect(gaps(items)).toEqual([
      { start: 0, end: 12 },
      { start: 19, end: 30 },
    ]);
    expect(rowIndices(items)).toEqual([12, 13, 14, 15, 16, 17, 18]);
  });

  /** docs/design.md §2's own reasoning for why `whitespace` rows are
   * never folded: "ファイル全体を字下げし直したときに、全体が 1 つの
   * gap になって何も見えないのを避ける". A file reindented top to
   * bottom is ALL `whitespace` rows, no `context` at all — since only
   * `context` runs ever become a `gap`, this yields every row visible,
   * not one giant gap swallowing the whole file. */
  it('a whole-file reindent (every row whitespace, no context at all) never folds into a gap', () => {
    const r = rowsOf(Array<RowKind>(40).fill('whitespace'));
    const items = computeDisplayItems(r);
    assertCovers(items, 40);
    expect(gaps(items)).toEqual([]);
    expect(rowIndices(items)).toEqual(Array.from({ length: 40 }, (_, i) => i));
  });

  it('merges two changes closer than 2*context+1 apart into one visible run, no gap', () => {
    // context=3: c1=2 (anchor clamps to file start, lo=0,hi=5) and c2=11
    // 4 rows below c1's anchor end — anchors [0,5] and [8,14] don't
    // overlap outright but the candidate between them, [6,8), is only 2
    // rows (<= 2*context), so it's shown, not folded — net: no gap at all.
    const c1 = 2;
    const c2 = 11;
    const n = 17; // 2 rows of right padding after anchor2's hi (14)
    const kinds = Array.from({ length: n }, () => '.');
    kinds[c1] = 'x';
    kinds[c2] = 'x';
    const r = rows(kinds.join(''));
    const items = computeDisplayItems(r);
    assertCovers(items, n);
    expect(gaps(items)).toEqual([]);
    expect(rowIndices(items)).toEqual(Array.from({ length: n }, (_, i) => i));
  });

  it('does not fold a candidate run of exactly context*2 rows', () => {
    // context=3, c1=2 so anchor1 clamps to [0,5] (no left-edge run at
    // all); candidate run starts right after at 6. Solve c2 so the
    // candidate [6, c2-context) is exactly 2*context=6 rows long:
    // c2 - context = 6 + 6 => c2 = 15.
    const c1 = 2;
    const c2 = 15;
    const candidateStart = CONTEXT + c1 + 1; // 6
    const candidateEnd = c2 - CONTEXT; // 12
    expect(candidateEnd - candidateStart).toBe(CONTEXT * 2);
    const n = c2 + CONTEXT + 3; // a little right padding, kept <= 2*context so it can't fold either
    const kinds = Array.from({ length: n }, () => '.');
    kinds[c1] = 'x';
    kinds[c2] = 'x';
    const r = rows(kinds.join(''));
    const items = computeDisplayItems(r);
    assertCovers(items, n);
    expect(gaps(items)).toEqual([]);
    // the candidate run's rows are shown individually, not folded
    for (let i = candidateStart; i < candidateEnd; i++) {
      expect(rowIndices(items)).toContain(i);
    }
  });

  it('folds a candidate run of context*2 + 1 rows into a single gap', () => {
    // Same shape as above, but c2 pushed one row further out so the
    // candidate run is 2*context+1 — one row over the fold threshold.
    const c1 = 2;
    const c2 = 16;
    const candidateStart = CONTEXT + c1 + 1; // 6
    const candidateEnd = c2 - CONTEXT; // 13
    expect(candidateEnd - candidateStart).toBe(CONTEXT * 2 + 1);
    const n = c2 + CONTEXT + 3; // right padding kept small so it can't fold on its own
    const kinds = Array.from({ length: n }, () => '.');
    kinds[c1] = 'x';
    kinds[c2] = 'x';
    const r = rows(kinds.join(''));
    const items = computeDisplayItems(r);
    assertCovers(items, n);
    expect(gaps(items)).toEqual([{ start: candidateStart, end: candidateEnd }]);
  });

  it('treats an expanded range as always visible, splitting a gap in two or shrinking it', () => {
    const r = rows('.'.repeat(20));
    const items = computeDisplayItems(r, { expanded: [{ start: 8, end: 12 }] });
    expect(gaps(items)).toEqual([
      { start: 0, end: 8 },
      { start: 12, end: 20 },
    ]);
    expect(rowIndices(items)).toEqual([8, 9, 10, 11]);
  });

  it('an expanded range abutting the edge shrinks the single gap to one side', () => {
    const r = rows('.'.repeat(20));
    const items = computeDisplayItems(r, { expanded: [{ start: 0, end: 5 }] });
    expect(rowIndices(items)).toEqual([0, 1, 2, 3, 4]);
    expect(gaps(items)).toEqual([{ start: 5, end: 20 }]);
  });

  it('an expanded range short enough that neither remainder needs folding removes the gap entirely', () => {
    // 10 rows all context, context=3 (threshold 6): expanding the middle
    // 2 rows leaves two 4-row remainders on each side — under threshold,
    // so no gap at all, every row shown.
    const r = rows('.'.repeat(10));
    const items = computeDisplayItems(r, { expanded: [{ start: 4, end: 6 }] });
    expect(gaps(items)).toEqual([]);
    expect(rowIndices(items)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('clamps an expanded range that extends outside [0, n)', () => {
    const r = rows('.'.repeat(20));
    // start below 0 and end past n=20 — should behave exactly like [0, 20).
    const items = computeDisplayItems(r, { expanded: [{ start: -5, end: 30 }] });
    assertCovers(items, 20);
    expect(gaps(items)).toEqual([]);
    expect(rowIndices(items)).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it('an expanded range entirely inside an already-visible anchor region is a no-op', () => {
    // context=3, change at index 10 → anchor [7,13] is already all
    // visible; expanding a sub-range of it changes nothing.
    const r = rows('.'.repeat(10) + 'x' + '.'.repeat(9));
    const withoutExpand = computeDisplayItems(r);
    const withExpand = computeDisplayItems(r, { expanded: [{ start: 8, end: 10 }] });
    expect(withExpand).toEqual(withoutExpand);
  });

  it('supports context = 0: any non-empty candidate run folds', () => {
    const r = rows('.'.repeat(5) + 'x' + '.'.repeat(5));
    const items = computeDisplayItems(r, { context: 0 });
    expect(rowIndices(items)).toEqual([5]);
    expect(gaps(items)).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 11 },
    ]);
  });

  it('context = 0 with adjacent changes and no context rows between them yields no gaps', () => {
    const r = rows('xx');
    const items = computeDisplayItems(r, { context: 0 });
    expect(gaps(items)).toEqual([]);
    expect(rowIndices(items)).toEqual([0, 1]);
  });

  it('returns an empty array for zero rows', () => {
    expect(computeDisplayItems([])).toEqual([]);
  });
});

describe('computeDisplayItems with folded ranges', () => {
  it('replaces a folded range with a single folded item, context inside it never becomes a gap', () => {
    // All context, no changes at all — without `folded` this would be one
    // big gap (per the "no changes at all" test above); with a folded
    // range over the middle, that range becomes its own item and the
    // untouched context on either side still folds normally.
    const r = rows('.'.repeat(30));
    const folded: FoldedRange[] = [{ start: 10, end: 20, key: 'decl-a' }];
    const items = computeDisplayItems(r, { folded });
    assertCovers(items, 30);
    expect(foldedItems(items)).toEqual([{ key: 'decl-a', start: 10, end: 20 }]);
    // The rest (0..10 and 20..30) is still plain unchanged context, folded
    // as ordinary gaps exactly as it would be with no `folded` option.
    expect(gaps(items)).toEqual([
      { start: 0, end: 10 },
      { start: 20, end: 30 },
    ]);
  });

  it('a changed row inside a folded range does not pull in visibility for rows outside it', () => {
    // Change at index 15, entirely inside the folded range [10,20) — its
    // usual `context` window would otherwise make rows 12..18 individually
    // visible; folded wins, so none of that leaks and the whole range is
    // still one folded item, with the outer context still one big gap.
    const kinds = Array.from({ length: 30 }, () => '.');
    kinds[15] = 'x';
    const r = rows(kinds.join(''));
    const folded: FoldedRange[] = [{ start: 10, end: 20, key: 'decl-a' }];
    const items = computeDisplayItems(r, { folded });
    assertCovers(items, 30);
    expect(foldedItems(items)).toEqual([{ key: 'decl-a', start: 10, end: 20 }]);
    expect(gaps(items)).toEqual([
      { start: 0, end: 10 },
      { start: 20, end: 30 },
    ]);
    expect(rowIndices(items)).toEqual([]);
  });

  it('outside a folded range, context/gap logic is unaffected (a change just outside keeps its own context)', () => {
    // Folded range [10,20); a change at index 21 (just past it) keeps its
    // normal context window untouched by the fold. File extended to 40
    // rows (rather than 30) so the trailing remainder after that context
    // window is still long enough (> context*2) to fold on its own,
    // instead of also falling under the "not worth folding" threshold.
    const kinds = Array.from({ length: 40 }, () => '.');
    kinds[21] = 'x';
    const r = rows(kinds.join(''));
    const folded: FoldedRange[] = [{ start: 10, end: 20, key: 'decl-a' }];
    const items = computeDisplayItems(r, { folded });
    assertCovers(items, 40);
    expect(foldedItems(items)).toEqual([{ key: 'decl-a', start: 10, end: 20 }]);
    // context=3 around index 21 -> rows 18..24 visible, but 18/19 are
    // inside the fold so only 20..24 show as plain rows; before the fold
    // (0..10) and after the visible window (25..40) each fold as gaps.
    expect(rowIndices(items)).toEqual([20, 21, 22, 23, 24]);
    expect(gaps(items)).toEqual([
      { start: 0, end: 10 },
      { start: 25, end: 40 },
    ]);
  });

  it('renders two adjacent folded ranges as two separate items with no gap between', () => {
    // Ranges spaced 10 rows from each file edge (> context*2) so the
    // leading/trailing runs are worth folding into gaps of their own,
    // isolating what this test actually cares about: the two folded
    // ranges touching each other with nothing in between.
    const r = rows('.'.repeat(40));
    const folded: FoldedRange[] = [
      { start: 10, end: 20, key: 'decl-a' },
      { start: 20, end: 30, key: 'decl-b' },
    ];
    const items = computeDisplayItems(r, { folded });
    assertCovers(items, 40);
    expect(foldedItems(items)).toEqual([
      { key: 'decl-a', start: 10, end: 20 },
      { key: 'decl-b', start: 20, end: 30 },
    ]);
    expect(gaps(items)).toEqual([
      { start: 0, end: 10 },
      { start: 30, end: 40 },
    ]);
  });

  it('an `expanded` range overlapping a folded range never reveals the folded rows (folded wins)', () => {
    const r = rows('.'.repeat(40));
    const folded: FoldedRange[] = [{ start: 15, end: 25, key: 'decl-a' }];
    // Expand a range that straddles the fold on both sides, leaving a
    // > context*2 remainder before/after it so those still fold into gaps
    // (isolating the fold-vs-expand interaction from the separate
    // "remainder too short to fold" behavior already covered above).
    const items = computeDisplayItems(r, { folded, expanded: [{ start: 10, end: 30 }] });
    assertCovers(items, 40);
    expect(foldedItems(items)).toEqual([{ key: 'decl-a', start: 15, end: 25 }]);
    // Everything outside the fold within the expanded range is shown as
    // plain rows (that part of `expanded` still works normally); nothing
    // from [15,25) leaks in.
    expect(rowIndices(items)).toEqual([10, 11, 12, 13, 14, 25, 26, 27, 28, 29]);
    expect(gaps(items)).toEqual([
      { start: 0, end: 10 },
      { start: 30, end: 40 },
    ]);
  });

  it('a folded range spanning the whole file yields exactly one folded item', () => {
    const r = rows('.'.repeat(12));
    const folded: FoldedRange[] = [{ start: 0, end: 12, key: 'decl-a' }];
    const items = computeDisplayItems(r, { folded });
    expect(items).toEqual([{ type: 'folded', key: 'decl-a', start: 0, end: 12 }]);
  });
});

describe('computeDisplayItems with hidden ranges (M3 hide-viewed)', () => {
  it('drops a hidden range entirely — no item at all, not even a folded row — and merges the gaps on either side into one', () => {
    // All context, no changes — without `hidden` this would be one big
    // gap (per the "no changes at all" test above); with a hidden range
    // covering the middle, nothing is emitted for THAT part, and the
    // leading/trailing runs — bridged by nothing else — merge into a
    // single gap rather than stacking two "N lines hidden" bars with
    // nothing between them (F2, 2026-09-19: seen live as two adjacent bars
    // whose counts didn't even add up to the true span).
    const r = rows('.'.repeat(30));
    const items = computeDisplayItems(r, { hidden: [{ start: 10, end: 20 }] });
    expect(items).toEqual([{ type: 'gap', start: 0, end: 30 }]);
  });

  it('a changed row inside a hidden range does not pull in visibility for rows outside it', () => {
    // Change at index 15, entirely inside the hidden range [10,20) — its
    // own context window (12..18) would normally make those rows
    // individually visible; hidden wins, so none of that leaks and the
    // whole span (context, hidden declaration, context) still merges into
    // one gap.
    const kinds = Array.from({ length: 30 }, () => '.');
    kinds[15] = 'x';
    const r = rows(kinds.join(''));
    const items = computeDisplayItems(r, { hidden: [{ start: 10, end: 20 }] });
    expect(items).toEqual([{ type: 'gap', start: 0, end: 30 }]);
  });

  it('a hidden range spanning the whole file yields no items at all', () => {
    const r = rows('.'.repeat(12));
    const items = computeDisplayItems(r, { hidden: [{ start: 0, end: 12 }] });
    expect(items).toEqual([]);
  });

  it('two adjacent hidden ranges merge away with nothing between them (and still merge the flanking gaps)', () => {
    // Leading/trailing runs sized > context*2 (6) on purpose, so each folds
    // to its own gap instead of showing as plain rows — isolating what
    // this test actually cares about: the two `hidden` entries covering
    // [10,15) and [15,20) leave no trace of a boundary between them, and
    // the flanking runs merge into one gap the same as the single-range
    // case above.
    const r = rows('.'.repeat(30));
    const items = computeDisplayItems(r, {
      hidden: [
        { start: 10, end: 15 },
        { start: 15, end: 20 },
      ],
    });
    expect(items).toEqual([{ type: 'gap', start: 0, end: 30 }]);
  });

  it('reports the FULL span (including the hidden rows themselves) in the merged gap, not just the two visible sides added together', () => {
    // 20 leading + 5 hidden + 25 trailing = 50 — summing only the two
    // gap-worthy sides (20 + 25 = 45) would under-report by exactly the
    // hidden declaration's own row count, which is what `GapRow`
    // (SplitDiff.tsx) renders as "⋯ N lines hidden": it reads `end -
    // start` straight off the item, so the item's own span has to be the
    // true one.
    const r = rows('.'.repeat(50));
    const items = computeDisplayItems(r, { hidden: [{ start: 20, end: 25 }] });
    expect(items).toEqual([{ type: 'gap', start: 0, end: 50 }]);
    expect(items[0].type === 'gap' && items[0].end - items[0].start).toBe(50);
  });

  it('cascades: an alternating run of gap/hidden/gap/hidden/gap collapses to a single gap', () => {
    const r = rows('.'.repeat(60));
    const items = computeDisplayItems(r, {
      hidden: [
        { start: 10, end: 15 },
        { start: 30, end: 35 },
      ],
    });
    // [0,10) gap, [15,30) gap (15 rows, still >6), [35,60) gap — every one
    // of them only ever bridged by a `hidden` range, so all three collapse
    // into one.
    expect(items).toEqual([{ type: 'gap', start: 0, end: 60 }]);
  });

  it('F3: a SHORT (<= context*2) island of real context between two hidden ranges stays its own plain rows, not merged', () => {
    // Deliberately left as-is per review (F3): unlike the empty space a
    // `hidden` range leaves behind, a short island of context rows is
    // honestly there — merging it away would hide real, unreviewed rows.
    const r = rows('.'.repeat(30));
    const items = computeDisplayItems(r, {
      hidden: [
        { start: 10, end: 13 },
        { start: 17, end: 20 },
      ],
    });
    expect(items).toEqual([
      { type: 'gap', start: 0, end: 10 },
      { type: 'row', index: 13 },
      { type: 'row', index: 14 },
      { type: 'row', index: 15 },
      { type: 'row', index: 16 },
      { type: 'gap', start: 20, end: 30 },
    ]);
  });

  it('an `expanded` range overlapping a hidden range never reveals the hidden rows', () => {
    const r = rows('.'.repeat(40));
    const items = computeDisplayItems(r, { hidden: [{ start: 15, end: 25 }], expanded: [{ start: 10, end: 30 }] });
    expect(rowIndices(items).some((i) => i >= 15 && i < 25)).toBe(false);
    expect(rowIndices(items)).toEqual(
      Array.from({ length: 40 }, (_, i) => i).filter((i) => (i >= 10 && i < 15) || (i >= 25 && i < 30)),
    );
  });

  it('a pinned row inside a hidden range stays hidden (defensive; callers should never do this)', () => {
    const r = rows('.'.repeat(20));
    const items = computeDisplayItems(r, { pinned: [5], hidden: [{ start: 0, end: 10 }] });
    expect(rowIndices(items)).not.toContain(5);
    expect(items[0]).toEqual({ type: 'gap', start: 10, end: 20 });
  });

  it("a hidden unit's own anchor doesn't leak into a neighboring gap's count, and merged anchor counts add up", () => {
    const r = rows('.'.repeat(30));
    const items = computeDisplayItems(r, {
      hidden: [{ start: 10, end: 15 }],
      anchors: [5, 12, 25], // 12 is inside the hidden range, consumed by neither side
    });
    expect(items).toEqual([{ type: 'gap', start: 0, end: 30, anchorCount: 2 }]);
  });
});

describe('computeDisplayItems with pinned rows', () => {
  it('splits a gap so a pinned row in the middle of it always shows as its own row', () => {
    // 60 rows of pure context, no changes at all — without `pinned` this
    // would be one big gap (a 60-line function whose doc-comment/signature
    // anchor sits at row 0 while the only real edit is far below it, say
    // row 55 — modeled here by pinning row 0 with no other visible rows
    // nearby at all).
    const r = rows('.'.repeat(60));
    const items = computeDisplayItems(r, { pinned: [0] });
    assertCovers(items, 60);
    expect(rowIndices(items)).toEqual([0]);
    expect(gaps(items)).toEqual([{ start: 1, end: 60 }]);
  });

  it('a pinned row far from any change is never swallowed into a gap that would otherwise span it', () => {
    // Change at row 55 (context=3 -> visible 52..58); anchor (pinned) at
    // row 0. The gap between the pinned row and the change's own context
    // window is 51 rows (>6, folds); the 1-row remainder after the context
    // window (row 59) is <=6, so it shows as a plain row instead of a gap.
    const kinds = Array.from({ length: 60 }, () => '.');
    kinds[55] = 'x';
    const r = rows(kinds.join(''));
    const items = computeDisplayItems(r, { pinned: [0] });
    assertCovers(items, 60);
    expect(rowIndices(items)).toEqual([0, 52, 53, 54, 55, 56, 57, 58, 59]);
    expect(gaps(items)).toEqual([{ start: 1, end: 52 }]);
  });

  it('a pinned row already visible via context/expanded is a no-op', () => {
    const r = rows('x' + '.'.repeat(19));
    const withoutPin = computeDisplayItems(r);
    const withPin = computeDisplayItems(r, { pinned: [0] });
    expect(withPin).toEqual(withoutPin);
  });

  it('folded still wins over a pinned row that overlaps it (defensive; callers should never do this)', () => {
    const r = rows('.'.repeat(20));
    const items = computeDisplayItems(r, {
      pinned: [5],
      folded: [{ start: 0, end: 10, key: 'decl-a' }],
    });
    assertCovers(items, 20);
    expect(items[0]).toEqual({ type: 'folded', key: 'decl-a', start: 0, end: 10 });
    expect(rowIndices(items)).not.toContain(5);
  });

  it('multiple pinned rows each split their own gap', () => {
    const r = rows('.'.repeat(60));
    const items = computeDisplayItems(r, { pinned: [0, 30, 59] });
    assertCovers(items, 60);
    expect(rowIndices(items)).toEqual([0, 30, 59]);
    expect(gaps(items)).toEqual([
      { start: 1, end: 30 },
      { start: 31, end: 59 },
    ]);
  });
});

describe('computeDisplayItems with anchors (M2 gap declaration counts)', () => {
  it('counts unit anchors that land inside a single gap', () => {
    const r = rows('.'.repeat(20));
    const items = computeDisplayItems(r, { anchors: [5, 12] });
    assertCovers(items, 20);
    expect(items).toEqual([{ type: 'gap', start: 0, end: 20, anchorCount: 2 }]);
  });

  it('omits anchorCount entirely when nothing lands inside the gap (unaffected shape)', () => {
    const r = rows('.'.repeat(20));
    const items = computeDisplayItems(r, { anchors: [] });
    expect(items).toEqual([{ type: 'gap', start: 0, end: 20 }]);
  });

  it('an anchor whose own row is individually visible (not swallowed into a gap) is not counted', () => {
    const kinds = Array.from({ length: 30 }, () => '.');
    kinds[15] = 'x';
    const r = rows(kinds.join(''));
    // context window around row 15 makes rows 12..18 visible; anchor at
    // row 12 sits inside that visible window (its own `row` item, not a
    // gap), anchor at row 25 sits inside the trailing gap — only the
    // latter is counted.
    const items = computeDisplayItems(r, { anchors: [12, 25] });
    assertCovers(items, 30);
    const gapItems = items.filter((it): it is Extract<DisplayItem, { type: 'gap' }> => it.type === 'gap');
    expect(gapItems).toEqual([
      { type: 'gap', start: 0, end: 12 },
      { type: 'gap', start: 19, end: 30, anchorCount: 1 },
    ]);
  });

  it('unchanged declarations merge across their own unit boundary into ONE gap with a combined count', () => {
    // Models two adjacent `unchanged` units (each contributing pure context
    // rows with no visible content of their own) sitting between two real
    // changes far apart — from `computeDisplayItems`'s point of view this
    // is indistinguishable from one long run of context, so it folds into
    // a single gap spanning both "units", with both anchors counted in it
    // (this is exactly docs/design.md §7's "宣言の境界をまたいで 1 つの
    // gap" behavior).
    const kinds = Array.from({ length: 40 }, () => '.');
    kinds[0] = 'x';
    kinds[39] = 'x';
    const r = rows(kinds.join(''));
    const items = computeDisplayItems(r, { anchors: [10, 20] });
    assertCovers(items, 40);
    const gapItems = items.filter((it): it is Extract<DisplayItem, { type: 'gap' }> => it.type === 'gap');
    expect(gapItems).toEqual([{ type: 'gap', start: 4, end: 36, anchorCount: 2 }]);
  });

  it("a folded unit's own anchor doesn't leak into a neighboring gap's count", () => {
    const r = rows('.'.repeat(30));
    const items = computeDisplayItems(r, {
      folded: [{ start: 10, end: 15, key: 'decl-a' }],
      anchors: [5, 12, 25], // 12 is inside the folded range
    });
    assertCovers(items, 30);
    const gapItems = items.filter((it): it is Extract<DisplayItem, { type: 'gap' }> => it.type === 'gap');
    // Two gaps around the folded range — each gets only the anchor
    // actually inside it (5 and 25); 12 belongs to the folded item, not
    // either gap.
    expect(gapItems).toEqual([
      { type: 'gap', start: 0, end: 10, anchorCount: 1 },
      { type: 'gap', start: 15, end: 30, anchorCount: 1 },
    ]);
  });
});

describe('mergeRanges', () => {
  it('merges overlapping and touching ranges, leaves disjoint ones apart', () => {
    expect(
      mergeRanges([
        { start: 0, end: 5 },
        { start: 5, end: 10 }, // touching
        { start: 20, end: 25 },
        { start: 8, end: 22 }, // overlaps both the first pair and the third
      ]),
    ).toEqual([{ start: 0, end: 25 }]);

    expect(
      mergeRanges([
        { start: 0, end: 3 },
        { start: 10, end: 15 },
      ]),
    ).toEqual([
      { start: 0, end: 3 },
      { start: 10, end: 15 },
    ]);
  });

  it('returns an empty array for no ranges', () => {
    expect(mergeRanges([])).toEqual([]);
  });
});

describe('expandGap', () => {
  const gap: Range = { start: 100, end: 150 };

  it("'up' reveals the first `step` rows from the gap's start", () => {
    expect(expandGap([], gap, 'up', 20)).toEqual([{ start: 100, end: 120 }]);
  });

  it("'down' reveals the last `step` rows up to the gap's end", () => {
    expect(expandGap([], gap, 'down', 20)).toEqual([{ start: 130, end: 150 }]);
  });

  it("'all' reveals the entire gap", () => {
    expect(expandGap([], gap, 'all')).toEqual([{ start: 100, end: 150 }]);
  });

  it('clamps expansion beyond the gap bounds instead of overshooting', () => {
    const smallGap: Range = { start: 10, end: 15 }; // only 5 rows, step 20
    expect(expandGap([], smallGap, 'up', 20)).toEqual([{ start: 10, end: 15 }]);
    expect(expandGap([], smallGap, 'down', 20)).toEqual([{ start: 10, end: 15 }]);
  });

  it('merges the newly revealed range with adjacent/overlapping existing expanded ranges', () => {
    // Expanding 'up' once, then 'up' again from the (unchanged) gap bounds
    // should merge into one contiguous range, not two overlapping ones.
    let expanded = expandGap([], gap, 'up', 20); // [100,120)
    expanded = expandGap(expanded, gap, 'up', 40); // [100,140) — overlaps previous
    expect(expanded).toEqual([{ start: 100, end: 140 }]);

    // An unrelated, already-expanded range elsewhere is left alone...
    const unrelated: Range = { start: 0, end: 5 };
    expanded = expandGap([unrelated], gap, 'down', 20); // adds [130,150)
    expect(expanded).toEqual([
      { start: 0, end: 5 },
      { start: 130, end: 150 },
    ]);

    // ...until an 'all' expansion of the same gap bridges everything that
    // touches it.
    expanded = expandGap(expanded, gap, 'all');
    expect(expanded).toEqual([
      { start: 0, end: 5 },
      { start: 100, end: 150 },
    ]);
  });

  it('expanding two different gaps keeps both ranges (spanning multiple gaps)', () => {
    const gapA: Range = { start: 0, end: 20 };
    const gapB: Range = { start: 50, end: 70 };
    let expanded: Range[] = [];
    expanded = expandGap(expanded, gapA, 'down', 5); // [15,20)
    expanded = expandGap(expanded, gapB, 'up', 5); // [50,55)
    expect(expanded).toEqual([
      { start: 15, end: 20 },
      { start: 50, end: 55 },
    ]);
  });

  it('round-trips through computeDisplayItems: expanding a real gap removes it and shows its rows', () => {
    const r = rows('.'.repeat(20));
    const initial = computeDisplayItems(r);
    expect(gaps(initial)).toEqual([{ start: 0, end: 20 }]);
    const [gap] = gaps(initial);

    const afterUp = expandGap([], gap, 'up', 5);
    const itemsAfterUp = computeDisplayItems(r, { expanded: afterUp });
    expect(rowIndices(itemsAfterUp)).toEqual([0, 1, 2, 3, 4]);
    expect(gaps(itemsAfterUp)).toEqual([{ start: 5, end: 20 }]);

    const afterAll = expandGap(afterUp, { start: 5, end: 20 }, 'all');
    const itemsAfterAll = computeDisplayItems(r, { expanded: afterAll });
    expect(gaps(itemsAfterAll)).toEqual([]);
    expect(rowIndices(itemsAfterAll)).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it("'up' on a 25-row gap reveals 20 rows, leaving a 5-row remainder shown as rows (not re-folded)", () => {
    // context=3 (threshold 6): a 25-row gap, once 20 rows are revealed
    // from its top, leaves a 5-row remainder — under the threshold, so
    // it must show as plain rows, not stay/become its own gap.
    const r = rows('.'.repeat(25));
    const initial = computeDisplayItems(r);
    expect(gaps(initial)).toEqual([{ start: 0, end: 25 }]);
    const [gap] = gaps(initial);
    expect(gap.end - gap.start).toBe(25);

    const expanded = expandGap([], gap, 'up', 20);
    expect(expanded).toEqual([{ start: 0, end: 20 }]);

    const items = computeDisplayItems(r, { expanded });
    assertCovers(items, 25);
    expect(gaps(items)).toEqual([]);
    expect(rowIndices(items)).toEqual(Array.from({ length: 25 }, (_, i) => i));
  });
});

function peekItems(items: DisplayItem[]): Array<{ row: number; key: string }> {
  return items
    .filter((it): it is Extract<DisplayItem, { type: 'peek' }> => it.type === 'peek')
    .map(({ row, key }) => ({ row, key }));
}

describe('insertPeeks', () => {
  it('returns the input array unchanged (same reference) when there are no peeks', () => {
    const items = computeDisplayItems(rows('.x.'));
    expect(insertPeeks(items, new Map())).toBe(items);
  });

  it('inserts a peek item immediately after its row', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 }); // all visible, no gap
    const withPeek = insertPeeks(items, new Map([[1, 'peek:1']]));
    expect(withPeek.map((it) => it.type)).toEqual(['row', 'row', 'peek', 'row']);
    expect(peekItems(withPeek)).toEqual([{ row: 1, key: 'peek:1' }]);
    // Every OTHER item is untouched and in the same relative order.
    expect((withPeek[0] as { type: 'row'; index: number }).index).toBe(0);
    expect((withPeek[3] as { type: 'row'; index: number }).index).toBe(2);
  });

  it('inserts multiple peeks on different rows, each after its own row', () => {
    const items = computeDisplayItems(rows('xxxxx'));
    const withPeeks = insertPeeks(
      items,
      new Map([
        [0, 'peek:0'],
        [3, 'peek:3'],
      ]),
    );
    // 5 changed rows, all within `context` (3) of each other, so
    // `computeDisplayItems` shows all 5 as plain `row` items — the peeks
    // land after row 0 and row 3 respectively.
    expect(withPeeks.map((it) => it.type)).toEqual(['row', 'peek', 'row', 'row', 'row', 'peek', 'row']);
    expect(peekItems(withPeeks)).toEqual([
      { row: 0, key: 'peek:0' },
      { row: 3, key: 'peek:3' },
    ]);
  });

  it('drops a peek whose row is folded away instead of inserting it somewhere misleading', () => {
    const items = computeDisplayItems(rows('.xxxx.'), { folded: [{ start: 1, end: 5, key: 'unit' }] });
    // Row 2 is inside the folded [1,5) range — never its own `row` item.
    const withPeek = insertPeeks(items, new Map([[2, 'peek:2']]));
    expect(peekItems(withPeek)).toEqual([]);
    expect(withPeek).toEqual(items);
  });

  it('drops a peek whose row is inside an unexpanded gap, coexisting with the rest of the gap', () => {
    const items = computeDisplayItems(rows('.'.repeat(20)));
    expect(items).toEqual([{ type: 'gap', start: 0, end: 20 }]);
    const withPeek = insertPeeks(items, new Map([[10, 'peek:10']]));
    expect(withPeek).toEqual(items); // unchanged: nothing to insert after
  });
});

function comment(id: string, side: 'left' | 'right' = 'right'): LineThread {
  return {
    id,
    path: 'a.go',
    subject: 'line',
    side,
    line: 1,
    start_line: null,
    original_line: 1,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [],
  };
}

function commentsItems(items: DisplayItem[]) {
  return items
    .filter((it): it is Extract<DisplayItem, { type: 'comments' }> => it.type === 'comments')
    .map(({ index, left, right, editor }) => ({
      index,
      left: left.map((t) => t.id),
      right: right.map((t) => t.id),
      editor,
    }));
}


function suggestion(id: number, side: 'left' | 'right' = 'right'): Suggestion {
  return {
    id,
    run_id: 1,
    path: 'a.go',
    side,
    line: 1,
    start_line: null,
    body: 'b',
    body_html: '<p>b</p>',
    contains_link: false,
    state: 'open',
    head_sha: 'h'.repeat(40),
    merge_base_sha: 'm'.repeat(40),
    decided_at: null,
    accepted_comment_id: null,
  };
}

function annotation(message: string, level: CheckAnnotation['level'] = 'warning'): CheckAnnotation {
  return {
    check_run_id: 1,
    check_name: 'lint',
    path: 'a.go',
    start_line: 1,
    end_line: 1,
    start_column: null,
    end_column: null,
    level,
    title: null,
    message,
    raw_details: null,
  };
}

describe('insertComments with annotations (Issue #427)', () => {
  it('inserts a comments item for a row that has only annotations', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const out = insertComments(items, new Map(), null, undefined, new Map([[1, [annotation('a'), annotation('b')]]]));
    expect(out.map((it) => it.type)).toEqual(['row', 'row', 'comments', 'row']);
    const item = out[2] as Extract<DisplayItem, { type: 'comments' }>;
    expect(item.left).toEqual([]);
    expect(item.right).toEqual([]);
    expect(item.annotations?.map((a) => a.message)).toEqual(['a', 'b']);
  });

  it('shares one item with the threads and suggestions of the row', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const out = insertComments(
      items,
      new Map([[1, [comment('c1')]]]),
      null,
      new Map([[1, [suggestion(9)]]]),
      new Map([[1, [annotation('a')]]]),
    );
    expect(out.filter((it) => it.type === 'comments')).toHaveLength(1);
    const item = out[2] as Extract<DisplayItem, { type: 'comments' }>;
    expect(item.right.map((t) => t.id)).toEqual(['c1']);
    expect(item.rightSuggestions?.map((s) => s.id)).toEqual([9]);
    expect(item.annotations?.map((a) => a.message)).toEqual(['a']);
  });

  it('returns the input unchanged for an empty annotations map, and drops a row inside a gap', () => {
    const items = computeDisplayItems(rows('.x.'));
    expect(insertComments(items, new Map(), null, undefined, new Map())).toBe(items);
    const gapped = computeDisplayItems(rows('.'.repeat(20)));
    expect(insertComments(gapped, new Map(), null, undefined, new Map([[10, [annotation('a')]]])).some((it) => it.type === 'comments')).toBe(false);
  });
});

describe('insertComments with suggestions (Issue #347)', () => {
  it('inserts a comments item for a row that has only suggestions, split by side', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const out = insertComments(items, new Map(), null, new Map([[1, [suggestion(1, 'left'), suggestion(2, 'right'), suggestion(3, 'right')]]]));
    expect(out.map((it) => it.type)).toEqual(['row', 'row', 'comments', 'row']);
    const item = out[2] as Extract<DisplayItem, { type: 'comments' }>;
    expect(item.left).toEqual([]);
    expect(item.right).toEqual([]);
    expect(item.leftSuggestions?.map((s) => s.id)).toEqual([1]);
    expect(item.rightSuggestions?.map((s) => s.id)).toEqual([2, 3]);
  });

  it('puts a thread and a suggestion of the same row into one item (the thread stays first)', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const out = insertComments(items, new Map([[1, [comment('c1')]]]), null, new Map([[1, [suggestion(9)]]]));
    expect(out.filter((it) => it.type === 'comments')).toHaveLength(1);
    const item = out[2] as Extract<DisplayItem, { type: 'comments' }>;
    expect(item.right.map((t) => t.id)).toEqual(['c1']);
    expect(item.rightSuggestions?.map((s) => s.id)).toEqual([9]);
  });

  it('returns the input array unchanged for an empty suggestions map', () => {
    const items = computeDisplayItems(rows('.x.'));
    expect(insertComments(items, new Map(), null, new Map())).toBe(items);
  });

  it('drops a suggestion whose row is not a row item (inside a gap)', () => {
    const items = computeDisplayItems(rows('.'.repeat(20)));
    expect(insertComments(items, new Map(), null, new Map([[10, [suggestion(1)]]]))).toEqual(items);
  });
});

describe('insertComments', () => {
  it('returns the input array unchanged when there is nothing to insert', () => {
    const items = computeDisplayItems(rows('.x.'));
    expect(insertComments(items, new Map(), null)).toBe(items);
  });

  it('inserts one comments item immediately after its row', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const withComment = insertComments(items, new Map([[1, [comment('c1')]]]), null);
    expect(withComment.map((it) => it.type)).toEqual(['row', 'row', 'comments', 'row']);
    expect(commentsItems(withComment)).toEqual([{ index: 1, left: [], right: ['c1'], editor: null }]);
  });

  it('stacks multiple threads on the same SIDE in order', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const withComments = insertComments(items, new Map([[1, [comment('c1'), comment('c2')]]]), null);
    // Still exactly one item for the row — the two threads stack inside
    // its `right` array, not two separate display items.
    expect(withComments.map((it) => it.type)).toEqual(['row', 'row', 'comments', 'row']);
    expect(commentsItems(withComments)).toEqual([{ index: 1, left: [], right: ['c1', 'c2'], editor: null }]);
  });

  // docs/design.md §16 "スレッド" "表示項目" (#93): the whole point of this
  // widened shape — a row's LEFT and RIGHT threads land in the SAME item
  // (split into `left`/`right` by `thread.side`), not two items that could
  // render in separate `.half`s and drift out of vertical sync with each
  // other.
  it('places the same row\'s left and right threads in the same item', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const withComments = insertComments(
      items,
      new Map([[1, [comment('cL', 'left'), comment('cR', 'right')]]]),
      null,
    );
    expect(withComments.map((it) => it.type)).toEqual(['row', 'row', 'comments', 'row']);
    expect(commentsItems(withComments)).toEqual([{ index: 1, left: ['cL'], right: ['cR'], editor: null }]);
  });

  // docs/design.md §16 "スレッド" "表示項目" (#93): a NEW draft's editor
  // joins the SAME item as any threads already on its row, rather than a
  // separate item after them.
  it('adds the editor to the same item as the row\'s threads', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const withBoth = insertComments(items, new Map([[1, [comment('c1')]]]), { row: 1, side: 'right', line: 8 });
    expect(withBoth.map((it) => it.type)).toEqual(['row', 'row', 'comments', 'row']);
    expect(commentsItems(withBoth)).toEqual([
      { index: 1, left: [], right: ['c1'], editor: { side: 'right', line: 8 } },
    ]);
  });

  // docs/design.md §16 "スレッド" "表示項目" (#93): a row with no threads at
  // all still gets a `comments` item when a NEW draft's editor lands on it
  // — just with both `left`/`right` empty.
  it('inserts a comments item with just the editor on a row with no threads', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const withEditor = insertComments(items, new Map(), { row: 2, side: 'left', line: 3 });
    expect(withEditor.map((it) => it.type)).toEqual(['row', 'row', 'row', 'comments']);
    expect(commentsItems(withEditor)).toEqual([{ index: 2, left: [], right: [], editor: { side: 'left', line: 3 } }]);
  });

  // A thread on the RIGHT and an editor opened on the LEFT of the SAME row
  // still share one item — the editor's `side` doesn't have to match any
  // thread already there.
  it('puts a right-side thread and a left-side editor on the same row into one item', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const withBoth = insertComments(items, new Map([[1, [comment('cR', 'right')]]]), { row: 1, side: 'left', line: 3 });
    expect(withBoth.map((it) => it.type)).toEqual(['row', 'row', 'comments', 'row']);
    expect(commentsItems(withBoth)).toEqual([
      { index: 1, left: [], right: ['cR'], editor: { side: 'left', line: 3 } },
    ]);
  });

  // The editor's own side can ALSO carry a thread (stacked before it — see
  // `SplitDiff.tsx`'s `renderBundle`), while the opposite side has its own,
  // unrelated thread — all still one item, split correctly three ways.
  it('handles a thread plus editor on one side and a separate thread on the other side', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const withAll = insertComments(
      items,
      new Map([[1, [comment('cL', 'left'), comment('cR', 'right')]]]),
      { row: 1, side: 'left', line: 3 },
    );
    expect(withAll.map((it) => it.type)).toEqual(['row', 'row', 'comments', 'row']);
    expect(commentsItems(withAll)).toEqual([
      { index: 1, left: ['cL'], right: ['cR'], editor: { side: 'left', line: 3 } },
    ]);
  });

  // A thread-only row and an editor-only row are DIFFERENT rows here — two
  // separate items, each immediately after its own row, never merged into
  // one just because both exist in the same `insertComments` call.
  it('keeps a thread-only row and an editor-only row as two separate items', () => {
    const items = computeDisplayItems(rows('xxxxx'));
    const withBoth = insertComments(items, new Map([[1, [comment('c1')]]]), { row: 3, side: 'right', line: 4 });
    expect(withBoth.map((it) => it.type)).toEqual(['row', 'row', 'comments', 'row', 'row', 'comments', 'row']);
    expect(commentsItems(withBoth)).toEqual([
      { index: 1, left: [], right: ['c1'], editor: null },
      { index: 3, left: [], right: [], editor: { side: 'right', line: 4 } },
    ]);
    // Each item sits directly after its OWN row, not the other's.
    expect(withBoth[1]).toEqual({ type: 'row', index: 1 });
    expect(withBoth[4]).toEqual({ type: 'row', index: 3 });
  });

  // #93 b4: an entry present in `threadsByRow` but with an EMPTY array
  // (rather than simply absent) must not, on its own, produce an item —
  // there's nothing to show and no editor either.
  it('does not insert an item for a row whose threadsByRow entry is an empty array', () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const withEmpty = insertComments(items, new Map([[1, []]]), null);
    expect(withEmpty).toEqual(items);
  });

  it('drops a comment whose row is folded away, coexisting with the fold', () => {
    const items = computeDisplayItems(rows('.xxxx.'), { folded: [{ start: 1, end: 5, key: 'unit' }] });
    const withComment = insertComments(items, new Map([[2, [comment('c1')]]]), null);
    expect(commentsItems(withComment)).toEqual([]);
    expect(withComment).toEqual(items);
  });

  it('drops a comment whose row is inside an unexpanded gap', () => {
    const items = computeDisplayItems(rows('.'.repeat(20)));
    const withComment = insertComments(items, new Map([[10, [comment('c1')]]]), null);
    expect(withComment).toEqual(items);
  });
});

// #93 a1 (2026-09-27 review fix): the editor's own item must keep the SAME
// key no matter which row it's currently on, so a range drag —
// which can move `draftRowIndex` to a different row mid-draft — doesn't
// remount `CommentEditor` and lose focus/the in-progress text/error.
describe('commentsItemKey', () => {
  it('keys a thread-only item by its row', () => {
    const item: DisplayItem = { type: 'comments', index: 4, left: [], right: [comment('c1')], editor: null };
    expect(commentsItemKey(item)).toBe('comments:4');
  });

  it('keys an item that also carries the editor as a fixed value, not by its row', () => {
    const item: DisplayItem = {
      type: 'comments',
      index: 4,
      left: [],
      right: [comment('c1')],
      editor: { side: 'right', line: 8 },
    };
    expect(commentsItemKey(item)).toBe('comments:editor');
  });

  it('gives the SAME key for the editor at two different rows (a range drag)', () => {
    const before: DisplayItem = { type: 'comments', index: 4, left: [], right: [], editor: { side: 'right', line: 4 } };
    const after: DisplayItem = { type: 'comments', index: 7, left: [], right: [], editor: { side: 'right', line: 7 } };
    expect(commentsItemKey(before)).toBe(commentsItemKey(after));
  });

  // Issue #229: Split and Unified never share a key (a context row's item
  // stacks in Unified, so its height differs), while the editor's key stays
  // row-independent within each layout.
  it('keys Unified items apart from Split ones, keeping the editor row-independent in each', () => {
    const item: DisplayItem = { type: 'comments', index: 4, left: [comment('c0')], right: [comment('c1')], editor: null };
    expect(commentsItemKey(item, true)).toBe('comments:u:4');
    expect(commentsItemKey(item, true)).not.toBe(commentsItemKey(item, false));
    const half = { type: 'comments' as const, index: 4, left: [], right: [comment('c1')], editor: null, part: 'right' as const };
    expect(commentsItemKey(half, true)).toBe('comments:u:4:right');
    const before: DisplayItem = { type: 'comments', index: 4, left: [], right: [], editor: { side: 'right', line: 4 } };
    const after: DisplayItem = { type: 'comments', index: 7, left: [], right: [], editor: { side: 'right', line: 7 } };
    expect(commentsItemKey(before, true)).toBe('comments:u:editor');
    expect(commentsItemKey(before, true)).toBe(commentsItemKey(after, true));
    expect(commentsItemKey(before, true)).not.toBe(commentsItemKey(before, false));
  });
});

describe('splitMarkdownGaps', () => {
  it('is a no-op with no heading rows at all (non-Markdown files never call this)', () => {
    const items = computeDisplayItems(rows('.'.repeat(20)), { anchors: [10] });
    expect(splitMarkdownGaps(items, [])).toBe(items);
  });

  it('passes non-gap items through untouched', () => {
    const items = computeDisplayItems(rows('x' + '.'.repeat(19)));
    // Heading well outside the file's own rows — nothing to split.
    const result = splitMarkdownGaps(items, [999]);
    expect(result).toEqual(items);
  });

  it('splits a single gap at each heading inside it, every piece from a heading onward starting there', () => {
    const items: DisplayItem[] = [{ type: 'row', index: 0 }, { type: 'gap', start: 1, end: 20 }, { type: 'row', index: 20 }];
    const result = splitMarkdownGaps(items, [5, 12]);
    expect(result).toEqual([
      { type: 'row', index: 0 },
      { type: 'gap', start: 1, end: 5 },
      { type: 'gap', start: 5, end: 12, headingRow: 5 },
      { type: 'gap', start: 12, end: 20, headingRow: 12 },
      { type: 'row', index: 20 },
    ]);
  });

  it('a gap starting exactly on a heading has no headless leading piece', () => {
    const items: DisplayItem[] = [{ type: 'gap', start: 5, end: 20 }];
    const result = splitMarkdownGaps(items, [5, 12]);
    expect(result).toEqual([
      { type: 'gap', start: 5, end: 12, headingRow: 5 },
      { type: 'gap', start: 12, end: 20, headingRow: 12 },
    ]);
  });

  it('drops anchorCount from every gap it touches, even one no heading falls inside (Markdown never shows the "(K declarations)" suffix)', () => {
    const items: DisplayItem[] = [{ type: 'gap', start: 0, end: 10, anchorCount: 3 }];
    // Heading is outside [0, 10) — no split, but anchorCount is still gone.
    const result = splitMarkdownGaps(items, [50]);
    expect(result).toEqual([{ type: 'gap', start: 0, end: 10 }]);
  });

  it('a Markdown-like decl set: unpinning changed section anchors folds a run the old pinned behaviour fragmented', () => {
    // 15 rows: a change at 0 and another at 14, a lone "heading" row at 7 in
    // between — models a CHANGED Markdown section's own anchor row sitting
    // between two unrelated edits (docs/design.md §7's own worked example).
    const r = rows('x' + '.'.repeat(13) + 'x');

    // OLD behaviour: the changed section's anchor (row 7) is PINNED, same as
    // Go still does — context alone leaves rows 4..10 (7 rows, > CONTEXT*2)
    // as one foldable run, but pinning row 7 splits it into two 3-row
    // pieces, each <= CONTEXT*2, so NEITHER folds: exactly the "raw diffs
    // show almost every line" bug this stage fixes.
    const oldItems = computeDisplayItems(r, { pinned: [7] });
    expect(gaps(oldItems)).toEqual([]);
    expect(rowIndices(oldItems)).toEqual(Array.from({ length: 15 }, (_, i) => i));

    // NEW behaviour: nothing pinned, so the whole run folds into one gap...
    const newBase = computeDisplayItems(r, {});
    expect(gaps(newBase)).toEqual([{ start: 4, end: 11 }]);

    // ...which `splitMarkdownGaps` then splits at the heading row, so it
    // still shows the section's own name instead of hiding it entirely.
    const newItems = splitMarkdownGaps(newBase, [7]);
    assertCovers(newItems, 15);
    const gapItems = newItems.filter((it): it is Extract<DisplayItem, { type: 'gap' }> => it.type === 'gap');
    expect(gapItems).toEqual([
      { type: 'gap', start: 4, end: 7 },
      { type: 'gap', start: 7, end: 11, headingRow: 7 },
    ]);
  });
});

describe('insertComments with questions (Issue #774)', () => {
  const question = (id: number, side: 'left' | 'right' = 'right') => ({ id, side }) as unknown as QuestionThread;

  it("puts a row's question threads on their side, in one item", () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const out = insertComments(
      items,
      new Map(),
      null,
      undefined,
      undefined,
      new Map([[1, [question(1, 'left'), question(2), question(3)]]]),
    );
    expect(out.map((it) => it.type)).toEqual(['row', 'row', 'comments', 'row']);
    const item = out[2] as Extract<DisplayItem, { type: 'comments' }>;
    expect(item.left).toEqual([]);
    expect(item.leftQuestions?.map((q) => q.id)).toEqual([1]);
    expect(item.rightQuestions?.map((q) => q.id)).toEqual([2, 3]);
  });

  it("shares an item with the row's threads and suggestions", () => {
    const items = computeDisplayItems(rows('xxx'), { context: 3 });
    const out = insertComments(
      items,
      new Map([[1, [comment('c1')]]]),
      null,
      new Map([[1, [suggestion(9)]]]),
      undefined,
      new Map([[1, [question(4)]]]),
    );
    expect(out.filter((it) => it.type === 'comments')).toHaveLength(1);
    const item = out[2] as Extract<DisplayItem, { type: 'comments' }>;
    expect(item.right.map((t) => t.id)).toEqual(['c1']);
    expect(item.rightSuggestions?.map((s) => s.id)).toEqual([9]);
    expect(item.rightQuestions?.map((q) => q.id)).toEqual([4]);
  });

  it('returns the input array unchanged for an empty map', () => {
    const items = computeDisplayItems(rows('.x.'));
    expect(insertComments(items, new Map(), null, undefined, undefined, new Map())).toBe(items);
  });

  it('drops a thread whose row is not a row item (inside a gap)', () => {
    const items = computeDisplayItems(rows('.'.repeat(20)));
    expect(insertComments(items, new Map(), null, undefined, undefined, new Map([[10, [question(1)]]]))).toEqual(items);
  });
});
