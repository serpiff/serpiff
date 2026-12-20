import { describe, expect, it } from 'vitest';

import { canSubmit, defaultKind, infoLines, placeholderFor } from './reviewDialog';
import type { ReviewInfo } from '../api/types';
import { translator } from '../i18n';

const t = translator('en');

const baseInfo: ReviewInfo = {
  head_sha: 'a'.repeat(40),
  head_matches: true,
  author: 'someone',
  viewer: 'me',
  own_pull_request: false,
  latest: null,
  pending: null,
};

describe('infoLines', () => {
  it('shows only the spinner line while loading', () => {
    expect(
      infoLines({ t, loading: true, error: null, info: null, progress: { viewed: 0, total: 0 }, submitError: null }),
    ).toEqual([{ tone: 'muted', text: 'Checking the pull request on GitHub…' }]);
  });

  it('shows the GET error verbatim when info failed to load', () => {
    expect(
      infoLines({ t,
        loading: false,
        error: 'not found on GitHub: boom',
        info: null,
        progress: { viewed: 0, total: 0 },
        submitError: null,
      }),
    ).toEqual([{ tone: 'danger', text: 'not found on GitHub: boom' }]);
  });

  it('falls back to a generic message when info is null with no error text', () => {
    expect(
      infoLines({ t, loading: false, error: null, info: null, progress: { viewed: 0, total: 0 }, submitError: null }),
    ).toEqual([{ tone: 'danger', text: 'Failed to load the pull request from GitHub.' }]);
  });

  it('flags a head mismatch, danger, first', () => {
    const lines = infoLines({ t,
      loading: false,
      error: null,
      info: { ...baseInfo, head_matches: false },
      progress: { viewed: 3, total: 3 },
      submitError: null,
    });
    expect(lines[0]).toEqual({
      tone: 'danger',
      text: "New commits on GitHub since this session's head — refresh first.",
    });
  });

  it('shows ok progress when every file is viewed', () => {
    const lines = infoLines({ t,
      loading: false,
      error: null,
      info: baseInfo,
      progress: { viewed: 3, total: 3 },
      submitError: null,
    });
    expect(lines).toContainEqual({ tone: 'ok', text: 'All 3 files viewed.' });
  });

  it('shows warn progress when some files are unviewed, and still allows submitting', () => {
    const lines = infoLines({ t,
      loading: false,
      error: null,
      info: baseInfo,
      progress: { viewed: 1, total: 3 },
      submitError: null,
    });
    expect(lines).toContainEqual({
      tone: 'warn',
      text: '1 of 3 files viewed — you can still submit.',
    });
  });

  it('mentions a pending review, info tone', () => {
    const lines = infoLines({ t,
      loading: false,
      error: null,
      info: { ...baseInfo, pending: { comment_count: 4 } },
      progress: { viewed: 1, total: 1 },
      submitError: null,
    });
    expect(lines).toContainEqual({
      tone: 'info',
      text: 'You have a pending review on GitHub with 4 comments — it will be submitted together with this.',
    });
  });

  it('mentions own_pull_request, muted', () => {
    const lines = infoLines({ t,
      loading: false,
      error: null,
      info: { ...baseInfo, own_pull_request: true },
      progress: { viewed: 1, total: 1 },
      submitError: null,
    });
    expect(lines).toContainEqual({
      tone: 'muted',
      text: 'This is your own pull request: only Comment is possible.',
    });
  });

  it('appends a submit failure, danger, without dropping the other lines', () => {
    const lines = infoLines({ t,
      loading: false,
      error: null,
      info: baseInfo,
      progress: { viewed: 1, total: 1 },
      submitError: 'Review Can not approve your own pull request',
    });
    expect(lines).toContainEqual({
      tone: 'danger',
      text: 'GitHub refused the review: Review Can not approve your own pull request',
    });
    expect(lines).toContainEqual({ tone: 'ok', text: 'All 1 files viewed.' });
  });

  it('M4 段階 3b: warns about an unsaved line comment, naming its location', () => {
    const lines = infoLines({ t,
      loading: false,
      error: null,
      info: baseInfo,
      progress: { viewed: 1, total: 1 },
      submitError: null,
      unsavedCommentLocation: 'internal/store/memory.go L8',
    });
    expect(lines).toContainEqual({
      tone: 'warn',
      text: 'An unsaved line comment (internal/store/memory.go L8) will not be included',
    });
  });

  it('omits the unsaved-comment warning by default', () => {
    const lines = infoLines({ t,
      loading: false,
      error: null,
      info: baseInfo,
      progress: { viewed: 1, total: 1 },
      submitError: null,
    });
    expect(lines.some((l) => l.text.includes('unsaved line comment'))).toBe(false);
  });

  it('omits the unsaved-comment warning when the location is explicitly null', () => {
    const lines = infoLines({ t,
      loading: false,
      error: null,
      info: baseInfo,
      progress: { viewed: 1, total: 1 },
      submitError: null,
      unsavedCommentLocation: null,
    });
    expect(lines.some((l) => l.text.includes('unsaved line comment'))).toBe(false);
  });
});

describe('canSubmit', () => {
  it('is false while info has not loaded', () => {
    expect(canSubmit({ info: null, submitting: false, event: 'approve', body: '' })).toBe(false);
  });

  it('is false while submitting', () => {
    expect(canSubmit({ info: baseInfo, submitting: true, event: 'approve', body: '' })).toBe(false);
  });

  it('is false when the head no longer matches, even for approve', () => {
    expect(
      canSubmit({ info: { ...baseInfo, head_matches: false }, submitting: false, event: 'approve', body: '' }),
    ).toBe(false);
  });

  it('is true for approve with an empty body', () => {
    expect(canSubmit({ info: baseInfo, submitting: false, event: 'approve', body: '' })).toBe(true);
  });

  it('is false for comment with a whitespace-only body', () => {
    expect(canSubmit({ info: baseInfo, submitting: false, event: 'comment', body: '   ' })).toBe(false);
  });

  it('is true for comment with a real body', () => {
    expect(canSubmit({ info: baseInfo, submitting: false, event: 'comment', body: 'looks good' })).toBe(true);
  });

  it('is false for request_changes with an empty body', () => {
    expect(canSubmit({ info: baseInfo, submitting: false, event: 'request_changes', body: '' })).toBe(false);
  });

  it('is true for request_changes with a real body', () => {
    expect(
      canSubmit({ info: baseInfo, submitting: false, event: 'request_changes', body: 'fix this' }),
    ).toBe(true);
  });

  it('M4 段階 3b: an empty comment is still submittable when a pending line comment exists', () => {
    const withPending = { ...baseInfo, pending: { comment_count: 2 } };
    expect(canSubmit({ info: withPending, submitting: false, event: 'comment', body: '' })).toBe(true);
    expect(
      canSubmit({ info: withPending, submitting: false, event: 'request_changes', body: '' }),
    ).toBe(true);
  });

  it('still requires a body when the pending review has no comments at all', () => {
    const emptyPending = { ...baseInfo, pending: { comment_count: 0 } };
    expect(canSubmit({ info: emptyPending, submitting: false, event: 'comment', body: '' })).toBe(false);
  });
});

describe('placeholderFor', () => {
  it('marks approve optional, regardless of pending comments', () => {
    expect(placeholderFor('approve', 0, t)).toBe('Leave a comment (optional)');
    expect(placeholderFor('approve', 3, t)).toBe('Leave a comment (optional)');
  });
  it('marks comment required with no pending line comments', () => {
    expect(placeholderFor('comment', 0, t)).toBe('Leave a comment (required)');
  });
  it('marks request_changes required, with its own wording, with no pending line comments', () => {
    expect(placeholderFor('request_changes', 0, t)).toBe('What must change (required)');
  });
  it('softens comment to optional when there are pending line comments (M4 段階 3b)', () => {
    expect(placeholderFor('comment', 5, t)).toBe(
      'Leave a comment (optional — 5 line comments will be submitted)',
    );
  });
  it('softens request_changes to optional too, with its own wording', () => {
    expect(placeholderFor('request_changes', 1, t)).toBe(
      'What must change (optional — 1 line comments will be submitted)',
    );
  });
});

describe('defaultKind', () => {
  it('is comment before info is loaded', () => {
    expect(defaultKind(null)).toBe('comment');
  });
  it("is comment for someone else's pull request too (no jump once info arrives)", () => {
    expect(defaultKind(baseInfo)).toBe('comment');
  });
  it('is comment for your own pull request', () => {
    expect(defaultKind({ ...baseInfo, own_pull_request: true })).toBe('comment');
  });
});

describe('infoLines with the pending list', () => {
  const params = {
    loading: false,
    error: null,
    info: { ...baseInfo, pending: { comment_count: 3 } },
    progress: { viewed: 3, total: 3 },
    submitError: null,
  };
  const note = (pendingList?: 'loading' | 'failed' | number) =>
    infoLines({ t, ...params, pendingList }).some((l) => l.text.startsWith('You have a pending review'));

  it('keeps the pending-count line without the list, or when it failed', () => {
    expect(note()).toBe(true);
    expect(note('failed')).toBe(true);
  });

  it('leaves it out while the list loads and when the list has the same count', () => {
    expect(note('loading')).toBe(false);
    expect(note(3)).toBe(false);
  });

  it('keeps it for an empty list or a different count', () => {
    expect(note(0)).toBe(true);
    expect(note(2)).toBe(true);
  });
});
