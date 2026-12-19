import { describe, expect, it } from 'vitest';

import type { WorktreeSuggestion } from '../../api/types';
import { matchLocalBranch, matchPullRequest } from './matchWorktrees';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const wt = (path: string, branch: string | null, head_sha: string): WorktreeSuggestion => ({
  path,
  display_path: path,
  branch,
  head_sha,
});

const LIST = [
  wt('/r', 'main', SHA_A),
  wt('/w/feature', 'feature/x', SHA_B),
  wt('/w/detached', null, SHA_B),
];

describe('matchLocalBranch', () => {
  it('matches the branch name after trimming', () => {
    expect(matchLocalBranch(LIST, '  feature/x ').map((c) => c.worktree.path)).toEqual([
      '/w/feature',
    ]);
  });
  it('suggests nothing for an empty name or an unknown branch', () => {
    expect(matchLocalBranch(LIST, '  ')).toEqual([]);
    expect(matchLocalBranch(LIST, 'nope')).toEqual([]);
  });
});

describe('matchPullRequest', () => {
  const pr = {
    head_ref: 'feature/x',
    head_sha: SHA_B,
    cross_repository: false,
  };
  it('matches a same-repo PR by branch or by head sha, including detached', () => {
    expect(matchPullRequest(LIST, pr).map((c) => c.worktree.path)).toEqual([
      '/w/feature',
      '/w/detached',
    ]);
  });
  it('flags a candidate whose HEAD differs from the PR head', () => {
    const moved = { ...pr, head_sha: SHA_A };
    const got = matchPullRequest(LIST, moved);
    expect(got.map((c) => [c.worktree.path, c.headDiffers])).toEqual([
      ['/r', false],
      ['/w/feature', true],
    ]);
  });
  it('matches a fork PR by head sha only, never by its head_ref', () => {
    const fork = { head_ref: 'main', head_sha: SHA_B, cross_repository: true };
    expect(matchPullRequest(LIST, fork).map((c) => c.worktree.path)).toEqual([
      '/w/feature',
      '/w/detached',
    ]);
    const forkNoSha = {
      head_ref: 'main',
      head_sha: 'c'.repeat(40),
      cross_repository: true,
    };
    expect(matchPullRequest(LIST, forkNoSha)).toEqual([]);
  });
});
