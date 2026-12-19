import { fetchWorktreeDirty, sessionDeletionsInProgress } from '../api/queries';
import type { SessionRecord } from '../api/types';
import { currentT } from '../i18n';
import { deleteSessionConfirmMessage, shouldWarnWorktreeDirty } from './deleteSessionConfirm';
import { sessionKindLabel } from './sessionLabel';
import { confirmAction } from './tauri';

// docs/design.md §27, §42: a managed worktree with uncommitted changes (the
// reader may have worked in the terminal) goes back to the pool, and the
// changes are cleaned away when it is given to the next session — say so.
// The flag has its own route (`fetchWorktreeDirty`).
async function confirmDeleteSession(session: SessionRecord): Promise<boolean> {
  const managed = session.worktree_mode === 'managed';
  const dirty = shouldWarnWorktreeDirty(managed, managed ? await fetchWorktreeDirty(session.id) : null);
  return confirmAction(deleteSessionConfirmMessage(sessionKindLabel(session.kind), dirty, currentT(), session.develop && session.worktree_mode === 'develop'));
}

/**
 * The shared body of the two deletions below: the in-progress guard, `ask` (the confirmation, or
 * the decision that none is needed) and `remove`. A second call for the same session while one is
 * waiting or deleting returns `false` without doing anything.
 */
async function deleteSessionAfter(
  session: SessionRecord,
  remove: (id: number) => void,
  ask: () => Promise<boolean>,
): Promise<boolean> {
  // The dirty fetch and the confirmation both wait: a second click on the
  // same row meanwhile would start a second confirmation (and DELETE), and so would one during the DELETE.
  if (sessionDeletionsInProgress.has(session.id)) return false;
  sessionDeletionsInProgress.add(session.id);
  // Kept through the DELETE itself when confirmed (the mutation's
  // `onSettled` lets go); let go here on Cancel or an exception.
  let confirmed = false;
  try {
    confirmed = await ask();
  } finally {
    if (!confirmed) sessionDeletionsInProgress.delete(session.id);
  }
  if (!confirmed) return false;
  // Issue #173: deselecting the just-deleted session (when it's the one
  // currently open) is `useDeleteSession`'s own hook-level `onSuccess`
  // (`api/queries.ts`'s `deleteSessionMutationOptions`), not a per-call
  // callback: the caller's observer may be gone before the DELETE resolves.
  remove(session.id);
  return true;
}

/**
 * The confirmed deletion of a session, shared by the session list's ✕ and
 * `MergeDialog`'s `Delete session…` (Issue #433). Asks first (with the
 * uncommitted-changes warning) and calls `remove` — the `useDeleteSession`
 * mutation's `mutate` — only when confirmed. Returns whether it was
 * confirmed; a second call for the same session while one is waiting or
 * deleting returns `false` without doing anything.
 */
export function confirmAndDeleteSession(session: SessionRecord, remove: (id: number) => void): Promise<boolean> {
  return deleteSessionAfter(session, remove, () => confirmDeleteSession(session));
}

/**
 * `ApproveCloseDialog`'s `Delete session` (Issue #829, docs/design.md §16 「Approve の後のセッションの
 * 片付け」): the dialog's checkbox already asked, so this asks again only when a managed worktree
 * has uncommitted changes (the same message and dirty rule as {@link confirmAndDeleteSession}).
 * Same return value and double-run guard.
 */
export function deleteSessionConfirmingIfDirty(session: SessionRecord, remove: (id: number) => void): Promise<boolean> {
  return deleteSessionAfter(session, remove, async () => {
    const managed = session.worktree_mode === 'managed';
    if (!managed) return true;
    const dirty = shouldWarnWorktreeDirty(managed, await fetchWorktreeDirty(session.id));
    return dirty ? confirmAction(deleteSessionConfirmMessage(sessionKindLabel(session.kind), true, currentT())) : true;
  });
}
