import type { SessionInfo } from '../api/types';

/** What an SSE `session_updated` push (docs/design.md §16 "GitHub 連携" — a
 * `github_sync` state/error change, or a retitled PR) should invalidate:
 * `'info'` drops only the cached `SessionInfo` (`api/events.ts`'s usual,
 * cheap handling); `'all'` drops the whole session (files + diffs + info,
 * same as `invalidateSession` in `api/queries.ts`).
 *
 * `prev` is the CACHED `SessionInfo` from before this push — the only thing
 * to go on, since the fresh one hasn't been fetched yet. If it was
 * `github_sync.state === 'import'`, the session is very likely LEAVING
 * import right now: the syncer's own import step runs `set_file_state` for
 * every GitHub-Viewed file server-side, as part of the same reconcile that
 * then moves `github_sync` on to `pending`/`clean` — those writes change
 * the FILES, not just the session's own bookkeeping, so the cached
 * `files`/`diff` entries need dropping too, not just `SessionInfo`. `prev`
 * missing (nothing cached yet) or not `'import'` is exactly what a plain
 * `SessionInfo` refetch reports well by itself.
 *
 * Likewise a session whose worktree was `missing` (docs/design.md §1「clone の
 * 付け替え」): the server's refresh has just recreated it, so the files and
 * diffs read meanwhile (and the LSP status) are stale, not only the info.
 *
 * And a session that had no worktree yet (`preparing` / `unassigned`, docs/design.md §42): what the
 * Head scope's language server answered (and the footer's `lsp/status`) meanwhile is out of date. */
export function sessionUpdatedScope(prev: SessionInfo | undefined): 'info' | 'all' {
  const noWorktreeYet = prev?.worktree_status === 'preparing' || prev?.worktree_status === 'unassigned';
  return prev?.github_sync.state === 'import' || prev?.worktree_status === 'missing' || noWorktreeYet ? 'all' : 'info';
}

/** Whether the creation-time run of the Viewed patterns (docs/design.md §40 「作成時の自動実行」)
 * waits before reading the list, so it does not read one the coming `session_updated` drops. Same
 * rule as `sessionUpdatedScope(info) === 'all'` (so a new rule there is followed here), except that
 * an import that has recorded a failure (`github_sync.error`) is not waited for, as when it is tried
 * again is not known — the worktree conditions still are. A list read then may still be read again
 * once a later import succeeds. `github_sync.enabled` is not looked at. */
export function waitsForSessionLoad(info: SessionInfo): boolean {
  const importFailed = info.github_sync.state === 'import' && info.github_sync.error !== null;
  const settled: SessionInfo = importFailed ? { ...info, github_sync: { ...info.github_sync, state: 'clean' } } : info;
  return sessionUpdatedScope(settled) === 'all';
}
