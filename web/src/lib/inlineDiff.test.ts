import { describe, expect, it } from 'vitest';

import { INLINE_MAX_LCS_CELLS, INLINE_MAX_LINE_LENGTH, inlineDiff, inlineSimilarity, proseDiffFormatted, type InlineRange } from './inlineDiff';

/** The changed substrings, for readable assertions. */
function pieces(text: string, ranges: { start: number; end: number }[]): string[] {
  return ranges.map((r) => text.slice(r.start, r.end));
}

describe('inlineDiff ranges', () => {
  it('marks a replaced word on both sides', () => {
    const l = 'const total = price * count;';
    const r = 'const total = cost * count;';
    const d = inlineDiff(l, r)!;
    expect(pieces(l, d.left)).toEqual(['price']);
    expect(pieces(r, d.right)).toEqual(['cost']);
  });

  it('marks an insertion only on the side that has it', () => {
    const l = 'foo(a, b)';
    const r = 'foo(a, b, c)';
    const d = inlineDiff(l, r)!;
    expect(d.left).toEqual([]);
    expect(pieces(r, d.right)).toEqual([', c']);
  });

  it('keeps words together and punctuation one character at a time', () => {
    const d = inlineDiff('a.b(c)', 'a.bb(c)')!;
    expect(pieces('a.b(c)', d.left)).toEqual(['b']);
    expect(pieces('a.bb(c)', d.right)).toEqual(['bb']);
  });

  it('joins changed ranges separated by whitespace only', () => {
    const l = 'let x = foo bar baz;';
    const r = 'let x = one two baz;';
    const d = inlineDiff(l, r)!;
    expect(pieces(l, d.left)).toEqual(['foo bar']);
    expect(pieces(r, d.right)).toEqual(['one two']);
  });

  it('does not join ranges separated by a kept word', () => {
    const l = 'a KEEP b';
    const r = 'x KEEP y';
    const d = inlineDiff(l, r)!;
    expect(pieces(l, d.left)).toEqual(['a', 'b']);
    expect(pieces(r, d.right)).toEqual(['x', 'y']);
  });

  it('treats each CJK character as its own token', () => {
    const l = 'これは日本語の文章です';
    const r = 'これは英語の文章です';
    const d = inlineDiff(l, r)!;
    expect(pieces(l, d.left)).toEqual(['日本']);
    expect(pieces(r, d.right)).toEqual(['英']);
  });

  it('counts a surrogate pair as one character and reports UTF-16 offsets', () => {
    const l = 'say 😀 now';
    const r = 'say 🎉 now';
    const d = inlineDiff(l, r)!;
    expect(d.left).toEqual([{ start: 4, end: 6 }]);
    expect(d.right).toEqual([{ start: 4, end: 6 }]);
  });

  it('reports the leading-indent remainder like the whitespace row does', () => {
    const d = inlineDiff('  foo()', '    foo()')!;
    expect(d.left).toEqual([]);
    expect(d.right).toEqual([{ start: 2, end: 4 }]);
  });

  it('merges the indent remainder with an adjacent changed word', () => {
    const d = inlineDiff('  foo bar', '    baz bar')!;
    expect(d.left).toEqual([{ start: 2, end: 5 }]);
    expect(d.right).toEqual([{ start: 2, end: 7 }]);
  });

  it('includes trailing whitespace in the changed range', () => {
    const d = inlineDiff('foo bar', 'foo bar  ')!;
    expect(d.left).toEqual([]);
    expect(d.right).toEqual([{ start: 7, end: 9 }]);
  });
});

describe('inlineSimilarity', () => {
  it('is 1 for identical bodies, ignoring leading indentation', () => {
    expect(inlineSimilarity('foo(bar)', 'foo(bar)')).toBe(1);
    expect(inlineSimilarity('foo(bar)', '        foo(bar)')).toBe(1);
  });

  it('is 1 when neither side has anything but whitespace', () => {
    expect(inlineSimilarity('', '  ')).toBe(1);
  });

  it('is 0 for unrelated lines', () => {
    expect(inlineSimilarity('alpha', 'omega')).toBe(0);
  });

  it('measures a word replacement over the longer side', () => {
    // left  "abc = 12;" non-space: abc,=,12,; = 3+1+2+1 = 7
    // right "abc = 3;"  non-space: abc,=,3,;  = 3+1+1+1 = 6; kept 3+1+1 = 5
    expect(inlineSimilarity('abc = 12;', 'abc = 3;')).toBeCloseTo(5 / 7);
  });

  it('for an insertion only, is the shorter over the longer', () => {
    // "foo(a)" -> "foo(a, bcd)": non-space 6 vs 10; all 6 kept.
    expect(inlineSimilarity('foo(a)', 'foo(a, bcd)')).toBeCloseTo(6 / 10);
  });

  it('does not count whitespace tokens on either side', () => {
    expect(inlineSimilarity('a b', 'a     b')).toBe(1);
  });

  it('works per Japanese character', () => {
    // 5 chars vs 4 chars, 4 shared.
    expect(inlineSimilarity('日本語の文', '日本の文')).toBeCloseTo(4 / 5);
  });

  it('counts a surrogate pair as two UTF-16 units', () => {
    // right = "😀" (2 units), left = "😀x" (3 units); kept 2 / 3.
    expect(inlineSimilarity('😀x', '😀')).toBeCloseTo(2 / 3);
  });
});

describe('inlineDiff thresholds', () => {
  it('paints at exactly 0.5', () => {
    // kept "xx" and "." = 3 of 6 non-space characters.
    expect(inlineSimilarity('xx.yy!', 'xx.zz?')).toBe(0.5);
    expect(inlineDiff('xx.yy!', 'xx.zz?')).not.toBeNull();
  });

  it('does not paint just under 0.5', () => {
    // kept xx . = 3 of 7.
    expect(inlineSimilarity('xx.yyy!', 'xx.zzz?')).toBeCloseTo(3 / 7);
    expect(inlineDiff('xx.yyy!', 'xx.zzz?')).toBeNull();
  });

  it('does not paint unrelated lines', () => {
    expect(inlineDiff('completely different', 'nothing alike here')).toBeNull();
  });

  it('does not paint when either side is 1024 units or longer', () => {
    const long = 'a '.repeat(INLINE_MAX_LINE_LENGTH / 2); // exactly 1024
    expect(long.length).toBe(INLINE_MAX_LINE_LENGTH);
    expect(inlineDiff(long, long + 'b')).toBeNull();
    expect(inlineDiff('a b', long)).toBeNull();
    const shorter = long.slice(0, INLINE_MAX_LINE_LENGTH - 2);
    expect(inlineDiff(shorter, shorter + 'b')).not.toBeNull(); // 1023 units
  });
});

/** Deterministic pseudo-random lines over a small alphabet that exercises every
 * token class (words, symbols, spaces, tabs, CJK, surrogate pairs, marks). */
function sampleLines(count: number): string[] {
  const alphabet = ['a', 'b', 'foo', 'bar', '_', '.', '(', ')', ' ', '  ', '\t', '日', '本', 'カ', '😀', 'é', '\u0301', '１', ';'];
  let seed = 12345;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    const len = next() % 10;
    let line = '';
    for (let j = 0; j < len; j++) line += alphabet[next() % alphabet.length];
    lines.push(line);
  }
  return lines;
}

function checkRanges(text: string, ranges: InlineRange[]) {
  let prevEnd = -1;
  for (const r of ranges) {
    expect(r.start).toBeGreaterThanOrEqual(0);
    expect(r.end).toBeLessThanOrEqual(text.length);
    expect(r.start).toBeLessThan(r.end);
    expect(r.start).toBeGreaterThan(prevEnd); // sorted, not overlapping (and not touching)
    prevEnd = r.end;
    for (const at of [r.start, r.end]) {
      const hi = text.charCodeAt(at - 1);
      const lo = text.charCodeAt(at);
      // never between the halves of a surrogate pair
      expect(hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff).toBe(false);
    }
  }
}

describe('symmetry and invariants', () => {
  it('gives the same similarity from either side', () => {
    expect(inlineSimilarity('x.yyyy', 'yyyy.x')).toBeCloseTo(4 / 6);
    expect(inlineSimilarity('yyyy.x', 'x.yyyy')).toBeCloseTo(4 / 6);
    const a = 'min(width, height)';
    const b = 'min(height, width)';
    expect(inlineSimilarity(a, b)).toBe(inlineSimilarity(b, a));
    // "height" (6 characters) wins over the 5 symbols the other match keeps.
    expect(inlineSimilarity(a, b)).toBeGreaterThanOrEqual(0.5);
    expect(inlineDiff(a, b)).not.toBeNull();
  });

  it('is symmetric over many pairs', () => {
    const lines = sampleLines(60);
    for (const l of lines) {
      for (const r of lines) expect(inlineSimilarity(l, r)).toBe(inlineSimilarity(r, l));
    }
  });

  it('returns well-formed ranges for many pairs', () => {
    const lines = sampleLines(60);
    for (const l of lines) {
      for (const r of lines) {
        const d = inlineDiff(l, r);
        if (!d) continue;
        checkRanges(l, d.left);
        checkRanges(r, d.right);
      }
    }
  });
});

describe('edge cases', () => {
  it('joins ranges separated by tabs only', () => {
    const l = 'a\t\tb KEEP';
    const r = 'x\t\ty KEEP';
    const d = inlineDiff(l, r)!;
    expect(pieces(l, d.left)).toEqual(['a\t\tb']);
    expect(pieces(r, d.right)).toEqual(['x\t\ty']);
  });

  it('handles an empty or whitespace-only side', () => {
    expect(inlineSimilarity('', '  ')).toBe(1);
    expect(inlineSimilarity('', 'abc')).toBe(0);
    expect(inlineDiff('', 'abc')).toBeNull();
    expect(inlineDiff('', '')).toEqual({ left: [], right: [] });
    expect(inlineDiff('', '  ')).toEqual({ left: [], right: [{ start: 0, end: 2 }] });
  });

  it('does not paint when only the left side is 1024 units or longer', () => {
    const long = 'a'.repeat(INLINE_MAX_LINE_LENGTH);
    expect(inlineDiff(long, 'a')).toBeNull();
    expect(inlineDiff('a', long)).toBeNull();
  });

  it('does not paint when the token-count product exceeds the cap', () => {
    expect(INLINE_MAX_LCS_CELLS).toBe(250_000);
    // "!" + 498 dots + "?" is 500 tokens (each "." is its own token); with
    // the ends swapped nothing matches at the head or tail, so the LCS table
    // is 500 x 500 = 250,000 cells: exactly the cap, still compared.
    const dots = '.'.repeat(498);
    const at = inlineDiff('!' + dots + '?', '?' + dots + '!');
    expect(at).not.toBeNull();
    // 500 x 501 = 250,500 cells: over the cap, not similar (0) and no paint,
    // even though almost every character is shared.
    const over = '?' + '.'.repeat(499) + '!'; // 501 tokens
    expect(inlineSimilarity('!' + dots + '?', over)).toBe(0);
    expect(inlineDiff('!' + dots + '?', over)).toBeNull();
    expect(inlineSimilarity(over, '!' + dots + '?')).toBe(0);
    // Within range the same shape is similar.
    expect(inlineSimilarity('!' + dots + '?', '?' + dots + '!')).toBeGreaterThan(0.9);
  });

  it('treats a pair out of range as not similar', () => {
    const long = 'a'.repeat(INLINE_MAX_LINE_LENGTH);
    expect(inlineSimilarity(long, long)).toBe(0);
    expect(inlineSimilarity('a', long)).toBe(0);
  });

  it('keeps combining marks in their word', () => {
    // NFD "é" (e + U+0301) is one word with the letters around it.
    const l = 'cafe\u0301 au lait';
    const r = 'cafe au lait';
    const d = inlineDiff(l, r)!;
    expect(pieces(l, d.left)).toEqual(['cafe\u0301']);
    expect(pieces(r, d.right)).toEqual(['cafe']);
    // A mark after a CJK character stays with it; a leading mark starts a word.
    expect(inlineSimilarity('か\u3099き', 'かき')).toBeCloseTo(1 / 3);
    expect(inlineSimilarity('\u0301abc', '\u0301abd')).toBe(0);
  });

  it('splits half-width katakana per character and joins full-width digits', () => {
    const l = 'ｱｲｳｴｵ xyz １２３';
    const r = 'ｱｲｳｴｶ xyz １２４';
    const d = inlineDiff(l, r)!;
    expect(pieces(l, d.left)).toEqual(['ｵ', '１２３']);
    expect(pieces(r, d.right)).toEqual(['ｶ', '１２４']);
  });
});

describe('proseDiffFormatted (#302)', () => {
  const keys = (text: string, f: (i: number) => string = () => '') => Array.from({ length: text.length }, (_, i) => f(i));

  it('is empty when text and format are the same', () => {
    const t = 'the cat sat on the mat';
    expect(proseDiffFormatted(t, t, keys(t), keys(t))).toEqual({ left: [], right: [] });
  });

  it('is empty when only whitespace differs', () => {
    const l = 'the cat\nsat';
    const r = 'the  cat sat';
    expect(proseDiffFormatted(l, r, keys(l), keys(r))).toEqual({ left: [], right: [] });
  });

  it('marks only the word whose format differs', () => {
    const t = 'see the docs now';
    const d = proseDiffFormatted(t, t, keys(t), keys(t, (i) => (i >= 8 && i < 12 ? 'link' : '')))!;
    expect(pieces(t, d.left)).toEqual(['docs']);
    expect(pieces(t, d.right)).toEqual(['docs']);
  });

  it('marks both a changed word and a differently formatted other word', () => {
    const l = 'the cat sat on the mat';
    const r = 'the dog sat on the mat';
    const d = proseDiffFormatted(l, r, keys(l), keys(r, (i) => (i >= 19 ? 'b' : '')))!;
    expect(pieces(l, d.left)).toEqual(['cat', 'mat']);
    expect(pieces(r, d.right)).toEqual(['dog', 'mat']);
  });

  it('marks the whole text when a whole-paragraph key differs', () => {
    const t = 'link text here';
    const d = proseDiffFormatted(t, t, keys(t, () => 'a'), keys(t, () => 'b'))!;
    expect(d).toEqual({ left: [{ start: 0, end: t.length }], right: [{ start: 0, end: t.length }] });
  });

  it('is null for a pair that is not similar', () => {
    const l = 'alpha beta gamma';
    const r = 'one two three four';
    expect(proseDiffFormatted(l, r, keys(l), keys(r))).toBeNull();
  });

  it('is null when a side has only whitespace', () => {
    expect(proseDiffFormatted('  ', 'a b', keys('  '), keys('a b'))).toBeNull();
    expect(proseDiffFormatted(' ', '\n', keys(' '), keys('\n'))).toBeNull();
  });

  it('marks both units of an image character whose key differs', () => {
    const img = String.fromCodePoint(0xf0000);
    const l = `see ${img} here`;
    const r = `see ${img} here`;
    const d = proseDiffFormatted(l, r, keys(l, (i) => (i === 4 || i === 5 ? 'x' : '')), keys(r, (i) => (i === 4 || i === 5 ? 'y' : '')))!;
    expect(d.left).toEqual([{ start: 4, end: 6 }]);
    expect(d.right).toEqual([{ start: 4, end: 6 }]);
  });

  it('finds the format difference when the words sit at different offsets', () => {
    const l = 'see docs';
    const r = 'please see docs';
    const d = proseDiffFormatted(l, r, keys(l), keys(r, (i) => (i >= 11 ? 'link' : '')))!;
    expect(d.left).toEqual([{ start: 4, end: 8 }]);
    // `please` has no counterpart; `see` between it and `docs` is unchanged.
    expect(d.right).toEqual([{ start: 0, end: 6 }, { start: 11, end: 15 }]);
  });

  it('ignores a format difference on whitespace only', () => {
    const t = 'see the docs';
    const d = proseDiffFormatted(t, t, keys(t), keys(t, (i) => (i === 3 ? 'x' : '')))!;
    expect(d).toEqual({ left: [], right: [] });
  });

  it('joins a link range that spans whitespace into one', () => {
    const t = 'go to the docs page now';
    const d = proseDiffFormatted(t, t, keys(t), keys(t, (i) => (i >= 6 && i < 19 ? 'link' : '')))!;
    expect(pieces(t, d.left)).toEqual(['the docs page']);
    expect(pieces(t, d.right)).toEqual(['the docs page']);
  });

  it('joins a format range with an adjacent unmatched word', () => {
    const l = 'one two three four five';
    const r = 'one 2 three four five';
    const d = proseDiffFormatted(l, r, keys(l), keys(r, (i) => (i >= 6 && i < 11 ? 'b' : '')))!;
    expect(pieces(l, d.left)).toEqual(['two three']);
    expect(pieces(r, d.right)).toEqual(['2 three']);
  });

  it('is null for a text of 4096 units or more', () => {
    const t = 'a '.repeat(2048);
    expect(proseDiffFormatted(t, t, keys(t), keys(t))).toBeNull();
  });
});
