import type { PrState } from '../../api/types';
import { useT } from '../../i18n';
import { prStateBadge } from '../../lib/mergeDialog';
import styles from './Icons.module.css';
import { MergeIcon } from './MergeIcon';
import { PrClosedIcon } from './PrClosedIcon';
import { PrDraftIcon } from './PrDraftIcon';
import { PrOpenIcon } from './PrOpenIcon';

interface Props {
  /** `SessionRecord.pr_state` (Issue #433). */
  state: PrState | null;
  /** `SessionRecord.pr_draft` (Issue #1167). Given (even `null`), an open pull request gets a mark too: the open icon, or the draft's;
   * left out, open shows nothing (see `prStateBadge`). */
  draft?: boolean | null;
  size?: number;
  className?: string;
}

const ICON = { merged: MergeIcon, closed: PrClosedIcon, open: PrOpenIcon, draft: PrDraftIcon } as const;
const COLOR = { merged: styles.prBadgeMerged, closed: styles.prBadgeClosed, open: styles.prBadgeOpen, draft: styles.prBadgeDraft } as const;

/**
 * The session list's mark for a pull request's state (docs/design.md
 * §16 「マージと close」), in the slot next to `ReviewStateIcon`: merged,
 * closed, and with `draft` given open (green) or draft (grey). Renders
 * nothing for not-yet-read. Purely informational, like
 * `ReviewStateIcon`: a `role="img"` span with the state in `title` and
 * `aria-label`.
 */
export function PrStateIcon({ state, draft, size = 14, className }: Props) {
  const t = useT();
  const badge = prStateBadge(state, t, draft);
  if (!badge) return null;
  const Icon = ICON[badge.icon];
  return (
    <span
      role="img"
      className={`${styles.reviewBadge} ${COLOR[badge.icon]} ${className ?? ''}`}
      title={badge.label}
      aria-label={badge.label}
    >
      <Icon size={size} />
    </span>
  );
}
