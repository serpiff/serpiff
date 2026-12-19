// The Worktree field's default for a Local branch (docs/design.md §1
// 「Local branch の Worktree の既定」): a branch name that exactly matches a
// worktree's branch selects `Existing path` with that worktree's path, and
// anything else is `Managed`. It follows the branch name until the user
// changes Worktree by hand (or picks a branch row / confirms a different name
// in the branch picker, which resumes it). Pure, so the rule is testable
// without the form.

import type { WorktreeSuggestion } from '../../api/types';

export type WorktreeMode = 'managed' | 'external';

/** The Worktree field's state. `mode`/`path` are what the user (or a
 * materialized default) set; while `following` and Target is Local branch
 * they are not what is shown — see [`effectiveWorktree`]. */
export interface WorktreeState {
  following: boolean;
  mode: WorktreeMode;
  path: string;
}

export const INITIAL_WORKTREE_STATE: WorktreeState = {
  following: true,
  mode: 'managed',
  path: '',
};

export interface EffectiveWorktree {
  mode: WorktreeMode;
  path: string;
  /** Set when the default made it `Existing path`: the branch whose worktree
   * is used (for the "Using the existing worktree of …" line). */
  defaultedFor: string | null;
}

/** The worktree checked out on exactly `branchName` (trimmed), if any. A
 * missing list (not loaded, or failed) has none. */
export function matchWorktreeForBranch(
  worktrees: readonly WorktreeSuggestion[] | undefined,
  branchName: string,
): WorktreeSuggestion | null {
  const name = branchName.trim();
  if (!worktrees || name.length === 0) return null;
  return worktrees.find((w) => w.branch === name) ?? null;
}

/** What the field shows. For a Pull request, or once the user took over, the
 * stored values; otherwise the default for `branchName`. */
export function effectiveWorktree(
  state: WorktreeState,
  isLocalBranch: boolean,
  worktrees: readonly WorktreeSuggestion[] | undefined,
  branchName: string,
): EffectiveWorktree {
  if (isLocalBranch && state.following) {
    const match = matchWorktreeForBranch(worktrees, branchName);
    return match
      ? { mode: 'external', path: match.path, defaultedFor: match.branch }
      : { mode: 'managed', path: state.path, defaultedFor: null };
  }
  return { mode: state.mode, path: state.path, defaultedFor: null };
}

/** The user changed Worktree by hand: store what was shown with `patch` on
 * top, and stop following. */
export function changeWorktreeByHand(
  shown: EffectiveWorktree,
  patch: Partial<Pick<WorktreeState, 'mode' | 'path'>>,
): WorktreeState {
  return { following: false, mode: shown.mode, path: shown.path, ...patch };
}

/** Switching Target to Pull request: a value the user chose stays as shown,
 * but one the default put in (`defaultedFor`) goes back to `Managed` — it is
 * the user's own checkout, which must not silently carry over to someone
 * else's PR. The path stays in the state. Still following. */
export function keepShownWorktree(state: WorktreeState, shown: EffectiveWorktree): WorktreeState {
  return {
    ...state,
    mode: shown.defaultedFor !== null ? 'managed' : shown.mode,
    path: shown.path,
  };
}

/** Picking a branch row: the default applies again. */
export function resumeFollowing(state: WorktreeState): WorktreeState {
  return { ...state, following: true };
}
