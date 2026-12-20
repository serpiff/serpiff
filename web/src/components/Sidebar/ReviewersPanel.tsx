// The Reviewers section of the Details panel (Issue #840, docs/design.md §43 「行」, §54): who is on the PR, one
// row per person or Team in the server's order (awaiting → changes requested → approved → commented).
// The panel's heading (the `✓N ✕N ●N` counts) lives in `SidebarPanels.tsx`, the section's heading and its
// `+` (the request dialog) in `DetailsPanel.tsx`; this is what's underneath them. A row is the avatar (a
// Team: a person icon), the login, `ⓒ` for a CODEOWNERS request, the state, and at the right end ✕
// (`CloseButton`, take the request back) or ↻ (`RefreshIcon`, ask again), shown on hover and focus. A failed
// ✕ / ↻ is one line above the list, and so is the failure of a request the dialog sent in the background, with `Retry`;
// the people and Teams still being requested are rows laid over the list, dimmed, with a spinner (§54 「送ったら閉じる」). With permission, rows without an action keep the empty slot too, so the
// state labels line up (Issue #1176). No rows: one line, `No reviewers`.

import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';

import { keys, useRemoveReviewRequests, useRequestReviewers, useReviewersCache, waitReviewersWritesIdle } from '../../api/queries';
import type { Reviewer } from '../../api/types';
import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import {
  REVIEWER_STATE,
  reviewerAction,
  reviewerBody,
  reviewerName,
  reviewerRowKey,
} from '../../lib/reviewers';
import { pendingReviewers, setSectionFailure, useSectionWrites } from '../../lib/detailsWrites';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { SectionFailureLine, SendingStatus } from './SectionFailureLine';
import { useFocusAfterRemoval } from '../../lib/useFocusAfterRemoval';
import { Avatar } from '../Avatar/Avatar';
import { ReviewCommentedIcon } from '../Icons/ReviewCommentedIcon';
import { ReviewersIcon } from '../Icons/ReviewersIcon';
import { CloseButton } from '../IconButton/CloseButton';
import { IconButton } from '../IconButton/IconButton';
import { RefreshIcon } from '../Icons/RefreshIcon';
import detailsStyles from './DetailsSections.module.css';
import styles from './ReviewersPanel.module.css';

interface Props {
  sessionId: number;
}

function RowAvatar({ reviewer }: { reviewer: Reviewer }) {
  if (reviewer.kind === 'team' || reviewer.kind === 'hidden_team') {
    return <ReviewersIcon size={16} className={styles.teamIcon} />;
  }
  return <Avatar author={{ login: reviewer.login, avatar_url: reviewer.avatar_url ?? '', bot: reviewer.kind === 'bot' }} />;
}

function StateLabel({ reviewer }: { reviewer: Reviewer }) {
  const t = useT();
  const { mark, label } = REVIEWER_STATE[reviewer.state];
  return (
    <span className={`${styles.state} ${styles[reviewer.state]}`}>
      <span className={styles.stateMark} aria-hidden="true">
        {mark ?? <ReviewCommentedIcon size={12} />}
      </span>
      {t(label)}
    </span>
  );
}

export function ReviewersPanel({ sessionId }: Props) {
  const t = useT();
  // Reads the list without owning it: `SidebarPanels` is the one observer that fetches and polls.
  const query = useReviewersCache(sessionId);
  // Read-only from outside (§94): no remove / re-request.
  const canWrite = useCan('detailsEdit');
  const request = useRequestReviewers(sessionId);
  const remove = useRemoveReviewRequests(sessionId);
  // The rows whose ✕ / ↻ is running (a row's key), and the last failure (above the list).
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  // A failed ✕ / ↻ is the same line as a failed request from the dialog (`failure`): the newer replaces the older.
  const { pending, failure } = useSectionWrites(sessionId, 'reviewers');

  // A pressed button stays focusable while its row runs (`aria-disabled`, clicks ignored). If the
  // row is gone when the answer lands (a taken-off request, a re-request that moved the row), the
  // focus would fall to <body>: it goes back to the list instead (`useFocusAfterRemoval`).
  const rootRef = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const { arm, disarm, settle } = useFocusAfterRemoval(rootRef, query.data, running);

  async function act(reviewer: Reviewer, key: string, action: 'remove' | 're-request') {
    if (running.has(key)) return;
    arm();
    setSectionFailure(sessionId, 'reviewers', undefined);
    setRunning((prev) => new Set(prev).add(key));
    try {
      const body = reviewerBody(reviewer);
      if (action === 'remove') await remove.mutateAsync(body);
      else await request.mutateAsync(body);
      // While another write runs this answer did not touch the cache; the last one refetches. The row stays
      // disabled until then, and `settle` sees the refetched list (§43 「取り直し」, Issue #1061).
      await waitReviewersWritesIdle(qc, sessionId);
      settle(qc.getQueryData(keys.reviewers(sessionId)));
    } catch (e) {
      disarm();
      setSectionFailure(sessionId, 'reviewers', { kind: 'error', err: e, retry: null });
      await waitReviewersWritesIdle(qc, sessionId);
    } finally {
      setRunning((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }

  if (!query.data) {
    return (
      <div className={styles.root} ref={rootRef} tabIndex={-1}>
        <div className={styles.status}>
          {query.isError ? (
            <div className={styles.error}>{t('sidebar.reviewers.loadFailed', { message: query.error.message })}</div>
          ) : (
            t('sidebar.reviewers.loading')
          )}
        </div>
      </div>
    );
  }

  const { reviewers, viewer_can_request } = query.data;
  const canRequest = canWrite && viewer_can_request;
  // Being requested and not in the list yet: a row of its own, from what the dialog knew of the candidate.
  const have = new Set(reviewers.map((r, i) => reviewerRowKey(r, i)));
  // A person who is already in the list (reviewed, asked again from the dialog) has no row of her own: her row shows it.
  const asking = new Set(pendingReviewers(pending).map((c) => `${c.kind}:${c.login.toLowerCase()}`));
  const sendingRows = pendingReviewers(pending).filter((c, i, all) => {
    const key = `${c.kind}:${c.login.toLowerCase()}`;
    return !have.has(key) && all.findIndex((d) => `${d.kind}:${d.login.toLowerCase()}` === key) === i;
  });
  return (
    <div className={styles.root} ref={rootRef} tabIndex={-1}>
      {query.isError && <div className={styles.lineError}>{t('sidebar.reviewers.refreshFailed', { message: query.error.message })}</div>}
      <div className={styles.failureLine}>
        <SectionFailureLine failure={failure} section="reviewers" onRetry={() => rootRef.current?.focus()} />
      </div>
      <SendingStatus sending={asking.size > 0} text={t('sidebar.reviewers.requesting')} />
      {reviewers.length === 0 && sendingRows.length === 0 ? (
        <div className={styles.empty}>{t('sidebar.reviewers.empty')}</div>
      ) : (
        <ul className={styles.list}>
          {reviewers.map((r, index) => {
            const key = reviewerRowKey(r, index);
            const busy = running.has(key);
            const sending = asking.has(key);
            const action = canRequest ? reviewerAction(r) : null;
            const name = reviewerName(r, t);
            return (
              <li
                key={key}
                className={[styles.row, busy ? styles.rowBusy : '', sending ? styles.rowSending : ''].filter(Boolean).join(' ')}
                title={r.name ?? undefined}
                aria-busy={sending || undefined}
              >
                <RowAvatar reviewer={r} />
                <span className={`${styles.login} ${r.kind === 'hidden_team' && r.login === '' ? styles.hiddenTeam : ''}`}>{name}</span>
                {r.as_code_owner && (
                  <span className={styles.codeOwner} title={t('sidebar.reviewers.codeOwner')} role="img" aria-label={t('sidebar.reviewers.codeOwner')}>
                    <span aria-hidden="true">ⓒ</span>
                  </span>
                )}
                <StateLabel reviewer={r} />
                {canRequest && (
                  // The slot is kept on rows without an action so the state labels' right edges line up (Issue #1176).
                  <span className={styles.actions} aria-hidden={action || sending ? undefined : true}>
                    {sending ? (
                      <span className={detailsStyles.sendingMark}>
                        <RunSpinner />
                      </span>
                    ) : action === null ? null : action === 'remove' ? (
                      <CloseButton
                        size={20}
                        aria-disabled={busy}
                        onClick={() => void act(r, key, action)}
                        label={t('sidebar.reviewers.removeLabel', { name })}
                        title={t('sidebar.reviewers.remove')}
                      />
                    ) : (
                      <IconButton
                        size={20}
                        aria-disabled={busy}
                        onClick={() => void act(r, key, action)}
                        label={t('sidebar.reviewers.reRequestLabel', { name })}
                        title={t('sidebar.reviewers.reRequest')}
                      >
                        <RefreshIcon size={12} />
                      </IconButton>
                    )}
                  </span>
                )}
              </li>
            );
          })}
          {sendingRows.map((c) => (
            <li key={`sending:${c.kind}:${c.login}`} className={`${styles.row} ${styles.rowSending}`} title={c.name ?? undefined} aria-busy="true">
              {c.kind === 'team' ? (
                <ReviewersIcon size={16} className={styles.teamIcon} />
              ) : (
                <Avatar author={{ login: c.login, avatar_url: c.avatar_url ?? '', bot: false }} />
              )}
              <span className={styles.login}>{c.login}</span>
              <StateLabel reviewer={{ kind: c.kind, login: c.login, name: c.name, avatar_url: c.avatar_url, state: 'awaiting', as_code_owner: false, is_viewer: false }} />
              {canRequest && (
                <span className={styles.actions}>
                  <span className={detailsStyles.sendingMark}>
                    <RunSpinner />
                  </span>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
