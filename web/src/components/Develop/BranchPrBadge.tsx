import type { BranchPr } from '../../api/types';
import { useT } from '../../i18n';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { MergeIcon } from '../Icons/MergeIcon';
import { PrClosedIcon } from '../Icons/PrClosedIcon';
import { PrDraftIcon } from '../Icons/PrDraftIcon';
import { PrOpenIcon } from '../Icons/PrOpenIcon';
import iconStyles from '../Icons/Icons.module.css';
import styles from './BranchPrBadge.module.css';

interface Props {
  pr: BranchPr;
  /** The pull request's page on GitHub: with it the badge is a link (the header), without it a plain mark (a list row, which is one button). */
  href?: string;
}

const STATE_COLOR = {
  open: iconStyles.prBadgeOpen,
  draft: iconStyles.prBadgeDraft,
  merged: iconStyles.prBadgeMerged,
  closed: iconStyles.prBadgeClosed,
} as const;

/**
 * The PR mark of a Develop branch (docs/design.md §59 「ブランチの PR の印」): `#N` (plain text; the link's colour for a link) and the state's icon (coloured);
 * `title` and `aria-label` are `#N <title> (<state>)`. A link that opens the pull request in the browser
 * with `href` (not in Review, which would change its selection), else a `role="img"` span.
 */
export function BranchPrBadge({ pr, href }: Props) {
  const t = useT();
  const text = pr.title.trim() === '' ? `#${pr.number}` : `#${pr.number} ${pr.title}`;
  const label = t('develop.pr.label', { text, state: t(`develop.pr.${pr.state}`) });
  const icon =
    pr.state === 'merged' ? (
      <MergeIcon size={14} />
    ) : pr.state === 'closed' ? (
      <PrClosedIcon size={14} />
    ) : pr.state === 'draft' ? (
      <PrDraftIcon size={14} />
    ) : (
      <PrOpenIcon size={14} />
    );
  const inner = (
    <>
      <span className={styles.number}>#{pr.number}</span>
      <span className={`${styles.icon} ${STATE_COLOR[pr.state]}`}>{icon}</span>
    </>
  );
  const className = styles.badge;
  if (href === undefined) {
    return (
      <span role="img" className={className} title={label} aria-label={label} data-state={pr.state}>
        {inner}
      </span>
    );
  }
  return (
    <a
      className={`${className} ${styles.link}`}
      href={href}
      title={label}
      aria-label={label}
      data-state={pr.state}
      {...externalLinkClickHandlers(href)}
    >
      {inner}
    </a>
  );
}
