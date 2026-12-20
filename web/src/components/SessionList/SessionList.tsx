import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

import {
  useDeleteRepo,
  useDeleteSession,
  useDeletingRepoIds,
  useRepos,
  useSessions,
} from '../../api/queries';
import type { RepoRecord, SessionRecord } from '../../api/types';
import { withRepoCollapsed } from '../../lib/collapsedRepos';
import { deleteRepoConfirmMessage } from '../../lib/deleteRepoConfirm';
import { confirmAndDeleteSession } from '../../lib/deleteSessionFlow';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { pullRequestUrl } from '../../lib/githubUrl';
import { prStateBadge } from '../../lib/mergeDialog';
import { isPressOnLayerAbove, pressOrigin } from '../../lib/searchBar';
import { confirmAction } from '../../lib/tauri';
import { sessionChecksMark } from '../../lib/sessionChecksMark';
import { sessionKindLabel, sessionTitle } from '../../lib/sessionLabel';
import { repoText } from '../../lib/repoLabels';
import { useRepoLabels } from '../../lib/useRepoLabels';
import { groupByRepo } from '../../lib/sessionGroups';
import { isListedInReview, selectOrOpenInDevelop } from '../../lib/sessionMode';
import type { RepoGroup } from '../../lib/sessionGroups';
import { useCan } from '../../lib/useCan';
import { useAppStore } from '../../store';
import { Caret } from '../Chevron/Caret';
import { Chevron } from '../Chevron/Chevron';
import { ExternalLinkIcon } from '../ExternalLinkIcon/ExternalLinkIcon';
import { ChecksMark } from '../ChecksMark/ChecksMark';
import { PrStateIcon } from '../Icons/PrStateIcon';
import { ReviewStateIcon } from '../Icons/ReviewStateIcon';
import { SuggestionsIcon } from '../Icons/SuggestionsIcon';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { currentT, useT } from '../../i18n';
import { finishedRunLabel } from '../../lib/suggestionRunWatch';
import type { UnseenRun } from '../../lib/suggestionRunWatch';
import { NewSessionForm } from '../NewSessionForm/NewSessionForm';
import { NarrowEntryRows } from './NarrowEntryRows';
import { RepoLabel } from '../RepoLabel/RepoLabel';
import { RelocateCloneDialog } from '../RelocateCloneDialog/RelocateCloneDialog';
import { RepositorySettingsDialog } from '../RepositorySettingsDialog/RepositorySettingsDialog';
import { DevelopModeIcon } from '../Icons/DevelopModeIcon';
import { SettingsIcon } from '../Icons/SettingsIcon';
import { SearchBar } from '../Search/SearchBar';
import { CloseButton } from '../IconButton/CloseButton';
import { IconButton } from '../IconButton/IconButton';
import styles from './SessionList.module.css';

/** One entry in the panel's flat, keyboard-navigable order: the "+ New
 * session" row first, then every session across every repo group, in the
 * same order `groups.map` renders them. Kept as a single flat list (rather
 * than tracking a 2D repo/session index) so ArrowUp/ArrowDown is just "±1
 * into this array" regardless of how many repo groups there are. A repo
 * group with zero sessions (Issue #159 stage 2, `groupByRepo`) contributes
 * nothing here — its "No sessions" line has nothing to select, so it isn't
 * reachable by ArrowUp/ArrowDown, only the header's own hover `+`. A folded
 * repo group (Issue #343) contributes nothing either, for the same reason:
 * its rows aren't rendered. A repo being deleted contributes nothing either
 * (its rows are shown but disabled). */
type FlatItem = { type: 'new' } | { type: 'session'; session: SessionRecord };

function buildFlatItems(
  groups: RepoGroup[],
  collapsedRepos: ReadonlySet<number>,
  deletingRepoIds: ReadonlySet<number>,
  /** The "+ New session" row is the first item, except where `newSession` is not offered (docs/design.md §92, §94). */
  withNew: boolean,
): FlatItem[] {
  const items: FlatItem[] = withNew ? [{ type: 'new' }] : [];
  for (const group of groups) {
    if (collapsedRepos.has(group.repo.id)) continue;
    // A repo being deleted has its rows dimmed and unopenable, so the keyboard
    // skips them too (docs/design.md §1「削除中の表示」).
    if (deletingRepoIds.has(group.repo.id)) continue;
    for (const session of group.sessions) {
      items.push({ type: 'session', session });
    }
  }
  return items;
}

/** How many session rows one repo shows before its session list scrolls
 * (docs/design.md §1 "リポジトリごとのスクロール"). */
const VISIBLE_SESSION_ROWS = 5;

/**
 * The rows (or the "No sessions" line) of one repo group, in a container that
 * `SessionPanelBody`'s repo toggle points `aria-controls` at. With more than
 * `VISIBLE_SESSION_ROWS` sessions the container becomes its own vertical
 * scroll area showing exactly that many rows: a row is 1 or 2 lines tall
 * depending on how its PR title wraps, so `max-height` is not a fixed number
 * but the measured bottom edge of the 5th row. The `div` is always rendered
 * (only `className`/`style` change) so crossing 5 <-> 6 sessions doesn't
 * remount every row. Re-measured (layout effect, so no unclamped first
 * paint) whenever the sessions change (count, titles) and — through a
 * `ResizeObserver`, like `SearchBar`'s `useBarAnchor` — whenever the
 * container's width changes or any of the first 5 rows changes height (a
 * re-wrap moves the 5th row's bottom without resizing the clamped
 * container). Setting `max-height` re-fires the observer, but the
 * re-measured value is the same, so `setState` bails out and it settles.
 */
function RepoSessions({
  id,
  sessions,
  children,
}: {
  id: string;
  sessions: SessionRecord[];
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  const scrolls = sessions.length > VISIBLE_SESSION_ROWS;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!scrolls || !el) return;
    const measure = () => {
      const row = el.children[VISIBLE_SESSION_ROWS - 1];
      if (!row) return;
      // Position of the row's bottom edge inside the container's content;
      // `scrollTop` cancels out a scrolled container. Fractional on purpose
      // (`offsetTop`/`offsetHeight` round, which can clip a pixel).
      const bottom = row.getBoundingClientRect().bottom - el.getBoundingClientRect().top + el.scrollTop;
      // <= 0 means not laid out (display: none, detached) — keep the last value.
      if (bottom > 0) setMaxHeight(bottom);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    for (let i = 0; i < VISIBLE_SESSION_ROWS; i++) observer.observe(el.children[i]);
    return () => observer.disconnect();
  }, [scrolls, sessions]);

  return (
    <div
      id={id}
      ref={ref}
      className={scrolls ? styles.repoSessionsScroll : undefined}
      style={scrolls && maxHeight !== null ? { maxHeight } : undefined}
    >
      {children}
    </div>
  );
}

/** The Checks mark's slot between the PR-state and review-state ones (Issue #1152). */
function checksMarkSlot(session: SessionRecord) {
  const mark = sessionChecksMark(session);
  if (mark === null) return null;
  return <ChecksMark mark={mark} className={styles.rowReviewStateSlot} />;
}

function sessionLabelSpan(session: SessionRecord) {
  return (
    <span className={styles.sessionLabel}>
      {/* docs/design.md §59: a Develop worktree is marked with the D, 12px, before its name. */}
      {session.develop && <DevelopModeIcon size={12} className={styles.developMark} />}
      <span className={styles.sessionKind}>{sessionKindLabel(session.kind)}</span>
      {session.kind.type === 'pull_request' && session.title && ` ${session.title}`}
    </span>
  );
}

/**
 * A session row's Suggestions run mark (Issue #380, docs/design.md §24):
 * a spinner while its latest run is `running`, else the `✦` for a finished
 * run the reader has not opened yet (`--ai` for `done`, `--danger` for
 * `failed`). Nothing otherwise — the slot is not rendered at all.
 */
function SuggestionRunMark({ session, unseen }: { session: SessionRecord; unseen: UnseenRun | undefined }) {
  const t = useT();
  if (session.suggestion_run?.status === 'running') {
    return (
      <span className={styles.rowRunSlot} title={t('sidebar.suggestions.sessionRunning')} aria-label={t('sidebar.suggestions.sessionRunning')} role="img">
        <RunSpinner size={12} />
      </span>
    );
  }
  if (!unseen) return null;
  const label = t('sidebar.suggestions.sessionFinished', { label: finishedRunLabel(unseen, t) });
  return (
    <span
      className={`${styles.rowRunSlot} ${unseen.status === 'failed' ? styles.rowRunFailed : styles.rowRunDone}`}
      title={label}
      aria-label={label}
      role="img"
    >
      <SuggestionsIcon size={14} />
    </span>
  );
}

/**
 * The small "open on GitHub" icon-link both the header trigger
 * (`SessionSwitcher`) and each pull-request row (`SessionPanelBody`) show
 * — a real `<a href>`, not a `button` + `onClick`-only handler, so it's an
 * actual link (Ctrl/Cmd-click, middle-click, "copy link", etc. all still
 * work as they would for any other link; `externalLinkClickHandlers`,
 * `lib/externalLinkClick.ts`, only intercepts the plain click/middle-click
 * to route it through `openExternal` the way the rest of the app's
 * external links do). Always rendered as a SIBLING of whatever `<button>`
 * it sits next to (the switcher's trigger / a session row), never nested
 * inside one — a `<button>` can't contain an `<a>`, and nesting it would
 * also make clicking the link toggle/select that button too. `local_branch`
 * sessions have nothing to link to, so callers only render this for a
 * `pull_request` session.
 *
 * `stopPropagation`, when set (the row usage only), stops the click event
 * itself from being seen by anything an ancestor might do with it
 * (defensive — nothing currently listens for a row click above the row's
 * own `<button>`, but the row's selection logic living on a *sibling*
 * element rather than a shared ancestor is exactly the kind of thing a
 * future change could get wrong). `tabIndex={-1}` (also row-only) keeps it
 * out of the panel's own Tab order — `handlePanelKeyDown`'s ArrowUp/
 * ArrowDown roves over `flatItems` by index, not real DOM focus per row,
 * so a real Tab stop here would be reachable but wouldn't participate in
 * that roving at all, just a dead end before the next row's own controls.
 */
function PullRequestLink({
  repo,
  number,
  className,
  tabIndex,
  stopPropagation,
}: {
  repo: RepoRecord;
  number: number;
  className: string;
  tabIndex?: number;
  stopPropagation?: boolean;
}) {
  const t = useT();
  const href = pullRequestUrl(repo, number);
  const handlers = externalLinkClickHandlers(href);
  return (
    <a
      href={href}
      className={className}
      tabIndex={tabIndex}
      title={t('common.openOnGitHub')}
      aria-label={t('sessions.openPrOnGitHub')}
      onClick={(e) => {
        if (stopPropagation) e.stopPropagation();
        handlers.onClick(e);
      }}
      onAuxClick={(e) => {
        if (stopPropagation) e.stopPropagation();
        handlers.onAuxClick(e);
      }}
    >
      <ExternalLinkIcon size={14} />
    </a>
  );
}

/**
 * Everything both `SessionSwitcher` (the header-bar trigger + floating
 * panel, shown once a session is selected) and `SessionPanelInline` (the
 * always-open, in-flow panel shown in `.main`'s empty state) need: the
 * queries, the grouped/flat session lists, and the "+ New session" form
 * toggle — kept in one hook so the two components' panels can't drift
 * apart in behavior. `open`/outside-click/Escape-to-*close* handling is
 * NOT here: that's specific to `SessionSwitcher`'s popover behavior (see
 * its own effect) — `SessionPanelInline` is simply always open, with
 * nothing to close back to.
 *
 * `onSelected`, if given, fires after a session becomes selected — whether
 * by clicking/Enter-ing an existing row (`handleSelect`) or by
 * `NewSessionForm` creating a new one (`SessionPanelBody`'s `onCreated`,
 * which also just calls `handleSelect`) — so `SessionSwitcher` can close
 * its popover in both cases without this hook needing to know "open"
 * exists at all.
 */
function useSessionPanelState(onSelected?: () => void) {
  const sessionsQuery = useSessions();
  const reposQuery = useRepos();
  const repoLabels = useRepoLabels();
  const deleteSession = useDeleteSession();
  const deleteRepo = useDeleteRepo();
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  const selectedSessionAt = useAppStore((s) => s.selectedSessionAt);
  const setSelectedSessionId = useAppStore((s) => s.setSelectedSessionId);

  // `false` when the panel shows the list; an object (possibly empty) while
  // `NewSessionForm` is open. `repoId`, when set, is Issue #159 stage 2's
  // session-list repo-header `+` — it seeds `NewSessionForm`'s
  // `initialRepoId` so the form opens pre-pointed at that repo; opening from
  // the top "+ New session" row (`setCreating({})`) leaves it `undefined`,
  // the same as before this prop existed.
  const [creating, setCreating] = useState<false | { repoId?: number }>(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);

  // `reposQuery.data ?? []` isn't memoized itself (a fresh `[]` literal
  // every render while it's still loading) — depending on `reposQuery.data`
  // directly, not on that derived array, keeps `groups` from recomputing
  // every render regardless.
  const repos = useMemo(() => reposQuery.data ?? [], [reposQuery.data]);
  const groups = useMemo(
    // A Develop worktree's branch session is not in the Review list (docs/design.md §59, Issue #1168).
    () => groupByRepo((sessionsQuery.data ?? []).filter(isListedInReview), repos),
    [sessionsQuery.data, repos],
  );
  const selectedSession = useMemo(
    () => sessionsQuery.data?.find((s) => s.id === selectedSessionId) ?? null,
    [sessionsQuery.data, selectedSessionId],
  );
  const selectedRepo = selectedSession
    ? repos.find((r) => r.id === selectedSession.repo_id)
    : undefined;

  const collapsedRepos = useAppStore((s) => s.collapsedRepos);
  const setRepoCollapsed = useAppStore((s) => s.setRepoCollapsed);
  // Every repo whose DELETE is in flight (not just `deleteRepo`'s last
  // `mutate`), from whichever panel started it: those headers show "Deleting…"
  // and their rows are disabled (docs/design.md §1「削除中の表示」).
  const deletingRepoIds = useDeletingRepoIds();
  const canNewSession = useCan('newSession');
  const flatItems = useMemo<FlatItem[]>(
    () => buildFlatItems(groups, collapsedRepos, deletingRepoIds, canNewSession),
    [groups, collapsedRepos, deletingRepoIds, canNewSession],
  );

  // A repo starting (or ending) its deletion changes which rows `flatItems`
  // holds, possibly from the other panel, so an index into it would point at
  // another row. Adjusted while rendering (not in an effect, which would paint
  // one frame with the wrong row): keep the highlight on the same session when
  // it survives, else the "+ New session" row — like `toggleRepoCollapsed`.
  const [seenDeleting, setSeenDeleting] = useState({ deletingRepoIds, flatItems });
  if (seenDeleting.deletingRepoIds !== deletingRepoIds) {
    const highlighted = seenDeleting.flatItems[highlightedIndex];
    const idx =
      highlighted?.type === 'session'
        ? flatItems.findIndex((it) => it.type === 'session' && it.session.id === highlighted.session.id)
        : 0;
    setSeenDeleting({ deletingRepoIds, flatItems });
    setHighlightedIndex(Math.max(idx, 0));
  } else if (seenDeleting.flatItems !== flatItems) {
    setSeenDeleting({ deletingRepoIds, flatItems });
  }

  // Folding/unfolding changes which rows `flatItems` holds, so an index into
  // it would silently point at another row. Keep the highlight on the same
  // session when it survives, else fall back to the "+ New session" row.
  function toggleRepoCollapsed(repoId: number) {
    const collapsing = !collapsedRepos.has(repoId);
    const highlighted = flatItems[highlightedIndex];
    const nextCollapsed = withRepoCollapsed(collapsedRepos, repoId, collapsing);
    const nextItems = buildFlatItems(groups, nextCollapsed, deletingRepoIds, canNewSession);
    const idx =
      highlighted?.type === 'session'
        ? nextItems.findIndex((it) => it.type === 'session' && it.session.id === highlighted.session.id)
        : 0;
    setHighlightedIndex(Math.max(idx, 0));
    setRepoCollapsed(repoId, collapsing);
  }

  // ArrowUp/ArrowDown only (mouse hover/click never move the highlight, so
  // never scroll): bring the newly highlighted row into view, in the repo's
  // own scroll area and the panel's 60vh one alike. The keydown handler
  // raises the flag; the effect runs once the new highlight is rendered.
  const scrollToHighlightRef = useRef(false);
  useEffect(() => {
    if (!scrollToHighlightRef.current) return;
    scrollToHighlightRef.current = false;
    panelRef.current
      ?.querySelector('[data-highlighted="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [highlightedIndex]);

  // The persisted `selectedSessionId` can outlive the session it points at
  // (deleted from another tab/session) — once the real list has loaded,
  // drop a selection that no longer exists instead of leaving the diff pane
  // stuck trying to load a 404. This only runs while the list is mounted;
  // `App`'s `StaleSessionGuard` covers the 404 itself, whether or not the
  // switcher is on screen. Not while the list is refetching (Issue #191): a
  // session created or opened elsewhere (the create form, `serp --open`) is
  // selected before the list that contains it has been fetched, and the
  // small header `DiffView` shows while that session loads mounts this.
  // Nor while the list is older than the selection (Issue #486, docs/design.md
  // §7): a session opened from a 409 or the PR picker may not be in the list
  // fetched before it was selected, even with no refetch running. A
  // selection restored from storage counts as time 0, so the first list
  // judges it. "Newer" is by arrival time, so a refetch sent before the
  // selection but landing after it still counts (a known, unlikely limit).
  useEffect(() => {
    if (!sessionsQuery.isSuccess || sessionsQuery.isFetching || selectedSessionId === null) return;
    if (sessionsQuery.dataUpdatedAt <= selectedSessionAt) return;
    const stillExists = sessionsQuery.data.some((s) => s.id === selectedSessionId);
    if (!stillExists) setSelectedSessionId(null);
  }, [sessionsQuery.isSuccess, sessionsQuery.isFetching, sessionsQuery.data, sessionsQuery.dataUpdatedAt, selectedSessionId, selectedSessionAt, setSelectedSessionId]);

  function handleSelect(id: number) {
    // Any entrance (the form's "open the existing session" included) opens a Develop branch session in Develop.
    selectOrOpenInDevelop(id, sessionsQuery.data, setSelectedSessionId);
    setCreating(false);
    onSelected?.();
  }

  async function handleDelete(e: React.MouseEvent, session: SessionRecord) {
    e.stopPropagation();
    await confirmAndDeleteSession(session, deleteSession.mutate);
  }

  // Issue #401: the session ids are captured here, from the list the user is
  // looking at, because `useDeleteRepo`'s `onSuccess` runs after the list is
  // invalidated. Held by this hook like `deleteSession`, for the same reason.
  async function handleDeleteRepo(e: React.MouseEvent, group: RepoGroup) {
    e.stopPropagation();
    // Every session of the repository goes with it, the Develop branch sessions the list does not show too.
    const all = (sessionsQuery.data ?? []).filter((s) => s.repo_id === group.repo.id);
    if (!(await confirmAction(deleteRepoConfirmMessage(group.repo, all.length, currentT(), all.some((s) => s.develop))))) return;
    deleteRepo.mutate({
      repoId: group.repo.id,
      sessionIds: all.map((s) => s.id),
      label: repoText(repoLabels, group.repo),
    });
  }
  function handlePanelKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    // Arrow/Enter navigate the list, which isn't even rendered while the
    // form is showing (see `SessionPanelBody` below).
    if (creating) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next =
        e.key === 'ArrowDown'
          ? Math.min(highlightedIndex + 1, flatItems.length - 1)
          : Math.max(highlightedIndex - 1, 0);
      if (next !== highlightedIndex) {
        scrollToHighlightRef.current = true;
        setHighlightedIndex(next);
      }
    } else if (e.key === 'Enter') {
      const item = flatItems[highlightedIndex];
      if (!item) return;
      e.preventDefault();
      if (item.type === 'new') {
        setCreating({});
      } else {
        handleSelect(item.session.id);
      }
    }
  }

  return {
    sessionsQuery,
    reposQuery,
    repoLabels,
    groups,
    selectedSession,
    selectedRepo,
    flatItems,
    collapsedRepos,
    toggleRepoCollapsed,
    creating,
    setCreating,
    highlightedIndex,
    setHighlightedIndex,
    panelRef,
    handleSelect,
    handleDelete,
    handleDeleteRepo,
    deletingRepoIds,
    handlePanelKeyDown,
  };
}

type PanelState = ReturnType<typeof useSessionPanelState>;

/**
 * The panel's actual content — the "+ New session" row/form and the
 * grouped session list — shared verbatim by `SessionSwitcher`'s floating
 * panel and `SessionPanelInline`'s in-flow one. Rendering (positioning,
 * border, `role`) is each caller's own job; this is just what's inside.
 */
function SessionPanelBody({
  state: {
    sessionsQuery,
    reposQuery,
    repoLabels,
    groups,
    selectedSession,
    flatItems,
    collapsedRepos,
    toggleRepoCollapsed,
    creating,
    setCreating,
    highlightedIndex,
    handleSelect,
    handleDelete,
    handleDeleteRepo,
    deletingRepoIds,
  },
  trailing,
}: {
  state: PanelState;
  /** Shown at the right end of the "+ New session" row — only the in-flow
   * panel passes it (`SessionPanelInline`'s review-request chip, §34); the
   * header's floating panel does not. Not part of the option, and not in the
   * keyboard order of the list. */
  trailing?: ReactNode;
}) {
  const t = useT();
  const panelId = useId();
  const suggestionRunUnseen = useAppStore((s) => s.suggestionRunUnseen);
  // Where these are not offered (the narrow screen §92, an outside connection §94) the list only picks a session: no New session, and no
  // adding, deleting or configuring of repositories or sessions (`lib/capabilities.ts`).
  const canNewSession = useCan('newSession');
  const canReviewRequestsEntry = useCan('reviewRequestsEntry');
  const canRepoManage = useCan('repoManage');
  const canRepoSettings = useCan('repoSettings');
  const canCloneMissing = useCan('cloneMissing');
  const canDeleteSession = useCan('deleteSession');
  // Issue #356: the repo whose `Clone missing` mark opened the locate dialog.
  const [locatingRepoId, setLocatingRepoId] = useState<number | null>(null);
  const locatingRepo = groups.find((g) => g.repo.id === locatingRepoId)?.repo;
  // Issue #416 (docs/design.md §39): the gear on a repo header opens that repo's settings dialog.
  const [settingsRepoId, setSettingsRepoId] = useState<number | null>(null);
  const settingsRepo = groups.find((g) => g.repo.id === settingsRepoId)?.repo;
  if (creating && canNewSession) {
    // Only the form while it's open — the "+ New session" row and the
    // grouped list are hidden rather than merely pushed down, so the panel
    // doesn't turn into a long scroll of "form, then every session"
    // (Cancel/a successful create brings the list back). `onCreated` goes
    // through the same `handleSelect` a row click does — same
    // "select + stop creating + notify `onSelected`" behavior either way.
    // `initialRepoId` is only set when a repo header's own `+` opened this
    // (Issue #159 stage 2) — the top "+ New session" row leaves it
    // `undefined`, same as before that prop existed.
    return (
      <NewSessionForm
        onCreated={handleSelect}
        onCancel={() => setCreating(false)}
        initialRepoId={creating.repoId}
      />
    );
  }

  const newSessionButton = (
    <button
      type="button"
      className={
        highlightedIndex === 0
          ? `${styles.newSessionRow} ${styles.newSessionRowHighlighted}`
          : styles.newSessionRow
      }
      role="option"
      aria-selected={false}
      data-highlighted={highlightedIndex === 0}
      onClick={() => setCreating({})}
    >
      <span className={styles.newSessionIcon}>+</span>
      {t('sessions.newSession')}
    </button>
  );
  const trailingShown = canReviewRequestsEntry && Boolean(trailing);

  return (
    <>
      {/* With `trailing` the row is a flex line: the button stretches, the
          trailing element (the chip) keeps its size. Without it, just the button. The chip is the review requests'
          entry (`reviewRequestsEntry`) and the button is `newSession`: either can be offered without the other (§94). */}
      {canNewSession && trailingShown ? (
        <div className={styles.newSessionLine}>
          {newSessionButton}
          <span className={styles.newSessionTrailing}>{trailing}</span>
        </div>
      ) : canNewSession ? (
        newSessionButton
      ) : trailingShown ? (
        <div className={styles.newSessionLine}>
          <span className={styles.newSessionTrailing}>{trailing}</span>
        </div>
      ) : null}

      {sessionsQuery.isError && (
        <div className={styles.empty}>{t('sessions.loadFailed', { message: sessionsQuery.error.message })}</div>
      )}
      {reposQuery.isError && (
        <div className={styles.empty}>{t('sessions.reposLoadFailed', { message: reposQuery.error.message })}</div>
      )}
      {/* Only once there are no registered repos at all — with any repo
          registered, `groups` always has at least one entry (Issue #159
          stage 2's `groupByRepo` includes a repo even with zero sessions),
          and that group's own "No sessions" line (below) speaks for it
          instead. Doesn't auto-open `NewRepositoryDialog`: the wording just
          points at the existing two-step path (the `+` button next to
          `+ New session`'s own Repository select, `docs/design.md` §1
          "入口 1"). */}
      {sessionsQuery.isSuccess && reposQuery.isSuccess && groups.length === 0 && (
        <div className={styles.empty}>
          {t('sessions.noRepos')}
        </div>
      )}
      {/* Review fix: gated on `sessionsQuery.isSuccess` — `groups` is built
          from `repos` alone (a repo with zero sessions still gets a group,
          `groupByRepo`'s own doc), so without this, every repo group would
          render as "No sessions" for the entire time `/api/sessions` is
          still pending (or has failed), falsely claiming 0 sessions and
          flickering at startup once the real counts come in. Not gated on
          `reposQuery.isSuccess` too: while repos are still loading, `repos`
          itself falls back to `[]` (`useSessionPanelState`'s own `repos`
          memo), so `groups` is already empty and this renders nothing
          either way. */}
      {sessionsQuery.isSuccess &&
        groups.map((group) => {
          const collapsed = collapsedRepos.has(group.repo.id);
          const deleting = deletingRepoIds.has(group.repo.id);
          return (
            <div
              key={group.repo.id}
              className={styles.repoGroup}
              role="group"
              aria-busy={deleting || undefined}
              aria-label={repoText(repoLabels, group.repo)}
            >
              <div className={styles.repoName}>
                {/* Issue #343: folds/unfolds this repo's sessions. Only the
                    name part is the toggle; the `+` below is a sibling, so its
                    click never reaches this handler. Mouse-only like the `+`
                    (`tabIndex={-1}`): the keyboard has the rows and the panel's
                    "+ New session". `Chevron`, not `Caret`: this is a
                    disclosure, and `Caret` only ever points down. */}
                <button
                  type="button"
                  className={styles.repoToggle}
                  tabIndex={-1}
                  aria-expanded={!collapsed}
                  // The container only exists while unfolded.
                  aria-controls={collapsed ? undefined : `${panelId}-repo-${group.repo.id}`}
                  // Keeps the click from focusing the button (Space would then
                  // toggle it): folding is mouse-only.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => toggleRepoCollapsed(group.repo.id)}
                >
                  <Chevron open={!collapsed} size={12} />
                  <span className={styles.repoNameText} title={group.repo.display_path}>
                    <RepoLabel labels={repoLabels} repo={group.repo} />
                  </span>
                  {collapsed && <span className={styles.repoCount}>({group.sessions.length})</span>}
                </button>
                {/* Issue #356: always visible (not hover-revealed) — it is a
                    state, not an action. Opens the locate dialog; mouse-only like
                    the `+` / `✕` (`tabIndex={-1}`). A sibling of the toggle, and
                    `stopPropagation` as the `+` does, so the click never folds. */}
                {group.repo.clone_missing && canCloneMissing && (
                  <button
                    type="button"
                    className={styles.cloneMissing}
                    tabIndex={-1}
                    title={group.repo.display_path}
                    disabled={deleting}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation();
                      setLocatingRepoId(group.repo.id);
                    }}
                  >
                    {t('sessions.cloneMissing')}
                  </button>
                )}
                {deleting ? (
                  // docs/design.md §1「削除中の表示」: a state, not an action, so
                  // always visible; the `+`, gear and `✕` are gone (a session made
                  // now would send the cleanup around again).
                  <span className={styles.repoDeleting}>
                    <RunSpinner size={12} />
                    {t('sessions.deletingRepo')}
                  </span>
                ) : (
                  <>
                    {/* Issue #159 stage 2 "入口 2": opens `NewSessionForm` pre-pointed
                        at this repo. Mouse-only affordance (hover-revealed via
                        `.repoName:hover`, `tabIndex={-1}`) — keyboard users have the
                        panel's own "+ New session" row above, same reasoning as
                        `PullRequestLink`'s row usage. `stopPropagation` is
                        defensive, matching that same row usage, even though nothing
                        above this button currently has a click handler of its own
                        to leak into. */}
                    {canNewSession && <IconButton
                      size={20}
                      className={styles.repoAddButton}
                      tabIndex={-1}
                      label={t('sessions.newSessionIn', { repo: repoText(repoLabels, group.repo) })}
                      onClick={(e) => {
                        e.stopPropagation();
                        setCreating({ repoId: group.repo.id });
                      }}
                    >
                      <span className={styles.repoAddGlyph}>+</span>
                    </IconButton>}
                    {/* Issue #416: the repository's settings (the setup script). The same hover-revealed,
                        mouse-only shape as the `+` and the `✕` on either side of it. */}
                    {canRepoSettings && <IconButton
                      size={20}
                      className={styles.repoSettingsButton}
                      tabIndex={-1}
                      label={t('sessions.repoSettings')}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSettingsRepoId(group.repo.id);
                      }}
                    >
                      <SettingsIcon size={12} />
                    </IconButton>}
                    {/* Issue #401: deletes the repository (and its sessions) after a
                        `confirm()`. Same mouse-only, hover-revealed shape as the `+`
                        and the session row's `✕`; not rendered while this repo's DELETE is
                        in flight ("Deleting…" takes its place). */}
                    {canRepoManage && <CloseButton
                      size={20}
                      tone="danger"
                      className={styles.repoDeleteButton}
                      tabIndex={-1}
                      label={t('sessions.deleteRepo', { repo: repoText(repoLabels, group.repo) })}
                      onClick={(e) => handleDeleteRepo(e, group)}
                    />}
                  </>
                )}
              </div>
              {!collapsed && (
                <RepoSessions id={`${panelId}-repo-${group.repo.id}`} sessions={group.sessions}>
                  {group.sessions.length === 0 && (
                    // Not a `role="option"`/button — nothing to select, so it's
                    // deliberately absent from `flatItems` and unreachable by
                    // ArrowUp/ArrowDown (its own doc). Without this line, a repo
                    // registered via `NewRepositoryDialog` and then Cancelled out
                    // of `NewSessionForm` would have no session yet and be
                    // invisible.
                    <div className={styles.repoEmpty}>{t('sessions.noSessions')}</div>
                  )}
                  {group.sessions.map((session) => {
                    const flatIndex = flatItems.findIndex(
                      (it) => it.type === 'session' && it.session.id === session.id,
                    );
                    const isSelected = session.id === selectedSession?.id;
                    const isHighlighted = flatIndex === highlightedIndex;
                    const wrapClasses = [
                      styles.sessionRowWrap,
                      isSelected && styles.sessionRowWrapActive,
                      isHighlighted && styles.sessionRowWrapHighlighted,
                      deleting && styles.sessionRowWrapDeleting,
                    ]
                      .filter(Boolean)
                      .join(' ');
                    return (
                      <div
                        key={session.id}
                        className={wrapClasses}
                        data-highlighted={isHighlighted}
                      >
                        <button
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={styles.sessionRow}
                          // Not openable while its worktree is being removed.
                          disabled={deleting}
                          onClick={() => handleSelect(session.id)}
                          title={sessionTitle(session)}
                        >
                          {sessionLabelSpan(session)}
                        </button>
                        <SuggestionRunMark session={session} unseen={suggestionRunUnseen[session.id]} />
                        {/* Always drawn for a pull request (empty while its state is unread) so the marks to the right keep their place. */}
                        {session.kind.type === 'pull_request' && (
                          <span className={styles.rowReviewStateSlot} data-pr-state-slot>
                            {prStateBadge(session.pr_state, t, session.pr_draft ?? false) !== null && (
                              <PrStateIcon state={session.pr_state} draft={session.pr_draft ?? false} />
                            )}
                          </span>
                        )}
                        {checksMarkSlot(session)}
                        {session.kind.type === 'pull_request' && (
                          <span className={styles.rowReviewStateSlot}>
                            <ReviewStateIcon state={session.review_state} />
                          </span>
                        )}
                        {session.kind.type === 'pull_request' && (
                          <PullRequestLink
                            repo={group.repo}
                            number={session.kind.number}
                            className={styles.rowPrLink}
                            tabIndex={-1}
                            stopPropagation
                          />
                        )}
                        {/* Kept (disabled, and hidden by CSS) while deleting, so the
                            PR link and icons do not shift by its width. */}
                        {canDeleteSession && <CloseButton
                          size={20}
                          tone="danger"
                          className={styles.deleteButton}
                          disabled={deleting}
                          onClick={(e) => handleDelete(e, session)}
                          label={t('common.deleteSession')}
                        />}
                      </div>
                    );
                  })}
                </RepoSessions>
              )}
            </div>
          );
        })}
      {settingsRepo && (
        <RepositorySettingsDialog repo={settingsRepo} onClose={() => setSettingsRepoId(null)} />
      )}
      {/* After the settings: both open from the repository heading, so they do not meet today, but if one ever opens over the other, the later one in the DOM is the front (docs/design.md §48). */}
      {locatingRepo && (
        <RelocateCloneDialog repo={locatingRepo} onClose={() => setLocatingRepoId(null)} />
      )}
    </>
  );
}

/** Resets the panel's keyboard highlight to the current session (or the
 * "+ New session" row if none) and moves focus into it — shared by both
 * `SessionSwitcher` (on open) and `SessionPanelInline` (on mount). */
function useResetHighlightAndFocus(state: PanelState, active: boolean) {
  const { flatItems, setHighlightedIndex, panelRef } = state;
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  useEffect(() => {
    if (!active) return;
    const idx =
      selectedSessionId !== null
        ? flatItems.findIndex((it) => it.type === 'session' && it.session.id === selectedSessionId)
        : -1;
    setHighlightedIndex(idx >= 0 ? idx : 0);
    panelRef.current?.focus();
    // Deliberately keyed on `active` alone, not `flatItems`/`selectedSessionId`
    // themselves: this should reset the highlight/focus once per open (or
    // once on mount), not re-steal focus every time the session list
    // happens to refetch while already showing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
}

interface SessionSwitcherProps {
  /** docs/design.md §20 "検索": `DiffView`'s own diff-pane
   * scroll container, handed straight through to `SearchBar` (restart-
   * origin measurement, on-screen checks, focus-on-close) — see that
   * component's own doc for why `SearchBar` has to render from inside
   * THIS component's `.headerRoot` rather than somewhere else in
   * `DiffView`'s header. Optional (rather than required) only so this
   * component's own tests/stories, if any are ever added, don't all need
   * to fabricate one — `DiffView`, this component's one real caller,
   * always passes it. */
  scrollElRef?: RefObject<HTMLDivElement | null>;
  /** `HeaderBar.tsx`'s own `.headerBar` element (held as state there so a
   * fresh mount re-renders) — docs/design.md §20 "検索" "見せ方" (#793): handed straight through to `SearchBar`, which measures it to
   * anchor its top-right corner 14px inside `.headerBar`'s right edge and
   * to cap its `max-width` — see `lib/searchBarAnchor.ts`'s
   * `computeSearchBarAnchor`. Optional for the same reason `scrollElRef` is. */
  headerBarEl?: HTMLDivElement | null;
  /** Issue #160 stage 1 (docs/design.md §7 "縮める順番" 4.): once every
   * earlier shrink step is exhausted (every movable header button already
   * in the "…" menu, the Review label already hidden), `DiffView.tsx`
   * passes `true` here to drop `.headerRoot`'s own `min-width` floor from
   * 200px to 120px (`.headerRootNarrow`, SessionList.module.css) — the
   * session title simply ellipsizes more aggressively rather than the
   * header staying stuck too wide to fit. Defaults to `false` for the same
   * reason `scrollElRef`/`headerBarEl` are optional. */
  narrow?: boolean;
  /** Docs/design.md §7 "縮める順番" 1.: `HeaderBar` hides the repo-name
   * label outright (`.headerRepoLabelHidden`, `display: none` — the element
   * stays mounted so hiding it never triggers `HeaderBar`'s childList
   * observer) once its full text no longer fits. The name stays readable in
   * the trigger's tooltip. */
  repoLabelHidden?: boolean;
  /** The repo-name label element, for `HeaderBar` to measure whether it is
   * cut off. */
  repoLabelRef?: RefObject<HTMLSpanElement | null>;
}

/**
 * The header bar's session-switcher trigger + its floating dropdown panel,
 * plus (i3) the search bar that floats over/covers the trigger while open
 * — rendered by `DiffView` once a session is selected. Otherwise
 * self-contained against `useAppStore`/`useSessions`, like
 * `SidebarResizer`/`HelpOverlay`.
 */
export function SessionSwitcher({ scrollElRef, headerBarEl, narrow = false, repoLabelHidden = false, repoLabelRef }: SessionSwitcherProps = {}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Only for `showRepoLabel`'s ">1 registered repo" check below — already
  // fetched (and cached under the same query key) by `useSessionPanelState`
  // itself, so this doesn't cost a second network request.
  const reposQuery = useRepos();
  const repoLabels = useRepoLabels();
  // docs/design.md §20 "検索": "開いている間はセッションを切り替えられない" /
  // "トリガーは見えたままだが押せない" — the search bar floats at the header
  // bar's right end (`lib/searchBarAnchor.ts`, `z-index` above the header's buttons) while open, and its width is
  // content-sized (`Search/SearchBar.module.css`'s `.bar`), so this trigger
  // can stay fully visible next to it — this `disabled` below is what makes
  // the whole trigger inert (no click/keyboard-Enter opening the dropdown)
  // either way; it also closes the dropdown panel the instant search opens
  // on top of an already-open one.
  const searchOpen = useAppStore((s) => s.searchOpen);

  // Shared by every way this popover closes (the trigger toggling itself
  // closed, an outside click, Escape, and a session being selected/
  // created — see `onSelected` below): always resets `creating` too, so
  // the next time this opens it shows the list, not whatever form state
  // was left over from before (typed input is simply lost, same as a
  // plain Cancel), and returns focus to the trigger rather than leaving it
  // stranded on whatever was inside the now-gone panel.
  function close() {
    setOpen(false);
    setCreating(false);
    triggerRef.current?.focus();
  }

  const state = useSessionPanelState(close);
  const { selectedSession, selectedRepo, creating, setCreating, panelRef, handlePanelKeyDown } = state;

  useResetHighlightAndFocus(state, open);

  // docs/design.md §20 "検索": closes an already-open dropdown the instant
  // search opens on top of it. Deliberately NOT `close()` (which also
  // focuses `triggerRef`): `SearchBar`'s own effect focuses its input on
  // the very same `searchOpen` transition, and React commits a child's
  // effects before its parent's, so calling `close()` here would run
  // AFTER `SearchBar` already focused the input and steal it right back.
  useEffect(() => {
    if (searchOpen && open) {
      setOpen(false);
      setCreating(false);
    }
  }, [searchOpen, open, setCreating]);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(e: PointerEvent) {
      const origin = pressOrigin(e.target); // an attachment counts as its owner (§48)
      if (isPressOnLayerAbove(origin, rootRef.current)) return; // a dialog above takes this press (§48)
      if (rootRef.current && !rootRef.current.contains(origin as Node)) {
        close();
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      // Two-stage, like a typical combobox/modal stack: first Escape backs
      // the form out to the list; only a second Escape (now that
      // `creating` is already false) closes the panel itself.
      if (creating) {
        setCreating(false);
      } else {
        close();
      }
    }
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
    // `close` isn't in the dependency array: it's redefined every render
    // (it closes over `triggerRef`/`setCreating`, both stable) but never
    // actually changes what it *does*, and including it would force this
    // effect to tear down and resubscribe every render for no behavioral
    // difference.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, creating]);

  if (!selectedSession) return null;

  // The repo label to the trigger's left only earns its keep once there's
  // more than one registered repo to disambiguate between — with just one,
  // every session is obviously "that repo's", so naming it on every single
  // trigger would be pure noise.
  const showRepoLabel = (reposQuery.data?.length ?? 0) > 1 && selectedRepo;

  const kindAndTitle = `${sessionKindLabel(selectedSession.kind)}${
    selectedSession.kind.type === 'pull_request' && selectedSession.title
      ? ` ${selectedSession.title}`
      : ''
  }`;
  // The tooltip only exists so an ellipsized title can be read in full
  // (plus the repo name when it isn't rendered separately). Refs/SHAs are
  // deliberately not shown here: a native tooltip can't be copied from, so
  // a 40-char hash in it is noise, not information.
  const triggerTooltip = `${
    selectedRepo ? `${repoText(repoLabels, selectedRepo)}${t('common.dotSeparator')}` : ''
  }${kindAndTitle}`;

  return (
    <>
      {showRepoLabel && selectedRepo && (
        <span
          ref={repoLabelRef}
          data-header-text-watch=""
          title={selectedRepo.display_path}
          className={repoLabelHidden ? `${styles.headerRepoLabel} ${styles.headerRepoLabelHidden}` : styles.headerRepoLabel}
        >
          <RepoLabel labels={repoLabels} repo={selectedRepo} />
        </span>
      )}
      <div className={narrow ? `${styles.headerRoot} ${styles.headerRootNarrow}` : styles.headerRoot} ref={rootRef}>
        <button
          type="button"
          ref={triggerRef}
          data-header-text-watch=""
          className={
            open ? `${styles.headerTrigger} ${styles.headerTriggerOpen}` : styles.headerTrigger
          }
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => (open ? close() : setOpen(true))}
          title={triggerTooltip}
          disabled={searchOpen}
        >
          <span className={styles.headerTriggerLabel}>
            <span className={styles.headerTriggerKind}>
              {sessionKindLabel(selectedSession.kind)}
            </span>
            {selectedSession.kind.type === 'pull_request' &&
              selectedSession.title &&
              ` ${selectedSession.title}`}
          </span>
          <Caret size={14} className={styles.headerTriggerCaret} />
        </button>

        {/* Outside the trigger `<button>` on purpose (see `PullRequestLink`'s
            own doc) — right end of the title area, before the header bar's
            other controls (`DiffView`'s progress/notices/Review button,
            which are that button's own later siblings, not this div's). */}
        {selectedSession.kind.type === 'pull_request' && selectedRepo && (
          <PullRequestLink
            repo={selectedRepo}
            number={selectedSession.kind.number}
            className={styles.headerPrLink}
          />
        )}

        {open && (
          <div
            className={styles.panelFloating}
            ref={panelRef}
            role="listbox"
            aria-label={t('sessions.listLabel')}
            tabIndex={-1}
            onKeyDown={handlePanelKeyDown}
          >
            <SessionPanelBody state={state} />
          </div>
        )}

        {/* i3: rendered inside `.headerRoot` itself (not portaled, not a
            further-out sibling) — that's this bar's own `position: absolute`
            containing block, which `SearchBar.tsx`'s `useBarAnchor` reads
            back off its own `parentElement` (see that hook's own doc).
            `headerBarEl` is the other element it anchors against (the bar's
            top-right corner sits 14px inside `.headerBar`'s right edge). */}
        {scrollElRef && (
          <SearchBar
            sessionId={selectedSession.id}
            scrollElRef={scrollElRef}
            headerBarEl={headerBarEl}
          />
        )}
      </div>
    </>
  );
}

/**
 * The panel rendered in-flow and always open — used by `App.tsx`'s
 * empty-state card when no session is selected (or none exist yet), so
 * the user sees the list/"+ New session" immediately instead of an empty
 * pane with nothing to click. `trailing` goes at the right end of the
 * "+ New session" row (the review-request chip, docs/design.md §34).
 */
export function SessionPanelInline({ trailing, onSelected }: { trailing?: ReactNode; onSelected?: () => void }) {
  const t = useT();
  const state = useSessionPanelState(onSelected);
  const { creating, setCreating, panelRef, handlePanelKeyDown } = state;
  // The entry rows stand in for New session where it is not offered (`newSession`): the narrow screen (§92) and remote access (§93, §94).
  const entryRows = !useCan('newSession');

  useResetHighlightAndFocus(state, true);

  // No "outside click"/toggle to close here (there's nothing else to show
  // instead) — but Escape still backs a just-opened form out to the list.
  useEffect(() => {
    if (!creating) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setCreating(false);
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [creating, setCreating]);

  // The narrow screen's entrance to creating a session (docs/design.md §93): two rows above the list, outside the listbox. The list is
  // always the same element in the same place, so crossing the narrow width does not rebuild it.
  return (
    <>
      {entryRows && <NarrowEntryRows onOpened={state.handleSelect} onDialogOpened={onSelected} />}
      <div
        className={styles.panelInline}
        ref={panelRef}
        role="listbox"
        aria-label={t('sessions.listLabel')}
        tabIndex={-1}
        onKeyDown={handlePanelKeyDown}
      >
        <SessionPanelBody state={state} trailing={trailing} />
      </div>
    </>
  );
}
