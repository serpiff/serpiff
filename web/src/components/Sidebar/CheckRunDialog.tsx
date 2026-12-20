// A check run's detail dialog (Issue #427 stage 4, docs/design.md §29 "詳細のダイアログ") — opened
// from a check run's row in the Checks panel (`ChecksPanel.tsx`). Same shape as
// `ConversationDialog` (see its doc for the reasoning): `App.tsx` mounts it INSIDE `.diffArea`
// (in its always-present `.popoutHost`, §48「ポップアウトを閉じる速さ」), it covers only the diff area, it is not truly modal (`role="dialog"` without `aria-modal`; the
// sidebar stays usable when docked; as a card it is covered, docs/design.md §48「ポップアウトと
// サイドバーのカード」), and `App.tsx` covers `<DiffView>` (`data-covered`, `aria-hidden`; §48「覆われた側に
// `inert` を使わない」) while it is open (`selectDiffCovered`). Content, top to bottom: the header, Steps, Annotations, Output and Log.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '../../api/client';
import type { RerunChecksBody } from '../../api/client';
import { useCheckRunDetail, useChecksCache, useRerunChecks, useSession } from '../../api/queries';
import type { CheckActions, CheckAnnotation, CheckRunDetail, CheckRunItem } from '../../api/types';
import {
  ANNOTATION_MARK,
  CATEGORY_MARK,
  annotationKeys,
  annotationLocation,
  checkDisplayName,
  checkLinkUrl,
  checkStepTime,
  checksErrorText,
  checksRerunErrorText,
  followCheckRun,
  runHasFailing,
} from '../../lib/checks';
import { useDevelopScope } from '../../lib/developScope';
import { takeCheckDialogOpener } from '../../lib/checkDialogOpener';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import type { T } from '../../i18n';
import { isModalDialogOpen } from '../../lib/searchBar';
import { useTheme } from '../../lib/theme';
import { POPOUT_ATTR } from '../../lib/useCoveredFocusGuard';
import { useJumpToRow } from '../../lib/useJumpToRow';
import { useAnnotationRowIndexes } from '../../lib/useSessionAnnotations';
import { isFrontDialogOpen, useAppStore } from '../../store';
import { ExternalLinkIcon } from '../ExternalLinkIcon/ExternalLinkIcon';
import { Markdown } from '../Markdown/Markdown';
import { CheckLogSection } from './CheckLogView';
import { CheckTime } from './CheckTime';
import { Button } from '../Button/Button';
import { CloseButton } from '../IconButton/CloseButton';
import styles from './CheckRunDialog.module.css';

const TITLE_ID = 'check-run-dialog-title';

interface Props {
  sessionId: number;
}

/**
 * Renders `null` while closed, and also while the run is not in the cached Checks list: the list
 * is read, not fetched (`useChecksCache`; `SidebarPanels` owns the polling). A re-run gives every
 * check run a new id, so a run that has vanished from a loaded list is followed to the first run
 * of the same display name (`followCheckRun`), found in the same render so `visible` never drops
 * (the focus effect would close and reopen); the store's id follows. With no such run the store's
 * id is reset, so the diff does not stay covered under a dialog that is not there.
 */
export function CheckRunDialog({ sessionId }: Props) {
  const runId = useAppStore((s) => s.checkDialogRunId);
  const setRunId = useAppStore((s) => s.setCheckDialogRunId);
  const session = useSession(sessionId);
  // The Develop screen mounts this for a session that has a pull request, a branch session's included (docs/design.md §68).
  const develop = useDevelopScope();
  const isPullRequest = develop || session.data?.kind.type === 'pull_request';
  const checks = useChecksCache(sessionId);
  const loaded = checks.data !== undefined;
  // The run last drawn, for `followCheckRun`. State set during render (React's "adjust state
  // while rendering"), so the render that finds the id gone still sees the run as it was shown.
  const [lastItem, setLastItem] = useState<CheckRunItem | null>(null);
  const item = checks.data ? followCheckRun(checks.data.items, runId, lastItem) : undefined;
  const nextLast = runId === null ? null : (item ?? lastItem);
  if (nextLast !== lastItem) setLastItem(nextLast);
  const visible = isPullRequest && item !== undefined;

  useEffect(() => {
    if (runId === null || !loaded) return;
    // Only while the store still holds the id this render was for: another dialog may have opened
    // (and nulled it) since, and `setRunId` would then close or override that one. (Not covered by
    // a test: it needs the store to change between a render and its effect.)
    if (useAppStore.getState().checkDialogRunId !== runId) return;
    if (item === undefined) setRunId(null);
    else if (item.id !== runId) setRunId(item.id);
  }, [runId, loaded, item, setRunId]);

  const close = useCallback(() => setRunId(null), [setRunId]);

  const dialogRef = useRef<HTMLDivElement>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  // The run the dialog was last open on: a re-run re-keys the Checks rows, so the opener may be
  // gone by the time the dialog closes, and the row of the run it followed is looked up instead.
  const lastRunId = useRef<number | null>(null);
  const shownId = item?.id;
  useEffect(() => {
    if (shownId !== undefined) lastRunId.current = shownId;
  }, [shownId]);

  // Focus the dialog itself on open, and give focus back to what had it (the row that opened it)
  // on close.
  useEffect(() => {
    if (!visible) return;
    previouslyFocused.current =
      takeCheckDialogOpener() ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    dialogRef.current?.focus();
    return () => {
      // Only when the focus was lost with the dialog (it is on `body`): not taken from wherever the
      // user has moved it since (a session in the list, an input).
      const a = document.activeElement;
      if (a !== null && a !== document.body) return;
      const opener = previouslyFocused.current;
      if (opener?.isConnected) opener.focus();
      else if (lastRunId.current !== null) {
        document.querySelector<HTMLElement>(`[data-check-run-id="${lastRunId.current}"]`)?.focus();
      }
    };
  }, [visible]);

  // A re-keyed `DialogContent` (the dialog followed a run) drops the focus it held to `body`:
  // take it back, but only if it was lost (on `body`): not from an input elsewhere (the dialog is not modal).
  useEffect(() => {
    if (!visible) return;
    const a = document.activeElement;
    if (a === null || a === document.body) dialogRef.current?.focus();
  }, [visible, shownId]);

  // Switching to another row while the dialog is open: focus should go back to that row, the
  // newest opener (the mount effect above already took the first one).
  useEffect(() => {
    if (!visible) return;
    const opener = takeCheckDialogOpener();
    if (opener) previouslyFocused.current = opener;
  }, [visible, runId]);

  if (!visible) return null;

  return (
    <div className={styles.backdrop} onClick={close}>
      <div
        className={styles.dialog}
        role="dialog"
        {...{ [POPOUT_ATTR]: '' }}
        aria-labelledby={TITLE_ID}
        tabIndex={-1}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <DialogContent
          key={item.id}
          sessionId={sessionId}
          item={item}
          hasFailing={item.actions !== null && runHasFailing(checks.data?.items ?? [], item.actions.run_id)}
          onClose={close}
        />
      </div>
    </div>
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

type RerunKind = RerunChecksBody['kind'];

/** How long a "Confirm re-run" waits for the second press before it goes back. */
const CONFIRM_MS = 3000;

function DialogContent({
  sessionId,
  item,
  hasFailing,
  onClose,
}: {
  sessionId: number;
  item: CheckRunItem;
  hasFailing: boolean;
  onClose: () => void;
}) {
  // The two-step confirm lives here (not in the outer component) because Esc, which the dialog
  // takes at the document in the capture phase, has to know about it: with a confirm pending it
  // only takes the confirm back. `key={item.id}` resets it all when the dialog follows a run.
  const t = useT();
  // No Rerun from outside (§94).
  const canRerun = useCan('checksRerun');
  const [confirming, setConfirming] = useState<RerunKind | null>(null);
  const rerun = useRerunChecks(sessionId);
  const { reset: resetRerun, mutate: mutateRerun } = rerun;
  const isSending = rerun.isPending;

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (isFrontDialogOpen()) return; // a front-most dialog (see selectFrontDialogOpen) is open
      // An aria-modal dialog the store does not list (Request reviewers, ...) is above this pane and takes
      // this Esc, and an Esc during IME composition, which that dialog lets through, is not this pane's
      // either: docs/design.md §48 「ポップアウトの Escape」.
      if (isModalDialogOpen()) return;
      if (e.key !== 'Escape') return;
      // Capture phase + stopImmediatePropagation: see `ConversationDialog`.
      e.stopImmediatePropagation();
      e.preventDefault();
      if (confirming !== null) setConfirming(null);
      else onClose();
    }
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [confirming, onClose]);

  // A pending confirm goes back after 3 s, or on any click that is not on the confirming button
  // (another re-run button, the close button, the sidebar, ...). The press on another re-run
  // button then sets its own confirm (`pressRerun`).
  useEffect(() => {
    if (confirming === null) return;
    const timer = setTimeout(() => setConfirming(null), CONFIRM_MS);
    function handleClick(e: MouseEvent) {
      if (e.target instanceof Element && e.target.closest('[data-rerun-confirming]')) return;
      setConfirming(null);
    }
    document.addEventListener('click', handleClick, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('click', handleClick, true);
    };
  }, [confirming]);

  const pressRerun = useCallback(
    (kind: RerunKind, body: RerunChecksBody) => {
      if (isSending) return;
      if (confirming !== kind) {
        resetRerun();
        setConfirming(kind);
        return;
      }
      setConfirming(null);
      mutateRerun(body);
    },
    [isSending, confirming, resetRerun, mutateRerun],
  );

  const detail = useCheckRunDetail(sessionId, item.id, true);
  // The detail is read once per open, so a job that finishes while the dialog is up would keep its
  // old Steps / Annotations: read it again when the list says the run's state moved.
  const state = `${item.status}|${item.conclusion}|${item.completed_at}`;
  const lastState = useRef(state);
  const { refetch } = detail;
  useEffect(() => {
    if (lastState.current === state) return;
    lastState.current = state;
    void refetch();
  }, [state, refetch]);
  const { workflow, name } = checkDisplayName(item);
  const url = checkLinkUrl(item);
  const attempt = detail.data?.attempt ?? null;

  let sections;
  if (detail.data) {
    sections = <DetailSections sessionId={sessionId} detail={detail.data} onClose={onClose} />;
  } else if (detail.isError) {
    const { message, hint } = errorParts(detail.error, t);
    sections = (
      <div className={styles.note}>
        <div className={styles.error}>{t('sidebar.checks.loadRunFailed', { message })}</div>
        {hint && <div className={styles.hint}>{hint}</div>}
      </div>
    );
  } else {
    sections = <div className={styles.note}>{t('common.loading')}</div>;
  }

  return (
    <>
      <div className={styles.header}>
        <span className={`${styles.mark} ${styles[item.category]}`} role="img" aria-label={t(`sidebar.checks.category.${item.category}`)}>
          {CATEGORY_MARK[item.category]}
        </span>
        <h2 id={TITLE_ID} className={styles.title} title={workflow ? `${workflow} / ${name}` : name}>
          {workflow && <span className={styles.workflow}>{workflow} / </span>}
          {name}
        </h2>
        <span className={styles.category}>{t(`sidebar.checks.category.${item.category}`)}</span>
        <CheckTime item={item} active className={styles.time} />
        {attempt !== null && <span className={styles.category}>{t('sidebar.checks.attempt', { n: attempt })}</span>}
        <span className={styles.spacer} />
        {item.actions !== null && canRerun && (
          <RerunButtons
            actions={item.actions}
            hasFailing={hasFailing}
            confirming={confirming}
            sendingKind={rerun.isPending ? (rerun.variables?.kind ?? null) : null}
            onPress={pressRerun}
          />
        )}
        {url && (
          <a className={styles.githubLink} href={url} title={t('common.openOnGitHub')} {...externalLinkClickHandlers(url)}>
            GitHub <ExternalLinkIcon size={12} />
          </a>
        )}
        <CloseButton onClick={onClose} title={t('common.withKey', { label: t('common.close'), key: 'Esc' })} />
      </div>
      {rerun.error && <RerunError error={rerun.error} />}
      <div className={styles.body}>
        {sections}
        {item.actions !== null && <CheckLogSection sessionId={sessionId} item={item} />}
      </div>
    </>
  );
}

/** The re-run buttons (§29 "再実行"): `Re-run failed jobs` only while the run has a failing job in the
 * list; the pending ones too are offered (GitHub's 403 for a running one is worth showing). A
 * pressed button turns into "Confirm re-run"; its text change is announced through the group's
 * live region. While one is being sent all are `aria-disabled` (not `disabled`, which would drop
 * the focus to `body`), the others keeping their text; `onPress` ignores presses meanwhile. */
function RerunButtons({
  actions,
  hasFailing,
  confirming,
  sendingKind,
  onPress,
}: {
  actions: CheckActions;
  hasFailing: boolean;
  confirming: RerunKind | null;
  /** The kind being sent; the others show as disabled with their own text. */
  sendingKind: RerunKind | null;
  onPress: (kind: RerunKind, body: RerunChecksBody) => void;
}) {
  const t = useT();
  const buttons: { kind: RerunKind; label: string; body: RerunChecksBody }[] = [
    ...(hasFailing ? [{ kind: 'failed' as const, label: t('sidebar.checks.rerunFailedJobs'), body: { kind: 'failed' as const, run_id: actions.run_id } }] : []),
    { kind: 'all', label: t('sidebar.checks.rerunAllJobs'), body: { kind: 'all', run_id: actions.run_id } },
    { kind: 'job', label: t('sidebar.checks.rerunThisJob'), body: { kind: 'job', job_id: actions.job_id } },
  ];
  return (
    <span className={styles.rerun} aria-live="polite">
      {buttons.map(({ kind, label, body }) => {
        const isConfirming = confirming === kind;
        return (
          <Button
            key={kind}
            {...(isConfirming ? ({ variant: 'primary', tone: 'warn' } as const) : ({ variant: 'secondary', tone: 'muted' } as const))}
            size="sm"
            busy={sendingKind === kind}
            aria-disabled={sendingKind !== null || undefined}
            data-rerun-confirming={isConfirming ? '' : undefined}
            onClick={() => onPress(kind, body)}
          >
            {sendingKind === kind ? t('sidebar.checks.rerunning') : isConfirming ? t('sidebar.checks.rerunConfirm') : label}
          </Button>
        );
      })}
    </span>
  );
}

function RerunError({ error }: { error: Error }) {
  const t = useT();
  const { message, hint } = checksRerunErrorText(
    error.message,
    error instanceof ApiError ? error.status : undefined,
    error instanceof ApiError ? error.code : undefined,
    t,
  );
  return (
    <div className={styles.rerunError} role="alert">
      <span className={styles.error}>{t('sidebar.checks.rerunError', { message })}</span>
      {hint && <span className={styles.hint}> {hint}</span>}
    </div>
  );
}

function DetailSections({ sessionId, detail, onClose }: { sessionId: number; detail: CheckRunDetail; onClose: () => void }) {
  const theme = useTheme();
  const t = useT();
  const { output } = detail;
  return (
    <>
      {detail.steps.length > 0 && (
        <section className={styles.section}>
          <h3 className={styles.heading}>{t('sidebar.checks.steps')}</h3>
          <ol className={styles.steps}>
            {detail.steps.map((step) => (
              <li key={step.number} className={styles.step}>
                <span className={`${styles.stepMark} ${styles[step.category]}`} role="img" aria-label={t(`sidebar.checks.category.${step.category}`)}>
                  {CATEGORY_MARK[step.category]}
                </span>
                <span className={styles.stepNumber}>{step.number}</span>
                <span className={styles.stepName}>{step.name}</span>
                <span className={styles.stepTime}>{checkStepTime(step, t) ?? ''}</span>
              </li>
            ))}
          </ol>
        </section>
      )}
      {detail.annotations.length > 0 && (
        <AnnotationsSection
          sessionId={sessionId}
          annotations={detail.annotations}
          truncated={detail.annotations_truncated}
          onClose={onClose}
        />
      )}
      {output && (output.title || output.summary_rendered || output.text_rendered) && (
        <section className={styles.section}>
          <h3 className={styles.heading}>{t('sidebar.checks.output')}</h3>
          {output.title && <div className={styles.outputTitle}>{output.title}</div>}
          {output.summary_rendered && <Markdown rendered={output.summary_rendered} theme={theme} />}
          {output.text_rendered && <Markdown rendered={output.text_rendered} theme={theme} />}
        </section>
      )}
    </>
  );
}

function AnnotationsSection({
  sessionId,
  annotations,
  truncated,
  onClose,
}: {
  sessionId: number;
  annotations: CheckAnnotation[];
  truncated: boolean;
  onClose: () => void;
}) {
  const t = useT();
  // Develop has no diff: an annotation is only listed, with no jump and no "outside the diff" mark (docs/design.md §68).
  const diffSessionId = useDevelopScope() ? undefined : sessionId;
  const rowIndexes = useAnnotationRowIndexes(diffSessionId, annotations);
  const keys = useMemo(() => annotationKeys(annotations), [annotations]);
  const jumpToRow = useJumpToRow(diffSessionId);

  /** Land on the annotation's line (RIGHT side, `end_line`), then close the dialog. */
  async function jump(a: CheckAnnotation) {
    await jumpToRow(a.path, 'right', a.end_line);
    onClose();
  }

  return (
    <section className={styles.section}>
      <h3 className={styles.heading}>
        {t('sidebar.checks.annotations')} <span className={styles.count}>{annotations.length}</span>
        {truncated && <span className={styles.count}>{t('sidebar.checks.annotationsFirst', { n: annotations.length })}</span>}
      </h3>
      <ul className={styles.annotations}>
        {annotations.map((a, i) => {
          const content = (
            <>
              <span className={`${styles.level} ${styles[a.level]}`} role="img" aria-label={t(`diff.annotation.level.${a.level}`)}>
                {ANNOTATION_MARK[a.level]}
              </span>
              <span className={styles.annotationMain}>
                <span className={styles.annotationHead}>
                  <span className={styles.location}>{annotationLocation(a)}</span>
                  {a.title && <span className={styles.annotationTitle}>{a.title}</span>}
                  {rowIndexes[i] === null && <span className={styles.outside}>{t('sidebar.checks.annotationOutside')}</span>}
                </span>
                <span className={styles.message}>{a.message}</span>
              </span>
            </>
          );
          return (
            <li key={keys[i]}>
              {typeof rowIndexes[i] === 'number' ? (
                <button type="button" className={`${styles.annotation} ${styles.annotationButton}`} onClick={() => void jump(a)}>
                  {content}
                </button>
              ) : (
                <div className={styles.annotation}>{content}</div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
