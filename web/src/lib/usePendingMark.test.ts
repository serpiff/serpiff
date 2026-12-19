import { describe, expect, it } from 'vitest';

import { markTokens, type LineSearchMatches } from './search';
import { withPendingMatch } from './usePendingMark';

describe('withPendingMatch', () => {
  const search: LineSearchMatches = [
    { start: 0, end: 3, current: false },
    { start: 10, end: 14, current: true },
    { start: 5, end: 8, current: false, ref: true },
  ];

  it('adds the range and drops the search and ref pieces that overlap it', () => {
    const out = withPendingMatch(search, { start: 6, end: 12 });
    expect(out).toEqual([{ start: 0, end: 3, current: false }, { start: 6, end: 12, current: false, pending: true }]);
  });

  it('keeps pieces that only touch the range', () => {
    const out = withPendingMatch(search, { start: 3, end: 5 });
    expect(out).toHaveLength(4);
  });

  it('leaves its input alone, so the pieces are back once the mark is gone', () => {
    const before = JSON.stringify(search);
    withPendingMatch(search, { start: 0, end: 14 });
    expect(JSON.stringify(search)).toBe(before);
    expect(markTokens([{ content: 'abcdefghijklmn' }], search).map((t) => t.mark)).toEqual(['match', 'none', 'ref', 'none', 'current']);
  });

  it('works without any other match', () => {
    expect(withPendingMatch(undefined, { start: 1, end: 2 })).toEqual([{ start: 1, end: 2, current: false, pending: true }]);
  });

  it('marks the range as pending in markTokens', () => {
    const marked = markTokens([{ content: 'foo(bar)' }], withPendingMatch(undefined, { start: 0, end: 3 }));
    expect(marked.map((t) => [t.content, t.mark])).toEqual([
      ['foo', 'pending'],
      ['(bar)', 'none'],
    ]);
  });
});
