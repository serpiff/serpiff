import { afterEach, describe, expect, it } from 'vitest';

import type { ReviewRequestEntry } from '../api/types';
import { useAppStore } from '../store';
import {
  createSessionBodyFor,
  groupReviewRequests,
  openSessionFromReviewRequests,
  reviewRequestCount,
  reviewRequestNewCount,
  reviewRequestsHeading,
  reviewRequestsLabel,
  seenItemsFor,
  withReviewRequestDismissed,
  withReviewRequestFlags,
  withReviewRequestsSeen,
} from './reviewRequests';
import { translator } from '../i18n';

const t = translator('en');

function entry(
  repo_id: number,
  number: number,
  name = `r${repo_id}`,
  flags: { new?: boolean; dismissed?: boolean } = {},
): ReviewRequestEntry {
  return {
    repo_id,
    owner: 'noi',
    name,
    number,
    title: `PR ${number}`,
    draft: false,
    updated_at: '2026-10-06T00:00:00Z',
    author: null,
    session_id: null,
    requested_at: '2026-10-05T00:00:00Z',
    new: flags.new ?? false,
    dismissed: flags.dismissed ?? false,
  };
}

describe('reviewRequestCount', () => {
  it('is undefined with no value, else the rows that are not dismissed (not total)', () => {
    expect(reviewRequestCount(undefined)).toBeUndefined();
    expect(reviewRequestCount({ items: [entry(1, 1), entry(1, 2)], total: 87 })).toBe(2);
    expect(reviewRequestCount({ items: [entry(1, 1), entry(1, 2, 'r1', { dismissed: true })], total: 2 })).toBe(1);
  });

  it('is 0 when everything is dismissed or there are no rows', () => {
    expect(reviewRequestCount({ items: [entry(1, 1, 'r1', { dismissed: true })], total: 1 })).toBe(0);
    expect(reviewRequestCount({ items: [], total: 0 })).toBe(0);
  });
});

describe('reviewRequestsLabel', () => {
  it('always uses the plural', () => {
    expect(reviewRequestsLabel(1, 0, t)).toBe('1 review requests');
    expect(reviewRequestsLabel(3, 0, t)).toBe('3 review requests');
  });

  it('adds how many are new when there is a red dot', () => {
    expect(reviewRequestsLabel(3, 2, t)).toBe('3 review requests, 2 new');
    expect(reviewRequestsLabel(3, 0, t)).toBe('3 review requests');
  });

  it('says there are none at 0', () => {
    expect(reviewRequestsLabel(0, 0, t)).toBe('No review requests');
  });
});

describe('reviewRequestNewCount', () => {
  it('counts the new rows; 0 with no value', () => {
    expect(reviewRequestNewCount(undefined)).toBe(0);
    expect(reviewRequestNewCount({ items: [entry(1, 1), entry(1, 2, 'r1', { new: true })], total: 2 })).toBe(1);
  });

  it('never counts a dismissed row, even one flagged new', () => {
    expect(reviewRequestNewCount({ items: [entry(1, 1, 'r1', { new: true, dismissed: true })], total: 1 })).toBe(0);
  });
});

describe('reviewRequestsHeading', () => {
  it('shows N without the dismissed rows, or "N of TOTAL" when total is larger than the rows', () => {
    expect(reviewRequestsHeading({ items: [entry(1, 1), entry(1, 2)], total: 2 }, t)).toBe('Review requests (2)');
    expect(reviewRequestsHeading({ items: [entry(1, 1), entry(1, 2)], total: 87 }, t)).toBe('Review requests (2 of 87)');
    expect(
      reviewRequestsHeading({ items: [entry(1, 1), entry(1, 2, 'r1', { dismissed: true })], total: 2 }, t),
    ).toBe('Review requests (1)');
    expect(
      reviewRequestsHeading({ items: [entry(1, 1), entry(1, 2, 'r1', { dismissed: true })], total: 87 }, t),
    ).toBe('Review requests (1 of 87)');
  });
});

describe('cache rewrites', () => {
  const target = { owner: 'noi', name: 'r1', number: 1, requested_at: '2026-10-05T00:00:00Z' };
  const data = { items: [entry(1, 1, 'r1', { new: true }), entry(1, 2, 'r1', { new: true })], total: 2 };

  it('Dismiss flips only the named row and clears its new flag; Restore leaves it not new', () => {
    const dismissed = withReviewRequestDismissed(data, target, true);
    expect(dismissed.items.map((i) => [i.number, i.dismissed, i.new])).toEqual([
      [1, true, false],
      [2, false, true],
    ]);
    const restored = withReviewRequestDismissed(dismissed, target, false);
    expect(restored.items[0]).toMatchObject({ dismissed: false, new: false });
  });

  it('leaves a row alone whose requested_at moved on (a re-request arrived)', () => {
    const next = withReviewRequestDismissed(data, { ...target, requested_at: '2026-10-04T00:00:00Z' }, true);
    expect(next).toEqual(data);
  });

  it('puts a row back to the given flags', () => {
    const dismissed = withReviewRequestDismissed(data, target, true);
    expect(withReviewRequestFlags(dismissed, target, { dismissed: false, new: true })).toEqual(data);
  });

  it('seenItemsFor lists the new rows, none when nothing is new', () => {
    expect(seenItemsFor(data)).toEqual([
      { owner: 'noi', name: 'r1', number: 1, requested_at: '2026-10-05T00:00:00Z' },
      { owner: 'noi', name: 'r1', number: 2, requested_at: '2026-10-05T00:00:00Z' },
    ]);
    expect(seenItemsFor({ items: [entry(1, 1), entry(1, 2, 'r1', { new: true, dismissed: true })], total: 2 })).toEqual([]);
    expect(seenItemsFor(undefined)).toEqual([]);
  });

  it('withReviewRequestsSeen clears new on the listed rows only', () => {
    const next = withReviewRequestsSeen(data, [target]);
    expect(next.items.map((i) => i.new)).toEqual([false, true]);
  });
});

describe('groupReviewRequests', () => {
  it('groups by repo_id in order of first appearance, keeping row order', () => {
    const groups = groupReviewRequests([entry(2, 10), entry(1, 5), entry(2, 9), entry(1, 4)]);
    expect(groups.map((g) => [g.repoId, `${g.owner}/${g.name}`, g.items.map((i) => i.number)])).toEqual([
      [2, 'noi/r2', [10, 9]],
      [1, 'noi/r1', [5, 4]],
    ]);
  });

  it('is empty for no rows', () => {
    expect(groupReviewRequests([])).toEqual([]);
  });
});

describe('createSessionBodyFor', () => {
  it('is a PR session with no external worktree (Managed)', () => {
    expect(createSessionBodyFor(entry(3, 42))).toEqual({ repo_id: 3, kind: { type: 'pull_request', number: 42 } });
  });
});

describe('openSessionFromReviewRequests', () => {
  afterEach(() => useAppStore.setState({ reviewRequestsOpen: false, selectedSessionId: null, appMode: 'review', developSessionId: null }));

  it('closes the dialog and selects the session while the dialog is open', () => {
    useAppStore.setState({ reviewRequestsOpen: true, selectedSessionId: 1 });
    expect(openSessionFromReviewRequests(9)).toBe(true);
    expect(useAppStore.getState().reviewRequestsOpen).toBe(false);
    expect(useAppStore.getState().selectedSessionId).toBe(9);
  });

  it('does not move the reader when a creation finishes after the dialog was closed', () => {
    useAppStore.setState({ reviewRequestsOpen: false, selectedSessionId: 1 });
    expect(openSessionFromReviewRequests(9)).toBe(false);
    expect(useAppStore.getState().selectedSessionId).toBe(1);
  });

  it('from the Develop mode switches to Review, keeping developSessionId (Issue #1138)', () => {
    useAppStore.setState({ reviewRequestsOpen: true, appMode: 'develop', developSessionId: 4, selectedSessionId: 1 });
    expect(openSessionFromReviewRequests(9)).toBe(true);
    const s = useAppStore.getState();
    expect(s.appMode).toBe('review');
    expect(s.selectedSessionId).toBe(9);
    expect(s.developSessionId).toBe(4);
    expect(s.reviewRequestsOpen).toBe(false);
  });

  it('does nothing in the Develop mode when the dialog is closed', () => {
    useAppStore.setState({ reviewRequestsOpen: false, appMode: 'develop', developSessionId: 4, selectedSessionId: 1 });
    expect(openSessionFromReviewRequests(9)).toBe(false);
    const s = useAppStore.getState();
    expect(s.appMode).toBe('develop');
    expect(s.selectedSessionId).toBe(1);
  });

  it('in the Review mode only selects the session', () => {
    useAppStore.setState({ reviewRequestsOpen: true, appMode: 'review', selectedSessionId: 1 });
    expect(openSessionFromReviewRequests(9)).toBe(true);
    expect(useAppStore.getState().appMode).toBe('review');
    expect(useAppStore.getState().selectedSessionId).toBe(9);
  });
});
