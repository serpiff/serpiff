// The parts of a pull-request row that the PR picker and the review-request
// dialog share (Issue #497, docs/design.md §34 「ダイアログ」): avatar,
// `#number`, title, the Draft pill and the relative time. Cut out of
// `PullRequestPickerDialog.tsx`, whose CSS module they keep using; each
// caller supplies the row element itself (the picker's is one button, the
// dialog's is a plain row with an icon button at its end). The picker's own
// two-line body (Issue #432) is `PullRequestPickerRowBody` at the end.

import type { ReactNode } from 'react';

import type { PullRequestLabel, PullRequestListAuthor, PullRequestPickerEntry } from '../../api/types';
import { useT } from '../../i18n';
import { relativeTime } from '../../lib/relativeTime';
import { PrStateIcon } from '../Icons/PrStateIcon';
import { labelColors } from './labelColor';
import { Badge } from '../Badge/Badge';
import styles from './PullRequestPickerDialog.module.css';

/** One PR row's avatar — same convention as `ThreadCard.tsx`'s own
 * `Avatar`: an `<img>` when `author.avatar_url` names one, a bare
 * placeholder circle otherwise (`entry.author` itself is `null` for a
 * deleted GitHub account, unlike `ThreadAuthor`'s "ghost" login — there's
 * no name text next to this one either way, so the placeholder alone is
 * enough). `loading="lazy"`/`referrerPolicy="no-referrer"`: a third-party
 * (GitHub-hosted) image this app shouldn't block rendering on or leak its
 * own referrer to. */
function PrAvatar({ author }: { author: PullRequestListAuthor | null }) {
  if (!author || !author.avatar_url) {
    return <span className={styles.prAvatar} aria-hidden="true" />;
  }
  return (
    <img
      className={styles.prAvatar}
      src={author.avatar_url}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
    />
  );
}

/** What a PR row shows: the fields both list responses have in common. */
export interface PullRequestRowFields {
  number: number;
  title: string;
  draft: boolean;
  updated_at: string;
  author: PullRequestListAuthor | null;
}

/** The row's visible text parts, as siblings of the caller's flex row. `avatarBadge` (the
 * review-request dialog's new dot) is laid over the avatar's top right; without it the avatar
 * is not wrapped, so the picker's DOM is unchanged. */
export function PullRequestRowSummary({
  entry,
  avatarBadge,
}: {
  entry: PullRequestRowFields;
  avatarBadge?: ReactNode;
}) {
  const t = useT();
  return (
    <>
      {avatarBadge ? (
        <span className={styles.prAvatarBox}>
          <PrAvatar author={entry.author} />
          {avatarBadge}
        </span>
      ) : (
        <PrAvatar author={entry.author} />
      )}
      <span className={styles.prNumber}>#{entry.number}</span>
      <span className={styles.prTitle}>{entry.title}</span>
      {entry.draft && <Badge look="outline" tone="muted">{t('common.draft')}</Badge>}
      <span className={styles.prTime}>{relativeTime(entry.updated_at, t)}</span>
    </>
  );
}

/** Labels shown on a row before `+N`. */
const MAX_LABEL_CHIPS = 3;

/** A row's label chips (Issue #432, docs/design.md §1 「行」): GitHub's colors, the first
 * {@link MAX_LABEL_CHIPS} and `+N` for the rest (N from `labels_total`, which counts past the
 * 10 the server sends). */
function LabelChips({ labels, total }: { labels: PullRequestLabel[]; total: number }) {
  const shown = labels.slice(0, MAX_LABEL_CHIPS);
  const more = total - shown.length;
  if (shown.length === 0) return null;
  return (
    <span className={styles.prLabels}>
      {shown.map((l) => {
        const colors = labelColors(l.color);
        return (
          <span key={l.name} className={styles.prLabel} style={colors ?? undefined} title={l.name}>
            {l.name}
          </span>
        );
      })}
      {more > 0 && <span className={styles.prLabelMore}>+{more}</span>}
    </span>
  );
}

/** The two-line body of a picker row (the three sections and the search results alike;
 * docs/design.md §1 「行」). Line 1: the title and the label chips. Line 2: `#123`, the author,
 * the closed / merged mark, Draft, the review decision and the relative time. The review-request
 * dialog keeps `PullRequestRowSummary`: its API has none of the extra fields. */
export function PullRequestPickerRowBody({ entry }: { entry: PullRequestPickerEntry }) {
  const t = useT();
  return (
    <span className={styles.prBody}>
      <span className={styles.prLine}>
        <span className={styles.prTitle}>{entry.title}</span>
        <LabelChips labels={entry.labels} total={entry.labels_total} />
      </span>
      <span className={`${styles.prLine} ${styles.prMeta}`}>
        <span className={styles.prNumber}>#{entry.number}</span>
        <PrAvatar author={entry.author} />
        {entry.author && <span className={styles.prAuthor}>{entry.author.login}</span>}
        <PrStateIcon state={entry.state} size={12} />
        {entry.draft && <Badge look="outline" tone="muted">{t('common.draft')}</Badge>}
        {entry.review_decision && (
          <span className={`${styles.prReview} ${styles[REVIEW_CLASS[entry.review_decision]]}`}>
            {t(`newSession.prPicker.review.${entry.review_decision}`)}
          </span>
        )}
        <span className={`${styles.prTime} ${styles.prTimeEnd}`}>{relativeTime(entry.updated_at, t)}</span>
      </span>
    </span>
  );
}

const REVIEW_CLASS = {
  approved: 'prReviewApproved',
  changes_requested: 'prReviewChanges',
  review_required: 'prReviewRequired',
} as const;
