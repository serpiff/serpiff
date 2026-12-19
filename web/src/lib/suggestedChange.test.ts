import { describe, expect, it } from 'vitest';

import type { DiffRow } from '../api/types';
import { buildSuggestionInsert, suggestableLines, suggestionContext, suggestionLines, suggestionOriginal } from './suggestedChange';

/** Context rows `l1..l5` on both sides, then `r6` replaced by `n6` (left 6 /
 * right 6), then a row only on the right (`n7`, right 7) and one only on the
 * left (`o7`, left 7). */
const rows: DiffRow[] = [
  ...[1, 2, 3, 4, 5].map((n) => ({
    left: { number: n, text: `l${n}` },
    right: { number: n, text: `l${n}` },
    kind: 'context' as const,
  })),
  { left: { number: 6, text: 'old6' }, right: { number: 6, text: 'new6' }, kind: 'modified' },
  { left: null, right: { number: 7, text: 'new7' }, kind: 'added' },
  { left: { number: 7, text: 'old7' }, right: null, kind: 'removed' },
];

const pos = (over: Partial<Parameters<typeof suggestionOriginal>[1]>) => ({
  side: 'right' as const,
  line: 3,
  start_line: null,
  outdated: false,
  ...over,
});

describe('suggestionOriginal', () => {
  it('reads one right-side line', () => {
    expect(suggestionOriginal(rows, pos({ line: 6 }))).toEqual({ startLine: 6, lines: ['new6'] });
  });

  it('reads a range from start_line to line', () => {
    expect(suggestionOriginal(rows, pos({ start_line: 2, line: 4 }))).toEqual({
      startLine: 2,
      lines: ['l2', 'l3', 'l4'],
    });
  });

  it('reads the left side for a left thread', () => {
    expect(suggestionOriginal(rows, pos({ side: 'left', start_line: 6, line: 7 }))).toEqual({
      startLine: 6,
      lines: ['old6', 'old7'],
    });
  });

  it('is null when outdated or without a line', () => {
    expect(suggestionOriginal(rows, pos({ outdated: true }))).toBeNull();
    expect(suggestionOriginal(rows, pos({ line: null }))).toBeNull();
  });

  it('is null when any line of the range is missing', () => {
    expect(suggestionOriginal(rows, pos({ start_line: 5, line: 9 }))).toBeNull();
    expect(suggestionOriginal(rows, pos({ line: 99 }))).toBeNull();
  });

  it('does not rely on row order', () => {
    expect(suggestionOriginal([...rows].reverse(), pos({ start_line: 2, line: 3 }))).toEqual({
      startLine: 2,
      lines: ['l2', 'l3'],
    });
  });
});

describe('suggestionLines', () => {
  // `text` is the server's: no newline before the closing fence.
  it('splits into lines', () => {
    expect(suggestionLines('a\nb', 1, 4)).toEqual(['a', 'b']);
  });

  it('keeps a deliberate trailing blank line', () => {
    expect(suggestionLines('a\n', 1, 4)).toEqual(['a', '']);
  });

  it('is empty for a fence with nothing in it', () => {
    expect(suggestionLines('', 1, 2)).toEqual([]);
    expect(suggestionLines('', 1, 1)).toEqual([]); // unclosed at EOF
  });

  it('is one empty line for a fence around one blank line', () => {
    expect(suggestionLines('', 1, 3)).toEqual(['']);
  });

  it('reads CRLF as LF', () => {
    expect(suggestionLines('a\r\nb', 1, 4)).toEqual(['a', 'b']);
  });
});

describe('suggestionContext', () => {
  const comment = (segments: unknown[]) => ({ body_rendered: { segments } }) as never;
  const thread = (segments: unknown[], over: object = {}) => ({
    side: 'right' as const,
    line: 3,
    start_line: null,
    outdated: false,
    path: 'a.ts',
    comments: [comment(segments)],
    ...over,
  });
  const sug = [{ type: 'code', lang: 'suggestion', text: 'x', start_line: 1, end_line: 3 }];

  it('is undefined without a suggestion segment', () => {
    expect(suggestionContext(thread([{ type: 'html', html: '<p>x</p>' }]), rows, true)).toBeUndefined();
  });

  it('reads the original when the head matches', () => {
    expect(suggestionContext(thread(sug), rows, true)).toEqual({
      lang: 'typescript',
      original: { startLine: 3, lines: ['l3'] },
      outdated: false,
    });
  });

  it('has no original when the head differs, and flags outdated', () => {
    expect(suggestionContext(thread(sug), rows, false)?.original).toBeNull();
    expect(suggestionContext(thread(sug, { outdated: true }), rows, true)).toMatchObject({ original: null, outdated: true });
  });
});

describe('buildSuggestionInsert', () => {
  it('appends to an empty value with the caret at the end of the code', () => {
    const r = buildSuggestionInsert('', ['foo']);
    expect(r.text).toBe('```suggestion\nfoo\n```');
    expect(r.text.slice(0, r.cursor)).toBe('```suggestion\nfoo');
  });

  it('starts on a new line, without a blank one', () => {
    const block = '```suggestion\na\n```';
    expect(buildSuggestionInsert('abc', ['a']).text).toBe(`\n${block}`);
    expect(buildSuggestionInsert('abc\n', ['a']).text).toBe(block);
    expect(buildSuggestionInsert('abc\n\n', ['a']).text).toBe(block);
    expect(buildSuggestionInsert('abc\n   ', ['a']).text).toBe(`\n${block}`);
  });

  it('stacks a second block right under the first one', () => {
    const first = buildSuggestionInsert('', ['a']).text;
    expect(buildSuggestionInsert(first, ['b']).text).toBe('\n```suggestion\nb\n```');
  });

  it('puts the caret at the end of the code after the leading newlines', () => {
    const r = buildSuggestionInsert('abc', ['x']);
    expect(r.text.slice(0, r.cursor)).toBe('\n```suggestion\nx');
  });

  it('puts every line of a range in, caret at the last one', () => {
    const r = buildSuggestionInsert('', ['a', '', 'c']);
    expect(r.text).toBe('```suggestion\na\n\nc\n```');
    expect(r.text.slice(0, r.cursor)).toBe('```suggestion\na\n\nc');
  });

  it('uses a 4-backtick fence for a line with three, 5 for four', () => {
    expect(buildSuggestionInsert('', ['x ``` y']).text).toBe('````suggestion\nx ``` y\n````');
    expect(buildSuggestionInsert('', ['````']).text).toBe('`````suggestion\n````\n`````');
  });

  it('keeps a 3-backtick fence when the longest run is shorter', () => {
    expect(buildSuggestionInsert('', ['``']).text).toBe('```suggestion\n``\n```');
  });

  it('puts the caret on the opening line for no lines', () => {
    const r = buildSuggestionInsert('', []);
    expect(r.text).toBe('```suggestion\n```');
    expect(r.cursor).toBe('```suggestion'.length);
  });
});

describe('suggestableLines', () => {
  const draft = (side: 'left' | 'right', line: number, startLine: number | null = null) => ({ side, line, startLine });
  const thread = (over: Partial<Parameters<typeof suggestionOriginal>[1]>) => ({
    side: 'right' as const,
    line: 2,
    start_line: null,
    outdated: false,
    ...over,
  });

  it('reads a new draft off its own position, even when headMatches is false', () => {
    expect(suggestableLines(rows, draft('right', 6), undefined, false)).toEqual(['new6']);
  });

  it('reads a range', () => {
    expect(suggestableLines(rows, draft('right', 3, 2), undefined, true)).toEqual(['l2', 'l3']);
    expect(suggestableLines(rows, draft('right', 2, 3), undefined, true)).toBeNull();
  });

  it('is null on the left side, for a draft and a thread', () => {
    expect(suggestableLines(rows, draft('left', 2), undefined, true)).toBeNull();
    expect(suggestableLines(rows, draft('right', 2), thread({ side: 'left' }), true)).toBeNull();
  });

  it('uses the thread position for a reply or edit', () => {
    expect(suggestableLines(rows, draft('right', 5), thread({ line: 3, start_line: 2 }), true)).toEqual(['l2', 'l3']);
  });

  it('is null for a thread when headMatches is false, outdated, or without a line', () => {
    expect(suggestableLines(rows, draft('right', 2), thread({}), false)).toBeNull();
    expect(suggestableLines(rows, draft('right', 2), thread({ outdated: true }), true)).toBeNull();
    expect(suggestableLines(rows, draft('right', 2), thread({ line: null }), true)).toBeNull();
  });

  it('is null when a line of the range is not in rows', () => {
    expect(suggestableLines(rows, draft('right', 99), undefined, true)).toBeNull();
  });
});
