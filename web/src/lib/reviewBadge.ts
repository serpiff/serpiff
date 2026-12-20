import type { ReviewDecision } from '../api/types';
import type { T } from '../i18n';

/** Which icon kind a session's `review_state` badge shows, and the
 * `title`/`aria-label` text that spells out the state — Issue #80. */
export interface ReviewBadge {
  icon: 'approved' | 'changes_requested' | 'commented';
  label: string;
}

/**
 * Maps `SessionRecord.review_state` (the viewer's own last review on this
 * pull request — Issue #80, `crates/core/src/store.rs`'s `SCHEMA_V6_SQL`
 * doc) to the badge the header/session-list icon shows.
 *
 * `null` for a `local_branch` session, or a `pull_request` session the
 * viewer has never reviewed — callers render nothing for it.
 * `pending`/`dismissed` never actually reach `review_state` (the server
 * only ever writes `approved`/`changes_requested`/`commented`, or leaves it
 * `NULL`), but `ReviewDecision` is the same five-variant wire type
 * `ReviewInfo.latest.state` uses, so this still handles them defensively
 * (same as `null`) rather than assuming they're unreachable.
 */
export function reviewBadge(state: ReviewDecision | null, t: T): ReviewBadge | null {
  switch (state) {
    case 'approved':
      return { icon: 'approved', label: t('review.badge.approved') };
    case 'changes_requested':
      return { icon: 'changes_requested', label: t('review.badge.changes_requested') };
    case 'commented':
      return { icon: 'commented', label: t('review.badge.commented') };
    case 'pending':
    case 'dismissed':
    case null:
      return null;
  }
}
