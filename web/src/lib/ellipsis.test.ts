import { describe, expect, it } from 'vitest';
import { withEllipsis } from './ellipsis';

describe('withEllipsis', () => {
  it('adds a trailing …', () => {
    expect(withEllipsis('Squash and merge')).toBe('Squash and merge…');
  });
  it('does not add a second one', () => {
    expect(withEllipsis('Review…')).toBe('Review…');
  });
  it('gives … for an empty text', () => {
    expect(withEllipsis('')).toBe('…');
  });
});
