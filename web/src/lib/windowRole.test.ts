import { describe, expect, it } from 'vitest';

import { readWindowModeFromUrl } from './windowRole';

describe('readWindowModeFromUrl', () => {
  it('reads review and develop', () => {
    expect(readWindowModeFromUrl('?mode=develop')).toBe('develop');
    expect(readWindowModeFromUrl('?token=x&mode=review')).toBe('review');
  });

  it('is null without the parameter, with another value, or next to a session (the browser entrance)', () => {
    expect(readWindowModeFromUrl('')).toBeNull();
    expect(readWindowModeFromUrl('?mode=other')).toBeNull();
    expect(readWindowModeFromUrl('?session=3&mode=develop')).toBeNull();
  });
});
