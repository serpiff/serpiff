import { describe, expect, it } from 'vitest';

import { parseMaxManagedWorktrees } from './managedWorktrees';

describe('parseMaxManagedWorktrees (docs/design.md §42)', () => {
  it('reads empty (or blanks) as the config default', () => {
    expect(parseMaxManagedWorktrees('')).toBeNull();
    expect(parseMaxManagedWorktrees('  ')).toBeNull();
  });
  it('accepts 1 to 99, trimmed', () => {
    expect(parseMaxManagedWorktrees('1')).toBe(1);
    expect(parseMaxManagedWorktrees(' 99 ')).toBe(99);
    expect(parseMaxManagedWorktrees('07')).toBe(7);
  });
  it.each(['0', '100', '-1', '2.5', '1e1', 'abc', '１２'])('rejects %s', (text) => {
    expect(parseMaxManagedWorktrees(text)).toBe('invalid');
  });
});
