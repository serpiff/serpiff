import { describe, expect, it } from 'vitest';

import type { SessionKind } from '../api/types';
import { developConflictMark } from './sessionConflictMark';

const branch = {
  kind: { type: 'local_branch' as const, name: 'noi/x' } as SessionKind,
  develop: true,
  pr_state: null,
  head_sha: 'own',
  conflict_state: 'conflicting' as const,
  conflict_sha: 'aaa' as string | null,
  branch_pr: { number: 1, title: 'T', state: 'open' as const, head_sha: 'aaa' as string | null },
};
const pull = {
  ...branch,
  kind: { type: 'pull_request', number: 1 } as SessionKind,
  pr_state: 'open' as 'open' | 'merged' | 'closed' | null,
  head_sha: 'aaa',
  branch_pr: null,
};

describe('developConflictMark', () => {
  it('shows for a branch whose open or draft PR conflicts at its head', () => {
    expect(developConflictMark(branch)).toBe(true);
    expect(developConflictMark({ ...branch, branch_pr: { ...branch.branch_pr, state: 'draft' } })).toBe(true);
  });
  it('shows for an adopted PR (open or not read yet)', () => {
    expect(developConflictMark(pull)).toBe(true);
    expect(developConflictMark({ ...pull, pr_state: null })).toBe(true);
  });
  it('hides mergeable and not read', () => {
    expect(developConflictMark({ ...branch, conflict_state: 'mergeable' })).toBe(false);
    expect(developConflictMark({ ...branch, conflict_state: null, conflict_sha: null })).toBe(false);
    expect(developConflictMark({ ...branch, conflict_sha: null })).toBe(false);
  });
  it('hides a result read for another head', () => {
    expect(developConflictMark({ ...branch, conflict_sha: 'bbb' })).toBe(false);
    expect(developConflictMark({ ...branch, head_sha: 'aaa', conflict_sha: 'bbb' })).toBe(false);
    expect(developConflictMark({ ...pull, conflict_sha: 'bbb' })).toBe(false);
    // The branch's own head is not the PR's head.
    expect(developConflictMark({ ...branch, conflict_sha: 'own' })).toBe(false);
  });
  it('hides merged / closed PRs and no PR', () => {
    expect(developConflictMark({ ...branch, branch_pr: { ...branch.branch_pr, state: 'merged' } })).toBe(false);
    expect(developConflictMark({ ...branch, branch_pr: { ...branch.branch_pr, state: 'closed' } })).toBe(false);
    expect(developConflictMark({ ...branch, branch_pr: { ...branch.branch_pr, head_sha: null } })).toBe(false);
    expect(developConflictMark({ ...branch, branch_pr: null })).toBe(false);
    expect(developConflictMark({ ...pull, pr_state: 'merged' })).toBe(false);
    expect(developConflictMark({ ...pull, pr_state: 'closed' })).toBe(false);
  });
  it('hides a session that is not Develop', () => {
    expect(developConflictMark({ ...branch, develop: false })).toBe(false);
  });
});
