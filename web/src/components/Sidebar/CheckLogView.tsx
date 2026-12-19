// The Log section of a check run's detail dialog (Issue #427 stage 4, docs/design.md §29 "ログ"):
// an Actions job's log, fetched only when this renders (the dialog is open and the job is not
// running). The server sends the lines already split (kind, fold, ANSI colour segments);
// `lib/checkLog.ts` builds the rows from which folds are open, and a virtual list shows them (a
// log can be tens of thousands of lines). Folds start closed except the first error's, which is
// scrolled to.

import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useState } from 'react';

import { ApiError } from '../../api/client';
import { useCheckLog } from '../../api/queries';
import { useT } from '../../i18n';
import type { CheckLog, CheckRunItem, LogLine } from '../../api/types';
import { checkLogErrorText, checkLinkUrl } from '../../lib/checks';
import { buildLogRows, initialLogView, logRowIndexOf, toggleGroup } from '../../lib/checkLog';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { ExternalLinkIcon } from '../ExternalLinkIcon/ExternalLinkIcon';
import styles from './CheckLogView.module.css';

/** Every row is one line high: lines never wrap (the list scrolls sideways instead), so the
 * virtual list needs no measuring. */
const ROW_HEIGHT = 18;

const LEVEL_MARK: Partial<Record<LogLine['kind'], string>> = {
  error: '✕',
  warning: '⚠',
  notice: '●',
};

function Segments({ line }: { line: LogLine }) {
  return (
    <>
      {line.segments.map((seg, i) => {
        const cls = [seg.fg ? styles[`fg-${seg.fg}`] : '', seg.bold ? styles.bold : ''].filter(Boolean).join(' ');
        return (
          <span key={i} className={cls || undefined}>
            {seg.text}
          </span>
        );
      })}
    </>
  );
}

function LogView({ log }: { log: CheckLog }) {
  const t = useT();
  const [initial] = useState(() => initialLogView(log.lines));
  const [open, setOpen] = useState(initial.open);
  const rows = useMemo(() => buildLogRows(log.lines, open), [log.lines, open]);
  // Where the list starts, worked out once from the starting folds (later folding does not move it).
  const [startIndex] = useState(() => logRowIndexOf(buildLogRows(log.lines, initial.open), initial.target));
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);

  // The list is only read in this render (nothing memoized hangs off the virtualizer's functions).
  // eslint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollEl,
    estimateSize: () => ROW_HEIGHT,
    overscan: 20,
    // The first frame, before the element is measured (and where nothing is laid out at all).
    initialRect: { width: 800, height: 400 },
  });

  useEffect(() => {
    if (scrollEl === null || startIndex < 0) return;
    virtualizer.scrollToIndex(startIndex, { align: initial.target === 'end' ? 'end' : 'center' });
  }, [virtualizer, scrollEl, startIndex, initial.target]);

  return (
    <div className={styles.log} ref={setScrollEl} tabIndex={0} role="log" aria-label={t('sidebar.checks.logLabel')}>
      <div className={styles.inner} style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((v) => {
          const row = rows[v.index];
          if (!row) return null;
          const style = { height: ROW_HEIGHT, transform: `translateY(${v.start}px)` };
          const { line } = row;
          if (row.type === 'group') {
            return (
              <button
                key={v.key}
                type="button"
                className={`${styles.row} ${styles.groupRow}`}
                style={style}
                aria-expanded={row.open}
                onClick={() => setOpen((cur) => toggleGroup(cur, row.group))}
              >
                <span className={styles.gutter} aria-hidden="true">
                  {row.open ? '▾' : '▸'}
                </span>
                <Segments line={line} />
              </button>
            );
          }
          const cls = [styles.row, styles[line.kind], line.group !== undefined ? styles.inGroup : ''].filter(Boolean).join(' ');
          return (
            <div key={v.key} className={cls} style={style}>
              <span className={styles.gutter} aria-hidden="true">
                {LEVEL_MARK[line.kind] ?? ''}
              </span>
              <Segments line={line} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function NeverRan() {
  const t = useT();
  return <div className={styles.note}>{t('sidebar.checks.logNeverRan')}</div>;
}

function NotAvailable({ url }: { url: string | null }) {
  const t = useT();
  return (
    <div className={styles.note}>
      {t('sidebar.checks.logNotAvailable')}
      {url && (
        <>
          {' '}
          <a className={styles.link} href={url} {...externalLinkClickHandlers(url)}>
            {t('sidebar.checks.viewOnGitHub')} <ExternalLinkIcon size={12} />
          </a>
        </>
      )}
    </div>
  );
}

interface Props {
  sessionId: number;
  /** An Actions job (`actions` non-null). */
  item: CheckRunItem;
}

export function CheckLogSection({ sessionId, item }: Props) {
  const t = useT();
  const jobId = item.actions?.job_id ?? null;
  // An unfinished job's log cannot be read (§29 "ログ"): GitHub is not asked at all. Queued /
  // waiting ones (no `started_at` yet) are pending too, not only the running.
  const running = item.category === 'pending';
  // A skipped job never ran, so it has no log: not asked either.
  const skipped = item.category === 'skipped';
  const query = useCheckLog(sessionId, jobId, !running && !skipped);
  const url = checkLinkUrl(item);

  const refreshError =
    query.isError && query.data
      ? checkLogErrorText(
        query.error.message,
        query.error instanceof ApiError ? query.error.status : undefined,
        query.error instanceof ApiError ? query.error.code : undefined,
        t,
      )
      : null;

  const refreshNote = refreshError && (
    <div className={styles.note}>
      <div className={styles.loadError}>{t('sidebar.checks.logRefreshFailed', { message: refreshError.message })}</div>
      {refreshError.hint && <div className={styles.hint}>{refreshError.hint}</div>}
    </div>
  );

  let body;
  if (running) body = <NotAvailable url={url} />;
  else if (skipped) body = <NeverRan />;
  else if (query.data) {
    // A failed re-read keeps what is on screen (the log, or the "not available yet" note, which is
    // the one that is actually re-read: `available: false` is stale at once) with a line above it,
    // as the Checks panel does.
    if (!query.data.available) {
      body = (
        <>
          {refreshNote}
          {query.data.never_ran ? <NeverRan /> : <NotAvailable url={url} />}
        </>
      );
    } else {
      body = (
        <>
          {refreshNote}
          {query.data.truncated && <div className={styles.note}>{t('sidebar.checks.logTruncated')}</div>}
          <LogView key={`${sessionId}:${jobId}`} log={query.data} />
        </>
      );
    }
  } else if (query.isError) {
    const { message, hint } = checkLogErrorText(
      query.error.message,
      query.error instanceof ApiError ? query.error.status : undefined,
      query.error instanceof ApiError ? query.error.code : undefined,
      t,
    );
    body = (
      <div className={styles.note}>
        <div className={styles.loadError}>{t('common.logLoadFailed', { message })}</div>
        {hint && <div className={styles.hint}>{hint}</div>}
      </div>
    );
  } else body = <div className={styles.note}>{t('common.loading')}</div>;
  return (
    <section className={styles.section}>
      <h3 className={styles.heading}>{t('sidebar.checks.log')}</h3>
      {body}
    </section>
  );
}
