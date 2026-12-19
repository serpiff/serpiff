// Which existing worktrees to suggest for what the new-session form holds
// (docs/design.md §1 「既存 worktree の提案」). Pure: the list comes from
// `GET /api/repos/{id}/worktrees` once, the matching runs here.

import type { PullRequestPreview, WorktreeSuggestion } from '../../api/types';

export interface WorktreeCandidate {
  worktree: WorktreeSuggestion;
  /** PR only: the worktree's HEAD is not the PR's head (creating a session
   * from it would soon go `stale`). */
  headDiffers: boolean;
}

/** Local branch: worktrees checked out on `branchName` (trimmed). An empty
 * name suggests nothing. */
export function matchLocalBranch(
  worktrees: readonly WorktreeSuggestion[],
  branchName: string,
): WorktreeCandidate[] {
  const name = branchName.trim();
  if (name.length === 0) return [];
  return worktrees
    .filter((w) => w.branch === name)
    .map((worktree) => ({ worktree, headDiffers: false }));
}

/** Pull request: a same-repository PR matches by branch name or head sha; a
 * fork's PR by head sha only (its `head_ref` is often `main`, which would
 * wrongly pick a local branch of the same name). */
export function matchPullRequest(
  worktrees: readonly WorktreeSuggestion[],
  pr: Pick<PullRequestPreview, 'head_ref' | 'head_sha' | 'cross_repository'>,
): WorktreeCandidate[] {
  return worktrees
    .filter((w) => w.head_sha === pr.head_sha || (!pr.cross_repository && w.branch === pr.head_ref))
    .map((worktree) => ({
      worktree,
      headDiffers: worktree.head_sha !== pr.head_sha,
    }));
}
