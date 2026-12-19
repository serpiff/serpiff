// Issue #229 (docs/design.md §2 "Unified 表示" "行の並べ方"): the Unified
// re-layout of the display-item list — see `unified.ts`'s own doc for the
// rules under test here.

import { describe, expect, it } from 'vitest';

import type { CheckAnnotation, DiffRow, QuestionThread, RenderedBlock, RenderedRow, RenderedRowStatus, RowKind, Suggestion, LineThread } from '../api/types';
import {
  commentsItemKey,
  computeDisplayItems,
  insertComments,
  insertPeeks,
  type CommentsDisplayItem,
  type DisplayItem,
  type UnifiedDisplayItem,
} from './hunks';
import { applySinceViewed, buildRowDisplayIndex, type SinceViewedUnit } from './sinceViewed';
import {
  commentsSideMarks,
  estimateCommentsHeight,
  isOneLineKind,
  renderedBlocksSame,
  sinceViewedUnifiedMatchShown,
  unifiedGutterTone,
  unifiedLineTone,
  unifiedMatchShown,
  unifiedRangeCell,
  unifiedRenderedFirstSide,
  unifiedRenderedSides,
  unifiedRenderedUnitRef,
  unifiedSideMarks,
  unifiedTailOrder,
  unifyDisplayItems,
  unifyRenderedByUnit,
  unifyRowLines,
} from './unified';

function line(number: number, text = '') {
  return { number, text };
}

/** Builds rows from kinds, numbering each side independently (a `removed`
 * row takes a base number only, an `added` row a head number only). */
function mkRows(kinds: RowKind[]): DiffRow[] {
  let l = 0;
  let r = 0;
  return kinds.map((kind) => {
    const left = kind === 'added' ? null : line(++l);
    const right = kind === 'removed' ? null : line(++r);
    return { left, right, kind };
  });
}

function rowItems(n: number): DisplayItem[] {
  return Array.from({ length: n }, (_, index) => ({ type: 'row', index }));
}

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

/** A compact rendering of the list: `-3`/`+3`/`=3` for a line of row 3,
 * `c3L`/`c3R`/`c3` for a comments item (by `part`), `p3` for a peek. */
function shape(items: UnifiedDisplayItem[]): string[] {
  return items.map((it) => {
    switch (it.type) {
      case 'uline':
        return `${it.side === 'left' ? '-' : it.side === 'right' ? '+' : '='}${it.index}`;
      case 'since-viewed-uline':
        return `sv${it.side === 'left' ? '-' : it.side === 'right' ? '+' : '='}${it.svIndex}`;
      case 'comments':
        return `c${it.index}${it.part === 'left' ? 'L' : it.part === 'right' ? 'R' : ''}`;
      case 'peek':
        return `p${it.row}`;
      case 'gap':
        return `gap${it.start}-${it.end}`;
      default:
        return it.type;
    }
  });
}

describe('unifyDisplayItems — lines', () => {
  it('context and whitespace rows become one both-sided line each, in place', () => {
    const rows = mkRows(['context', 'whitespace', 'context']);
    expect(unifyDisplayItems(rowItems(3), rows)).toEqual([
      { type: 'uline', index: 0, side: 'both' },
      { type: 'uline', index: 1, side: 'both' },
      { type: 'uline', index: 2, side: 'both' },
    ]);
  });

  it('lays a changed run out as every base line, then every head line', () => {
    // context, modified, removed, added, modified, context
    const rows = mkRows(['context', 'modified', 'removed', 'added', 'modified', 'context']);
    expect(shape(unifyDisplayItems(rowItems(6), rows))).toEqual(['=0', '-1', '-2', '-4', '+1', '+3', '+4', '=5']);
  });

  it('a whitespace row splits two changed runs', () => {
    const rows = mkRows(['modified', 'whitespace', 'modified']);
    expect(shape(unifyDisplayItems(rowItems(3), rows))).toEqual(['-0', '+0', '=1', '-2', '+2']);
  });

  it('a gap (or any non-line item) ends a run and passes through unchanged', () => {
    const rows = mkRows(['removed', 'context', 'context', 'added']);
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'gap', start: 1, end: 3 },
      { type: 'row', index: 3 },
    ];
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['-0', 'gap1-3', '+3']);
    expect(out[1]).toBe(items[1]);
  });

  it('a run at the very end of the list is still flushed', () => {
    const rows = mkRows(['context', 'removed', 'added']);
    expect(shape(unifyDisplayItems(rowItems(3), rows))).toEqual(['=0', '-1', '+2']);
  });

  it('an empty list stays empty', () => {
    expect(unifyDisplayItems([], [])).toEqual([]);
  });
});

describe('unifyDisplayItems — comments and peeks', () => {
  it('splits a modified row’s comments into a LEFT half after the - and a RIGHT half after the +', () => {
    const rows = mkRows(['modified', 'modified']);
    const items = insertComments(rowItems(2), new Map([[0, [thread('L', 'left'), thread('R', 'right')]]]), null);
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['-0', 'c0L', '-1', '+0', 'c0R', '+1']);
    const left = out[1] as CommentsDisplayItem;
    const right = out[4] as CommentsDisplayItem;
    expect(left.left.map((t) => t.id)).toEqual(['L']);
    expect(left.right).toEqual([]);
    expect(right.left).toEqual([]);
    expect(right.right.map((t) => t.id)).toEqual(['R']);
  });

  it('drops an empty half rather than producing an empty comments item', () => {
    const rows = mkRows(['modified']);
    const items = insertComments(rowItems(1), new Map([[0, [thread('R', 'right')]]]), null);
    expect(shape(unifyDisplayItems(items, rows))).toEqual(['-0', '+0', 'c0R']);
  });

  it('the NEW-draft editor goes with its own side’s half and keeps the comments:editor key', () => {
    const rows = mkRows(['modified']);
    const items = insertComments(rowItems(1), new Map([[0, [thread('R', 'right')]]]), { row: 0, side: 'left', line: 1 });
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['-0', 'c0L', '+0', 'c0R']);
    const left = out[1] as CommentsDisplayItem;
    const right = out[3] as CommentsDisplayItem;
    expect(left.editor).toEqual({ side: 'left', line: 1 });
    expect(right.editor).toBeNull();
    expect(commentsItemKey(left, true)).toBe('comments:u:editor');
    expect(commentsItemKey(right, true)).toBe('comments:u:0:right');
  });

  it('the two halves of one row never share a virtualizer key', () => {
    const rows = mkRows(['modified']);
    const items = insertComments(rowItems(1), new Map([[0, [thread('L', 'left'), thread('R', 'right')]]]), null);
    const keys = unifyDisplayItems(items, rows)
      .filter((it): it is CommentsDisplayItem => it.type === 'comments')
      .map((it) => commentsItemKey(it, true));
    expect(keys).toEqual(['comments:u:0:left', 'comments:u:0:right']);
  });

  it('keeps a one-sided row’s comments whole, right after its only line', () => {
    const rows = mkRows(['removed', 'added']);
    const items = insertComments(
      rowItems(2),
      new Map([
        [0, [thread('L', 'left')]],
        [1, [thread('R', 'right')]],
      ]),
      null,
    );
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['-0', 'c0', '+1', 'c1']);
    expect(commentsItemKey(out[1] as CommentsDisplayItem, true)).toBe('comments:u:0');
  });

  it('keeps a context row’s comments as one item (LEFT then RIGHT)', () => {
    const rows = mkRows(['context']);
    const items = insertComments(rowItems(1), new Map([[0, [thread('L', 'left'), thread('R', 'right')]]]), null);
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['=0', 'c0']);
    expect(out[1]).toBe(items[1]);
  });

  it('places a peek after the + line (after that half’s comments), or after a one-line row', () => {
    const rows = mkRows(['modified', 'added', 'context']);
    const peeked = insertPeeks(
      rowItems(3),
      new Map([
        [0, 'peek:0'],
        [1, 'peek:1'],
        [2, 'peek:2'],
      ]),
    );
    const items = insertComments(peeked, new Map([[0, [thread('L', 'left'), thread('R', 'right')]]]), null);
    expect(shape(unifyDisplayItems(items, rows))).toEqual(['-0', 'c0L', '+0', 'c0R', 'p0', '+1', 'p1', '=2', 'p2']);
  });
});

describe('unifyDisplayItems — since-viewed rows', () => {
  it('lays a since-viewed unit’s own diff out by the same rule (viewed = base, HEAD = head)', () => {
    // File rows 0..3: context, modified (the unit, rows 1..3), modified, context.
    const rows = mkRows(['context', 'modified', 'modified', 'context']);
    const svRows: DiffRow[] = [
      { left: line(1), right: line(2), kind: 'context' },
      { left: line(2), right: line(3), kind: 'modified' },
      { left: line(3), right: null, kind: 'removed' },
      { left: null, right: line(4), kind: 'added' },
    ];
    const u: SinceViewedUnit = { key: 'f', start: 1, end: 4, extraSegments: [], rows: svRows, baseCommentCount: 0, baseChangedLines: 0 };
    const peeked = insertPeeks(rowItems(4), new Map([[2, 'peek:2']]));
    const replaced = applySinceViewed(peeked, 'a.go', rows, [u]);
    const out = unifyDisplayItems(replaced, rows);
    expect(shape(out)).toEqual(['=0', 'since-viewed-header', 'sv=0', 'sv-1', 'sv-2', 'sv+1', 'p2', 'sv+3']);
    const plus = out.find((it) => it.type === 'since-viewed-uline' && it.side === 'right' && it.svIndex === 1);
    expect(plus).toMatchObject({ path: 'a.go', key: 'f', rowIndex: 2, row: svRows[1] });
  });
});

describe('unifyDisplayItems — since-viewed gaps (Issue #1200)', () => {
  it('passes a gap inside a since-viewed range through unchanged, with its hidden count', () => {
    const kinds: RowKind[] = Array.from({ length: 12 }, (_, i) => (i === 11 ? 'added' : 'context'));
    const rows = mkRows(kinds);
    const svRows: DiffRow[] = rows.map((r) => ({ ...r }));
    const u: SinceViewedUnit = { key: 'f', start: 0, end: 12, extraSegments: [], rows: svRows, baseCommentCount: 0, baseChangedLines: 0 };
    const out = unifyDisplayItems(applySinceViewed(rowItems(12), 'a.go', rows, [u]), rows);
    expect(shape(out)).toEqual(['since-viewed-header', 'gap0-8', 'sv=8', 'sv=9', 'sv=10', 'sv+11']);
    expect(out[1]).toMatchObject({ type: 'gap', hiddenLines: 8 });
  });
});

describe('buildRowDisplayIndex — Unified list', () => {
  it('points a split row at its + (head) line, and a removed row at its - line', () => {
    const rows = mkRows(['context', 'modified', 'removed', 'added', 'context']);
    const out = unifyDisplayItems(rowItems(5), rows);
    // ['=0', '-1', '-2', '+1', '+3', '=4']
    const { rowDisplayIndex } = buildRowDisplayIndex(out, []);
    expect(rowDisplayIndex).toEqual(
      new Map([
        [0, 0],
        [2, 2],
        [1, 3],
        [3, 4],
        [4, 5],
      ]),
    );
  });

  it('indexes where each row first appears and where its - line is (Issue #229 review m1/m2)', () => {
    const rows = mkRows(['context', 'modified', 'removed', 'added', 'context']);
    const out = unifyDisplayItems(rowItems(5), rows);
    // ['=0', '-1', '-2', '+1', '+3', '=4']
    const { firstRowDisplayIndex, baseRowDisplayIndex } = buildRowDisplayIndex(out, []);
    expect(firstRowDisplayIndex).toEqual(
      new Map([
        [0, 0],
        [1, 1],
        [2, 2],
        [3, 4],
        [4, 5],
      ]),
    );
    expect(baseRowDisplayIndex).toEqual(
      new Map([
        [1, 1],
        [2, 2],
      ]),
    );
  });

  it('keeps first = row and no base lines for a Split list', () => {
    const { rowDisplayIndex, firstRowDisplayIndex, baseRowDisplayIndex } = buildRowDisplayIndex(rowItems(3), []);
    expect(firstRowDisplayIndex).toEqual(rowDisplayIndex);
    expect(baseRowDisplayIndex.size).toBe(0);
  });

  it('never lets a - line displace an already-indexed + line of the same row', () => {
    const out: UnifiedDisplayItem[] = [
      { type: 'uline', index: 0, side: 'right' },
      { type: 'uline', index: 0, side: 'left' },
    ];
    expect(buildRowDisplayIndex(out, []).rowDisplayIndex.get(0)).toBe(0);
  });

  it('indexes since-viewed lines by rowIndex, with the unit anchor still on its heading', () => {
    const rows = mkRows(['context', 'modified', 'modified', 'context']);
    const svRows: DiffRow[] = [
      { left: line(1), right: line(2), kind: 'modified' },
      { left: line(2), right: line(3), kind: 'modified' },
    ];
    const u: SinceViewedUnit = { key: 'f', start: 1, end: 3, extraSegments: [], rows: svRows, baseCommentCount: 0, baseChangedLines: 0 };
    const out = unifyDisplayItems(applySinceViewed(rowItems(4), 'a.go', rows, [u]), rows);
    expect(shape(out)).toEqual(['=0', 'since-viewed-header', 'sv-0', 'sv-1', 'sv+0', 'sv+1', '=3']);
    const { rowDisplayIndex, sinceViewedHeaderDisplayIndexByKey } = buildRowDisplayIndex(out, [u]);
    expect(sinceViewedHeaderDisplayIndexByKey.get('f')).toBe(1);
    expect(rowDisplayIndex.get(1)).toBe(1); // The anchor — the heading, not a line.
    expect(rowDisplayIndex.get(2)).toBe(5); // The + line.
    const { firstRowDisplayIndex, baseRowDisplayIndex } = buildRowDisplayIndex(out, [u]);
    expect(firstRowDisplayIndex.get(1)).toBe(1); // Pinned to the heading too.
    expect(firstRowDisplayIndex.get(2)).toBe(3); // Its - line comes first.
    expect(baseRowDisplayIndex.get(2)).toBe(3);
    expect(rowDisplayIndex.get(3)).toBe(6);
  });
});

describe('unifyDisplayItems — whole pipeline', () => {
  it('runs after computeDisplayItems/insertPeeks/insertComments without losing any item', () => {
    const kinds: RowKind[] = [...Array<RowKind>(10).fill('context'), 'modified', 'removed', 'added', ...Array<RowKind>(10).fill('context')];
    const rows = mkRows(kinds);
    const base = computeDisplayItems(rows);
    const items = insertComments(insertPeeks(base, new Map([[10, 'peek:10']])), new Map([[10, [thread('L', 'left')]]]), null);
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['gap0-7', '=7', '=8', '=9', '-10', 'c10L', '-11', '+10', 'p10', '+12', '=13', '=14', '=15', 'gap16-23']);
  });
});

describe('unifyDisplayItems — where a run ends', () => {
  it('does not join changes a hidden range separates', () => {
    const rows = mkRows(['modified', 'modified', 'modified', 'modified']);
    const items = computeDisplayItems(rows, { hidden: [{ start: 1, end: 3 }] });
    expect(shape(unifyDisplayItems(items, rows))).toEqual(['-0', '+0', '-3', '+3']);
  });

  it('does not join file rows with a since-viewed unit’s rows', () => {
    // Head lines: 1, 2, 3, (none), 4.
    const rows = mkRows(['context', 'modified', 'modified', 'removed', 'context']);
    const svRows: DiffRow[] = [
      { left: line(1), right: line(2), kind: 'modified' },
      { left: line(2), right: line(3), kind: 'modified' },
    ];
    const u: SinceViewedUnit = { key: 'f', start: 1, end: 3, extraSegments: [], rows: svRows, baseCommentCount: 0, baseChangedLines: 0 };
    const out = unifyDisplayItems(applySinceViewed(rowItems(5), 'a.go', rows, [u]), rows);
    expect(shape(out)).toEqual(['=0', 'since-viewed-header', 'sv-0', 'sv-1', 'sv+0', 'sv+1', '-3', '=4']);
  });

  it('does not join two since-viewed units’ rows, nor skip over an svIndex', () => {
    const rows = mkRows(['modified', 'modified']);
    const sv = (key: string, svIndex: number): DisplayItem => ({
      type: 'since-viewed-row',
      path: 'a.go',
      key,
      svIndex,
      row: { left: line(1), right: line(1), kind: 'modified' },
      rowIndex: null,
    });
    const out = unifyDisplayItems([sv('a', 0), sv('b', 1), sv('b', 3)], rows);
    expect(shape(out)).toEqual(['sv-0', 'sv+0', 'sv-1', 'sv+1', 'sv-3', 'sv+3']);
  });

  it('cuts a run at a declaration boundary row, and only there', () => {
    const rows = mkRows(['modified', 'modified', 'modified']);
    expect(shape(unifyDisplayItems(rowItems(3), rows))).toEqual(['-0', '-1', '-2', '+0', '+1', '+2']);
    expect(shape(unifyDisplayItems(rowItems(3), rows, new Set([0, 1])))).toEqual(['-0', '+0', '-1', '-2', '+1', '+2']);
  });

  it('a folded item or a since-viewed heading ends a run even between adjacent rows', () => {
    const rows = mkRows(['modified', 'modified', 'modified']);
    const items: DisplayItem[] = [
      { type: 'row', index: 0 },
      { type: 'folded', key: 'x', start: 1, end: 1 },
      { type: 'row', index: 1 },
      { type: 'since-viewed-header', path: 'a.go', key: 'y', baseCommentCount: 0, baseChangedLines: 0 },
      { type: 'row', index: 2 },
    ];
    expect(shape(unifyDisplayItems(items, rows))).toEqual(['-0', '+0', 'folded', '-1', '+1', 'since-viewed-header', '-2', '+2']);
  });
});

describe('unifyDisplayItems — since-viewed comments and keys', () => {
  it('places a modified since-viewed row’s comments right after its sv+ line, as the right part', () => {
    const rows = mkRows(['context', 'modified', 'modified', 'context']);
    const svRows: DiffRow[] = [
      { left: line(1), right: line(2), kind: 'modified' },
      { left: line(2), right: line(3), kind: 'modified' },
    ];
    const u: SinceViewedUnit = { key: 'f', start: 1, end: 3, extraSegments: [], rows: svRows, baseCommentCount: 0, baseChangedLines: 0 };
    const items = insertComments(rowItems(4), new Map([[2, [thread('R', 'right')]]]), null);
    const out = unifyDisplayItems(applySinceViewed(items, 'a.go', rows, [u]), rows);
    expect(shape(out)).toEqual(['=0', 'since-viewed-header', 'sv-0', 'sv-1', 'sv+0', 'sv+1', 'c2R', '=3']);
    expect((out[6] as CommentsDisplayItem).part).toBe('right');
  });

  it('keeps distinct keys when one sv line carries another row’s leftover peek/comments', () => {
    // The unit covers file rows 1..2 (head lines 2, 3), but its own diff
    // only resolves head line 2 — row 2's extras land after sv row 0 too.
    const rows = mkRows(['context', 'modified', 'modified', 'context']);
    const svRows: DiffRow[] = [{ left: line(1), right: line(2), kind: 'modified' }];
    const u: SinceViewedUnit = { key: 'f', start: 1, end: 3, extraSegments: [], rows: svRows, baseCommentCount: 0, baseChangedLines: 0 };
    const peeked = insertPeeks(rowItems(4), new Map([[2, 'peek:2']]));
    const items = insertComments(
      peeked,
      new Map([
        [1, [thread('A', 'right')]],
        [2, [thread('B', 'right')]],
      ]),
      null,
    );
    const out = unifyDisplayItems(applySinceViewed(items, 'a.go', rows, [u]), rows);
    expect(shape(out)).toEqual(['=0', 'since-viewed-header', 'sv-0', 'sv+0', 'c1R', 'c2R', 'p2', '=3']);
    const keys = out.flatMap((it) => (it.type === 'comments' ? [commentsItemKey(it, true)] : it.type === 'peek' ? [it.key] : []));
    expect(keys).toEqual(['comments:u:1:right', 'comments:u:2:right', 'peek:2']);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('unifyDisplayItems — the editor on a one-item row', () => {
  it('keeps a context row’s editor in one unsplit item keyed comments:editor', () => {
    const rows = mkRows(['context']);
    const items = insertComments(rowItems(1), new Map([[0, [thread('L', 'left'), thread('R', 'right')]]]), { row: 0, side: 'right', line: 1 });
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['=0', 'c0']);
    expect(commentsItemKey(out[1] as CommentsDisplayItem, true)).toBe('comments:u:editor');
  });

  it('keeps a removed row’s editor in one unsplit item keyed comments:editor', () => {
    const rows = mkRows(['removed']);
    const items = insertComments(rowItems(1), new Map(), { row: 0, side: 'left', line: 1 });
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['-0', 'c0']);
    expect((out[1] as CommentsDisplayItem).part).toBeUndefined();
    expect(commentsItemKey(out[1] as CommentsDisplayItem, true)).toBe('comments:u:editor');
  });
});

describe('unifyRowLines (a peek body)', () => {
  it('lays a bare row list out by the same run rule', () => {
    const rows = mkRows(['context', 'modified', 'removed', 'added', 'context', 'whitespace']);
    expect(shape(unifyRowLines(rows))).toEqual(['=0', '-1', '-2', '+1', '+3', '=4', '=5']);
  });

  it('returns nothing for no rows', () => {
    expect(unifyRowLines([])).toEqual([]);
  });
});

describe('unifiedMatchShown', () => {
  it('puts a left match on the - line and a right match on the + line', () => {
    expect(unifiedMatchShown('left', 'left')).toBe(true);
    expect(unifiedMatchShown('right', 'left')).toBe(false);
    expect(unifiedMatchShown('right', 'right')).toBe(true);
    expect(unifiedMatchShown('left', 'right')).toBe(false);
  });

  it('puts both and right matches on the one line of a context/whitespace row', () => {
    expect(unifiedMatchShown('both', 'both')).toBe(true);
    expect(unifiedMatchShown('right', 'both')).toBe(true);
    expect(unifiedMatchShown('left', 'both')).toBe(false);
  });
});

describe('unifiedSideMarks', () => {
  it('marks nothing under a - or + line', () => {
    expect(unifiedSideMarks(false, true)).toEqual({ left: undefined, right: undefined });
    expect(unifiedSideMarks(false, false)).toEqual({ left: undefined, right: undefined });
  });

  it('always marks LEFT base, and RIGHT head only next to a LEFT card', () => {
    expect(unifiedSideMarks(true, true)).toEqual({ left: 'base', right: 'head' });
    expect(unifiedSideMarks(true, false)).toEqual({ left: 'base', right: undefined });
  });
});

describe('isOneLineKind', () => {
  it('is true only for the rows drawn as one line', () => {
    expect(isOneLineKind('context')).toBe(true);
    expect(isOneLineKind('whitespace')).toBe(true);
    expect(isOneLineKind('modified')).toBe(false);
    expect(isOneLineKind('added')).toBe(false);
    expect(isOneLineKind('removed')).toBe(false);
    expect(isOneLineKind(undefined)).toBe(false);
  });
});

describe('sinceViewedUnifiedMatchShown (review m4)', () => {
  it('draws nothing on the viewed (base) line', () => {
    expect(sinceViewedUnifiedMatchShown('left', 'left')).toBe(false);
    expect(sinceViewedUnifiedMatchShown('right', 'left')).toBe(false);
  });

  it('draws every right/both match on a head line, whatever its side', () => {
    for (const lineSide of ['right', 'both'] as const) {
      expect(sinceViewedUnifiedMatchShown('right', lineSide)).toBe(true);
      expect(sinceViewedUnifiedMatchShown('both', lineSide)).toBe(true);
      expect(sinceViewedUnifiedMatchShown('left', lineSide)).toBe(false);
    }
  });
});

describe('unifiedRangeCell (review m5)', () => {
  it('tints the base number for a LEFT range on - and context lines', () => {
    expect(unifiedRangeCell('left', 'left', true)).toBe('base');
    expect(unifiedRangeCell('both', 'left', true)).toBe('base');
    expect(unifiedRangeCell('right', 'left', true)).toBeNull();
  });

  it('tints the head number for a RIGHT range on + and context lines', () => {
    expect(unifiedRangeCell('right', 'right', true)).toBe('head');
    expect(unifiedRangeCell('both', 'right', true)).toBe('head');
    expect(unifiedRangeCell('left', 'right', true)).toBeNull();
  });

  it('tints nothing outside a range', () => {
    expect(unifiedRangeCell('both', 'left', false)).toBeNull();
    expect(unifiedRangeCell('both', undefined, true)).toBeNull();
  });
});

describe('unifiedLineTone / unifiedGutterTone', () => {
  it('paints a - line removed and a + line added, whatever the row kind', () => {
    expect(unifiedLineTone('modified', 'left')).toBe('removed');
    expect(unifiedLineTone('modified', 'right')).toBe('added');
    expect(unifiedLineTone('removed', 'left')).toBe('removed');
    expect(unifiedLineTone('added', 'right')).toBe('added');
  });

  it('keeps a one-line row its own kind', () => {
    expect(unifiedLineTone('context', 'both')).toBe('context');
    expect(unifiedLineTone('whitespace', 'both')).toBe('whitespace');
  });

  it('gives the gutter the line colour, plain for context', () => {
    expect(unifiedGutterTone('modified', 'left')).toBe('removed');
    expect(unifiedGutterTone('added', 'right')).toBe('added');
    expect(unifiedGutterTone('whitespace', 'both')).toBe('removed');
    expect(unifiedGutterTone('context', 'both')).toBeNull();
  });
});

describe('commentsSideMarks', () => {
  const t = (id: string, side: 'left' | 'right') => thread(id, side);

  it('marks both sides under a context line with threads on both', () => {
    expect(commentsSideMarks('context', { left: [t('a', 'left')], editor: null })).toEqual({ left: 'base', right: 'head' });
  });

  it('counts a LEFT draft alone as a LEFT card', () => {
    expect(commentsSideMarks('whitespace', { left: [], editor: { side: 'left', line: 3 } })).toEqual({ left: 'base', right: 'head' });
  });

  it('gives a RIGHT card alone no mark (no LEFT card beside it)', () => {
    expect(commentsSideMarks('context', { left: [], editor: { side: 'right', line: 3 } })).toEqual({ left: 'base', right: undefined });
  });

  it('marks nothing under a changed line', () => {
    expect(commentsSideMarks('modified', { left: [t('a', 'left')], editor: null })).toEqual({ left: undefined, right: undefined });
  });
});

describe('unifiedTailOrder (review n1)', () => {
  const threads = [thread('r1', 'right'), thread('l1', 'left'), thread('r2', 'right'), thread('l2', 'left')];
  const names = (out: ReturnType<typeof unifiedTailOrder<LineThread>>) => out.map((e) => (e.kind === 'draft' ? 'draft' : e.thread.id));

  it('puts LEFT cards and a LEFT draft before RIGHT cards', () => {
    expect(names(unifiedTailOrder(threads, 'left'))).toEqual(['l1', 'l2', 'draft', 'r1', 'r2']);
  });

  it('puts a RIGHT draft last', () => {
    expect(names(unifiedTailOrder(threads, 'right'))).toEqual(['l1', 'l2', 'r1', 'r2', 'draft']);
  });

  it('shows no draft when there is none', () => {
    expect(names(unifiedTailOrder(threads, null))).toEqual(['l1', 'l2', 'r1', 'r2']);
  });
});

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

describe('suggestions in a comments item (Issue #347)', () => {
  it('splits a modified row\'s suggestions into the LEFT and RIGHT halves, dropping an empty half', () => {
    const rows = mkRows(['modified']);
    const items = insertComments(rowItems(1), new Map(), null, new Map([[0, [suggestion(1, 'left'), suggestion(2, 'right')]]]));
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['-0', 'c0L', '+0', 'c0R']);
    expect((out[1] as CommentsDisplayItem).leftSuggestions?.map((s) => s.id)).toEqual([1]);
    expect((out[1] as CommentsDisplayItem).rightSuggestions).toEqual([]);
    expect((out[3] as CommentsDisplayItem).rightSuggestions?.map((s) => s.id)).toEqual([2]);

    const rightOnly = insertComments(rowItems(1), new Map(), null, new Map([[0, [suggestion(3, 'right')]]]));
    expect(shape(unifyDisplayItems(rightOnly, rows))).toEqual(['-0', '+0', 'c0R']);
  });

  it('counts suggestions in a side mark and in the height estimate', () => {
    const item = { left: [], right: [], leftSuggestions: [suggestion(1, 'left')], rightSuggestions: [suggestion(2), suggestion(3)], editor: null };
    expect(commentsSideMarks('context', item)).toEqual(commentsSideMarks('context', { left: [thread('x', 'left')], editor: null }));
    expect(estimateCommentsHeight(item, false, 10, 100)).toBe(20);
    expect(estimateCommentsHeight(item, true, 10, 100)).toBe(30);
  });
});

describe('questions in a comments item (Issue #774)', () => {
  const question = (id: number, side: 'left' | 'right'): QuestionThread => ({ id, side }) as unknown as QuestionThread;

  it("splits a modified row's question threads into the LEFT and RIGHT halves, dropping an empty half", () => {
    const rows = mkRows(['modified']);
    const items = insertComments(rowItems(1), new Map(), null, undefined, undefined, new Map([[0, [question(1, 'left'), question(2, 'right')]]]));
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['-0', 'c0L', '+0', 'c0R']);
    expect((out[1] as CommentsDisplayItem).leftQuestions?.map((q) => q.id)).toEqual([1]);
    expect((out[1] as CommentsDisplayItem).rightQuestions).toEqual([]);
    expect((out[3] as CommentsDisplayItem).rightQuestions?.map((q) => q.id)).toEqual([2]);

    const rightOnly = insertComments(rowItems(1), new Map(), null, undefined, undefined, new Map([[0, [question(3, 'right')]]]));
    expect(shape(unifyDisplayItems(rightOnly, rows))).toEqual(['-0', '+0', 'c0R']);
  });

  it('counts question threads in a side mark and in the height estimate', () => {
    const item = { left: [], right: [], leftQuestions: [question(1, 'left')], rightQuestions: [question(2, 'right'), question(3, 'right')], editor: null };
    expect(commentsSideMarks('context', item)).toEqual(commentsSideMarks('context', { left: [thread('x', 'left')], editor: null }));
    expect(estimateCommentsHeight(item, false, 10, 100)).toBe(20);
    expect(estimateCommentsHeight(item, true, 10, 100)).toBe(30);
  });

  it('gives a question card its own, taller height', () => {
    const item = { left: [], right: [], leftQuestions: [question(1, 'left')], rightQuestions: [question(2, 'right'), question(3, 'right')], editor: null };
    expect(estimateCommentsHeight(item, false, 10, 100, 50)).toBe(100);
    expect(estimateCommentsHeight(item, true, 10, 100, 50)).toBe(150);
  });
});

describe('annotations in a comments item (Issue #427)', () => {
  const annotation = (message: string): CheckAnnotation => ({
    check_run_id: 1,
    check_name: 'lint',
    path: 'a.go',
    start_line: 1,
    end_line: 1,
    start_column: null,
    end_column: null,
    level: 'warning',
    title: null,
    message,
    raw_details: null,
  });

  it("sends a modified row's annotations to the RIGHT half only, after the + line", () => {
    const rows = mkRows(['modified']);
    const items = insertComments(rowItems(1), new Map(), null, undefined, new Map([[0, [annotation('a'), annotation('b')]]]));
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['-0', '+0', 'c0R']);
    expect((out[2] as CommentsDisplayItem).annotations?.map((a) => a.message)).toEqual(['a', 'b']);
  });

  it('keeps a left thread in its own half while the annotations ride with the right one', () => {
    const rows = mkRows(['modified']);
    const items = insertComments(rowItems(1), new Map([[0, [thread('t', 'left')]]]), null, undefined, new Map([[0, [annotation('a')]]]));
    const out = unifyDisplayItems(items, rows);
    expect(shape(out)).toEqual(['-0', 'c0L', '+0', 'c0R']);
    expect((out[1] as CommentsDisplayItem).annotations).toEqual([]);
    expect((out[3] as CommentsDisplayItem).annotations).toHaveLength(1);
  });

  it('counts annotations in the height estimate (RIGHT side)', () => {
    const item = { left: [], right: [], annotations: [annotation('a'), annotation('b')], editor: null };
    expect(estimateCommentsHeight(item, false, 10, 100)).toBe(20);
    expect(estimateCommentsHeight(item, true, 10, 100)).toBe(20);
    expect(estimateCommentsHeight({ ...item, left: [thread('x', 'left')] }, true, 10, 100)).toBe(30);
  });
});

describe('estimateCommentsHeight', () => {
  const item = { left: [thread('a', 'left')], right: [thread('b', 'right'), thread('c', 'right')], editor: { side: 'left' as const, line: 1 } };

  it('takes the taller side in Split', () => {
    // left 10 + 100 = 110, right 20.
    expect(estimateCommentsHeight(item, false, 10, 100)).toBe(110);
  });

  it('adds both sides in Unified', () => {
    expect(estimateCommentsHeight(item, true, 10, 100)).toBe(130);
  });
});


describe('rendered diff in one column (#230)', () => {
  function units(n: number, from = 1) {
    return Array.from({ length: n }, (_, i) => ({ start_line: from + i, end_line: from + i }));
  }
  function html(body: string, n = 1, from = 1): RenderedBlock {
    return { type: 'html', html: body, start_line: from, end_line: from + n - 1, units: units(n, from) };
  }
  function code(text: string, from = 1, lang: string | null = null): RenderedBlock {
    const n = text.split('\n').length;
    return { type: 'code', lang, text, start_line: from, end_line: from + n + 1, first_line: from + 1, units: units(n, from + 1) };
  }
  function rrow(status: RenderedRowStatus, base: RenderedBlock | null, head: RenderedBlock | null): RenderedRow {
    return { base, head, status, added: 0, removed: 0 };
  }
  const p = (line: number, text: string) => html(`<p data-sourcepos="${line}:1-${line}:${text.length}">${text}</p>`, 1, line);

  describe('renderedBlocksSame', () => {
    it('treats the same block at another line as the same', () => {
      expect(renderedBlocksSame(p(3, 'hello'), p(7, 'hello'))).toBe(true);
      expect(renderedBlocksSame(code('a\nb', 1), code('a\nb', 9))).toBe(true);
    });

    it('tells apart a table a blank line split (unit count differs)', () => {
      const table = (from: number, rows: number) =>
        html(`<table data-sourcepos="${from}:1-${from + rows}:5"><tr><td>x</td></tr></table>`, rows, from);
      expect(renderedBlocksSame(table(1, 3), table(1, 2))).toBe(false);
    });

    it('tells apart a paragraph a blank line split (a\\nb → a\\n\\nb)', () => {
      const base = html('<p data-sourcepos="1:1-2:1">a\nb</p>');
      const head = html('<p data-sourcepos="1:1-1:1">a</p>');
      expect(renderedBlocksSame(base, head)).toBe(false);
    });

    it('tells apart a reference link whose definition was removed', () => {
      const base = html('<p data-sourcepos="1:1-1:3"><a href="https://example.com" data-sourcepos="1:1-1:3">x</a></p>');
      const head = html('<p data-sourcepos="1:1-1:3">[x]</p>');
      expect(renderedBlocksSame(base, head)).toBe(false);
    });

    it('never calls a block with an in-repo relative image the same (resolved per side)', () => {
      const img = (line: number) =>
        html(`<p data-sourcepos="${line}:1-${line}:9"><img src="https://repo.serpiff.invalid/a.png" alt="a"></p>`, 1, line);
      expect(renderedBlocksSame(img(1), img(4))).toBe(false);
      const srcset = (line: number) =>
        html(`<p data-sourcepos="${line}:1-${line}:9"><picture><source srcset="https://repo.serpiff.invalid/a.png 2x"><img src="https://x.test/a.png"></picture></p>`, 1, line);
      expect(renderedBlocksSame(srcset(1), srcset(4))).toBe(false);
      // A remote image is the same on both sides.
      const remote = (line: number) => html(`<p data-sourcepos="${line}:1-${line}:9"><img src="https://x.test/a.png"></p>`, 1, line);
      expect(renderedBlocksSame(remote(1), remote(4))).toBe(true);
    });

    it('tells apart blocks whose HTML matches but whose unit counts differ', () => {
      const body = '<ul><li>a</li><li>b</li></ul>';
      expect(renderedBlocksSame(html(body, 2), html(body, 1))).toBe(false);
    });

    it('tells apart different types, code text and code language', () => {
      expect(renderedBlocksSame(p(1, 'a'), code('a'))).toBe(false);
      expect(renderedBlocksSame(code('a'), code('b'))).toBe(false);
      expect(renderedBlocksSame(code('a', 1, 'go'), code('a', 1, 'rust'))).toBe(false);
    });
  });

  const rows: RenderedRow[] = [
    rrow('unchanged', html('<ul><li data-sourcepos="1:1-1:3">a</li><li data-sourcepos="2:1-2:3">b</li></ul>', 2, 1), html('<ul><li data-sourcepos="4:1-4:3">a</li><li data-sourcepos="5:1-5:3">b</li></ul>', 2, 4)),
    rrow('modified', p(3, 'old'), p(6, 'new')),
    rrow('added', null, p(8, 'added')),
    rrow('removed', p(5, 'gone'), null),
    // An unchanged pair whose blocks have different unit counts. Since #249
    // `pair_blocks` no longer returns a split paragraph like this, but a
    // pair that is `unchanged` yet not really the same is still drawn as two
    // blocks: this is synthetic data for that rule.
    rrow('unchanged', html('<p data-sourcepos="7:1-8:1">a\nb</p>', 2, 7), html('<p data-sourcepos="10:1-10:1">a</p>', 1, 10)),
  ];

  it('draws an unchanged pair with the same HTML but other unit counts as two blocks, base first', () => {
    const body = '<ul><li>a</li><li>b</li></ul>';
    const row = rrow('unchanged', html(body, 2), html(body, 1));
    expect(unifiedRenderedSides(row)).toEqual({ base: true, head: true });
    expect(unifiedRenderedFirstSide(row)).toBe('left');
  });

  it('draws a really-same unchanged row once (head), every other row block by block', () => {
    expect(rows.map(unifiedRenderedSides)).toEqual([
      { base: false, head: true },
      { base: true, head: true },
      { base: false, head: true },
      { base: true, head: false },
      { base: true, head: true },
    ]);
    expect(rows.map(unifiedRenderedFirstSide)).toEqual(['right', 'left', 'right', 'left', 'left']);
  });

  it('moves a unit of a drawn-once row\'s base block onto the same head unit, and nothing else', () => {
    expect(unifiedRenderedUnitRef({ rowIndex: 0, side: 'left', unitIndex: 1 }, rows, [])).toEqual({ rowIndex: 0, side: 'right', unitIndex: 1 });
    // A differing unchanged pair keeps its base block, and so its units.
    expect(unifiedRenderedUnitRef({ rowIndex: 4, side: 'left', unitIndex: 1 }, rows, [])).toEqual({ rowIndex: 4, side: 'left', unitIndex: 1 });
    expect(unifiedRenderedUnitRef({ rowIndex: 1, side: 'left', unitIndex: 0 }, rows, [])).toEqual({ rowIndex: 1, side: 'left', unitIndex: 0 });
    expect(unifiedRenderedUnitRef({ rowIndex: 3, side: 'left', unitIndex: 0 }, rows, [])).toEqual({ rowIndex: 3, side: 'left', unitIndex: 0 });
    expect(unifiedRenderedUnitRef({ rowIndex: 0, side: 'right', unitIndex: 0 }, rows, [])).toEqual({ rowIndex: 0, side: 'right', unitIndex: 0 });
    // Out of range (stale) — left alone.
    expect(unifiedRenderedUnitRef({ rowIndex: 9, side: 'left', unitIndex: 0 }, rows, [])).toEqual({ rowIndex: 9, side: 'left', unitIndex: 0 });
  });

  it('joins a drawn-once row\'s base-unit threads into the head unit, LEFT first', () => {
    const t = (id: string, side: 'left' | 'right') => ({ id, side });
    const byUnit = new Map([
      ['0:right:1', [t('r1', 'right')]],
      ['0:left:1', [t('l1', 'left'), t('l2', 'left')]],
      ['1:left:0', [t('m1', 'left')]],
      ['1:right:0', [t('m2', 'right')]],
      ['4:left:1', [t('d1', 'left')]],
    ]);
    const out = unifyRenderedByUnit(byUnit, rows, []);
    expect([...out.keys()]).toEqual(['0:right:1', '1:left:0', '1:right:0', '4:left:1']);
    expect(out.get('0:right:1')!.map((x) => x.id)).toEqual(['l1', 'l2', 'r1']);
    expect(out.get('1:left:0')!.map((x) => x.id)).toEqual(['m1']);
    expect(out.get('1:right:0')!.map((x) => x.id)).toEqual(['m2']);
    expect(out.get('4:left:1')!.map((x) => x.id)).toEqual(['d1']);
  });
});
