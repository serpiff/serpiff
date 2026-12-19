import { describe, expect, it } from 'vitest';

import { refLineHit, refMatchesForLine, withRefMatches } from './refMarks';

const r = (sl: number, sc: number, el: number, ec: number) => ({ start_line: sl, start_character: sc, end_line: el, end_character: ec });

describe('refMatchesForLine', () => {
  const text = 'const 名前 = foo(); // 呼ぶ';
  it('marks the identifier by char columns on a line with Japanese text', () => {
    const start = text.indexOf('foo');
    const m = refMatchesForLine([r(5, start, 5, start + 3)], 5, text);
    expect(m).toEqual([{ start, end: start + 3, current: false, ref: true }]);
    expect(text.slice(m![0].start, m![0].end)).toBe('foo');
  });
  it('is shifted back by astral characters before the identifier', () => {
    const t = '"😀😀" foo';
    const m = refMatchesForLine([r(1, 5, 1, 8)], 1, t)!;
    expect(t.slice(m[0].start, m[0].end)).toBe('foo');
  });
  it('covers the rest of the first line and the start of the last line of a multi-line range', () => {
    expect(refMatchesForLine([r(2, 4, 3, 2)], 2, 'abcdefgh')).toEqual([{ start: 4, end: 8, current: false, ref: true }]);
    expect(refMatchesForLine([r(2, 4, 3, 2)], 3, 'abcdefgh')).toEqual([{ start: 0, end: 2, current: false, ref: true }]);
    expect(refMatchesForLine([r(2, 4, 4, 2)], 3, 'abcdefgh')).toEqual([{ start: 0, end: 8, current: false, ref: true }]);
  });
  it('keeps several ranges of one line, merges overlaps, and has none for other lines', () => {
    expect(refMatchesForLine([r(1, 0, 1, 2), r(1, 5, 1, 7), r(1, 6, 1, 9)], 1, 'abcdefghij')?.map((m) => [m.start, m.end])).toEqual([
      [0, 2],
      [5, 9],
    ]);
    expect(refMatchesForLine([r(1, 0, 1, 2)], 2, 'abc')).toBeUndefined();
  });
  it('refLineHit is true for every line a range touches', () => {
    expect(refLineHit([r(2, 0, 4, 1)], 3)).toBe(true);
    expect(refLineHit([r(2, 0, 4, 1)], 5)).toBe(false);
    expect(refLineHit(undefined, 1)).toBe(false);
  });
});

describe('withRefMatches', () => {
  it('lets a search hit win over an overlapping ref piece', () => {
    const search = [{ start: 2, end: 4, current: true }];
    const refs = [
      { start: 3, end: 6, current: false, ref: true },
      { start: 8, end: 9, current: false, ref: true },
    ];
    expect(withRefMatches(search, refs)).toEqual([...search, refs[1]]);
  });
});
