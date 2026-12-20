// Issue #165 (docs/design.md §7 「範囲線」): which display items draw a range
// line and how each one's ends are shaped.

import { describe, expect, it } from 'vitest';

import type { DeclEntry } from '../api/types';
import { computeRangeLines } from './declRange';
import type { CommentsDisplayItem, UnifiedDisplayItem } from './hunks';

function decl(segments: [number, number][], key = 'k', status: DeclEntry['status'] = 'modified'): DeclEntry {
  return {
    key,
    kind: 'func',
    name: key,
    status,
    segments: segments.map(([start, end]) => ({ start, end })),
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    name_span: null,
  };
}

const row = (index: number): UnifiedDisplayItem => ({ type: 'row', index });
const rowsOf = (from: number, to: number): UnifiedDisplayItem[] =>
  Array.from({ length: to - from }, (_, i) => row(from + i));
const gap = (start: number, end: number): UnifiedDisplayItem => ({ type: 'gap', start, end });
const uline = (index: number, side: 'left' | 'right' | 'both'): UnifiedDisplayItem => ({ type: 'uline', index, side });
const card: CommentsDisplayItem = { type: 'comments', index: 0, left: [], right: [], editor: null };

/** `top/bottom` per display index, `.` for none. */
function render(items: UnifiedDisplayItem[], decls: DeclEntry[], readOnly = false): string[] {
  const m = computeRangeLines(items, decls, readOnly);
  return items.map((_, i) => {
    const l = m.get(i);
    return l ? `${l.top}/${l.bottom}` : '.';
  });
}

describe('computeRangeLines', () => {
  it('draws a whole visible unit: anchor, flat middle, ball', () => {
    expect(render(rowsOf(0, 4), [decl([[0, 4]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/flat', 'flat/ball']);
  });

  it('draws for a two-row unit but not a one-row unit or segments: []', () => {
    expect(render(rowsOf(0, 2), [decl([[0, 2]])])).toEqual(['anchor/flat', 'flat/ball']);
    expect(render(rowsOf(0, 1), [decl([[0, 1]])])).toEqual(['.']);
    expect(render(rowsOf(0, 2), [decl([]), decl([[0, 1]], 'a'), decl([[1, 2]], 'b')])).toEqual(['.', '.']);
  });

  it('keeps adjacent units apart: each has its own start and ball', () => {
    expect(render(rowsOf(0, 4), [decl([[0, 2]], 'a'), decl([[2, 4]], 'b')])).toEqual([
      'anchor/flat',
      'flat/ball',
      'anchor/flat',
      'flat/ball',
    ]);
  });

  it('draws nothing for folded / gap items and rows of no unit', () => {
    const items: UnifiedDisplayItem[] = [{ type: 'folded', key: 'k', start: 0, end: 5 }, gap(5, 9)];
    expect(render(items, [decl([[0, 5]])])).toEqual(['.', '.']);
    expect(render(rowsOf(0, 3), [])).toEqual(['.', '.', '.']);
    expect(computeRangeLines(rowsOf(0, 3), null).size).toBe(0);
  });

  describe('hunk gaps', () => {
    it('unit continues past a gap: flat before the gap, flat through it, flat after it', () => {
      // unit rows 0..10; rows 0-2 visible, 3-6 gap, 7-9 visible.
      const items = [...rowsOf(0, 3), gap(3, 7), ...rowsOf(7, 10)];
      expect(render(items, [decl([[0, 10]])])).toEqual([
        'anchor/flat',
        'flat/flat',
        'flat/flat',
        'flat/flat',
        'flat/flat',
        'flat/flat',
        'flat/ball',
      ]);
    });

    // Not produced today (a Markdown gap splits only at section headings, and a
    // section never runs through one); this pins the chain logic itself.
    it('runs through a chain of adjacent gaps', () => {
      const items = [row(0), row(1), gap(2, 4), gap(4, 7), row(7), row(8)];
      expect(render(items, [decl([[0, 9]])])).toEqual([
        'anchor/flat',
        'flat/flat',
        'flat/flat',
        'flat/flat',
        'flat/flat',
        'flat/ball',
      ]);
    });

    it('unit ends inside the gap: ball before it', () => {
      // unit rows 0..6; rows 0-2 visible, 3-5 in the gap.
      const items = [...rowsOf(0, 3), gap(3, 6)];
      expect(render(items, [decl([[0, 6]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/ball', '.']);
    });

    it('unit starts inside the gap: rounded start (2px) after it', () => {
      // unit rows 3..8; rows 3-4 in the gap, 5-7 visible.
      const items = [gap(0, 5), ...rowsOf(5, 8)];
      expect(render(items, [decl([[3, 8]])])).toEqual(['.', 'cap/flat', 'flat/flat', 'flat/ball']);
    });

    it('unit lies wholly inside a context window around a gap', () => {
      const items = [...rowsOf(0, 2), gap(2, 5), ...rowsOf(5, 7)];
      expect(render(items, [decl([[0, 7]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/flat', 'flat/flat', 'flat/ball']);
    });

    it('a single visible row of a hidden-around unit still gets a rounded start and a ball', () => {
      const items = [gap(0, 4), row(4), gap(5, 9)];
      expect(render(items, [decl([[2, 8]])])).toEqual(['.', 'cap/ball', '.']);
    });
  });

  describe('interrupting items (thread cards, editors, peeks)', () => {
    it('cut the line, flat on both sides, and never hide the unit end', () => {
      const items = [...rowsOf(0, 2), card, ...rowsOf(2, 4)];
      expect(render(items, [decl([[0, 4]])])).toEqual(['anchor/flat', 'flat/flat', '.', 'flat/flat', 'flat/ball']);
    });

    it('a card after the last row still ends in the ball', () => {
      const items = [...rowsOf(0, 3), card];
      expect(render(items, [decl([[0, 3]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/ball', '.']);
    });

    it('a card right after the anchor row keeps the anchor start', () => {
      const items = [row(0), card, row(1)];
      expect(render(items, [decl([[0, 2]])])).toEqual(['anchor/flat', '.', 'flat/ball']);
    });
  });

  describe('multi-segment units', () => {
    it('only segment 0 draws a line; later segments draw nothing (#1498)', () => {
      // unit a: rows 0-1 and 4-5; unit b: rows 2-3.
      expect(render(rowsOf(0, 6), [decl([[0, 2], [4, 6]], 'a'), decl([[2, 4]], 'b')])).toEqual([
        'anchor/flat',
        'flat/ball',
        'anchor/flat',
        'flat/ball',
        '.',
        '.',
      ]);
    });

    it('three segments: only segment 0 draws', () => {
      expect(render(rowsOf(0, 8), [decl([[0, 2], [3, 5], [6, 8]], 'a')])).toEqual([
        'anchor/flat',
        'flat/ball',
        '.',
        '.',
        '.',
        '.',
        '.',
        '.',
      ]);
    });

    it('Unified lines: later segments draw nothing', () => {
      const items = [uline(0, 'both'), uline(1, 'both'), uline(2, 'left'), uline(3, 'both'), uline(4, 'right')];
      expect(render(items, [decl([[0, 2], [3, 5]], 'a')])).toEqual(['anchor/flat', 'flat/ball', '.', '.', '.']);
    });
  });

  describe('Unified lines', () => {
    it('a modified row (- then +) is drawn on both lines, ball on the last', () => {
      const items = [uline(0, 'both'), uline(1, 'left'), uline(1, 'right'), uline(2, 'both')];
      expect(render(items, [decl([[0, 3]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/flat', 'flat/ball']);
    });

    it('the last item of the unit gets the ball even when it is not the last row', () => {
      // rows: 0 context, 1 added, 2 removed -> `=0 -2 +1`.
      const items = [uline(0, 'both'), uline(2, 'left'), uline(1, 'right')];
      expect(render(items, [decl([[0, 3]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/ball']);
    });

    it('lines that sort ahead of the anchor line draw nothing (and anchor+ball on one row draws nothing)', () => {
      // rows 0 added (anchor), 1 removed -> `-1 +0`.
      const items = [uline(1, 'left'), uline(0, 'right')];
      expect(render(items, [decl([[0, 2]])])).toEqual(['.', '.']);
    });
  });

  describe('Unified changed run split by a card / peek (review e1)', () => {
    const peek: UnifiedDisplayItem = { type: 'peek', row: 0, key: 'peek:0' };

    it('A: a left thread after the anchor - line keeps the anchor start and continues flat', () => {
      // -0 [card] -1 +0 +1 =2
      const items = [uline(0, 'left'), card, uline(1, 'left'), uline(0, 'right'), uline(1, 'right'), uline(2, 'both')];
      expect(render(items, [decl([[0, 3]])])).toEqual([
        'anchor/flat',
        '.',
        'flat/flat',
        'flat/flat',
        'flat/flat',
        'flat/ball',
      ]);
    });

    it('B: a left thread before the last row\'s + line: the ball only on the final line', () => {
      // =0 =1 -2 [card] +2
      const items = [uline(0, 'both'), uline(1, 'both'), uline(2, 'left'), card, uline(2, 'right')];
      expect(render(items, [decl([[0, 3]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/flat', '.', 'flat/ball']);
    });

    it('C: a peek between + lines: no ball before it', () => {
      // -0 -1 +0 [peek] +1
      const items = [uline(0, 'left'), uline(1, 'left'), uline(0, 'right'), peek, uline(1, 'right')];
      expect(render(items, [decl([[0, 2]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/flat', '.', 'flat/ball']);
    });
  });

  describe('lone anchor row (review e2)', () => {
    it('draws nothing when the unit continues in the gap right after the anchor', () => {
      expect(render([row(0), gap(1, 5)], [decl([[0, 5]])])).toEqual(['.', '.']);
    });

    it('a multi-segment unit whose first segment is one row: nothing is drawn, even on later segments', () => {
      expect(render(rowsOf(0, 4), [decl([[0, 1], [2, 4]], 'a'), decl([[1, 2]], 'b')])).toEqual(['.', '.', '.', '.']);
    });
  });

  describe('the whole-file since-viewed unit (key "", Issue #1510)', () => {
    it('draws no range line: the heading has no checkbox', () => {
      const items: UnifiedDisplayItem[] = [
        { type: 'since-viewed-header', path: 'a', key: '', baseCommentCount: 0, baseChangedLines: 0 },
        ...[0, 1, 2].map((i): UnifiedDisplayItem => ({
          type: 'since-viewed-row',
          path: 'a',
          key: '',
          svIndex: i,
          row: { left: null, right: null, kind: 'context' },
          rowIndex: i,
        })),
      ];
      expect(computeRangeLines(items, null).size).toBe(0);
    });
  });

  describe('from viewed display (review e3)', () => {
    const header: UnifiedDisplayItem = { type: 'since-viewed-header', path: 'a', key: 'k', baseCommentCount: 0, baseChangedLines: 0 };
    const svRow = (svIndex: number): UnifiedDisplayItem => ({
      type: 'since-viewed-row',
      path: 'a',
      key: 'k',
      svIndex,
      row: { left: null, right: null, kind: 'context' },
      rowIndex: svIndex,
    });
    const svLine = (svIndex: number, side: 'left' | 'right' | 'both'): UnifiedDisplayItem => ({
      type: 'since-viewed-uline',
      path: 'a',
      key: 'k',
      svIndex,
      row: { left: null, right: null, kind: 'context' },
      rowIndex: svIndex,
      side,
    });

    it('starts at the heading, runs down the rows, ends in the ball', () => {
      expect(render([header, svRow(0), svRow(1)], [decl([[0, 3]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/ball']);
    });

    it('cut by a peek between rows: flat around it', () => {
      expect(render([header, svRow(0), card, svRow(1)], [])).toEqual(['anchor/flat', 'flat/flat', '.', 'flat/ball']);
    });

    it('Unified lines', () => {
      expect(render([header, svLine(0, 'left'), svLine(0, 'right')], [])).toEqual(['anchor/flat', 'flat/flat', 'flat/ball']);
    });

    it('a gap between the unit\'s rows gets the flat line (Issue #1200)', () => {
      expect(render([header, svRow(0), gap(1, 9), svRow(9), svRow(10)], [])).toEqual([
        'anchor/flat',
        'flat/flat',
        'flat/flat',
        'flat/flat',
        'flat/ball',
      ]);
    });

    it('a gap right after the heading is flat too, and a gap ending the unit leaves the ball on the row before it', () => {
      expect(render([header, gap(0, 9), svRow(9), gap(10, 20)], [])).toEqual(['anchor/flat', 'flat/flat', 'flat/ball', '.']);
    });

    it('a heading alone draws nothing', () => {
      expect(render([header], [])).toEqual(['.']);
    });

    it('a neighbouring unit still draws its own line', () => {
      const items = [header, svRow(0), row(5), row(6)];
      expect(render(items, [decl([[5, 7]], 'b')])).toEqual(['anchor/flat', 'flat/ball', 'anchor/flat', 'flat/ball']);
    });
  });

  describe('gap edge cases (review f2)', () => {
    it('adjacent gap fragments (Markdown headings split a gap) hide one range', () => {
      // unit rows 1..7; 0-2 and 3-4 are two adjacent gap fragments.
      const items = [gap(0, 3), gap(3, 5), row(5), row(6)];
      expect(render(items, [decl([[1, 7]])])).toEqual(['.', '.', 'cap/flat', 'flat/ball']);
      const after = [row(0), row(1), gap(2, 4), gap(4, 6)];
      expect(render(after, [decl([[0, 6]])])).toEqual(['anchor/flat', 'flat/ball', '.', '.']);
    });

    it('a merged wide gap that hides the start of a unit', () => {
      const items = [gap(0, 8), row(8), row(9)];
      expect(render(items, [decl([[2, 10]])])).toEqual(['.', 'cap/flat', 'flat/ball']);
    });

    it('a segment not starting at row 0 followed by a gap that swallows the end', () => {
      // other unit rows 0-2; this unit rows 3..9, rows 3-4 visible, gap 5-8.
      const items = [...rowsOf(0, 3), ...rowsOf(3, 5), gap(5, 9)];
      expect(render(items, [decl([[0, 3]], 'o'), decl([[3, 9]])])).toEqual([
        'anchor/flat',
        'flat/flat',
        'flat/ball',
        'anchor/flat',
        'flat/ball',
        '.',
      ]);
    });

    it('a gap between rows of the unit that does not hide either end', () => {
      const items = [row(3), row(4), gap(5, 7), row(7), row(8)];
      expect(render(items, [decl([[3, 9]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/flat', 'flat/flat', 'flat/ball']);
    });

    it('runs through a gap after a thread card or a peek beside it', () => {
      const peek: UnifiedDisplayItem = { type: 'peek', row: 1, key: 'p' } as unknown as UnifiedDisplayItem;
      for (const mid of [card, peek]) {
        const items = [row(0), row(1), mid, gap(2, 5), row(5), row(6)];
        expect(render(items, [decl([[0, 7]])])).toEqual([
          'anchor/flat',
          'flat/flat',
          '.',
          'flat/flat',
          'flat/flat',
          'flat/ball',
        ]);
      }
    });

    it('ends in a ball before a card when the unit end is hidden in the gap after it', () => {
      const items = [row(0), row(1), card, gap(2, 6)];
      expect(render(items, [decl([[0, 6]])])).toEqual(['anchor/flat', 'flat/ball', '.', '.']);
    });

    // Not produced today (cards and peeks always follow a row); this pins the
    // backward chain walk itself.
    it('starts with a cap after a gap with a card between it and the row', () => {
      const items = [gap(0, 5), card, row(5), row(6)];
      expect(render(items, [decl([[3, 7]])])).toEqual(['.', '.', 'cap/flat', 'flat/ball']);
    });

    it('a unit ending on the single row right after the gap', () => {
      const items = [...rowsOf(0, 3), gap(3, 7), row(7)];
      expect(render(items, [decl([[0, 8]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/flat', 'flat/flat', 'flat/ball']);
    });

    it('a chain of gaps followed by exactly one row', () => {
      const items = [row(0), row(1), gap(2, 4), gap(4, 7), row(7)];
      expect(render(items, [decl([[0, 8]])])).toEqual(['anchor/flat', 'flat/flat', 'flat/flat', 'flat/flat', 'flat/ball']);
    });

    it('a multi-segment unit draws segment 0 only; a gap between two segments is not bridged', () => {
      // segment A rows 0..3, segment B rows 8..11, gap 3..8 between them.
      const items = [...rowsOf(0, 3), gap(3, 8), ...rowsOf(8, 11)];
      expect(render(items, [decl([[0, 3], [8, 11]])])).toEqual([
        'anchor/flat',
        'flat/flat',
        'flat/ball',
        '.',
        '.',
        '.',
        '.',
      ]);
    });

    it('segment 0 starting inside a gap keeps its cap; later segments draw nothing', () => {
      // segment 0 rows 2..6 (start hidden in gap 0..4), segment 1 rows 8..10.
      const items = [gap(0, 4), row(4), row(5), gap(6, 8), row(8), row(9)];
      expect(render(items, [decl([[2, 6], [8, 10]])])).toEqual(['.', 'cap/flat', 'flat/ball', '.', '.', '.']);
    });
  });

  describe('units without a checkbox (#1134)', () => {
    it('draws nothing for an unchanged unit, even through a gap', () => {
      expect(render(rowsOf(0, 4), [decl([[0, 4]], 'k', 'unchanged')])).toEqual(['.', '.', '.', '.']);
      const items = [...rowsOf(0, 2), gap(2, 5), ...rowsOf(5, 7)];
      expect(render(items, [decl([[0, 7]], 'k', 'unchanged')])).toEqual(['.', '.', '.', '.', '.']);
    });

    it('still draws a changed unit next to an unchanged one', () => {
      expect(render(rowsOf(0, 6), [decl([[0, 3]], 'u', 'unchanged'), decl([[3, 6]], 'm')])).toEqual([
        '.',
        '.',
        '.',
        'anchor/flat',
        'flat/flat',
        'flat/ball',
      ]);
    });

    it('draws nothing in a read-only diff', () => {
      expect(render(rowsOf(0, 4), [decl([[0, 4]])], true)).toEqual(['.', '.', '.', '.']);
      const items = [...rowsOf(0, 2), gap(2, 5), ...rowsOf(5, 7)];
      expect(render(items, [decl([[0, 7]])], true)).toEqual(['.', '.', '.', '.', '.']);
    });
  });
});
