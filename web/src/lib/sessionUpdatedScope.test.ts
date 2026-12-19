import { describe, expect, it } from 'vitest';

import { sessionUpdatedScope, waitsForSessionLoad } from './sessionUpdatedScope';
import type { SessionInfo } from '../api/types';

function aSessionInfo(state: SessionInfo['github_sync']['state'], worktreeStatus: SessionInfo['worktree_status'] = 'ok'): SessionInfo {
  return {
    id: 1,
    develop_position: null,
    repo_id: 1,
    kind: { type: 'pull_request', number: 1 },
    title: null,
    base_ref: 'origin/main',
    head_sha: 'a'.repeat(40),
    head_unborn: false,
    merge_base_sha: 'b'.repeat(40),
    worktree_path: '/wt',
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
    worktree_status: worktreeStatus,
    worktree_update_skipped: null,
    github_sync: { enabled: true, state, error: null },
    pr_candidate: null,
    auto_update: true,
    polled_at: null,
    poll_error: null,
    setup: null,
    viewed_patterns_pending: false,
  };
}

describe('sessionUpdatedScope', () => {
  it('is "info" when nothing is cached yet', () => {
    expect(sessionUpdatedScope(undefined)).toBe('info');
  });

  it('is "all" when the cached session was still importing', () => {
    expect(sessionUpdatedScope(aSessionInfo('import'))).toBe('all');
  });

  it('is "all" when the cached session\'s worktree was missing (Issue #356)', () => {
    expect(sessionUpdatedScope(aSessionInfo('clean', 'missing'))).toBe('all');
  });

  it('is "info" when the cached session was pending', () => {
    expect(sessionUpdatedScope(aSessionInfo('pending'))).toBe('info');
  });

  it('is "info" when the cached session was clean', () => {
    expect(sessionUpdatedScope(aSessionInfo('clean'))).toBe('info');
  });
});

describe('sessionUpdatedScope without a worktree yet (docs/design.md §42)', () => {
  it('is "all" when the cached session was preparing or unassigned', () => {
    expect(sessionUpdatedScope(aSessionInfo('clean', 'preparing'))).toBe('all');
    expect(sessionUpdatedScope(aSessionInfo('clean', 'unassigned'))).toBe('all');
  });
});

describe('waitsForSessionLoad (Issue #1231)', () => {
  const withError = (info: SessionInfo): SessionInfo => ({ ...info, github_sync: { ...info.github_sync, error: 'boom' } });

  it('waits while importing without a recorded failure', () => {
    expect(waitsForSessionLoad(aSessionInfo('import'))).toBe(true);
  });

  it('does not wait for an import that recorded a failure', () => {
    expect(waitsForSessionLoad(withError(aSessionInfo('import')))).toBe(false);
  });

  it('waits for a worktree that is not there yet, whatever the sync error', () => {
    for (const status of ['preparing', 'unassigned', 'missing'] as const) {
      expect(waitsForSessionLoad(aSessionInfo('clean', status))).toBe(true);
      expect(waitsForSessionLoad(withError(aSessionInfo('clean', status)))).toBe(true);
      expect(waitsForSessionLoad(withError(aSessionInfo('import', status)))).toBe(true);
    }
  });

  it('does not wait for a clean or pending session', () => {
    expect(waitsForSessionLoad(aSessionInfo('clean'))).toBe(false);
    expect(waitsForSessionLoad(aSessionInfo('pending'))).toBe(false);
  });

  it('does not look at github_sync.enabled', () => {
    const info = aSessionInfo('import');
    expect(waitsForSessionLoad({ ...info, github_sync: { ...info.github_sync, enabled: false } })).toBe(true);
  });
});
