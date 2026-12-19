// Where the diff components read their data from, and whether they are
// read-only (docs/design.md §28 "読むだけ"). The session's own diff is the
// default; the Commits view wraps the diff column in a provider for one commit
// (`components/DiffSourceProvider`).
// `api/queries.ts`'s `useFiles` / `useFileDiff` / `useRenderedDiff` /
// `useAllDiffs` / `blobUrl` callers read this and ask the commit API instead.
// The LSP queries (`useHover`, `useDefinition`, `useCalls`, `useCallers`,
// `useLspStatus`) and `useSource` ask the commit's own worktree
// (`commit=<sha>`, keyed under `['commit', id, sha, ...]`, §28 "LSP"), while
// the review queries (`useThreads`, `useSuggestions`, ...) stay disabled, so
// nothing positional is ever sent to head for a commit's code.
// A Develop worktree snapshot (docs/design.md §69) reads the same way through the `worktree-changes/{base}/{tree}`
// routes; its LSP requests stay on head and only add `snapshot_base` / `snapshot_tree` (the `in_diff` judgement).

import { createContext, useContext } from 'react';

import type { Sha } from '../api/types';

/** One snapshot of a Develop worktree (docs/design.md §69 「作業ツリーの写し」): the diff is `base` against
 * the git tree `tree`, which the server wrote from the working tree. Decided by the pair of SHAs. */
export interface Snapshot {
  base: Sha;
  tree: Sha;
}

/** What a diff is read from, besides the session's own head: a commit (a string, §28) or a worktree
 * snapshot (§69). `null` is the session's own diff. */
export type DiffScope = Sha | Snapshot | null;

export interface DiffSource {
  /** `true` for a commit's or a snapshot's diff: no Viewed / comments / Suggestions. A commit's LSP runs on the
   * commit's worktree; a snapshot's on head, with only `in_diff` judged against the snapshot (§69). */
  readOnly: boolean;
  /** The commit shown, or `null` for the session's own diff. `readOnly` with
   * `commit === null` (and no snapshot) means "Commits, but no commit is chosen yet" (the list
   * has not loaded): every diff query stays disabled. */
  commit: Sha | null;
  /** The Develop worktree snapshot shown (§69), or `null`. Never together with a `commit`. `readOnly` with
   * neither means "no snapshot made yet": every diff query stays disabled. */
  snapshot: Snapshot | null;
}

export const SESSION_SOURCE: DiffSource = { readOnly: false, commit: null, snapshot: null };

/** The scope the diff queries read: the snapshot, else the commit, else `null` (the session's own). */
export function diffScopeOf(src: Pick<DiffSource, 'commit' | 'snapshot'>): DiffScope {
  return src.snapshot ?? src.commit;
}

export function isSnapshotScope(scope: DiffScope | undefined): scope is Snapshot {
  return typeof scope === 'object' && scope !== null;
}

/** `commits/{sha}` or `worktree-changes/{base}/{tree}` (the routes under `/api/sessions/{id}/`), `null` for the session's own. */
export function scopeRoute(scope: DiffScope | undefined): string | null {
  if (scope === null || scope === undefined || scope === '') return null;
  return isSnapshotScope(scope) ? `worktree-changes/${scope.base}/${scope.tree}` : `commits/${scope}`;
}

/** The route of one side's blob: a commit's `base` is its first parent (`parent` / `commit`), a snapshot's are `base` / `head`. */
export function scopeBlobRoute(scope: DiffScope | undefined, side: 'base' | 'head'): string {
  const route = scopeRoute(scope);
  if (route === null) return `blob/${side}`;
  if (isSnapshotScope(scope)) return `${route}/blob/${side}`;
  return `${route}/blob/${side === 'base' ? 'parent' : 'commit'}`;
}

/** The query-key prefix: `['commit', id, sha]` / `['snapshot', id, base, tree]`. Both sit outside
 * `keys.session(id)`: the SHAs decide the content, so a head change leaves them alone. */
export function scopeKeyPrefix(id: number, scope: Sha | Snapshot): readonly unknown[] {
  return isSnapshotScope(scope) ? ['snapshot', id, scope.base, scope.tree] : ['commit', id, scope];
}

/** The key the reader's own file folds of a snapshot are kept under (`commitCollapsed`, shared with commits' SHA keys):
 * the worktree's session and the left side, so a snapshot made again keeps them and another worktree on the same base does not (§69). */
export function snapshotFoldKey(sessionId: number, snapshot: Snapshot): string {
  return `snapshot:${sessionId}:${snapshot.base}`;
}

/** Whether two scopes name the same content. */
export function sameScope(a: DiffScope | undefined, b: DiffScope | undefined): boolean {
  if (isSnapshotScope(a) && isSnapshotScope(b)) return a.base === b.base && a.tree === b.tree;
  return (a ?? null) === (b ?? null);
}

export const DiffSourceContext = createContext<DiffSource>(SESSION_SOURCE);

export function useDiffSource(): DiffSource {
  return useContext(DiffSourceContext);
}

/** Whether the diff in this subtree is read-only (a commit's diff). */
export function useReadOnly(): boolean {
  return useContext(DiffSourceContext).readOnly;
}
