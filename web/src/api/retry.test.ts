import { describe, expect, it } from 'vitest';

import { ApiError } from './client';
import { shouldRetryQuery } from './retry';

const withCode = (code: string) => new ApiError(404, 'x', undefined, undefined, undefined, undefined, code);

describe('shouldRetryQuery', () => {
  it('retries once', () => {
    expect(shouldRetryQuery(0, new Error('x'))).toBe(true);
    expect(shouldRetryQuery(1, new Error('x'))).toBe(false);
  });

  it('does not retry a missing clone or a forgotten snapshot', () => {
    expect(shouldRetryQuery(0, withCode('clone_missing'))).toBe(false);
    expect(shouldRetryQuery(0, withCode('snapshot_unknown'))).toBe(false);
    expect(shouldRetryQuery(0, withCode('other'))).toBe(true);
  });
});
