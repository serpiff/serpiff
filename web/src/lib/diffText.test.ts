import { describe, expect, it } from 'vitest';

import type { DiffRow } from '../api/types';
import { addTokensByLineNumber, indexTokensByLineNumber, reconstructSide, type ShikiLine } from './diffText';

function line(number: number, text: string) {
  return { number, text };
}

describe('reconstructSide', () => {
  it('joins one side of rows with newlines, in row order', () => {
    const rows: DiffRow[] = [
      { left: line(1, 'a'), right: line(1, 'a'), kind: 'context' },
      { left: line(2, 'b'), right: null, kind: 'removed' },
      { left: null, right: line(2, 'B'), kind: 'added' },
    ];
    expect(reconstructSide(rows, 'left')).toEqual({ text: 'a\nb', lineNumbers: [1, 2] });
    expect(reconstructSide(rows, 'right')).toEqual({ text: 'a\nB', lineNumbers: [1, 2] });
  });

  it('returns an empty text and no line numbers when a side is absent throughout', () => {
    const rows: DiffRow[] = [{ left: null, right: line(1, 'x'), kind: 'added' }];
    expect(reconstructSide(rows, 'left')).toEqual({ text: '', lineNumbers: [] });
  });

  it('handles an empty row list', () => {
    expect(reconstructSide([], 'left')).toEqual({ text: '', lineNumbers: [] });
  });
});

describe('indexTokensByLineNumber', () => {
  it('zips line numbers with token lines by position', () => {
    const tokenLines: ShikiLine[] = [
      [{ content: 'a' }],
      [{ content: 'b' }],
      [{ content: 'c' }],
    ];
    const map = indexTokensByLineNumber([10, 11, 12], tokenLines);
    expect(map.get(10)).toEqual([{ content: 'a' }]);
    expect(map.get(11)).toEqual([{ content: 'b' }]);
    expect(map.get(12)).toEqual([{ content: 'c' }]);
    expect(map.get(13)).toBeUndefined();
  });

  it('stops at the shorter of the two inputs', () => {
    const map = indexTokensByLineNumber([1, 2, 3], [[{ content: 'only-one' }]]);
    expect(map.size).toBe(1);
    expect(map.get(1)).toEqual([{ content: 'only-one' }]);
  });

  it('is empty for empty inputs', () => {
    expect(indexTokensByLineNumber([], []).size).toBe(0);
  });
});

describe('addTokensByLineNumber', () => {
  const line = (s: string): ShikiLine => [{ content: s }];

  it('adds a partial range at its position, keeping earlier entries and their identity', () => {
    const map = new Map<number, ShikiLine>();
    const lineNumbers = [10, 11, 13, 14];
    const a = line('a');
    const b = line('b');
    addTokensByLineNumber(map, lineNumbers, 0, [a, b]);
    const c = line('c');
    addTokensByLineNumber(map, lineNumbers, 2, [c, line('d')]);
    expect([...map.keys()]).toEqual([10, 11, 13, 14]);
    expect(map.get(10)).toBe(a);
    expect(map.get(13)).toBe(c);
  });

  it('ignores positions past the end of lineNumbers', () => {
    const map = new Map<number, ShikiLine>();
    addTokensByLineNumber(map, [1, 2], 1, [line('x'), line('y')]);
    expect([...map.keys()]).toEqual([2]);
  });

  it('agrees with indexTokensByLineNumber when fed in pieces', () => {
    const lineNumbers = [1, 2, 3, 5, 6];
    const lines = lineNumbers.map((n) => line(`l${n}`));
    const map = new Map<number, ShikiLine>();
    addTokensByLineNumber(map, lineNumbers, 0, lines.slice(0, 2));
    addTokensByLineNumber(map, lineNumbers, 2, lines.slice(2));
    expect(map).toEqual(indexTokensByLineNumber(lineNumbers, lines));
  });
});
