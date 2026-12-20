import { useEffect, useState } from 'react';

import type { CallMarksUnavailableReason } from '../../api/types';
import { useT } from '../../i18n';
import styles from './CallMarksStatus.module.css';

/** How long a file's call marks must have been loading before the header shows it (docs/design.md §72
 * 「ファイルヘッダの読み込み中の印」): a file answered at once from the cache never flashes it. */
export const CALL_MARKS_LOADING_DELAY_MS = 500;

/** What the file header says about the file's call marks (docs/design.md §72): `waiting` while a request is
 * out and the answer is `pending` (or not here yet), `unavailable` with the reason once it is. */
export type CallMarksHeaderState = { kind: 'loading' } | { kind: 'unavailable'; reason: CallMarksUnavailableReason };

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
 * A small mark right after the file header's counts: a part of a ring turning while the call marks load
 * (shown once that has lasted 0.5s; not turning under `prefers-reduced-motion`), or a faint ring with a
 * slash when they are unavailable, its `title` giving the reason. Nothing otherwise.
 */
export function CallMarksStatus({ state }: { state: CallMarksHeaderState | undefined }) {
  const t = useT();
  const waiting = state?.kind === 'loading';
  const [elapsed, setElapsed] = useState(false);
  // The "adjust state during render" idiom: a settled answer resets the delay for the next wait.
  if (!waiting && elapsed) setElapsed(false);
  useEffect(() => {
    if (!waiting) return;
    const id = window.setTimeout(() => setElapsed(true), CALL_MARKS_LOADING_DELAY_MS);
    return () => window.clearTimeout(id);
  }, [waiting]);
  if (waiting) {
    if (!elapsed) return null;
    return (
      <span className={styles.status} data-call-marks-status="loading" role="img" aria-label={t('diff.callMark.loading')} title={t('diff.callMark.loading')}>
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false" className={styles.spin}>
          <circle className={styles.track} cx="8" cy="8" r="6" />
          <path className={styles.arc} d="M8 2 A6 6 0 0 1 14 8" />
        </svg>
      </span>
    );
  }
  if (state?.kind !== 'unavailable' || !hasReasonKey(state.reason)) return null;
  const label = t('diff.callMark.unavailable', { reason: t(REASON_KEYS[state.reason]) });
  return (
    <span className={styles.status} data-call-marks-status="unavailable" role="img" aria-label={label} title={label}>
      <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false" className={styles.faint}>
        <circle className={styles.track} cx="8" cy="8" r="6" />
        <line className={styles.slash} x1="4" y1="12" x2="12" y2="4" />
      </svg>
    </span>
  );
}
