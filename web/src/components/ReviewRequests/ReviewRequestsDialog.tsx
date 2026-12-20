// The review-request dialog (Issue #497, docs/design.md §34 「ダイアログ」),
// opened by `ReviewRequestsChip`: the PRs with a review requested from the
// viewer, grouped under an `owner/name` heading per repo (like the PR
// picker's sections). Each row carries one 24×24 icon button at its end —
// `Open session` for a row that has a session, `Create session` for one that
// does not — and the row itself is not clickable (so a stray click cannot
// start the heavy worktree creation). Issue #532 (§34 「Dismiss と新規」): a
// second icon button Dismisses the row (it moves under the folded
// `Dismissed (K)`, where it can be Restored), and a new row has a red dot at
// its avatar's top right.
//
// Issue #999 (§45「見つけやすくする」): the bottom of the dialog has a checkbox per registered repo (with or
// without a request here, in the session list's order) for creating a session when my review is requested,
// also under `No review requests.`.
//
// The shell, Escape / Tab and the focus are `Dialog`'s (docs/design.md §48). Mounted by the PARENT only while
// open (`App.tsx`), so every hook here runs unconditionally. The data comes from
// the parent too (the one `useReviewRequests`); `App.tsx` refetches it when
// the dialog opens.

import { useIsMutating, useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '../../api/client';
import {
  createSessionMutationOptions,
  dismissReviewRequestMutationOptions,
  isCreatingSession,
  keys,
  repoSettingsQueryOptions,
  updateRepoSettingsMutationOptions,
  reviewRequestCreateKey,
  useIsCreatingSession,
  useRepoSettings,
  useRepos,
  useSessions,
} from '../../api/queries';
import type { ReviewRequestEntry, ReviewRequestsResponse } from '../../api/types';
import { currentT, useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { errorMarkText, failureMark } from '../../lib/errorMark';
import type { ErrorMark } from '../../lib/errorMark';
import {
  activeReviewRequests,
  createSessionBodyFor,
  dismissedReviewRequests,
  groupReviewRequests,
  reviewRequestKey,
  reviewRequestsHeading,
} from '../../lib/reviewRequests';
import { groupByRepo } from '../../lib/sessionGroups';
import { repoText } from '../../lib/repoLabels';
import { useRepoLabels } from '../../lib/useRepoLabels';
import { useAppStore } from '../../store';
import { RepoLabel } from '../RepoLabel/RepoLabel';
import { NoticeRowButton } from '../DiffView/NoticeRow';
import { Dialog } from '../Dialog/Dialog';
import { useDialogCovered } from '../Dialog/useModalDialog';
import { EyeOffIcon } from '../Icons/EyeOffIcon';
import { JumpIcon } from '../Icons/JumpIcon';
import { PlusIcon } from '../Icons/PlusIcon';
import { RestoreIcon } from '../Icons/RestoreIcon';
import { PullRequestRowSummary } from '../NewSessionForm/PullRequestRowParts';
import { Checkbox } from '../Field/Checkbox';
import styles from './ReviewRequestsDialog.module.css';

const TITLE_ID = 'review-requests-title';
const DISMISSED_ID = 'review-requests-dismissed';
const AUTO_ID = 'review-requests-auto';
const AUTO_HINT_ID = 'review-requests-auto-hint';

interface Props {
  /** The query's data — the last good value stays here when a refetch fails. */
  data: ReviewRequestsResponse | undefined;
  /** The query's error message, shown only while there is no `data`. */
  errorMessage: string | null;
  /** Closed with nothing chosen (Escape, backdrop click, ×). */
  onClose: () => void;
  /** An existing session was chosen, or one was just created (or a 409 named
   * the one that already exists): the parent closes the dialog and opens it. */
  onOpenSession: (sessionId: number) => void;
}

/** The mutation key of one row's creation: the request outlives the row (and
 * the dialog), so "creating" is read from the mutation cache by this key, not
 * kept in the row's state — closing and reopening the dialog while it runs
 * must not let the same PR be created twice (§34). */
function createKey(entry: ReviewRequestEntry) {
  return reviewRequestCreateKey(entry.repo_id, entry.number);
}

/** One row. The creation's pending flag lives in the mutation cache (see
 * `createKey`); its error is the row's own state, so it is gone when the
 * dialog is reopened. */
function ReviewRequestRow({
  entry,
  onOpenSession,
  onSetDismissed,
  writeError,
}: {
  entry: ReviewRequestEntry;
  onOpenSession: (sessionId: number) => void;
  /** Dismiss (`true`) or Restore (`false`) this row. */
  onSetDismissed: (entry: ReviewRequestEntry, dismissed: boolean) => void;
  /** A failed Dismiss / Restore, kept by the dialog (this row remounts in the
   * other section when the optimistic change lands and again when it rolls back). */
  writeError: ErrorMark | undefined;
}) {
  const t = useT();
  const qc = useQueryClient();
  // From outside a row is neither dismissed nor restored (§93, §94); a PR session is still made and opened there.
  const canManage = useCan('reviewRequestManage');
  const createSession = useMutation(createSessionMutationOptions(qc, createKey(entry)));
  const [error, setError] = useState<ErrorMark | null>(null);
  const busy = useIsMutating({ mutationKey: createKey(entry) }) > 0;
  // Any web-side creation (this dialog's other rows, the New session form):
  // only one at a time (Issue #784, §34). This row's own is `busy`.
  const otherBusy = useIsCreatingSession() && !busy;
  // Whether THIS row is still on screen when its request settles: the request
  // outlives the dialog, and a failure must still be seen (§34).
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function handleCreate() {
    // `aria-disabled`, not `disabled` (the button keeps focus): presses are
    // ignored here instead.
    // Read from the cache right now, not from the render's `busy` /
    // `otherBusy`, which lag a tick behind a press just handled (Issue #784).
    if (isCreatingSession(qc)) return;
    setError(null);
    try {
      // Worktree: Managed, i.e. no `external_worktree` (§34).
      const session = await createSession.mutateAsync(createSessionBodyFor(entry));
      onOpenSession(session.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.existingSessionId !== undefined) {
        // The row was stale: refresh the lists that carry `session_id`.
        void qc.invalidateQueries({ queryKey: keys.sessions() });
        void qc.invalidateQueries({ queryKey: keys.reviewRequests() });
        onOpenSession(err.existingSessionId);
      } else {
        const mark: ErrorMark = failureMark(err, 'reviewRequests.createFailed', 'reviewRequests.createFailedPlain');
        // Under the row while it is there; a toast once the dialog was closed
        // (or reopened, which made this a different row). No toast on success.
        if (mounted.current) setError(mark);
        else useAppStore.getState().pushToast(errorMarkText(currentT(), mark), 'danger');
      }
    }
  }

  return (
    <div
      className={styles.rowWrap}
      data-row-key={reviewRequestKey(entry)}
      // Holding Enter on Dismiss / Restore would repeat the click on the
      // button focus moved to, dismissing row after row.
      onKeyDown={(e) => {
        if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target instanceof HTMLButtonElement && e.target.hasAttribute('data-row-toggle')) {
          e.preventDefault();
        }
      }}
    >
      <div className={entry.dismissed ? `${styles.row} ${styles.rowDismissed}` : styles.row} title={entry.title}>
        {/* The new dot sits on the avatar's top right; a row that is not new has none. */}
        <PullRequestRowSummary
          entry={entry}
          avatarBadge={entry.new && !entry.dismissed ? (
            <span className={styles.newDot} data-testid="new-dot">
              <span className={styles.visuallyHidden}>{t('common.new')}</span>
            </span>
          ) : undefined}
        />
        {entry.session_id !== null ? (
          <NoticeRowButton
            label={t('reviewRequests.openSession')}
            ariaLabel={t('reviewRequests.openSessionAria', { n: entry.number })}
            icon={<JumpIcon size={13} />}
            onClick={() => onOpenSession(entry.session_id!)}
          />
        ) : (
          <NoticeRowButton
            label={busy ? t('reviewRequests.creatingSession') : t('reviewRequests.createSession')}
            title={otherBusy ? t('reviewRequests.otherCreating') : undefined}
            ariaLabel={t(busy ? 'reviewRequests.creatingSessionAria' : 'reviewRequests.createSessionAria', { n: entry.number })}
            icon={<PlusIcon size={13} strokeWidth={1.4} />}
            onClick={() => void handleCreate()}
            busy={busy || otherBusy}
            spinning={busy}
          />
        )}
        {/* Dismiss and Restore write through `/api/review-requests/*`, which the outward listener does not serve (§93, §94). */}
        {!canManage ? null : entry.dismissed ? (
          <NoticeRowButton
            label={t('common.restore')}
            ariaLabel={t('reviewRequests.restoreAria', { n: entry.number })}
            icon={<RestoreIcon size={13} />}
            onClick={() => onSetDismissed(entry, false)}
            rowToggle
          />
        ) : (
          <NoticeRowButton
            label={t('common.dismiss')}
            ariaLabel={t('reviewRequests.dismissAria', { n: entry.number })}
            icon={<EyeOffIcon size={14} />}
            onClick={() => onSetDismissed(entry, true)}
            rowToggle
          />
        )}
      </div>
      {error !== null && (
        <div className={styles.error} role="alert">
          {errorMarkText(t, error)}
        </div>
      )}
      {writeError !== undefined && (
        <div className={styles.error} role="alert">
          {errorMarkText(t, writeError)}
        </div>
      )}
    </div>
  );
}

function ReviewRequestGroups({
  items,
  onOpenSession,
  onSetDismissed,
  writeErrors,
}: {
  items: readonly ReviewRequestEntry[];
  onOpenSession: (sessionId: number) => void;
  onSetDismissed: (entry: ReviewRequestEntry, dismissed: boolean) => void;
  writeErrors: ReadonlyMap<string, ErrorMark>;
}) {
  // The heading shows even for a single repo, as the PR picker's section
  // heading does for a single section (§34). The two sections (active and
  // Dismissed) can each have the same repo, so the heading ids tell them apart.
  const groups = groupReviewRequests(items);
  const repoLabels = useRepoLabels();
  return (
    <div className={styles.groups}>
      {groups.map((group) => {
        const labelId = `${TITLE_ID}-${group.items[0]!.dismissed ? 'd' : 'a'}-${group.repoId}`;
        return (
          <div key={group.repoId} className={styles.section} role="group" aria-labelledby={labelId}>
            <div id={labelId} className={styles.sectionLabel} title={repoLabels.get(group.repoId)?.title}>
              <RepoLabel labels={repoLabels} repo={{ id: group.repoId, owner: group.owner, name: group.name }} />
            </div>
            <div className={styles.list}>
              {group.items.map((entry) => (
                <ReviewRequestRow
                  key={`${entry.repo_id}#${entry.number}`}
                  entry={entry}
                  onOpenSession={onOpenSession}
                  onSetDismissed={onSetDismissed}
                  writeError={writeErrors.get(reviewRequestKey(entry))}
                />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The list body: the active rows (or `No review requests.`), then the folded
 * `Dismissed (K)` (not drawn at K = 0). Its open/closed state lives as long as
 * the dialog is mounted, i.e. is forgotten on close (§34). */
function ReviewRequestLists({
  data,
  onOpenSession,
}: {
  data: ReviewRequestsResponse;
  onOpenSession: (sessionId: number) => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const dismiss = useMutation(dismissReviewRequestMutationOptions(qc));
  const [dismissedOpen, setDismissedOpen] = useState(false);
  // Keyed by `reviewRequestKey`. Not the row's own state: the row moves to the
  // other section on the optimistic change and back on a failure.
  const [writeErrors, setWriteErrors] = useState<ReadonlyMap<string, ErrorMark>>(new Map());
  const rootRef = useRef<HTMLDivElement>(null);
  const foldRef = useRef<HTMLButtonElement>(null);
  // Whether the dialog is still on screen when a write settles (see `ReviewRequestRow`).
  const mounted = useRef(false);
  // A Dismiss with no neighbouring row: focus goes to the fold button once the
  // optimistic change has rendered it (it may not exist yet).
  const focusFoldNext = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (!focusFoldNext.current) return;
    focusFoldNext.current = false;
    foldRef.current?.focus();
  }, [data]);

  /** Before a Dismiss / Restore removes the pressed row (and its focus):
   * move focus to the same button of the next row of that section, else the
   * previous one, else the fold button (Dismiss) or leave it to the dialog
   * (§34 「ダイアログ」; the dialog's own refocus catches `<body>`). */
  function moveFocusFrom(entry: ReviewRequestEntry, dismissed: boolean) {
    const section = (dismissed ? activeReviewRequests : dismissedReviewRequests)(data.items);
    const rows = groupReviewRequests(section).flatMap((g) => g.items);
    const at = rows.findIndex((r) => reviewRequestKey(r) === reviewRequestKey(entry));
    const neighbour = rows[at + 1] ?? rows[at - 1];
    if (neighbour !== undefined) {
      const wrap = [...(rootRef.current?.querySelectorAll<HTMLElement>('[data-row-key]') ?? [])].find(
        (el) => el.dataset.rowKey === reviewRequestKey(neighbour),
      );
      const target = wrap?.querySelector<HTMLElement>(
        'button[data-row-toggle]',
      );
      if (target) {
        target.focus();
        return;
      }
    }
    if (dismissed) focusFoldNext.current = true;
  }

  async function handleSetDismissed(entry: ReviewRequestEntry, dismissed: boolean) {
    const key = reviewRequestKey(entry);
    setWriteErrors((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    moveFocusFrom(entry, dismissed);
    try {
      await dismiss.mutateAsync({
        owner: entry.owner,
        name: entry.name,
        number: entry.number,
        requested_at: entry.requested_at,
        dismissed,
      });
    } catch (err) {
      focusFoldNext.current = false;
      const mark = dismissed
        ? failureMark(err, 'reviewRequests.dismissFailed', 'reviewRequests.dismissFailedPlain')
        : failureMark(err, 'reviewRequests.restoreFailed', 'reviewRequests.restoreFailedPlain');
      // Under the row while the dialog is there; a toast once it was closed
      // (the rollback brings the dot back, so it must not be silent) — as for
      // a failed creation.
      if (mounted.current) setWriteErrors((prev) => new Map(prev).set(key, mark));
      else useAppStore.getState().pushToast(errorMarkText(currentT(), mark), 'danger');
    }
  }

  const active = activeReviewRequests(data.items);
  const canManage = useCan('reviewRequestManage');
  // Dismissed rows can only be restored, which is not offered from outside: the folded section is not drawn then.
  const dismissed = canManage ? dismissedReviewRequests(data.items) : [];
  return (
    <div ref={rootRef} className={styles.lists}>
      {active.length > 0 ? (
        <ReviewRequestGroups
          items={active}
          onOpenSession={onOpenSession}
          onSetDismissed={(e, d) => void handleSetDismissed(e, d)}
          writeErrors={writeErrors}
        />
      ) : (
        <span className={styles.hint} role="status">
          {t('reviewRequests.empty')}
        </span>
      )}
      {/* Over remote access Restore is not served, so the folded list would hold rows that can only be read (§93, §94). */}
      {dismissed.length > 0 && canManage && (
        <div className={styles.dismissedBox}>
          <button
            type="button"
            ref={foldRef}
            className={styles.fold}
            aria-expanded={dismissedOpen}
            aria-controls={DISMISSED_ID}
            onClick={() => setDismissedOpen((v) => !v)}
          >
            <span aria-hidden="true">{dismissedOpen ? '\u25BE' : '\u25B8'}</span>
            {t('reviewRequests.dismissed', { n: dismissed.length })}
          </button>
          <div id={DISMISSED_ID}>
            {dismissedOpen && (
              <ReviewRequestGroups
                items={dismissed}
                onOpenSession={onOpenSession}
                onSetDismissed={(e, d) => void handleSetDismissed(e, d)}
                writeErrors={writeErrors}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** One repo's checkbox (§45「見つけやすくする」). It shows the value being sent while the PUT is in
 * flight (so a press reads as done) and the saved one otherwise, so a failure puts it back by itself;
 * the failure is written under it, or toasted when the dialog was closed meanwhile (as for a failed
 * Dismiss). Nothing until the repo's settings have arrived. */
function AutoSessionRow({ repoId, label, describedBy }: { repoId: number; label: string; describedBy: string }) {
  const t = useT();
  const qc = useQueryClient();
  const settings = useRepoSettings(repoId);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const options = updateRepoSettingsMutationOptions(qc, repoId);
  const update = useMutation({
    ...options,
    onError: (err, vars, onMutateResult, context) => {
      // Keep the options' own (reading the settings afresh) and add the toast.
      options.onError?.(err, vars, onMutateResult, context);
      if (mounted.current) return;
      const mark = failureMark(err, 'reviewRequests.autoSaveFailed', 'reviewRequests.autoSaveFailedPlain');
      useAppStore.getState().pushToast(errorMarkText(currentT(), mark), 'danger');
    },
  });
  if (settings.data === undefined) return null;
  const checked = update.isPending
    ? (update.variables.auto_review_sessions ?? settings.data.auto_review_sessions)
    : settings.data.auto_review_sessions;
  const failure = update.isError ? failureMark(update.error, 'reviewRequests.autoSaveFailed', 'reviewRequests.autoSaveFailedPlain') : null;
  return (
    <div className={styles.autoRowWrap}>
      <Checkbox
        checked={checked}
        disabled={update.isPending}
        aria-describedby={describedBy}
        onChange={(e) => update.mutate({ auto_review_sessions: e.target.checked })}
        label={label}
      />
      {failure !== null && (
        <div className={styles.error} role="alert">
          {errorMarkText(t, failure)}
        </div>
      )}
    </div>
  );
}

/** The bottom of the dialog: a checkbox per registered repo (whether or not it has a row here, in the
 * session list's order), for creating a session when my review is requested. */
function AutoSessionSection() {
  // It writes the repositories' settings: not on the narrow screen (§94), nor from outside, where the settings are not served.
  const canRepoSettings = useCan('repoSettings');
  return canRepoSettings ? <AutoSessionRepos /> : null;
}

function AutoSessionRepos() {
  const t = useT();
  const repoLabels = useRepoLabels();
  const sessions = useSessions().data;
  const registered = useRepos().data;
  // The session list's own order (`groupByRepo`: the most recently opened first).
  const repos = useMemo(() => groupByRepo(sessions ?? [], registered ?? []).map((g) => g.repo), [sessions, registered]);
  // Same keys as `AutoSessionRow`'s own queries, so no second request: this only decides whether the
  // heading shows (no row has its settings yet, or all failed).
  const results = useQueries({ queries: repos.map((r) => repoSettingsQueryOptions(r.id)) });
  if (!results.some((r) => r.data !== undefined)) return null;
  return (
    <div className={styles.auto} role="group" aria-labelledby={AUTO_ID}>
      <div id={AUTO_ID} className={styles.autoHeading}>
        {t('repoSettings.autoSessions')}
      </div>
      {repos.map((r) => (
        <AutoSessionRow key={r.id} repoId={r.id} label={repoText(repoLabels, r)} describedBy={AUTO_HINT_ID} />
      ))}
      <div id={AUTO_HINT_ID} className={styles.autoHint}>
        {t('repoSettings.autoSessionsHint')}
      </div>
    </div>
  );
}

export function ReviewRequestsDialog({ data, errorMessage, onClose, onOpenSession }: Props) {
  const t = useT();
  const dialogRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  // A dialog above this one (the serp errors, License ...) keeps the focus it took.
  const covered = useDialogCovered(dialogRef);

  useEffect(() => {
    mounted.current = true;
  }, []);

  // A row can vanish on a refetch (its request was resolved) while it holds
  // focus; the browser then drops focus to `<body>`, where the dialog's own
  // keys (Escape's listener is on `document`, fine) and Tab order are lost.
  // Hand it back to the dialog. Runs on a data change only, so a click that
  // leaves focus on `<body>` (WebKit) is not fought over.
  useLayoutEffect(() => {
    if (!mounted.current || covered) return; // the open itself is the effect above's
    const active = document.activeElement;
    if (dialogRef.current?.isConnected && (active === null || active === document.body)) {
      dialogRef.current.focus();
    }
    // Runs on a data change only (`covered` is read as of that change).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  return (
    <Dialog
      ref={dialogRef}
      title={data ? reviewRequestsHeading(data, t) : t('reviewRequests.heading')}
      isolateKeys
      className={styles.dialog}
      // Opened from the session sheet of the narrow screen, which closed meanwhile: back to the header's session name.
      fallbackFocus={() => document.querySelector<HTMLElement>('[data-narrow-session-title]')}
      onClose={onClose}
    >
      <div className={styles.body}>
        {data ? (
          <>
            <ReviewRequestLists data={data} onOpenSession={onOpenSession} />
            <AutoSessionSection />
          </>
        ) : errorMessage !== null ? (
          <span className={styles.hint} role="status">
            {t('reviewRequests.loadFailed', { message: errorMessage })}
          </span>
        ) : (
          <span className={styles.hint} role="status">
            {t('reviewRequests.loading')}
          </span>
        )}
      </div>
    </Dialog>
  );
}
