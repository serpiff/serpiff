import { describe, expect, it } from 'vitest';

import type { ReviewDecision } from '../api/types';
import { reviewBadge } from './reviewBadge';
import { translator } from '../i18n';

const t = translator('en');

describe('reviewBadge', () => {
  it('maps approved to the approved icon with its own label', () => {
    expect(reviewBadge('approved', t)).toEqual({
      icon: 'approved',
      label: 'You approved this pull request',
    });
  });

  it('maps changes_requested to the changes_requested icon with its own label', () => {
    expect(reviewBadge('changes_requested', t)).toEqual({
      icon: 'changes_requested',
      label: 'You requested changes on this pull request',
    });
  });

  it('maps commented to the commented icon with its own label', () => {
    expect(reviewBadge('commented', t)).toEqual({
      icon: 'commented',
      label: 'You commented on this pull request',
    });
  });

  it('renders nothing for null (never reviewed, or a local_branch session)', () => {
    expect(reviewBadge(null, t)).toBeNull();
  });

  it('renders nothing for pending/dismissed, even though the server never writes them', () => {
    // `review_state` only ever holds approved/changes_requested/commented/
    // NULL (see `SCHEMA_V6_SQL`'s doc), but `ReviewDecision` is the shared
    // five-variant wire type, so this stays defensive rather than assuming
    // the other two are unreachable.
    const unreachable: ReviewDecision[] = ['pending', 'dismissed'];
    for (const state of unreachable) {
      expect(reviewBadge(state, t)).toBeNull();
    }
  });
});
