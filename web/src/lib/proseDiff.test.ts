// docs/design.md §19 "語単位の差分" (#88): `inlineDiff.ts`'s prose entry.

import { describe, expect, it } from 'vitest';

import { inlineDiff, proseDiffFormatted, proseSimilarity, PROSE_MAX_LENGTH, type InlineDiff } from './inlineDiff';

/** {@link proseDiffFormatted} with no format on either side (every character has the empty key). */
function prose(l: string, r: string): InlineDiff | null {
  return proseDiffFormatted(l, r, new Array<string>(l.length).fill(''), new Array<string>(r.length).fill(''));
}

const NONE: InlineDiff = { left: [], right: [] };

/** The changed text of each side, for readable expectations. */
function changed(l: string, r: string): { left: string[]; right: string[] } | null {
  const d: InlineDiff | null = prose(l, r);
  if (!d) return null;
  return { left: d.left.map((x) => l.slice(x.start, x.end)), right: d.right.map((x) => r.slice(x.start, x.end)) };
}

describe('proseDiffFormatted with equal format keys', () => {
  it('marks the changed word of a sentence', () => {
    expect(changed('The quick brown fox jumps over the lazy dog', 'The quick red fox jumps over the lazy dog')).toEqual({
      left: ['brown'],
      right: ['red'],
    });
  });

  it('compares Japanese character by character', () => {
    expect(changed('この関数は値を返します。', 'この関数は結果を返します。')).toEqual({ left: ['値'], right: ['結果'] });
  });

  it('has no ranges (but is not null) for a reflow only (whitespace runs match each other, newlines included)', () => {
    expect(prose('one two\nthree four', 'one two three\nfour')).toEqual(NONE);
    expect(prose('a  b\t\tc', 'a b c')).toEqual(NONE);
    expect(prose('a b', ' a b\n')).toEqual(NONE);
  });

  it('has no ranges (but is not null) when the text is the same', () => {
    expect(prose('link text and more', 'link text and more')).toEqual(NONE);
  });

  it('marks a changed word next to a reflow without touching the reflow', () => {
    expect(changed('alpha beta\ngamma delta', 'alpha beta gamma\nepsilon')).toEqual({ left: ['delta'], right: ['epsilon'] });
  });

  it('trims whitespace from both ends of a range and drops whitespace-only ranges', () => {
    const d = prose('foo bar baz qux', 'foo   bar  baz qux quux')!;
    expect(d.left).toEqual([]);
    expect(d.right.map((r) => 'foo   bar  baz qux quux'.slice(r.start, r.end))).toEqual(['quux']);
    for (const r of [...d.left, ...d.right]) expect(r.end).toBeGreaterThan(r.start);
  });

  it('has no indent handling: leading whitespace is just whitespace', () => {
    expect(changed('  alpha beta gamma', 'alpha beta delta')).toEqual({ left: ['gamma'], right: ['delta'] });
  });

  it('is null when a side has no text but whitespace', () => {
    expect(prose('   \n', 'abc')).toBeNull();
    expect(prose('abc', '')).toBeNull();
    expect(prose('', '')).toBeNull();
  });

  it('is null for unrelated text (below the threshold)', () => {
    expect(prose('completely different words here', 'nothing shared at all')).toBeNull();
  });

  it('is symmetric', () => {
    const a = 'The build runs on every push to the main branch.';
    const b = 'The build runs on every pull request to the main branch.';
    expect(proseSimilarity(a, b)).toBe(proseSimilarity(b, a));
    const ab = prose(a, b)!;
    const ba = prose(b, a)!;
    expect(ab.left).toEqual(ba.right);
    expect(ab.right).toEqual(ba.left);
  });

  it('accepts up to 4095 units per side and treats 4096 or more as out of range', () => {
    const base = 'word '.repeat(819); // 4095
    expect(base.length).toBe(4095);
    expect(prose(base, base + 'x')).toBeNull(); // 4096: out of range
    expect(proseSimilarity(base + 'x', base + 'y')).toBe(0);
    expect(PROSE_MAX_LENGTH).toBe(4096);
    const d = prose('word '.repeat(818) + 'foo', 'word '.repeat(818) + 'bar');
    expect(d).not.toBeNull();
    // A side beyond 1024, where the raw path gives up.
    expect(inlineDiff('word '.repeat(818) + 'foo', 'word '.repeat(818) + 'bar')).toBeNull();
  });

  it('is out of range past the LCS cell cap', () => {
    const a = Array.from({ length: 700 }, (_, i) => `a${i}`).join(' ');
    const b = Array.from({ length: 700 }, (_, i) => `b${i}`).join(' ');
    expect(a.length).toBeLessThan(PROSE_MAX_LENGTH);
    expect(proseSimilarity(a, b)).toBe(0);
  });
});

describe('proseSimilarity', () => {
  it('is 1 when neither side has text, 0 when unrelated', () => {
    expect(proseSimilarity(' ', '\n')).toBe(1);
    expect(proseSimilarity('abc', 'xyz')).toBe(0);
  });
});
