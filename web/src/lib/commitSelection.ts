// Which commit the Commits view shows (docs/design.md §28 "画面" / "push への
// 追従"): pure helpers over the commit list (newest first).

import type { CommitEntry, Sha } from '../api/types';

/** The commit to show: `selected` while it is still in the list, else the
 * newest one (a force-push removed it, or nothing was chosen yet). `null`
 * for an empty list. */
export function resolveSelectedCommit(commits: Pick<CommitEntry, 'sha'>[], selected: Sha | null | undefined): Sha | null {
  if (commits.length === 0) return null;
  if (selected && commits.some((c) => c.sha === selected)) return selected;
  return commits[0]!.sha;
}

/** The commit one step `older` (down the list) or `newer` (up) from
 * `current`, clamped at the ends. `null` when there is nothing to step to
 * (empty list). An unknown `current` steps from the newest. */
export function stepCommit(commits: Pick<CommitEntry, 'sha'>[], current: Sha | null, direction: 'older' | 'newer'): Sha | null {
  if (commits.length === 0) return null;
  const index = commits.findIndex((c) => c.sha === current);
  if (index === -1) return commits[0]!.sha;
  const next = direction === 'older' ? Math.min(index + 1, commits.length - 1) : Math.max(index - 1, 0);
  return commits[next]!.sha;
}
