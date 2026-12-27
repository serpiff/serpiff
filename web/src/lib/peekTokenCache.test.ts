import { describe, expect, it } from 'vitest';

import { getPeekTokenLines, PEEK_TOKEN_CACHE_MAX_LINES, PEEK_TOKEN_CACHE_SIZE, putPeekTokenLines } from './peekTokenCache';

describe('peekTokenCache', () => {
  it('drops the least recently used body past its size', () => {
    const value = { left: [], right: [] };
    for (let i = 0; i < PEEK_TOKEN_CACHE_SIZE; i++) putPeekTokenLines(`k${i}`, value);
    expect(getPeekTokenLines('k0')).toBe(value); // now the most recently used
    putPeekTokenLines('one more', value);
    expect(getPeekTokenLines('k1')).toBeUndefined();
    expect(getPeekTokenLines('k0')).toBe(value);
    expect(getPeekTokenLines('k2')).toBe(value);
    expect(getPeekTokenLines('one more')).toBe(value);
  });

  it('does not keep a body with too many lines over both sides', () => {
    const half = Array.from({ length: PEEK_TOKEN_CACHE_MAX_LINES / 2 }, () => []);
    putPeekTokenLines('at the limit', { left: half, right: half });
    putPeekTokenLines('over it', { left: half, right: [...half, []] });
    expect(getPeekTokenLines('at the limit')).toBeDefined();
    expect(getPeekTokenLines('over it')).toBeUndefined();
  });
});
