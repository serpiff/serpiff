import { describe, expect, it } from 'vitest';

import { locateTextOffset, matchLineIndex, renderedMatchLandingSide, splitCodeMatchesByLine } from './renderedSearch';

describe('splitCodeMatchesByLine', () => {
  it('buckets each match under its own content line, offsets made line-relative', () => {
    const text = 'foo bar\nbaz foo\nqux';
    // "foo" at block offset 0-3 (line 0), "foo" at block offset 12-15 (line 1).
    const buckets = splitCodeMatchesByLine(text, [
      { start: 0, end: 3, current: false },
      { start: 12, end: 15, current: true },
    ]);
    expect(buckets).toHaveLength(3);
    expect(buckets[0]).toEqual([{ start: 0, end: 3, current: false }]);
    expect(buckets[1]).toEqual([{ start: 4, end: 7, current: true }]);
    expect(buckets[2]).toEqual([]);
  });

  it('handles several matches on the same line, in any input order', () => {
    const text = 'a a a';
    const buckets = splitCodeMatchesByLine(text, [
      { start: 4, end: 5, current: false },
      { start: 0, end: 1, current: false },
      { start: 2, end: 3, current: true },
    ]);
    expect(buckets).toEqual([
      [
        { start: 0, end: 1, current: false },
        { start: 2, end: 3, current: true },
        { start: 4, end: 5, current: false },
      ],
    ]);
  });

  it('returns one empty bucket per line for no matches', () => {
    expect(splitCodeMatchesByLine('a\nb\nc', [])).toEqual([[], [], []]);
  });
});

describe('matchLineIndex', () => {
  it('counts newlines before the offset', () => {
    const text = 'one\ntwo\nthree';
    expect(matchLineIndex(text, 0)).toBe(0);
    expect(matchLineIndex(text, 4)).toBe(1); // 't' of "two"
    expect(matchLineIndex(text, 9)).toBe(2); // 't' of "three"
  });
});

describe('renderedMatchLandingSide', () => {
  it('maps base/head directly', () => {
    expect(renderedMatchLandingSide('base', { head: {} })).toBe('left');
    expect(renderedMatchLandingSide('head', { head: {} })).toBe('right');
  });

  it('prefers head for a "both" match when the row has one', () => {
    expect(renderedMatchLandingSide('both', { head: {} })).toBe('right');
  });

  it('falls back to base for "both" when there is no head block', () => {
    expect(renderedMatchLandingSide('both', { head: null })).toBe('left');
  });
});

describe('locateTextOffset', () => {
  it('finds the node/offset for a position inside a single node, either boundary', () => {
    expect(locateTextOffset([5, 3], 2, 'start')).toEqual({ nodeIndex: 0, offsetInNode: 2 });
    expect(locateTextOffset([5, 3], 2, 'end')).toEqual({ nodeIndex: 0, offsetInNode: 2 });
    expect(locateTextOffset([5, 3], 7, 'start')).toEqual({ nodeIndex: 1, offsetInNode: 2 });
    expect(locateTextOffset([5, 3], 7, 'end')).toEqual({ nodeIndex: 1, offsetInNode: 2 });
  });

  // Review g6: an exact node boundary (offset 5, between a 5-length and a
  // 3-length node) resolves DIFFERENTLY per boundary — a `Range`'s START
  // should never sit just before the text it's meant to include (so it
  // moves on to the NEXT node), its END should include everything up to and
  // including the boundary (so it stays on the node that just ended).
  it("resolves an exact node boundary to the START of the next node for 'start'", () => {
    expect(locateTextOffset([5, 3], 5, 'start')).toEqual({ nodeIndex: 1, offsetInNode: 0 });
  });

  it("resolves an exact node boundary to the END of the earlier node for 'end'", () => {
    expect(locateTextOffset([5, 3], 5, 'end')).toEqual({ nodeIndex: 0, offsetInNode: 5 });
  });

  it('resolves offset 0 to the very first node, either boundary', () => {
    expect(locateTextOffset([5, 3], 0, 'start')).toEqual({ nodeIndex: 0, offsetInNode: 0 });
    expect(locateTextOffset([5, 3], 0, 'end')).toEqual({ nodeIndex: 0, offsetInNode: 0 });
  });

  // `'start'` has nowhere to move on to at the very end of the last node —
  // falls back to that same last position rather than `null`.
  it("resolves the exact total length to the end of the last node for 'start' too", () => {
    expect(locateTextOffset([5, 3], 8, 'start')).toEqual({ nodeIndex: 1, offsetInNode: 3 });
    expect(locateTextOffset([5, 3], 8, 'end')).toEqual({ nodeIndex: 1, offsetInNode: 3 });
  });

  it('returns null past the end of every node', () => {
    expect(locateTextOffset([5, 3], 9, 'start')).toBeNull();
    expect(locateTextOffset([5, 3], 9, 'end')).toBeNull();
  });

  it('returns null for a negative offset', () => {
    expect(locateTextOffset([5, 3], -1, 'start')).toBeNull();
    expect(locateTextOffset([5, 3], -1, 'end')).toBeNull();
  });

  it('returns null for an empty node list', () => {
    expect(locateTextOffset([], 0, 'start')).toBeNull();
    expect(locateTextOffset([], 0, 'end')).toBeNull();
  });
});
