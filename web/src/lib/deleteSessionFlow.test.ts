// The two deletions of a session (docs/design.md §27, §16 「Approve の後のセッションの片付け」): the
// session list / `MergeDialog` always ask; `ApproveCloseDialog` asks only for a dirty managed worktree.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SESSION_PR, sessionRecord } from '../../.storybook/fixtures';
import { confirmAndDeleteSession, deleteSessionConfirmingIfDirty } from './deleteSessionFlow';

const fetchWorktreeDirty = vi.hoisted(() => vi.fn<(id: number) => Promise<boolean | null>>());
const confirmAction = vi.hoisted(() => vi.fn<(message: string) => Promise<boolean>>());
const inProgress = vi.hoisted(() => new Set<number>());
vi.mock('../api/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/queries')>()),
  fetchWorktreeDirty,
  sessionDeletionsInProgress: inProgress,
}));
vi.mock('./tauri', () => ({ confirmAction }));

const managed = SESSION_PR;
const external = sessionRecord(21, { worktree_mode: 'external' });
const remove = vi.fn<(id: number) => void>();

beforeEach(() => {
  fetchWorktreeDirty.mockReset();
  confirmAction.mockReset();
  remove.mockReset();
  inProgress.clear();
});

describe('confirmAndDeleteSession', () => {
  it('always asks, and deletes when confirmed', async () => {
    fetchWorktreeDirty.mockResolvedValue(false);
    confirmAction.mockResolvedValue(true);
    expect(await confirmAndDeleteSession(managed, remove)).toBe(true);
    expect(confirmAction).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(managed.id);
    // Kept through the DELETE: `onSettled` lets go.
    expect(inProgress.has(managed.id)).toBe(true);
  });

  it('a Develop worktree serpiff made says its folder and branch stay; an adopted one does not', async () => {
    confirmAction.mockResolvedValue(false);
    await confirmAndDeleteSession(sessionRecord(30, { worktree_mode: 'develop', develop: true }), remove);
    expect(confirmAction.mock.calls[0]![0]).toContain('stay on disk');
    confirmAction.mockClear();
    await confirmAndDeleteSession(sessionRecord(31, { worktree_mode: 'external', develop: true }), remove);
    expect(confirmAction.mock.calls[0]![0]).not.toContain('stay on disk');
  });

  it('lets go of the guard when declined', async () => {
    fetchWorktreeDirty.mockResolvedValue(false);
    confirmAction.mockResolvedValue(false);
    expect(await confirmAndDeleteSession(managed, remove)).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(inProgress.has(managed.id)).toBe(false);
  });
});

describe('deleteSessionConfirmingIfDirty', () => {
  it('deletes a clean managed worktree without asking', async () => {
    fetchWorktreeDirty.mockResolvedValue(false);
    expect(await deleteSessionConfirmingIfDirty(managed, remove)).toBe(true);
    expect(confirmAction).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith(managed.id);
  });

  it('asks with the uncommitted-changes warning for a dirty one, and deletes when confirmed', async () => {
    fetchWorktreeDirty.mockResolvedValue(true);
    confirmAction.mockResolvedValue(true);
    expect(await deleteSessionConfirmingIfDirty(managed, remove)).toBe(true);
    expect(confirmAction).toHaveBeenCalledWith(expect.stringContaining('Uncommitted changes in its worktree will be lost too.'));
    expect(remove).toHaveBeenCalledWith(managed.id);
  });

  it('keeps the session when the warning is declined', async () => {
    fetchWorktreeDirty.mockResolvedValue(true);
    confirmAction.mockResolvedValue(false);
    expect(await deleteSessionConfirmingIfDirty(managed, remove)).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(inProgress.has(managed.id)).toBe(false);
  });

  it('treats an unreadable status as dirty', async () => {
    fetchWorktreeDirty.mockResolvedValue(null);
    confirmAction.mockResolvedValue(false);
    await deleteSessionConfirmingIfDirty(managed, remove);
    expect(confirmAction).toHaveBeenCalledOnce();
  });

  it('neither fetches nor asks for an external worktree', async () => {
    expect(await deleteSessionConfirmingIfDirty(external, remove)).toBe(true);
    expect(fetchWorktreeDirty).not.toHaveBeenCalled();
    expect(confirmAction).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith(external.id);
  });

  it('does nothing for a session already being deleted (shared with the confirmed flow)', async () => {
    inProgress.add(managed.id);
    expect(await deleteSessionConfirmingIfDirty(managed, remove)).toBe(false);
    expect(await confirmAndDeleteSession(managed, remove)).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(fetchWorktreeDirty).not.toHaveBeenCalled();
  });
});
