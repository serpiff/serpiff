import { describe, expect, it } from 'vitest';

import type { WorktreeSuggestion } from '../../api/types';
import {
  INITIAL_WORKTREE_STATE,
  changeWorktreeByHand,
  effectiveWorktree,
  keepShownWorktree,
  matchWorktreeForBranch,
  resumeFollowing,
} from './worktreeDefault';

const wt = (path: string, branch: string | null): WorktreeSuggestion => ({
  path,
  display_path: path,
  branch,
  head_sha: 'a'.repeat(40),
});
const LIST = [wt('/r', 'main'), wt('/w/x', 'feature/x'), wt('/w/d', null)];
const show = (
  state = INITIAL_WORKTREE_STATE,
  name = '',
  list: WorktreeSuggestion[] | undefined = LIST,
  local = true,
) => effectiveWorktree(state, local, list, name);

describe('matchWorktreeForBranch', () => {
  it('matches the trimmed name exactly', () => {
    expect(matchWorktreeForBranch(LIST, ' feature/x ')?.path).toBe('/w/x');
    expect(matchWorktreeForBranch(LIST, 'feature')).toBeNull();
    expect(matchWorktreeForBranch(LIST, '  ')).toBeNull();
  });
  it('has no match without a list', () => {
    expect(matchWorktreeForBranch(undefined, 'main')).toBeNull();
  });
});

describe('effectiveWorktree', () => {
  it('uses Existing path with the worktree path on a match', () => {
    expect(show(undefined, 'feature/x')).toEqual({
      mode: 'external',
      path: '/w/x',
      defaultedFor: 'feature/x',
    });
  });
  it('goes back to Managed when the name stops matching', () => {
    expect(show(undefined, 'feature/xy').mode).toBe('managed');
    expect(show(undefined, '').mode).toBe('managed');
  });
  it('is Managed while the list is missing (not loaded or failed)', () => {
    expect(
      effectiveWorktree(INITIAL_WORKTREE_STATE, true, undefined, 'feature/x').mode,
    ).toBe('managed');
  });
  it('does not apply to a pull request', () => {
    expect(show(undefined, 'feature/x', LIST, false).mode).toBe('managed');
  });
  it('stops following after a hand change', () => {
    const shown = show(undefined, 'feature/x');
    const state = changeWorktreeByHand(shown, { mode: 'managed' });
    expect(show(state, 'feature/x').mode).toBe('managed');
    expect(show(state, 'main').mode).toBe('managed');
    const typed = changeWorktreeByHand(show(state, 'main'), { mode: 'external', path: '/own' });
    expect(show(typed, 'main')).toEqual({ mode: 'external', path: '/own', defaultedFor: null });
  });
  it('keeps the shown path when the user switches to Existing path by hand', () => {
    const shown = show(undefined, 'feature/x');
    expect(changeWorktreeByHand(shown, { mode: 'external' }).path).toBe('/w/x');
  });
  it('follows again after picking a branch row', () => {
    const state = changeWorktreeByHand(show(undefined, 'main'), { mode: 'managed' });
    expect(show(resumeFollowing(state), 'main').mode).toBe('external');
  });
  it('does not carry a defaulted Existing path over to a pull request', () => {
    const shown = show(undefined, 'feature/x');
    const state = keepShownWorktree(INITIAL_WORKTREE_STATE, shown);
    expect(effectiveWorktree(state, false, LIST, 'feature/x')).toMatchObject({
      mode: 'managed',
      path: '/w/x',
      defaultedFor: null,
    });
    // Back to Local branch: the default applies again while following.
    expect(effectiveWorktree(state, true, LIST, 'feature/x').mode).toBe('external');
    expect(effectiveWorktree(state, true, LIST, 'zzz').mode).toBe('managed');
  });
  it('carries a hand-chosen value over to a pull request', () => {
    const own = changeWorktreeByHand(show(undefined, 'main'), { mode: 'external', path: '/own' });
    const state = keepShownWorktree(own, show(own, 'main'));
    expect(effectiveWorktree(state, false, LIST, 'main')).toMatchObject({
      mode: 'external',
      path: '/own',
    });
  });
  it('keeps the stored path when picking resumes following with a name that has no worktree', () => {
    const own = changeWorktreeByHand(show(undefined, 'main'), { mode: 'external', path: '/own' });
    const resumed = resumeFollowing(own);
    expect(show(resumed, 'nothing')).toEqual({ mode: 'managed', path: '/own', defaultedFor: null });
  });
});
