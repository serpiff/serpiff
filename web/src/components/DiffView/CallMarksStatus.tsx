import { useEffect, useState } from 'react';

import type { CallMarksProgress, CallMarksUnavailableReason } from '../../api/types';
import { useT } from '../../i18n';
import type { T } from '../../i18n';
import { ClockIcon } from '../Icons/ClockIcon';
import { WorkRing } from './WorkRing';
import styles from './CallMarksStatus.module.css';

/** How long a file's call marks must have been loading before the header shows it (docs/design.md §72
 * 「ファイルヘッダの読み込み中の印」): a file answered at once from the cache never flashes it. */
export const CALL_MARKS_LOADING_DELAY_MS = 500;

/** What the file header says about the file's call marks (docs/design.md §72): `loading` while a request is
 * out and the answer is `pending` (or not here yet; `progress` is the answer's own, when it has one),
 * `unavailable` with the reason once it is. */
export type CallMarksHeaderState =
  | { kind: 'loading'; progress?: CallMarksProgress }
  | { kind: 'unavailable'; reason: CallMarksUnavailableReason };

/** The reasons that get a mark (not `disabled`, which the user chose and the footer shows, nor `no_language`),
 * with the text of each. */
const REASON_KEYS = {
  untrusted: 'diff.callMark.unavailable.untrusted',
  failed: 'diff.callMark.unavailable.failed',
  no_room: 'diff.callMark.unavailable.no_room',
  no_worktree: 'diff.callMark.unavailable.no_worktree',
  worktree_differs: 'diff.callMark.unavailable.worktree_differs',
  gave_up: 'diff.callMark.unavailable.gave_up',
  not_served: 'diff.callMark.unavailable.not_served',
} as const;

function hasReasonKey(reason: CallMarksUnavailableReason): reason is keyof typeof REASON_KEYS {
  return reason in REASON_KEYS;
}

/**
 * The status right after the file name (docs/design.md §72): while the call marks load (shown once that has
 * lasted 0.5s, whatever the phase) what the file waits for or how far it is, a ring alone when the answer
 * does not say yet; a faint ring with a slash when they are unavailable, its `title` giving the reason.
 * Nothing otherwise. A narrow header shows the number for the words, and where neither fits whole the
 * icon alone (the stylesheet).
 * `language` is the display name of the file's language server.
 */
export function CallMarksStatus({ state, language }: { state: CallMarksHeaderState | undefined; language?: string }) {
  const t = useT();
  const loading = state?.kind === 'loading';
  const [elapsed, setElapsed] = useState(false);
  // The "adjust state during render" idiom: a settled answer resets the delay for the next wait.
  if (!loading && elapsed) setElapsed(false);
  useEffect(() => {
    if (!loading) return;
    const id = window.setTimeout(() => setElapsed(true), CALL_MARKS_LOADING_DELAY_MS);
    return () => window.clearTimeout(id);
  }, [loading]);
  if (state?.kind === 'loading') return elapsed ? <Loading progress={state.progress} language={language} t={t} /> : null;
  if (state?.kind !== 'unavailable' || !hasReasonKey(state.reason)) return null;
  const label = t('diff.callMark.unavailable', { reason: t(REASON_KEYS[state.reason]) });
  return (
    <span className={styles.status} data-call-marks-status="unavailable" role="img" aria-label={label} title={label}>
      <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true" focusable="false" className={styles.faint}>
        <circle cx="8" cy="8" r="6" />
        <line x1="4" y1="12" x2="12" y2="4" />
      </svg>
    </span>
  );
}

function Loading({ progress, language, t }: { progress: CallMarksProgress | undefined; language: string | undefined; t: T }) {
  let label = t('diff.callMark.loading');
  let body = <WorkRing muted />;
  // Without the language's name `preparing` has nothing to say: the ring alone.
  if (progress?.phase === 'preparing' && language !== undefined) {
    label = t('diff.callMark.preparing', { language });
    body = (
      <>
        <ClockIcon size={11} className={styles.wide} />
        <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true" focusable="false" className={styles.dotted}>
          <circle cx="8" cy="8" r="6" />
        </svg>
        <span className={styles.wide}>{label}</span>
      </>
    );
  } else if (progress?.phase === 'waiting') {
    label = t('diff.callMark.waiting', { position: progress.position });
    body = (
      <>
        <ClockIcon size={11} />
        <span className={styles.wide}>{label}</span>
        <span className={styles.narrow}>{progress.position}</span>
      </>
    );
  } else if (progress?.phase === 'running') {
    label = t('diff.callMark.running', { done: progress.done, total: progress.total });
    body = (
      <>
        <WorkRing />
        <span className={styles.count}>
          {progress.done}/{progress.total}
        </span>
      </>
    );
  }
  return (
    <span className={styles.status} data-call-marks-status="loading" data-phase={progress?.phase} role="img" aria-label={label} title={label}>
      {body}
    </span>
  );
}
