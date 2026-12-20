// The sidebar's Checks panel body (Issue #427, docs/design.md §29 "区画" and §13): the CI
// results of the session's head commit, one row per item in the server's order (failing →
// pending → cancelled → success → neutral → skipped). The header (the `✕ N ● N ✓ N` counts)
// lives in `SidebarPanels.tsx`; this is what's underneath it. A row is a state mark in the
// category's colour, the name (`workflow / job` for an Actions job, the workflow dimmed), a
// small `Required`, and at the right the time (a finished run's duration, a running one's
// elapsed time and `…`) or `↗` for a status. A check run's row opens its detail dialog
// (`CheckRunDialog`), a status's row is a link. A status's `description` is the second line.
// The second line also says "N outside the diff" (§29): the check run's annotations that bind to no
// line of the diff (`useAnnotationPlacement`).

import { ApiError } from '../../api/client';
import { useChecksCache } from '../../api/queries';
import type { CheckItem } from '../../api/types';
import { useT } from '../../i18n';
import type { T } from '../../i18n';
import {
  CATEGORY_MARK,
  checkDisplayName,
  checkLinkUrl,
  checksErrorText,
} from '../../lib/checks';
import { useDevelopScope } from '../../lib/developScope';
import { shortSha } from '../../lib/mergeDialog';
import { rememberCheckDialogOpener } from '../../lib/checkDialogOpener';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { useAnnotationPlacement } from '../../lib/useSessionAnnotations';
import { useAppStore } from '../../store';
import { CheckTime } from './CheckTime';
import { EmptyMark } from './EmptyMark';
import styles from './ChecksPanel.module.css';

interface Props {
  sessionId: number;
  /** Whether the panel is open; a folded one stops the running rows' per-second tick. */
  active: boolean;
}

function RowTime({ item, active }: { item: CheckItem; active: boolean }) {
  if (item.type === 'status') {
    return checkLinkUrl(item) ? (
      <span className={styles.time} aria-hidden="true">
        ↗
      </span>
    ) : null;
  }
  return <CheckTime item={item} active={active} className={styles.time} />;
}

function CheckRow({ item, active, outside, onOpen }: { item: CheckItem; active: boolean; outside: number; onOpen: (id: number) => void }) {
  const t = useT();
  const { workflow, name } = checkDisplayName(item);
  const url = checkLinkUrl(item);
  const description = item.type === 'status' ? item.description : null;
  const content = (
    <>
      <span className={`${styles.mark} ${styles[item.category]}`} aria-label={t(`sidebar.checks.category.${item.category}`)} role="img">
        {CATEGORY_MARK[item.category]}
      </span>
      <span className={styles.main}>
        <span className={styles.nameLine}>
          <span className={styles.name} title={workflow ? `${workflow} / ${name}` : name}>
            {workflow && <span className={styles.workflow}>{workflow} / </span>}
            {name}
          </span>
          {item.required && <span className={styles.required}>{t('sidebar.checks.required')}</span>}
        </span>
        {description && <span className={styles.description}>{description}</span>}
        {outside > 0 && <span className={styles.description}>{t('sidebar.checks.outsideDiff', { n: outside })}</span>}
      </span>
      <RowTime item={item} active={active} />
    </>
  );
  // A check run's row opens the detail dialog (§29 "詳細のダイアログ"). A status's row is a real
  // `<a>` (§17 "外部リンク": `externalLinkClickHandlers` decides app vs browser); no URL: a plain
  // row with the normal cursor.
  if (item.type === 'check_run') {
    return (
      <button type="button" className={`${styles.row} ${styles.link} ${styles.button}`} data-check-run-id={item.id} onClick={(e) => {
          rememberCheckDialogOpener(e.currentTarget);
          onOpen(item.id);
        }}>
        {content}
      </button>
    );
  }
  return url ? (
    <a className={`${styles.row} ${styles.link}`} href={url} {...externalLinkClickHandlers(url)}>
      {content}
    </a>
  ) : (
    <div className={styles.row}>{content}</div>
  );
}

function errorParts(error: Error, t: T): { message: string; hint: string | null } {
  return checksErrorText(
    error.message,
    error instanceof ApiError ? error.status : undefined,
    error instanceof ApiError ? error.code : undefined,
    t,
  );
}

export function ChecksPanel({ sessionId, active }: Props) {
  // Reads the list without owning it: `SidebarPanels` is the one observer that fetches and polls
  // (a second `useChecks` here put a second `refetchInterval` timer up while a check was pending).
  // The Loading / error states below are the same key's state.
  const t = useT();
  const query = useChecksCache(sessionId);
  const openDialog = useAppStore((s) => s.setCheckDialogRunId);
  // No "N outside the diff" in the Develop screen, which has no diff (docs/design.md §68).
  const develop = useDevelopScope();
  const { outsideByRun } = useAnnotationPlacement(develop ? undefined : sessionId);

  if (!query.data) {
    if (query.isError) {
      const { message, hint } = errorParts(query.error, t);
      return (
        <div className={styles.root}>
          <div className={styles.status}>
            <div className={styles.error}>{t('sidebar.checks.loadFailed', { message })}</div>
            {hint && <div className={styles.hint}>{hint}</div>}
          </div>
        </div>
      );
    }
    return (
      <div className={styles.root}>
        <div className={styles.status}>{t('sidebar.checks.loading')}</div>
      </div>
    );
  }

  const items = query.data.items;
  const refreshError = query.isError ? errorParts(query.error, t) : null;
  return (
    <div className={styles.root}>
      {refreshError && (
        <div className={styles.refreshError}>
          <div>{t('sidebar.checks.refreshFailed', { message: refreshError.message })}</div>
          {refreshError.hint && <div className={styles.hint}>{refreshError.hint}</div>}
        </div>
      )}
      {develop && (
        // Which commit the results are of (§68 「区画の中身」): a push's new head has no result yet, and the previous one's green must not be read as its.
        <div className={styles.commit} data-checks-commit>
          {t('sidebar.checks.forCommit', { sha: shortSha(query.data.head_sha) })}
        </div>
      )}
      {items.length === 0 ? (
        <EmptyMark text={t('sidebar.checks.empty')} />
      ) : (
        <ul className={styles.list}>
          {items.map((item) => (
            <li key={item.type === 'check_run' ? `run-${item.id}` : `status-${item.context}`}>
              <CheckRow item={item} active={active} outside={item.type === 'check_run' ? (outsideByRun.get(item.id) ?? 0) : 0} onOpen={openDialog} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
