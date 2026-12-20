import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { flushSync } from 'react-dom';

import { ApiError } from '../../api/client';
import { fetchDevelopMovePlan, useCommits, useIsCreatingSession, useMoveToDevelop, useRepos, useSessions, useStack } from '../../api/queries';
import type { DevelopMovePlan, PrStackEntry, SessionInfo } from '../../api/types';
import { useT } from '../../i18n';
import { newCommitsNoticeTitle } from '../../lib/headerNoticeTitles';
import {
  headerBarOverflows,
  maxOverflowLevel,
  overflowLevelInfo,
  repoLabelTruncated,
  settleOverflowLevel,
  type HeaderButtonKey,
} from '../../lib/headerOverflow';
import { announceMoved, errorFailure, refusalFailure } from '../../lib/developMove';
import { sessionPrTarget } from '../../lib/develop';
import { developPrTargetFor, findPullRequestSession } from '../../lib/sessionMode';
import { reviewStackRowAction, stackOfPr } from '../../lib/stackRows';
import { isRemoteMode } from '../../lib/remoteAccess';
import { useMoveToStackEntryInReview } from '../../lib/useMoveToStackEntryInReview';
import { errorMarkText } from '../../lib/errorMark';
import { useReadOnly } from '../../lib/diffSource';
import { selectShownDiffLayout, useAppStore } from '../../store';
import { CheckIcon } from '../Icons/CheckIcon';
import { DevelopModeIcon } from '../Icons/DevelopModeIcon';
import { CommentsIcon } from '../Icons/CommentsIcon';
import { DiffLayoutIcon } from '../Icons/DiffLayoutIcon';
import { EyeIcon } from '../Icons/EyeIcon';
import { MoreIcon } from '../Icons/MoreIcon';
import { RefreshIcon } from '../Icons/RefreshIcon';
import { MergeButton } from './MergeButton';
import { ReviewIcon } from '../Icons/ReviewIcon';
import { ReviewStateIcon } from '../Icons/ReviewStateIcon';
import { SettingsIcon } from '../Icons/SettingsIcon';
import { TerminalIcon } from '../Icons/TerminalIcon';
import { useAppMenuItems } from '../AppMenu/useAppMenuItems';
import { IconButton } from '../IconButton/IconButton';
import { SessionSwitcher } from '../SessionList/SessionList';
import { HeaderModeToggle } from '../AppModeToggle/HeaderModeToggle';
import { MoveToDevelopDialog } from '../Develop/MoveToDevelopDialog';
import { RepositorySettingsDialog } from '../RepositorySettingsDialog/RepositorySettingsDialog';
import { SettingsPopover } from '../SettingsPopover/SettingsPopover';
import { useCan } from '../../lib/useCan';
import { ViewSwitch } from '../ViewSwitch/ViewSwitch';
import { HeaderOverflowMenu } from './HeaderOverflowMenu';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { StackChip } from './StackChip';
import { StackPopover } from './StackPopover';
import type { OverflowMenuItemContent } from './HeaderOverflowMenu';
import { ReviewRequestsChip } from '../ReviewRequests/ReviewRequestsChip';
import styles from './DiffView.module.css';

const TEXT_WATCH_ATTR = 'data-header-text-watch';

/** Points `to` at every element in `bar` marked with {@link TEXT_WATCH_ATTR}
 * (SessionSwitcher's repo label and trigger), so their text changing
 * re-settles the level. Re-`observe`-ing an already observed element just
 * replaces its options, so this is safe to call after every childList
 * change (elements can be re-mounted). */
function watchTextElements(bar: Element, to: MutationObserver): void {
  for (const el of bar.querySelectorAll(`[${TEXT_WATCH_ATTR}]`)) {
    to.observe(el, { characterData: true, childList: true, subtree: true });
  }
}

/**
 * Diffs `bar` + `bar.children` against `observed` (a per-instance `Set`,
 * owned by the caller) and keeps `ro` (ONE shared `ResizeObserver` — review
 * fix "d2": a separate instance per child used to mean several callback
 * invocations for a single resize batch, one per instance, instead of one)
 * watching exactly the current set — `unobserve`-ing an element that's
 * gone, `observe`-ing one that's new. Used both once up front, when
 * `.headerBar` itself is first attached, and from `HeaderBar`'s own
 * `MutationObserver` callback (`childList`) to keep pace with whatever
 * React just rendered.
 *
 * Watching every DIRECT CHILD individually — not just `.headerBar` as a
 * whole — is what catches a child's own CONTENT changing width without
 * the bar's own outer box changing at all (a 2026-09-27 review finding,
 * "m3"): a flex row like this one doesn't grow past its own container just
 * because a chip's text got longer, so `.headerBar`'s OWN size wouldn't
 * change for that — but the chip element itself DOES resize, and that we
 * do observe. This is also what makes the settle logic below independent
 * of any specific enumerated list of "things that might change the
 * required width" (a chip appearing, a session's repo
 * label, …) — literally anything that changes the on-screen width of
 * anything in this row is caught here, generically. The one exception is
 * the title text changing while the repo label is hidden (no width change
 * then): `watchTextElements` above catches that.
 */
function syncObservedElements(bar: Element, observed: Set<Element>, ro: ResizeObserver): void {
  const current = new Set<Element>([bar, ...bar.children]);
  for (const el of observed) {
    if (!current.has(el)) {
      ro.unobserve(el);
      observed.delete(el);
    }
  }
  for (const el of current) {
    if (!observed.has(el)) {
      ro.observe(el);
      observed.add(el);
    }
  }
}

/** DOM half of `repoLabelTruncated` (lib/headerOverflow.ts): fractional text
 * width via a `Range` vs the label's content-box width.
 * `getBoundingClientRect` is post-transform while padding/border are
 * pre-transform, so a `scale` on an ancestor would break the comparison
 * (there is no ancestor transform or zoom today). */
function measureRepoLabelTruncated(label: HTMLElement | null): boolean {
  if (label === null) return false;
  const style = getComputedStyle(label);
  const extras =
    (parseFloat(style.paddingLeft) || 0) +
    (parseFloat(style.paddingRight) || 0) +
    (parseFloat(style.borderLeftWidth) || 0) +
    (parseFloat(style.borderRightWidth) || 0);
  const boxWidth = Math.max(0, label.getBoundingClientRect().width - extras);
  const range = document.createRange();
  range.selectNodeContents(label);
  return repoLabelTruncated(range.getBoundingClientRect().width, boxWidth);
}

/**
 * The DOM-reading half of `lib/headerOverflow.ts`'s `headerBarOverflows`
 * (review fix, 2026-09-27, from the real app: WebKit's `scrollWidth`
 * doesn't count a flex container's own end padding, so the OLD `bar.
 * scrollWidth > bar.clientWidth` check let content reach the bar's bare
 * border edge before ever registering as overflowing — see that
 * function's own doc for the actual geometry). Finds the rightmost
 * VISIBLE direct child by walking `bar.children` BACKWARDS from the end
 * and taking the first one that isn't `display: none` — `.headerBar` is a
 * plain left-to-right `display: flex` row with no `flex-direction:
 * row-reverse`/`order` overrides anywhere in this codebase, so DOM order
 * already IS visual left-to-right order, and the last visible child is
 * therefore the rightmost one; this avoids reading every child's own rect
 * just to find the max. When `repoLabel` (SessionSwitcher's repo-name
 * label) is cut off, that also counts as overflow (level 0 only in effect:
 * hidden at level 1+, it measures 0 / 0).
 */
function measureHeaderBarOverflow(bar: HTMLElement, repoLabel: HTMLElement | null = null): boolean {
  // A cut-off repo label counts as overflow too (docs/design.md §7 "縮める順番" 1.).
  if (measureRepoLabelTruncated(repoLabel)) return true;
  const barStyle = getComputedStyle(bar);
  let lastVisibleChildRight: number | null = null;
  const children = bar.children;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (getComputedStyle(child).display === 'none') continue;
    lastVisibleChildRight = child.getBoundingClientRect().right;
    break;
  }
  return headerBarOverflows({
    barRight: bar.getBoundingClientRect().right,
    borderRightWidth: parseFloat(barStyle.borderRightWidth) || 0,
    paddingRight: parseFloat(barStyle.paddingRight) || 0,
    lastVisibleChildRight,
  });
}

export interface HeaderBarProps {
  sessionId: number;
  info: SessionInfo;
  /** `DiffView`'s own diff-pane scroll container — threaded through to
   * `SessionSwitcher` unchanged (see that component's own `scrollElRef`
   * doc). */
  scrollElRef: RefObject<HTMLDivElement | null>;
  totalCount: number;
  viewedCount: number;
  commentCount: number;
  refreshAttention: boolean;
  githubSyncAttention: boolean;
  newCommitsAttention: boolean;
  connectionAttention: boolean;
  onRefresh: () => void;
  refreshPending: boolean;
  /** The review-request chip (Issue #497, docs/design.md §34): the count
   * (rows not Dismissed; no chip while it is `undefined`, a grey `✉ 0` at 0,
   * Issue #532), whether the dialog is open, and how to open it. All three
   * come from `App.tsx`, which owns the one query and the dialog. */
  reviewRequestCount?: number;
  /** New rows (Issue #532): the chip's red dot. */
  reviewRequestNewCount?: number;
  reviewRequestsOpen?: boolean;
  onOpenReviewRequests?: () => void;
  /** Opens the setup script's log dialog (Issue #416, docs/design.md §39「画面」). Given only for a
   * managed worktree (Issue #786: whether or not its repository has a script): then the `…` menu
   * has a `Setup script…` row. */
  onOpenSetupLog?: () => void;
}

/**
 * The header bar (`DiffView.tsx`'s former `.headerBar`, extracted whole —
 * Issue #160 stage 1 review fix "m1"-"m3"): owns the header's overflow
 * level and everything derived from it (which buttons the "…" menu holds,
 * the repo label, the Review label, SessionSwitcher's floor — `lib/headerOverflow.ts`'s
 * `overflowLevelInfo`), isolated so stepping the level via `flushSync`
 * only re-renders this subtree, never the 1300-line `DiffView` next to it.
 *
 * Settles the level FROM SCRATCH (`settleOverflowLevel`, lib/
 * headerOverflow.ts) on every `.headerBar`/child resize or childList
 * change (`syncObservedElements`'s own doc). `candidateLevel` is what the
 * walk itself renders (`flushSync` per step, so `measureHeaderBarOverflow`
 * reads that exact level's own layout before the next check);
 * `settledLevel` is written ONCE, after the walk finishes — kept separate
 * (review fix "c1") so the "…" menu/Settings auto-close logic below, and
 * anything else that should react only to the FINAL answer, never sees
 * one of the walk's own intermediate levels (a resize, an SSE notice, a
 * comment-count tick used to close an open "…" menu the instant its own
 * walk merely passed through level 0).
 *
 * Buttons stay mounted at every level (`.hiddenByOverflow`, a class, not
 * a conditional render — see that class's own doc for the mount/unmount
 * loop this replaced). `.headerBar`'s own childList therefore never
 * changes as a side effect of settling — only a genuine content change (a
 * notice, a session switching PR ⇄ local_branch) still mutates it, which
 * `MutationObserver` still catches as a one-off trigger. Known and
 * accepted: a child-triggered level change that resizes ITS OWN siblings
 * within the same frame can make Chrome log "ResizeObserver loop
 * completed with undelivered notifications" — harmless; it just settles
 * on the next frame instead of this one.
 */
export function HeaderBar({
  sessionId,
  info,
  scrollElRef,
  totalCount,
  viewedCount,
  commentCount,
  refreshAttention,
  githubSyncAttention,
  newCommitsAttention,
  connectionAttention,
  onRefresh,
  refreshPending,
  reviewRequestCount,
  reviewRequestNewCount = 0,
  reviewRequestsOpen = false,
  onOpenReviewRequests,
  onOpenSetupLog,
}: HeaderBarProps) {
  const t = useT();
  // docs/design.md §28: `Changes | Commits N`, and in Commits the review
  // buttons (Review, hide viewed, comments) are dimmed — a commit's diff is
  // read-only.
  const view = useAppStore((s) => s.view);
  const setView = useAppStore((s) => s.setView);
  const commitsQuery = useCommits(sessionId);
  const readOnly = useReadOnly();
  const setViewedPatternsDialog = useAppStore((s) => s.setViewedPatternsDialog);
  const hideViewed = useAppStore((s) => s.hideViewed);
  const setHideViewed = useAppStore((s) => s.setHideViewed);
  const hideComments = useAppStore((s) => s.hideComments);
  const setHideComments = useAppStore((s) => s.setHideComments);
  // Issue #229: every way of switching (this button, its "…" menu row,
  // `u` in `App.tsx`) goes through `setDiffLayout`, which also resets the
  // view state the switch invalidates (see its own doc in `store.ts`).
  // The button always acts on the SAVED layout; what it draws is the SHOWN one (docs/design.md §13
  // 「幅が足りない Split は一時的に Unified にする」): while a Split is shown as Unified for want of
  // width, a press saves Unified (the display stays, the temporary state ends).
  const diffLayout = useAppStore((s) => s.diffLayout);
  const shownLayout = useAppStore(selectShownDiffLayout);
  const layoutAuto = diffLayout === 'split' && shownLayout === 'unified';
  const setDiffLayout = useAppStore((s) => s.setDiffLayout);
  const otherLayout = diffLayout === 'split' ? 'unified' : 'split';
  const layoutActionLabel = layoutAuto
    ? t('diff.header.keepUnifiedView')
    : otherLayout === 'unified'
      ? t('diff.header.unifiedView')
      : t('diff.header.splitView');
  const helpOpen = useAppStore((s) => s.helpOpen);
  const setupOpen = useAppStore((s) => s.setupOpen);
  const setReviewOpen = useAppStore((s) => s.setReviewOpen);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const developButtonRef = useRef<HTMLButtonElement>(null);
  // Store state, not local — `,` (`App.tsx`'s `GlobalShortcuts`) needs to
  // reach this from OUTSIDE `HeaderBar`'s own subtree; see `store.ts`'s
  // own `settingsOpen` doc for the full reasoning.
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  // `Repository settings…` at the end of the popover (§45「見つけやすくする」). The dialog's state is here,
  // outside the popover, which closes as the dialog opens. No entry while the repo list has no such repo.
  // It belongs to the session it was opened for (this component is not keyed by session): switching closes it,
  // like `DiffView`'s `SetupLogDialog`.
  const [repoSettingsSessionId, setRepoSettingsSessionId] = useState<number | null>(null);
  if (repoSettingsSessionId !== null && repoSettingsSessionId !== sessionId) setRepoSettingsSessionId(null);
  const repoSettingsOpen = repoSettingsSessionId === sessionId;
  // 「スマホからの接続」 (docs/design.md §91): a dialog of its own, opened from the same popover. The phone's page has no such entry
  // (its listener does not serve the management API).
  // The dialog itself is `App`'s (one flag in the store, shared with the home screen's "…" menu).
  const setRemoteAccessOpen = useAppStore((s) => s.setRemoteAccessOpen);
  const canRemoteAccessSettings = useCan('remoteAccessSettings');
  const canOpenInDevelop = useCan('openInDevelop');
  const canViewedPatterns = useCan('viewedPatterns');
  const canSetup = useCan('setup');
  const openRemoteAccess = canRemoteAccessSettings ? () => setRemoteAccessOpen(true) : undefined;
  const sessionRepo = useRepos().data?.find((r) => r.id === info.repo_id);
  const openRepoSettings = sessionRepo ? () => setRepoSettingsSessionId(sessionId) : undefined;
  // Review fix "k1": being SHARED, `,` can flip `settingsOpen` true with
  // NO `HeaderBar` mounted to show it at all yet (no session selected, or
  // one still loading — `App.tsx`'s own gate on `,` narrows this, but
  // doesn't eliminate the gap between "a session is selected" and "its
  // `HeaderBar` has actually mounted"). Left `true` in that state, a LATER
  // mount (a session finally loading, or the reader picking a different
  // one) would pop the popover open with no press of its own. Resetting
  // it on unmount guarantees every fresh mount starts clean regardless of
  // what a stale global flag says.
  useEffect(() => {
    return () => setSettingsOpen(false);
  }, [setSettingsOpen]);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  // `Open in Develop` (docs/design.md §59 「Review のセッションを Develop へ移す」): the plan the dialog shows.
  // It belongs to the session (and the `info`) the press was made for: the bar stays mounted when another session is
  // chosen, and an answer that comes late must not open a dialog for the new one.
  const [movePlan, setMovePlan] = useState<{
    sessionId: number;
    session: SessionInfo;
    plan: DevelopMovePlan;
    refusalOnly: boolean;
  } | null>(null);
  // The session shown now, for an answer that comes late (read from the async function below).
  const shownSessionIdRef = useRef(sessionId);
  useEffect(() => {
    shownSessionIdRef.current = sessionId;
  }, [sessionId]);
  if (movePlan !== null && movePlan.sessionId !== sessionId) setMovePlan(null);
  const [movePending, setMovePending] = useState(false);
  const { mutateAsync: moveToDevelopAsync } = useMoveToDevelop();
  // A Review PR session is not moved: `Open in Develop` opens the Develop session of the PR's head branch or makes a
  // worktree from the PR (docs/design.md §59「Develop と Review のセッションを分ける」, Issue #1168). A Develop PR
  // session (moved by #1131) and a branch session keep the move.
  const sessionsForDevelop = useSessions().data;
  const prDevelop =
    info.kind.type === 'pull_request' && !info.develop
      ? developPrTargetFor(
          { repoId: info.repo_id, number: info.kind.number, headLabel: info.head_label, prState: info.pr_state },
          sessionsForDevelop,
        )
      : null;
  const developDisabledTitle =
    prDevelop?.action === 'disabled'
      ? t(prDevelop.reason === 'fork' ? 'diff.header.openInDevelopFork' : 'diff.header.openInDevelopClosed')
      : null;

  // The stacked PR chip (Issue #1336, docs/design.md §74): for a session whose PR the routes can work on (§68), read by
  // `useStack` here (the one call of the Review mode; the Develop mode has its own, and this bar is not mounted there).
  // It shows only with a stack for the PR the session has now, and the repository known (the PR links need its name).
  // `stackOpenId` is the session the popover is open for: another session, or no stack, closes it. The popover's
  // anchor is the chip, or the "…" button once the chip has moved into its menu (`stackMovedSettled`, below).
  const stackPrNumber = sessionPrTarget(info)?.number ?? null;
  const [stackOpenId, setStackOpenId] = useState<number | null>(null);
  const stackQuery = useStack(sessionId, stackPrNumber !== null, stackOpenId === sessionId);
  const stack = sessionRepo === undefined ? null : stackOfPr(stackQuery.data, stackPrNumber);
  const hasStack = stack !== null;
  if (stackOpenId !== null && (stackOpenId !== sessionId || !hasStack)) setStackOpenId(null);
  const stackOpen = stackOpenId === sessionId && hasStack;
  const stackChipRef = useRef<HTMLButtonElement>(null);
  const stackAnchorRef = useRef<HTMLDivElement>(null);
  const creatingSession = useIsCreatingSession();
  const moveToStackEntryInReview = useMoveToStackEntryInReview();
  // The row of this popover that was pressed and is not done (§74 「ローディング」); kept in the store: the bar can be made again by a read.
  const stackMove = useAppStore((s) => (s.stackMove?.sessionId === sessionId ? s.stackMove : null));
  const stackLoading = stackMove === null ? null : t(stackMove.kind === 'create' ? 'stack.creating' : 'stack.switching');

  const headerBarRef = useRef<HTMLDivElement | null>(null);
  // The same element as state too, for `SearchBar` (via `SessionSwitcher`): its
  // `useLayoutEffect` runs before this element's ref callback on a fresh mount,
  // so it needs a re-render once the element exists. The overflow logic here
  // keeps using the ref.
  const [headerBarEl, setHeaderBarElState] = useState<HTMLDivElement | null>(null);
  // SessionSwitcher's repo-name label, measured for truncation at level 0.
  const repoLabelRef = useRef<HTMLSpanElement | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const observedElementsRef = useRef<Set<Element>>(new Set());
  const mutationObserverRef = useRef<MutationObserver | null>(null);
  // Watches the TEXT of SessionSwitcher's repo label and trigger (see
  // `watchTextElements`). Separate from `mutationObserverRef`, which only
  // sees `.headerBar`'s own childList.
  const textObserverRef = useRef<MutationObserver | null>(null);
  const isSettlingRef = useRef(false);
  // `candidateLevel` drives what the settle WALK renders; `settledLevel`
  // is its final answer, written once per settle — see the component doc
  // above ("c1") for why the two must stay separate.
  const [candidateLevel, setCandidateLevel] = useState(0);
  const [settledLevel, setSettledLevel] = useState(0);
  // Mirrors `maxOverflow` into a ref so `settle` (a stable `useCallback`)
  // always reads the latest value without needing to be in its own
  // dependency array. A `useLayoutEffect`, not `useEffect` (review fix
  // "d3"): a `MutationObserver` callback runs as a microtask right after
  // commit — BEFORE a passive effect gets its turn — so a session
  // switching PR ⇄ local_branch (changing `maxOverflow` and the comments
  // button's own mount in the SAME commit) could otherwise have `settle`
  // read the STALE max. Layout effects run synchronously during commit,
  // ahead of any microtask, so this one is never behind.
  const hasCommentsToggle = info.kind.type === 'pull_request';
  // Buttons not drawn are not in the walk of buttons that move into the "…" menu (a module-level constant would be stable; this is cheap).
  const absentButtons = useMemo<HeaderButtonKey[]>(
    () => [...(canOpenInDevelop ? [] : (['openInDevelop'] as const)), ...(canViewedPatterns ? [] : (['viewedPatterns'] as const))],
    [canOpenInDevelop, canViewedPatterns],
  );
  const maxOverflow = maxOverflowLevel(hasCommentsToggle, hasStack, absentButtons);
  const maxOverflowRef = useRef(maxOverflow);
  useLayoutEffect(() => {
    maxOverflowRef.current = maxOverflow;
  }, [maxOverflow]);

  const settle = useCallback(() => {
    const bar = headerBarRef.current;
    if (!bar || isSettlingRef.current) return;
    isSettlingRef.current = true;
    // Saved before the walk: every walk starts at candidate level 0
    // (showing everything), so a button that's currently focused and
    // isn't part of the FINAL level's hidden set can still lose focus
    // mid-walk the moment some OTHER level in between hides it —
    // `display: none` drops focus to `<body>`/`null` and the browser
    // never restores it on its own once the element is shown again
    // (review fix "c1").
    const focusedBefore = document.activeElement;
    try {
      const finalLevel = settleOverflowLevel(maxOverflowRef.current, (candidate) => {
        flushSync(() => setCandidateLevel(candidate));
        return measureHeaderBarOverflow(bar, repoLabelRef.current);
      });
      flushSync(() => setSettledLevel(finalLevel));
      const focusedAfter = document.activeElement;
      const focusLost = focusedAfter === null || focusedAfter === document.body;
      if (
        focusLost &&
        focusedBefore instanceof HTMLElement &&
        focusedBefore.isConnected &&
        focusedBefore.offsetParent !== null
      ) {
        focusedBefore.focus({ preventScroll: true });
      }
    } finally {
      // Review fix "d4": resyncs the shared `ResizeObserver`'s own
      // watch-list to whatever `.headerBar` actually looks like now,
      // rather than blindly calling `takeRecords()` — which would also
      // silently discard a genuine `MutationObserver` record for a REAL
      // child added during this same walk (a notice, say), never
      // learning about it at all.
      if (resizeObserverRef.current) {
        syncObservedElements(bar, observedElementsRef.current, resizeObserverRef.current);
      }
      isSettlingRef.current = false;
    }
  }, []);

  // Same callback-ref shape `DiffView.tsx` itself uses for `scrollRef`/
  // `contentRef` (`setScrollEl`/`setLastCardEl`): attaches the observers
  // the moment the real element shows up, tears them all down on
  // unmount/detach. Deliberately does NOT call `settle()` synchronously
  // here — this runs as part of React's commit (ref callbacks fire during
  // commit), and `flushSync` cannot be called while React is already
  // rendering/committing something. Instead, `ResizeObserver.observe()`
  // itself always delivers one "initial measurement" callback
  // asynchronously — but still before the next paint — for every
  // newly-observed target, which is what performs the very first settle
  // here (across `.headerBar` itself and every initial child, so it may
  // run a few redundant times on mount; each settles to the same answer
  // and stops, per the component doc above).
  const setHeaderBarEl = useCallback((el: HTMLDivElement | null) => {
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;
    mutationObserverRef.current?.disconnect();
    mutationObserverRef.current = null;
    textObserverRef.current?.disconnect();
    textObserverRef.current = null;
    observedElementsRef.current.clear();
    headerBarRef.current = el;
    setHeaderBarElState(el);
    if (!el) return;

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => settle());
      resizeObserverRef.current = ro;
      syncObservedElements(el, observedElementsRef.current, ro);
    }

    if (typeof MutationObserver !== 'undefined') {
      const mo = new MutationObserver(() => {
        // A child being ADDED or REMOVED needs both: re-sync what the
        // SHARED `ResizeObserver` watches, and an explicit `settle()`
        // call — a pure REMOVAL (a notice disappearing) has no "newly
        // observed element" to generate the natural initial-measurement
        // callback `settle()` would otherwise ride along with.
        if (resizeObserverRef.current) {
          syncObservedElements(el, observedElementsRef.current, resizeObserverRef.current);
        }
        if (textObserverRef.current) watchTextElements(el, textObserverRef.current);
        settle();
      });
      mo.observe(el, { childList: true });
      mutationObserverRef.current = mo;

      // Once the repo label is hidden (level 1+), `.headerRoot`'s width no
      // longer depends on the title's length, so a session/repo switch or a
      // PR title change fires neither the ResizeObserver nor the childList
      // observer above — yet the label might now fit. Text changes inside
      // the marked elements re-settle. Only `characterData`/`childList`,
      // never `attributes` (the walk itself only flips classes, so this
      // cannot loop), and only the marked elements, so frequently changing
      // header text (progress etc.) never triggers a walk. The same change
      // may also fire the ResizeObserver / childList observers, so walks can
      // run back to back; they settle on the same level, which is fine.
      const to = new MutationObserver(() => settle());
      textObserverRef.current = to;
      watchTextElements(el, to);
    }
  }, [settle]);

  // Rendering reads the CANDIDATE level — during a settle walk this is
  // what's actually being measured, and once the walk finishes it equals
  // `settledLevel` anyway, so using it here is correct at every point in
  // time, not just at rest.
  // CANDIDATE-derived: used ONLY for `.hiddenByOverflow` (is a given
  // button shown or hidden RIGHT NOW, mid-walk included — the walk needs
  // this to measure), the repo label's own visibility (`repoLabelHidden`),
  // the Review label's own visibility, and
  // `sessionSwitcherNarrow` (review fix "e1"). Nothing about WHICH button
  // the "…" menu/Settings popover actually concerns itself with should
  // read this — see `settledInfo` below for that half.
  const clampedCandidateLevel = Math.min(candidateLevel, maxOverflow);
  const { repoLabelHidden, movedButtons, reviewLabelHidden, sessionSwitcherNarrow } = overflowLevelInfo(
    clampedCandidateLevel,
    hasCommentsToggle,
    hasStack,
    absentButtons,
  );
  const movedButtonSet = new Set(movedButtons);
  const settingsMovedToMenu = movedButtonSet.has('settings');

  // SETTLED-derived: everything about WHAT IS WHERE reads this half
  // instead (review fix "e1") — the "…" menu's own row list, which anchor
  // Settings' popover uses, the "…" button's pressed/active look, and (a
  // bit further down) whether to auto-close either popover. A walk always
  // passes through intermediate candidate levels (starting at 0) on its
  // way to its answer; if any of this read the candidate half, the SAME
  // walk would transiently empty the "…" menu's row list (unmounting
  // every row, dropping focus) and swap which anchor holds an open
  // Settings popover, even when the settle turns out to change nothing at
  // all. `settledLevel` only changes once, after a genuine settle, so
  // reading it here means none of this ever reacts to the walk itself.
  const clampedSettledLevel = Math.min(settledLevel, maxOverflow);
  const settledInfo = overflowLevelInfo(clampedSettledLevel, hasCommentsToggle, hasStack, absentButtons);
  const settledMovedButtons = settledInfo.movedButtons;
  const settingsMovedToMenuSettled = settledMovedButtons.includes('settings');
  const stackMovedSettled = settledMovedButtons.includes('stack');
  // The popover's anchor flips between the chip and the "…" button as the SETTLED level crosses that threshold (as
  // Settings'): an open one is closed then, rather than left on a button that no longer shows it (a local state, so a
  // render-time adjustment).
  const [prevStackMovedSettled, setPrevStackMovedSettled] = useState(stackMovedSettled);
  if (prevStackMovedSettled !== stackMovedSettled) {
    setPrevStackMovedSettled(stackMovedSettled);
    if (stackOpenId !== null) setStackOpenId(null);
  }

  // Same idea again: Settings' own anchor flips between the gear and the
  // "…" button as the SETTLED level crosses that threshold — closing
  // whichever popover was open avoids it staying mounted anchored to a
  // button that just changed what it even refers to. Unlike every other
  // adjustment here, this one can NOT be a plain render-time `if` any
  // more (review fix "j1", 2026-09-27): `setSettingsOpen` writes to the
  // SHARED store now (so `,`, in `App.tsx`, can reach it — see that
  // state's own doc), and a zustand `set()` notifies every subscriber —
  // including `GlobalShortcuts`, a component OTHER than this one —
  // synchronously. Calling it during THIS component's own render is
  // "updating a different component while rendering this one", which
  // React (rightly) rejects; a `useLayoutEffect` performs the same write
  // once this render has actually committed instead. `prevSettingsMovedToMenuSettledRef`
  // is compared against the CURRENT value, not a one-shot "have I run
  // before" flag (review fix "l1", 2026-09-27): a flag reads as "ran
  // once" under React's own StrictMode double-invoke of effects in dev
  // (mount → effect → cleanup → effect again), which would silently skip
  // the SECOND of those two mounts' worth of "did this genuinely change"
  // bookkeeping — comparing against the last value this effect actually
  // saw stays correct regardless of how many times, or in what order, the
  // effect itself re-runs, so dev (StrictMode) and prod behave the same.
  // On a genuine first mount `prevSettingsMovedToMenuSettledRef.current`
  // already equals `settingsMovedToMenuSettled` (both start from the same
  // initial value), so this still never closes an already-open popover
  // right as it mounts.
  const prevSettingsMovedToMenuSettledRef = useRef(settingsMovedToMenuSettled);
  useLayoutEffect(() => {
    if (prevSettingsMovedToMenuSettledRef.current === settingsMovedToMenuSettled) return;
    prevSettingsMovedToMenuSettledRef.current = settingsMovedToMenuSettled;
    setSettingsOpen(false);
  }, [settingsMovedToMenuSettled, setSettingsOpen]);
  // Review fix n5: `?` is a GLOBAL shortcut (`App.tsx`'s `GlobalShortcuts`)
  // that can fire while this menu is open, with no button press of ours
  // to hang a "close the menu" call off — watching `helpOpen` itself (same
  // render-time-adjustment shape) catches that, as well as the ordinary
  // case of pressing the menu's OWN "Keyboard shortcuts" row (which also
  // closes the menu directly, in `helpMenuItem` below — this is
  // a harmless second close in that case, not the only path). This one
  // stays a plain render-time `if` (unlike the block just above): it only
  // writes `setMoreMenuOpen`, LOCAL state, so there's no other component
  // to violate render-purity for.
  const [prevHelpOpen, setPrevHelpOpen] = useState(helpOpen);
  if (helpOpen !== prevHelpOpen) {
    setPrevHelpOpen(helpOpen);
    if (helpOpen) {
      setMoreMenuOpen(false);
      setStackOpenId(null);
    }
  }
  // Same for the Setup dialog: nothing else opens it while the menu is open today, but the row closes the menu either way.
  const [prevSetupOpen, setPrevSetupOpen] = useState(setupOpen);
  if (setupOpen !== prevSetupOpen) {
    setPrevSetupOpen(setupOpen);
    if (setupOpen) {
      setMoreMenuOpen(false);
      setStackOpenId(null);
    }
  }
  // Review fix "j2": `,` (also `App.tsx`'s `GlobalShortcuts`) can open
  // Settings while this menu is open too — same shape as `helpOpen`
  // just above (local `setMoreMenuOpen` write, so a plain render-time
  // `if` is fine here, unlike `setSettingsOpen` itself).
  const [prevSettingsOpen, setPrevSettingsOpen] = useState(settingsOpen);
  if (settingsOpen !== prevSettingsOpen) {
    setPrevSettingsOpen(settingsOpen);
    if (settingsOpen) {
      setMoreMenuOpen(false);
      setStackOpenId(null);
    }
  }

  // The "…" menu's own row content (docs/design.md §7 "「…」メニュー"), one
  // per `HeaderButtonKey` — `icon` always draws the CURRENT state (same
  // rule the buttons themselves follow, §14); `label` is the action THIS
  // press performs, the same text each button's own `title` already
  // carries below, minus the "(x)" shortcut suffix (that's `shortcut`
  // instead). Built unconditionally (not just for `movedButtons`) — cheap,
  // and keeps this one object the single source of truth
  // `HeaderOverflowMenu` reads from regardless of which subset is
  // actually moved this render.
  const setupMenuItem: OverflowMenuItemContent | undefined = canSetup && onOpenSetupLog ? {
    icon: <TerminalIcon size={14} />,
    label: t('diff.header.setupScript'),
    onSelect: onOpenSetupLog,
    // The dialog takes the focus itself and gives it back to where it was.
    closesMenu: true,
  } : undefined;
  // Setup… and Keyboard shortcuts are the menu's own rows, always there (§7 「「…」メニュー」, §18); shared with `AppMenuButton`.
  const { setup: setupDialogMenuItem, help: helpMenuItem, notifications: notificationsMenuItem } = useAppMenuItems();
  // Issue #773 (docs/design.md §40 「画面」): Viewed patterns… opens the editor, whose `Apply…` does the
  // marking. A header button (✓, right of the comments toggle) that moves into the menu like the rest.
  const openViewedPatterns = () => setViewedPatternsDialog({ kind: 'edit', sessionId });

  // Reads what the move would do: already in the list or an External worktree of its own opens at once (the
  // ones that need no stopping), the others ask in the dialog. A refusal that needs no dialog is a toast.
  // The dialog mounts after the plan's await, when the pressed button has lost the click's focus record (and a
  // disabled button keeps no focus): it gives the focus back to the Develop button, or to "…" once the button has
  // moved into the menu. Read from the DOM when the dialog closes, not from the level at the time it opened.
  const developFallbackFocus = () => {
    const button = developButtonRef.current;
    return button !== null && !button.classList.contains(styles.hiddenByOverflow) ? button : moreButtonRef.current;
  };
  function openPrInDevelop(target: NonNullable<typeof prDevelop>) {
    if (target.action === 'disabled') return;
    const { openSessionInDevelop, requestDevelopFromPr } = useAppStore.getState();
    // No Develop session for the PR's branch: the New worktree dialog opens in Develop on `#<number>` (its own
    // handling of an existing path or session, a fork, a closed PR); the Review session stays as it is.
    if (target.action === 'open') openSessionInDevelop(target.sessionId);
    else requestDevelopFromPr(info.repo_id, target.number);
  }
  async function openInDevelop() {
    // A Review PR session is not moved, nothing is awaited: no pending state.
    if (prDevelop !== null) {
      openPrInDevelop(prDevelop);
      return;
    }
    if (movePending) return;
    setMovePending(true);
    // Everything below is about the session this was pressed for, whichever is shown when the answers come.
    const target = { sessionId, session: info };
    const { pushToast, openSessionInDevelop } = useAppStore.getState();
    try {
      let plan: DevelopMovePlan;
      try {
        plan = await fetchDevelopMovePlan(target.sessionId);
      } catch (err) {
        pushToast(t('develop.move.planFailed', { message: err instanceof Error ? err.message : '' }), 'danger');
        return;
      }
      const quiet = plan.action === 'open' || (plan.action === 'adopt' && target.session.worktree_mode !== 'managed');
      // A refusal of the quiet path: a toast, or the dialog (only the refusal and its button) when it names a session
      // that can be opened. Another session is shown by now: the dialog would be for the wrong one, so a toast.
      const refuse = (refusal: NonNullable<DevelopMovePlan['refusal']>) => {
        const failure = refusalFailure(refusal, '');
        if (refusal.existing_session_id !== undefined && shownSessionIdRef.current === target.sessionId) {
          setMovePlan({ ...target, plan: { ...plan, refusal }, refusalOnly: true });
        } else {
          pushToast(errorMarkText(t, failure.mark), 'danger');
        }
      };
      if (!quiet) {
        setMovePlan({ ...target, plan, refusalOnly: false });
        return;
      }
      if (plan.refusal !== null) {
        refuse(plan.refusal);
        return;
      }
      if (plan.action === 'open') {
        openSessionInDevelop(target.sessionId);
        return;
      }
      try {
        announceMoved(t, await moveToDevelopAsync({ sessionId: target.sessionId }));
      } catch (err) {
        const failure = errorFailure(err, '');
        refuse({
          code: err instanceof ApiError && err.code !== undefined ? err.code : 'error',
          message: err instanceof Error ? err.message : '',
          ...(failure.existingSessionId === undefined ? {} : { existing_session_id: failure.existingSessionId }),
        });
      }
    } finally {
      setMovePending(false);
    }
  }
  // A stack row (docs/design.md §74 「移る（Review）」「選んだあと」): the PR's session when the list has it, else one is made (no
  // confirmation, as R). The popover stays open while that goes on (the pressed row has a spinner, `stackMove`) and the move
  // closes it; the focus goes to where it was opened from (the chip, or "…" once it moved) just before the move, when it
  // was in the popover (a popover closed meanwhile does not take the focus back). After a move the focus is not looked
  // after: the next session's reads can take this bar down with them.
  // WKWebView does not focus a button a click lands on, so the focus can be on `<body>` after a mouse press (the row also
  // focuses itself on a press): it goes back when the popover is still open (`stackOpenRef`: the latest value, this runs
  // after awaits) and the focus is in the popover (a row, a `↗`) or on `<body>`; anywhere else, or after a close, it is left.
  const stackOpenRef = useRef(false);
  useEffect(() => {
    stackOpenRef.current = stackOpen;
  });
  const focusStackAnchor = () => {
    if (!stackOpenRef.current) return;
    const active = document.activeElement;
    const inPopover = active?.closest('[data-stack-line], [data-stack-header]') != null;
    if (!inPopover && active !== null && active !== document.body) return;
    const chipShown = stackAnchorRef.current !== null && !stackAnchorRef.current.classList.contains(styles.hiddenByOverflow);
    (chipShown ? stackChipRef.current : moreButtonRef.current)?.focus({ preventScroll: true });
  };
  function moveToStackEntry(entry: PrStackEntry) {
    void moveToStackEntryInReview({
      sessionId,
      repoId: info.repo_id,
      entry,
      existingId: findPullRequestSession(sessionsForDevelop, info.repo_id, entry.number)?.id,
      beforeOpen: () => {
        focusStackAnchor();
        setStackOpenId(null);
      },
    });
  }
  const stackPopover = (anchorRef: RefObject<HTMLElement | null>, align: 'start' | 'end') =>
    stack !== null && sessionRepo !== undefined ? (
      <StackPopover
        anchorRef={anchorRef}
        align={align}
        stack={stack}
        repo={{ owner: sessionRepo.owner, name: sessionRepo.name }}
        rowAction={(entry) => reviewStackRowAction(entry, stack, info.repo_id, sessionsForDevelop)}
        onSelect={moveToStackEntry}
        busy={creatingSession}
        pending={stackMove === null ? null : { number: stackMove.number, kind: stackMove.kind === 'create' ? 'creating' : 'switching' }}
        refreshFailed={stackQuery.isError}
        onClose={() => setStackOpenId(null)}
      />
    ) : null;
  const overflowMenuItems: Record<HeaderButtonKey, OverflowMenuItemContent> = {
    stack: {
      icon: stackLoading === null ? <span aria-hidden="true">≣</span> : <RunSpinner size={12} />,
      busy: stackLoading !== null,
      label: stack === null ? '' : stackLoading === null ? t('stack.chip', { position: stack.position, size: stack.size }) : t('stack.chipBusy', { label: t('stack.chip', { position: stack.position, size: stack.size }), busy: stackLoading }),
      onSelect: () => setStackOpenId(sessionId),
      closesMenu: true,
    },
    layout: {
      icon: <DiffLayoutIcon size={14} layout={shownLayout} auto={layoutAuto} />,
      label: layoutActionLabel,
      shortcut: 'u',
      onSelect: () => setDiffLayout(otherLayout),
      closesMenu: false,
    },
    eye: {
      icon: <EyeIcon size={14} closed={hideViewed} />,
      label: hideViewed ? t('diff.header.showViewed') : t('diff.header.hideViewed'),
      shortcut: 'h',
      onSelect: () => setHideViewed(!hideViewed),
      disabled: readOnly,
      closesMenu: false,
    },
    comments: {
      icon: <CommentsIcon size={14} hidden={hideComments} />,
      label: hideComments ? t('diff.header.showComments') : t('diff.header.hideComments'),
      shortcut: 'c',
      onSelect: () => setHideComments(!hideComments),
      disabled: readOnly,
      closesMenu: false,
    },
    viewedPatterns: {
      icon: <CheckIcon size={14} />,
      label: t('diff.header.viewedPatterns'),
      disabled: readOnly,
      onSelect: openViewedPatterns,
      closesMenu: true,
      returnFocusOnClose: true,
    },
    openInDevelop: {
      icon: <DevelopModeIcon size={14} />,
      label: t('diff.header.openInDevelop'),
      disabled: movePending || developDisabledTitle !== null,
      onSelect: () => void openInDevelop(),
      closesMenu: true,
      returnFocusOnClose: true,
    },
    settings: {
      icon: <SettingsIcon size={14} />,
      label: t('common.settings'),
      shortcut: ',',
      onSelect: () => setSettingsOpen(true),
      closesMenu: true,
      returnFocusOnClose: true,
    },
  };

  return (
    <div className={styles.headerBar} ref={setHeaderBarEl}>
      {/* docs/design.md §59: the mode toggle, at the left end, left of the session switcher. */}
      <HeaderModeToggle />
      <SessionSwitcher
        scrollElRef={scrollElRef}
        headerBarEl={headerBarEl}
        repoLabelRef={repoLabelRef}
        repoLabelHidden={repoLabelHidden}
        narrow={sessionSwitcherNarrow}
      />
      {/* Issue #1336 (docs/design.md §74): the stacked PR chip, right of the session switcher; the last thing to move into
          "…" (`MOVE_ORDER`). The wrapper (a direct child of the bar, like the gear's) is what the level hides, and what
          the popover is drawn in; it is mounted only with a stack, so its coming and going re-settles the level. */}
      {stack !== null && (
        <div ref={stackAnchorRef} className={movedButtonSet.has('stack') ? `${styles.stackAnchor} ${styles.hiddenByOverflow}` : styles.stackAnchor}>
          <StackChip
            ref={stackChipRef}
            position={stack.position}
            size={stack.size}
            open={stackOpen && !stackMovedSettled}
            loading={stackOpen ? null : stackLoading}
            onClick={() => setStackOpenId(stackOpen ? null : sessionId)}
          />
          {stackOpen && !stackMovedSettled && stackPopover(stackChipRef, 'start')}
        </div>
      )}
      <ViewSwitch view={view} commitCount={commitsQuery.data?.commits.length} onChange={setView} />
      {totalCount > 0 && (
        <span
          className={viewedCount === totalCount ? `${styles.progress} ${styles.progressDone}` : styles.progress}
          title={t('diff.header.viewedTitle', { viewed: viewedCount, total: totalCount })}
        >
          <span className={styles.progressText}>
            {t('diff.header.viewedProgress', { viewed: viewedCount, total: totalCount })}
          </span>
          <span className={styles.progressBar}>
            <span className={styles.progressBarFill} style={{ width: `${(viewedCount / totalCount) * 100}%` }} />
          </span>
        </span>
      )}
      {/* Issue #497 (docs/design.md §34): the chip, right after the progress (2026-10-07, user's
          decision; "✦ N" and "⚠ N" moved to the footer, Issue #743, §38). Never shrunk or moved into "…" (§7 「縮めないもの」): it is not
          a `HeaderButtonKey`, and the chip is `flex-shrink: 0`. Renders nothing
          until there is a value (§34). */}
      <ReviewRequestsChip
        count={reviewRequestCount}
        newCount={reviewRequestNewCount}
        open={reviewRequestsOpen}
        onClick={() => onOpenReviewRequests?.()}
      />
      {info.kind.type === 'pull_request' && (
        <>
          {/* The review-state badge (Issue #80): which review the viewer
              last left on this pull request, immediately left of the
              Review button below. */}
          <ReviewStateIcon state={info.review_state} />
          {/* Review (docs/design.md §16 "レビュー送信"): only for a
              `pull_request` session — a `local_branch` session has
              nothing to submit a review against on GitHub. Its color
              follows the `N/M viewed` progress text right next to it
              (done -> --ok, otherwise --text-muted), the same "you're the
              one thing left unstyled" treatment the mock settled on, so
              the button itself reports how close the session is to done
              without opening anything. */}
          <button
            type="button"
            className={
              totalCount > 0 && viewedCount === totalCount
                ? `${styles.reviewButton} ${styles.reviewButtonDone}`
                : styles.reviewButton
            }
            onClick={() => setReviewOpen(true)}
            disabled={readOnly}
            title={t('common.withKey', { label: t('diff.header.review'), key: 'r' })}
            aria-label={commentCount > 0 ? t('diff.header.reviewPending', { n: commentCount }) : t('diff.header.review')}
          >
            <ReviewIcon size={14} />
            {/* M4 段階 3b: once there are pending comments, their count
                takes the label's place — a plain number right of the
                icon, the same "icon + digits" the FileHeader's per-file
                count uses (a badge inside a labelled button read as two
                things). Follows the button's own muted/green color
                through `currentColor` (docs/design.md §16 "行コメント").
                With none, the "Review" label from stage 2 shows instead
                — UNLESS the header bar has had to shrink all the way to
                `reviewLabelHidden` (Issue #160 stage 1, docs/design.md
                §7 "縮める順番" 3.: the count above is never hidden this
                way, only the plain label; `aria-label` above keeps the
                button namable either way). */}
            {commentCount > 0 ? (
              <span className={styles.reviewCount}>{commentCount}</span>
            ) : (
              // Always mounted (a class hides it, not a conditional
              // render) — same reasoning as every movable button below;
              // see `.hiddenByOverflow`'s own doc.
              <span className={reviewLabelHidden ? styles.hiddenByOverflow : undefined}>{t('diff.header.review')}</span>
            )}
          </button>
          {/* Merge / Merged / Closed (Issue #433, docs/design.md §16 「マージと
              close」): right of Review, the same dialog for all three. Its
              label hides with Review's (`reviewLabelHidden`, §7 「ヘッダー
              バーの幅」); the title and `aria-label` keep it namable. */}
          <MergeButton sessionId={sessionId} state={info.pr_state} labelHidden={reviewLabelHidden} />
        </>
      )}
      {/* Issue #229 (docs/design.md §2 "Unified 表示" "切り替えの UI"):
          the Split/Unified toggle, right of Review and left of Refresh.
          Movable like the eye and the rest (`.hiddenByOverflow`), but LAST to
          move (docs/design.md §7 "縮める順番") — it's the leftmost movable
          button. A fixed `aria-label` "Unified view" with `aria-pressed`
          on while Unified is shown (pressed = Unified); the icon draws the
          current layout and `title` names what a press does (§14). */}
      <IconButton
        frame="outline"
        tone="neutral"
        className={movedButtonSet.has('layout') ? `${styles.headerIcon} ${styles.hiddenByOverflow}` : styles.headerIcon}
        onClick={() => setDiffLayout(otherLayout)}
        pressed={shownLayout === 'unified'}
        stateInIcon
        label={t('diff.header.unifiedView')}
        title={t('common.withKey', { label: layoutActionLabel, key: 'u' })}
      >
        <DiffLayoutIcon size={14} layout={shownLayout} auto={layoutAuto} />
      </IconButton>
      <IconButton
        frame="outline"
        tone="neutral"
        className={refreshAttention ? `${styles.headerIcon} ${styles.refreshButtonAttention}` : styles.headerIcon}
        onClick={onRefresh}
        disabled={refreshPending}
        label={t('diff.header.refresh')}
        title={
          githubSyncAttention
            ? t('diff.header.refresh.githubSyncFailed')
            : newCommitsAttention
              ? newCommitsNoticeTitle(t)
              : connectionAttention
                ? t('diff.header.refresh.liveOff')
                : refreshPending
                  ? t('diff.header.refresh.refreshing')
                  : t('diff.header.refresh')
        }
      >
        <RefreshIcon size={14} className={refreshPending ? styles.refreshSpinning : undefined} />
      </IconButton>
      {/* Issue #160 stage 1 (docs/design.md §7 "並び"/"縮める順番"): the eye
          through the gear below are exactly the "movable" group —
          each stays MOUNTED always, hidden by `.hiddenByOverflow` (a
          class, never a conditional render — see that class's own doc for
          why: a conditional render here used to make the settle walk
          itself delete and recreate these buttons) while it's in the "…"
          menu (`movedButtonSet`, right edge first: gear → Develop
          → Viewed patterns → comments → eye → the layout toggle, which sits left of
          Refresh). Refresh above is never moved (an attention-color
          action, not a plain toggle — see `overflowLevelInfo`'s own doc). */}
      <IconButton
        frame="outline"
        tone="neutral"
        className={movedButtonSet.has('eye') ? `${styles.headerIcon} ${styles.hiddenByOverflow}` : styles.headerIcon}
        onClick={() => setHideViewed(!hideViewed)}
        disabled={readOnly}
        pressed={hideViewed}
        stateInIcon
        label={hideViewed ? t('diff.header.showViewedFiles') : t('diff.header.hideViewedFiles')}
        title={t('common.withKey', { label: hideViewed ? t('diff.header.showViewed') : t('diff.header.hideViewed'), key: 'h' })}
      >
        <EyeIcon size={14} closed={hideViewed} />
      </IconButton>
      {/* M4 段階 3b (docs/design.md §16 "行コメント"): only MOUNTED for a
          `pull_request` session, same gate as Review — a `local_branch`
          session has no comments to hide (and so nothing here for
          `movableButtonKeys(false)` to ever move — see that function's
          own doc). This is a genuine, occasional childList change (a
          session switching kind), not part of the overflow level's own
          churn, so it stays a conditional render — only the LEVEL-driven
          part (`movedButtonSet.has('comments')`) is a class. Hides
          pending-comment CARDS (inline + the tail block) only — the "+",
          the editor, and every count stay regardless. Local, not
          persisted (unlike `hideViewed`) — see `store.ts`'s
          `hideComments` doc. */}
      {info.kind.type === 'pull_request' && (
        <IconButton
          frame="outline"
          tone="neutral"
          className={movedButtonSet.has('comments') ? `${styles.headerIcon} ${styles.hiddenByOverflow}` : styles.headerIcon}
          onClick={() => setHideComments(!hideComments)}
          disabled={readOnly}
          pressed={hideComments}
          stateInIcon
          label={hideComments ? t('diff.header.showComments') : t('diff.header.hideComments')}
          title={t('common.withKey', { label: hideComments ? t('diff.header.showComments') : t('diff.header.hideComments'), key: 'c' })}
        >
          <CommentsIcon size={14} hidden={hideComments} />
        </IconButton>
      )}
      {/* Issue #773 (docs/design.md §40 「画面」): Viewed patterns…, right of the comments toggle
          (not a toggle: it opens the editor). Moves into the "…" menu just before the comments toggle. */}
      {canViewedPatterns && <IconButton
        frame="outline"
        tone="neutral"
        className={movedButtonSet.has('viewedPatterns') ? `${styles.headerIcon} ${styles.hiddenByOverflow}` : styles.headerIcon}
        onClick={openViewedPatterns}
        disabled={readOnly}
        label={t('diff.header.viewedPatterns')}
        title={t('diff.header.viewedPatterns')}
      >
        <CheckIcon size={14} />
      </IconButton>}
      {/* docs/design.md §59 「入口」: Open in Develop, right of Viewed patterns. Not a toggle; disabled
          while the plan is being fetched (`movePending`). Moves into the "…" menu right after the gear. */}
      {canOpenInDevelop && (
      <IconButton
        ref={developButtonRef}
        frame="outline"
        tone="neutral"
        className={movedButtonSet.has('openInDevelop') ? `${styles.headerIcon} ${styles.hiddenByOverflow}` : styles.headerIcon}
        onClick={() => void openInDevelop()}
        disabled={movePending || developDisabledTitle !== null}
        label={t('diff.header.openInDevelop')}
        title={developDisabledTitle ?? t('diff.header.openInDevelop')}
      >
        <DevelopModeIcon size={14} />
      </IconButton>
      )}
      {/* Settings (docs/design.md §7 "テーマ") — the last button of the row,
          right of Open in Develop and left of the "…" (§7 「並び」).
          `.settingsAnchor` is the wrapper `SettingsPopover` (a fixed
          `Popover` placed against the button, §49) is drawn in; the
          button itself is an `IconButton`
          (22, outline, like every other icon button in this bar; §51).
          `.hiddenByOverflow` (CANDIDATE-derived, like every other
          button's own hiding) goes on the WRAPPER, not the button inside
          it (a 2026-09-27 review fix: the wrapper is the actual flex
          child of `.headerBar` — `display: flex` on `.settingsAnchor`
          itself — so putting the class on the button left an empty,
          zero-width wrapper still claiming its own `gap: 12px` on both
          sides, overflowing the bar 12–24px earlier than it needed to).
          WHICH anchor an open popover actually uses is a SETTLED question
          instead (review fix "e1", `settingsMovedToMenuSettled` below) —
          the popover here is gated on `!settingsMovedToMenuSettled` so
          the two never show at once, and neither ever swaps anchors
          mid-walk; since that's also settled (not candidate), a popover
          rendered here is only ever reachable while THIS wrapper is
          genuinely shown (candidate and settled agree at rest — mid-walk
          they can only disagree for a moment nothing is ever painted for,
          same as everywhere else "candidate" is read for rendering). */}
      <div className={settingsMovedToMenu ? `${styles.settingsAnchor} ${styles.hiddenByOverflow}` : styles.settingsAnchor}>
        <IconButton
          ref={settingsButtonRef}
          frame="outline"
          tone="neutral"
          className={styles.headerIcon}
          onClick={() => setSettingsOpen(!settingsOpen)}
          title={t('common.withKey', { label: t('common.settings'), key: ',' })}
          label={t('common.settings')}
          aria-expanded={settingsOpen}
        >
          {/* docs/design.md §14: ticks 60° at a time, clockwise, for as
              long as the popover stays open — driven straight off
              `settingsOpen` (no replay-counter `key`: this loops
              while open rather than playing once on a press). */}
          <SettingsIcon size={14} className={settingsOpen ? styles.settingsGearSpinning : undefined} />
        </IconButton>
        {settingsOpen && !settingsMovedToMenuSettled && (
          <SettingsPopover anchorRef={settingsButtonRef} onClose={() => setSettingsOpen(false)} onOpenRepositorySettings={openRepoSettings} onOpenRemoteAccess={openRemoteAccess} />
        )}
      </div>
      {/* the "…" is always shown (it holds Setup… and Keyboard shortcuts, the menu's own rows, §7), so the
          wrapper no longer takes `.hiddenByOverflow`; the rest of this note is the original
          Issue #160 stage 1 (docs/design.md §7 "縮める順番" 2.): the
          WRAPPER always stays mounted now (same reasoning as every other
          movable button); `.hiddenByOverflow` (CANDIDATE-derived,
          `hasMovedButtons`) goes on the WRAPPER itself, not the "…"
          BUTTON inside it — same reason as the gear's own wrapper just
          above (the wrapper, not the button, is the actual flex child of
          `.headerBar`, so hiding only the button left an empty, zero-width
          wrapper still claiming its own `gap: 12px`, overflowing the bar
          early) — while nothing has had to move yet the bar shows exactly
          today's row, nothing more. An `IconButton` like the rest
          (`MoreIcon`, an SVG icon component like every other header glyph
          — never a text "…"). Its own "pressed" look and what it opens
          both read the SETTLED half instead (review fix "e1",
          `settingsMovedToMenuSettled`, `settledMovedButtons` below) —
          `.settingsAnchor` here plays the SAME role it does for the gear
          above: when Settings has SETTLED into this menu, its own
          popover anchors HERE instead of to the (candidate-hidden) gear
          — and is only ever reachable while THIS wrapper is genuinely
          shown, for the same "candidate and settled agree at rest" reason
          as the gear's own wrapper. */}
      <div className={styles.settingsAnchor}>
        <IconButton
          ref={moreButtonRef}
          frame="outline"
          tone="neutral"
          className={
            moreMenuOpen || (settingsMovedToMenuSettled && settingsOpen) || (stackMovedSettled && stackOpen)
              ? `${styles.headerIcon} ${styles.moreActive}`
              : styles.headerIcon
          }
          onClick={() => {
            // Opening the menu while Settings' own popover is already
            // showing THROUGH this same button (`settingsMovedToMenuSettled`)
            // would otherwise stack both floating panels off one
            // anchor — closing it here first keeps the two mutually
            // exclusive, same as they already are when Settings lives
            // on its own separate gear button. Review fix n1: `next` is
            // computed once, and each setter is called plainly — not
            // from inside the OTHER one's updater function.
            const next = !moreMenuOpen;
            setMoreMenuOpen(next);
            if (next) setStackOpenId(null);
            if (next && settingsMovedToMenuSettled) setSettingsOpen(false);
          }}
          aria-haspopup="menu"
          aria-expanded={moreMenuOpen}
          label={t('diff.header.moreActions')}
        >
          <MoreIcon size={14} />
        </IconButton>
        {moreMenuOpen && (
          <HeaderOverflowMenu
            anchorRef={moreButtonRef}
            // The phone has Review only (docs/design.md §91): no `Open in Develop` row either.
            keys={settledMovedButtons}
            items={overflowMenuItems}
            extraItems={[...(setupMenuItem ? [setupMenuItem] : []), ...(isRemoteMode() ? [notificationsMenuItem] : []), ...(canSetup ? [setupDialogMenuItem] : []), helpMenuItem]}
            onClose={() => setMoreMenuOpen(false)}
          />
        )}
        {stackOpen && stackMovedSettled && stackPopover(moreButtonRef, 'end')}
        {settingsMovedToMenuSettled && settingsOpen && (
          <SettingsPopover anchorRef={moreButtonRef} onClose={() => setSettingsOpen(false)} onOpenRepositorySettings={openRepoSettings} onOpenRemoteAccess={openRemoteAccess} />
        )}
      </div>
      {movePlan !== null && (
        <MoveToDevelopDialog
          session={movePlan.session}
          plan={movePlan.plan}
          refusalOnly={movePlan.refusalOnly}
          onClose={() => setMovePlan(null)}
          fallbackFocus={developFallbackFocus}
        />
      )}
      {repoSettingsOpen && sessionRepo && (
        <RepositorySettingsDialog repo={sessionRepo} onClose={() => setRepoSettingsSessionId(null)} />
      )}
    </div>
  );
}
