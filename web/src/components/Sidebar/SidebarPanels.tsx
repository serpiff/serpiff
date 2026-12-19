// The left sidebar's panels (docs/design.md §13「レールと 1 区画ずつの表示」, Issue #988): one panel
// open at a time, full height, under a one-row heading (icon, name, the right-end info and buttons,
// and the close button), beside the 40px rail (`SidebarRail`), which is drawn into `railHost`
// (`SidebarShell`'s rail element) from here because the heading info and the rail's tooltips and marks
// come from the same queries and some of those queries are the one observer that polls. Before
// Issue #988 this was a vertical split of collapsible panels (M3 段階 4; Issue #55 Usages, #41
// Conversation, #427 Checks, ...) sharing the height by per-panel weights.
//
// `FileTree`/`CallsTree` (Calls and Usages)/`ConversationPanel`/... all stay mounted at all times
// regardless of which panel is open, same reasoning the pre-#988 panels had (switching panels
// must not lose scroll position or expand state, and Usages keeps its expansion): a panel that is
// not the open one has its body hidden with `display: none` (`.pbodyHidden`).
//
// The Develop screen (docs/design.md §68) draws the same component for its right rail and panels, under
// `DevelopScopeProvider` (`lib/developScope.ts`): Details, Conversations and Checks, which the saved
// `developPanel` opens (apart from the Review sidebar's `sidebarPanel`), for a session that has a pull
// request whatever its kind, with no threads. While the worktree's changes are shown (§69, `developContext.diff`,
// under the snapshot's `DiffSourceProvider`) Files, Calls and Usages are there too, above them, and a worktree
// with no pull request has only those.

import { useQueryClient } from '@tanstack/react-query';
import { useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { keys, useChecks, useConversation, useDetails, useDetailsProjects, useFiles, useReviewers, useSession, useThreads } from '../../api/queries';
import { CallsTree } from '../CallsTree/CallsTree';
import { ChecksPanel } from './ChecksPanel';
import { ConversationPanel } from './ConversationPanel';
import { DetailsPanel } from './DetailsPanel';
import { ThreadsPanel } from './ThreadsPanel';
import { FileTree } from '../FileTree/FileTree';
import { CallersIcon } from '../Icons/CallersIcon';
import { CallsIcon } from '../Icons/CallsIcon';
import { ChecksIcon } from '../Icons/ChecksIcon';
import { CommentsIcon } from '../Icons/CommentsIcon';
import { ConversationIcon } from '../Icons/ConversationIcon';
import { IconButton } from '../IconButton/IconButton';
import { FilesIcon } from '../Icons/FilesIcon';
import { PopoutIcon } from '../Icons/PopoutIcon';
import { ReviewersIcon } from '../Icons/ReviewersIcon';
import { ChromeExtensionButton } from '../ChromeExtension/ChromeExtensionButton';
import { FeedbackButton } from '../Feedback/FeedbackButton';
import { RemoteAccessRailButton } from '../RemoteAccessDialog/RemoteAccessRailButton';
import { SidebarRail, type RailItem, type RailMark } from './SidebarRail';
import type { ChecksHeaderState } from '../../lib/checks';
import { checksHeaderCounts, checksHeaderState, checksStateReplays } from '../../lib/checks';
import { conversationEntries, isConversationPanelVisible } from '../../lib/conversation';
import { isStaleForPoll } from '../../lib/commentPolling';
import { useReadOnly } from '../../lib/diffSource';
import { DEVELOP_PANEL_ORDER, developPanelHidden, effectiveDevelopPanel, type DevelopPanelContext, type DevelopPanelId } from '../../lib/developPanel';
import { useDevelopScope } from '../../lib/developScope';
import { reviewersCounts } from '../../lib/reviewers';
import { threadsCounts } from '../../lib/threadsPanel';
import { effectiveSidebarPanel, SIDEBAR_PANEL_ORDER, sidebarPanelBodyId, type SidebarPanelId } from '../../lib/sidebarPanels';
import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { useAppStore } from '../../store';
import headingStyles from './PanelHeading.module.css';
import styles from './SidebarPanels.module.css';

const PANEL_LABEL: Record<SidebarPanelId, string> = {
  files: 'Files',
  calls: 'Calls',
  callers: 'Usages',
  reviewers: 'Details',
  conversation: 'Conversations',
  threads: 'Threads',
  checks: 'Checks',
};

interface Props {
  sessionId: number;
  /** The rail's element (`SidebarShell`'s), which the rail is drawn into; null (a story or a test
   * of the panels alone) draws no rail. */
  railHost?: HTMLElement | null;
  /** The Develop screen's (§68, §69): whether the changes are shown and the worktree has a pull request. */
  developContext?: DevelopPanelContext;
  /** The narrow screen's list (docs/design.md §92): only Files and Threads are mounted, `narrowPanel` is the one shown
   * (Files where this session has no Threads), whatever the saved `sidebarPanel`, which is left alone. No heading. */
  narrowPanel?: 'files' | 'threads';
  /** The Develop screen's `Files` range (§103): the Files panel's body in place of the diff's file tree (every file of the worktree), and
   * with no viewed / total count. */
  filesPanel?: React.ReactNode;
}

const DEVELOP_PR_ONLY: DevelopPanelContext = { diff: false, pr: true };

export function SidebarPanels({ sessionId, railHost = null, developContext = DEVELOP_PR_ONLY, narrowPanel, filesPanel }: Props) {
  const t = useT();
  const develop = useDevelopScope();
  const savedPanel = useAppStore((s) => (develop ? s.developPanel : s.sidebarPanel));
  const toggleSidebarPanel = useAppStore((s) => s.toggleSidebarPanel);
  const toggleDevelopPanel = useAppStore((s) => s.toggleDevelopPanel);
  // M4 段階 5 追補 (#41, docs/design.md §16 "Conversation" "ポップアウト"):
  // the pop-out button next to the header's own count, and — while the
  // dialog is open — what makes the panel's BODY the "Shown in the
  // dialog" placeholder below (`renderBodyContent`, which decides it with
  // `conversationBodyInDialog`, not this raw value).
  const conversationDialogOpen = useAppStore((s) => s.conversationDialogOpen);
  // The narrow screen's list stays mounted (`display: none`) when it is closed: its Threads cards are not on screen then.
  const narrowListOpen = useAppStore((s) => s.narrowListOpen);
  // Opening swaps in the placeholder synchronously (never two composers at once), but closing
  // brings the real panel back in a deferred render, so the dialog's removal is not held up by
  // rebuilding it (docs/design.md §48「ポップアウトを閉じる速さ」).
  const conversationDialogOpenDeferred = useDeferredValue(conversationDialogOpen);
  const conversationBodyInDialog = conversationDialogOpen || conversationDialogOpenDeferred;
  const setConversationDialogOpen = useAppStore((s) => s.setConversationDialogOpen);
  // The Usages header's count: the rows directly under the root, reported by its tree (which
  // owns the query); `null` while loading, empty, or not applicable shows no count.
  const [usagesCount, setUsagesCount] = useState<number | null>(null);

  // docs/design.md §16 "Conversation": "対象は PR セッションのみ。
  // `local_branch` では区画ごと出さない" — a second `useSession` subscription
  // here, deduped against `DiffView`'s own by TanStack Query's cache (same
  // query key), same "own subscription, not a prop threaded down" trick
  // `useFiles` below already uses for Files' own header count. While the
  // session info hasn't loaded yet, this reads as `local_branch` (hidden)
  // rather than flashing the panel in before flipping it away — a brief,
  // harmless conservative default for the one render or two this can ever
  // last.
  const sessionQuery = useSession(sessionId);
  const readOnly = useReadOnly();
  // The Develop screen draws this only for a session that has a pull request (a branch session's `branch_pr` too).
  const isPullRequest = develop ? developContext.pr : sessionQuery.data !== undefined && isConversationPanelVisible(sessionQuery.data.kind);

  // Which panels this session does not show at all (no rail icon either). The saved open panel
  // may be one of them (Reviewers on a local branch): Files is drawn then, and the saved value is
  // left alone (§13「開いている区画がそのセッションで隠れるとき」).
  const panelOrder: readonly SidebarPanelId[] = develop ? DEVELOP_PANEL_ORDER : SIDEBAR_PANEL_ORDER;
  // The Develop screen's changes are read-only too (§69), but its PR panels are not the diff's: only Commits hides them.
  const hideForReadOnly = readOnly && !develop;
  const canCalls = useCan('callsPanel');
  const canUsages = useCan('usagesPanel');
  const canDetailsProjects = useCan('detailsProjects');
  const hiddenById: Record<SidebarPanelId, boolean> = {
    // Develop: Files, Calls and Usages hang on the changes, which are shown or not (§69).
    files: develop && developPanelHidden('files', developContext),
    // Calls and Usages are not offered on the narrow screen (§92): no section, no rail icon. From outside they are, as on the desktop (§96).
    calls: !canCalls || (develop && developPanelHidden('calls', developContext)),
    callers: !canUsages || (develop && developPanelHidden('callers', developContext)),
    // Issue #840 (docs/design.md §43 「区画」): Reviewers are for PR sessions only; Commits
    // (read-only) hides it too.
    reviewers: !isPullRequest || hideForReadOnly,
    // docs/design.md §28: Conversations are the PR review's own, so Commits
    // (read-only) hides them.
    conversation: !isPullRequest || hideForReadOnly,
    // Issue #807 (docs/design.md §16 "Threads 区画と New の印"): the PR's review threads; PR
    // sessions only, and Commits (read-only) hides it like Conversations.
    threads: develop || !isPullRequest || readOnly,
    // Issue #427 (docs/design.md §29 "区画"): Checks are for PR sessions only, like Conversation.
    // They are the head commit's, so Commits (read-only, §28) hides them too.
    checks: !isPullRequest || hideForReadOnly,
  };
  // The narrow screen's list names its panel itself (§92), the narrow Develop's Files sheet too (§98); the saved one is the rail's.
  const active =
    narrowPanel !== undefined
      ? effectiveSidebarPanel(narrowPanel, (id) => hiddenById[id])
      : develop
        ? effectiveDevelopPanel(savedPanel as DevelopPanelId | null, developContext)
        : effectiveSidebarPanel(savedPanel, (id) => hiddenById[id]);

  // The Files header's own "viewed/total" count (docs/design.md §13,
  // "Files の右端に viewed/total") and the Conversation header's own item
  // count (docs/design.md §16 "Conversation": "見出しの右端は items の
  // 件数（本文は数えない）") — both a second subscription, deduped against
  // `FileTree`/`ConversationPanel`'s own by TanStack Query's cache (same
  // query key), not a prop threaded down from either: both trees stay
  // mountable/usable on their own, and each header needs its own count
  // even while its panel is closed or another panel is open (its body, and so the tree itself,
  // still mounted underneath — see this file's own module doc — but the
  // count belongs on the header regardless).
  const filesQuery = useFiles(develop && !developContext.diff ? undefined : sessionId);
  const totalFiles = filesQuery.data?.length ?? 0;
  const viewedFiles = filesQuery.data?.filter((f) => f.viewed).length ?? 0;
  // The one observer that polls other people's new items (§16 "他人のコメントの自動取得"); the panel
  // body and the dialog only read the shared cache.
  // Develop reads no SSE (§59), so the open panel's queries are read again every `poll_interval_secs` (§68 「取り直し」):
  // not while the panel is closed (the 30-second session list moves them when the pull request moves).
  const polling = !develop || active !== null;
  // Opening the panel, or coming back to a worktree, reads again what is older than `poll_interval_secs` (§68 「取り直し」):
  // the queries never go stale by themselves (`staleTime: Infinity`), and nothing polled while the panel was closed or
  // the worktree was not the one chosen.
  const qc = useQueryClient();
  const panelOpen = active !== null;
  const seenOpen = useRef({ sessionId, panelOpen });
  useEffect(() => {
    const before = seenOpen.current;
    seenOpen.current = { sessionId, panelOpen };
    // Closing the panel is not a reason to read.
    if (!develop || !isPullRequest || (before.sessionId === sessionId && !panelOpen)) return;
    const now = Date.now();
    for (const queryKey of [keys.conversation(sessionId), keys.developThreads(sessionId), keys.checks(sessionId), keys.reviewers(sessionId)]) {
      const state = qc.getQueryState<{ poll_interval_secs?: number }>(queryKey);
      if (state && isStaleForPoll(state.dataUpdatedAt, state.data, now)) void qc.invalidateQueries({ queryKey, exact: true });
    }
  }, [develop, isPullRequest, sessionId, panelOpen, qc]);
  const conversationQuery = useConversation(sessionId, isPullRequest, polling);
  // The Threads header's New count (§16 "Threads 区画と New の印"): read even with the panel closed. It
  // shares the diff's `useThreads` cache, so this fetches nothing more and polls nothing (the one
  // timer is `useThreadsPolling`'s; Develop has none, so this polls there, §68 「取り直し」). No boundary (no review submitted yet) shows no count.
  const threadsQuery = useThreads(sessionId, isPullRequest, develop && polling);
  // The Conversations count is the cards shown: a blank `COMMENTED` review counts only when it
  // started a thread (#1019, `conversationEntries`).
  const conversationCount = conversationEntries(conversationQuery.data?.items ?? [], threadsQuery.data?.threads).length;
  const threadsNewCount = threadsQuery.data ? threadsCounts(threadsQuery.data.threads, threadsQuery.data.last_review_at).new : 0;
  // The Checks header's `✕ N ● N ✓ N` (§29 "区画"): read even with the panel closed, so a
  // failure shows without opening it. This is the one observer that fetches and polls (the
  // `refetchInterval` while a check is pending belongs to `useChecks`); `ChecksPanel` and the
  // detail dialog only read the cached list.
  const checksQuery = useChecks(sessionId, isPullRequest, develop && polling);
  // The Reviewers header's `✓N ✕N ●N` and `!` (§43 「区画」): read even with the panel closed, like Checks'.
  // This is the one observer that fetches and polls; `DetailsPanel` (its Reviewers section and the dialog) reads the cache.
  const reviewersQuery = useReviewers(sessionId, isPullRequest, polling);
  const reviewersCountList = reviewersQuery.data ? reviewersCounts(reviewersQuery.data.reviewers) : [];
  // The Details' Assignees / Labels / Milestone (§54 「取り直し」): read and polled only while the panel is
  // the open one (nothing in the heading needs them); `DetailsPanel` and its dialogs read the cache.
  useDetails(sessionId, isPullRequest && active === 'reviewers');
  // The Projects section is its own request (§55): a missing token scope must not take the others down.
  useDetailsProjects(sessionId, isPullRequest && active === 'reviewers' && canDetailsProjects);
  const checksCounts = checksQuery.data ? checksHeaderCounts(checksQuery.data.summary) : [];
  const checksState = checksHeaderState(checksQuery.data?.summary);
  // The icon's entrance (`play`) draws the shape of ONE state: `playState` is the state at the
  // moment something started it (the panel opened, or a running check finished). A later change of
  // state clears it, so the new shape is never drawn in by an old trigger. `playState` is set only
  // together with a new `key`, so `play` is just "the state still is the one it was set for". The
  // previous state is kept per session and compared during render (not in an effect): only
  // pending -> failing / success bumps `replays` (the icon's `key`); opening or switching a session
  // never plays (`replays` is never reset, only the remembered state is swapped).
  const [checksTrack, setChecksTrack] = useState<{
    sessionId: number;
    state: ChecksHeaderState;
    replays: number;
    playState: ChecksHeaderState | null;
  }>({ sessionId, state: checksState, replays: 0, playState: null });
  if (checksTrack.sessionId !== sessionId) {
    setChecksTrack({ sessionId, state: checksState, replays: checksTrack.replays, playState: null });
  } else if (checksTrack.state !== checksState) {
    const replay = checksStateReplays(checksTrack.state, checksState);
    setChecksTrack({
      sessionId,
      state: checksState,
      replays: checksTrack.replays + (replay ? 1 : 0),
      playState: replay ? checksState : null,
    });
  }
  const checksReplays = checksTrack.replays;
  // docs/design.md §13: 見出しのアイコンはパネルを開いた瞬間に 1 回描かれる — one replay
  // counter per icon, bumped ONLY when the saved open panel changes to a panel (from the rail,
  // `b`, the header's button, an Option+click on Usages — whatever opened or switched to it;
  // derived here from the change of `savedPanel`, compared during render like `checksTrack`
  // above), never on mount regardless of the saved panel (a fresh page load renders every icon at
  // rest: the counters start at `0`), never on closing, and not when only what is drawn changes
  // (the session info arriving, or another session hiding the saved panel: `active`). Used below
  // as the heading icon's `key`, so a changed value remounts the `<svg>` (playing the entrance
  // from 0%). The rail's icons never play.
  const [playCounts, setPlayCounts] = useState<Record<SidebarPanelId, number>>({
    files: 0,
    calls: 0,
    callers: 0,
    reviewers: 0,
    conversation: 0,
    threads: 0,
    checks: 0,
  });
  const [lastSaved, setLastSaved] = useState(savedPanel);
  if (lastSaved !== savedPanel) {
    setLastSaved(savedPanel);
    if (savedPanel !== null) {
      setPlayCounts((prev) => ({ ...prev, [savedPanel]: prev[savedPanel] + 1 }));
      if (savedPanel === 'checks') setChecksTrack((t) => ({ ...t, playState: checksState }));
    }
  }

  // Switching panels hides the old one's body, and a panel this session hides is unmounted. If the
  // focus was inside it, it goes back to the diff (`[data-diff-scroll]`), as it does when the whole
  // sidebar closes (`App`'s `useReturnFocusWhenSidebarCloses`, which covers closing); otherwise it
  // would fall to the page, away from j/k and `b`. A layout effect: after React has committed the
  // change, before the browser moves the focus. `focusIn` remembers which panel body last got the
  // focus (an unmounted body can no longer be asked), and the focus is moved only if it is still in
  // that body or has fallen to `body`: a focus that is elsewhere is not stolen. Opening never moves
  // the focus.
  const bodyRefs = useRef<Partial<Record<SidebarPanelId, HTMLDivElement | null>>>({});
  const focusIn = useRef<SidebarPanelId | null>(null);
  useLayoutEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      focusIn.current = SIDEBAR_PANEL_ORDER.find((id) => bodyRefs.current[id]?.contains(e.target as Node)) ?? null;
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);
  const previousActive = useRef(active);
  useLayoutEffect(() => {
    const before = previousActive.current;
    previousActive.current = active;
    if (before === null || active === null || before === active) return;
    const el = document.activeElement;
    const lost = el === null || el === document.body || bodyRefs.current[before]?.contains(el);
    if (focusIn.current === before && lost) {
      document.querySelector<HTMLElement>('[data-diff-scroll]')?.focus({ preventScroll: true });
    }
    focusIn.current = null;
  }, [active]);

  // A rail icon: the open panel's closes the sidebar, any other opens (switches to) its panel.
  // The store compares against `active`, the panel actually shown (not the saved one).
  function onRailSelect(id: SidebarPanelId) {
    if (develop) toggleDevelopPanel(id as DevelopPanelId, active as DevelopPanelId | null);
    else toggleSidebarPanel(id, active);
  }

  // The panel's icon: in the heading (14px, plays when the panel was just opened) or in the rail
  // (16px, at rest).
  function renderIcon(id: SidebarPanelId, inRail = false) {
    const count = inRail ? 0 : playCounts[id];
    const played = count > 0;
    const size = inRail ? 16 : 14;
    switch (id) {
      case 'files':
        return <FilesIcon key={count} size={size} play={played} />;
      case 'calls':
        return <CallsIcon key={count} size={size} play={played} />;
      case 'callers':
        return <CallersIcon key={count} size={size} play={played} />;
      case 'reviewers':
        return <ReviewersIcon key={count} size={size} play={played} />;
      case 'conversation':
        return <ConversationIcon key={count} size={size} play={played} />;
      case 'threads':
        return <CommentsIcon size={size} />;
      case 'checks':
        return (
          <ChecksIcon
            key={inRail ? 'rail' : `${count}-${checksReplays}`}
            size={size}
            play={!inRail && checksTrack.playState === checksState}
            state={checksState}
          />
        );
    }
  }

  // The rail's hover text: the name and the heading's right-end info as plain text (`Files 3/12`).
  // Same conditions as `renderHeaderExtra` below.
  function railInfo(id: SidebarPanelId): string | null {
    if (id === 'files' && filesQuery.data && filesPanel === undefined) return readOnly ? String(totalFiles) : `${viewedFiles}/${totalFiles}`;
    if (id === 'callers' && usagesCount !== null && usagesCount > 0) return String(usagesCount);
    if (id === 'conversation' && conversationQuery.data) return String(conversationCount);
    if (id === 'threads' && threadsQuery.data && threadsQuery.data.last_review_at !== null) return String(threadsNewCount);
    if (id === 'reviewers' && (reviewersCountList.length > 0 || reviewersQuery.isError)) {
      return [...reviewersCountList.map((c) => `${c.mark}${c.count}`), ...(reviewersQuery.isError ? ['!'] : [])].join(' ');
    }
    if (id === 'checks' && (checksCounts.length > 0 || checksQuery.isError)) {
      return [...checksCounts.map((c) => `${c.mark} ${c.count}`), ...(checksQuery.isError ? ['!'] : [])].join(' ');
    }
    return null;
  }

  // What the rail icon says with the panel closed (§13「レールの印」): Threads' New is a dot, Checks
  // red while failing and yellow while running.
  function railMark(id: SidebarPanelId): RailMark | null {
    if (id === 'threads' && threadsNewCount > 0 && threadsQuery.data?.last_review_at != null) return 'new';
    if (id === 'checks' && (checksState === 'failing' || checksState === 'pending')) return checksState;
    return null;
  }

  const railItems: RailItem<SidebarPanelId>[] = panelOrder.filter((id) => !hiddenById[id]).map((id) => {
    const info = railInfo(id);
    return {
      id,
      tooltip: info === null ? PANEL_LABEL[id] : t('sidebar.rail.tooltip', { name: PANEL_LABEL[id], info }),
      icon: renderIcon(id, true),
      controls: sidebarPanelBodyId(id),
      mark: railMark(id),
    };
  });

  function renderHeaderExtra(id: SidebarPanelId) {
    if (id === 'files' && filesQuery.data && filesPanel === undefined) {
      return (
        <span className={headingStyles.pcount}>
          {readOnly ? totalFiles : `${viewedFiles}/${totalFiles}`}
        </span>
      );
    }
    if (id === 'callers' && usagesCount !== null && usagesCount > 0) {
      return <span className={headingStyles.pcount}>{usagesCount}</span>;
    }
    if (id === 'conversation' && conversationQuery.data) {
      return <span className={headingStyles.pcount}>{conversationCount}</span>;
    }
    if (id === 'threads' && threadsQuery.data && threadsQuery.data.last_review_at !== null) {
      return <span className={headingStyles.pcount}>{threadsNewCount}</span>;
    }
    if (id === 'reviewers' && (reviewersCountList.length > 0 || reviewersQuery.isError)) {
      return (
        <span className={styles.pchecks}>
          {reviewersCountList.map((c) => (
            <span
              key={c.state}
              className={styles[c.state === 'approved' ? 'success' : c.state === 'awaiting' ? 'pending' : 'failing']}
              role="img"
              aria-label={t(c.label, { n: c.count })}
            >
              <span aria-hidden="true">
                {c.mark}
                {c.count}
              </span>
            </span>
          ))}
          {reviewersQuery.isError && (
            // A failed read shows even with the panel closed, like Checks' (§43 「区画」).
            <span className={styles.pchecksError} title={reviewersQuery.error.message} role="img" aria-label={t('sidebar.reviewers.loadFailedPlain')}>
              <span aria-hidden="true">!</span>
            </span>
          )}
        </span>
      );
    }
    if (id === 'checks' && (checksCounts.length > 0 || checksQuery.isError)) {
      return (
        <span className={styles.pchecks}>
          {checksCounts.map((c) => (
            <span key={c.category} className={styles[c.category]} role="img" aria-label={t('sidebar.panels.countLabel', { n: c.count, category: t(`sidebar.checks.category.${c.category}`) })}>
              <span aria-hidden="true">
                {c.mark} {c.count}
              </span>
            </span>
          ))}
          {checksQuery.isError && (
            // A failed read shows even with the panel closed (§29 "区画"): faint `!`, the message on hover.
            <span className={styles.pchecksError} title={checksQuery.error.message} role="img" aria-label={t('sidebar.checks.loadFailedPlain')}>
              <span aria-hidden="true">!</span>
            </span>
          )}
        </span>
      );
    }
    return null;
  }

  function renderBodyContent(id: SidebarPanelId) {
    switch (id) {
      case 'files':
        return filesPanel ?? <FileTree sessionId={sessionId} />;
      case 'calls':
        // The Calls / Callers panels follow the current DiffSource: head in
        // Changes, the commit's worktree in Commits (docs/design.md §28).
        return <CallsTree sessionId={sessionId} direction="outgoing" active={active === 'calls'} />;
      case 'callers':
        return <CallsTree sessionId={sessionId} direction="incoming" active={active === 'callers'} onCount={setUsagesCount} />;
      case 'reviewers':
        // The id stays `reviewers` (§54): the Details panel, Reviewers being its first section.
        // `key={sessionId}`: a running row, the last failure and an open dialog are the panel's own.
        return <DetailsPanel key={sessionId} sessionId={sessionId} shown={active === 'reviewers'} />;
      case 'conversation':
        // docs/design.md §16 "Conversation" "ポップアウト": avoids two
        // composers with diverging drafts — `ConversationDialog` mounts
        // its own `<ConversationPanel>` (the real one, composer included)
        // while open, so the sidebar's copy steps aside for a placeholder
        // rather than staying mounted as a second, independent instance. It steps aside at once on
        // open and comes back one deferred render after close (`conversationBodyInDialog`).
        return conversationBodyInDialog ? (
          <div className={styles.dialogPlaceholder}>{t('sidebar.panels.inDialog')}</div>
        ) : (
          // `key={sessionId}`: forces a fresh instance per session, same
          // reasoning as `ConversationComposer`'s own key
          // (`ConversationPanel.tsx`) — its `scrollToId` must not carry a
          // pending scroll target over from a previous session's post.
          <ConversationPanel key={sessionId} sessionId={sessionId} />
        );
      case 'threads':
        // `key={sessionId}`: nothing of the previous session carries over.
        return <ThreadsPanel key={sessionId} sessionId={sessionId} active={active === 'threads' && (narrowPanel === undefined || narrowListOpen)} />;
      case 'checks':
        // `key={sessionId}`: nothing of the previous session carries over.
        return <ChecksPanel key={sessionId} sessionId={sessionId} active={active === 'checks'} />;
    }
  }

  const rail =
    railHost !== null &&
    createPortal(
      <SidebarRail
        items={railItems}
        active={active}
        onSelect={onRailSelect}
        {...(develop
          ? { side: 'right' as const, label: t('develop.panel.rail') }
          : {
              footer: (
                <>
                  <FeedbackButton />
                  <RemoteAccessRailButton />
                  <ChromeExtensionButton />
                </>
              ),
            })}
      />,
      railHost,
    );

  // The heading's own buttons, after the right-end info (§13「区画の見出し」): Conversations' pop-out
  // (§16 "ポップアウト"). The `+` of Reviewers moved into its section (§54).
  // The close button is every panel's, last.
  function renderHeadingButtons(id: SidebarPanelId) {
    switch (id) {
      case 'conversation':
        return (
          <IconButton
            className={headingStyles.popout}
            focusRing="inside"
            onClick={(e) => {
              // WebKit (macOS WKWebView) does not focus a button on click, so the dialog would remember
              // <body> and give focus back to nothing. Focus it first (docs/design.md §16 "ポップアウト").
              e.currentTarget.focus();
              setConversationDialogOpen(true);
            }}
            aria-haspopup="dialog"
            label={t('sidebar.panels.openConversation')}
          >
            <PopoutIcon size={14} />
          </IconButton>
        );
      default:
        return null;
    }
  }

  return (
    <>
      {rail}
      <div className={styles.root}>
        {/* The one-row heading of the open panel: icon, name, the right-end info and buttons, and the
            close button (the same place whether the panel is docked or a card, §13「並べる・重ねる」).
            No panel open (the shell is `display: none`): no heading. */}
        {active !== null && narrowPanel === undefined && (
          <div className={headingStyles.pheadRow} data-sidebar-heading>
            <div className={headingStyles.pheadMain}>
              {renderIcon(active)}
              <span className={headingStyles.plabel}>{PANEL_LABEL[active]}</span>
              {renderHeaderExtra(active)}
            </div>
            {renderHeadingButtons(active)}
          </div>
        )}
        {/* A panel this session hides is not mounted at all (nothing to fetch for it). */}
        {panelOrder.filter((id) => !hiddenById[id] && (narrowPanel === undefined || id === 'files' || id === 'threads')).map((id) => (
          <div
            key={id}
            ref={(el) => {
              bodyRefs.current[id] = el;
            }}
            className={active === id ? styles.pbody : `${styles.pbody} ${styles.pbodyHidden}`}
            id={sidebarPanelBodyId(id)}
            data-sidebar-panel={id}
          >
            {renderBodyContent(id)}
          </div>
        ))}
      </div>
    </>
  );
}
