import { describe, expect, it } from 'vitest';

import type { RepoRecord, SessionRecord } from '../api/types';
import { groupByRepo } from './sessionGroups';

function aRepo(overrides: Partial<RepoRecord>): RepoRecord {
  return {
    id: 1,
    develop_position: null,
    path: '/repos/1',
    owner: 'acme',
    name: 'widgets',
    worktree_root: null,
    created_at: '2024-01-01T00:00:00.000Z',
    effective_worktree_root: '/worktrees',
    develop_worktree_dir: '/home/u/serpiff/workspaces/r',
    develop_worktree_dir_display: '~/serpiff/workspaces/r',
    clone_branch: null,
    clone_session_id: null,
    clone_missing: false,
    display_path: '~/repos/1',
    default_base_ref: 'origin/main',
    default_base_ref_source: 'origin_head',
    setup_script: null,
    ...overrides,
  };
}

function aSession(overrides: Partial<SessionRecord>): SessionRecord {
  return {
    id: 1,
    develop_position: null,
    repo_id: 1,
    kind: { type: 'pull_request', number: 42 },
    title: null,
    base_ref: 'origin/main',
    head_sha: 'a'.repeat(40),
    head_unborn: false,
    merge_base_sha: 'b'.repeat(40),
    worktree_path: '/worktrees/1',
    worktree_mode: 'managed',
    develop: false,
    branch_pr: null,
    branch_pr_branch: null,
    develop_owns_branch: false,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    last_opened_at: '2024-01-01T00:00:00.000Z',
    remote_head: null,
    review_state: null,
    pr_state: null,
    pr_draft: null,
    checks_state: null,
    checks_sha: null,
    conflict_state: null,
    conflict_sha: null,
    head_label: null,
    setup: null,
    ...overrides,
  };
}

describe('groupByRepo', () => {
  it('includes a repo with zero sessions', () => {
    const repos = [aRepo({ id: 1, owner: 'acme', name: 'widgets' })];
    const groups = groupByRepo([], repos);
    expect(groups).toEqual([{ repo: repos[0], sessions: [] }]);
  });

  it('sorts groups by their newest session last_opened_at, descending', () => {
    const r1 = aRepo({ id: 1, owner: 'a', name: 'x' });
    const r2 = aRepo({ id: 2, owner: 'b', name: 'x' });
    const s1 = aSession({ id: 1, repo_id: 1, last_opened_at: '2024-03-01T00:00:00.000Z' });
    const s2 = aSession({ id: 2, repo_id: 2, last_opened_at: '2024-02-01T00:00:00.000Z' });
    const s3 = aSession({ id: 3, repo_id: 2, last_opened_at: '2024-04-01T00:00:00.000Z' });
    const groups = groupByRepo([s1, s2, s3], [r1, r2]);
    expect(groups.map((g) => g.repo.id)).toEqual([2, 1]);
  });

  it('sorts sessions by last_opened_at descending, ties by id descending', () => {
    const repo = aRepo({ id: 1 });
    const old = aSession({ id: 5, last_opened_at: '2024-01-01T00:00:00.000Z' });
    const tieLow = aSession({ id: 1, last_opened_at: '2024-02-01T00:00:00.000Z' });
    const tieHigh = aSession({ id: 2, last_opened_at: '2024-02-01T00:00:00.000Z' });
    const groups = groupByRepo([old, tieLow, tieHigh], [repo]);
    expect(groups[0].sessions.map((s) => s.id)).toEqual([2, 1, 5]);
  });

  it('uses created_at for an empty repo and mixes it with non-empty repos', () => {
    const used = aRepo({ id: 1, created_at: '2024-01-01T00:00:00.000Z' });
    const freshEmpty = aRepo({ id: 2, created_at: '2024-06-01T00:00:00.000Z' });
    const oldEmpty = aRepo({ id: 3, created_at: '2023-01-01T00:00:00.000Z' });
    const s = aSession({ id: 1, repo_id: 1, last_opened_at: '2024-03-01T00:00:00.000Z' });
    const groups = groupByRepo([s], [used, freshEmpty, oldEmpty]);
    expect(groups.map((g) => g.repo.id)).toEqual([2, 1, 3]);
  });

  it('drops sessions whose repo is not in the given repo list', () => {
    const repo = aRepo({ id: 1 });
    const known = aSession({ id: 1, repo_id: 1 });
    const unknown = aSession({ id: 2, repo_id: 999 });
    const groups = groupByRepo([known, unknown], [repo]);
    expect(groups).toHaveLength(1);
    expect(groups[0].sessions).toEqual([known]);
  });

  it('does not mutate the input sessions array', () => {
    const repo = aRepo({ id: 1 });
    const a = aSession({ id: 1, last_opened_at: '2024-01-01T00:00:00.000Z' });
    const b = aSession({ id: 2, last_opened_at: '2024-02-01T00:00:00.000Z' });
    const input = [a, b];
    groupByRepo(input, [repo]);
    expect(input).toEqual([a, b]);
    expect(input[0]).toBe(a);
    expect(input[1]).toBe(b);
  });

  it('places interleaved sessions into their own groups', () => {
    const r1 = aRepo({ id: 1, owner: 'a', name: 'x' });
    const r2 = aRepo({ id: 2, owner: 'b', name: 'x' });
    const a1 = aSession({ id: 1, repo_id: 1, last_opened_at: '2024-01-01T00:00:00.000Z' });
    const b1 = aSession({ id: 2, repo_id: 2, last_opened_at: '2024-01-02T00:00:00.000Z' });
    const a2 = aSession({ id: 3, repo_id: 1, last_opened_at: '2024-01-03T00:00:00.000Z' });
    const groups = groupByRepo([a1, b1, a2], [r1, r2]);
    expect(groups.map((g) => g.repo.id)).toEqual([1, 2]);
    expect(groups[0].sessions).toEqual([a2, a1]);
    expect(groups[1].sessions).toEqual([b1]);
  });

  it('breaks a tie between groups by repo id, descending', () => {
    const r1 = aRepo({ id: 1, owner: 'a', name: 'x' });
    const r2 = aRepo({ id: 2, owner: 'b', name: 'x' });
    const at = '2024-05-01T00:00:00.000Z';
    const s1 = aSession({ id: 1, repo_id: 1, last_opened_at: at });
    const s2 = aSession({ id: 2, repo_id: 2, last_opened_at: at });
    expect(groupByRepo([s1, s2], [r1, r2]).map((g) => g.repo.id)).toEqual([2, 1]);
  });
});
