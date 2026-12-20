import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from './api/client';
import { pendingRestore } from './lib/diffPosition';
import { useCommits, useFiles, useOpenSession, useRecheckLanguageServers, useMarkReviewRequestsSeenOnClose, refreshReviewRequests, useReviewRequests, useLspUpdatesPolling, useSession, useSessions, useSetFileState, useSetup, useSetupBlocking, useThreads } from './api/queries';
import styles from './App.module.css';
import { AppMenuButton } from './components/AppMenu/AppMenuButton';
import { RemoteAccessHost } from './components/RemoteAccessDialog/RemoteAccessHost';
import { PrParamSheetHost } from './components/NewSessionForm/PrParamSheetHost';
import { PushSheetHost } from './components/PushSheet/PushSheetHost';
import { HeaderModeToggle } from './components/AppModeToggle/HeaderModeToggle';
import { DevelopScreen } from './components/Develop/DevelopScreen';
import { InHeaderSlot } from './components/DiffView/HeaderSlot';
import { DiffView } from './components/DiffView/DiffView';
import { FooterSlotContext } from './components/DiffView/footerSlotContext';
import { HeaderSlotContext } from './components/DiffView/headerSlotContext';
import { LoadingOverlay } from './components/LoadingOverlay/LoadingOverlay';
import { OpenBridge } from './components/OpenBridge/OpenBridge';
import { WhatsNewDialog } from './components/WhatsNewDialog/WhatsNewDialog';
import { CliErrorsDialog } from './components/CliErrorsDialog/CliErrorsDialog';
import { HelpOverlay } from './components/HelpOverlay/HelpOverlay';
import { ApproveCloseDialog } from './components/ApproveCloseDialog/ApproveCloseDialog';
import { PartySnakeHost } from './components/PartySnake/PartySnakeHost';
import { MergeDialog } from './components/MergeDialog/MergeDialog';
import { PrActionDialog } from './components/PrActionDialog/PrActionDialog';
import { ViewedPatternsAutoRun } from './components/ViewedPatterns/ViewedPatternsAutoRun';
import { ViewedPatternsConfirmDialog } from './components/ViewedPatterns/ViewedPatternsConfirmDialog';
import { ViewedPatternsEditDialog } from './components/ViewedPatterns/ViewedPatternsEditDialog';
import { ReviewDialog } from './components/ReviewDialog/ReviewDialog';
import { ReviewRequestsChip } from './components/ReviewRequests/ReviewRequestsChip';
import { ReviewRequestsDialog } from './components/ReviewRequests/ReviewRequestsDialog';
import { RunSuggestionsDialog } from './components/SuggestionsDialog/RunSuggestionsDialog';
import { SearchProvider } from './components/Search/SearchContext';
import { SessionPanelInline } from './components/SessionList/SessionList';
import { SetupDialog } from './components/Setup/SetupDialog';
import { SetupPanel } from './components/Setup/SetupPanel';
import { CheckRunDialog } from './components/Sidebar/CheckRunDialog';
import { ConversationDialog } from './components/Sidebar/ConversationDialog';
import { SidebarPanels } from './components/Sidebar/SidebarPanels';
import { SidebarShell } from './components/Sidebar/SidebarShell';
import { CommitGraph } from './components/CommitGraph/CommitGraph';
import { DiffSourceProvider } from './components/DiffSourceProvider/DiffSourceProvider';
import { SidebarResizer } from './components/SidebarResizer/SidebarResizer';
import { can } from './lib/capabilities';
import { useCan } from './lib/useCan';
import { usePruneSinceViewedVsBase } from './lib/usePruneSinceViewedVsBase';
import { RightPanelSplit } from './components/RightPanel/RightPanelSplit';
import { RightRail } from './components/RightPanel/RightRail';
import { FullFileSplit } from './components/FullFilePane/FullFileSplit';
import { TerminalPanel } from './components/Terminal/TerminalPanel';
import { NarrowList } from './components/NarrowList/NarrowList';
import { ToastStack } from './components/Toast/ToastStack';
import { ClickNote } from './components/ClickNote/ClickNote';
import { openSessionFromReviewRequests, reviewRequestCount, reviewRequestNewCount } from './lib/reviewRequests';
import { setDockBadge } from './lib/tauri';
import { coveredProps, useCoveredFocusGuard } from './lib/useCoveredFocusGuard';
import { stepCommit } from './lib/commitSelection';
import { useReadOnly } from './lib/diffSource';
import { buildDeclNavUnits, nextDecl, prevDecl, sinceViewedUnitsIn, willViewingFlipFileViewed } from './lib/decls';
import { buildFileTree, flattenFiles } from './lib/fileTree';
import { isHiddenByViewed } from './lib/hideViewed';
import { listenMenuEvent, setMenuItemEnabled } from './lib/tauri';
import { isTerminalToggleShortcut, terminalShortcut } from './lib/terminalConnection';
import { runTerminalCommand } from './lib/terminalCommands';
import { isTypingTarget } from './lib/typingTarget';
import { isFrontModal, isModalDialogOpen } from './lib/searchBar';
import { useCopySelectedSide } from './lib/copySide';
import { useClearLineSelectionOnEscape } from './lib/lineSelectionEscape';
import { useReturnFocusWhenSidebarCloses, useSidebarAvailable, useSidebarCardEscape, useSidebarForm, useSidebarLayoutSync } from './lib/sidebarCard';
import { isConversationPanelVisible } from './lib/conversation';
import { adjacentNewThread, sortThreads } from './lib/threadsPanel';
import { useNarrowScreen } from './lib/narrowScreen';
import { useJumpTo } from './lib/useJumpTo';
import { useJumpToThread } from './lib/useJumpToThread';
import { useSelectedCommit } from './lib/useSelectedCommit';
import { useSuggestionRunWatch } from './lib/useSuggestionRunWatch';
import { currentT, useT } from './i18n';
import { isReviewOnly } from './lib/reviewOnly';
import { isDevelopBranchSession } from './lib/sessionMode';
import { closeSession, decideAllSinceViewedVsBase, selectIsNarrow, selectKeysBlockedByDialog, selectDiffCovered, selectMergeLayerOpen, useAppStore } from './store';

/** Minimum interval between held-key j/k/n/p steps — see the handler. */
const NAV_REPEAT_MS = 200;

/**
 * docs/design.md §85: whether the App's keys stand down for an open dialog (`isModalDialogOpen`, read at the keypress).
 * `?` is let through while Help is the front-most dialog (`HelpOverlay` marks its frame `data-help-overlay`), so it can
 * close it; with another dialog over Help it stands down too.
 */
function keysStandDownForDialog(e: KeyboardEvent): boolean {
  return isModalDialogOpen() && !isHelpFront(e);
}

/** Whether `e` is a plain `?` (outside a text field) while Help is the front-most dialog: it closes Help (§85). */
function isHelpFront(e: KeyboardEvent): boolean {
  if (e.key !== '?' || e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return false;
  return isFrontModal(document.querySelector('[data-help-overlay]'));
}

/**
 * `?` (help) and `b` (toggle the sidebar) — always mounted (unlike
 * `KeyboardNav` below, which only exists once a session is selected), so they
 * work from the empty state too: `?` in particular is meant to be
 * discoverable/usable the moment the app loads, before anyone has picked a
 * session yet, and toggling the sidebar just before/after selecting a session
 * shouldn't depend on the timing of that selection.
 */
export function GlobalShortcuts() {
  useClearLineSelectionOnEscape();
  useCopySelectedSide();
  const helpOpen = useAppStore((s) => s.helpOpen);
  const setHelpOpen = useAppStore((s) => s.setHelpOpen);
  // The Setup screen covers both modes' screens (neither `DevelopScreen` nor the header's gear is drawn): `,` stands down, or
  // `settingsOpen` would be left `true` with nobody to close it and the popover would open when Setup goes away.
  const setupBlocking = useSetupBlocking();
  // `b`: docked → the saved open/closed, otherwise the card (store.ts `toggleSidebar`).
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const sidebarAvailable = useSidebarAvailable();
  const hideViewed = useAppStore((s) => s.hideViewed);
  const setHideViewed = useAppStore((s) => s.setHideViewed);
  const hideComments = useAppStore((s) => s.hideComments);
  const setHideComments = useAppStore((s) => s.setHideComments);
  const diffLayout = useAppStore((s) => s.diffLayout);
  const setDiffLayout = useAppStore((s) => s.setDiffLayout);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const reviewOpen = useAppStore((s) => s.reviewOpen);
  const setupOpen = useAppStore((s) => s.setupOpen);
  // docs/design.md §16 "Conversation" "ポップアウト": "while open, global
  // single-key shortcuts must not fire" — checked directly here (not left
  // to `isTypingTarget`/focus alone: the `aria-modal` dialogs are stopped by the §85 guard, and this
  // one has no `aria-modal`, so its flag is read here) since this dialog visually covers the diff itself, and a
  // stray `j`/`h`/`c`/… must not act on what's hidden underneath it.
  // `KeyboardNav` below reads the same flag for the same reason. A check run's detail dialog
  // (§29) covers the diff the same way, so `selectDiffCovered` is true for either.
  const diffCovered = useAppStore(selectDiffCovered);
  // Issue #347: the Suggestions run dialog is a modal over the diff too —
  // the single-key shortcuts stand down while it is open.
  const suggestionRunDialogOpen = useAppStore((s) => s.suggestionRunDialogOpen);
  const keysBlockedByDialog = useAppStore(selectKeysBlockedByDialog);
  // §34: the review-request dialog is modal — the page's keys stand down while it is open.
  const reviewRequestsOpen = useAppStore((s) => s.reviewRequestsOpen);
  // Issue #433: `MergeDialog` is modal too — the page's keys stand down while it is open.
  const mergeOpen = useAppStore(selectMergeLayerOpen);
  // Issue #773: the Viewed-by-pattern dialogs are modal too.
  const viewedPatternsOpen = useAppStore((s) => s.viewedPatternsDialog !== null);
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  // docs/design.md §59: in the Develop mode the Review screens are not there, and the keys that act
  // on the (hidden) selected session — the diff toggles, `g`, `r` — stand down (`,` opens the Develop mode's own settings, §83).
  // Only `?` (Help) and the terminal keys (aimed at the Develop worktree, §59 「ターミナル」) stay.
  const developMode = useAppStore((s) => s.appMode === 'develop');
  const setReviewOpen = useAppStore((s) => s.setReviewOpen);
  const terminalOpen = useAppStore((s) => s.terminalOpen);
  const setTerminalOpen = useAppStore((s) => s.setTerminalOpen);
  const setTerminalNewTabPending = useAppStore((s) => s.setTerminalNewTabPending);
  // docs/design.md §59 「ターミナル」: the Develop mode's terminal has its own flag, and `DevelopScreen`
  // tells which session it can be aimed at (null: none open) and whether one of its dialogs is open.
  const developTerminalOpen = useAppStore((s) => s.developTerminalOpen);
  const setDevelopTerminalOpen = useAppStore((s) => s.setDevelopTerminalOpen);
  const developTerminalSession = useAppStore((s) => s.developTerminalSession);
  const developDialogOpen = useAppStore((s) => s.developDialogOpen);
  const developDiffOpen = useAppStore((s) => s.developDiffOpen);
  // docs/design.md §68: `b` opens and closes the Develop screen's right panel (when the worktree has a pull request, or its changes show: §69).
  const developPanelAvailable = useAppStore((s) => s.developPanelAvailable);
  const toggleDevelopPanelOpen = useAppStore((s) => s.toggleDevelopPanelOpen);
  // docs/design.md §28: `g` switches Changes / Commits; in Commits the review
  // keys (`h` `c` `r`, and `v` `s` in `KeyboardNav`) do nothing.
  const view = useAppStore((s) => s.view);
  const setView = useAppStore((s) => s.setView);
  // `r` (docs/design.md §16 "レビュー送信") only opens `ReviewDialog` for a
  // `pull_request` session — a no-op for `local_branch` (nothing to
  // review-submit there) and while no session is selected at all. This
  // query is already cached (`DiffView`/`ReviewDialog` themselves read the
  // same key), so this adds no extra network traffic.
  const sessionQuery = useSession(selectedSessionId ?? undefined);
  const isPullRequest = sessionQuery.data?.kind.type === 'pull_request';
  // Same `sessionQuery.data` `,` (review fix "l2") needs to gate on: a
  // selected session whose data hasn't arrived yet still renders
  // `DiffView`'s own "Loading session…" branch, not `HeaderBar` — so
  // there's nothing there yet for `,` to open a popover against, the same
  // reason `isPullRequest` above only ever means anything once this is
  // true too.
  const sessionLoaded = sessionQuery.data !== undefined;

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // docs/design.md §85: no key below acts while a dialog (`aria-modal` in the DOM, whatever holds its open state) is open —
      // the terminal keys too, typing target or not. The one exception: `?` while Help is the front-most dialog closes it
      // (handled here, whatever else is open under Help, e.g. the what's-new dialog; the `?` branches below only open it).
      if (keysStandDownForDialog(e)) return;
      if (isHelpFront(e)) {
        e.preventDefault();
        setHelpOpen(false);
        return;
      }
      if (developMode && e.key === '?') {
        if (!(isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey || suggestionRunDialogOpen || keysBlockedByDialog || reviewRequestsOpen || mergeOpen || viewedPatternsOpen)) {
          e.preventDefault();
          setHelpOpen(true);
        }
        return;
      }
      // docs/design.md §27 "画面": Ctrl+` opens/closes the terminal panel, from
      // anywhere — typing targets included (the terminal's own textarea is
      // one; `TerminalView` lets the keystroke through to here). Needs a
      // session (the shell is the session's) and no modal over the page.
      // §59 「ターミナル」: in the Develop mode the same keys aim at the worktree the chat shows, with
      // the Develop mode's own flag; its New worktree / delete dialogs stop it too (Setup opened from Help is drawn in either mode).
      const terminalSessionId = developMode ? developTerminalSession : selectedSessionId;
      const terminalIsOpen = developMode ? developTerminalOpen : terminalOpen;
      const openTerminal = developMode ? setDevelopTerminalOpen : setTerminalOpen;
      // From outside there is no terminal (§94, §98): its keys do nothing (the Develop mode's own key of the table in Develop).
      const terminalBlocked = () =>
        !can(developMode ? 'developTerminal' : 'terminal', useAppStore.getState()) ||
        terminalSessionId === null ||
        helpOpen ||
        reviewOpen ||
        setupOpen ||
        (developMode && developDialogOpen) ||
        // Not `diffCovered`: those pop-outs cover the diff area only.
        suggestionRunDialogOpen ||
        keysBlockedByDialog ||
        reviewRequestsOpen ||
        mergeOpen ||
        viewedPatternsOpen;
      if (isTerminalToggleShortcut(e)) {
        if (terminalBlocked()) return;
        e.preventDefault();
        openTerminal(!terminalIsOpen);
        return;
      }
      // §27 「タブと分割」「キー」: new tab / split / focus / tab switch, from the terminal too. The
      // panel owns the layout, so it runs them (`terminalCommands`); a closed panel only opens
      // for the new tab.
      const terminalCommand = terminalShortcut(e);
      if (terminalCommand !== null) {
        if (terminalBlocked()) return;
        if (!terminalIsOpen) {
          if (terminalCommand !== 'new-tab') return;
          e.preventDefault();
          if (!e.repeat) {
            setTerminalNewTabPending(terminalSessionId);
            openTerminal(true);
          }
          return;
        }
        e.preventDefault();
        // A held key repeats only the focus moves (it would pile panes and tabs up, or spin the tabs).
        if (!e.repeat || terminalCommand === 'focus-prev' || terminalCommand === 'focus-next') runTerminalCommand(terminalCommand);
        return;
      }
      // `b` in the Develop mode (§68): the right panel; the dialogs and Help stand down, as for the terminal keys (§59).
      if (developMode && e.key === 'b') {
        const blocked =
          isTypingTarget(e.target) ||
          e.metaKey ||
          e.ctrlKey ||
          e.altKey ||
          helpOpen ||
          reviewOpen ||
          setupOpen ||
          developDialogOpen ||
          diffCovered ||
          suggestionRunDialogOpen ||
          keysBlockedByDialog ||
          reviewRequestsOpen ||
          mergeOpen ||
          viewedPatternsOpen;
        if (!blocked && developPanelAvailable) {
          e.preventDefault();
          toggleDevelopPanelOpen();
        }
        return;
      }
      // `,` in the Develop mode (§83): the settings popover, as in Review. The dialogs and Help stand down, like the keys above;
      // so do the dialogs that are in no store flag (the guard at the top of this handler: `aria-modal`, §85).
      if (developMode && e.key === ',') {
        // The gear is not drawn from outside (§98): the key must not raise `settingsOpen` with nothing to show it.
        if (!can('developSettings', useAppStore.getState())) return;
        if (
          !(
            setupBlocking ||
            isTypingTarget(e.target) ||
            e.metaKey ||
            e.ctrlKey ||
            e.altKey ||
            helpOpen ||
            reviewOpen ||
            setupOpen ||
            developDialogOpen ||
            diffCovered ||
            suggestionRunDialogOpen ||
            keysBlockedByDialog ||
            reviewRequestsOpen ||
            mergeOpen ||
            viewedPatternsOpen
          )
        ) {
          e.preventDefault();
          setSettingsOpen(!settingsOpen);
        }
        return;
      }
      // Only `?` and `,` (above), `b` and the terminal keys stay in the Develop mode, and while its changes show (§69 「キー」) `u`
      // (Split / Unified: a read-only view setting; the review keys stay off). `developTerminalSession` is set exactly
      // when a worktree is open, i.e. when the changes can be on screen.
      if (developMode) {
        const changesShown = developDiffOpen && developTerminalSession !== null;
        if (
          !changesShown ||
          e.key !== 'u' ||
          isTypingTarget(e.target) ||
          e.metaKey ||
          e.ctrlKey ||
          e.altKey ||
          helpOpen ||
          reviewOpen ||
          setupOpen ||
          developDialogOpen ||
          diffCovered ||
          suggestionRunDialogOpen ||
          keysBlockedByDialog ||
          reviewRequestsOpen ||
          mergeOpen ||
          viewedPatternsOpen
        )
          return;
        e.preventDefault();
        if (!e.repeat) setDiffLayout(diffLayout === 'split' ? 'unified' : 'split');
        return;
      }
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey || diffCovered || suggestionRunDialogOpen || keysBlockedByDialog || reviewRequestsOpen || mergeOpen || viewedPatternsOpen) return;
      if (view === 'commits' && (e.key === 'h' || e.key === 'c' || e.key === 'r')) return;
      // The narrow screen (§92) has no Commits, no Split / Unified and no settings popover: `g`, `u` and `,` do nothing there, so
      // they cannot flip a saved value nobody sees, strand `settingsOpen`, or go to Commits and back. `u` is a drawing matter
      // (Unified is fixed there); `g` and `,` follow the entries they open.
      const keyState = useAppStore.getState();
      if (e.key === 'u' && selectIsNarrow(keyState)) return;
      if (e.key === 'g' && !can('commitsView', keyState)) return;
      if (e.key === ',' && !can('settingsPopover', keyState)) return;
      if (e.key === 'g' && sessionLoaded && !helpOpen && !reviewOpen && !setupOpen) {
        e.preventDefault();
        if (!e.repeat) setView(view === 'commits' ? 'changes' : 'commits');
      } else if (e.key === '?') {
        e.preventDefault();
        setHelpOpen(true);
      } else if (e.key === 'b') {
        e.preventDefault();
        // No sidebar on the home / Setup screens: nothing to open, and the saved state stays.
        if (sidebarAvailable) toggleSidebar();
      } else if (e.key === 'h') {
        e.preventDefault();
        setHideViewed(!hideViewed);
      } else if (e.key === 'c') {
        e.preventDefault();
        setHideComments(!hideComments);
      } else if (e.key === 'u') {
        // Issue #229: Split ⇄ Unified — same path as the header toggle
        // (`setDiffLayout` also resets the view state — see its doc — and does nothing while a
        // column resizer is dragged, Issue #992). A held key's repeats are ignored, like
        // `v`/`s`: each switch resets state and sends fold PUTs.
        e.preventDefault();
        if (e.repeat) return;
        setDiffLayout(diffLayout === 'split' ? 'unified' : 'split');
      } else if (e.key === ',' && sessionLoaded && !setupBlocking && !helpOpen && !reviewOpen && !setupOpen) {
        // The conventional "open settings" key (cf. ⌘, on macOS) — same
        // single-key style as h/c, toggling `HeaderBar.tsx`'s own
        // Settings popover (it decides which button anchors it). See
        // `store.ts`'s `settingsOpen` doc for why this lives there instead
        // of `HeaderBar`-local state. Two guards h/c don't need: gated
        // on a session actually having LOADED (review fix "k1", then
        // "l2" — a selected-but-still-loading session renders no
        // `HeaderBar` yet either) — with neither, there's no `HeaderBar`
        // mounted to show the popover at all, so a press here would just
        // leave `settingsOpen` stranded `true` for whichever session's
        // `HeaderBar` mounts next (`HeaderBar`'s own unmount effect is the
        // other half of that fix) — and ignored while help/review/Setup
        // are open (review fix "k2"), so this
        // never pops a popover open hidden behind one of those modals.
        e.preventDefault();
        setSettingsOpen(!settingsOpen);
      } else if (e.key === 'r' && isPullRequest) {
        e.preventDefault();
        setReviewOpen(true);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    developMode,
    setupBlocking,
    helpOpen,
    setHelpOpen,
    toggleSidebar,
    sidebarAvailable,
    hideViewed,
    setHideViewed,
    hideComments,
    setHideComments,
    diffLayout,
    setDiffLayout,
    settingsOpen,
    setSettingsOpen,
    reviewOpen,
    setupOpen,
    diffCovered,
    suggestionRunDialogOpen,
    keysBlockedByDialog,
    reviewRequestsOpen,
    mergeOpen,
    viewedPatternsOpen,
    sessionLoaded,
    isPullRequest,
    setReviewOpen,
    selectedSessionId,
    terminalOpen,
    setTerminalOpen,
    setTerminalNewTabPending,
    developTerminalOpen,
    setDevelopTerminalOpen,
    developTerminalSession,
    developDialogOpen,
    developDiffOpen,
    developPanelAvailable,
    toggleDevelopPanelOpen,
    view,
    setView,
  ]);

  return null;
}

/** j (next file) / k (previous file) / n (next declaration) / p (previous
 * declaration) / v (toggle Viewed on whatever the cursor is on: the
 * selected declaration, or the file when none is selected) — needs a
 * selected session's file list, so unlike `GlobalShortcuts` this only
 * mounts once one exists (see `App`'s render below). */
/** `positionKey`: the Develop Changes' place (§103), which a restore in progress is told by (`pendingRestore`). */
export function KeyboardNav({ sessionId, positionKey }: { sessionId: number; positionKey?: string }) {
  const filesQuery = useFiles(sessionId);
  const readOnly = useReadOnly();
  usePruneSinceViewedVsBase(sessionId, filesQuery.data, readOnly);
  // Destructured to `mutate` itself (a stable function reference from
  // TanStack Query) rather than depending on the whole mutation object
  // below, which gets a new identity every render and would otherwise
  // re-subscribe the keydown listener on every render for no reason.
  const { mutate: setFileState } = useSetFileState(sessionId);
  const hideViewed = useAppStore((s) => s.hideViewed);
  // docs/design.md §16 "Conversation" "ポップアウト" — see `GlobalShortcuts`'s
  // own comment on this same flag for why it's checked explicitly here too.
  const diffCovered = useAppStore(selectDiffCovered);
  const suggestionRunDialogOpen = useAppStore((s) => s.suggestionRunDialogOpen);
  const keysBlockedByDialog = useAppStore(selectKeysBlockedByDialog);
  // §34: the review-request dialog is modal — the page's keys stand down while it is open.
  const reviewRequestsOpen = useAppStore((s) => s.reviewRequestsOpen);
  // Issue #433: `MergeDialog` is modal too — the page's keys stand down while it is open.
  const mergeOpen = useAppStore(selectMergeLayerOpen);
  // Issue #773: the Viewed-by-pattern dialogs are modal too.
  const viewedPatternsOpen = useAppStore((s) => s.viewedPatternsDialog !== null);
  // The Develop screen's own dialogs (New worktree, delete, ...) are modal over the changes' keys too (§69).
  const developDialogOpen = useAppStore((s) => s.developDialogOpen);
  const selectedPath = useAppStore((s) => s.selection.path);
  const selectedDecl = useAppStore((s) => s.selection.decl);
  const selectPath = useAppStore((s) => s.selectPath);
  const selectDecl = useAppStore((s) => s.selectDecl);
  const focusUnit = useAppStore((s) => s.focusUnit);
  const requestFilesFilterFocus = useAppStore((s) => s.requestFilesFilterFocus);
  // M3 段階 4: `[`/`]` walk the jump history — see `lib/history.ts`. No
  // modifier keys, same as j/k/n/p/v (`isTypingTarget` still applies).
  // `useJumpTo`, not the store's raw `historyBack`/`historyForward`, so
  // the target is revealed (unhidden/expanded) before landing on it.
  const { historyBack, historyForward } = useJumpTo(sessionId);
  // Issue #807 (docs/design.md §16 "Threads 区画と New の印" "キー"): `t` / `Shift+T`. Only a pull
  // request session has threads (`useThreads` stays off for `local_branch`), and Commits has none.
  const session = useSession(sessionId).data;
  const isPullRequest = session !== undefined && isConversationPanelVisible(session.kind);
  const threadsInfo = useThreads(sessionId, isPullRequest && !readOnly).data;
  const jumpToThread = useJumpToThread(sessionId);
  const pushToast = useAppStore((s) => s.pushToast);
  const lastNavRef = useRef(0);
  // Issue #113 s2 (docs/design.md §6 "キー `s`"): every `since_viewed` unit
  // in the SESSION, regardless of scroll/mount position or `hideViewed` —
  // `s` toggles them all together, so it needs the full list up front, not
  // just whatever `SplitDiff.tsx` currently has mounted.
  const sinceViewedVsBase = useAppStore((s) => s.sinceViewedVsBase);
  const setAllSinceViewedVsBase = useAppStore((s) => s.setAllSinceViewedVsBase);

  const flatFiles = useMemo(
    () => flattenFiles(buildFileTree(filesQuery.data ?? [])),
    [filesQuery.data],
  );
  // What j/k/v actually walk/act on: `flatFiles` minus whatever
  // `hideViewed` currently hides (M3's hide-viewed toggle) — see
  // `lib/hideViewed.ts`. A hidden file has no card/row on screen at all,
  // so the cursor must never land on one.
  const visibleFlatFiles = useMemo(
    () => flatFiles.filter((f) => !isHiddenByViewed(f.entry, hideViewed)),
    [flatFiles, hideViewed],
  );
  // Same (tree) order as `flatFiles`, expanded into one stop per
  // declaration (or one stop for the whole file, if it has none) — see
  // `decls.ts`'s `buildDeclNavUnits`. Takes the UNfiltered `flatFiles`
  // (`buildDeclNavUnits` does its own `hideViewed` filtering per file/decl,
  // same rule as `visibleFlatFiles` above).
  const declUnits = useMemo(
    () => buildDeclNavUnits(flatFiles.map((f) => f.entry), hideViewed),
    [flatFiles, hideViewed],
  );
  // The same order with `hideViewed` off — used only below, to find a
  // now-hidden cursor's place among its neighbours (a hidden target is by
  // definition missing from `declUnits` itself, so that's not something
  // `declUnits` alone can answer).
  const fullDeclUnits = useMemo(() => buildDeclNavUnits(flatFiles.map((f) => f.entry)), [flatFiles]);

  // Turning `hideViewed` on (or a Viewed toggle making the current cursor
  // hidden while it was already on) must not leave the cursor pointing at
  // something no longer on screen: whenever the selection turns out to be
  // hidden, step it to the next visible target in nav order, falling back
  // to the previous one, then to no selection at all. Checked directly
  // against the entry data (`isHiddenByViewed`), not against `declUnits`
  // membership — an `unchanged` declaration selected by clicking its code
  // is *never* a `declUnits` member either (nav skips those regardless of
  // `hideViewed`; see `buildDeclNavUnits`), so membership alone can't tell
  // "hidden" apart from "just not a nav stop". The rule this actually
  // needs — an `unchanged` declaration is never hidden — is enforced in
  // exactly one place, `isHiddenByViewed` itself (`lib/hideViewed.ts`): it
  // checks `status` before anything else, so `declEntry` (a real
  // `DeclEntry`, `status` included) is passed straight through here
  // without this effect needing its own copy of that check. The server
  // marks every declaration in a Go file `viewed` — `unchanged` ones
  // included — as a side effect of ticking the file's own checkbox, so
  // without that guard an `unchanged` unit selected here could read as
  // "hidden" too and get bounced off for no reason.
  useEffect(() => {
    if (selectedPath === null) return;
    const fileEntry = flatFiles.find((f) => f.path === selectedPath)?.entry;
    if (!fileEntry) return;
    const declEntry = selectedDecl !== null ? fileEntry.decls?.find((d) => d.key === selectedDecl) : undefined;
    const hidden =
      isHiddenByViewed(fileEntry, hideViewed) ||
      (declEntry !== undefined && isHiddenByViewed(declEntry, hideViewed));
    if (!hidden) return;

    const isStillVisible = (u: { path: string; key: string | null }) =>
      declUnits.some((v) => v.path === u.path && v.key === u.key);
    const idx = fullDeclUnits.findIndex((u) => u.path === selectedPath && u.key === selectedDecl);
    const forward = idx === -1 ? undefined : fullDeclUnits.slice(idx + 1).find(isStillVisible);
    const backward =
      forward || idx === -1 ? undefined : [...fullDeclUnits.slice(0, idx)].reverse().find(isStillVisible);
    const target = forward ?? backward;
    if (!target) {
      selectPath(null);
    } else if (target.path === selectedPath) {
      // The new target is a declaration within the SAME file the cursor
      // was already on — that file's card is (as far as this effect can
      // tell) already what's on screen, so this is `focusUnit`
      // (`scroll: false`), not `selectPath`/`selectDecl`: a visibility
      // toggle repainting the tree/diff shouldn't also jump the viewport
      // out from under the reader, the same reasoning `focusUnit` already
      // exists for (clicking code the reader is already looking at).
      focusUnit(target.path, target.key);
    } else {
      // The target is in a DIFFERENT file — `focusUnit` can't express
      // this usefully: that file's card may not be anywhere near the
      // current scroll position at all (it might not even be mounted yet
      // if it's far down the list), so landing the cursor there without
      // scrolling would leave it pointing at something genuinely off
      // screen, not just "not yet re-centered". Keep the scrolling
      // variant for this case only.
      if (target.key === null) selectPath(target.path);
      else selectDecl(target.path, target.key);
    }
  }, [hideViewed, flatFiles, declUnits, fullDeclUnits, selectedPath, selectedDecl, selectPath, selectDecl, focusUnit]);

  // docs/design.md §28: a different commit starts at the top of its own
  // files — once they load, the first one is selected (the selection was
  // cleared by `selectCommit` / `setView`).
  // A file that has left the diff (a Develop snapshot made again, §69 「取り直し」) sends the cursor to the first one.
  useEffect(() => {
    if (!readOnly || flatFiles.length === 0) return;
    if (selectedPath !== null && flatFiles.some((f) => f.path === selectedPath)) return;
    // A place is about to be put back (§103, §70): the cursor goes to its file without scrolling, so the restore is not pulled to a
    // file's top. Otherwise (the file has left the diff, §69 「取り直し」) to the first file.
    const restoring = positionKey === undefined ? undefined : pendingRestore(positionKey);
    if (restoring !== undefined && flatFiles.some((f) => f.path === restoring)) focusUnit(restoring, null);
    else selectPath(flatFiles[0].path);
  }, [readOnly, selectedPath, flatFiles, selectPath, focusUnit, positionKey]);

  useEffect(() => {
    // TODO(m2): "current file" for j/k/v is the last-clicked/navigated
    // path, not necessarily what's actually scrolled into view — a
    // viewport-based notion of "current file" (e.g. whichever section's
    // header is nearest the top of the pane) would track manual scrolling
    // too, not just keyboard navigation.
    function onKeyDown(e: KeyboardEvent) {
      // §85: a dialog in no store flag (`aria-modal` in the DOM) stops these keys too.
      if (isModalDialogOpen() || isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey || diffCovered || suggestionRunDialogOpen || keysBlockedByDialog || reviewRequestsOpen || mergeOpen || viewedPatternsOpen || developDialogOpen) return;
      // docs/design.md §13「ファイル名の絞り込み」: `/` shows the Files panel (opening the sidebar, or the Develop screen's right
      // panel) and puts the cursor in its filter box. It lives here, with `j`/`k`, because this is mounted exactly where a file tree
      // is (Review, Commits, the Develop screen's changes; not its `Files` range, which has its own box, §103). The box may not be drawn
      // yet (the sidebar closed, another panel open), so the store keeps the request until `FileTree` takes it. The narrow screen (§92)
      // has no sidebar to open: the key does nothing there.
      if (e.key === '/') {
        if (selectIsNarrow(useAppStore.getState())) return;
        e.preventDefault();
        if (!e.repeat) requestFilesFilterFocus();
        return;
      }
      if (flatFiles.length === 0) return;

      // Held-key auto-repeat (~30×/s) for any of the navigation keys is
      // throttled to one step per `NAV_REPEAT_MS`: every step scrolls (and
      // for n/p runs a multi-frame landing correction, possibly after
      // expanding a collapsed file), and steps arriving faster than one
      // can settle pile up renders until the page stalls. `[`/`]` (M3 段階
      // 4's jump history) are held to the same throttle for the same
      // reason — each step also scrolls/reveals.
      const isNav =
        e.key === 'j' || e.key === 'k' || e.key === 'n' || e.key === 'p' || e.key === '[' || e.key === ']';
      if (isNav) {
        const now = performance.now();
        if (e.repeat && now - lastNavRef.current < NAV_REPEAT_MS) return;
        lastNavRef.current = now;
      }
      // `v` gets no auto-repeat step at all (unlike the nav keys above,
      // which still get one every `NAV_REPEAT_MS`): holding it down would
      // otherwise toggle Viewed repeatedly, and once the first repeat flips
      // a file's Viewed and moves the cursor onto that file (§7 below), the
      // very next repeat would read as a SECOND, distinct `v` on the file
      // itself and un-view it again. A deliberate second press (released
      // and pressed again) still does that — it's a real `v` on whatever
      // the cursor now is, same as always.
      // docs/design.md §28: Viewed and since-viewed are not on a commit's diff.
      if (readOnly && (e.key === 'v' || e.key === 's')) return;
      if (e.key === 'v' && e.repeat) return;
      // Review a5: same "no auto-repeat" reasoning as `v` just above — a
      // held `s` would otherwise flip every `since_viewed` unit back and
      // forth on every repeat tick instead of doing one deliberate switch.
      if (e.key === 's' && e.repeat) return;
      // `t` / `T` jump asynchronously (the diff is read first): a held key would pile jumps up and
      // let an earlier one land after a later one.
      if ((e.key === 't' || e.key === 'T') && e.repeat) return;

      if ((e.key === 't' && !e.shiftKey) || e.key === 'T') {
        const { helpOpen, reviewOpen, setupOpen } = useAppStore.getState();
        if (readOnly || !isPullRequest || helpOpen || reviewOpen || setupOpen) return;
        e.preventDefault();
        if (!threadsInfo) return;
        const boundary = threadsInfo.last_review_at;
        const sorted = sortThreads(threadsInfo.threads, flatFiles.map((f) => f.path));
        const target = adjacentNewThread(sorted, boundary, useAppStore.getState().lastThreadId, e.key === 't' ? 1 : -1);
        if (target) void jumpToThread(target, boundary);
        else pushToast(currentT()(boundary === null ? 'app.noReviewYet' : 'app.noNewReplies'));
      } else if (e.key === '[') {
        e.preventDefault();
        historyBack();
      } else if (e.key === ']') {
        e.preventDefault();
        historyForward();
      } else if (e.key === 'j' || e.key === 'k') {
        if (visibleFlatFiles.length === 0) return;
        e.preventDefault();
        const currentIndex = visibleFlatFiles.findIndex((f) => f.path === selectedPath);
        const nextIndex =
          currentIndex === -1
            ? 0
            : e.key === 'j'
              ? Math.min(currentIndex + 1, visibleFlatFiles.length - 1)
              : Math.max(currentIndex - 1, 0);
        selectPath(visibleFlatFiles[nextIndex].path);
      } else if (e.key === 'n' || e.key === 'p') {
        if (declUnits.length === 0) return;
        e.preventDefault();
        const current = selectedPath ? { path: selectedPath, key: selectedDecl } : null;
        const target = e.key === 'n' ? nextDecl(declUnits, current) : prevDecl(declUnits, current);
        if (!target) return;
        // Expand the target's file first if it's currently collapsed (a
        // Viewed file, most likely) — same as a FileTree declaration click
        // (FileTree.tsx's `onClickDecl`): without this, `SplitDiff`'s own
        // scroll-to-declaration effect has no mounted virtualizer for that
        // file to scroll within at all yet.
        if (target.key === null) {
          // A file stop: same as j/k landing on it (no expansion — a
          // collapsed, Viewed file stays collapsed until asked).
          selectPath(target.path);
          return;
        }
        const targetFile = flatFiles.find((f) => f.path === target.path);
        if (targetFile?.entry.collapsed) {
          setFileState({ path: target.path, patch: { collapsed: false } });
        }
        selectDecl(target.path, target.key);
      } else if (e.key === 'v') {
        // `v` toggles Viewed on whatever the cursor is on: the selected
        // declaration when one is selected (`selection.decl`), else the
        // file. Since n/p stop at each file before its declarations, the
        // file itself is always reachable as a cursor position, so there's
        // no separate whole-file key any more.
        const current = flatFiles.find((f) => f.path === selectedPath) ?? visibleFlatFiles[0];
        if (!current) return;
        e.preventDefault();
        if (selectedDecl !== null && current.path === selectedPath) {
          const decl = current.entry.decls?.find((d) => d.key === selectedDecl);
          // `unchanged` units are out of Viewed's scope entirely
          // (docs/design.md §6 "unchanged の宣言は確認対象外") — `v` is a
          // no-op on one, same as `DeclControls` showing no checkbox for it
          // at all.
          if (decl && decl.status !== 'unchanged') {
            const viewed = !decl.viewed;
            setFileState({
              path: current.path,
              patch: viewed
                ? { decl: decl.key, viewed: true, collapsed: true }
                : { decl: decl.key, viewed: false, collapsed: false },
            });
            // A toggle that also flips the FILE's own Viewed moves the
            // cursor there instead of leaving it on the declaration — see
            // `willViewingFlipFileViewed`'s own doc and docs/design.md §7
            // "Viewed と折りたたみの連動". Unlike the mouse entry points
            // (FileDiffSection, `focusUnit`, no scroll; Issue #759) this
            // scrolls (`selectPath`): with the keyboard the cursor is the
            // target of the NEXT key, so leaving it off screen would let the
            // next `v` un-view a file the user can't see.
            if (viewed && willViewingFlipFileViewed(current.entry, decl.key)) {
              selectPath(current.path);
            }
          }
          return;
        }
        const viewed = !current.entry.viewed;
        // Mirrors FileDiffSection's Viewed checkbox: viewed and collapsed
        // are kept paired, so toggling Viewed here also
        // expands/collapses the section instead of leaving `collapsed`
        // stuck true after un-viewing.
        setFileState({
          path: current.path,
          patch: viewed ? { viewed: true, collapsed: true } : { viewed: false, collapsed: false },
        });
        // Re-selects even when `current` was already the selection —
        // `selectPath` still bumps `selection.nonce`, which is what gets
        // the file's header back in view once folding it slides everything
        // after it up in place (docs/design.md §7). `current` can also be a
        // fallback (no cursor at all yet), so this can't just assume the
        // selection already points here.
        if (viewed) selectPath(current.path);
      } else if (e.key === 's') {
        // docs/design.md §6 "キー `s`": every `since_viewed` unit toggled
        // together, `from viewed` <-> `from base` — `from viewed` (unmarking every
        // unit's `from base` override) if even ONE is currently `from base`,
        // else `from base` for all of them.
        const units = sinceViewedUnitsIn(flatFiles.map((f) => f.entry));
        if (units.length === 0) return;
        e.preventDefault();
        setAllSinceViewedVsBase(units, decideAllSinceViewedVsBase(units, sinceViewedVsBase));
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    flatFiles,
    visibleFlatFiles,
    declUnits,
    diffCovered,
    suggestionRunDialogOpen,
    keysBlockedByDialog,
    reviewRequestsOpen,
    mergeOpen,
    viewedPatternsOpen,
    developDialogOpen,
    requestFilesFilterFocus,
    selectedPath,
    selectedDecl,
    selectPath,
    selectDecl,
    setFileState,
    historyBack,
    historyForward,
    isPullRequest,
    threadsInfo,
    jumpToThread,
    pushToast,
    sinceViewedVsBase,
    setAllSinceViewedVsBase,
    readOnly,
  ]);

  return null;
}

/** `Shift+J` / `Shift+K` (docs/design.md §28 "画面"): the older / newer
 * commit in Commits. Mounted only while Commits is showing. (↑ ↓ while the
 * graph has focus are the graph's own.) */
export function CommitKeys({ sessionId }: { sessionId: number }) {
  const commitsQuery = useCommits(sessionId);
  const selected = useSelectedCommit(sessionId, true);
  const selectCommit = useAppStore((s) => s.selectCommit);
  const diffCovered = useAppStore(selectDiffCovered);
  const suggestionRunDialogOpen = useAppStore((s) => s.suggestionRunDialogOpen);
  const keysBlockedByDialog = useAppStore(selectKeysBlockedByDialog);
  // §34: the review-request dialog is modal — the page's keys stand down while it is open.
  const reviewRequestsOpen = useAppStore((s) => s.reviewRequestsOpen);
  // Issue #433: `MergeDialog` is modal too — the page's keys stand down while it is open.
  const mergeOpen = useAppStore(selectMergeLayerOpen);
  // Issue #773: the Viewed-by-pattern dialogs are modal too.
  const viewedPatternsOpen = useAppStore((s) => s.viewedPatternsDialog !== null);
  // Same guards as the other single keys: not while help / review / Setup is up.
  const helpOpen = useAppStore((s) => s.helpOpen);
  const reviewOpen = useAppStore((s) => s.reviewOpen);
  const setupOpen = useAppStore((s) => s.setupOpen);
  const commits = commitsQuery.data?.commits;

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // §85: as in `KeyboardNav`, a dialog in the DOM stops these keys.
      if (isModalDialogOpen() || isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey || diffCovered || suggestionRunDialogOpen || keysBlockedByDialog || reviewRequestsOpen || mergeOpen || viewedPatternsOpen) return;
      if (e.key !== 'J' && e.key !== 'K') return;
      if (helpOpen || reviewOpen || setupOpen || !commits) return;
      e.preventDefault();
      const next = stepCommit(commits, selected, e.key === 'J' ? 'older' : 'newer');
      if (next !== null && next !== selected) selectCommit(sessionId, next);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [commits, selected, selectCommit, sessionId, diffCovered, suggestionRunDialogOpen, keysBlockedByDialog, reviewRequestsOpen, mergeOpen, viewedPatternsOpen, helpOpen, reviewOpen, setupOpen]);

  return null;
}

/** Puts the diff column's data source in context (docs/design.md §28): the
 * session's own diff in Changes, the chosen commit's read-only diff in
 * Commits. Above `SearchProvider`, which reads the files and diffs too. */
function DiffSourceRoot({ children }: { children: React.ReactNode }) {
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  // The Develop mode (§69) has its own source for its changes (`DevelopScreen`), and Review's Commits is not on screen there.
  const view = useAppStore((s) => (s.appMode === 'develop' ? 'changes' : s.view));
  const commit = useSelectedCommit(selectedSessionId, view === 'commits');
  return (
    <DiffSourceProvider readOnly={view === 'commits'} commit={commit}>
      {children}
    </DiffSourceProvider>
  );
}

/**
 * Drops a persisted `selectedSessionId` whose session no longer exists.
 *
 * `selectedSessionId` outlives the session it points at whenever the
 * database is reset or moved (a fresh machine, `SERPIFF_HOME` pointed
 * elsewhere) while the browser keeps its localStorage: the app then mounts
 * `DiffView`, which stops at "Failed to load session: session not found",
 * and the only way to the session list — `SessionPanelInline`, rendered
 * when nothing is selected — is unreachable, so the reader is stuck until
 * they clear localStorage by hand (2026-09-22, from the move to Windows).
 * `SessionList`'s own stale-id check also exists, but only runs once the
 * list has loaded, isn't fetching and is newer than the
 * selection (Issue #486, docs/design.md §7) (the switcher is also in the small header
 * `DiffView` shows while the session loads or fails). This is always mounted and keyed on the 404 itself, so
 * a stale id clears the moment the server says so; other failures (server down,
 * 5xx) keep the selection, since the session may well still exist.
 */
export function StaleSessionGuard() {
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  // Opening a session is the one touch (docs/design.md §42): see `useOpenSession`.
  useOpenSession(selectedSessionId);
  const sessionQuery = useSession(selectedSessionId ?? undefined);
  const notFound =
    sessionQuery.isError && sessionQuery.error instanceof ApiError && sessionQuery.error.status === 404;

  useEffect(() => {
    if (notFound) closeSession();
  }, [notFound]);

  // A Develop worktree's branch session is not a Review one (docs/design.md §59「Develop と Review のセッションを分ける」,
  // Issue #1168): a selection that is one (restored from storage, or moved to Develop from here) is dropped, whether or
  // not the session list is on screen. The entrances open such a session in Develop themselves.
  const sessions = useSessions().data;
  const isDevelopBranch = selectedSessionId !== null && (sessions?.some((s) => s.id === selectedSessionId && isDevelopBranchSession(s)) ?? false);
  useEffect(() => {
    if (!isDevelopBranch) return;
    closeSession();
    // The Review-only page (§107) cannot open it in Develop either: it says why the selection went (once: the toast is not repeated while it is up).
    if (isReviewOnly()) useAppStore.getState().noteDevelopUnavailable();
  }, [isDevelopBranch]);

  return null;
}

/**
 * Shows `count` on the app's icon badge (docs/design.md §34 「アプリのアイコンのバッジ」) when it changes. The app says whether it has one
 * (`canSetDockBadge`: macOS only, §109), and nothing is called where it has none. Renders nothing; inert in a browser.
 */
export function DockBadgeBridge({ count }: { count: number }) {
  const canSetDockBadge = useAppStore((s) => s.canSetDockBadge);
  useEffect(() => {
    if (canSetDockBadge) setDockBadge(count);
  }, [count, canSetDockBadge]);
  return null;
}

/**
 * Wires the app's `Session > Close Session` menu item (docs/design.md §17
 * 「メニュー」): the item is enabled only while a session is open, and
 * selecting it closes that session. Renders nothing; inert in a browser.
 */
export function CloseSessionMenuBridge() {
  // Enabled only while a session is actually shown: the Setup screen hides
  // the selection (see `App`'s `setupBlocking`), and closing a session the
  // reader can't see would be surprising.
  const setupBlocking = useSetupBlocking();
  // Not in the Develop mode (docs/design.md §59): the session it would close is not on screen.
  const enabled = useAppStore((s) => s.selectedSessionId !== null && s.appMode === 'review') && !setupBlocking;
  useEffect(() => {
    setMenuItemEnabled('close-session', enabled);
  }, [enabled]);
  useEffect(
    () =>
      listenMenuEvent('close-session', () => {
        if (useAppStore.getState().appMode === 'review') closeSession();
      }),
    [],
  );
  return null;
}

export function App() {
  const t = useT();
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  const appMode = useAppStore((s) => s.appMode);
  const sidebarWidth = useAppStore((s) => s.sidebarWidth);
  // docs/design.md §13「並べる・重ねる」: beside the diff ('docked'), over it ('card') or not shown.
  const view = useAppStore((s) => s.view);
  const commitGraphWidth = useAppStore((s) => s.commitGraphWidth);
  // docs/design.md §16 "Conversation" "ポップアウト": `ConversationDialog`
  // isn't truly modal (the docked sidebar stays usable, so this doesn't get
  // `aria-modal` — see that component's own doc; the sidebar as a card goes
  // dimmed and out of reach too, via `SidebarShell`'s `covered`, §48「ポップアウトとサイドバーのカード」) — Tab could
  // otherwise still walk into the diff's own controls hidden underneath its backdrop. The covered
  // side carries `data-covered` and `aria-hidden` (not `inert`, which made typing in the pop-out slow
  // on a big diff); `useCoveredFocusGuard` keeps Tab and focus out of it (docs/design.md §48「覆われた側に
  // `inert` を使わない」), and the backdrop and the `::after` dimming take the clicks.
  const diffCovered = useAppStore(selectDiffCovered);
  useCoveredFocusGuard(diffCovered);

  // docs/design.md §18 "Setup（依存チェック）": once the probe has actually
  // answered (`setupQuery.data` set) AND it says `!ready`, the Setup screen
  // takes over the main pane REGARDLESS of `selectedSessionId` — a
  // persisted selection from a previous, fully-set-up run must not bypass
  // it. While the query is still loading or has errored (`data` undefined),
  // the normal UI renders as if nothing were wrong: no flash on startup, no
  // blocking on a server that's momentarily unreachable — the "Setup…" row of
  // the header's "…" menu still gets the reader here manually either way.
  const setupQuery = useSetup();
  const recheckLanguageServers = useRecheckLanguageServers();
  const setupBlocking = useSetupBlocking();
  // No SSE on this screen: the newer-version answer is read again once a minute while it is up (Issue #1033).
  useLspUpdatesPolling(setupBlocking);
  // The sidebar's shapes (§13): the window width it is judged by, Esc closing the card, and
  // the focus going back to the diff when the sidebar closes.
  useSidebarLayoutSync();
  // The narrow screen (§92, §98): no sidebar / panels / terminal / Commits in Review, and Develop has its own screens; `useNarrowScreen` puts the unsaved state right.
  const narrow = useNarrowScreen();
  // No sidebar on the home screen (no session) or the Setup screen; the saved open/closed is left alone.
  const sidebarForm = useSidebarForm();
  // The rail beside it (§13「レールと 1 区画ずつの表示」) is there wherever a sidebar can be, open or not; the
  // element is the shell's and the icons are drawn into it by `SidebarPanels` (a portal).
  const railShown = useSidebarAvailable();
  // Not offered from outside or on the narrow screen (§94, §92): the right panel with its rail, the terminal. The full-file pane is not offered on the narrow screen only (§96).
  const canRightPanel = useCan('rightPanel');
  const canTerminal = useCan('terminal');
  const canFullFile = useCan('fullFile');
  const narrowModeToggle = useCan('developMode');
  const [railEl, setRailEl] = useState<HTMLElement | null>(null);
  const [rightRailEl, setRightRailEl] = useState<HTMLElement | null>(null);
  // The header bar's slot (§13): DiffView / SessionUnavailable portal their header into it.
  const [headerSlotEl, setHeaderSlotEl] = useState<HTMLElement | null>(null);
  // The footer's slot (§38): the same, below `.body`.
  const [footerSlotEl, setFooterSlotEl] = useState<HTMLElement | null>(null);
  const sidebarPairRef = useRef<HTMLDivElement>(null);
  // Not in the Develop mode (docs/design.md §68): the Review sidebar is not on screen there, and the Develop
  // screen's own right panel has its own Esc and focus handling.
  useSidebarCardEscape(sidebarForm === 'card' && appMode !== 'develop');
  useReturnFocusWhenSidebarCloses(appMode === 'develop' ? 'closed' : sidebarForm, sidebarPairRef);
  // Issue #380: announces Suggestions runs that finish in any session; here
  // (not in `DiffView`) so it also runs with no session open.
  useSuggestionRunWatch();

  // Issue #497 (docs/design.md §34): the ONE review-request query, shared by
  // the chip (header, no-session card and the Develop footer (`UsageFooter`)), the dialog and the Dock badge.
  const reviewRequests = useReviewRequests();
  const reviewCount = reviewRequestCount(reviewRequests.data);
  const reviewNew = reviewRequestNewCount(reviewRequests.data);
  const reviewRequestsOpen = useAppStore((s) => s.reviewRequestsOpen);
  const setReviewRequestsOpen = useAppStore((s) => s.setReviewRequestsOpen);
  const queryClient = useQueryClient();
  const openReviewRequests = useCallback(() => {
    setReviewRequestsOpen(true);
    // Fresh each time the dialog opens (§45: `?refresh=1`, the search on GitHub now); the list
    // stays up meanwhile. A refresh already in flight is kept, not restarted.
    refreshReviewRequests(queryClient);
  }, [setReviewRequestsOpen, queryClient]);
  const closeReviewRequests = useCallback(() => setReviewRequestsOpen(false), [setReviewRequestsOpen]);
  // The chip, built once for both of its places that App draws (the no-session card, and the Develop footer
  // through `DevelopScreen`); the header's own is `HeaderBar`'s. Nothing before the first value.
  const reviewChip =
    reviewCount !== undefined ? (
      <ReviewRequestsChip count={reviewCount} newCount={reviewNew} open={reviewRequestsOpen} onClick={openReviewRequests} />
    ) : undefined;
  // Issue #532: closing the dialog (any way) marks what it showed as seen.
  useMarkReviewRequestsSeenOnClose(reviewRequestsOpen);

  return (
    // docs/design.md §20 "検索": the one `useSearch` call
    // for the whole app — `SidebarPanels`' `FileTree` and `DiffView` are
    // siblings below this, both needing the same search state (see
    // `SearchContext.tsx`'s own doc). Always mounted, even with no session
    // selected — `useSearch(undefined)` is a safe no-op.
    <DiffSourceRoot>
    <SearchProvider sessionId={selectedSessionId ?? undefined}>
      <HeaderSlotContext.Provider value={headerSlotEl}>
      <FooterSlotContext.Provider value={footerSlotEl}>
      <div className={styles.app}>
        <GlobalShortcuts />
        <StaleSessionGuard />
        <CloseSessionMenuBridge />
        <DockBadgeBridge count={reviewNew} />
        <OpenBridge />
        {/* The header bar: the window's full width, above everything else (§13「並べる・重ねる」). It
            is covered (dimmed, out of Tab) with the diff under a dialog that covers it (`DiffView`'s own root is too). */}
        <div className={styles.headerSlot} ref={setHeaderSlotEl} {...coveredProps(diffCovered)} />
        <div className={styles.body}>
        {/* Hidden, not unmounted, while no panel is open (`b`, 2026-09-19, from the real app): everything the tree remembers
            about how the reader has arranged it — which file's declarations
            are open, which directories are collapsed, where it is scrolled —
            lives in `FileTree`'s own state, and unmounting threw all of it
            away on every `b`. `display: none` (`SidebarShell.module.css`'s `.hidden`)
            costs nothing to keep around: a hidden subtree is not laid out,
            and the tree's queries are shared with the rest of the app
            anyway. */}
        {appMode === 'develop' && !setupBlocking ? (
          <DevelopScreen reviewChip={reviewChip} diffKeys={(id, positionKey) => <KeyboardNav sessionId={id} positionKey={positionKey} />} />
        ) : (
        <>
        {narrow ? (
          // docs/design.md §92: the sidebar's place is the full-screen list over the diff.
          selectedSessionId !== null && !setupBlocking && <NarrowList sessionId={selectedSessionId} />
        ) : (
          <SidebarShell form={sidebarForm} width={sidebarWidth} showRail={railShown} railRef={setRailEl} pairRef={sidebarPairRef} covered={diffCovered}>
            {selectedSessionId !== null && !setupBlocking && <SidebarPanels sessionId={selectedSessionId} railHost={railEl} />}
          </SidebarShell>
        )}
        {/* docs/design.md §28: Commits is sidebar | graph | diff. */}
        {view === 'commits' && !narrow && selectedSessionId !== null && !setupBlocking && (
          <div className={styles.graphPair}>
            <div className={styles.graph} style={{ width: commitGraphWidth }}>
              <CommitGraph sessionId={selectedSessionId} />
            </div>
            <SidebarResizer column="graph" />
          </div>
        )}
        {/* docs/design.md §47: `.main` | the right panel (when open). */}
        <RightPanelSplit available={!setupBlocking && selectedSessionId !== null && canRightPanel} sessionId={selectedSessionId}>
        <div className={styles.main}>
          {setupBlocking ? (
            <div className={styles.emptyMain}>
              <div className={`${styles.emptyCard} ${styles.emptyCardWide}`}>
                <p className={styles.emptyMessage}>{t('app.setupBlocking')}</p>
                <SetupPanel
                  info={setupQuery.data}
                  checking={setupQuery.isFetching}
                  // Issue #130 stage 1: Re-check also retries any language
                  // that's now `ok` — `useRecheckLanguageServers` refetches
                  // `setup` itself (so `checking` above still follows it).
                  onRecheck={() => void recheckLanguageServers()}
                />
              </div>
            </div>
          ) : selectedSessionId !== null ? (
            <>
              <KeyboardNav sessionId={selectedSessionId} />
              {/* `.diffArea` holds the diff (and its Storybook dock) and
                  whatever sits over it; the terminal panel (§27) is its
                  sibling below, so it is always the bottom-most panel. */}
              <div className={styles.diffArea}>
                {view === 'commits' && !narrow && <CommitKeys sessionId={selectedSessionId} />}
                {/* docs/design.md §36: the diff | the full-file pane (when open). */}
                <FullFileSplit sessionId={selectedSessionId} disabled={!canFullFile}>
                  <DiffView
                    sessionId={selectedSessionId}
                    covered={diffCovered}
                    reviewRequestCount={reviewCount}
                    reviewRequestNewCount={reviewNew}
                    reviewRequestsOpen={reviewRequestsOpen}
                    onOpenReviewRequests={openReviewRequests}
                  />
                </FullFileSplit>
                {/* The dialogs sit over the diff area only (`.diffArea` has
                    `position: relative` for exactly this — `App.module.css`) —
                    see their docs. `.popoutHost` is always mounted so that
                    opening/closing one never adds/removes a direct child of
                    `.diffArea`: that costs ~33ms of style + layout on a big
                    diff (docs/design.md §48「ポップアウトを閉じる速さ」). */}
                <div className={styles.popoutHost}>
                  <ConversationDialog sessionId={selectedSessionId} />
                  <CheckRunDialog sessionId={selectedSessionId} />
                </div>
              </div>
              {canTerminal && <TerminalPanel sessionId={selectedSessionId} />}
            </>
          ) : (
            <div className={narrow && narrowModeToggle ? `${styles.emptyMain} ${styles.emptyMainWithBar}` : styles.emptyMain}>
              {/* docs/design.md §59: the home screen has no header bar of its own, but the mode toggle
                  has to be reachable here too: a bar with the toggle at the left and the "…" menu (§18 「手動」) at the right
                  (not on the Setup screen). */}
              {/* The narrow screen has no app menu (§92), and its mode toggle (§98) is a plain row at the top of the card (the list's is `NarrowList`'s). */}
              {narrow && narrowModeToggle && (
                <div className={styles.narrowHomeBar}>
                  <HeaderModeToggle />
                </div>
              )}
              {!narrow && (
              <InHeaderSlot>
                <div className={styles.homeHeaderBar} {...coveredProps(diffCovered)}>
                  <HeaderModeToggle />
                  <AppMenuButton className={styles.homeMenu} remoteAccess />
                </div>
              </InHeaderSlot>
              )}
              <div className={styles.emptyCard}>
                <p className={styles.emptyMessage}>{t('app.selectSession')}</p>
                {/* §34: this screen has no header, so the review-request chip
                    sits at the right end of the "+ New session" row. */}
                <SessionPanelInline
                  trailing={
                    reviewChip
                  }
                />
              </div>
            </div>
          )}
        </div>
        </RightPanelSplit>
        {/* The right rail (§13「レールと 1 区画ずつの表示」): a 40px column at the window's right edge, in
            `.body` (not in the split's measured row), the same height as the right panel. */}
        {railShown && canRightPanel && <div ref={setRightRailEl} className={styles.rightRail} data-right-rail />}
        {railShown && canRightPanel && selectedSessionId !== null && <RightRail sessionId={selectedSessionId} railHost={rightRailEl} />}
        </>
        )}
        </div>{/* /.body */}
        {/* The footer (§38): the window's full width, below the sidebar, graph, diff and terminal.
            `DiffView` / `SessionUnavailable` draw into it; the home and Setup screens draw nothing,
            and `.footerSlot:empty` then takes no space. Covered under a covering dialog, like the header. */}
        <div className={styles.footerSlot} ref={setFooterSlotEl} {...coveredProps(diffCovered)} />
        {/* The what's-new dialog (§17 「更新の後の変更点の表示」) opens right after an update, so it can
            meet the CLI errors. It only informs, while those ask for
            something or report a failure: it goes below all of them, and what is left of it shows once
            they are closed. It is also first among the overlays, so Help, Setup, Review, Merge ... that
            the menus open over it are after it in the DOM: the last `aria-modal` is the one in front
            (§48), and it is drawn on top. */}
        <WhatsNewDialog />
        {/* Before `HelpOverlay`: both are fixed-position overlays with no
            explicit z-index ordering of their own, so DOM order decides which
            sits on top when both happen to be open. Help is over Setup when it is opened from the
            menu's Keyboard shortcuts; `?` does nothing while a dialog is open (§85). */}
        <SetupDialog />
        <HelpOverlay />
        <RemoteAccessHost />
        <PushSheetHost />
        <PrParamSheetHost />
        <ReviewDialog />
        <MergeDialog />
        <PrActionDialog />
        <ViewedPatternsConfirmDialog />
        <ViewedPatternsEditDialog />
        <ViewedPatternsAutoRun />
        <RunSuggestionsDialog />
        {reviewRequestsOpen && (
          <ReviewRequestsDialog
            data={reviewRequests.data}
            errorMessage={reviewRequests.error?.message ?? null}
            onClose={closeReviewRequests}
            onOpenSession={openSessionFromReviewRequests}
          />
        )}
        {/* After the review requests (it opens when a play ends over whatever is left), before
            `CliErrorsDialog`, which sits above it when open together. */}
        <ApproveCloseDialog />
        <CliErrorsDialog />
        <PartySnakeHost />
        <ToastStack />
        <ClickNote />
        {/* Last, and in a portal over everything: the loading scrim (§7「セッションを開く間の表示」). */}
        <LoadingOverlay suppressFetching={setupBlocking} />
      </div>
      </FooterSlotContext.Provider>
      </HeaderSlotContext.Provider>
    </SearchProvider>
    </DiffSourceRoot>
  );
}
