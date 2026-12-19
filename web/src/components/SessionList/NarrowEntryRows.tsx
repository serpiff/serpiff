// The narrow screen's way to start a session (Issue #1447, docs/design.md §93): two rows above the session list, on the home
// screen and in the session-switching sheet. "Review requests N ›" opens the review-request dialog (one tap per PR there);
// "+ Open a PR" opens the PR sheet for a PR nobody requested (a URL sent to you). Over remote access a third row, "Notifications…" (§97), opens
// the notification sheet: the narrow home has no header bar, so no "…" menu to hold it.

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { refreshReviewRequests, useReviewRequests } from '../../api/queries';
import { useT } from '../../i18n';
import { isRemoteMode } from '../../lib/remoteAccess';
import { reviewRequestCount, reviewRequestNewCount, reviewRequestsLabel } from '../../lib/reviewRequests';
import { useAppStore } from '../../store';
import { BellIcon } from '../Icons/BellIcon';
import { NarrowNewSessionSheet } from '../NewSessionForm/NarrowNewSessionSheet';
import styles from './NarrowEntryRows.module.css';

interface Props {
  /** A session was opened from the PR sheet. */
  onOpened: (sessionId: number) => void;
  /** The review-request dialog was opened (it is `App`'s, over this screen): a sheet holding these rows can step aside. */
  onDialogOpened?: () => void;
}

export function NarrowEntryRows({ onOpened, onDialogOpened }: Props) {
  const t = useT();
  const qc = useQueryClient();
  // The same query `App` reads for the chip (react-query shares it by key; `App`'s own observer keeps the poll).
  const reviewRequests = useReviewRequests();
  const count = reviewRequestCount(reviewRequests.data);
  const newCount = reviewRequestNewCount(reviewRequests.data);
  const setReviewRequestsOpen = useAppStore((s) => s.setReviewRequestsOpen);
  const setPushSheetOpen = useAppStore((s) => s.setPushSheetOpen);
  const [prSheetOpen, setPrSheetOpen] = useState(false);

  function openReviewRequests() {
    setReviewRequestsOpen(true);
    // Fresh each time it opens, as `App`'s chip does.
    refreshReviewRequests(qc);
    onDialogOpened?.();
  }

  return (
    <>
      <div className={styles.rows}>
        {/* The button's own name (the same text the chip says); the drawn pieces are hidden so they do not read twice. 0 is shown as 0
            (and before the first answer, no number, but the button is named by the dialog's heading), so the row is always where the thumb expects it. */}
        <button
          type="button"
          className={styles.row}
          onClick={openReviewRequests}
          aria-haspopup="dialog"
          aria-label={count === undefined ? t('reviewRequests.heading') : reviewRequestsLabel(count, newCount, t)}
          data-testid="narrow-review-requests"
        >
          <span className={styles.label} aria-hidden="true">
            {t('narrow.entry.reviewRequests', { n: count ?? '' })}
          </span>
          {newCount > 0 && (
            <span className={styles.newBadge} aria-hidden="true">
              {t('narrow.entry.new', { n: newCount })}
            </span>
          )}
          <span className={styles.chevron} aria-hidden="true">
            ›
          </span>
        </button>
        <button type="button" className={styles.row} onClick={() => setPrSheetOpen(true)} aria-haspopup="dialog" data-testid="narrow-open-pr">
          <span className={styles.plus} aria-hidden="true">
            ＋
          </span>
          <span className={styles.label}>{t('narrow.entry.openPr')}</span>
        </button>
        {/* 「通知…」 (docs/design.md §97): the phone's third row, over remote access only. The narrow home has no header bar and so no "…" menu. */}
        {isRemoteMode() && (
          <button
            type="button"
            className={styles.row}
            onClick={() => {
              setPushSheetOpen(true);
              onDialogOpened?.();
            }}
            aria-haspopup="dialog"
            data-testid="narrow-notifications"
          >
            <span className={styles.plus} aria-hidden="true">
              <BellIcon size={16} />
            </span>
            <span className={styles.label}>{t('push.menu')}</span>
          </button>
        )}
      </div>
      {prSheetOpen && <NarrowNewSessionSheet onOpened={onOpened} onClose={() => setPrSheetOpen(false)} />}
    </>
  );
}
