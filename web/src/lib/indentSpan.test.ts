import { describe, expect, it } from 'vitest';

import type { ShikiLine } from './diffText';
import { clipGlyphs, clipMatches, glyphPieces, indentDiff, leadingWhitespace, splitTokensAt, whitespaceGlyphRuns } from './indentSpan';

describe('leadingWhitespace', () => {
  it('returns only the leading run of spaces/tabs', () => {
    expect(leadingWhitespace('  foo')).toBe('  ');
    expect(leadingWhitespace('\t\tfoo')).toBe('\t\t');
    expect(leadingWhitespace('foo')).toBe('');
    expect(leadingWhitespace('   ')).toBe('   ');
    // A space after non-whitespace content isn't "leading".
    expect(leadingWhitespace('foo  ')).toBe('');
  });
});

describe('indentDiff', () => {
  it('is empty on both sides when neither line is indented', () => {
    expect(indentDiff('foo', 'foo')).toEqual({ commonPrefixLen: 0, leftExtra: '', rightExtra: '' });
  });

  it('reports only the RIGHT side as extra when it adds indentation the left already had as a prefix', () => {
    // e.g. wrapping `  x` one level deeper: `    x`.
    expect(indentDiff('  x', '    x')).toEqual({ commonPrefixLen: 2, leftExtra: '', rightExtra: '  ' });
  });

  it('reports only the LEFT side as extra when it had MORE indentation than the right', () => {
    expect(indentDiff('    x', '  x')).toEqual({ commonPrefixLen: 2, leftExtra: '  ', rightExtra: '' });
  });

  it('has no common prefix when the very first character differs (tab vs space)', () => {
    expect(indentDiff('\tfoo', '    foo')).toEqual({ commonPrefixLen: 0, leftExtra: '\t', rightExtra: '    ' });
  });

  it('never looks past the first non-whitespace character', () => {
    // Both sides have identical bodies but the left has a space earlier in
    // its BODY text (not its indentation) — must not be treated as indent.
    expect(indentDiff('  a b', '  a  b')).toEqual({ commonPrefixLen: 2, leftExtra: '', rightExtra: '' });
  });
});

describe('whitespaceGlyphRuns', () => {
  it('shows leading and trailing whitespace', () => {
    expect(whitespaceGlyphRuns('  a b  ')).toEqual([
      [0, 2],
      [5, 7],
    ]);
  });
  it('does not show a single space between words', () => {
    expect(whitespaceGlyphRuns('a b c')).toEqual([]);
  });
  it('shows a run of two or more spaces mid-line', () => {
    expect(whitespaceGlyphRuns('a  b')).toEqual([[1, 3]]);
  });
  it('shows a lone tab or ideographic space mid-line', () => {
    expect(whitespaceGlyphRuns('a\tb\u3000c')).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });
  it('treats a whitespace-only line as leading, even a single space', () => {
    expect(whitespaceGlyphRuns(' ')).toEqual([[0, 1]]);
    expect(whitespaceGlyphRuns('   ')).toEqual([[0, 3]]);
  });
  it('is empty for empty text and ignores NBSP / zero-width', () => {
    expect(whitespaceGlyphRuns('')).toEqual([]);
    expect(whitespaceGlyphRuns('a\u00a0\u00a0b\u200b\u200bc')).toEqual([]);
  });
  it('treats a trailing CR as the end of the line (CRLF files)', () => {
    expect(whitespaceGlyphRuns('a \r')).toEqual([[1, 2]]);
    expect(whitespaceGlyphRuns('a b\r')).toEqual([]);
  });
  it('shows a lone leading space', () => {
    expect(whitespaceGlyphRuns(' a')).toEqual([[0, 1]]);
  });
  it('counts positions in UTF-16 units after a surrogate pair', () => {
    expect(whitespaceGlyphRuns('😀  x')).toEqual([[2, 4]]);
  });
  it('shows a mixed run of tab and space mid-line whole', () => {
    expect(whitespaceGlyphRuns('a \tb')).toEqual([[1, 3]]);
  });
});

describe('glyphPieces', () => {
  it('groups spaces into one piece and splits at tabs', () => {
    expect(glyphPieces('  \t  x')).toEqual([
      { start: 0, end: 2, kind: 'spaces' },
      { start: 2, end: 3, kind: 'tab' },
      { start: 3, end: 5, kind: 'spaces' },
    ]);
  });
  it('makes one piece per tab and per ideographic space', () => {
    expect(glyphPieces('\t\t\u3000\u3000x')).toEqual([
      { start: 0, end: 1, kind: 'tab' },
      { start: 1, end: 2, kind: 'tab' },
      { start: 2, end: 3, kind: 'ideo' },
      { start: 3, end: 4, kind: 'ideo' },
    ]);
  });
  it('is empty for empty text and a line with no shown whitespace', () => {
    expect(glyphPieces('')).toEqual([]);
    expect(glyphPieces('a b')).toEqual([]);
  });
  it('splits spaces and ideographic spaces by kind', () => {
    expect(glyphPieces('a \u3000 b')).toEqual([
      { start: 1, end: 2, kind: 'spaces' },
      { start: 2, end: 3, kind: 'ideo' },
      { start: 3, end: 4, kind: 'spaces' },
    ]);
  });
  it('gives trailing spaces a piece', () => {
    expect(glyphPieces('a  ')).toEqual([{ start: 1, end: 3, kind: 'spaces' }]);
  });
});

describe('clipGlyphs', () => {
  const pieces = glyphPieces('  \tx  ');
  it('clips and re-bases to the window', () => {
    expect(clipGlyphs(pieces, 1, 3)).toEqual([
      { start: 0, end: 1, kind: 'spaces' },
      { start: 1, end: 2, kind: 'tab' },
    ]);
  });
  it('drops pieces outside the window and passes undefined through', () => {
    expect(clipGlyphs(pieces, 3, 4)).toBeUndefined();
    expect(clipGlyphs(undefined, 0, 5)).toBeUndefined();
  });
});

describe('splitTokensAt', () => {
  const tokens: ShikiLine = [
    { content: '    ', color: undefined },
    { content: 'const', color: '#f00' },
    { content: ' x', color: '#0f0' },
  ];

  it('returns [undefined, undefined] for an untokenized line', () => {
    expect(splitTokensAt(undefined, 2)).toEqual([undefined, undefined]);
  });

  it('cuts cleanly at a token boundary', () => {
    const [before, after] = splitTokensAt(tokens, 4);
    expect(before).toEqual([{ content: '    ', color: undefined }]);
    expect(after).toEqual([
      { content: 'const', color: '#f00' },
      { content: ' x', color: '#0f0' },
    ]);
  });

  it('splits a token that straddles the boundary, keeping its color on both halves', () => {
    const [before, after] = splitTokensAt(tokens, 2);
    expect(before).toEqual([{ content: '  ', color: undefined }]);
    expect(after).toEqual([
      { content: '  ', color: undefined },
      { content: 'const', color: '#f00' },
      { content: ' x', color: '#0f0' },
    ]);
  });

  it('at <= 0 puts everything after', () => {
    expect(splitTokensAt(tokens, 0)).toEqual([[], tokens]);
  });

  it('at past the end puts everything before', () => {
    const [before, after] = splitTokensAt(tokens, 100);
    expect(before).toEqual(tokens);
    expect(after).toEqual([]);
  });
});

describe('clipMatches', () => {
  it('passes through undefined/empty as undefined', () => {
    expect(clipMatches(undefined, 4, 10)).toBeUndefined();
    expect(clipMatches([], 4, 10)).toBeUndefined();
  });

  it('re-bases a match wholly inside the window to the window start', () => {
    expect(clipMatches([{ start: 6, end: 9, current: false }], 4, 20)).toEqual([{ start: 2, end: 5, current: false }]);
  });

  it('drops a match wholly outside the window', () => {
    expect(clipMatches([{ start: 0, end: 3, current: false }], 4, 20)).toBeUndefined();
    expect(clipMatches([{ start: 20, end: 23, current: false }], 4, 20)).toBeUndefined();
  });

  it('clips a match that starts before the window and ends inside it (review b2: split, not dropped)', () => {
    expect(clipMatches([{ start: 1, end: 6, current: false }], 4, 20)).toEqual([{ start: 0, end: 2, current: false }]);
  });

  it('clips a match that starts inside the window and ends after it', () => {
    expect(clipMatches([{ start: 6, end: 25, current: false }], 4, 20)).toEqual([{ start: 2, end: 16, current: false }]);
  });

  it('clips a match that straddles the WHOLE window (starts before, ends after)', () => {
    expect(clipMatches([{ start: 0, end: 25, current: true }], 4, 20)).toEqual([{ start: 0, end: 16, current: true }]);
  });

  it('keeps the original `current` flag on a clipped piece', () => {
    expect(clipMatches([{ start: 1, end: 6, current: true }], 4, 20)).toEqual([{ start: 0, end: 2, current: true }]);
  });

  it('keeps only the matches overlapping the window, dropping the rest, each re-based independently', () => {
    const result = clipMatches(
      [
        { start: 0, end: 2, current: false },
        { start: 5, end: 7, current: true },
        { start: 30, end: 32, current: false },
      ],
      4,
      20,
    );
    expect(result).toEqual([{ start: 1, end: 3, current: true }]);
  });

  it('a match that exactly touches the window boundary (end === rangeStart) is dropped, not a zero-length clip', () => {
    expect(clipMatches([{ start: 0, end: 4, current: false }], 4, 20)).toBeUndefined();
  });
});
