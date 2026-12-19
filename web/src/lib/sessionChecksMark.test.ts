import { describe, expect, it } from 'vitest';

import type { SessionKind } from '../api/types';
import { developChecksMark, sessionChecksMark } from './sessionChecksMark';

const base = {
  kind: { type: 'pull_request' as const, number: 1 },
  pr_state: 'open' as const,
  head_sha: 'aaa',
  checks_state: 'failing' as const,
  checks_sha: 'aaa',
};

describe('sessionChecksMark', () => {
  it('shows the three strong states', () => {
    expect(sessionChecksMark(base)).toBe('failing');
    expect(sessionChecksMark({ ...base, checks_state: 'pending' })).toBe('pending');
    expect(sessionChecksMark({ ...base, checks_state: 'success' })).toBe('success');
  });
  it('shows for a PR whose state is not read yet', () => {
    expect(sessionChecksMark({ ...base, pr_state: null })).toBe('failing');
  });
  it('hides neutral and not-read', () => {
    expect(sessionChecksMark({ ...base, checks_state: 'neutral' })).toBeNull();
    expect(sessionChecksMark({ ...base, checks_state: null, checks_sha: null })).toBeNull();
  });
  it('hides merged and closed', () => {
    expect(sessionChecksMark({ ...base, pr_state: 'merged' })).toBeNull();
    expect(sessionChecksMark({ ...base, pr_state: 'closed' })).toBeNull();
  });
  it('hides a result read for another commit', () => {
    expect(sessionChecksMark({ ...base, checks_sha: 'bbb' })).toBeNull();
  });
  it('hides a result with no commit recorded', () => {
    expect(sessionChecksMark({ ...base, checks_sha: null })).toBeNull();
  });
  it('hides local branches', () => {
    const kind: SessionKind = { type: 'local_branch', name: 'feature/x' };
    expect(sessionChecksMark({ ...base, kind })).toBeNull();
  });
});

describe('developChecksMark', () => {
  const branch = {
    kind: { type: 'local_branch' as const, name: 'noi/x' },
    pr_state: null,
    head_sha: 'own',
    checks_state: 'failing' as const,
    checks_sha: 'prhead',
    branch_pr: { number: 1, title: 't', state: 'open' as const, head_sha: 'prhead' },
  };
  it('reads a branch by its PR head, not its own head', () => {
    expect(developChecksMark(branch)).toBe('failing');
    expect(developChecksMark({ ...branch, checks_sha: 'own' })).toBeNull();
    expect(developChecksMark({ ...branch, checks_state: 'pending' })).toBe('pending');
    expect(developChecksMark({ ...branch, checks_state: 'success' })).toBe('success');
  });
  it('shows for a draft PR only besides open', () => {
    expect(developChecksMark({ ...branch, branch_pr: { ...branch.branch_pr, state: 'draft' } })).toBe('failing');
    expect(developChecksMark({ ...branch, branch_pr: { ...branch.branch_pr, state: 'merged' } })).toBeNull();
    expect(developChecksMark({ ...branch, branch_pr: { ...branch.branch_pr, state: 'closed' } })).toBeNull();
  });
  it('hides with no PR, no PR head, no result, neutral', () => {
    expect(developChecksMark({ ...branch, branch_pr: null })).toBeNull();
    expect(developChecksMark({ ...branch, branch_pr: { ...branch.branch_pr, head_sha: null }, checks_sha: null })).toBeNull();
    expect(developChecksMark({ ...branch, checks_state: null, checks_sha: null })).toBeNull();
    expect(developChecksMark({ ...branch, checks_state: 'neutral' })).toBeNull();
  });
  it('is Review\'s rule for an adopted pull request', () => {
    const pull = { ...base, branch_pr: null };
    expect(developChecksMark(pull)).toBe('failing');
    expect(developChecksMark({ ...pull, pr_state: 'merged' })).toBeNull();
    expect(developChecksMark({ ...pull, checks_sha: 'old' })).toBeNull();
  });
});
