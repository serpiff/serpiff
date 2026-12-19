import { describe, expect, it } from 'vitest';

import { branchLabel } from './footerRef';

describe('branchLabel', () => {
  it('drops origin/', () => {
    expect(branchLabel('origin/main')).toBe('main');
    expect(branchLabel('main')).toBe('main');
    expect(branchLabel('origin/release/1.0')).toBe('release/1.0');
  });
});
