import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { keys, useMarkViewedByPattern, useViewedPatternsMatches } from '../../api/queries';
import type { ViewedPatternAlready, ViewedPatternToMark } from '../../api/types';
import { useT } from '../../i18n';
import { errorMarkText } from '../../lib/errorMark';
import type { ErrorMark } from '../../lib/errorMark';
import {
  fileLabel,
  applyButtonLabel,
  applyButtonTitle,
  markFailureMark,
  patternsSummary,
  statusLetter,
} from '../../lib/viewedPatterns';
import { useAppStore } from '../../store';
import type { ViewedPatternsDialogState } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Chevron } from '../Chevron/Chevron';
import { Dialog } from '../Dialog/Dialog';
import { Badge } from '../Badge/Badge';
import styles from './ViewedPatterns.module.css';

const ALREADY_LIST_ID = 'viewed-patterns-already-list';

const BADGE_CLASS = { A: styles.badgeA, M: styles.badgeM, D: styles.badgeD, R: styles.badgeR } as const;

/** A list of this many rows or fewer keeps its own height (see `.listFew`). */
const FEW_ROWS = 2;
function listClass(rows: number): string {
  return rows <= FEW_ROWS ? `${styles.list} ${styles.listFew}` : styles.list;
}

function FileRow({ file }: { file: ViewedPatternToMark | ViewedPatternAlready }) {
  const t = useT();
  const letter = statusLetter(file.status);
  const changed = 'changed_since_viewed' in file && file.changed_since_viewed;
  const auto = 'auto_viewed' in file && file.auto_viewed;
  return (
    <li className={styles.row}>
      <span className={`${styles.badge} ${BADGE_CLASS[letter]}`}>{letter}</span>
      <span className={styles.changed} title={changed ? t('viewedPatterns.changedSince') : undefined}>
        {changed ? '!' : ''}
      </span>
      <span className={styles.path}>{fileLabel(file.path, file.status)}</span>
      {auto && (
        <Badge look="outline" tone="muted" title={t('viewedPatterns.autoTitle')}>
          {t('common.autoViewed')}
        </Badge>
      )}
    </li>
  );
}

/**
 * The confirmation before marking files viewed by pattern (Issue #773, docs/design.md §40
 * 「画面」). Reads `viewedPatternsDialog` from the store and renders nothing unless it is the
 * `confirm` one; `App.tsx` mounts it unconditionally. The list is read afresh on every open —
 * except one the creation-time run opened (`autoRun`), which shows the list that run just read —
 * and what it shows is what Mark sends: its `head` as `expected_head`, its `to_mark` paths as `paths`.
 */
export function ViewedPatternsConfirmDialog() {
  const dialog = useAppStore((s) => s.viewedPatternsDialog);
  if (dialog === null || dialog.kind !== 'confirm') return null;
  return <ConfirmBody dialog={dialog} />;
}

function ConfirmBody({ dialog }: { dialog: ViewedPatternsDialogState }) {
  const { sessionId, fromEdit, autoRun } = dialog;
  const t = useT();
  const qc = useQueryClient();
  // As of this open: a creation-time run left the list it just read in the cache, and that list is
  // shown as it is, with no read on mount unless it was invalidated since (§40 「作成時の自動実行」).
  // With nothing there, it reads as usual.
  const [reuse] = useState(() => autoRun === true && qc.getQueryData(keys.viewedPatternsMatches(sessionId, null)) !== undefined);
  // How many answers the cache had taken, as of this open: no more than that is the previous open's
  // (unless it is the creation-time run's, above). A count, not a time: two reads can end in the same ms.
  const [baseline] = useState(() =>
    reuse ? 0 : (qc.getQueryState(keys.viewedPatternsMatches(sessionId, null))?.dataUpdateCount ?? 0),
  );
  const setDialog = useAppStore((s) => s.setViewedPatternsDialog);
  const matchesQuery = useViewedPatternsMatches(sessionId, undefined, true, reuse);
  const mark = useMarkViewedByPattern(sessionId);
  const [alreadyOpen, setAlreadyOpen] = useState(false);
  const [error, setError] = useState<ErrorMark | null>(null);

  // The previous open's answer lingers in the cache: not shown until this open's first read lands
  // (a reused one is this open's own).
  // Later reads (after a moved head, a push) keep the list on screen and only turn Mark off, so
  // what Mark sends is always the list that is shown.
  const answers = qc.getQueryState(keys.viewedPatternsMatches(sessionId, null))?.dataUpdateCount ?? 0;
  const firstLoad = matchesQuery.isPending || answers <= baseline;
  const fetching = matchesQuery.isFetching;
  const data = firstLoad ? undefined : matchesQuery.data;
  const toMark = data?.to_mark ?? [];
  const already = data?.already_viewed ?? [];

  /** Closes the dialog. (A creation-time run's pending mark is cleared by `ViewedPatternsAutoRun`,
   * which sees the dialog go however it went.) */
  function close() {
    setDialog(null);
  }

  /** Cancel: one step back — to the editor when it opened this (its Apply), else closed (the
   * creation-time run opens this with nothing before it). × and Esc close outright. */
  function back() {
    setDialog(fromEdit ? { kind: 'edit', sessionId } : null);
  }

  async function handleMark() {
    if (data === undefined || toMark.length === 0) return;
    setError(null);
    try {
      await mark.mutateAsync({ paths: toMark.map((f) => f.path), expected_head: data.head });
      close();
    } catch (err) {
      // A moved head wrote nothing; the files are read again (the mutation's `onSettled`), so the
      // list on screen turns into the current one.
      setError(markFailureMark(err, 'dialog'));
    }
  }

  let status: string | null = null;
  if (firstLoad && fetching) status = t('viewedPatterns.checking');
  else if (matchesQuery.isError) status = t('viewedPatterns.listFailed', { message: matchesQuery.error.message });
  else if (data !== undefined && toMark.length === 0) status = t('viewedPatterns.noFiles');

  return (
    <Dialog title={t('viewedPatterns.confirm.title')} className={styles.dialog} onClose={close}>
      <div className={styles.summaryRow}>
        <span className={styles.summary}>{data ? patternsSummary(data.patterns, t) : ''}</span>
      </div>

      {data && (
        <>
          <div className={styles.sectionHead}>
            {t('viewedPatterns.willMark', { n: toMark.length })}
          </div>
          {toMark.length > 0 && (
            <ul className={listClass(toMark.length)} aria-label={t('viewedPatterns.willMarkAria')}>
              {toMark.map((f) => (
                <FileRow key={f.path} file={f} />
              ))}
            </ul>
          )}
          {already.length > 0 && (
            <>
              <button
                type="button"
                className={styles.sectionHead}
                aria-expanded={alreadyOpen}
                aria-controls={ALREADY_LIST_ID}
                onClick={() => setAlreadyOpen((o) => !o)}
              >
                <Chevron open={alreadyOpen} size={12} />
                {t('viewedPatterns.alreadyViewed', { n: already.length })}
              </button>
              <ul id={ALREADY_LIST_ID} className={listClass(already.length)} hidden={!alreadyOpen} aria-label={t('viewedPatterns.alreadyViewedAria')}>
                {alreadyOpen && already.map((f) => <FileRow key={f.path} file={f} />)}
              </ul>
            </>
          )}
        </>
      )}

      {status !== null && <div className={`${styles.line} ${matchesQuery.isError ? styles.lineDanger : styles.lineMuted}`}>{status}</div>}
      {error !== null && <div className={`${styles.line} ${styles.lineDanger}`} role="alert">{errorMarkText(t, error)}</div>}

      <ButtonRow className={styles.actions}>
        <Button onClick={back}>{t('common.cancel')}</Button>
        {/* `Apply` and the count in a badge (`Apply ❹`); before the list is in, `Apply` alone. */}
        <Button
          variant="primary"
          disabled={data === undefined || fetching || toMark.length === 0 || mark.isPending}
          onClick={() => void handleMark()}
          aria-label={data === undefined || fetching ? undefined : applyButtonLabel(toMark.length, t)}
          title={data === undefined || fetching ? undefined : applyButtonTitle(toMark.length, t)}
        >
          {t('viewedPatterns.apply')}
          {data === undefined || fetching ? null : (
            <span className={styles.countBadge} aria-hidden="true">
              {toMark.length}
            </span>
          )}
        </Button>
      </ButtonRow>
    </Dialog>
  );
}
