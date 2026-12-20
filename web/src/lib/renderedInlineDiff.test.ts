// docs/design.md §19 "語単位の差分" (#88): which units are compared.

import { describe, expect, it } from 'vitest';

import type { DiffRow, RenderedBlock, RenderedUnit } from '../api/types';
import { pairCodeUnits, pairUnits, proseDiffCached } from './renderedInlineDiff';

/** `l:r` per row, `-` for a missing side; kinds inferred (both → context). */
function rows(spec: string, modified = new Set<string>()): DiffRow[] {
  return spec.split(' ').map((s) => {
    const [l, r] = s.split(':');
    const left = l === '-' ? null : { number: Number(l), text: '' };
    const right = r === '-' ? null : { number: Number(r), text: '' };
    const kind = left && right ? (modified.has(s) ? 'modified' : 'context') : left ? 'removed' : 'added';
    return { left, right, kind };
  });
}

function block(start: number, end: number, units: [number, number][]): RenderedBlock {
  return {
    type: 'html',
    html: '',
    start_line: start,
    end_line: end,
    units: units.map(([s, e]): RenderedUnit => ({ start_line: s, end_line: e })),
  };
}

describe('pairUnits', () => {
  it('pairs a paragraph with its modified version', () => {
    const d = rows('1:1 2:2', new Set(['2:2']));
    expect(pairUnits(block(1, 2, [[1, 2]]), block(1, 2, [[1, 2]]), d)).toEqual([{ base: 0, head: 0 }]);
  });

  it('allows lines with no counterpart (added / removed lines)', () => {
    // Base paragraph 1-2, head paragraph 1-3 (one line added).
    const d = rows('1:1 2:2 -:3', new Set(['2:2']));
    expect(pairUnits(block(1, 2, [[1, 2]]), block(1, 3, [[1, 3]]), d)).toEqual([{ base: 0, head: 0 }]);
  });

  it('pairs table rows one to one', () => {
    const d = rows('1:1 2:2 3:3', new Set(['3:3']));
    const b = block(1, 3, [[1, 1], [2, 2], [3, 3]]);
    expect(pairUnits(b, b, d)).toEqual([
      { base: 0, head: 0 },
      { base: 1, head: 1 },
      { base: 2, head: 2 },
    ]);
  });

  it('uses own lines only: a list item does not claim its nested items', () => {
    // Base: item 1-3 with child 2-3. Head: item 1 with child 2-3 and grandchild... same shape.
    const b = block(1, 3, [[1, 3], [2, 3]]);
    const d = rows('1:1 2:2 3:3', new Set(['1:1']));
    expect(pairUnits(b, b, d)).toEqual([
      { base: 0, head: 0 },
      { base: 1, head: 1 },
    ]);
  });

  it('does not pair when a base unit maps into two head units', () => {
    // Base unit 1-2 (one paragraph); head splits into 1-1 and 2-2.
    const d = rows('1:1 2:2', new Set(['1:1', '2:2']));
    expect(pairUnits(block(1, 2, [[1, 2]]), block(1, 2, [[1, 1], [2, 2]]), d)).toEqual([]);
  });

  it('does not pair a paragraph split in two by a blank line (a line paired outside the other block)', () => {
    // Base `a\nb` (1-2); head `a` (1-1), blank line 2, `b` (3-3): line 2 pairs with head line 3.
    const d = rows('1:1 2:3', new Set(['2:3']));
    expect(pairUnits(block(1, 2, [[1, 2]]), block(1, 3, [[1, 1], [3, 3]]), d)).toEqual([]);
    // And the other way round.
    expect(pairUnits(block(1, 3, [[1, 1], [3, 3]]), block(1, 2, [[1, 2]]), rows('1:1 3:2', new Set(['3:2'])))).toEqual([]);
  });

  it('pairs through a whitespace row', () => {
    const d: DiffRow[] = [{ left: { number: 1, text: '' }, right: { number: 1, text: '' }, kind: 'whitespace' }];
    expect(pairUnits(block(1, 1, [[1, 1]]), block(1, 1, [[1, 1]]), d)).toEqual([{ base: 0, head: 0 }]);
  });

  it('pairs a parent item whose only change is in its child (its own line is context)', () => {
    // Both: parent item line 1, child item lines 2-2; only the child line changes.
    const b = block(1, 2, [[1, 2], [2, 2]]);
    const d = rows('1:1 2:2', new Set(['2:2']));
    expect(pairUnits(b, b, d)).toEqual([
      { base: 0, head: 0 },
      { base: 1, head: 1 },
    ]);
  });

  it('does not pair when it is not mutual', () => {
    // Base units A(1-1) and B(2-2) both map into head unit 1-2.
    const d = rows('1:1 2:2', new Set(['1:1', '2:2']));
    expect(pairUnits(block(1, 2, [[1, 1], [2, 2]]), block(1, 2, [[1, 2]]), d)).toEqual([]);
  });

  it('does not pair a unit with no paired line (fully replaced)', () => {
    const d = rows('1:- -:1');
    expect(pairUnits(block(1, 1, [[1, 1]]), block(1, 1, [[1, 1]]), d)).toEqual([]);
  });

  it('is empty unless both are html blocks', () => {
    const code: RenderedBlock = { type: 'code', lang: null, text: 'a', start_line: 1, end_line: 3, first_line: 2, units: [{ start_line: 2, end_line: 2 }] };
    const html = block(1, 3, [[1, 3]]);
    const d = rows('1:1 2:2 3:3');
    expect(pairUnits(code, code, d)).toEqual([]);
    expect(pairUnits(html, null, d)).toEqual([]);
    expect(pairUnits(null, html, d)).toEqual([]);
  });
});

describe('proseDiffCached', () => {
  const blank = (t: string) => new Array<string>(t.length).fill('');

  it('returns the same result for the same pair', () => {
    const l = 'the cat sat on the mat';
    const r = 'the dog sat on the mat';
    const a = proseDiffCached(l, r, blank(l), blank(r));
    expect(a).not.toBeNull();
    expect(proseDiffCached(l, r, blank(l), blank(r))).toBe(a);
  });

  it('keys the memo by the format keys too', () => {
    const t = 'see the docs';
    const same = blank(t);
    const other = same.map((k, i) => (i >= 8 ? 'a' : k));
    const none = proseDiffCached(t, t, same, same);
    const some = proseDiffCached(t, t, same, other);
    expect(none).toEqual({ left: [], right: [] });
    expect(some).toEqual({ left: [{ start: 8, end: 12 }], right: [{ start: 8, end: 12 }] });
    expect(proseDiffCached(t, t, same, other)).toBe(some);
    expect(proseDiffCached(t, t, same, same)).toBe(none);
  });
});

function codeBlock(start: number, end: number, lang: string | null = 'ts'): RenderedBlock {
  const units: RenderedUnit[] = [];
  for (let l = start; l <= end; l++) units.push({ start_line: l, end_line: l });
  return { type: 'code', lang, text: '', start_line: start, end_line: end, first_line: start, units };
}

describe('pairCodeUnits', () => {
  it('pairs the lines of modified rows', () => {
    const r = rows('2:2 3:3 4:4', new Set(['3:3']));
    expect(pairCodeUnits(codeBlock(2, 4), codeBlock(2, 4), r)).toEqual([{ base: 1, head: 1 }]);
  });

  it('follows the line numbers when the blocks sit at different lines', () => {
    const r = rows('10:20 11:-', new Set(['10:20']));
    expect(pairCodeUnits(codeBlock(10, 11), codeBlock(20, 22), r)).toEqual([{ base: 0, head: 0 }]);
  });

  it('leaves whitespace, context, removed and added rows alone', () => {
    const r: DiffRow[] = [
      { left: { number: 1, text: '' }, right: { number: 1, text: '' }, kind: 'whitespace' },
      { left: { number: 2, text: '' }, right: { number: 2, text: '' }, kind: 'context' },
      { left: { number: 3, text: '' }, right: null, kind: 'removed' },
      { left: null, right: { number: 3, text: '' }, kind: 'added' },
    ];
    expect(pairCodeUnits(codeBlock(1, 3), codeBlock(1, 3), r)).toEqual([]);
  });

  it('skips a pair whose head line is outside the head block', () => {
    const r = rows('2:9', new Set(['2:9']));
    expect(pairCodeUnits(codeBlock(2, 2), codeBlock(3, 5), r)).toEqual([]);
  });

  it('ignores mermaid and non-code blocks', () => {
    const r = rows('2:2', new Set(['2:2']));
    expect(pairCodeUnits(codeBlock(2, 2, 'mermaid'), codeBlock(2, 2, 'mermaid'), r)).toEqual([]);
    expect(pairCodeUnits(codeBlock(2, 2), block(2, 2, [[2, 2]]), r)).toEqual([]);
    expect(pairCodeUnits(null, codeBlock(2, 2), r)).toEqual([]);
  });
});
