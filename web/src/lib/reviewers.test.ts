import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import { translator } from '../i18n';
import type { Reviewer, ReviewerCandidate } from '../api/types';
import {
  candidatesBody,
  notAddedText,
  reviewerAction,
  reviewerBody,
  reviewerName,
  reviewerRowKey,
  reviewersCounts,
  reviewRequestErrorText,
  suggestedReasonText,
  visibleCandidates,
} from './reviewers';

const tEn = translator('en');

function reviewer(over: Partial<Reviewer> = {}): Reviewer {
  return { kind: 'user', login: 'mika', name: null, avatar_url: null, state: 'awaiting', as_code_owner: false, is_viewer: false, ...over };
}
function candidate(login: string, over: Partial<ReviewerCandidate> = {}): ReviewerCandidate {
  return { kind: 'user', login, name: null, avatar_url: null, suggested_reason: null, recent: false, ...over };
}

describe('reviewersCounts', () => {
  it('counts approved, changes requested and awaiting in that order and leaves a zero out', () => {
    const rows = [reviewer({ state: 'approved' }), reviewer({ state: 'approved' }), reviewer({ state: 'awaiting' }), reviewer({ state: 'commented' })];
    expect(reviewersCounts(rows).map((c) => `${c.mark}${c.count}`)).toEqual(['✓2', '●1']);
  });

  it('is empty when no row counts (Commented has no count)', () => {
    expect(reviewersCounts([])).toEqual([]);
    expect(reviewersCounts([reviewer({ state: 'commented' })])).toEqual([]);
  });
});

describe('reviewerAction', () => {
  it('× for a pending request, ↻ for a finished review', () => {
    expect(reviewerAction(reviewer({ state: 'awaiting' }))).toBe('remove');
    for (const state of ['approved', 'changes_requested', 'commented'] as const) {
      expect(reviewerAction(reviewer({ state }))).toBe('re-request');
    }
  });

  it('nothing for a Bot or a hidden Team, and no ↻ for the viewer', () => {
    expect(reviewerAction(reviewer({ kind: 'bot' }))).toBeNull();
    expect(reviewerAction(reviewer({ kind: 'bot', state: 'approved' }))).toBeNull();
    expect(reviewerAction(reviewer({ kind: 'hidden_team', login: '' }))).toBeNull();
    expect(reviewerAction(reviewer({ state: 'approved', is_viewer: true }))).toBeNull();
    expect(reviewerAction(reviewer({ state: 'awaiting', is_viewer: true }))).toBe('remove');
  });
});

describe('names, keys and bodies', () => {
  it('names a hidden Team with no login "Team (not visible)"', () => {
    expect(reviewerName({ kind: 'hidden_team', login: '' }, tEn)).toBe('Team (not visible)');
    expect(reviewerName({ kind: 'hidden_team', login: 'ent/x' }, tEn)).toBe('ent/x');
    expect(reviewerName({ kind: 'user', login: 'mika' }, tEn)).toBe('mika');
  });

  it('mixes the position into the key of a hidden Team only', () => {
    expect(reviewerRowKey({ kind: 'hidden_team', login: '' }, 0)).not.toBe(reviewerRowKey({ kind: 'hidden_team', login: '' }, 1));
    expect(reviewerRowKey({ kind: 'user', login: 'Mika' }, 3)).toBe(reviewerRowKey({ kind: 'user', login: 'mika' }, 9));
  });

  it('puts a Team in teams and anyone else in users', () => {
    expect(reviewerBody({ kind: 'team', login: 'acme/core' })).toEqual({ users: [], teams: ['acme/core'] });
    expect(reviewerBody({ kind: 'user', login: 'mika' })).toEqual({ users: ['mika'], teams: [] });
    expect(candidatesBody([candidate('a'), candidate('acme/core', { kind: 'team' }), candidate('b')])).toEqual({
      users: ['a', 'b'],
      teams: ['acme/core'],
    });
  });
});

describe('candidates', () => {
  it('words the suggestion reasons', () => {
    expect(suggestedReasonText('commenter', tEn)).toBe('Commented on this PR');
    expect(suggestedReasonText('author', tEn)).toBe('Changed these files');
    expect(suggestedReasonText('both', tEn)).toBe('Commented on this PR · Changed these files');
    expect(suggestedReasonText(null, tEn)).toBeNull();
  });

  it('drops the author and pending requests, not finished reviewers', () => {
    const rows = [reviewer({ login: 'Waiting' }), reviewer({ kind: 'team', login: 'acme/core' }), reviewer({ login: 'done', state: 'approved' })];
    const items = [candidate('author'), candidate('waiting'), candidate('acme/core', { kind: 'team' }), candidate('done'), candidate('new')];
    expect(visibleCandidates(items, 'Author', rows).map((c) => c.login)).toEqual(['done', 'new']);
  });

  it('keeps the order and the recent flag, and drops a pending person from Recent too', () => {
    const items = [candidate('ken', { recent: true }), candidate('waiting', { recent: true }), candidate('new')];
    const kept = visibleCandidates(items, null, [reviewer({ login: 'waiting' })]);
    expect(kept.map((c) => [c.login, c.recent])).toEqual([['ken', true], ['new', false]]);
  });
});

describe('messages', () => {
  it('words a 422 as GitHub’s refusal and anything else as a failure', () => {
    expect(reviewRequestErrorText(new ApiError(422, 'nope'), tEn)).toBe('GitHub refused the review request: nope');
    expect(reviewRequestErrorText(new ApiError(502, 'down'), tEn)).toBe('Failed to request reviews: down');
    expect(reviewRequestErrorText(new Error('x'), tEn)).toBe('Failed to request reviews: x');
  });

  it('names who GitHub did not add', () => {
    expect(notAddedText(['a', 'b'], tEn)).toBe("GitHub didn't add: a, b. They may not have access to this repository.");
  });
});
