// The review-request chip (Issue #497, docs/design.md §34 「チップ」): an
// envelope and the number of PRs with a review requested from the viewer.
// One component for all the places it lives — the session header's `.headerBar`
// (left of "⚠ N", `HeaderBar.tsx`), the card of the no-session screen
// (`App.tsx`) and the Develop footer (`UsageFooter`). Looks and moves like the "⚠ N" chip (it shares that chip's
// CSS module for the `.notice` shape and the jump animation) in the accent
// colour. The data and whether the dialog is open belong to `App.tsx` (the
// one `useReviewRequests`); this only draws the button.

import { useT } from '../../i18n';
import { reviewRequestsLabel } from '../../lib/reviewRequests';
import diffViewStyles from '../DiffView/DiffView.module.css';
import chipStyles from '../DiffView/NoticesOverflowChip.module.css';
import { EnvelopeIcon } from '../Icons/EnvelopeIcon';
import styles from './ReviewRequestsChip.module.css';

interface Props {
  /** The rows that are not Dismissed, NOT `total` (§34). `undefined`: no value
   * yet, nothing is drawn. `0` is drawn as the grey `✉ 0`. */
  count: number | undefined;
  /** New rows (Issue #532): any at all puts a red dot on the chip and makes it jump. */
  newCount?: number;
  /** Whether the dialog is open — for `aria-expanded`. */
  open: boolean;
  onClick: () => void;
}

export function ReviewRequestsChip({ count, newCount = 0, open, onClick }: Props) {
  const t = useT();
  if (count === undefined) return null;
  const label = reviewRequestsLabel(count, newCount, t);
  // Three looks (§34 「Dismiss と新規」): new rows (fill, ring, dot, jump), none
  // new (the same fill, still), and 0 rows (grey, still, no ring).
  const look =
    count === 0
      ? styles.chipEmpty
      : newCount > 0
        ? `${chipStyles.chipJump} ${styles.chipDot}`
        : '';
  return (
    // The wrapper is the flex child of `.headerBar` (`flex-shrink: 0`: §7
    // 「縮めないもの」), and keeps the jump from moving the layout box.
    <span className={chipStyles.anchor}>
      <button
        type="button"
        className={`${diffViewStyles.notice} ${styles.chip} ${look}`}
        onClick={onClick}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        title={label}
      >
        <EnvelopeIcon />
        {count}
      </button>
    </span>
  );
}
