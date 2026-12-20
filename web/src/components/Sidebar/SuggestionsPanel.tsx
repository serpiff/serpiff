// The sidebar's Suggestions panel body (Issue #347, docs/design.md §24 "画面"
// and §13 "サイドバー"): Claude's review of the diff, listed for the reader to
// Accept (into the pending review) or Deny. Shown for every session; a
// `local_branch` one has no Accept (nothing to post to) but keeps Deny /
// Restore. The summary is a read-only report (§24 "サマリーのレポート") with
// Copy in every session. The header (count, `Run`) lives in
// `SidebarPanels.tsx`; this is what's underneath it, top to bottom: the run in
// flight, the last run's facts, the open suggestions per file, the ones made
// for an older commit, `Accept all (N)` / `Deny all`, the summary, and the
// collapsed `Denied`.

import { useIsMutating } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

import {
  keys,
  useAcceptAllSuggestions,
  useAcceptSuggestion,
  useCancelSuggestionRun,
  useDeleteSuggestions,
  useDenyAllSuggestions,
  usePutSuggestionState,
  useSession,
  useSuggestionBusy,
  useSuggestions,
  useSuggestionsMutating,
} from '../../api/queries';
import type { Suggestion, SuggestionRun, SuggestionSummary } from '../../api/types';
import { currentT, useT } from '../../i18n';
import { labelCountsText } from '../../lib/suggestionLabels';
import {
  acceptAllToast,
  deleteAllToast,
  denyAllToast,
  elapsedSeconds,
  groupByPath,
  isSuggestionCurrent,
  partitionSuggestions,
  runInfoParts,
  shortSha,
  suggestionErrorMessage,
  type SuggestionAction,
  suggestionLineLabel,
  suggestionPreview,
} from '../../lib/suggestions';
import { confirmAction } from '../../lib/tauri';
import { useJumpToRow } from '../../lib/useJumpToRow';
import { useAppStore } from '../../store';
import { Chevron } from '../Chevron/Chevron';
import { IconButton } from '../IconButton/IconButton';
import { TrashIcon } from '../Icons/TrashIcon';
import { SuggestionHtml } from '../Markdown/SuggestionHtml';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { EmptyMark } from './EmptyMark';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Badge } from '../Badge/Badge';
import styles from './SuggestionsPanel.module.css';

interface Props {
  sessionId: number;
}

/** The running line: spinner, `Running…` with the seconds so far, `Cancel`. */
function RunningLine({ sessionId, run }: { sessionId: number; run: SuggestionRun }) {
  const t = useT();
  const cancel = useCancelSuggestionRun(sessionId);
  const pushToast = useAppStore((s) => s.pushToast);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const secs = elapsedSeconds(run.started_at, now);
  return (
    <div className={styles.running}>
      <RunSpinner size={12} />
      <span>{secs !== null ? t('sidebar.suggestions.runningLineFor', { time: t('time.seconds', { n: secs }) }) : t('sidebar.suggestions.runningLine')}</span>
      <Button
        variant="link"
        tone="muted"
        size="xs"
        disabled={cancel.isPending}
        onClick={() =>
          cancel.mutate(run.id, {
            onError: (err) => {
              const message = suggestionErrorMessage('cancel the run', err, currentT());
              if (message !== null) pushToast(message, 'danger');
            },
          })
        }
      >
        {t('common.cancel')}
      </Button>
    </div>
  );
}

/** The last ended run: time, model, duration, dropped / not sent, the error. */
function RunInfo({ run, accepted }: { run: SuggestionRun; accepted: number }) {
  const t = useT();
  const [showFiles, setShowFiles] = useState(false);
  const parts = runInfoParts(run, accepted, t);
  const dot = t('common.dotSeparator');
  const notSent = run.files_not_sent.length;
  return (
    <div className={styles.runInfo}>
      <div className={styles.runInfoLine}>
        <span>{parts.join(dot)}</span>
        {run.status === 'canceled' && <span>{dot}{t('sidebar.suggestions.canceled')}</span>}
        {run.dropped > 0 && <span className={styles.warn}>{dot}{t('sidebar.suggestions.dropped', { n: run.dropped })}</span>}
        {notSent > 0 && (
          <>
            <span className={styles.warn}>{dot}</span>
            <button
              type="button"
              className={`${styles.linkBtn} ${styles.warn}`}
              title={run.files_not_sent.join('\n')}
              aria-expanded={showFiles}
              onClick={() => setShowFiles((v) => !v)}
            >
              {t('sidebar.suggestions.filesNotSent', { n: notSent })}
            </button>
          </>
        )}
      </div>
      {showFiles && (
        <ul className={styles.notSentList}>
          {run.files_not_sent.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {run.status === 'failed' && run.error && <div className={styles.runError}>{run.error}</div>}
    </div>
  );
}

/** The newest done run's summary: a read-only report (docs/design.md §24
 * "サマリーのレポート"). The heading row carries the label counts of the run's
 * suggestions, `Contains link`, and Copy. */
function SummaryBlock({ summary, counts }: { summary: SuggestionSummary; counts: string | null }) {
  const t = useT();
  const pushToast = useAppStore((s) => s.pushToast);

  function copy() {
    navigator.clipboard.writeText(summary.text).then(
      () => pushToast(t('sidebar.suggestions.summaryCopied')),
      (err: unknown) => pushToast(t('sidebar.suggestions.summaryCopyFailed', { message: err instanceof Error ? err.message : t('common.notAllowed') }), 'danger'),
    );
  }

  return (
    <div className={styles.summary}>
      <div className={styles.summaryHead}>
        <span className={styles.aiLabel}>{t('sidebar.suggestions.summary')}</span>
        {counts !== null && <span className={styles.labelCounts}>{counts}</span>}
        {summary.contains_link && <Badge look="outline" tone="danger">{t('common.containsLink')}</Badge>}
        <span className={styles.spacer} />
        <Button size="xs" onClick={copy}>
          {t('common.copy')}
        </Button>
      </div>
      <SuggestionHtml html={summary.html} className={styles.summaryBody} />
    </div>
  );
}

interface RowProps {
  sessionId: number;
  suggestion: Suggestion;
  /** `open`: a current open one (Accept / Deny, click to jump); `stale`: open
   * but for an older commit (Deny only, `at <sha7>`); `denied` (Restore, and
   * Accept when current). */
  kind: 'open' | 'stale' | 'denied';
  /** Whether the suggestion still lines up with the session. */
  current: boolean;
  canAccept: boolean;
  onJump?: (s: Suggestion) => void;
}

function SuggestionRow({ sessionId, suggestion, kind, current, canAccept, onJump }: RowProps) {
  const accept = useAcceptSuggestion(sessionId, suggestion.id);
  const setState = usePutSuggestionState(sessionId, suggestion.id);
  const del = useDeleteSuggestions(sessionId);
  const t = useT();
  const [failure, setFailure] = useState<{ action: SuggestionAction; err: unknown } | null>(null);
  const error = failure === null ? null : suggestionErrorMessage(failure.action, failure.err, t);
  // Also true while the card's Accept / Deny, Accept all, Deny all or a
  // Delete is going.
  const busy = useSuggestionBusy(sessionId, suggestion.id);
  // Delete waits for any suggestions mutation of the session (this covers
  // every key `useSuggestionBusy` reads, by prefix).
  const anyMutating = useSuggestionsMutating(sessionId);
  const showAccept = canAccept && current && (kind === 'open' || kind === 'denied');
  const muted = kind !== 'open';

  function doAccept() {
    setFailure(null);
    accept.mutate({}, { onError: (err) => setFailure({ action: 'accept the suggestion', err }) });
  }

  function doState(state: 'open' | 'denied') {
    setFailure(null);
    setState.mutate(
      { state },
      { onError: (err) => setFailure({ action: state === 'denied' ? 'deny the suggestion' : 'restore the suggestion', err }) },
    );
  }

  // Denied and not wanted: gone for good, no confirmation (docs/design.md §24).
  function doDelete() {
    setFailure(null);
    del.mutate([suggestion.id], {
      onError: (err) => setFailure({ action: 'delete the suggestion', err }),
    });
  }

  const label = suggestionLineLabel(suggestion);
  const preview = suggestionPreview(suggestion.body);
  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        {kind === 'open' && onJump ? (
          <button
            type="button"
            className={styles.rowJump}
            onClick={() => onJump(suggestion)}
            title={t('sidebar.suggestions.goToLine')}
          >
            <span className={styles.lineNo}>{label}</span>
            <span className={styles.preview}>{preview}</span>
          </button>
        ) : (
          <span className={`${styles.rowJump} ${muted ? styles.rowMuted : ''}`}>
            <span className={`${styles.lineNo} ${muted ? styles.lineNoMuted : ''}`}>{label}</span>
            <span className={styles.preview}>{preview}</span>
          </span>
        )}
        {kind === 'stale' && <span className={styles.atSha}>{t('common.atSha', { sha: shortSha(suggestion.head_sha) })}</span>}
        <ButtonRow className={styles.rowActions}>
          {kind === 'denied' ? (
            <Button size="xs" disabled={busy} onClick={() => doState('open')}>
              {t('common.restore')}
            </Button>
          ) : (
            <Button size="xs" disabled={busy} onClick={() => doState('denied')}>
              {t('common.deny')}
            </Button>
          )}
          {showAccept && (
            <Button variant="primary" tone="ai" size="xs" disabled={busy} onClick={doAccept}>
              {t('common.accept')}
            </Button>
          )}
          {kind === 'denied' && (
            <IconButton
              size={20}
              tone="danger"
              title={t('common.delete')}
              label={t('sidebar.suggestions.deleteLine', { label: suggestionLineLabel(suggestion) })}
              disabled={anyMutating}
              onClick={doDelete}
            >
              <TrashIcon />
            </IconButton>
          )}
        </ButtonRow>
      </div>
      {error !== null && <div className={styles.rowError}>{error}</div>}
    </li>
  );
}

export function SuggestionsPanel({ sessionId }: Props) {
  const t = useT();
  const query = useSuggestions(sessionId);
  const sessionQuery = useSession(sessionId);
  const acceptAll = useAcceptAllSuggestions(sessionId);
  const denyAll = useDenyAllSuggestions(sessionId);
  const deleteDenied = useDeleteSuggestions(sessionId);
  // Deny all and Delete all wait for anything else changing suggestions
  // (Accept, Deny, Restore, Accept all, Deny all, Delete) and for themselves,
  // until the list is re-read. Accept all waits for itself, Deny all and
  // Delete. All read the mutation cache, so they hold across a remount too.
  const anyMutating = useSuggestionsMutating(sessionId);
  const acceptingAll = useIsMutating({ mutationKey: keys.suggestionAcceptAll(sessionId) }) > 0;
  const denyingAll = useIsMutating({ mutationKey: keys.suggestionDenyAll(sessionId) }) > 0;
  const deleting = useIsMutating({ mutationKey: keys.suggestionDelete(sessionId) }) > 0;
  const pushToast = useAppStore((s) => s.pushToast);
  const jumpToRow = useJumpToRow(sessionId);
  const [deniedOpen, setDeniedOpen] = useState(false);

  const session = sessionQuery.data;
  const data = query.data;
  const isPullRequest = session?.kind.type === 'pull_request';
  const parts = useMemo(
    () => (data && session ? partitionSuggestions(data.suggestions, session) : null),
    [data, session],
  );

  if (query.isPending || !session) {
    return <div className={styles.status}>{t('common.loading')}</div>;
  }
  if (query.isError || !data || !parts) {
    return <div className={styles.status}>{query.error?.message ?? t('sidebar.suggestions.loadFailed')}</div>;
  }

  const acceptedOfLatest = data.latest ? parts.accepted.filter((s) => s.run_id === data.latest?.id).length : 0;
  const groups = groupByPath(parts.current);
  const nothingToList = parts.current.length === 0 && parts.stale.length === 0 && parts.denied.length === 0 && !data.summary;

  /** A row's click: land on the suggestion's line in the diff — the covering
   * declaration selected and the row anchored, the way a search landing does
   * (`SearchBar`'s `landOn`), but with an unfold + flash like an explicit jump. */
  async function jump(s: Suggestion) {
    await jumpToRow(s.path, s.side, s.line);
  }

  function doAcceptAll() {
    acceptAll.mutate(undefined, {
      onSuccess: (result) => {
        const toast = acceptAllToast(result, currentT());
        pushToast(toast.text, toast.tone);
      },
      onError: (err) => {
        const message = suggestionErrorMessage('accept the suggestions', err, currentT());
        if (message !== null) pushToast(message, 'danger');
      },
    });
  }

  // What Deny all acts on: every open suggestion in the list, current or not.
  const openIds = [...parts.current, ...parts.stale].map((s) => s.id);

  function doDenyAll() {
    denyAll.mutate(openIds, {
      onSuccess: (result) => {
        const toast = denyAllToast(result.denied.length, currentT());
        pushToast(toast.text, toast.tone);
      },
      onError: (err) => {
        const message = suggestionErrorMessage('deny all', err, currentT());
        if (message !== null) pushToast(message, 'danger');
      },
    });
  }

  // What Delete all acts on: every denied suggestion in the list (never the
  // summary).
  const deniedIds = parts.denied.map((s) => s.id);

  async function doDeleteAll() {
    if (!(await confirmAction(t('sidebar.suggestions.confirmDeleteAll', { n: deniedIds.length })))) return;
    deleteDenied.mutate(deniedIds, {
      onSuccess: (result) => {
        const toast = deleteAllToast(result.deleted.length, currentT());
        pushToast(toast.text, toast.tone);
      },
      onError: (err) => {
        const message = suggestionErrorMessage('delete all', err, currentT());
        if (message !== null) pushToast(message, 'danger');
      },
    });
  }

  return (
    <div className={styles.root}>
      {data.running && <RunningLine sessionId={sessionId} run={data.running} />}
      {data.latest && <RunInfo run={data.latest} accepted={acceptedOfLatest} />}

      {groups.map((g) => (
        <section key={g.path} className={styles.group}>
          <div className={styles.groupHead} title={g.path}>
            {g.path}
          </div>
          <ul className={styles.list}>
            {g.items.map((s) => (
              <SuggestionRow
                key={s.id}
                sessionId={sessionId}
                suggestion={s}
                kind="open"
                current
                canAccept={isPullRequest}
                onJump={(target) => void jump(target)}
              />
            ))}
          </ul>
        </section>
      ))}

      {parts.stale.length > 0 && (
        <section className={styles.group}>
          <div className={styles.groupHead}>{t('sidebar.suggestions.olderCommits')}</div>
          <ul className={styles.list}>
            {parts.stale.map((s) => (
              <SuggestionRow
                key={s.id}
                sessionId={sessionId}
                suggestion={s}
                kind="stale"
                current={false}
                canAccept={false}
              />
            ))}
          </ul>
        </section>
      )}

      {((isPullRequest && parts.current.length > 0) || openIds.length > 0) && (
        <ButtonRow className={styles.allButtons}>
          {openIds.length > 0 && (
            <Button size="sm" disabled={anyMutating} onClick={doDenyAll}>
              {t('sidebar.suggestions.denyAll', { n: openIds.length })}
            </Button>
          )}
          {isPullRequest && parts.current.length > 0 && (
            <Button variant="primary" tone="ai" size="sm" disabled={acceptingAll || denyingAll || deleting} onClick={doAcceptAll}>
              {t('sidebar.suggestions.acceptAll', { n: parts.current.length })}
            </Button>
          )}
        </ButtonRow>
      )}

      {data.summary && (
        <SummaryBlock
          key={data.summary.run_id}
          summary={data.summary}
          counts={labelCountsText(data.summary.run_id, data.suggestions, t)}
        />
      )}

      {parts.denied.length > 0 && (
        <section className={styles.group}>
          <div className={styles.deniedBar}>
            <button
              type="button"
              className={styles.deniedHead}
              aria-expanded={deniedOpen}
              onClick={() => setDeniedOpen((v) => !v)}
            >
              <Chevron open={deniedOpen} size={10} />
              <span>{t('sidebar.suggestions.deniedHead', { n: parts.denied.length })}</span>
            </button>
            <Button variant="link" tone="danger" size="xs" disabled={anyMutating} onClick={doDeleteAll}>
              {t('sidebar.suggestions.deleteAll')}
            </Button>
          </div>
          {deniedOpen && (
            <ul className={styles.list}>
              {parts.denied.map((s) => (
                <SuggestionRow
                  key={s.id}
                  sessionId={sessionId}
                  suggestion={s}
                  kind="denied"
                  current={isSuggestionCurrent(s, session)}
                  canAccept={isPullRequest}
                />
              ))}
            </ul>
          )}
        </section>
      )}

      {nothingToList && !data.running && (
        <EmptyMark
          text={data.latest ? t('sidebar.suggestions.emptyNoOpen') : t('sidebar.suggestions.emptyNone')}
        />
      )}
    </div>
  );
}
