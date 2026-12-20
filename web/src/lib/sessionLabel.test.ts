import { describe, expect, it } from 'vitest';

import type { SessionRecord } from '../api/types';
import { sessionKindLabel, sessionTitle } from './sessionLabel';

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

describe('sessionKindLabel', () => {
  it('renders a pull_request session as #N', () => {
    expect(sessionKindLabel({ type: 'pull_request', number: 42 })).toBe('#42');
  });

  it('renders a local_branch session as its branch name', () => {
    expect(sessionKindLabel({ type: 'local_branch', name: 'feature/x' })).toBe('feature/x');
  });
});

describe('sessionTitle', () => {
  it('appends the PR title after #N when known', () => {
    const session = aSession({
      kind: { type: 'pull_request', number: 42 },
      title: 'Fix the thing',
    });
    expect(sessionTitle(session)).toBe('#42 Fix the thing');
  });

  it('falls back to just #N when the PR title is not yet known', () => {
    const session = aSession({ kind: { type: 'pull_request', number: 42 }, title: null });
    expect(sessionTitle(session)).toBe('#42');
  });

  it('renders a local_branch session as just its branch name, even if title were set', () => {
    const session = aSession({
      kind: { type: 'local_branch', name: 'feature/x' },
      title: 'ignored',
    });
    expect(sessionTitle(session)).toBe('feature/x');
  });

  it('treats an empty-string title the same as unknown', () => {
    const session = aSession({ kind: { type: 'pull_request', number: 7 }, title: '' });
    expect(sessionTitle(session)).toBe('#7');
  });
});
