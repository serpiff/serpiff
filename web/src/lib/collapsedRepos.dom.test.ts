// @vitest-environment happy-dom
//
// The folded repos of the Review session list and the Develop worktree list (Issue #343, #1502): one load / persist pair, two keys.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLAPSED_REPOS_KEY,
  DEVELOP_COLLAPSED_REPOS_KEY,
  loadRepoIdSet,
  persistRepoIdSet,
  withRepoCollapsed,
} from './collapsedRepos';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('collapsedRepos', () => {
  it('keeps the Develop list\'s set under its own key', () => {
    expect(DEVELOP_COLLAPSED_REPOS_KEY).toBe('serpiff-develop-collapsed-repos');
    expect(COLLAPSED_REPOS_KEY).toBe('serpiff-collapsed-repos');
  });

  it('reads nothing folded without a key, from malformed JSON or a non-array', () => {
    expect(loadRepoIdSet(DEVELOP_COLLAPSED_REPOS_KEY).size).toBe(0);
    localStorage.setItem(DEVELOP_COLLAPSED_REPOS_KEY, '{oops');
    expect(loadRepoIdSet(DEVELOP_COLLAPSED_REPOS_KEY).size).toBe(0);
    localStorage.setItem(DEVELOP_COLLAPSED_REPOS_KEY, '{"a":1}');
    expect(loadRepoIdSet(DEVELOP_COLLAPSED_REPOS_KEY).size).toBe(0);
  });

  it('keeps only the numbers of a stored array', () => {
    localStorage.setItem(DEVELOP_COLLAPSED_REPOS_KEY, JSON.stringify([1, 'x', 3, null]));
    expect([...loadRepoIdSet(DEVELOP_COLLAPSED_REPOS_KEY)]).toEqual([1, 3]);
  });

  it('round-trips per key without touching the other', () => {
    persistRepoIdSet(DEVELOP_COLLAPSED_REPOS_KEY, new Set([2, 5]));
    expect([...loadRepoIdSet(DEVELOP_COLLAPSED_REPOS_KEY)]).toEqual([2, 5]);
    expect(localStorage.getItem(COLLAPSED_REPOS_KEY)).toBeNull();
    persistRepoIdSet(COLLAPSED_REPOS_KEY, new Set([7]));
    expect([...loadRepoIdSet(COLLAPSED_REPOS_KEY)]).toEqual([7]);
    expect([...loadRepoIdSet(DEVELOP_COLLAPSED_REPOS_KEY)]).toEqual([2, 5]);
  });

  it('withRepoCollapsed returns prev when nothing changes', () => {
    const prev = new Set([1]);
    expect(withRepoCollapsed(prev, 1, true)).toBe(prev);
    expect(withRepoCollapsed(prev, 2, false)).toBe(prev);
    expect([...withRepoCollapsed(prev, 2, true)]).toEqual([1, 2]);
    expect([...withRepoCollapsed(prev, 1, false)]).toEqual([]);
  });
});
