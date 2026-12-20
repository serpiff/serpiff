import { describe, expect, it } from 'vitest';

import type { DiffRow, RowKind, LineThread } from '../api/types';
import { expandGap, type DisplayItem } from './hunks';
import {
  applySinceViewed,
  countSinceViewedGapMatches,
  pinWithLeftoverAnchors,
  planSinceViewedGaps,
  sinceViewedPinnedRows,
  buildRowDisplayIndex,
  hasSinceViewedCandidate,
  rowIndexByHeadLine,
  sinceViewedHeadMatches,
  sinceViewedStillLoading,
  type SinceViewedUnit,
} from './sinceViewed';

function line(number: number, text = '') {
  return { number, text };
}

/** A row with an independent left/right number (unlike `hunks.test.ts`'s
 * `rows()`, which keys both sides off the same index) — needed here since a
 * since-viewed unit's own rows number their left (`viewed_text`) and right
 * (HEAD) sides completely independently. */
function mkRow(left: { number: number; text: string } | null, right: { number: number; text: string } | null, kind: RowKind = 'context'): DiffRow {
  return { left, right, kind };
}

/** `n` file rows, each present on both sides with `right.number === i + 1`
 * (1-based) — a plain, fully-paired diff, the common case this module's
 * `rowIndexByHeadLine` bijection assumes. */
function plainRows(n: number): DiffRow[] {
  return Array.from({ length: n }, (_, i) => mkRow(line(i + 1), line(i + 1)));
}

function unit(overrides: Partial<SinceViewedUnit> & Pick<SinceViewedUnit, 'key' | 'start' | 'end' | 'rows'>): SinceViewedUnit {
  return { extraSegments: [], baseCommentCount: 0, baseChangedLines: 0, ...overrides };
}

function headerItems(items: DisplayItem[]) {
  return items.filter((it) => it.type === 'since-viewed-header');
}

function svRowItems(items: DisplayItem[]) {
  return items.filter((it): it is Extract<DisplayItem, { type: 'since-viewed-row' }> => it.type === 'since-viewed-row');
}

describe('rowIndexByHeadLine', () => {
  it('maps each right-side line number, within [start, end), to its row index', () => {
    const rows = plainRows(5);
    const map = rowIndexByHeadLine(rows, 1, 4);
    expect(map).toEqual(
      new Map([
        [2, 1],
        [3, 2],
        [4, 3],
      ]),
    );
  });

  it('ignores a row with no right side', () => {
    const rows = [mkRow(line(1), null), mkRow(line(2), line(2))];
    expect(rowIndexByHeadLine(rows, 0, 2)).toEqual(new Map([[2, 1]]));
  });

  it('clamps a range that runs past the array', () => {
    const rows = plainRows(3);
    expect(rowIndexByHeadLine(rows, -5, 100)).toEqual(
      new Map([
        [1, 0],
        [2, 1],
        [3, 2],
      ]),
    );
  });
});

describe('applySinceViewed', () => {
  it('returns the input array unchanged (same reference) when there are no active units', () => {
    const items: DisplayItem[] = [{ type: 'row', index: 0 }];
    expect(applySinceViewed(items, 'a.go', plainRows(1), [])).toBe(items);
  });

  it('replaces a unit’s rows with a heading plus one item per since-viewed row, mapping each back to its original row index', () => {
    // Rows 0..2 form the unit; row 0 is the changed anchor, so it's pinned
    // (its own `row` item) — rows 1-2 are plain context, well under the
    // fold threshold, so `computeDisplayItems` would show them as `row`
    // items too (this test builds `items` by hand instead, to isolate
    // `applySinceViewed` from `computeDisplayItems` itself).
    const rows = plainRows(3);
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'row', index: 1 },
      { type: 'row', index: 2 },
    ];
    const u = unit({
      key: 'func:Foo',
      start: 0,
      end: 3,
      rows: [mkRow(line(1, 'old sig'), line(1, 'A'), 'modified'), mkRow(line(2, 'ctx'), line(2, 'ctx'), 'context'), mkRow(line(3, 'ctx2'), line(3, 'ctx2'), 'context')],
      baseCommentCount: 2,
    });
    const result = applySinceViewed(items, 'a.go', rows, [u]);
    expect(result.map((it) => it.type)).toEqual(['since-viewed-header', 'since-viewed-row', 'since-viewed-row', 'since-viewed-row']);
    const header = headerItems(result)[0];
    expect(header).toMatchObject({ path: 'a.go', key: 'func:Foo', baseCommentCount: 2, baseChangedLines: 0 });
    const svRows = svRowItems(result);
    expect(svRows.map((it) => it.rowIndex)).toEqual([0, 1, 2]);
    expect(svRows.map((it) => it.svIndex)).toEqual([0, 1, 2]);
  });

  it('carries the unit’s base_changed_lines onto the heading (Issue #1430)', () => {
    const items: DisplayItem[] = [{ type: 'row', index: 0 }];
    const rows = [mkRow(line(1), line(1))];
    const u = unit({ key: 'func:Foo', start: 0, end: 1, rows: [mkRow(line(1), line(1), 'context')], baseChangedLines: 5 });
    expect(headerItems(applySinceViewed(items, 'a.go', rows, [u]))[0]).toMatchObject({ baseChangedLines: 5 });
  });

  it('a left-only since-viewed row (a viewed_text line no longer on HEAD) gets rowIndex null', () => {
    const rows = plainRows(2);
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'row', index: 1 },
    ];
    const u = unit({
      key: 'k',
      start: 0,
      end: 2,
      rows: [mkRow(line(1, 'A'), line(1, 'A'), 'context'), mkRow(line(2, 'removed since viewed'), null, 'removed')],
    });
    const result = applySinceViewed(items, 'a.go', rows, [u]);
    const svRows = svRowItems(result);
    expect(svRows).toHaveLength(2);
    expect(svRows[0].rowIndex).toBe(0);
    expect(svRows[1].rowIndex).toBeNull();
  });

  it('drops a base-only row (present in the original diff, absent from the since-viewed diff) entirely', () => {
    // Row 2 is base-only (no `right`) within the unit's own main range —
    // there is no head content for the since-viewed diff to have a
    // counterpart for, so it's just never in `unit.rows`, and this row's
    // own `{ type: 'row' }` item is dropped, not carried over as a
    // display-only row.
    const rows: DiffRow[] = [mkRow(line(1), line(10)), mkRow(line(2), null, 'removed'), mkRow(null, line(11))];
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'row', index: 1 },
      { type: 'row', index: 2 },
    ];
    const u = unit({
      key: 'k',
      start: 0,
      end: 3,
      rows: [mkRow(line(1), line(10), 'context'), mkRow(null, line(11), 'added')],
    });
    const result = applySinceViewed(items, 'a.go', rows, [u]);
    expect(result.map((it) => it.type)).toEqual(['since-viewed-header', 'since-viewed-row', 'since-viewed-row']);
    expect(svRowItems(result).map((it) => it.rowIndex)).toEqual([0, 2]);
  });

  it('drops every row of an extra (2nd+) segment entirely — no item at all', () => {
    const rows = plainRows(6);
    const items: DisplayItem[] = Array.from({ length: 6 }, (_, i) => ({ type: 'row', index: i }) as DisplayItem);
    const u = unit({
      key: 'k',
      start: 0,
      end: 2,
      extraSegments: [{ start: 4, end: 6 }],
      rows: [mkRow(line(1), line(1)), mkRow(line(2), line(2))],
    });
    const result = applySinceViewed(items, 'a.go', rows, [u]);
    // Rows 2-3 (untouched by the unit at all) pass through unchanged; rows
    // 4-5 (the dropped extra segment) produce nothing.
    expect(result.map((it) => it.type)).toEqual(['since-viewed-header', 'since-viewed-row', 'since-viewed-row', 'row', 'row']);
    expect((result[3] as Extract<DisplayItem, { type: 'row' }>).index).toBe(2);
    expect((result[4] as Extract<DisplayItem, { type: 'row' }>).index).toBe(3);
  });

  it('carries a peek/comments item already following an original row onto that row’s since-viewed replacement', () => {
    const rows = plainRows(2);
    const thread: LineThread = {
      id: 'c1',
      path: 'a.go',
      subject: 'line',
      side: 'right',
      line: 2,
      start_line: null,
      original_line: 2,
      outdated: false,
      resolved: false,
      resolved_by: null,
      can_resolve: true,
      comments: [],
    };
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'row', index: 1 },
      { type: 'peek', row: 1, key: 'peek:1' },
      { type: 'comments', index: 1, left: [], right: [thread], editor: null },
    ];
    const u = unit({
      key: 'k',
      start: 0,
      end: 2,
      rows: [mkRow(line(1), line(1)), mkRow(line(2), line(2))],
    });
    const result = applySinceViewed(items, 'a.go', rows, [u]);
    expect(result.map((it) => it.type)).toEqual([
      'since-viewed-header',
      'since-viewed-row',
      'since-viewed-row',
      'peek',
      'comments',
    ]);
    // The carried peek/comments items are untouched — still keyed by the
    // ORIGINAL row index (1), exactly as they were before the replacement.
    expect(result[3]).toEqual({ type: 'peek', row: 1, key: 'peek:1' });
    expect(result[4]).toMatchObject({ type: 'comments', index: 1 });
  });

  // Review a8: a peek whose own origin row never turns up as any
  // `unit.rows` entry's `rowIndex` (row 1's HEAD line, 99, isn't among the
  // unit's own rows' right-side numbers at all — the design's own "後ろの
  // 空行がぶら下がる" mismatch can produce exactly this) is attached to the
  // nearest PRECEDING row that DID resolve (row 0), rather than dropped.
  it('review a8 — attaches a leftover peek to the nearest preceding resolved row when its own origin never resolves', () => {
    const rows: DiffRow[] = [mkRow(line(1), line(1)), mkRow(line(2), line(99))];
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'row', index: 1 },
      { type: 'peek', row: 1, key: 'peek:1' },
    ];
    const u = unit({
      key: 'k',
      start: 0,
      end: 2,
      // Only line 1 (row 0) appears on the right side of the unit's own
      // diff — line 99 (row 1's HEAD line) never does.
      rows: [mkRow(line(1), line(1))],
    });
    const result = applySinceViewed(items, 'a.go', rows, [u]);
    expect(result.map((it) => it.type)).toEqual(['since-viewed-header', 'since-viewed-row', 'peek']);
    expect(result[2]).toEqual({ type: 'peek', row: 1, key: 'peek:1' });
  });

  it('review a8 — attaches a leftover peek right after the heading when there is no preceding resolved row at all', () => {
    const rows: DiffRow[] = [mkRow(line(1), line(99)), mkRow(line(2), line(2))];
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'peek', row: 0, key: 'peek:0' },
      { type: 'row', index: 1 },
    ];
    const u = unit({
      key: 'k',
      start: 0,
      end: 2,
      // Only line 2 (row 1) resolves — line 99 (row 0's own HEAD line)
      // never does, and there's nothing BEFORE row 0 to attach to.
      rows: [mkRow(line(1), line(2))],
    });
    const result = applySinceViewed(items, 'a.go', rows, [u]);
    expect(result.map((it) => it.type)).toEqual(['since-viewed-header', 'peek', 'since-viewed-row']);
    expect(result[1]).toEqual({ type: 'peek', row: 0, key: 'peek:0' });
  });

  it('clips a gap that only partially overlaps a unit’s main range, keeping the outside portion as its own gap', () => {
    // Unit occupies rows [0, 10); a gap [4, 20) (computed elsewhere, as if
    // rows 4-19 all folded into one run) overlaps its tail [4, 10) — only
    // [10, 20) should remain.
    const rows = plainRows(20);
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'row', index: 1 },
      { type: 'row', index: 2 },
      { type: 'row', index: 3 },
      { type: 'gap', start: 4, end: 20, anchorCount: 3 },
    ];
    const u = unit({
      key: 'k',
      start: 0,
      end: 10,
      // One changed row in the middle, so the unit's own gap rule (Issue
      // #1200) folds nothing and the only gap left is the clipped one.
      rows: Array.from({ length: 10 }, (_, i) => mkRow(line(i + 1), line(i + 1), i === 4 ? 'added' : 'context')),
    });
    const result = applySinceViewed(items, 'a.go', rows, [u]);
    const gapItems = result.filter((it): it is Extract<DisplayItem, { type: 'gap' }> => it.type === 'gap');
    expect(gapItems).toEqual([{ type: 'gap', start: 10, end: 20 }]);
    // `anchorCount` is dropped from the clipped piece (documented
    // simplification — see this module's own doc).
    expect(gapItems[0]).not.toHaveProperty('anchorCount');
  });

  it('leaves an unclipped gap (no overlap with any active unit) exactly as-is, same object reference', () => {
    const rows = plainRows(20);
    const gap: DisplayItem = { type: 'gap', start: 10, end: 20, anchorCount: 2 };
    const items: DisplayItem[] = [{ type: 'row', index: 0 }, gap];
    const u = unit({ key: 'k', start: 0, end: 1, rows: [mkRow(line(1), line(1))] });
    const result = applySinceViewed(items, 'a.go', rows, [u]);
    expect(result[result.length - 1]).toBe(gap);
  });

  it('only replaces the unit at its FIRST segment’s position, once, even though several original rows touch the main range', () => {
    const rows = plainRows(3);
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'row', index: 1 },
      { type: 'row', index: 2 },
    ];
    const u = unit({
      key: 'k',
      start: 0,
      end: 3,
      rows: [mkRow(line(1), line(1)), mkRow(line(2), line(2)), mkRow(line(3), line(3))],
    });
    const result = applySinceViewed(items, 'a.go', rows, [u]);
    expect(headerItems(result)).toHaveLength(1);
  });

  // Review m1: a carried `comments` item never shows the unit's BASE
  // (left) side — those threads/that draft belong to content `from viewed`
  // doesn't show a row for at all.
  describe('review m1 — comments carried right-side only', () => {
    function thread(id: string, side: 'left' | 'right'): LineThread {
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

    it('strips the left threads from a carried comments item, keeping the right ones', () => {
      const rows = plainRows(1);
      const items: DisplayItem[] = [
        { type: 'row', index: 0 },
        { type: 'comments', index: 0, left: [thread('base1', 'left')], right: [thread('head1', 'right')], editor: null },
      ];
      const u = unit({ key: 'k', start: 0, end: 1, rows: [mkRow(line(1), line(1))] });
      const result = applySinceViewed(items, 'a.go', rows, [u]);
      const carried = result.find((it): it is Extract<DisplayItem, { type: 'comments' }> => it.type === 'comments');
      expect(carried?.left).toEqual([]);
      expect(carried?.right.map((t) => t.id)).toEqual(['head1']);
    });

    it('drops a left-side draft editor from a carried comments item', () => {
      const rows = plainRows(1);
      const items: DisplayItem[] = [
        { type: 'row', index: 0 },
        { type: 'comments', index: 0, left: [], right: [thread('head1', 'right')], editor: { side: 'left', line: 1 } },
      ];
      const u = unit({ key: 'k', start: 0, end: 1, rows: [mkRow(line(1), line(1))] });
      const result = applySinceViewed(items, 'a.go', rows, [u]);
      const carried = result.find((it): it is Extract<DisplayItem, { type: 'comments' }> => it.type === 'comments');
      expect(carried?.editor).toBeNull();
      expect(carried?.right.map((t) => t.id)).toEqual(['head1']);
    });

    it('drops a comments item entirely once its left threads/editor are stripped and nothing right-side is left', () => {
      const rows = plainRows(1);
      const items: DisplayItem[] = [
        { type: 'row', index: 0 },
        { type: 'comments', index: 0, left: [thread('base1', 'left')], right: [], editor: { side: 'left', line: 1 } },
      ];
      const u = unit({ key: 'k', start: 0, end: 1, rows: [mkRow(line(1), line(1))] });
      const result = applySinceViewed(items, 'a.go', rows, [u]);
      expect(result.some((it) => it.type === 'comments')).toBe(false);
    });

    it('keeps a right-side-only comments item untouched', () => {
      const rows = plainRows(1);
      const items: DisplayItem[] = [
        { type: 'row', index: 0 },
        { type: 'comments', index: 0, left: [], right: [thread('head1', 'right')], editor: { side: 'right', line: 1 } },
      ];
      const u = unit({ key: 'k', start: 0, end: 1, rows: [mkRow(line(1), line(1))] });
      const result = applySinceViewed(items, 'a.go', rows, [u]);
      const carried = result.find((it): it is Extract<DisplayItem, { type: 'comments' }> => it.type === 'comments');
      expect(carried?.editor).toEqual({ side: 'right', line: 1 });
      expect(carried?.right.map((t) => t.id)).toEqual(['head1']);
    });
  });

  // Review m2: a moved declaration whose HEAD-side rows land entirely in a
  // segment OTHER than the first (`segments[0]` here is the base-only,
  // no-`right` half; the actual HEAD content is in `extraSegments[0]`).
  it('review m2 — resolves rowIndex from an extra segment when the main range has no right-side rows at all', () => {
    const rows: DiffRow[] = [
      mkRow(line(1), null, 'removed'), // segment[0]: base-only (removed), no `right` at all.
      mkRow(line(2), null, 'removed'),
      mkRow(null, line(10), 'added'), // extraSegments[0]: the actual HEAD content.
      mkRow(null, line(11), 'added'),
    ];
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'row', index: 1 },
      { type: 'row', index: 2 },
      { type: 'row', index: 3 },
    ];
    const u = unit({
      key: 'func:Moved',
      start: 0,
      end: 2,
      extraSegments: [{ start: 2, end: 4 }],
      rows: [mkRow(line(1, 'old'), line(10, 'new'), 'modified'), mkRow(line(2, 'old2'), line(11, 'new2'), 'modified')],
    });
    const result = applySinceViewed(items, 'a.go', rows, [u]);
    const svRows = svRowItems(result);
    expect(svRows.map((it) => it.rowIndex)).toEqual([2, 3]);
  });
});

describe('buildRowDisplayIndex', () => {
  // Review m3: the unit's own anchor row index always resolves to the
  // HEADING's position, never a `since-viewed-row`'s — even when the
  // anchor's own HEAD line survives (and so ALSO appears as a
  // `since-viewed-row`'s own `rowIndex`, later in iteration order).
  it('pins a unit’s anchor row index to its heading’s position, not the since-viewed-row that also resolves to it', () => {
    const items: DisplayItem[] = [
      { type: 'since-viewed-header', path: 'a.go', key: 'func:Foo', baseCommentCount: 0, baseChangedLines: 0 },
      { type: 'since-viewed-row', path: 'a.go', key: 'func:Foo', svIndex: 0, row: mkRow(line(1), line(1)), rowIndex: 0 },
      { type: 'since-viewed-row', path: 'a.go', key: 'func:Foo', svIndex: 1, row: mkRow(line(2), line(2)), rowIndex: 1 },
    ];
    const u = unit({ key: 'func:Foo', start: 0, end: 2, rows: [] });
    const { rowDisplayIndex, sinceViewedHeaderDisplayIndexByKey } = buildRowDisplayIndex(items, [u]);
    expect(sinceViewedHeaderDisplayIndexByKey.get('func:Foo')).toBe(0);
    // Row index 0 IS the anchor (`unit.start`) AND is also a `since-viewed-row`'s
    // own `rowIndex` (item index 1) — the heading's position (0) must win.
    expect(rowDisplayIndex.get(0)).toBe(0);
    // Row index 1 is NOT the anchor — resolves normally to its own
    // since-viewed-row item (index 2).
    expect(rowDisplayIndex.get(1)).toBe(2);
  });

  it('falls back to an ordinary row/folded/peek mapping when there are no active units at all', () => {
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'folded', key: 'func:Bar', start: 1, end: 4 },
      { type: 'row', index: 4 },
      { type: 'peek', row: 4, key: 'peek:4' },
    ];
    const { rowDisplayIndex, foldedDisplayIndexByKey, peekDisplayIndexByRow } = buildRowDisplayIndex(items, []);
    expect(rowDisplayIndex.get(0)).toBe(0);
    expect(foldedDisplayIndexByKey.get('func:Bar')).toBe(1);
    expect(rowDisplayIndex.get(4)).toBe(2);
    expect(peekDisplayIndexByRow.get(4)).toBe(3);
  });
});

describe('sinceViewedHeadMatches', () => {
  it('is true when both head_sha values are present and equal', () => {
    expect(sinceViewedHeadMatches('abc', 'abc')).toBe(true);
  });

  it('is false when they differ (review m5 — a stale response from before a push)', () => {
    expect(sinceViewedHeadMatches('old', 'new')).toBe(false);
  });

  it('is false when either side is not there yet', () => {
    expect(sinceViewedHeadMatches(undefined, 'new')).toBe(false);
    expect(sinceViewedHeadMatches('old', undefined)).toBe(false);
    expect(sinceViewedHeadMatches(null, 'new')).toBe(false);
  });
});

describe('sinceViewedStillLoading', () => {
  it('is false outright for a non-candidate file', () => {
    expect(sinceViewedStillLoading({ hasCandidate: false, isPending: true, headMatches: false, isFetching: true })).toBe(false);
  });

  it('is true while the fetch has never landed (isPending)', () => {
    expect(sinceViewedStillLoading({ hasCandidate: true, isPending: true, headMatches: false, isFetching: false })).toBe(true);
  });

  // Review m4: once real data has landed, `isPending` is permanently false
  // for that query (nothing removes it from the cache any more) — a
  // matching, already-fetched response is simply not "still loading".
  it('is false once a matching response has landed and nothing is fetching', () => {
    expect(sinceViewedStillLoading({ hasCandidate: true, isPending: false, headMatches: true, isFetching: false })).toBe(false);
  });

  // Review m5: a stale response waits ONLY while a fresh one is genuinely
  // in flight.
  it('is true for a stale response while a fresh one is being fetched', () => {
    expect(sinceViewedStillLoading({ hasCandidate: true, isPending: false, headMatches: false, isFetching: true })).toBe(true);
  });

  it('is false for a stale response with nothing fetching — falls through to the base diff instead of waiting forever', () => {
    expect(sinceViewedStillLoading({ hasCandidate: true, isPending: false, headMatches: false, isFetching: false })).toBe(false);
  });
});

// Issue #1200 (docs/design.md §6 "表示"): unchanged lines inside the
// since-viewed range fold into a gap.
describe('applySinceViewed — gaps inside the range (Issue #1200)', () => {
  /** A unit over `n` fully paired rows where `changed` are the since-viewed
   * rows (0-based) that are not context. */
  function longUnit(n: number, changed: Record<number, RowKind>, extra: Partial<SinceViewedUnit> = {}) {
    const rows = plainRows(n);
    const u = unit({
      key: 'k',
      start: 0,
      end: n,
      rows: Array.from({ length: n }, (_, i) => mkRow(line(i + 1), line(i + 1), changed[i] ?? 'context')),
      ...extra,
    });
    return { rows, u, items: rows.map((_, i): DisplayItem => ({ type: 'row', index: i })) };
  }
  const shape = (items: DisplayItem[]) =>
    items.map((it) => {
      if (it.type === 'since-viewed-header') return 'H';
      if (it.type === 'gap') return `g${it.start}-${it.end}:${it.hiddenLines}`;
      if (it.type === 'since-viewed-row') return it.svIndex;
      return it.type;
    });

  it('folds before and after a single change in the middle of a long unit', () => {
    const { rows, u, items } = longUnit(30, { 15: 'added' });
    // visible: 12..18; gap 0..12 and 19..30
    expect(shape(applySinceViewed(items, 'a.go', rows, [u]))).toEqual([
      'H', 'g0-12:12', 12, 13, 14, 15, 16, 17, 18, 'g19-30:11',
    ]);
  });

  it('folds the stretch between two distant changes', () => {
    const { rows, u, items } = longUnit(20, { 0: 'added', 19: 'removed' });
    expect(shape(applySinceViewed(items, 'a.go', rows, [u]))).toEqual([
      'H', 0, 1, 2, 3, 'g4-16:12', 16, 17, 18, 19,
    ]);
  });

  it('does not fold a stretch of CONTEXT * 2 rows or fewer', () => {
    const { rows, u, items } = longUnit(14, { 0: 'added', 13: 'added' });
    // rows 4..9 (6 rows) between: not folded
    expect(shape(applySinceViewed(items, 'a.go', rows, [u]))).toEqual(['H', ...Array.from({ length: 14 }, (_, i) => i)]);
    const seven = longUnit(15, { 0: 'added', 14: 'added' });
    expect(shape(applySinceViewed(seven.items, 'a.go', seven.rows, [seven.u]))).toContain('g4-11:7');
  });

  it('keeps context around a left-only row and folds beyond it', () => {
    const rows = plainRows(20);
    const svRows: DiffRow[] = [];
    for (let i = 0; i < 20; i++) svRows.push(mkRow(line(i + 1), line(i + 1)));
    svRows.splice(10, 0, mkRow(line(99), null, 'removed'));
    const u = unit({ key: 'k', start: 0, end: 20, rows: svRows });
    const items: DisplayItem[] = rows.map((_, i) => ({ type: 'row', index: i }));
    // sv rows 7..13 visible (3 before/after sv row 10)
    expect(shape(applySinceViewed(items, 'a.go', rows, [u]))).toEqual([
      'H', 'g0-7:7', 7, 8, 9, 10, 11, 12, 13, 'g13-20:7',
    ]);
  });

  it('treats a whitespace row as a change that starts the context', () => {
    const { rows, u, items } = longUnit(30, { 15: 'whitespace' });
    expect(shape(applySinceViewed(items, 'a.go', rows, [u]))).toEqual([
      'H', 'g0-12:12', 12, 13, 14, 15, 16, 17, 18, 'g19-30:11',
    ]);
  });

  it('keeps a pinned row (thread / peek) out of the gap and splits it around that row', () => {
    const { rows, u, items } = longUnit(30, { 29: 'added' });
    const out = shape(applySinceViewed(items, 'a.go', rows, [u], new Set([10])));
    expect(out).toEqual(['H', 'g0-10:10', 10, 'g11-26:15', 26, 27, 28, 29]);
  });

  it('a context row with no original index ends a gap run', () => {
    const rows = plainRows(30);
    const svRows = rows.map((r) => mkRow(r.left, r.right, 'context'));
    svRows[14] = mkRow(line(14), line(1000), 'context'); // right line unknown to byHeadLine
    svRows[29] = mkRow(line(30), line(30), 'added');
    const u = unit({ key: 'k', start: 0, end: 30, rows: svRows });
    const items: DisplayItem[] = rows.map((_, i) => ({ type: 'row', index: i }));
    expect(shape(applySinceViewed(items, 'a.go', rows, [u]))).toEqual(['H', 'g0-14:14', 14, 'g15-26:11', 26, 27, 28, 29]);
  });

  it('shows rows inside an expanded range', () => {
    const { rows, u, items } = longUnit(30, { 29: 'added' });
    const out = shape(applySinceViewed(items, 'a.go', rows, [u], new Set(), [{ start: 8, end: 15 }]));
    expect(out).toEqual(['H', 'g0-8:8', 8, 9, 10, 11, 12, 13, 14, 'g15-26:11', 26, 27, 28, 29]);
  });

  it('counts only since-viewed rows when a base-only row sits inside the folded range', () => {
    // Original rows: 0..29, row 12 is base-only (no right). The since-viewed
    // diff has no row for it.
    const rows: DiffRow[] = plainRows(30);
    rows[12] = mkRow(line(13), null, 'removed');
    const svRows: DiffRow[] = [];
    for (let i = 0; i < 30; i++) {
      if (i === 12) continue;
      svRows.push(mkRow(line(i + 1), line(i + 1), i === 29 ? 'added' : 'context'));
    }
    const u = unit({ key: 'k', start: 0, end: 30, rows: svRows });
    const items: DisplayItem[] = rows.map((_, i): DisplayItem => ({ type: 'row', index: i }));
    const out = applySinceViewed(items, 'a.go', rows, [u]);
    const gap = out.find((it) => it.type === 'gap');
    expect(gap).toMatchObject({ type: 'gap', start: 0, end: 26, hiddenLines: 25 });
    expect((gap as { hiddenRows: number[] }).hiddenRows).not.toContain(12);
  });

  it('always keeps the heading, even when the gap starts right after it', () => {
    const { rows, u, items } = longUnit(30, { 29: 'added' });
    const out = applySinceViewed(items, 'a.go', rows, [u]);
    expect(out[0].type).toBe('since-viewed-header');
    expect(out[1].type).toBe('gap');
  });
});

describe('planSinceViewedGaps', () => {
  it('lists the original indices of the rows each gap hides', () => {
    const rows = Array.from({ length: 12 }, (_, i) => mkRow(line(i + 1), line(i + 1), i === 11 ? 'added' : 'context'));
    const map = new Map(rows.map((r, i) => [r.right!.number, i]));
    const plans = planSinceViewedGaps(rows, map, new Set(), []);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ start: 0, end: 8, hidden: 8 });
    expect(plans[0].rows).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
});

describe('sinceViewedPinnedRows (Issue #1200)', () => {
  const t = (side: 'left' | 'right') => ({ side });
  it('pins right-side cards, annotations, a right draft and peeks, but not base-side-only ones', () => {
    const pinned = sinceViewedPinnedRows({
      threads: new Map([
        [1, [t('left')]],
        [2, [t('left'), t('right')]],
      ]),
      suggestions: new Map([
        [3, [t('left')]],
        [4, [t('right')]],
      ]),
      questions: new Map([[5, [t('right')]]]),
      annotations: [6],
      draft: { row: 7, side: 'right' },
      peeks: [8],
    });
    expect([...pinned].sort((a, b) => a - b)).toEqual([2, 4, 5, 6, 7, 8]);
    expect(sinceViewedPinnedRows({ draft: { row: 9, side: 'left' } }).size).toBe(0);
  });

  it('a row with only a left-side thread folds into the gap', () => {
    const rows = plainRows(30);
    const u = unit({
      key: 'k',
      start: 0,
      end: 30,
      rows: rows.map((r, i) => mkRow(r.left, r.right, i === 29 ? 'added' : 'context')),
    });
    const items: DisplayItem[] = rows.map((_, i) => ({ type: 'row', index: i }));
    const pinned = sinceViewedPinnedRows({ threads: new Map([[10, [{ side: 'left' as const }]]]) });
    const gaps = applySinceViewed(items, 'a.go', rows, [u], pinned).filter((it) => it.type === 'gap');
    expect(gaps).toEqual([{ type: 'gap', start: 0, end: 26, hiddenLines: 26, hiddenRows: Array.from({ length: 26 }, (_, i) => i) }]);
  });
});

describe('leftover anchors and multiple segments (Issue #1200)', () => {
  it('keeps the row a leftover peek hangs on out of the gap', () => {
    const rows = plainRows(30);
    const svRows: DiffRow[] = [];
    rows.forEach((r, i) => {
      if (i === 12) return; // since-viewed has no row for original row 12
      svRows.push(mkRow(r.left, r.right, i === 29 ? 'added' : 'context'));
    });
    const u = unit({ key: 'k', start: 0, end: 30, rows: svRows });
    const items: DisplayItem[] = [];
    rows.forEach((_, i) => {
      items.push({ type: 'row', index: i });
      if (i === 12) items.push({ type: 'peek', row: 12, key: 'peek:12' });
    });
    const out = applySinceViewed(items, 'a.go', rows, [u], new Set([12]));
    const shape = out.map((it) => (it.type === 'gap' ? `g${it.start}-${it.end}` : it.type === 'since-viewed-row' ? it.svIndex : it.type));
    expect(shape.slice(0, 5)).toEqual(['since-viewed-header', 'g0-11', 11, 'peek', 'g13-26']);
    // The same pinned set (via the shared helper) is what the search uses.
    const byHeadLine = headLineIndexOfSegmentsForTest(rows);
    expect([...pinWithLeftoverAnchors(new Set([12]), svRows, byHeadLine, () => true)].sort((a, b) => a - b)).toEqual([11, 12]);
  });

  it('spans the main and an extra segment with one range, counting only since-viewed rows', () => {
    const rows = plainRows(30);
    const inUnit = (i: number) => i < 10 || (i >= 20 && i < 30);
    const svRows = rows.filter((_, i) => inUnit(i)).map((r, k, all) => mkRow(r.left, r.right, k === all.length - 1 ? 'added' : 'context'));
    const u = unit({ key: 'k', start: 0, end: 10, extraSegments: [{ start: 20, end: 30 }], rows: svRows });
    const items: DisplayItem[] = rows.map((_, i) => ({ type: 'row', index: i }));
    const gaps = applySinceViewed(items, 'a.go', rows, [u]).filter((it) => it.type === 'gap');
    // sv rows 0..15 hidden: original 0..9 and 20..25, spanning [0, 26).
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ start: 0, end: 26, hiddenLines: 16 });
  });

  it('opening a gap "up" past base-only rows leaves a short remainder shown as plain rows', () => {
    // Original rows: 0..9 plain, 10..29 base-only, 30..39 plain; the last row changed.
    const rows = plainRows(40);
    for (let i = 10; i < 30; i++) rows[i] = mkRow(line(i + 1), null, 'removed');
    const svRows = rows
      .filter((r) => r.right)
      .map((r, k, all) => mkRow(r.left, r.right, k === all.length - 1 ? 'added' : 'context'));
    const u = unit({ key: 'k', start: 0, end: 40, rows: svRows });
    const items: DisplayItem[] = rows.map((_, i) => ({ type: 'row', index: i }));
    const first = applySinceViewed(items, 'a.go', rows, [u]).find((it) => it.type === 'gap');
    expect(first).toMatchObject({ start: 0, end: 36, hiddenLines: 16 });
    const expanded = expandGap([], { start: 0, end: 36 }, 'up');
    const after = applySinceViewed(items, 'a.go', rows, [u], new Set(), expanded);
    // 10 rows shown by the step; 6 remain (<= CONTEXT * 2): no gap at all.
    expect(after.some((it) => it.type === 'gap')).toBe(false);
  });
});

function headLineIndexOfSegmentsForTest(rows: DiffRow[]) {
  return rowIndexByHeadLine(rows, 0, rows.length);
}

describe('countSinceViewedGapMatches', () => {
  it('counts right / both matches on the hidden rows only', () => {
    const byRow = new Map<number, { side: string }[]>([
      [1, [{ side: 'right' }, { side: 'left' }]],
      [2, [{ side: 'both' }]],
      [3, [{ side: 'left' }]], // context in since-viewed, modified in base: not reachable
      [4, [{ side: 'right' }]], // not a hidden row
    ]);
    expect(countSinceViewedGapMatches([1, 2, 3], (r) => byRow.get(r) ?? [])).toBe(2);
  });
});

// Issue #1510 (docs/design.md §6 "宣言単位を持たないファイルの前回 Viewed 時点との差分"): a file without declaration
// units is one unit with key "", over all of its rows.
describe('the whole-file unit (key "", Issue #1510)', () => {
  it('replaces every row of the file with a heading and one item per since-viewed row', () => {
    const rows = plainRows(3);
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'row', index: 1 },
      { type: 'row', index: 2 },
    ];
    const u = unit({
      key: '',
      start: 0,
      end: rows.length,
      rows: [mkRow(line(1, 'a: 1'), line(1, 'a: 2'), 'modified'), mkRow(line(2, 'b'), line(2, 'b')), mkRow(line(3, 'c'), line(3, 'c'))],
      baseChangedLines: 2,
    });
    const result = applySinceViewed(items, 'c.yaml', rows, [u]);
    expect(result.map((it) => it.type)).toEqual(['since-viewed-header', 'since-viewed-row', 'since-viewed-row', 'since-viewed-row']);
    expect(headerItems(result)[0]).toMatchObject({ path: 'c.yaml', key: '', baseChangedLines: 2 });
    expect(svRowItems(result).map((it) => it.rowIndex)).toEqual([0, 1, 2]);
  });

  it('folds the unchanged stretch into a gap (Issue #1200) and drops the base diff\'s own gap over the file', () => {
    const rows = plainRows(40);
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'gap', start: 1, end: 40 },
    ];
    const svRows = rows.map((r, i) => (i === 0 ? mkRow(line(1, 'old'), line(1, 'new'), 'modified') : r));
    const u = unit({ key: '', start: 0, end: rows.length, rows: svRows });
    const result = applySinceViewed(items, 'c.yaml', rows, [u]);
    expect(result[0].type).toBe('since-viewed-header');
    expect(result.filter((it) => it.type === 'gap')).toHaveLength(1);
    // The header, the changed row and its 3 rows of context, then the gap.
    expect(result.filter((it) => it.type === 'since-viewed-row').length).toBeLessThan(10);
  });

  it('starts the replacement at a gap when the base diff has no row item at all (every row is context)', () => {
    const rows = plainRows(40);
    const items: DisplayItem[] = [{ type: 'gap', start: 0, end: 40 }];
    const svRows = rows.map((r, i) => (i === 20 ? mkRow(line(21, 'old'), line(21, 'new'), 'modified') : r));
    const u = unit({ key: '', start: 0, end: 40, rows: svRows });
    const result = applySinceViewed(items, 'c.yaml', rows, [u]);
    expect(result[0].type).toBe('since-viewed-header');
    expect(svRowItems(result).some((it) => it.rowIndex === 20)).toBe(true);
    expect(result.filter((it) => it.type === 'gap').length).toBe(2); // before and after the change
    // Nothing of the base gap is left over (it would re-show the rows the unit covers).
    expect(headerItems(result)).toHaveLength(1);
    expect(applySinceViewed(items, 'c.yaml', rows, [u]).filter((it) => it.type === 'gap' && it.start === 0 && it.end === 40)).toHaveLength(0);
  });

  it('a declaration unit is still not started by a gap (its anchor row is pinned, so one never comes first)', () => {
    const rows = plainRows(10);
    const items: DisplayItem[] = [{ type: 'gap', start: 0, end: 10 }];
    const u = unit({ key: 'func:Foo', start: 0, end: 10, rows: rows.map((r) => ({ ...r })) });
    expect(applySinceViewed(items, 'a.go', rows, [u]).some((it) => it.type === 'since-viewed-header')).toBe(false);
  });

  it('keeps the first row on its own content row in the row index (no declaration anchor to pin to the heading)', () => {
    const items: DisplayItem[] = [
      { type: 'since-viewed-header', path: 'c.yaml', key: '', baseCommentCount: 0, baseChangedLines: 0 },
      { type: 'since-viewed-row', path: 'c.yaml', key: '', svIndex: 0, row: mkRow(line(1), line(1)), rowIndex: 0 },
      { type: 'since-viewed-row', path: 'c.yaml', key: '', svIndex: 1, row: mkRow(line(2), line(2)), rowIndex: 1 },
    ];
    const u = unit({ key: '', start: 0, end: 2, rows: [] });
    const { rowDisplayIndex, sinceViewedHeaderDisplayIndexByKey } = buildRowDisplayIndex(items, [u]);
    expect(sinceViewedHeaderDisplayIndexByKey.get('')).toBe(0);
    expect(rowDisplayIndex.get(0)).toBe(1);
    expect(rowDisplayIndex.get(1)).toBe(2);
  });
});

describe('hasSinceViewedCandidate (Issue #1510)', () => {
  const decl = (since_viewed: boolean) => ({ since_viewed });
  it('is true for a file flagged since_viewed (no declaration units)', () => {
    expect(hasSinceViewedCandidate({ since_viewed: true, decls: null }, false)).toBe(true);
  });
  it('is true for a file with a since_viewed declaration, as before', () => {
    expect(hasSinceViewedCandidate({ since_viewed: false, decls: [decl(false), decl(true)] }, false)).toBe(true);
  });
  it('is false for a file with neither', () => {
    expect(hasSinceViewedCandidate({ since_viewed: false, decls: [decl(false)] }, false)).toBe(false);
    expect(hasSinceViewedCandidate({ since_viewed: false, decls: null }, false)).toBe(false);
  });
  it('is false for the forced diff', () => {
    expect(hasSinceViewedCandidate({ since_viewed: true, decls: null }, true)).toBe(false);
  });
});
