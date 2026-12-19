import type { T } from '../i18n';

/**
 * The `confirm()` text for deleting a session (docs/design.md §27 "managed の
 * worktree の更新"). `kindLabel` is `sessionKindLabel(session.kind)`.
 * `worktreeDirty` is whether the session's managed worktree has uncommitted
 * changes (always `false` for an external worktree, which deleting the
 * session does not remove) — the extra line appears only then. `develop`: the session is a Develop
 * worktree (docs/design.md §59): deleting it here leaves the folder and the branch, and says so.
 */
export function deleteSessionConfirmMessage(kindLabel: string, worktreeDirty: boolean, t: T, develop = false): string {
  const first = t('sessions.confirm.deleteSession', { label: kindLabel });
  const lines = [first];
  if (worktreeDirty) lines.push(t('sessions.confirm.dirty'));
  if (develop) lines.push(t('sessions.confirm.developKept'));
  return lines.join('\n\n');
}

/**
 * Whether the confirmation should warn about uncommitted changes, given what
 * `GET /api/sessions/{id}/worktree-dirty` said (`fetchWorktreeDirty`):
 * `fetched` is its `dirty`, or `null` when the fetch failed. A failure leans to warning (the server too
 * treats an unreadable status as dirty) — a needless warning costs a second
 * look, a missing one costs work. External worktrees are never removed, so
 * they never warn (and need no fetch: `managed` false).
 */
export function shouldWarnWorktreeDirty(managed: boolean, fetched: boolean | null): boolean {
  if (!managed) return false;
  return fetched ?? true;
}
