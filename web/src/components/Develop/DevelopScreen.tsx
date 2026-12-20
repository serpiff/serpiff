import { useQueryClient } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { ApiError } from '../../api/client';
import { keys, useCloseChat, useCreateChat, useCreateDevelop, useCreatingDevelops, useDeleteRepo, useDeletingDevelopIds, useDeletingRepoIds, useIsCreatingSession, useDevelopStatus, useBots, useCreateStandaloneChat, useNewBotChat, useOpenBotFolder, useOpenStandaloneFolder, useStandaloneChats, useRefreshBranchPr, useReorderDevelop, useRepos, useSessions } from '../../api/queries';
import { currentT, useT } from '../../i18n';
import { deleteRepoConfirmMessage } from '../../lib/deleteRepoConfirm';
import { repoText } from '../../lib/repoLabels';
import { confirmAction } from '../../lib/tauri';
import { branchPrUrl, buildDevelopGroups, developPrHeaderState, developRowHasPrTarget, developRowKey, developRowIsPullRequest, developRowPr, developRows, developSessionRows, prTargetSignature, resolveDevelopSelection, sessionPrTarget, visibleCreating, withoutSessionlessRows } from '../../lib/develop';
import { effectiveRange, sessionBusy, snapshotRange } from '../../lib/developChanges';
import { useWorktreeChanges } from '../../lib/useWorktreeChanges';
import { baseBranchName } from '../../lib/mergeDialog';
import type { DevelopGroup, DevelopRow, DevelopSessionRow } from '../../lib/develop';
import { botById, isBotGone, openFolderErrorText } from '../../lib/bots';
import { botDraftKey, clearDraft, standaloneDraftKey } from '../../lib/chatDrafts';
import { isStandaloneGone, standaloneById, standaloneDisplayTitle, standaloneOpenFolderErrorText } from '../../lib/standaloneChats';
import type { BotRecord, StandaloneChat } from '../../api/types';
import { DEFAULT_DEVELOP_LIST_WIDTH, MAX_DEVELOP_LIST_WIDTH, MIN_DEVELOP_LIST_WIDTH, clampDevelopListWidth } from '../../lib/developListWidth';
import { DEVELOP_PANEL_ORDER, developPanelForm, developPanelHidden, developRailShown, effectiveDevelopPanel } from '../../lib/developPanel';
import type { DevelopPanelContext, DevelopPanelId } from '../../lib/developPanel';
import { seenPrSignatures } from '../../lib/developScreenMemory';
import { DevelopScopeProvider } from '../../lib/developScope';
import { reviewTargetFor } from '../../lib/sessionMode';
import { useCan } from '../../lib/useCan';
import { useCreateAndOpenInReview } from '../../lib/useCreateAndOpenInReview';
import { useReturnFocusWhenSidebarCloses, useSidebarCardEscape } from '../../lib/sidebarCard';
import { coveredProps } from '../../lib/useCoveredFocusGuard';
import { useRepoLabels } from '../../lib/useRepoLabels';
import { selectDiffCovered, selectIsNarrow, useAppStore } from '../../store';
import { ChromeExtensionButton } from '../ChromeExtension/ChromeExtensionButton';
import { FeedbackButton } from '../Feedback/FeedbackButton';
import { RemoteAccessRailButton } from '../RemoteAccessDialog/RemoteAccessRailButton';
import { DevelopSettingsButton } from './DevelopSettingsButton';
import { AppMenuButton } from '../AppMenu/AppMenuButton';
import { HeaderModeToggle } from '../AppModeToggle/HeaderModeToggle';
import { Button } from '../Button/Button';
import { BotChat, ClaudeChat, StandaloneChat as StandaloneChatView } from '../ClaudeChat/ClaudeChat';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { InHeaderSlot } from '../DiffView/HeaderSlot';
import { SearchProvider } from '../Search/SearchContext';
import { MergeButton } from '../DiffView/MergeButton';
import { CheckRunDialog } from '../Sidebar/CheckRunDialog';
import { ConversationDialog } from '../Sidebar/ConversationDialog';
import { SidebarPanels } from '../Sidebar/SidebarPanels';
import { SidebarShell } from '../Sidebar/SidebarShell';
import { ReviewModeIcon } from '../Icons/ReviewModeIcon';
import { IconButton } from '../IconButton/IconButton';
import { TerminalPanel } from '../Terminal/TerminalPanel';
import { useResizeDrag } from '../SidebarResizer/useResizeDrag';
import resizerStyles from '../SidebarResizer/SidebarResizer.module.css';
import { NarrowList } from '../NarrowList/NarrowList';
import { NewRepositoryDialog } from '../NewSessionForm/NewRepositoryDialog';
import { BranchPrBadge } from './BranchPrBadge';
import { BotAvatar } from './BotAvatar';
import { DeleteBotDialog } from './DeleteBotDialog';
import { DeleteStandaloneDialog } from './DeleteStandaloneDialog';
import { RenameStandaloneDialog } from './RenameStandaloneDialog';
import { NewBotDialog } from './NewBotDialog';
import { EditBotDialog } from './EditBotDialog';
import { GithubDialog } from './GithubDialog';
import { LookAroundDialog } from './LookAroundDialog';
import { MemoryDialog } from './MemoryDialog';
import { SchedulesDialog } from './SchedulesDialog';
import { ChangesSwitch } from './ChangesSwitch';
import { DevelopChanges } from './DevelopChanges';
import { DeleteWorktreeDialog } from './DeleteWorktreeDialog';
import { DevelopStackChip } from './DevelopStackChip';
import { DevelopFilesTree } from './DevelopFilesTree';
import { DevelopPanelResizer } from './DevelopPanelResizer';
import { DevelopList } from './DevelopList';
import { NarrowDevelopHeader } from './NarrowDevelopHeader';
import { NewWorktreeDialog } from './NewWorktreeDialog';
import { DevelopCreating } from './DevelopCreating';
import { UsageFooter } from './UsageFooter';
import styles from './DevelopScreen.module.css';

const KEYBOARD_STEP = 16;

/** The chat's input box (`ChatComposer`): where focus goes back to when the right panel goes away. */
const CHAT_INPUT = '[data-chat-input]';

/** The open-from-outside count whose row has had its PR looked up (module-wide: the screen may be mounted by the open itself). */
let lastRefreshedNonce = 0;

/** The open-from-outside count whose arrival has put the narrow Develop on its chat (module-wide, like `lastRefreshedNonce`). */
let lastNarrowNonce = 0;

/** The narrow Develop's Files button in the changes' band (docs/design.md §98): opens the Files sheet (`NarrowList`). */
function NarrowFilesButton() {
  const t = useT();
  const open = useAppStore((s) => s.narrowListOpen);
  const setOpen = useAppStore((s) => s.setNarrowListOpen);
  return (
    <button type="button" className={styles.narrowFiles} aria-pressed={open} onClick={() => setOpen(!open)}>
      {t('narrow.list.tab.files')}
    </button>
  );
}

/** The drag handle between the list and the chat; the width is `developListWidth`, not the sidebar's. */
function ListResizer() {
  const t = useT();
  const width = useAppStore((s) => s.developListWidth);
  const setWidth = useAppStore((s) => s.setDevelopListWidth);
  const drag = useResizeDrag(width, (start, dx) => setWidth(clampDevelopListWidth(start + dx)));
  return (
    <div
      className={drag.isDragging ? `${resizerStyles.resizer} ${resizerStyles.active}` : resizerStyles.resizer}
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-valuemin={MIN_DEVELOP_LIST_WIDTH}
      aria-valuemax={MAX_DEVELOP_LIST_WIDTH}
      aria-label={t('develop.resize')}
      tabIndex={0}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
      onLostPointerCapture={drag.onLostPointerCapture}
      onDoubleClick={() => setWidth(DEFAULT_DEVELOP_LIST_WIDTH)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setWidth(clampDevelopListWidth(width - KEYBOARD_STEP));
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          setWidth(clampDevelopListWidth(width + KEYBOARD_STEP));
        }
      }}
      title={t('common.resizeHint')}
    />
  );
}

/**
 * A chosen bot or chat is gone when a read of its list that began after the choice found no row (docs/design.md §76, Issue #1550).
 * A choice taken in from another window or tab can name a row this window's list has not read yet, so a read that began earlier
 * says nothing. The choice therefore reads the list again at once when its row is not there (not waiting for the poll), and only that
 * read, or a later one, can call the row gone. `refetch()` starts a new read (it cancels one under way), so it began after the choice
 * without comparing clocks. A choice whose row is in the list is "checked" at once: a later read without the row is a deletion.
 * Two exceptions, both about a read already under way: while the list has no data and is being read for the first time, `refetch()` does not
 * start another but hands back that first read (which began before the choice), so its answer is not taken and the list is read once more;
 * and an answer that is itself still being read again is not judged (`isFetching`). A read cancelled silently (by a newer `refetch`) resolves
 * with the newer read's answer, so it is no problem. A read cancelled with a revert (`cancelQueries`, by ConsentGate / RemoteGate) resolves with the
 * old state and `isFetching` cannot tell; that happens only after this screen is left, so `live` drops it. A list that is not read
 * from here (`isEnabled` false: not offered, §94/§98) is never read by this: nothing is checked, and the choice is checked when it is.
 */
function useSelectionGone<T>(
  id: number | null,
  query: UseQueryResult<T[]>,
  has: (list: T[] | undefined, id: number) => boolean,
  onGone: (id: number) => void,
) {
  const latest = useRef({ id, query, has, onGone });
  useEffect(() => {
    latest.current = { id, query, has, onGone };
  });
  // The choice a read has begun after (set once its first read began, or at once when its row is in the list).
  const checked = useRef<number | null>(null);
  const enabled = query.isEnabled;
  useEffect(() => {
    checked.current = null;
    if (id === null || !enabled) return;
    const cur = latest.current;
    if (cur.has(cur.query.data, id)) {
      checked.current = id;
      return;
    }
    let live = true;
    // A read that began after the choice answered: judge it (not one that is being read again).
    const judge = (r: { isSuccess: boolean; isFetching: boolean; data: T[] | undefined }) => {
      if (!live || latest.current.id !== id) return;
      checked.current = id;
      if (r.isFetching || !r.isSuccess) return;
      if (!latest.current.has(r.data, id)) latest.current.onGone(id);
    };
    const firstRead = cur.query.data === undefined && cur.query.isFetching;
    void cur.query.refetch().then((r) => {
      if (!live || latest.current.id !== id) return;
      if (!firstRead) return judge(r);
      // That answer is the read under way before the choice. Without a row in it, read once more; a failed one leaves it to the poll.
      if (!r.isSuccess || latest.current.has(r.data, id)) return judge({ ...r, isSuccess: false });
      void latest.current.query.refetch().then(judge);
    });
    return () => {
      live = false;
    };
  }, [id, enabled]);
  const settled = query.isSuccess && !query.isFetching;
  useEffect(() => {
    const cur = latest.current;
    if (id === null || checked.current !== id || !settled || cur.has(query.data, id)) return;
    cur.onGone(id);
  }, [id, settled, query.data, query.dataUpdatedAt]);
}

/**
 * The Develop mode's screen (docs/design.md §59 「画面」): the header bar (mode toggle, the worktree's
 * name and branch, drawn into the window's header slot), the worktree list on the left (its own width)
 * and the Claude chat (§47) in the middle, centered at up to 860px. With no worktree, or none chosen,
 * only a `New worktree` button. No diff. On the right, for a worktree that has a pull request, the rail and
 * the Details / Conversations / Checks panels (§68). The marks of the list are read every
 * 2 seconds while this screen is up. The footer shows the Claude plan's usage (§60). The terminal
 * (§59 「ターミナル」) is the bottom panel of `.main`, under the chat and at its full width; its button
 * is at the right end of the footer (`UsageFooter`). Both exist only while a worktree is open (none chosen,
 * one being made or one that failed to open have neither). The footer's right end also has `reviewChip`
 * (the review-request chip App builds, §34), shown with or without a worktree, and the keep-awake button (§86),
 * which is always there.
 */
export function DevelopScreen({ reviewChip, diffKeys }: { reviewChip?: ReactNode; diffKeys?: (sessionId: number, positionKey: string) => ReactNode }) {
  const t = useT();
  const sessions = useSessions();
  const repos = useRepos(true);
  const labels = useRepoLabels();
  const status = useDevelopStatus(true);
  // What the screen withdraws from outside and on the narrow screen (docs/design.md §98, `lib/capabilities.ts`).
  const canTerminal = useCan('developTerminal');
  const canCreate = useCan('developCreate');
  const canDelete = useCan('developDelete');
  const canChats = useCan('developChats');
  const canReorder = useCan('developReorder');
  const canBots = useCan('bots');
  const canStandalone = useCan('standaloneChats');
  const canRail = useCan('developRail');
  const canBranchPr = useCan('developBranchPr');
  const canOpenInReview = useCan('developOpenInReview');
  const canSettings = useCan('developSettings');
  const showSessionless = useCan('developSessionlessRow');
  // The narrow screen (§98): the list, the chat and the changes are full screens, one at a time. The worktree and the chat are the screen's own state
  // (`developSessionId`, `developChatId`) and the changes are `developDiffOpen`, so going wide again finds the same place; only list-or-chat is the narrow's.
  const narrow = useAppStore(selectIsNarrow);
  const narrowView = useAppStore((s) => s.developNarrowView);
  const setNarrowView = useAppStore((s) => s.setDevelopNarrowView);
  const setNarrowMenuOpen = useAppStore((s) => s.setDevelopNarrowMenuOpen);
  const setNarrowListOpen = useAppStore((s) => s.setNarrowListOpen);
  const narrowMenuOpen = useAppStore((s) => s.developNarrowMenuOpen);
  const remembered = useAppStore((s) => s.developSessionId);
  const rememberedChat = useAppStore((s) => s.developChatId);
  const setLastRepoId = useAppStore((s) => s.setLastRepoId);
  const setDevelopSessionId = useAppStore((s) => s.setDevelopSessionId);
  const setDevelopChat = useAppStore((s) => s.setDevelopChat);
  // A bot (docs/design.md §76) is chosen instead of a worktree row: the chat alone, no rail and no terminal.
  // A bot chosen earlier stays chosen in the store but is not shown where bots are not offered.
  const storedBotId = useAppStore((s) => s.developBotId);
  const botId = canBots ? storedBotId : null;
  const setDevelopBotId = useAppStore((s) => s.setDevelopBotId);
  const bots = useBots(true);
  // A standalone chat (docs/design.md §104) is chosen the same way (one of the three, never two): the chat alone. Not shown where chats are not offered.
  const storedStandaloneId = useAppStore((s) => s.developStandaloneId);
  const standaloneId = canStandalone ? storedStandaloneId : null;
  const setDevelopStandaloneId = useAppStore((s) => s.setDevelopStandaloneId);
  const standaloneChats = useStandaloneChats(true);
  const pushToast = useAppStore((s) => s.pushToast);
  const width = useAppStore((s) => s.developListWidth);
  // An open from outside (`developOpenNonce` moves, §62) wins over what the reader was in the
  // middle of: the state below is tagged with the count it started under and is ignored (and closed)
  // once the count has moved on.
  const openNonce = useAppStore((s) => s.developOpenNonce);
  // `Open in Develop` on a Review PR session (Issue #1168): the dialog opens with the PR; only while its open count is current.
  const developPrRequest = useAppStore((s) => s.developPrRequest);
  const clearPrRequest = useAppStore((s) => s.clearDevelopPrRequest);
  const prRequest = developPrRequest !== null && developPrRequest.nonce === openNonce ? developPrRequest : null;
  const [newOpenAt, setNewOpenAt] = useState<number | null>(null);
  // The repository whose heading `+` opened the dialog (wins over the chosen row's); `null` from the list's own `+` (the New worktree one).
  const [newRepoId, setNewRepoId] = useState<number | null>(null);
  const [deletingRaw, setDeleting] = useState<{ row: DevelopSessionRow; nonce: number } | null>(null);
  const [addRepoOpenAt, setAddRepoOpenAt] = useState<number | null>(null);
  const [newBotOpenAt, setNewBotOpenAt] = useState<number | null>(null);
  const [editingBotRaw, setEditingBot] = useState<{ bot: BotRecord; nonce: number } | null>(null);
  const [deletingBotRaw, setDeletingBot] = useState<{ bot: BotRecord; nonce: number } | null>(null);
  const [schedulesBotRaw, setSchedulesBot] = useState<{ bot: BotRecord; nonce: number } | null>(null);
  const [githubBotRaw, setGithubBot] = useState<{ bot: BotRecord; nonce: number } | null>(null);
  const [lookBotRaw, setLookBot] = useState<{ bot: BotRecord; nonce: number } | null>(null);
  const lookBot = lookBotRaw !== null && lookBotRaw.nonce === openNonce ? lookBotRaw.bot : null;
  const [memoryBotRaw, setMemoryBot] = useState<{ bot: BotRecord; nonce: number } | null>(null);
  const memoryBot = memoryBotRaw !== null && memoryBotRaw.nonce === openNonce ? memoryBotRaw.bot : null;
  const githubBot = githubBotRaw !== null && githubBotRaw.nonce === openNonce ? githubBotRaw.bot : null;
  const schedulesBot = schedulesBotRaw !== null && schedulesBotRaw.nonce === openNonce ? schedulesBotRaw.bot : null;
  const editingBot = editingBotRaw !== null && editingBotRaw.nonce === openNonce ? editingBotRaw.bot : null;
  const deletingBot = deletingBotRaw !== null && deletingBotRaw.nonce === openNonce ? deletingBotRaw.bot : null;
  const newBotOpen = newBotOpenAt === openNonce;
  const openBotFolder = useOpenBotFolder().mutateAsync;
  const [renamingChatRaw, setRenamingChat] = useState<{ chat: StandaloneChat; nonce: number } | null>(null);
  const [deletingChatRaw, setDeletingChat] = useState<{ chat: StandaloneChat; nonce: number } | null>(null);
  const renamingChat = renamingChatRaw !== null && renamingChatRaw.nonce === openNonce ? renamingChatRaw.chat : null;
  const deletingChat = deletingChatRaw !== null && deletingChatRaw.nonce === openNonce ? deletingChatRaw.chat : null;
  const openChatFolder = useOpenStandaloneFolder().mutateAsync;
  const createStandalone = useCreateStandaloneChat().mutateAsync;
  const creatingChat = useRef(false);
  const newBotChat = useNewBotChat().mutateAsync;
  const newChatting = useRef(new Set<number>());
  const addRepoOpen = addRepoOpenAt === openNonce;
  const newOpen = newOpenAt === openNonce;
  // `MergeDialog`'s `Delete worktree…` (§68) asks for the same confirmation as the list's Delete.
  const deleteRequest = useAppStore((s) => s.developDeleteRequest);
  const setDeleteRequest = useAppStore((s) => s.setDevelopDeleteRequest);
  // The default-branch row being opened (its session is made when it is chosen, §59 「既定ブランチの行」),
  // and why it failed, if it did. The row stays the one the screen is on (list, header) until another is chosen.
  const [attemptRaw, setAttempt] = useState<{ row: DevelopRow; error: string | null; nonce: number } | null>(null);
  const attempt = attemptRaw !== null && attemptRaw.nonce === openNonce ? attemptRaw : null;
  // The repository whose row the reader is waiting to open now: a creation that finishes after they
  // chose something else must not pull them back. And the creations in flight: choosing a row again
  // while its session is being made sends nothing.
  const wantedRepo = useRef<number | null>(null);
  // The open-from-outside count (`developOpenNonce`) at the last choice of such a row: a creation
  // whose row was chosen again after an open from outside still counts, one that was not does not.
  const wantedNonce = useRef<number | null>(null);
  const inFlight = useRef(new Set<number>());
  // Counts the reader's own picks of a row: an add-session click that is answered after another pick does not pull them back.
  const pickSeq = useRef(0);
  // The chat requests in flight (`add:<session>`, `close:<session>:<chat>`): a second click sends nothing, and the list shows it.
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const markPending = (key: string, on: boolean) =>
    setPending((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  // The session that was connected without `chat` (it had no chat saved): its first chat is that same default chat, so
  // moving to it keeps the connection (and what is typed in the box).
  const [bareSession, setBareSession] = useState<{ session: number; chat: number | null } | null>(null);
  const reorder = useReorderDevelop();
  const createDevelop = useCreateDevelop();
  const createChat = useCreateChat();
  const qc = useQueryClient();
  const createAndOpenInReview = useCreateAndOpenInReview();
  const creatingSession = useIsCreatingSession();
  const closeChat = useCloseChat();
  // Choosing a row looks its branch's PR up now (§59 「ブランチの PR の印」); a failure shows nothing (the badge stays as it was).
  const refreshBranchPrMutate = useRefreshBranchPr().mutate;
  const refreshBranchPr = useCallback<typeof refreshBranchPrMutate>(
    (...args) => {
      if (canBranchPr) refreshBranchPrMutate(...args);
    },
    [canBranchPr, refreshBranchPrMutate],
  );
  // The worktrees whose add-session button is being answered: a second click meanwhile adds nothing.
  const addingChat = useRef(new Set<string>());

  // The worktrees whose DELETE this window has sent and not had answered: deleting too, before the status says so (§59 「削除を裏で進める」).
  const ownDeletingIds = useDeletingDevelopIds();
  // A deletion another window (or the CLI) ran ends by the status dropping the session's entry, while this window's session
  // list still has it (read every 30 seconds): the row would turn into a plain one that can be chosen. So a session the
  // status showed as `removing` and no longer does is read again at once, and counts as deleting until that read is done
  // (as this window's own deletion does, §59 「削除を裏で進める」). A failed deletion just leaves its row as it was.
  const [seenRemoving, setSeenRemoving] = useState<{ data: unknown; ids: ReadonlySet<number> }>({ data: undefined, ids: new Set() });
  const [settling, setSettling] = useState<ReadonlySet<number>>(new Set());
  if (status.data !== seenRemoving.data) {
    const now = new Set((status.data ?? []).filter((e) => e.removing).map((e) => e.session_id));
    const gone = [...seenRemoving.ids].filter((id) => !now.has(id));
    setSeenRemoving({ data: status.data, ids: now });
    if (gone.length > 0) setSettling((prev) => new Set([...prev, ...gone]));
  }
  useEffect(() => {
    if (settling.size === 0) return;
    const ids = [...settling];
    // `cancelRefetch: false`: join a read already running, so an overlapping one is not cancelled and the mark does not go early.
    void qc.invalidateQueries({ queryKey: keys.sessions() }, { cancelRefetch: false }).finally(() => {
      setSettling((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next.size === prev.size ? prev : next;
      });
    });
  }, [settling, qc]);
  // The repositories whose DELETE is in flight, from either mode: their rows are dimmed and cannot be chosen (§59 「リポジトリの見出し」).
  const deletingRepoIds = useDeletingRepoIds();
  const deleteRepo = useDeleteRepo();
  const deletingIds = useMemo(() => new Set([...ownDeletingIds, ...settling]), [ownDeletingIds, settling]);
  // The worktrees this window is making: placeholder rows under their repository until the real row is there (§59 「作成を裏で進める」).
  const creations = useCreatingDevelops();
  const creatingRows = useMemo(() => visibleCreating(creations, sessions.data), [creations, sessions.data]);
  const groups = useMemo(() => {
    const all = buildDevelopGroups(sessions.data ?? [], repos.data ?? [], status.data, labels, deletingIds, creatingRows, deletingRepoIds);
    return showSessionless ? all : withoutSessionlessRows(all);
  }, [sessions.data, repos.data, status.data, labels, deletingIds, creatingRows, deletingRepoIds, showSessionless]);
  // The placeholder row is the chosen one: the store keeps its key while no session is remembered (any choice of a row clears it).
  const creating = useAppStore((s) => s.developCreating);
  // Folded repositories (Issue #1502, §59 「リポジトリごとに畳む」). An open from outside (`developOpenNonce` moves: `Open in Develop`, the
  // Review footer's bell, `serp worktree open`) opens the fold of the repository it lands in, once per count: the reader's own fold
  // afterwards stays. A choice restored at startup (the count is 0) and a selection that falls to the default-branch row open nothing.
  const developCollapsedRepos = useAppStore((s) => s.developCollapsedRepos);
  const setDevelopRepoCollapsed = useAppStore((s) => s.setDevelopRepoCollapsed);
  // Folded sections (Issue #1549, §59 「区画ごとに畳む」): opened where the reader lands in or makes something in them, as the repositories are.
  const developCollapsedSections = useAppStore((s) => s.developCollapsedSections);
  const setDevelopSectionCollapsed = useAppStore((s) => s.setDevelopSectionCollapsed);
  const openHandled = useAppStore((s) => s.developOpenHandled);
  const markOpenHandled = useAppStore((s) => s.markDevelopOpenHandled);
  const creatingSelected = creating !== null && remembered === null ? creating : null;
  const requestedRow =
    deleteRequest === null || !canDelete ? null : (developSessionRows(groups).find((r) => r.session.id === deleteRequest && r.deletable && !r.removing && !r.repoDeleting) ?? null);
  const deleting = deletingRaw !== null && deletingRaw.nonce === openNonce ? deletingRaw.row : requestedRow;
  // What is shown is what is remembered, once the lists have answered: a deleted worktree (here or in
  // another window) moves the choice on to the first one.
  // While a list is being read again (right after a creation, an open from outside) the remembered id
  // may be newer than what the list holds (and at startup, while they are first being read): it is judged once the reads are done, and until then the
  // screen waits instead of falling to the first row.
  const loaded = sessions.isSuccess && repos.isSuccess;
  const settled = loaded && !sessions.isFetching && !repos.isFetching;
  const openedSessions = sessions.data;
  useEffect(() => {
    if (openNonce === 0 || openHandled >= openNonce) return;
    const state = useAppStore.getState();
    if (state.developOpenNonce !== openNonce) return;
    // `Open in Develop` with a PR only opens the New worktree dialog (a cancelled dialog must not leave the repository or a section open: the
    // creation, or the existing session it opens, opens it). A bot or chat chosen earlier stays chosen and is not what is being opened.
    if (developPrRequest !== null && developPrRequest.nonce === openNonce) {
      markOpenHandled(openNonce);
      return;
    }
    // A bot has no repository; the Review footer's bell lands on a bot or a chat: its section opens.
    if (state.developBotId !== null || state.developStandaloneId !== null) {
      if (state.developBotId !== null) setDevelopSectionCollapsed('bots', false);
      if (state.developStandaloneId !== null) setDevelopSectionCollapsed('chats', false);
      markOpenHandled(openNonce);
      return;
    }
    const id = state.developSessionId;
    if (id === null) {
      markOpenHandled(openNonce);
      return;
    }
    const session = openedSessions?.find((x) => x.id === id);
    if (session === undefined) {
      // The list may not hold the session yet: wait while it is being read, and drop the open once it has answered (a later read must
      // not open whatever is chosen by then).
      if (settled) markOpenHandled(openNonce);
      return;
    }
    setDevelopRepoCollapsed(session.repo_id, false);
    setDevelopSectionCollapsed('worktrees', false);
    markOpenHandled(openNonce);
  }, [openNonce, openHandled, openedSessions, settled, developPrRequest, setDevelopRepoCollapsed, setDevelopSectionCollapsed, markOpenHandled]);
  const rememberedKnown = developSessionRows(groups).some((r) => r.session.id === remembered);
  // The chats are read too: until they are, a worktree is one row with no chat, and the chat would
  // connect to the default chat and then to its own.
  const statusPending = status.isPending && !status.isError;
  const waiting =
    (remembered !== null && !rememberedKnown && !settled && !sessions.isError && !repos.isError) ||
    (loaded && statusPending && developSessionRows(groups).length > 0);
  // A chosen bot or chat leaves no worktree row chosen (and nothing below moves the choice to one while it is).
  const resolved = waiting || creatingSelected !== null || botId !== null || standaloneId !== null ? null : resolveDevelopSelection(groups, remembered, rememberedChat);
  const selectedId = resolved?.sessionId ?? null;
  const selectedChatId = resolved?.chatId ?? null;
  const selected =
    developSessionRows(groups).find((r) => r.session.id === selectedId && r.chatId === selectedChatId) ?? null;
  // No repository registered at all (read, and empty): the middle asks for one instead of a worktree.
  const noRepos = repos.isSuccess && repos.data.length === 0;
  const anyRow = developRows(groups).length > 0;
  // The chat the ClaudeChat gets: a session first connected without `chat` keeps that connection when its
  // chat row appears (it is its default chat, the first one), so the box keeps what is typed in it.
  // `chat` is that default chat once its row has appeared; when the chat leaves the list (it was closed) the
  // exception ends, and the chat that is open then is connected by its own id.
  const selectedRows = selected === null ? [] : developSessionRows(groups).filter((r) => r.session.id === selected.session.id);
  const firstChatId = selectedRows[0]?.chatId ?? null;
  if (selected !== null) {
    let bare: { session: number; chat: number | null } | null = null;
    if (selected.chatId === null) bare = { session: selected.session.id, chat: null };
    else if (bareSession !== null && bareSession.session === selected.session.id) {
      if (bareSession.chat === null) bare = { session: bareSession.session, chat: firstChatId };
      else if (selectedRows.some((r) => r.chatId === bareSession.chat)) bare = bareSession;
    }
    if (bare?.session !== bareSession?.session || bare?.chat !== bareSession?.chat) setBareSession(bare);
  }
  const bareChat = selected !== null && bareSession?.session === selected.session.id ? (bareSession.chat ?? firstChatId) : null;
  const chatPropId =
    selected === null || selected.chatId === null || (bareChat !== null && selected.chatId === bareChat) ? undefined : selected.chatId;
  // While a row is being opened (or failed to open) the screen is on that row.
  const shownRow: DevelopRow | null = attempt?.row ?? selected;
  // The chosen bot: gone once the list has been read to its end without it (a failed read, or one under way, says nothing, §76).
  const botRow = botById(bots.data, botId);
  // The list is unreadable and was never read: the chat is shown all the same (the server answers for the bot itself).
  // `errorUpdateCount`, not `isError`: a read of a query with no data starts over as pending with no error, so `isError` would flip
  // every poll and the chat would be dropped and connected again.
  const botUnlisted = botId !== null && botRow === undefined && bots.data === undefined && bots.errorUpdateCount > 0;
  useSelectionGone(
    botId,
    bots,
    (list, id) => botById(list, id) !== undefined,
    (id) => {
      // What the bot left behind in this window goes with it: its unsent text and its list of conversations.
      clearDraft(botDraftKey(id));
      void qc.removeQueries({ queryKey: keys.botClaudeSessions(id) });
      setDevelopBotId(null);
    },
  );

  // The chosen standalone chat: gone once the list has been read to its end without it (as a bot's, above).
  const chatRow = standaloneById(standaloneChats.data, standaloneId);
  const chatUnlisted = standaloneId !== null && chatRow === undefined && standaloneChats.data === undefined && standaloneChats.errorUpdateCount > 0;
  useSelectionGone(
    standaloneId,
    standaloneChats,
    (list, id) => standaloneById(list, id) !== undefined,
    (id) => {
      // What the chat left behind in this window goes with it: its unsent text and its list of conversations.
      clearDraft(standaloneDraftKey(id));
      void qc.removeQueries({ queryKey: keys.standaloneClaudeSessions(id) });
      setDevelopStandaloneId(null);
      // On the narrow screen the chat's screen must not stay and fall to the first worktree's chat: back to the list.
      if (narrow && narrowView === 'chat') setNarrowView('list');
    },
  );

  const headerPr = shownRow === null ? null : developRowPr(shownRow);
  const headerRepo = shownRow === null ? undefined : repos.data?.find((r) => r.id === shownRow.repoId);

  // The chosen clone's row shows a branch its PR was not looked up for (switched in a chat and seen by the repos read, or the
  // screen came back with it chosen): look the PR up on that branch, once per (session, branch) (§59 「ブランチの PR の印」).
  // Choosing the row did its own lookup (`select`), which is remembered here too.
  const lookedUp = useRef<{ sessionId: number; branch: string } | null>(null);
  const shownSession = shownRow?.isClone === true && shownRow.session?.kind.type === 'local_branch' ? shownRow.session : null;
  const shownCloneSessionId = shownSession?.id ?? null;
  const shownCloneBranch = shownSession === null ? null : shownRow!.branch;
  const shownDrawnBranch = shownSession === null || shownSession.kind.type !== 'local_branch' ? null : (shownSession.branch_pr_branch ?? shownSession.kind.name);
  useEffect(() => {
    // Not on the narrow screen, where nothing is looked up: coming back to the wide one must still do it.
    if (!canBranchPr || shownCloneSessionId === null || shownCloneBranch === null || shownCloneBranch === shownDrawnBranch) {
      lookedUp.current = null;
      return;
    }
    const seen = lookedUp.current;
    if (seen !== null && seen.sessionId === shownCloneSessionId && seen.branch === shownCloneBranch) return;
    lookedUp.current = { sessionId: shownCloneSessionId, branch: shownCloneBranch };
    refreshBranchPr({ sessionId: shownCloneSessionId });
  }, [canBranchPr, shownCloneSessionId, shownCloneBranch, shownDrawnBranch, refreshBranchPr]);

  // An open from outside (Review's "open in Develop", §62) chooses a row without the list: look its PR up too, once per open.
  useEffect(() => {
    if (openNonce === 0 || openNonce === lastRefreshedNonce || remembered === null) return;
    const session = sessions.data?.find((s) => s.id === remembered);
    if (session === undefined) return;
    lastRefreshedNonce = openNonce;
    if (session.kind.type === 'local_branch') refreshBranchPr({ sessionId: session.id });
  }, [openNonce, remembered, sessions.data, refreshBranchPr]);

  // `Open in Review` (docs/design.md §59「Develop と Review のセッションを分ける」): the PR session of the header's PR
  // badge, made when it has none; a PR session row opens itself; no badge, no target.
  const reviewTarget = reviewTargetFor(shownRow?.session ?? null, headerPr?.number ?? null, sessions.data);

  async function openInReview() {
    if (reviewTarget.action === 'open') {
      useAppStore.getState().openSessionInReview(reviewTarget.sessionId);
      return;
    }
    if (reviewTarget.action !== 'create') return;
    await createAndOpenInReview({ repoId: reviewTarget.repoId, number: reviewTarget.number }, 'develop');
  }

  // Choosing a standalone chat: the same. On the narrow screen it goes to the chat, as a worktree row does (the changes' flag is closed too: they are one flag for every worktree, §69).
  function selectStandalone(id: number) {
    pickSeq.current += 1;
    wantedRepo.current = null;
    wantedNonce.current = null;
    setAttempt(null);
    setDevelopStandaloneId(id);
    if (narrow) {
      useAppStore.getState().setDevelopDiffOpen(false);
      setNarrowView('chat');
    }
  }

  // Choosing a bot: what a worktree row's creation or opening was waiting for is dropped, as any other choice does.
  function selectBot(id: number) {
    pickSeq.current += 1;
    wantedRepo.current = null;
    wantedNonce.current = null;
    setAttempt(null);
    setDevelopBotId(id);
  }

  // The heading's `✕` (§59 「リポジトリの見出し」, §1 「リポジトリの削除」): the same confirmation and DELETE as Review's. The session ids are
  // taken from the list now (every session of the repository, Review's too), as the cleanup runs after the lists are read again.
  async function handleDeleteRepo(group: DevelopGroup) {
    const all = (sessions.data ?? []).filter((s) => s.repo_id === group.repo.id);
    if (!(await confirmAction(deleteRepoConfirmMessage(group.repo, all.length, currentT(), all.some((s) => s.develop))))) return;
    const ids = all.map((s) => s.id);
    deleteRepo.mutate({ repoId: group.repo.id, sessionIds: ids, label: repoText(labels, group.repo) });
  }

  function select(row: DevelopRow) {
    pickSeq.current += 1;
    if (row.creatingKey !== null) {
      // A worktree being made: its placeholder is the chosen row (the center says so).
      wantedRepo.current = null;
      wantedNonce.current = null;
      setAttempt(null);
      useAppStore.getState().selectDevelopCreating(row.creatingKey, row.name, row.repoId);
      return;
    }
    if (row.session !== null) {
      wantedRepo.current = null;
      wantedNonce.current = null;
      setAttempt(null);
      if (row.chatId !== null) setDevelopChat(row.session.id, row.chatId);
      else setDevelopSessionId(row.session.id);
      if (row.session.kind.type === 'local_branch') {
        refreshBranchPr({ sessionId: row.session.id });
        // The effect above must not look the same clone row up again.
        if (row.isClone && canBranchPr) lookedUp.current = { sessionId: row.session.id, branch: row.branch };
      }
      return;
    }
    // Going to a clone row whose session is being made: the placeholder, if chosen, is left (its end opens nothing).
    useAppStore.getState().leaveDevelopCreating();
    wantedRepo.current = row.repoId;
    const nonce = useAppStore.getState().developOpenNonce;
    wantedNonce.current = nonce;
    setAttempt({ row, error: null, nonce });
    if (inFlight.current.has(row.repoId)) return;
    // No session yet: made now (`clone: true`), then opened.
    inFlight.current.add(row.repoId);
    createDevelop
      .mutateAsync({ repoId: row.repoId, request: { clone: true } })
      .then((session) => {
        // Made now: its branch's PR is looked up once, as for any chosen row (whoever is on screen).
        if (session.kind.type === 'local_branch') refreshBranchPr({ sessionId: session.id });
        // An open from outside meanwhile wins, as choosing another row does.
        if (wantedRepo.current !== row.repoId || wantedNonce.current !== useAppStore.getState().developOpenNonce) return;
        wantedRepo.current = null;
        wantedNonce.current = null;
        setAttempt(null);
        setDevelopSessionId(session.id);
      })
      .catch((err: unknown) => {
        if (wantedRepo.current !== row.repoId || wantedNonce.current !== useAppStore.getState().developOpenNonce) return;
        const message =
          err instanceof ApiError && err.code === 'detached_head'
            ? t('develop.error.detachedHead')
            : err instanceof ApiError && err.status === 409 && err.existingSessionId !== undefined
              ? t('develop.error.sessionExists')
              : t('develop.clone.failed', { name: row.name, message: err instanceof Error ? err.message : '' });
        setAttempt({ row, error: message, nonce: useAppStore.getState().developOpenNonce });
      })
      .finally(() => inFlight.current.delete(row.repoId));
  }

  // Choosing a row on the narrow list goes to its chat (a row being opened shows its own message there).
  function selectRow(row: DevelopRow) {
    select(row);
    if (narrow) {
      // The changes are one flag for every worktree (§69), and a wide window may have left them open: a row always lands on its chat.
      useAppStore.getState().setDevelopDiffOpen(false);
      setNarrowView('chat');
    }
  }

  // The chats having been read too: a chat that is gone moves on to the worktree's first chat.
  // Only from an answer: a failed read (a restart) must not take the choice away from a chat just made.
  const statusSettled = !status.isFetching && status.isSuccess;
  // The row the reader is on is a worktree being deleted (here, from `MergeDialog`'s `Delete worktree…`, or in another
  // window, seen as `removing` in the status): see the effect below (§59 「削除を裏で進める」). Not while another row is
  // being opened (`attempt`): that choice is the reader's own.
  const rememberedRemoving =
    remembered !== null && developSessionRows(groups).some((r) => r.session.id === remembered && r.removing) ? remembered : null;
  const removingSessionId = attempt === null ? rememberedRemoving : null;
  useEffect(() => {
    // A bot chosen on the wide screen is not shown here (`canBots`), but it is still the saved choice: nothing below may overwrite it.
    if (botId !== null || storedBotId !== null || standaloneId !== null || storedStandaloneId !== null || !settled || !statusSettled || rememberedRemoving !== null || creatingSelected !== null || (selectedId === remembered && selectedChatId === rememberedChat)) return;
    if (selectedId !== null && selectedChatId !== null) setDevelopChat(selectedId, selectedChatId);
    else setDevelopSessionId(selectedId);
  }, [botId, storedBotId, standaloneId, storedStandaloneId, settled, statusSettled, rememberedRemoving, creatingSelected, selectedId, selectedChatId, remembered, rememberedChat, setDevelopSessionId, setDevelopChat]);

  // The choice moves to the repository's clone row, as clicking it would (the session is made when there is none). With no
  // clone row (the clone is missing or detached) nothing is chosen: `resolveDevelopSelection` answers none while the
  // remembered worktree is being deleted. A row of another worktree is not moved. Runs once per deletion.
  const selectRef = useRef(select);
  useEffect(() => {
    selectRef.current = select;
  });
  useEffect(() => {
    if (removingSessionId === null) return;
    const group = groups.find((g) => g.rows.some((r) => r.session?.id === removingSessionId));
    const clone = group === undefined || group.repo.clone_missing ? undefined : group.rows.find((r) => r.isClone && !r.removing && !r.repoDeleting);
    if (clone !== undefined) selectRef.current(clone);
    // `groups` is read when the deletion starts only: its later changes must not move the choice again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [removingSessionId]);

  // The creation the reader is on failed (the toast is the options'): the choice moves to the repository's clone row, as a
  // deleted worktree's does (§59 「作成を裏で進める」). With no usable clone nothing is chosen (the `failed` placeholder
  // state resolves to none until another row is). Once per creation.
  // The focus was on the chosen placeholder's button: once the created session opens (the button is replaced by the real row's),
  // it goes to that row's button instead of falling to the page.
  const focusOnPlaceholder = useRef(false);
  // The pick count when the placeholder was chosen: the handoff is only for a creation that ended on its own, not for a row the reader picked.
  const chosenSeq = useRef(-1);
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      focusOnPlaceholder.current = e.target instanceof Element && e.target.closest('[data-creating-key]') !== null;
    };
    // The focus left the placeholder to somewhere else (not because the row was replaced, which leaves it detached).
    const onFocusOut = (e: FocusEvent) => {
      if (e.target instanceof Element && e.target.isConnected && e.target.closest('[data-creating-key]') !== null) focusOnPlaceholder.current = false;
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, []);
  const openedRowKey = attempt === null && creatingSelected === null && selected !== null ? developRowKey(selected) : null;
  useEffect(() => {
    if (creatingSelected !== null && !creatingSelected.failed && !creatingSelected.left) {
      chosenSeq.current = pickSeq.current;
      return;
    }
    // The placeholder is not the chosen row any more: only a session opened by the creation's own success takes the focus over.
    if (!focusOnPlaceholder.current) return;
    if (creatingSelected !== null || pickSeq.current !== chosenSeq.current) {
      focusOnPlaceholder.current = false;
      return;
    }
    if (openedRowKey === null) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.isConnected) return;
    focusOnPlaceholder.current = false;
    document.querySelector<HTMLElement>(`nav button[data-row-key="${openedRowKey}"]`)?.focus({ preventScroll: true });
  });

  const movedFrom = useRef<string | null>(null);
  useEffect(() => {
    if (creatingSelected === null || !creatingSelected.failed || creatingSelected.left || attempt !== null || movedFrom.current === creatingSelected.key) return;
    movedFrom.current = creatingSelected.key;
    const group = groups.find((g) => g.repo.id === creatingSelected.repoId);
    const clone = group === undefined || group.repo.clone_missing ? undefined : group.rows.find((r) => r.isClone && !r.removing && !r.repoDeleting);
    if (clone !== undefined) selectRef.current(clone);
    // `groups` is read when the creation fails only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creatingSelected, attempt]);

  function addChat(row: DevelopRow) {
    if (row.session === null) {
      select(row);
      return;
    }
    const sessionId = row.session.id;
    const key = `add:${sessionId}`;
    if (addingChat.current.has(key)) return;
    // The new chat is what the reader goes to: a placeholder they were on is left (its end opens nothing).
    useAppStore.getState().leaveDevelopCreating();
    addingChat.current.add(key);
    markPending(key, true);
    const seq = ++pickSeq.current;
    createChat
      .mutateAsync({ sessionId })
      .then((chatId) => {
        // Another row chosen meanwhile, or an open from outside, wins: the new chat is in the list, not opened.
        if (pickSeq.current !== seq || useAppStore.getState().developOpenNonce !== openNonce) return;
        wantedRepo.current = null;
        wantedNonce.current = null;
        setAttempt(null);
        setDevelopChat(sessionId, chatId);
      })
      .catch((err: unknown) => {
        // The reader never moved: back to the placeholder they were on (or to what its creation made meanwhile).
        if (pickSeq.current === seq) useAppStore.getState().returnDevelopCreating();
        pushToast(t('develop.chat.addFailed', { message: err instanceof Error ? err.message : '' }), 'danger');
      })
      .finally(() => {
        addingChat.current.delete(key);
        markPending(key, false);
      });
  }

  function closeChatOf(row: DevelopSessionRow) {
    if (row.chatId === null) return;
    const key = `close:${row.session.id}:${row.chatId}`;
    if (addingChat.current.has(key)) return;
    addingChat.current.add(key);
    markPending(key, true);
    // When the chat the reader is on is closed, the list resolves to the worktree's first chat once it is read again.
    // The last chat of a worktree is only ended (its row stays), so the reader stays on the same row.
    closeChat
      .mutateAsync({ sessionId: row.session.id, chatId: row.chatId })
      .catch((err: unknown) => {
        const code = err instanceof ApiError ? err.code : undefined;
        // Already gone (closed in another window): nothing to say, the list was read again.
        if (code === 'no_such_chat') return;
        pushToast(t('develop.chat.closeFailed', { message: err instanceof Error ? err.message : '' }), 'danger');
      })
      .finally(() => {
        addingChat.current.delete(key);
        markPending(key, false);
      });
  }

  // The terminal needs an open worktree: not while none is chosen, a row is being opened (or failed
  // to open) or the lists are not settled. `App.tsx`'s keys read this and the dialogs' state from the store.
  // Also "a worktree is open" for `App.tsx` (the changes' `u` key): it is set from outside too. The terminal itself is not offered there (§98):
  // the panel and the footer's button follow `developTerminal`, and so do the terminal keys (`terminalBlocked()`).
  const terminalSessionId = attempt === null && selected !== null ? selected.session.id : null;

  // The right rail and panels (§68 「画面」): for the worktree that is open and has a pull request.
  const prRow = attempt === null && selected !== null && developRowHasPrTarget(selected) ? selected : null;
  const prSessionId = prRow?.session.id ?? null;
  // The worktree's changes (§69): shown in the middle instead of the chat, for the worktree that is open (not one being
  // made or that failed to open). The flag is the store's and one for every worktree.
  const changesOpen = useAppStore((s) => s.developDiffOpen);
  const setChangesOpen = useAppStore((s) => s.setDevelopDiffOpen);
  const resetChangesView = useAppStore((s) => s.resetDevelopDiffView);
  const setRange = useAppStore((s) => s.setDevelopRange);
  const changesRow = attempt === null && !waiting && selected !== null ? selected : null;
  const changesShown = changesOpen && changesRow !== null;
  const changesSessionId = changesRow?.session.id ?? null;
  const pickedRange = useAppStore((s) => (changesSessionId === null ? undefined : s.developRanges[changesSessionId]));
  // What the server said about the pull request (409 `no_pull_request` for `Unpushed`) holds until the session list's pull request
  // signature moves; the reader's pick is left as it was, so `Unpushed` comes back with the target (§69 「範囲」).
  const [noPr, setNoPr] = useState<{ id: number; signature: string } | null>(null);
  const changesPrSignature = changesRow === null ? null : prTargetSignature(changesRow.session);
  const serverNoPr = noPr !== null && noPr.id === changesSessionId && noPr.signature === changesPrSignature;
  const hasPrTarget = prRow !== null && !serverNoPr;
  // `Files` is the wide screen's (§103); it reads the snapshot `Branch` takes.
  const range = effectiveRange(pickedRange, hasPrTarget, !narrow);
  const changes = useWorktreeChanges({
    sessionId: changesSessionId,
    range: snapshotRange(range),
    view: range,
    enabled: changesShown,
    busy: sessionBusy(status.data, changesSessionId),
    prHeadSha: changesRow === null || prRow === null ? null : (sessionPrTarget(changesRow.session)?.headSha ?? null),
  });
  const snapshot = useMemo(
    () => (changes.data === null ? null : { base: changes.data.base_sha, tree: changes.data.tree_sha }),
    [changes.data],
  );
  const noPullRequest = changes.error instanceof ApiError && changes.error.code === 'no_pull_request';
  if (noPullRequest && changesSessionId !== null && changesPrSignature !== null && !serverNoPr) setNoPr({ id: changesSessionId, signature: changesPrSignature });
  // Another worktree: the changes' own file-keyed state (selection, history, folds, peeks) is thrown away (§69).
  const seenChangesSession = useRef(changesSessionId);
  useEffect(() => {
    const before = seenChangesSession.current;
    seenChangesSession.current = changesSessionId;
    if (changesOpen && before !== changesSessionId && before !== null) resetChangesView();
  }, [changesSessionId, changesOpen, resetChangesView]);
  // Leaving the mode puts Review's state back in the same update (`enterMode`); this only catches the screen going away otherwise.
  useEffect(() => () => useAppStore.getState().setDevelopDiffOpen(false), []);
  // The changes replace the chat: focus follows (a hidden chat's input must not keep it; WKWebView does not focus a clicked
  // button), and goes back to the chat's input when they close. Not on the first render.
  const changesWasShown = useRef(changesShown);
  const changesViewSeen = useRef(narrowView);
  useLayoutEffect(() => {
    const was = changesWasShown.current;
    changesWasShown.current = changesShown;
    const viewBefore = changesViewSeen.current;
    changesViewSeen.current = narrowView;
    if (was === changesShown) return;
    // The screen changed in the same render (a row chosen with the changes left open): the focus is the screen change's (`←`), not the toggle's.
    if (narrow && viewBefore !== narrowView) return;
    const active = document.activeElement;
    const adrift = active === null || active === document.body;
    if (narrow) {
      // The narrow screen: the focus stays on the header's `Changes` / `Chat` button, which is where the tap was (iOS does not focus a tapped
      // button). Never the chat's input: that would raise the soft keyboard on every return from the changes (§98).
      // Also from the hidden chat's input (typing, then Changes): a hidden box must not keep it.
      if (adrift || (changesShown && document.querySelector('[data-develop-chat]')?.contains(active))) document.querySelector<HTMLElement>('[data-narrow-develop-toggle]')?.focus({ preventScroll: true });
      return;
    }
    if (changesShown) {
      const chatEl = document.querySelector('[data-develop-chat]');
      // The scrolling pane when it is there (Space, PageDown and the arrows move it), else the box around it while it loads
      // (`DevelopChanges` hands the focus on when the pane arrives).
      if (adrift || chatEl?.contains(active)) {
        const target = document.querySelector<HTMLElement>('[data-develop-changes] [data-diff-scroll]') ?? document.querySelector<HTMLElement>('[data-develop-changes]');
        target?.focus({ preventScroll: true });
      }
    } else if (adrift) {
      document.querySelector<HTMLElement>(CHAT_INPUT)?.focus({ preventScroll: true });
    }
  }, [changesShown, narrow, narrowView]);
  // The pull request's panels (Details, Conversation, Checks), their pop-outs and the stack chip are PR operations (§68): not offered from outside (§98). The
  // rail itself stays while the changes show, with the diff's panels (Files, Calls, Usages).
  // The narrow screen draws no rail (§98): Files is its own sheet, Calls and Usages are not offered, so the changes make no panel there.
  const panelContext: DevelopPanelContext = { diff: changesShown && !narrow, pr: canRail && prRow !== null };
  const railShown = developRailShown(panelContext);
  const panelAvailable = railShown;
  const savedPanel = useAppStore((s) => s.developPanel);
  const panelWidth = useAppStore((s) => s.developPanelWidth);
  const windowWidth = useAppStore((s) => s.windowWidth);
  const closeDevelopPanel = useAppStore((s) => s.closeDevelopPanel);
  const setPanelAvailable = useAppStore((s) => s.setDevelopPanelAvailable);
  const diffCovered = useAppStore(selectDiffCovered);
  // Beside the chat while it keeps 400px, else a card over it; nothing while the worktree has no pull request and the
  // changes are not shown (the saved value is left alone, and a panel this screen hides now is drawn closed, §69).
  // While the panel's resizer is dragged the form it had at the start is kept (§68 「並べる・重ねる」); it is judged afresh on release.
  const panelOpen = panelAvailable && effectiveDevelopPanel(savedPanel, panelContext) !== null;
  const dragForm = useAppStore((s) => s.developPanelDragForm);
  const panelForm = panelOpen && dragForm !== null ? dragForm : developPanelForm(panelOpen, windowWidth, width, panelWidth);
  useSidebarCardEscape(panelForm === 'card', closeDevelopPanel);
  // The focus goes back to the chat's input (or the diff, while it shows) when the panel closes under it (docs/design.md §13).
  const panelPairRef = useRef<HTMLDivElement>(null);
  useReturnFocusWhenSidebarCloses(panelForm, panelPairRef, changesShown ? '[data-diff-scroll]' : CHAT_INPUT);
  // The panel and its shell go away altogether when the worktree has no pull request: if the focus was in it, it goes
  // to the chat's input too (it would fall to the page otherwise). `focusInPanel` is the last focus move's answer.
  const focusInPanel = useRef(false);
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      focusInPanel.current = panelPairRef.current?.contains(e.target as Node) ?? false;
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);
  const hadPanel = useRef(panelAvailable);
  useLayoutEffect(() => {
    const had = hadPanel.current;
    hadPanel.current = panelAvailable;
    if (!had || panelAvailable || !focusInPanel.current) return;
    focusInPanel.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) document.querySelector<HTMLElement>(CHAT_INPUT)?.focus({ preventScroll: true });
  }, [panelAvailable]);
  const [railEl, setRailEl] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setPanelAvailable(panelAvailable);
    return () => setPanelAvailable(false);
  }, [panelAvailable, setPanelAvailable]);
  // The panels the rail draws now: what `b` chooses from (§69).
  const setPanelsShown = useAppStore((s) => s.setDevelopPanelsShown);
  const shownKey = DEVELOP_PANEL_ORDER.filter((id) => !developPanelHidden(id, panelContext)).join(',');
  useEffect(() => {
    setPanelsShown(shownKey === '' ? [] : (shownKey.split(',') as DevelopPanelId[]));
  }, [shownKey, setPanelsShown]);
  // The pop-outs' open flags and the re-run's watch are the store's (the Review mode's too): they belong to the
  // worktree's pull request and the screen that mounts them, so they are reset when this screen comes or goes, or the
  // worktree changes (a stuck flag would cover and dim the header, a watch would poll another worktree's list).
  useEffect(() => {
    const reset = () => {
      const state = useAppStore.getState();
      state.setConversationDialogOpen(false);
      state.setCheckDialogRunId(null);
      state.setChecksRerunAt(null);
    };
    reset();
    return reset;
  }, [prSessionId]);
  // No SSE here (§59): the 30-second session list is what says the pull request moved (a new head, a new state),
  // and the worktree's PR-side queries are read again then (§68 「取り直し」).
  const prSignature = prRow === null ? null : prTargetSignature(prRow.session);
  useEffect(() => {
    if (prSessionId === null || prSignature === null) return;
    const before = seenPrSignatures.get(prSessionId);
    seenPrSignatures.set(prSessionId, prSignature);
    if (before !== undefined && before !== prSignature) {
      // Not the merge box: `MergeDialog` reads it itself, and its delayed re-read after a write must not be skipped.
      void qc.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'session' && q.queryKey[1] === prSessionId && q.queryKey[2] !== 'merge',
      });
    }
  }, [prSessionId, prSignature, qc]);
  // A delete request for a row the list does not have (it is the clone's, or gone) is dropped at once, so it cannot open later.
  useEffect(() => {
    if (deleteRequest !== null && settled && requestedRow === null) setDeleteRequest(null);
  }, [deleteRequest, settled, requestedRow, setDeleteRequest]);
  // An open from outside (`?session=` and the like, §62) while the screen is narrow lands on the chat, not on the list. Once per open.
  useEffect(() => {
    if (openNonce === 0 || openNonce === lastNarrowNonce) return;
    lastNarrowNonce = openNonce;
    if (narrow) {
      useAppStore.getState().setDevelopDiffOpen(false);
      setNarrowView('chat');
    }
  }, [openNonce, narrow, setNarrowView]);
  // A change of screen leaves the focus on a button that is gone (the tapped row, `←`): it goes to the row that was chosen when back on the list, and
  // to `←` when on a chat (not to the input, which raises the keyboard). Not on the first render.
  const seenNarrowView = useRef<string | null>(null);
  useLayoutEffect(() => {
    const was = seenNarrowView.current;
    const now = narrow ? narrowView : null;
    seenNarrowView.current = now;
    if (was === null || now === null || was === now) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.isConnected) return;
    const target = now === 'list' ? 'nav button[aria-current="true"]' : '[data-narrow-develop-header] button';
    document.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
  }, [narrow, narrowView]);
  // The chat of a worktree that is gone (deleted on the Mac, say) leaves nothing to show: back to the list. Only once the lists are read.
  useEffect(() => {
    // `resolveDevelopSelection` falls to the first row when the remembered worktree is gone: on the narrow screen that would silently show (and send to) another worktree.
    const gone = attempt === null && remembered !== null && !rememberedKnown;
    if (narrow && narrowView === 'chat' && settled && statusSettled && !waiting && creatingSelected === null && botId === null && standaloneId === null && (gone || (selected === null && shownRow === null))) setNarrowView('list');
  }, [narrow, narrowView, settled, statusSettled, waiting, selected, shownRow, creatingSelected, botId, standaloneId, attempt, remembered, rememberedKnown, setNarrowView]);
  // The Files sheet and the "⋯" menu belong to the narrow chat / changes: gone with them (the sheet is Review's too, `narrowListOpen`).
  const onNarrowChat = narrow && narrowView === 'chat';
  useEffect(() => {
    if (!onNarrowChat || !changesShown) setNarrowListOpen(false);
    if (!onNarrowChat || changesShown) setNarrowMenuOpen(false);
  }, [onNarrowChat, changesShown, setNarrowListOpen, setNarrowMenuOpen]);
  useEffect(
    () => () => {
      useAppStore.getState().setNarrowListOpen(false);
      useAppStore.getState().setDevelopNarrowMenuOpen(false);
    },
    [],
  );
  const dialogOpen = newOpen || addRepoOpen || deleting !== null || newBotOpen || renamingChat !== null || deletingChat !== null || editingBot !== null || deletingBot !== null || schedulesBot !== null || githubBot !== null || lookBot !== null || memoryBot !== null;
  const setTerminalSession = useAppStore((s) => s.setDevelopTerminalSession);
  const setDialogOpen = useAppStore((s) => s.setDevelopDialogOpen);
  useEffect(() => {
    setTerminalSession(terminalSessionId);
  }, [terminalSessionId, setTerminalSession]);
  useEffect(() => {
    setDialogOpen(dialogOpen);
  }, [dialogOpen, setDialogOpen]);
  useEffect(
    () => () => {
      setTerminalSession(null);
      setDialogOpen(false);
      setDeleteRequest(null);
    },
    [setTerminalSession, setDialogOpen, setDeleteRequest],
  );

  // The list and the middle are drawn by the wide screen's columns and by the narrow screen's full screens alike (docs/design.md §98).
  const listEl = (
    <DevelopList
      groups={groups}
      selectedId={attempt === null ? selectedId : null}
      selectedChatId={selectedChatId}
      selectedCreatingKey={attempt === null && creatingSelected !== null && !creatingSelected.failed ? creatingSelected.key : null}
      pendingRepoId={attempt?.row.repoId ?? null}
      onSelect={selectRow}
      collapsedRepos={developCollapsedRepos}
      onToggleRepo={(repoId) => setDevelopRepoCollapsed(repoId, !developCollapsedRepos.has(repoId))}
      collapsedSections={developCollapsedSections}
      loaded={loaded}
      onToggleSection={(section) => setDevelopSectionCollapsed(section, !developCollapsedSections.has(section))}
      onNew={canCreate ? () => {
        setNewRepoId(null);
        setNewOpenAt(openNonce);
      } : undefined}
      onNewIn={canCreate ? (repoId) => {
        setNewRepoId(repoId);
        setNewOpenAt(openNonce);
      } : undefined}
      onDelete={canDelete ? (row) => setDeleting({ row, nonce: openNonce }) : undefined}
      onDeleteRepo={canDelete ? (group) => void handleDeleteRepo(group) : undefined}
      onAddChat={canChats ? addChat : undefined}
      onCloseChat={canChats ? closeChatOf : undefined}
      onReorder={canReorder ? (change) => void reorder(change) : undefined}
      pending={pending}
      standalone={!canStandalone ? undefined : {
        chats: standaloneChats.data,
        selectedChatId: attempt === null ? standaloneId : null,
        onSelect: (chat) => selectStandalone(chat.id),
        // No dialog: the server makes the chat (or gives back the empty one) and it is chosen at once. A second press while the first is answered sends nothing.
        onNew: () => {
          if (creatingChat.current) return;
          creatingChat.current = true;
          createStandalone()
            .then((chat) => {
              setDevelopSectionCollapsed('chats', false);
              selectStandalone(chat.id);
            })
            .catch((err: unknown) => pushToast(t('chats.new.failed', { message: err instanceof Error ? err.message : '' }), 'danger'))
            .finally(() => {
              creatingChat.current = false;
            });
        },
        onRename: (chat) => setRenamingChat({ chat, nonce: openNonce }),
        // `mutateAsync`, as the bots': one `useMutation` serves every chat. A chat that is gone already (404) says nothing.
        onOpenFolder: (chat) => {
          openChatFolder(chat.id).catch((err: unknown) => {
            if (!isStandaloneGone(err)) pushToast(standaloneOpenFolderErrorText(err, t), 'danger');
          });
        },
        onDelete: (chat) => setDeletingChat({ chat, nonce: openNonce }),
      }}
      bots={!canBots ? undefined : {
        bots: bots.data,
        selectedBotId: attempt === null ? botId : null,
        onSelect: (bot) => selectBot(bot.id),
        onNew: () => setNewBotOpenAt(openNonce),
        onSchedules: (bot) => setSchedulesBot({ bot, nonce: openNonce }),
        onGithub: (bot) => setGithubBot({ bot, nonce: openNonce }),
        onLookAround: (bot) => setLookBot({ bot, nonce: openNonce }),
        onMemory: (bot) => setMemoryBot({ bot, nonce: openNonce }),
        onEdit: (bot) => setEditingBot({ bot, nonce: openNonce }),
        // `mutateAsync`: one `useMutation` serves every bot, and `mutate`'s callbacks run for the last call only. A bot that is gone already
        // (404) says nothing: the list is read again by the hook.
        onOpenFolder: (bot) => {
          openBotFolder(bot.id).catch((err: unknown) => {
            if (!isBotGone(err)) pushToast(openFolderErrorText(err, t), 'danger');
          });
        },
        onNewChat: (bot) => {
          // A second press while the first is answered sends nothing.
          if (newChatting.current.has(bot.id)) return;
          newChatting.current.add(bot.id);
          newBotChat(bot.id)
            .catch((err: unknown) => {
              if (!isBotGone(err)) pushToast(t('bots.newChat.failed', { message: err instanceof Error ? err.message : '' }), 'danger');
            })
            .finally(() => newChatting.current.delete(bot.id));
        },
        onDelete: (bot) => setDeletingBot({ bot, nonce: openNonce }),
      }}
    />
  );
  const mainContent = (
    <>
      {attempt !== null && attempt.error === null ? (
        <div className={styles.empty} role="status">
          <p className={styles.emptyText}>{t('develop.clone.opening')}</p>
        </div>
      ) : attempt !== null ? (
        <div className={styles.empty}>
          <p className={styles.emptyError} role="alert">
            {attempt.error}
          </p>
        </div>
      ) : creatingSelected !== null && !creatingSelected.failed ? (
        // The chosen row is a worktree being made (§59 「作成を裏で進める」): a spinner, the sentence and the name.
        <DevelopCreating name={creatingSelected.name} />
      ) : standaloneId !== null ? (
        chatRow !== undefined || chatUnlisted ? (
          // The chat alone (§104): no rail, no terminal, no changes.
          <div className={styles.chatArea}>
            <div className={styles.chat} data-develop-chat>
              <StandaloneChatView chatId={standaloneId} readableWidth />
            </div>
          </div>
        ) : (
          <div className={styles.empty} role="status">
            <p className={styles.emptyText}>{t('develop.clone.opening')}</p>
          </div>
        )
      ) : botId !== null ? (
        botRow !== undefined || botUnlisted ? (
          // The bot's chat alone (§76): no rail, no terminal, no changes.
          <div className={styles.chatArea}>
            <div className={styles.chat} data-develop-chat>
              <BotChat botId={botId} readableWidth />
            </div>
          </div>
        ) : (
          <div className={styles.empty} role="status">
            <p className={styles.emptyText}>{t('develop.clone.opening')}</p>
          </div>
        )
      ) : waiting ? (
        <div className={styles.empty} role="status">
          <p className={styles.emptyText}>{t('develop.clone.opening')}</p>
        </div>
      ) : selected !== null ? (
    <>
          {/* The pop-outs (§68) cover the chat only, like the diff area's in the Review mode (§48): the chat is
              covered under them and they sit beside it, in `.chatArea`. */}
          <div className={styles.chatArea}>
            {/* The chat is hidden, not unmounted, while the changes show (§69 「入口」): its connection and process stay. */}
            <div className={changesShown ? `${styles.chat} ${styles.chatHidden}` : styles.chat} data-develop-chat {...coveredProps(prRow !== null && diffCovered)}>
              <ClaudeChat sessionId={selected.session.id} chatId={chatPropId} draftChatId={selected.chatId ?? undefined} draftDefault={selected.chatId !== null && selected.chatId === firstChatId} readableWidth terminalScope="develop" />
            </div>
            {changesShown && changesRow !== null && (
              <DevelopChanges
                sessionId={changesRow.session.id}
                range={range}
                canFiles={!narrow}
                hasPrTarget={hasPrTarget}
                onRange={(r) => {
                  setRange(changesRow.session.id, r);
                  // Choosing a range on the band opens the rail's Files panel, in place of any other one open (Calls, say): the file list
                  // follows the range, and on `Files` the tree is where a file is chosen (§103). Not on a worktree switch or a return from
                  // the narrow screen.
                  const shownPanel = effectiveDevelopPanel(useAppStore.getState().developPanel, panelContext);
                  if (panelAvailable && shownPanel !== 'files') {
                    useAppStore.getState().toggleDevelopPanel('files', shownPanel);
                  }
                }}
                baseName={baseBranchName(changesRow.session.base_ref)}
                headUnborn={changesRow.session.head_unborn}
                changes={changes}
                busy={sessionBusy(status.data, changesRow.session.id)}
                // The chat the notes go to is the one open: its name, else the worktree's when it is the only one (§103 「送る」).
                chatName={changesRow.title.trim() !== '' ? changesRow.title : changesRow.chatCount >= 2 ? t('develop.chat.untitled') : changesRow.name}
                covered={prRow !== null && diffCovered}
                diffKeys={diffKeys}
              filesButton={narrow ? <NarrowFilesButton /> : undefined}
              />
            )}
            {canRail && prRow !== null && (
              <DevelopScopeProvider value>
                <ConversationDialog sessionId={prRow.session.id} />
                <CheckRunDialog sessionId={prRow.session.id} />
              </DevelopScopeProvider>
            )}
          </div>
          {canTerminal && <TerminalPanel sessionId={selected.session.id} scope="develop" />}
    </>
      ) : (
        <div className={styles.empty}>
          {noRepos && <p className={styles.emptyText}>{t('develop.empty.noRepos')}</p>}
          {loaded && !noRepos && !anyRow && <p className={styles.emptyText}>{t('develop.empty.noWorktrees')}</p>}
          {loaded && !noRepos && anyRow && <p className={styles.emptyText}>{t('develop.empty.choose')}</p>}
          {!canCreate ? null : noRepos ? (
            <Button variant="primary" onClick={() => setAddRepoOpenAt(openNonce)}>
              {t('newSession.newRepository')}
            </Button>
          ) : (
            <Button
              variant="primary"
              onClick={() => {
                setNewRepoId(null);
                setNewOpenAt(openNonce);
              }}
            >
              {t('develop.new')}
            </Button>
          )}
        </div>
      )}
    </>
  );

  return (
    // The changes (§69) are read from the worktree's snapshot, under their own source and search (Review's, above, is the
    // other session's): `readOnly` only while they show, so the chat and the rest read as before.
    <DiffSourceProvider readOnly={changesShown} commit={null} snapshot={snapshot}>
    <SearchProvider sessionId={changesShown ? (changesSessionId ?? undefined) : undefined}>
    <div className={styles.screen}>
      {narrow ? (
        // A full screen of its own over the window (docs/design.md §98), as the narrow sheets are (§92): its height is the visible part above the soft keyboard
        // (`--vvh`, `lib/narrowKeyboard.ts`) and the safe area (§95) is its padding.
        <div className={styles.narrowScreen} data-narrow-develop data-narrow-view={narrowView === 'list' ? 'list' : changesShown ? 'changes' : 'chat'}>
          {narrowView === 'list' ? (
            <>
              <div className={styles.narrowTop}>
                <HeaderModeToggle />
              </div>
              <div className={styles.narrowList}>{listEl}</div>
            </>
          ) : (
            <>
              <NarrowDevelopHeader
                name={shownRow !== null ? shownRow.name : chatRow !== undefined ? standaloneDisplayTitle(chatRow, t) : null}
                title={shownRow?.path}
                pr={
                  headerPr === null ? undefined : (
                    <BranchPrBadge pr={headerPr} href={headerRepo === undefined ? undefined : branchPrUrl(headerRepo.owner, headerRepo.name, headerPr.number)} />
                  )
                }
                view={changesShown ? 'changes' : 'chat'}
                changesCount={changes.data?.files}
                canToggle={changesRow !== null}
                onBack={() => {
                  // The changes are one flag for every worktree (§69): the list is left with them closed, so another worktree opens on its chat.
                  if (changesOpen) setChangesOpen(false);
                  setNarrowView('list');
                }}
                onToggle={() => setChangesOpen(!changesOpen)}
                menuOpen={narrowMenuOpen}
                onMenu={() => setNarrowMenuOpen(!narrowMenuOpen)}
              />
              <div className={styles.narrowBody}>
                <main className={styles.main}>{mainContent}</main>
                {/* The changes' file list is the Files sheet of the narrow Review (§92), over the diff and under the header. */}
                {changesShown && changesRow !== null && <NarrowList sessionId={changesRow.session.id} develop />}
              </div>
            </>
          )}
        </div>
      ) : (
        <>
        <InHeaderSlot>
          <div className={styles.headerBar}>
            <HeaderModeToggle />
            {attempt === null && chatRow !== undefined && (
              <div className={styles.headerInfo}>
                <span className={styles.headerName} title={standaloneDisplayTitle(chatRow, t)}>
                  {standaloneDisplayTitle(chatRow, t)}
                </span>
              </div>
            )}
            {attempt === null && botRow !== undefined && (
              <div className={styles.headerInfo}>
                <span className={styles.headerAvatar}>
                  <BotAvatar bot={botRow} size={20} />
                </span>
                <span className={styles.headerName} title={botRow.display}>
                  {botRow.name}
                </span>
              </div>
            )}
            {shownRow !== null && (
              <div className={styles.headerInfo}>
                <span className={styles.headerName} title={shownRow.path}>
                  {shownRow.name}
                </span>
                {!shownRow.isClone && !developRowIsPullRequest(shownRow) && (
                  <span className={styles.headerBranch} title={t('develop.header.branch', { branch: shownRow.branch })}>
                    {shownRow.branch}
                  </span>
                )}
                {headerPr !== null && (
                  <BranchPrBadge pr={headerPr} href={headerRepo === undefined ? undefined : branchPrUrl(headerRepo.owner, headerRepo.name, headerPr.number)} />
                )}
                {/* §74: the stacked PR chip, right of the badge, for the row whose pull request the routes can work on (§68;
                    the same one as the badge). Not for a row with no session (being made, a clone not yet opened). */}
                {canRail && headerPr !== null && headerRepo !== undefined && shownRow.session !== null && developRowHasPrTarget(shownRow) && (
                  <DevelopStackChip
                    sessionId={shownRow.session.id}
                    repoId={shownRow.repoId}
                    prNumber={headerPr.number}
                    repo={{ owner: headerRepo.owner, name: headerRepo.name }}
                  />
                )}
              </div>
            )}
            {/* The merge entrance (§68 「ヘッダーのマージの入口と片付け」) and, to its right, Open in Review (docs/design.md §59
                「Develop のワークツリーを Review で開く」: a branch session's PR session (made when missing), a PR session itself,
                in the Review mode (`developSessionId` stays; Issue #1168). Disabled, not hidden, with no PR badge (`title` says
                so) and while the clone row has no session yet (being made or failed)). The merge button shows only with a pull
                request (Close and the draft switch are rows of the Details panel, §68). */}
            {shownRow !== null && (
              <div className={styles.headerEnd}>
                {changesRow !== null && (
                  <ChangesSwitch
                    open={changesShown}
                    count={changes.data?.files}
                    onToggle={() => {
                      // Opening the changes opens the rail's Files panel, in place of any other one open, as a range chosen on the
                      // band does (§103): the file list is where the changes are read from. Going back to the chat leaves the saved panel.
                      if (!changesOpen) useAppStore.getState().toggleDevelopPanel('files', null);
                      setChangesOpen(!changesOpen);
                    }}
                  />
                )}
                {prRow !== null && headerPr !== null && (
                  <MergeButton sessionId={prRow.session.id} state={developPrHeaderState(headerPr)} />
                )}
                {canOpenInReview && (
                  <IconButton
                    frame="outline"
                    tone="neutral"
                    className={styles.openInReview}
                    onClick={() => void openInReview()}
                    disabled={reviewTarget.action === 'disabled' || creatingSession}
                    label={t('develop.header.openInReview')}
                    title={reviewTarget.action === 'disabled' && reviewTarget.reason === 'noPr' ? t('develop.header.openInReviewNoPr') : t('develop.header.openInReview')}
                  >
                    <ReviewModeIcon size={14} />
                  </IconButton>
                )}
              </div>
            )}
            {/* The "…" menu (§18 「手動」, §59): always there, at the far right, with or without a row. */}
            {canSettings && <DevelopSettingsButton className={shownRow === null ? styles.appMenuAlone : undefined} />}
            <AppMenuButton />
          </div>
        </InHeaderSlot>
        <div className={styles.listColumn} style={{ width }}>
          <div className={styles.listBody}>{listEl}</div>
          {/* The feedback button (Issue #1476), the phone button (Issue #1548) and, in the app, the Chrome extension button (Issue #1570), side by side (§13, §59): Develop has no left rail, so they sit under the list, not scrolling with it. */}
          <div className={styles.listFooter}>
            <FeedbackButton />
            <RemoteAccessRailButton />
            <ChromeExtensionButton />
          </div>
        </div>
        <ListResizer />
        <main className={styles.main}>
          {mainContent}
        </main>
        </>
      )}
      {!narrow && railShown && changesRow !== null && (
        <SidebarShell
          side="right"
          form={panelForm}
          width={panelWidth}
          showRail
          railRef={setRailEl}
          pairRef={panelPairRef}
          covered={diffCovered}
          resizer={<DevelopPanelResizer />}
        >
          <DevelopScopeProvider value>
            <SidebarPanels
              sessionId={changesRow.session.id}
              railHost={railEl}
              developContext={panelContext}
              // Per worktree: the filter and the opened directories are not carried over to another one.
              filesPanel={range === 'files' ? <DevelopFilesTree key={changesRow.session.id} sessionId={changesRow.session.id} /> : undefined}
            />
          </DevelopScopeProvider>
        </SidebarShell>
      )}
      {(newOpen || prRequest !== null) && (
        <NewWorktreeDialog
          key={prRequest?.nonce ?? 'new'}
          initialRepoId={prRequest?.repoId ?? newRepoId ?? selected?.session.repo_id}
          initialBranch={prRequest === null ? undefined : `#${prRequest.prNumber}`}
          onClose={() => {
            setNewOpenAt(null);
            setNewRepoId(null);
            clearPrRequest();
          }}
          onCreating={(key, name, repoId) => {
            // The dialog has closed and the creation runs in the background: its placeholder row is chosen.
            pickSeq.current += 1;
            wantedRepo.current = null;
            wantedNonce.current = null;
            setAttempt(null);
            useAppStore.getState().selectDevelopCreating(key, name, repoId);
            // The row being made is to be seen (§59 「リポジトリごとに畳む」).
            setDevelopRepoCollapsed(repoId, false);
            setDevelopSectionCollapsed('worktrees', false);
            setNewOpenAt(null);
            setNewRepoId(null);
            clearPrRequest();
          }}
          onCreated={(session) => {
            // Made (or an existing one opened) from the dialog: its branch's PR is looked up once, as for any chosen row.
            if (session.kind.type === 'local_branch') refreshBranchPr({ sessionId: session.id });
            pickSeq.current += 1;
            setDevelopSessionId(session.id);
            // An existing worktree opened from the dialog (a PR whose branch has one, `Open`) is to be seen as well.
            setDevelopRepoCollapsed(session.repo_id, false);
            setDevelopSectionCollapsed('worktrees', false);
            setNewOpenAt(null);
            setNewRepoId(null);
            clearPrRequest();
          }}
        />
      )}
      {addRepoOpen && (
        // Registered: the list shows its heading and default-branch row; nothing is chosen for the reader.
        <NewRepositoryDialog
          onClose={() => setAddRepoOpenAt(null)}
          onAdded={(id) => {
            setLastRepoId(id);
            setAddRepoOpenAt(null);
          }}
        />
      )}
      {deleting !== null && (
        <DeleteWorktreeDialog
          row={deleting}
          onClose={() => {
            setDeleting(null);
            setDeleteRequest(null);
          }}
        />
      )}
      {newBotOpen && (
        <NewBotDialog
          onClose={() => setNewBotOpenAt(null)}
          onCreated={(bot) => {
            setNewBotOpenAt(null);
            setDevelopSectionCollapsed('bots', false);
            selectBot(bot.id);
          }}
        />
      )}
      {renamingChat !== null && <RenameStandaloneDialog key={renamingChat.id} chat={renamingChat} onClose={() => setRenamingChat(null)} />}
      {deletingChat !== null && <DeleteStandaloneDialog chat={deletingChat} onClose={() => setDeletingChat(null)} />}
      {schedulesBot !== null && <SchedulesDialog bot={schedulesBot} onClose={() => setSchedulesBot(null)} />}
      {githubBot !== null && <GithubDialog bot={githubBot} onClose={() => setGithubBot(null)} />}
      {lookBot !== null && <LookAroundDialog key={lookBot.id} bot={lookBot} onClose={() => setLookBot(null)} />}
      {memoryBot !== null && <MemoryDialog key={memoryBot.id} bot={memoryBot} onClose={() => setMemoryBot(null)} />}
      {editingBot !== null && <EditBotDialog key={editingBot.id} bot={editingBot} onClose={() => setEditingBot(null)} />}
      {deletingBot !== null && <DeleteBotDialog bot={deletingBot} onClose={() => setDeletingBot(null)} />}
      {!narrow && <UsageFooter terminal={terminalSessionId !== null} reviewChip={reviewChip} />}
    </div>
    </SearchProvider>
    </DiffSourceProvider>
  );
}
