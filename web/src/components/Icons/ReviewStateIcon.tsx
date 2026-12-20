import type { ReviewDecision } from '../../api/types';
import { useT } from '../../i18n';
import { reviewBadge } from '../../lib/reviewBadge';
import styles from './Icons.module.css';
import { ReviewApprovedIcon } from './ReviewApprovedIcon';
import { ReviewChangesRequestedIcon } from './ReviewChangesRequestedIcon';
import { ReviewCommentedIcon } from './ReviewCommentedIcon';

interface Props {
  /** `SessionRecord.review_state` — the viewer's own last review on this
   * pull request (Issue #80). */
  state: ReviewDecision | null;
  size?: number;
  className?: string;
}

/**
 * The session review-state badge: which review the viewer last left on a
 * pull request — Approved / Changes requested / Commented (Issue #80),
 * shown on the session header (`DiffView.tsx`, left of the Review button)
 * and in the session list (`SessionList.tsx`, left of the PR link icon).
 * Renders nothing for `null` (`lib/reviewBadge.ts`'s own doc: a
 * `local_branch` session, or a `pull_request` session the viewer has never
 * reviewed).
 *
 * All three glyphs are ringed (`ReviewApprovedIcon`/
 * `ReviewChangesRequestedIcon`/`ReviewCommentedIcon`) so they read as one
 * set — and so Commented doesn't look like the header's comments toggle,
 * a bare speech bubble sitting a few pixels away (2026-09-22, from the
 * real app).
 *
 * Purely informational: a `<span>`, not a button/link, so it never joins
 * the keyboard tab order next to the real controls it sits beside.
 * `title`/`aria-label` both carry the same spelled-out state, for a mouse
 * hover and a screen reader alike — `role="img"` on the span itself, since
 * a plain `<span>` has no default (`generic`) role, and ARIA doesn't allow
 * naming a `generic`-role element: without it, `aria-label` would be
 * silently dropped.
 */
export function ReviewStateIcon({ state, size = 14, className }: Props) {
  const t = useT();
  const badge = reviewBadge(state, t);
  if (!badge) return null;

  const toneClass =
    badge.icon === 'approved'
      ? styles.reviewBadgeApproved
      : badge.icon === 'changes_requested'
        ? styles.reviewBadgeChangesRequested
        : styles.reviewBadgeCommented;

  return (
    <span
      role="img"
      className={`${styles.reviewBadge} ${toneClass} ${className ?? ''}`}
      title={badge.label}
      aria-label={badge.label}
    >
      {badge.icon === 'approved' && <ReviewApprovedIcon size={size} />}
      {badge.icon === 'changes_requested' && <ReviewChangesRequestedIcon size={size} />}
      {badge.icon === 'commented' && <ReviewCommentedIcon size={size} />}
    </span>
  );
}
