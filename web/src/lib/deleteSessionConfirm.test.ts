import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import { deleteSessionConfirmMessage, shouldWarnWorktreeDirty } from './deleteSessionConfirm';

const en = translator('en');

describe('deleteSessionConfirmMessage', () => {
  it('is the plain question for a clean worktree', () => {
    expect(deleteSessionConfirmMessage('PR #12', false, en)).toBe('Delete session PR #12?');
    // A Develop worktree: the folder and the branch stay (docs/design.md §59).
    expect(deleteSessionConfirmMessage('x', false, en, true)).toContain('The worktree folder and its branch stay on disk');
  });

  it('adds the loss warning only for a dirty one', () => {
    expect(deleteSessionConfirmMessage('PR #12', true, en)).toBe(
      'Delete session PR #12?\n\nUncommitted changes in its worktree will be lost too.',
    );
  });
});

describe('shouldWarnWorktreeDirty', () => {
  it('never warns for an external worktree', () => {
    expect(shouldWarnWorktreeDirty(false, true)).toBe(false);
    expect(shouldWarnWorktreeDirty(false, null)).toBe(false);
  });

  it('follows the fetched value for a managed one', () => {
    expect(shouldWarnWorktreeDirty(true, true)).toBe(true);
    expect(shouldWarnWorktreeDirty(true, false)).toBe(false);
  });

  it('warns when the fetch failed', () => {
    expect(shouldWarnWorktreeDirty(true, null)).toBe(true);
  });
});
