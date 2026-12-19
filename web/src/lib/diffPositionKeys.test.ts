import { afterEach, describe, expect, it } from 'vitest';

import { clearDiffPositions, recallDiffPosition, rememberDiffPosition } from './diffPosition';

// docs/design.md §70, §103: a Review session's position and a Develop worktree's per-range positions are kept apart.
describe('diff position keys', () => {
  afterEach(clearDiffPositions);

  it('keeps one place per Develop worktree and range, apart from Review\'s session of the same number', () => {
    rememberDiffPosition(1, { path: 'review.ts', key: 1, offset: 0 });
    rememberDiffPosition('develop:1:branch', { path: 'b.ts', key: 2, offset: 0 });
    rememberDiffPosition('develop:1:unpushed', { path: 'u.ts', key: 3, offset: 0 });
    expect(recallDiffPosition(1)?.path).toBe('review.ts');
    expect(recallDiffPosition('develop:1:branch')?.path).toBe('b.ts');
    expect(recallDiffPosition('develop:1:unpushed')?.path).toBe('u.ts');
    expect(recallDiffPosition('develop:2:branch')).toBeUndefined();
  });
});
