import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '../../api/client';
import { useSessionEvents } from '../../api/events';
import {
  keys,
  useCommits,
  useFiles,
  useHeadReconcile,
  useCallMarksLspWatch,
  useLspStatus,
  useLspUpdates,
  fileDiffQueryOptions,
  useRecheckLanguageServers,
  useRefresh,
  useRepos,
  useResetFoldsForLayoutSwitch,
  useSession,
  useSetup,
  useThreads,
  useThreadsPolling,
  retrySession,
} from '../../api/queries';
import type { SessionEventsStatus } from '../../api/events';
import type { SessionInfo } from '../../api/types';
import { lineRowIndex, pendingOf } from '../../lib/comments';
import { unitAtRow } from '../../lib/decls';
import { alignUnlessVisible } from '../../lib/scrollReveal';
import type { ScrollAnchor as LandingAnchor } from '../../lib/history';
import { draftHomeOf, endOfDiffDraft } from '../../lib/lostDraft';
import { snapshotNoteRange } from '../../lib/worktreeNoteLines';
import { useWorktreeNotes } from '../../lib/worktreeNotesContext';
import { useThreadsPanelCards } from '../../lib/threadsPanelCards';
import { coveredProps } from '../../lib/useCoveredFocusGuard';
import { topFileSection, type FileSectionBox } from '../../lib/diffLayoutSwitch';
import { useDiffSource } from '../../lib/diffSource';
import {
  FALLBACK_HEADER_HEIGHT_PX,
  measureDiffPosition,
  paneHeaderHeight,
  recallDiffPosition,
  rememberDiffPosition,
  RestorePositionContext,
  pendingRestore,
  setPendingRestore,
} from '../../lib/diffPosition';
import type { PositionKey, RestoreRequest } from '../../lib/diffPosition';
import { fileDomId } from '../../lib/domId';
import { findEstimatedMarker } from '../../lib/estimatedHeight';
import { isRenderedMarkdownView } from '../../lib/paths';
import { buildFileTree, flattenFiles } from '../../lib/fileTree';
import { failedLspLanguages, headerNotices, sortNoticesBySeverity, warnedLspLanguages } from '../../lib/headerNotices';
import type { GithubSyncNotice, Notice } from '../../lib/headerNotices';
import { isHiddenByViewed } from '../../lib/hideViewed';
import { useT } from '../../i18n';
import { lspInstallStatusOverride } from '../../lib/lspInstall';
import { effectiveLspInstallState, installStateOnly, missingLspLanguages } from '../../lib/lspSetupNotice';
import { effectiveLspTrustState, lspTrustClearDelay } from '../../lib/lspTrust';
import { lspTrustAuthor, untrustedLspLanguages } from '../../lib/lspTrustNotice';
import { activeInstallIds, activeUpdates, applyLspUpdateOverrides, lspUpdateNoticeLanguages, runningUpdateIds } from '../../lib/lspUpdateNotice';
import { alignOnce, alignUnderHeader, isAligning } from '../../lib/scrollAlign';
import type { SectionHeightChange } from '../../lib/scrollCompensation';
import { scrollCompensation } from '../../lib/scrollCompensation';
import { captureVisibleScrollAnchor, findScrollAnchorElement, type ScrollAnchor } from '../../lib/sinceViewedScrollAnchor';
import { closeSession, diffDraftOfKind, selectIsNarrow, selectRendered, useAppStore, selectShownDiffLayout } from '../../store';
import { AllViewedIcon } from '../Icons/AllViewedIcon';
import { FileDiffSection, WAKE_MARGIN_PX } from './FileDiffSection';
import { EndDraftBlock } from './EndDraftBlock';
import { FileSectionShell, SHELL_HEADER_HEIGHT_VAR } from './FileSectionShell';
import { DiffFooter } from './DiffFooter';
import { NarrowHeaderBar } from './NarrowHeaderBar';
import { NarrowBarSlotContext } from './narrowBarSlot';
import { HeaderBar } from './HeaderBar';
import { hasSetupScriptRow } from '../../lib/setupScript';
import { SetupLogDialog } from '../SetupLogDialog/SetupLogDialog';
import { InHeaderSlot } from './HeaderSlot';
import { SessionUnavailable } from './SessionUnavailable';
import { useCan } from '../../lib/useCan';
import { StorybookDock } from './StorybookDock';
import { isModifierKey, setRevealLanding } from './useFocusOnOpen';
import styles from './DiffView.module.css';

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/**
 * The gap between cards (DiffView.module.css's `.scrollContent`), and the
 * same value as `.section`'s own `scroll-margin-top` (FileDiffSection.module.css)
 * — kept as one named constant since the trailing-spacer math below has to
 * stay in sync with both: `scrollIntoView({ block: 'start' })` on a card
 * with `scroll-margin-top` aligns the viewport top `CARD_GAP_PX` *above*
 * the card (not flush with it, the way it would without that CSS property)
 * — so reaching that aligned position for the very LAST card needs that
 * much LESS extra scrollable room below it than a flush alignment would,
 * and `.scrollContent`'s own trailing `padding` (also `CARD_GAP_PX`)
 * supplies part of that room by itself already. Both add up to twice this
 * value less spacer needed overall — see the spacer element itself, below.
 */
const CARD_GAP_PX = 12;

/**
 * How long the scroll-to-file effect (below) keeps "following" the target
 * section — re-running `scrollIntoView` whenever a `ResizeObserver` on the
 * content wrapper fires, as long as the user hasn't scrolled on their own
 * in the meantime — after the initial jump. Long enough that sections
 * above the target (still loading their own diffs, possibly newly admitted
 * into range by the jump itself) have settled; short enough that this
 * doesn't linger fighting a scroll from much later, on the rare
 * still-resizing straggler.
 */
const FOLLOW_TARGET_MS = 2000;

/**
 * Calls `onInput` on the reader's wheel / touch / pointer / key input on the pane (capture, passive); returns the remover.
 * `counts` can leave an event out (the 50ms wait ignores what `isNotReaderMovingAway` says: a modifier key alone, and a key or click inside the kept draft's editor).
 */
function listenToReaderInput(paneEl: HTMLElement, onInput: () => void, counts?: (e: Event) => boolean): () => void {
  const listenerOptions = { capture: true, passive: true } as const;
  const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
  const listener = (e: Event) => {
    if (counts && !counts(e)) return;
    onInput();
  };
  for (const type of events) paneEl.addEventListener(type, listener, listenerOptions);
  return () => {
    for (const type of events) paneEl.removeEventListener(type, listener, listenerOptions);
  };
}

/**
 * Input that is not the reader moving away from a kept draft's reveal (§16 「残った下書きへ寄せる」): a modifier key alone, and a key or
 * click inside the draft's editor (its `[data-draft-root]`, else the editor itself). Tab, PageUp and PageDown can take the focus out of the
 * editor or move the screen, so they count even there; so do wheel and touch.
 * The 50ms wait of a file-level landing (§11 「ファイル単位の着地の追従」, any selection, not only a kept draft's) uses it too.
 */
function isNotReaderMovingAway(paneEl: HTMLElement, e: Event): boolean {
  if (e.type === 'keydown' && isModifierKey((e as KeyboardEvent).key)) return true;
  const movesAway = e.type === 'keydown' && ['Tab', 'PageUp', 'PageDown'].includes((e as KeyboardEvent).key);
  if (!movesAway && (e.type === 'keydown' || e.type === 'pointerdown')) {
    const editor = paneEl.querySelector<HTMLElement>('[data-comment-editor]');
    const root = editor ? (editor.closest<HTMLElement>('[data-draft-root]') ?? editor) : null;
    if (root && e.target instanceof Node && root.contains(e.target)) return true;
  }
  return false;
}

/**
 * How long a `'connecting'` connection status is given before the header
 * bar's "Live updates off" chip appears for it — `headerNotices` itself is
 * a pure function with no notion of elapsed time, so this grace period is
 * applied here, by substituting `'open'` for `'connecting'` when calling it
 * (see `effectiveConnectionStatus` below) for as long as the timer hasn't
 * fired. Long enough that the ordinary, brief `EventSource` handshake on
 * first opening a session never flashes the chip; short enough that a
 * connection that's genuinely stuck still gets flagged promptly. Doesn't
 * apply to `'error'`/`'closed'` — those are already definitive, not a
 * "still trying" state, so they show immediately.
 */
const CONNECTING_GRACE_MS = 2000;

/**
 * How long a session's GitHub Viewed sync (docs/design.md §16 "GitHub
 * 連携") is given to be non-`clean` (`import`/`pending`) before the header
 * bar's "GitHub sync waiting" chip appears — same pattern as
 * `CONNECTING_GRACE_MS`: `headerNotices` has no notion of elapsed time, so
 * this timer lives here and is passed in as `GithubSyncNotice.longPending`.
 * Long enough that the ordinary in-flight window between a Viewed toggle
 * and the syncer's next reconcile never flashes the chip; short enough that
 * a session genuinely waiting on a head mismatch or a slow syncer still
 * gets flagged promptly. Doesn't apply to an `error` — that shows
 * immediately (see `headerNotices`'s own doc).
 */
const SYNC_GRACE_MS = 5000;

interface Props {
  sessionId: number;
  /** `true` while `ConversationDialog`'s backdrop covers this pane
   * (docs/design.md §16 "Conversation" "ポップアウト") — that dialog isn't
   * truly modal (the sidebar stays usable, so it carries no `aria-modal`),
   * so this marks the header bar/diff content hidden underneath its
   * backdrop (`data-covered` and `aria-hidden`, not `inert`; Tab and focus
   * are kept out by `useCoveredFocusGuard`, docs/design.md §48「覆われた側に
   * `inert` を使わない」). `false` (the default) is the ordinary,
   * fully-interactive state with neither attribute. */
  covered?: boolean;
  /** The review-request chip in the header (Issue #497, docs/design.md §34):
   * passed on to `HeaderBar` as is; `App.tsx` owns the query and the dialog. */
  reviewRequestCount?: number;
  reviewRequestNewCount?: number;
  reviewRequestsOpen?: boolean;
  onOpenReviewRequests?: () => void;
  /** `'develop'`: the Develop screen's diff of a worktree snapshot (docs/design.md §69). The same pane — files,
   * diffs, the scroll follow — but no header bar (the Develop header is there), no footer, no live events
   * (§59: Develop reads no SSE) and no Storybook. */
  variant?: 'review' | 'develop';
  /** The message of an empty file list, in place of the Review ones (`develop`). */
  emptyText?: string;
  /** Part of every file section's key (`develop`): another worktree or range remounts the sections, a snapshot made
   * again under the same one keeps them (so the position and the open files stay). */
  resetKey?: string;
  /** Keeps where the reader was under this key (`develop`, §103): one place per worktree and range, put back when it is shown again
   * (§70). Without it the Develop diff remembers nothing. */
  positionKey?: string;
  /** A jump is waiting to land in this range (the Develop notes' list, docs/design.md §103): the position remembered for it is not put back, so the two do not compete. Read when a place is decided (mount, another key). */
  skipRestore?: boolean;
}

/** A restore request that no file took (its diff never loaded) is dropped after this long. */
const RESTORE_GIVE_UP_MS = 3000;

const NO_PATHS: ReadonlySet<string> = new Set();

export function DiffView({
  sessionId,
  covered = false,
  reviewRequestCount,
  reviewRequestNewCount,
  reviewRequestsOpen,
  onOpenReviewRequests,
  variant = 'review',
  emptyText,
  resetKey,
  positionKey,
  skipRestore = false,
}: Props) {
  const develop = variant === 'develop';
  // The narrow screen (docs/design.md §92): its own one-row header, and no footer (the `⚠ N` chip moves into the header).
  const narrow = useAppStore(selectIsNarrow);
  // Notice rows that are not offered from outside (§94); read here, before DiffView's early returns.
  const canPrPromote = useCan('prPromote');
  const canSetupLog = useCan('setupLog');
  const canSetupCheck = useCan('setupCheck');
  const canWorktreePrepare = useCan('worktreePrepare');
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null);
  const t = useT();
  const language = useAppStore((s) => s.language);
  const sessionQuery = useSession(sessionId);
  // Issue #356 (docs/design.md §1「clone の付け替え」): a `clone_missing` answer
  // means the repo list may be stale (loaded before the clone moved), so read it
  // again and the `Clone missing` mark shows right away.
  const queryClient = useQueryClient();
  const cloneMissingError = sessionQuery.error instanceof ApiError && sessionQuery.error.code === 'clone_missing';
  useEffect(() => {
    if (cloneMissingError) void queryClient.invalidateQueries({ queryKey: keys.repos() });
  }, [cloneMissingError, sessionQuery.errorUpdatedAt, queryClient]);
  const filesQuery = useFiles(sessionId);
  // docs/design.md §28: in Commits the same pane shows one commit's diff,
  // read-only — files, diffs and blobs come from the commit routes (through
  // `lib/diffSource.tsx`'s context, which every query hook reads).
  const { readOnly, commit, snapshot = null } = useDiffSource();
  // Commits' own graph: not for a Develop snapshot (§69), which has no commit.
  const commitsQuery = useCommits(sessionId, readOnly && !develop);
  const refresh = useRefresh(sessionId);
  // The language servers' status: feeds the notices below (setup, trust, failed, warned). The
  // footer's language-server column (docs/design.md §38) reads the same query, and `SplitDiff`'s
  // own instances poll the SAME query key, so none of them adds a network subscription.
  const lspStatusQuery = useLspStatus(sessionId);
  // docs/design.md §72: one watcher per session for the call marks (not one per file).
  // Not in Commits / Develop Changes (`readOnly`): their `lsp/status` is another scope's, and there are no marks.
  useCallMarksLspWatch(sessionId, readOnly ? undefined : lspStatusQuery.data);
  // Issue #130 stage 1 (docs/design.md §8's "Language Server が無いときの
  // 提案"): `missingLspLanguages` needs `useSetup()`'s own probe alongside
  // `lspStatusQuery`/`filesQuery` — reads the SAME cache `App.tsx`'s own
  // `useSetup()` call does (TanStack Query dedupes by key), so this adds no
  // second network request.
  const setupQuery = useSetup();
  // Issue #245 stage 3 review "d1": `store.ts`'s own shared slice now, not a
  // component-local `useState` (`lib/lspDismissed.ts`'s own doc) —
  // `CallsTree.tsx` reads the SAME `dismissedLspLanguages` for its own Calls
  // empty-state wording (review "m4"), and the two are siblings, not
  // parent/child.
  const dismissedLspLanguages = useAppStore((s) => s.dismissedLspLanguages);
  const dismissLspLanguage = useAppStore((s) => s.dismissLspLanguage);
  const recheckLanguageServers = useRecheckLanguageServers();
  const setLspInstallState = useAppStore((s) => s.setLspInstallState);
  // Issue #130 stage 2 (review fix "b4"): dismissing a language also drops
  // any `lib/lspInstall.ts` state for it — without this, a dismissed
  // language's confirm/running/success/error state could still make it
  // reappear via `keepActive` below the moment its own state changes
  // again, right after the reader just said "don't show".
  const handleDismissLspLanguage = useCallback(
    (id: string) => {
      dismissLspLanguage(id);
      setLspInstallState(id, undefined);
    },
    [dismissLspLanguage, setLspInstallState],
  );
  // Issue #130 stage 2 (review fix "b4"): languages with an active
  // `lib/lspInstall.ts` state are passed to `missingLspLanguages` as
  // `keepActive` — so a just-succeeded install's success body keeps
  // showing through its own fade-out (`LSP_INSTALL_SUCCESS_FADE_MS`) even
  // after `setup`'s own refetch has already flipped that language away
  // from "missing" — but `missingLspLanguages` itself still applies the
  // SAME dismissed/enabled/has-a-changed-file gate to those ids as to
  // every other language (see that function's own doc on `keepActive`):
  // an install started from `SetupPanel` for a language with no changed
  // file in THIS session's diff must not make its chip/section appear
  // here regardless.
  const lspInstallState = useAppStore((s) => s.lspInstall);
  // An update flow (Issue #1033) is not an install: it never makes the missing-server row appear.
  const activeLspInstallIds = useMemo(() => activeInstallIds(lspInstallState), [lspInstallState]);
  // Issue #1033 (docs/design.md §8 「入っている言語サーバーの更新」): the rows for a newer server version.
  const lspUpdatesQuery = useLspUpdates();
  const lspUpdateLater = useAppStore((s) => s.lspUpdateLater);
  const activeLspUpdates = useMemo(() => activeUpdates(lspInstallState), [lspInstallState]);
  const updatingIds = useMemo(() => runningUpdateIds(lspInstallState), [lspInstallState]);
  // A language whose update is running gets no "not installed" row even if setup reads it as missing meanwhile.
  const missingExcluded = useMemo(() => new Set([...dismissedLspLanguages, ...updatingIds]), [dismissedLspLanguages, updatingIds]);
  const filePaths = useMemo(() => (filesQuery.data ?? []).map((f) => f.path), [filesQuery.data]);
  const updateLanguages = lspUpdateNoticeLanguages(
    lspUpdatesQuery.data,
    setupQuery.data,
    lspStatusQuery.data,
    filePaths,
    lspUpdateLater,
    activeLspUpdates,
    updatingIds,
  );
  const missingLanguages = missingLspLanguages(
    setupQuery.data,
    lspStatusQuery.data,
    filePaths,
    missingExcluded,
    activeLspInstallIds,
  );
  // Issue #164 stage 2 (docs/design.md §8's "web: 信頼のチップとポップ
  // オーバー"): "Keep off" is stored per SESSION (`dismissedLspLanguages`
  // above is per LANGUAGE — the two track different things, but both live
  // in the shared store for the identical "siblings, not parent/child"
  // reason, review "b1"/"d1") — `lib/lspTrustDismissed.ts`'s own doc
  // explains why (`store.ts`'s `requestLspTrustPopover`, raised by `CallsTree`'s
  // `Turn on…`, clears an entry of the SAME set this chip reads).
  const keptOffTrustSessions = useAppStore((s) => s.lspTrustKeptOff);
  const keptOffTrust = keptOffTrustSessions.has(sessionId);
  // `keepOffLspTrust` itself (the action) is no longer read here —
  // `HeaderBar.tsx` calls it directly off the SAME store for its own
  // "Keep off" button, since it's a plain zustand action with nothing
  // DiffView-specific to compute first (unlike `keptOffTrustSessions`
  // above, which THIS component still needs for `untrustedLspLanguages`).
  const setLspTrustState = useAppStore((s) => s.setLspTrustState);
  const lspTrustState = useAppStore((s) => s.lspTrust);
  const rawTrustState = lspTrustState[sessionId];
  // Issue #164 review "c2" (generalized to "every covered language failed"
  // in Issue #245 stage 3 review "m2"): a `'started'` trust whose
  // language(s) have ALL since reported `'failed'` reads as idle (as if
  // trust had never been granted, in the UI's own sense) — derived HERE, at
  // render time, from data already at hand, rather than by clearing the
  // store entry on a timer the way the OLD version of this effect did (see
  // `effectiveLspTrustState`'s own doc for the full reasoning). The
  // `'lspFailed'` notice(s) in the footer's "⚠ N" list (`failedLanguages`,
  // further below) are what tell the reader why once this happens.
  const trustState = effectiveLspTrustState(rawTrustState, (id) => lspStatusQuery.data?.languages[id]?.state);
  // Same `keepActive` role as `activeLspInstallIds` above, but scoped to
  // just the language(s) this session's own trust flow (if any) is about —
  // usually one, but both Rust and Kotlin when the chip offered to trust
  // both at once (Issue #245 stage 3) — see `LspTrustNoticeLanguage`'s own
  // doc on why a `keepActive` entry's `state` can be anything other than
  // `'untrusted'`. Built from the EFFECTIVE state above, not the raw store
  // value — a `'started'` that's really `'failed'` must not keep the
  // chip/popover alive.
  const activeTrustLanguageIds = useMemo(
    () => (trustState && trustState.status !== 'error' ? new Set(trustState.languageIds) : new Set<string>()),
    [trustState],
  );
  const untrustedLanguages = untrustedLspLanguages(
    setupQuery.data,
    lspStatusQuery.data,
    filePaths,
    keptOffTrust,
    activeTrustLanguageIds,
  );
  // The ONE piece of this that genuinely needs a timer, not a render-time
  // derivation: actually CLEARS a `'started'` trust entry back out of the
  // store, once EVERY one of its languages reaches `'ready'` (fading out
  // after `LSP_INSTALL_SUCCESS_FADE_MS`, reusing the install success chip's
  // own fade — docs/design.md §8: "インストール成功と同じくチップごとフェード
  // で消す") or `'failed'` (immediately — Issue #164 review "m1", a
  // regression from "c2": `effectiveLspTrustState` alone only hides the
  // chip at RENDER time; without also clearing the store here, a stale
  // `'started'` entry survives every language failing forever, and a LATER
  // retry/restart moving one back to `'off'` would make `effectiveLspTrustState`
  // resurrect "Starting rust-analyzer" over a language nothing is actually
  // starting — see `lib/lspTrust.ts`'s `lspTrustClearDelay` for the full
  // reasoning, including why "every", not "any"). `lspTrustClearDelay` only
  // decides the delay (a pure function of each language's CURRENT state);
  // this effect still owns the actual timer/write, and re-checks (via
  // `useAppStore.getState()`) that the entry is STILL `'started'` right
  // before clearing it. Keyed on the RAW store state (not
  // `effectiveLspTrustState` above): if `lsp/status` somehow reported
  // `'failed'` and then `'ready'`/`'off'` in quick succession, this must
  // still fire off the raw `'started'` write, not a value this same render
  // already reinterpreted as idle. `DiffView` stays mounted across a
  // session switch (`App.tsx` never remounts it, just passes a new
  // `sessionId`), so this effect is a reasonable owner for the CURRENTLY
  // selected session — one known caveat: switching away to another session
  // before this one settles simply pauses this (nothing polls a
  // non-selected session's `lsp/status` either) until the reader switches
  // back, at which point a fresh fetch picks the real state up.
  // Issue #246 stage 3 review "n1": the languages the chip is offering
  // right now, so a trusted language that has left the diff (a head update)
  // stops holding the fade back — `null` until `setup`, `lsp/status` and
  // the file list have all loaded (e.g. right after a session switch).
  const shownTrustKey =
    (setupQuery.data || !canSetupCheck) && lspStatusQuery.data && filesQuery.data
      ? untrustedLanguages.map((l) => l.id).join(',')
      : null;
  const shownTrustLanguageIds = useMemo(
    () => (shownTrustKey === null ? null : new Set(shownTrustKey === '' ? [] : shownTrustKey.split(','))),
    [shownTrustKey],
  );
  // The effect below depends on the delay, not on `lsp/status`'s data: that is read every 2s while a
  // server works, and each new object would start the timer over.
  const trustClearDelay =
    rawTrustState?.status === 'started'
      ? lspTrustClearDelay(rawTrustState.languageIds, (id) => lspStatusQuery.data?.languages[id]?.state, shownTrustLanguageIds)
      : null;
  useEffect(() => {
    if (!rawTrustState || rawTrustState.status !== 'started' || trustClearDelay === null) return;
    const timer = setTimeout(() => {
      if (useAppStore.getState().lspTrust[sessionId]?.status === 'started') {
        setLspTrustState(sessionId, undefined);
      }
    }, trustClearDelay);
    return () => clearTimeout(timer);
  }, [rawTrustState, trustClearDelay, sessionId, setLspTrustState]);
  // 2026-09-29 (docs/design.md §7 "通知は常に ⚠ N にまとめる"): each
  // failed language is its own danger notice in the "⚠ N" list (replacing
  // the old red `!` glyph) — except one whose server isn't installed at
  // all (see `failedLspLanguages`'s own doc) — nor one that a running
  // "Check again" started from missing/too_old (Issue #290).
  const recheckingLanguages = useAppStore((s) => s.recheckingLanguages);
  const failedLanguages = failedLspLanguages(
    lspStatusQuery.data,
    setupQuery.data,
    new Set(Object.keys(recheckingLanguages)),
  );
  // Issue #316: a `ready` language with a `warning` (jdtls could not fully
  // import the build) is a warn notice per language.
  const warnedLanguages = warnedLspLanguages(lspStatusQuery.data);
  // §59: the Develop screen reads no SSE.
  const { status: connectionStatus } = useSessionEvents(develop ? null : sessionId);
  const selection = useAppStore((s) => s.selection);
  // Party Snake on screen (`ReviewDialog` raises it): the all-viewed mark
  // below fades out from under it — see `.allViewedHidden`.
  const partySnakePlaying = useAppStore((s) => s.partySnakePlaying);
  // Still needed here for `visibleFiles` below — everything ELSE the
  // header bar's buttons used to read directly (hideComments,
  // the jump history, sidebar/settings state, …) now lives entirely inside
  // `HeaderBar.tsx`, which reads it from the very same store itself rather
  // than receiving it as a prop from here.
  const hideViewed = useAppStore((s) => s.hideViewed);
  const markCommentDraftRefreshed = useAppStore((s) => s.markCommentDraftRefreshed);
  const pushToast = useAppStore((s) => s.pushToast);
  // M4 段階 4b (docs/design.md §16 "スレッド"): the Review button's own
  // pending count reads `useThreads` (via `pendingOf`, incl. replies), NOT
  // `GET review`'s `pending.comment_count` (docs/design.md §16 "行コメント"
  // "件数（段階 4b で変更）") — the two can disagree for an instant right
  // after this session's own POST/PATCH/DELETE/reply, and this is the
  // query this app already keeps live.
  // A commit's diff has no comments (docs/design.md §28): the pane is
  // treated like a `local_branch` session's.
  const isPullRequestSession = !readOnly && sessionQuery.data?.kind.type === 'pull_request';
  // Issue #109 a4: `RenderedDiff`'s file-mode Markdown rewrite needs the
  // repo's own owner/name to build a GitHub blob link for a resolved
  // relative link/image-wrapping link — not on `SessionInfo` itself (only
  // `repo_id`), so found from the already-fetched `/api/repos` list
  // (`useRepos`, the same query `NewSessionForm`/`SessionList` already
  // share) rather than adding a redundant owner/name pair to `SessionInfo`.
  // `null` while that list hasn't loaded yet (or, in principle, the repo
  // record is gone) — `lib/markdownUrls.ts`'s own link resolver falls back
  // to unwrapping the link in that case, same as a `local_branch` session.
  const reposQuery = useRepos();
  const repoRecord = reposQuery.data?.find((r) => r.id === sessionQuery.data?.repo_id) ?? null;
  // Issue #416 (docs/design.md §39「画面」): the setup script's log dialog, opened from the footer's
  // `Running setup script…`, the `⚠ N` list's `View log` and the header's `…` menu. It belongs to the
  // session it was opened for (this component is not keyed by session): switching closes it.
  const [setupLogSessionId, setSetupLogSessionId] = useState<number | null>(null);
  if (setupLogSessionId !== null && setupLogSessionId !== sessionId) setSetupLogSessionId(null);
  const setupLogOpen = setupLogSessionId === sessionId;
  const openSetupLog = useCallback(() => setSetupLogSessionId(sessionId), [sessionId]);
  const closeSetupLog = useCallback(() => setSetupLogSessionId(null), []);
  // Review n7: narrowed to just `{owner, name}` via `useMemo`, intentionally
  // keyed on those two STRINGS below (not `repoRecord`'s own object
  // identity) — `RenderedDiff.tsx`'s `urlCtx` folds this straight into a
  // `useMemo` of its own, and a fresh `{owner, name}` object every render
  // (even when the actual repo hasn't changed at all) would defeat that
  // memoization, in turn making `HtmlBlockPane` re-run
  // `rewriteMarkdownBlockHtml` — and, via review m2's fix, `RowItem`'s
  // `measure` — on every unrelated `DiffView` re-render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const repo = useMemo(() => (repoRecord ? { owner: repoRecord.owner, name: repoRecord.name } : null), [repoRecord?.owner, repoRecord?.name]);
  const threadsQuery = useThreads(sessionId, isPullRequestSession === true);
  // The one owner of the timer that picks up other people's new threads (§16 "他人のコメントの自動取得").
  useThreadsPolling(sessionId, isPullRequestSession === true);
  const commentCount = useMemo(() => pendingOf(threadsQuery.data?.threads ?? []).length, [threadsQuery.data]);
  // M4 段階 3b review fix: `SplitDiff`/`FileDiffSection` each compare
  // `threadsQuery.data.head_sha` against the session's own tracked
  // `head_sha` themselves (both get `sessionHeadSha` as a prop, below) —
  // this session-level held flag is the one piece `DiffView` already has
  // and they don't (`SessionInfo.remote_head` — see docs/design.md §16
  // "行コメント"'s hold).
  const commentsHeld = sessionQuery.data?.remote_head != null;
  const scrollRef = useRef<HTMLDivElement>(null);
  // A different commit is a different set of files: back to the top (the
  // commit's first file is selected, and scrolled to, once its files load).
  const shownCommitRef = useRef(`${commit ?? ''}|${resetKey ?? ''}`);
  useEffect(() => {
    const shown = `${commit ?? ''}|${resetKey ?? ''}`;
    if (shownCommitRef.current === shown) return;
    shownCommitRef.current = shown;
    scrollRef.current?.scrollTo({ top: 0 });
  }, [commit, resetKey]);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const lastCardObserverRef = useRef<ResizeObserver | null>(null);
  const rootObserverRef = useRef<ResizeObserver | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // `true` for as long as the scroll-to-file effect below is actively
  // "following" its target (see that effect's own doc comment) — read by
  // the section-height-compensation effect further down so the two don't
  // fight: while following is active, its own `scrollIntoView` already
  // re-aligns the target precisely on every relevant resize, so applying
  // compensation's *own* (independently derived, `scrollIntoView`-unaware)
  // delta on top of that would just be a second, competing adjustment in
  // the same resize batch — a plain ref (not state) since nothing ever
  // needs to re-render off this, only read it at compensation-callback
  // time.
  const followingRef = useRef(false);
  const [paneHeight, setPaneHeight] = useState(0);
  // The LAST rendered file's own HEADER height (`.section`'s first child —
  // see `setLastCardEl`) — measured live, not estimated, so the trailing
  // spacer below can be sized from the file that's ACTUALLY last rather
  // than a fixed worst-case guess. See the spacer's own comment for why
  // just the header (not the whole card) is what matters here.
  const [lastHeaderHeight, setLastHeaderHeight] = useState(0);
  // This component's own `.root` element height, live — review "e3": fed to
  // `StorybookDock` (below) purely to cap the Storybook dock's RENDERED
  // height so the diff pane always keeps some minimum room, even when the
  // dock's persisted height was set on a bigger window. `null` until the
  // first measurement (see `setRootEl`), which `renderedStorybookPanelHeight`
  // treats as "don't cap yet".
  const [rootHeight, setRootHeight] = useState<number | null>(null);
  // See `CONNECTING_GRACE_MS`'s own doc: starts (or restarts) a timer
  // whenever `connectionStatus` becomes `'connecting'`, so a fresh
  // `'connecting'` phase always gets its own full grace period rather than
  // inheriting an already-elapsed one.
  const [connectingTooLong, setConnectingTooLong] = useState(false);
  // Resetting `connectingTooLong` when `connectionStatus` stops being
  // `'connecting'` happens here, during render (React's own "adjusting
  // state when a prop changes" pattern — see
  // https://react.dev/learn/you-might-not-need-an-effect), not inside the
  // timer effect below: doing it in the effect required an extra
  // `setState` call on every status change regardless of whether a timer
  // was even running, which is exactly what the `set-state-in-effect` lint
  // rule (rightly) flagged. `prevConnectionStatus` only exists to detect
  // "did this actually change since last render", so this can't loop.
  const [prevConnectionStatus, setPrevConnectionStatus] = useState(connectionStatus);
  if (connectionStatus !== prevConnectionStatus) {
    setPrevConnectionStatus(connectionStatus);
    if (connectionStatus !== 'connecting') {
      setConnectingTooLong(false);
    }
  }
  useEffect(() => {
    if (connectionStatus !== 'connecting') return;
    const timer = setTimeout(() => setConnectingTooLong(true), CONNECTING_GRACE_MS);
    return () => clearTimeout(timer);
  }, [connectionStatus]);
  // What's actually fed to `headerNotices`: `'connecting'` reads as
  // `'open'` (i.e., quiet) until the grace timer above fires, so opening a
  // session doesn't flash the "Live updates off" chip during the
  // connection's ordinary brief startup. `connectionTitle` below still
  // uses the real `connectionStatus`, not this — the chip's own tooltip
  // should say "connecting…", not lie and say "connected".
  const effectiveConnectionStatus: SessionEventsStatus =
    connectionStatus === 'connecting' && !connectingTooLong ? 'open' : connectionStatus;

  // `SYNC_GRACE_MS`'s own timer: same shape as `connectingTooLong` above,
  // but keyed off whether GitHub Viewed sync (docs/design.md §16) is
  // currently non-`clean` at all (`import` or `pending`), not the exact
  // state — a session flipping between `import` and `pending` without ever
  // going `clean` in between stays inside the SAME grace window, rather
  // than each transition restarting it.
  const githubSyncPending = (sessionQuery.data?.github_sync.state ?? 'clean') !== 'clean';
  const [longPending, setLongPending] = useState(false);
  const [prevGithubSyncPending, setPrevGithubSyncPending] = useState(githubSyncPending);
  if (githubSyncPending !== prevGithubSyncPending) {
    setPrevGithubSyncPending(githubSyncPending);
    if (!githubSyncPending) {
      setLongPending(false);
    }
  }
  useEffect(() => {
    if (!githubSyncPending) return;
    const timer = setTimeout(() => setLongPending(true), SYNC_GRACE_MS);
    return () => clearTimeout(timer);
  }, [githubSyncPending]);

  // Whether the pane element is attached, as state (docs/design.md §70). A
  // boolean is enough: the element itself lives in `scrollRef`, and all the
  // rendering decision needs is whether it is there yet. The file list is not
  // drawn until it is: a remount with the diff already in the query cache
  // would otherwise mount the pane and every `SplitDiff` in one commit, and
  // children's layout effects run before the ancestors' refs attach, so
  // `scrollMargin` / the virtualizer's scroll element / the mount-time landing
  // would all see a null pane. Effects that read the sections' DOM list it as a
  // dependency, as they have nothing to read before the first re-render.
  const [scrollElAttached, setScrollElAttached] = useState(false);
  // §70: a Review session's Changes remembers where the reader was, and puts the pane back there on a remount or a
  // switch back. Not in a commit's diff (read-only) and not in Develop's Changes (§69 keeps its own position).
  // Develop's Changes keeps one per worktree and range, under the `positionKey` it is given (§103).
  const trackPosition = positionKey !== undefined || (!develop && !readOnly);
  // What the position is kept under: the Review session, or the Develop worktree and range.
  const posKey: PositionKey = positionKey ?? sessionId;
  // Whether to put a remembered position back is decided only when this DiffView mounts and when its session changes,
  // never when `readOnly` flips (Changes <-> Commits keeps the instance): coming back from Commits lands on the
  // selection as before (§28), since `setView` saved and restores the Changes state explicitly.
  // The place waiting to be put back is told to `KeyboardNav` (`pendingRestore`) until the restore starts or the plan is dropped:
  // not tracking any more, another key, unmount.
  useLayoutEffect(() => {
    if (!trackPosition) return;
    return () => setPendingRestore(posKey, null);
  }, [trackPosition, posKey]);
  const skipRestoreRef = useRef(skipRestore);
  useLayoutEffect(() => {
    skipRestoreRef.current = skipRestore;
  }, [skipRestore]);
  const decidedSessionRef = useRef<PositionKey | null>(null);
  /** The session whose remembered position is waiting to be put back. */
  const planSessionRef = useRef<PositionKey | null>(null);
  // The selection's nonce that is already on screen when a remembered position takes over: its landing (here and in
  // `SplitDiff`) is skipped, so it does not undo the restore. A later selection has another nonce and lands as usual.
  const suppressedNonceRef = useRef<number | null>(null);
  const markLanded = useAppStore((st) => st.markLanded);
  useLayoutEffect(() => {
    if (decidedSessionRef.current === posKey) return;
    decidedSessionRef.current = posKey;
    planSessionRef.current = null;
    if (!trackPosition || skipRestoreRef.current || recallDiffPosition(posKey) === undefined) return;
    planSessionRef.current = posKey;
    setPendingRestore(posKey, recallDiffPosition(posKey)?.path ?? null);
    const nonce = useAppStore.getState().selection.nonce;
    suppressedNonceRef.current = nonce;
    markLanded(nonce);
  }, [trackPosition, posKey, markLanded]);

  // Measures the pane's own visible height, for the trailing spacer below.
  //
  // A CALLBACK ref, not a `useEffect(() => {...}, [])` reading
  // `scrollRef.current`: this component returns the "Loading session…" /
  // error branches (below) before ever rendering `.scrollPane`, so on the
  // first render(s) there is no element to observe yet. A `[]`-deps effect
  // only runs once, at that first commit, and would see `scrollRef.current`
  // as `null` forever after — refs aren't reactive, so the effect has no
  // way to notice the element showing up later once `sessionQuery` resolves
  // and the real pane finally mounts. A callback ref, by contrast, is
  // invoked by React exactly when the element is actually attached (and
  // again with `null` when detached), whichever render that happens to be.
  const setScrollEl = useCallback((el: HTMLDivElement | null) => {
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;
    scrollRef.current = el;
    setScrollElAttached(el !== null);
    if (!el) return;

    // Read synchronously on attach, so the spacer already has a correct
    // height before the first (asynchronous) ResizeObserver callback would
    // otherwise fire.
    setPaneHeight(el.clientHeight);

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setPaneHeight(entry.contentRect.height);
    });
    observer.observe(el);
    resizeObserverRef.current = observer;
  }, []);

  // Same callback-ref + `ResizeObserver` shape as `setScrollEl` above, for
  // the LAST `FileDiffSection`'s own outer `.section` element (passed as
  // that component's `sectionRef` prop, only for the last one — see the
  // render below) — but observes `el.firstElementChild` (its HEADER, per
  // `FileHeader.module.css`/`FileDiffSection.tsx`'s own structure), not
  // `el` itself: the trailing spacer only needs the header's own height
  // (see its comment). Tracks it live through every reason that could
  // change: the sticky-strip's own row coming and going,
  // font/layout changes, etc.
  const setLastCardEl = useCallback((el: HTMLDivElement | null) => {
    lastCardObserverRef.current?.disconnect();
    lastCardObserverRef.current = null;
    if (!el) return;
    const header = el.firstElementChild;
    if (!(header instanceof HTMLElement)) return;
    setLastHeaderHeight(header.offsetHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setLastHeaderHeight(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
    });
    observer.observe(header);
    lastCardObserverRef.current = observer;
  }, []);

  // Same callback-ref + `ResizeObserver` shape as `setScrollEl`/
  // `setLastCardEl` above, rooted at this component's own outermost
  // `.root` element (see the render below) — review "e3": `StorybookDock`
  // needs this to cap its own rendered height.
  const setRootEl = useCallback((el: HTMLDivElement | null) => {
    rootObserverRef.current?.disconnect();
    rootObserverRef.current = null;
    if (!el) return;
    setRootHeight(el.clientHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setRootHeight(entry.contentRect.height);
    });
    observer.observe(el);
    rootObserverRef.current = observer;
  }, []);

  // Announces a moved head as a toast (docs/design.md §3 "head の照合"): the
  // session info's `(head_sha, merge_base_sha)` is compared with the one last
  // seen, so a push, a Refresh, a session switch and an SSE reconnect all end
  // up here exactly once. `handleRefresh` below deliberately does not also
  // toast for an `updated` outcome. The same hook also reads the Head `lsp/status` again when
  // the setup script starts or ends (§39, Issue #779).
  // The Develop worktree's own head moves with every commit Claude makes: no toast there (§69). The Develop changes
  // showing the session Review has selected see the move Review would see, so their reconcile holds it and this callback
  // (Review's) announces it on return, once, with the drafts Review gets back marked (Issue #1609); the card tabs are closed again then too
  // (the draft Review parked was not live when the Develop changes closed them), but nothing is read again.
  useHeadReconcile(
    sessionQuery.data,
    (info, move) => {
      // Only the base moved: the head's SHA would be the one already shown.
      pushToast(move === 'base' ? t('diff.baseUpdated') : t('diff.headUpdated', { sha: shortSha(info.head_sha) }));
      // M4 段階 3b: marks an open draft with unsaved text as "refreshed since
      // opened" — `CommentEditor` shows its own warn line off this exactly
      // when its (still-resolvable) row is still commentable; see
      // `markCommentDraftRefreshed`'s own doc.
      markCommentDraftRefreshed();
    },
    develop ? 'develop' : 'review',
  );

  // Scrolls to `selection.path` whenever it (or its `nonce`, bumped even on
  // a re-click of the same path) changes. Deliberately depends only on
  // `selection`, not `filesQuery.data`: the files list gets a fresh array
  // identity on every optimistic viewed/collapsed update
  // (`useSetFileState`), and depending on it here would yank the pane back
  // to the last-selected file every time any file's state changes.
  //
  // The target section may not be mounted yet the first time this runs
  // (files still loading) — in that case, retry once shortly after rather
  // than depending on `filesQuery.data` just to know when it's ready.
  //
  // A section ABOVE the target that is still loading its own diff (and so
  // hasn't reached its final height yet) can grow after the initial scroll
  // runs, pushing the target back down even though it was correctly
  // aligned to the top at the moment we scrolled to it — more likely with
  // lazy diff fetch (FileDiffSection's IntersectionObserver-gated
  // `useFileDiff`, docs/design.md §2 "遅延取得"): a section above the target
  // that was never near the viewport before this jump only starts fetching
  // once the jump itself brings it within range. The SAME is true of the
  // target's OWN section: its "Loading diff…" placeholder is sized to an
  // *estimate* (`estimateDisplayedRows`), so the real virtualized grid that
  // replaces it once its diff arrives can be a different height, nudging
  // its own header slightly — the `ResizeObserver` below (rooted at
  // `contentRef`, which wraps every section, target included) covers this
  // case exactly the same way as any section above it resizing.
  //
  // Rather than a single fixed-delay re-scroll (which either fires too
  // early, while things are still loading, or leaves a visible settle if
  // it fires too late), this *follows* the target for a while: on every
  // `contentRef` resize, re-run `scrollIntoView`, for up to
  // `FOLLOW_TARGET_MS` — but only as long as the user hasn't started
  // scrolling (or otherwise interacting with the pane) on their own in the
  // meantime.
  //
  // That "has the user taken over" check does NOT compare the pane's
  // `scrollTop` before and after (an earlier version of this effect did,
  // reasoning that a layout shift moves the target's offset without
  // touching `scrollTop` itself, so a changed `scrollTop` must mean the
  // user touched it) — Chrome's default scroll-anchoring heuristic
  // (`overflow-anchor: auto`) turned out to adjust `scrollTop` on its own
  // whenever content above the visible area resized, specifically to keep
  // whatever's currently on screen from visually jumping. That's a
  // reasonable thing for a browser to do in general, but it's exactly the
  // signal this comparison relied on to mean "the user scrolled" — so it
  // fired spuriously on the very first resize, stopping the follow before
  // it ever got to correct anything, and turning one click into two.
  // `DiffView.module.css`'s `.scrollPane` now sets `overflow-anchor: none`
  // to stop the browser from moving `scrollTop` out from under us in the
  // first place, but that alone would leave this effect with no way to
  // detect an actual user scroll at all (nothing left changes `scrollTop`
  // except us) — so "has the user taken over" is now answered directly,
  // by listening (capture phase, `{ passive: true }`, so this never
  // affects normal scrolling/typing/tapping) for `wheel`, `touchstart`,
  // `pointerdown`, or `keydown` on the pane itself, any one of which stops
  // following immediately and for good. The 50ms wait for a section that
  // is not drawn yet stops on the same input too (§11 「ファイル単位の着地の
  // 追従」): then neither the landing nor the following happens. Except a
  // modifier key alone and a key or click inside a kept draft's editor (not
  // Tab / PageUp / PageDown), which do not count, like the §16 landing
  // this wait may belong to (`isNotReaderMovingAway`).
  //
  // A declaration selection (`n`/`p`, or a FileTree declaration click,
  // both setting `selection.decl`) is deliberately NOT targeted here at
  // all — only the file itself (`fileDomId`), same as a plain file
  // selection. Row-level precision for a declaration is `SplitDiff.tsx`'s
  // own job instead (a `scrollToOffset` through its virtualizer, reacting
  // to the same `selection`): a declaration's anchor/folded row is
  // virtualized and so may not have a DOM node at all outside the current
  // overscan window, which `document.getElementById` here could never find
  // regardless of how long this polled for (an earlier version of this
  // effect did exactly that, with a bounded poll to wait out the file's own
  // expand+fetch — removed once `SplitDiff` could do this properly, since a
  // virtualizer-level scroll doesn't need to wait for any DOM node to
  // exist to begin with). What THIS effect still does for a declaration
  // selection is exactly what it already did for a plain file one: get the
  // right file's section into view/expanded/fetching, which `SplitDiff`'s
  // own effect then refines once it mounts.
  useEffect(() => {
    const path = selection.path;
    if (!path || !selection.scroll) return; // `focusUnit`: cursor only, no scroll.
    // The sections are not drawn before the pane is attached (§70): run again once they are.
    if (!scrollElAttached) return;
    if (suppressedNonceRef.current === selection.nonce) return; // §70: a remembered position is put back instead.
    const targetId = fileDomId(path);

    let resizeObserver: ResizeObserver | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let stopFollowingTimer: ReturnType<typeof setTimeout> | undefined;
    let removeInputListeners: (() => void) | undefined;
    let removeRetryInputListeners: (() => void) | undefined;

    const cancelRetry = () => {
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = undefined;
      removeRetryInputListeners?.();
      removeRetryInputListeners = undefined;
    };

    const scrollToTarget = () => {
      document.getElementById(targetId)?.scrollIntoView({ block: 'start' });
    };

    const stopFollowing = () => {
      followingRef.current = false;
      resizeObserver?.disconnect();
      resizeObserver = null;
      if (stopFollowingTimer !== undefined) clearTimeout(stopFollowingTimer);
      stopFollowingTimer = undefined;
      removeInputListeners?.();
      removeInputListeners = undefined;
    };

    // Starts following once the initial scroll has actually happened (not
    // in parallel with it) — mostly for symmetry with the retry path
    // below, where following genuinely can't start until the section
    // exists to scroll to in the first place.
    const startFollowing = () => {
      // Nothing to follow with, or nothing worth following (no observer to
      // ever call `stopFollowing`) — either way, there's no reason to
      // attach the input listeners below either.
      if (typeof ResizeObserver === 'undefined' || !contentRef.current) return;

      followingRef.current = true;
      resizeObserver = new ResizeObserver(scrollToTarget);
      resizeObserver.observe(contentRef.current);
      stopFollowingTimer = setTimeout(stopFollowing, FOLLOW_TARGET_MS);

      const paneEl = scrollRef.current;
      if (paneEl) removeInputListeners = listenToReaderInput(paneEl, stopFollowing);
    };

    const el = document.getElementById(targetId);
    if (selection.decl !== null || selection.anchor !== null) {
      // A declaration selection, OR (M3 段階 4, docs/design.md §11, "戻り
      // 先は行") an ANCHORED file-level one (`[`/`]` returning to a
      // Ctrl+Shift+click/peek "Go" origin, which always carries a `decl`
      // too in practice — see `store.ts`'s `Selection.anchor` doc — but
      // this stays defensive rather than assuming it): `SplitDiff`'s
      // virtualizer-level scroll (a layout effect, so it has already run
      // by the time this passive effect does) is the one that lands the
      // row. Scrolling the FILE to the top here would undo it, and
      // following would keep undoing it — every row the landing mounts
      // resizes the content, and the observer would drag the pane back to
      // the file's top each time (seen as "n suddenly jumps back to the
      // start"). So: only bring the file into view when its section isn't
      // there to scroll within yet (collapsed or not fetched), and never
      // follow.
      // "Mounted" = the section's virtualized grid exists (`data-diff-grid`,
      // SplitDiff.tsx) — NOT "has a measured row": a fully Viewed file
      // shows only folded rows, which aren't measured and carry no
      // `data-index`, and checking for those made every `n` inside such a
      // file look unmounted and snap the pane back to the file's top.
      if (!el?.querySelector('[data-diff-grid]')) scrollToTarget();
      return () => {
        // Nothing to clean up on this path — kept explicit for symmetry.
      };
    }
    if (el) {
      scrollToTarget();
      startFollowing();
    } else {
      // The 50ms wait is also stopped by the reader's input (§11 「ファイル単位の着地の追従」): no landing, no following.
      // Input the §16 landing ignores does not count here either (`isNotReaderMovingAway`).
      const paneEl = scrollRef.current;
      if (paneEl) removeRetryInputListeners = listenToReaderInput(paneEl, cancelRetry, (e) => !isNotReaderMovingAway(paneEl, e));
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        removeRetryInputListeners?.();
        removeRetryInputListeners = undefined;
        scrollToTarget();
        startFollowing();
      }, 50);
    }

    return () => {
      cancelRetry();
      stopFollowing();
    };
  }, [selection, scrollElAttached]);

  // Same order as the FileTree sidebar (dirs-first, alphabetical), not the
  // server's bytewise path order, so j/k navigation and the diff pane agree
  // on "next"/"previous" file.
  const orderedFiles = useMemo(
    () => flattenFiles(buildFileTree(filesQuery.data ?? [])),
    [filesQuery.data],
  );
  // What actually renders as a card — and what the trailing spacer/
  // `sectionRef`/`ResizeObserver` below measure — while `hideViewed` (M3's
  // hide-viewed toggle) hides whatever's viewed and not
  // `changed_since_viewed`; see `lib/hideViewed.ts`. `orderedFiles` itself
  // stays UNfiltered and is used for exactly one thing below: the `N/M
  // viewed` progress, which counts every file whether hidden or not —
  // "how much of the session is done" doesn't change just because some of
  // it is currently out of view.
  // The file of any draft of the diff stays even when Viewed would hide it, and is made real while it is still a shell: the
  // draft's editor is drawn in that file's section, folded or not (docs/design.md §16 "下書き" の「畳んだファイル・`h` の下書き」,
  // Issue #1585; §10 "カードが見えなくなったときの書きかけ"; §16 "送り先が消えた下書き"). Read as primitives (not the draft: it
  // changes with every keystroke); a note (§103), a peek card's draft and the read-only screens (Commits, the Develop changes) have
  // no such draft.
  const draftPath = useAppStore((s) => (readOnly ? null : (diffDraftOfKind(s.commentDraft, false)?.path ?? null)));
  // The file kept for a draft also holds a note's (§103) in the Develop changes (`readOnly`, but with the notes on): the same judgement
  // as the section's own (`FileDiffSection`). Only this keeps and un-shells the file; the lost / rehome / end-of-diff reads stay with `draftPath`.
  const notesCtx = useWorktreeNotes();
  const noteShown = snapshotNoteRange(notesCtx?.range ?? 'branch');
  const keptDraftPath = useAppStore((s) =>
    notesCtx !== null
      ? (diffDraftOfKind(s.commentDraft, true, noteShown, notesCtx.unpushedGone)?.path ?? null)
      : readOnly
        ? null
        : (diffDraftOfKind(s.commentDraft, false)?.path ?? null),
  );
  const draftReplyTo = useAppStore((s) => (readOnly ? null : (diffDraftOfKind(s.commentDraft, false)?.replyToThreadId ?? null)));
  const draftEditId = useAppStore((s) => (readOnly ? null : (diffDraftOfKind(s.commentDraft, false)?.commentId ?? null)));
  const threadsList = threadsQuery.data?.threads;
  // A reply / edit follows its thread when a renaming push moves it: the draft's `path` (and line) are rewritten before paint, so
  // everything that matches a draft by path sees the new one (`draftHomeOf`). Only the diff's own drafts (no note, card, Conversation).
  const draftSubject = useAppStore((s) => (readOnly ? null : (diffDraftOfKind(s.commentDraft, false)?.subject ?? null)));
  const rehomeCommentDraft = useAppStore((s) => s.rehomeCommentDraft);
  const draftHome = useMemo(
    () =>
      draftPath === null || draftSubject === null
        ? null
        : draftHomeOf({ path: draftPath, subject: draftSubject, replyToThreadId: draftReplyTo, commentId: draftEditId }, threadsList),
    [draftPath, draftSubject, draftReplyTo, draftEditId, threadsList],
  );
  useLayoutEffect(() => {
    if (draftHome) rehomeCommentDraft({ replyToThreadId: draftReplyTo, commentId: draftEditId }, draftHome);
  }, [draftHome, draftReplyTo, draftEditId, rehomeCommentDraft]);
  const visibleFiles = useMemo(
    () => orderedFiles.filter((f) => f.path === keptDraftPath || !isHiddenByViewed(f.entry, hideViewed)),
    [orderedFiles, hideViewed, keptDraftPath],
  );
  // A draft whose file is not in the diff (removed from it, or the diff has no file left) has no section to be drawn in: its editor
  // is at the end of the whole diff, Submit off. Not while the file list is stale (another session's placeholder) or unread. A
  // thread still there that the Threads panel draws a card of holds the editor in that card instead (`threadsPanelCards`).
  const panelCards = useThreadsPanelCards();
  const diffFilePaths = useMemo(
    () => (filesQuery.data && !filesQuery.isPlaceholderData ? new Set(filesQuery.data.map((f) => f.path)) : null),
    [filesQuery.data, filesQuery.isPlaceholderData],
  );
  // Not while the draft is about to be rewritten to its thread's new path (the commit before it would draw a second editor).
  const endDraftKind = draftHome !== null ? null : endOfDiffDraft({
    draftPath,
    draft: { replyToThreadId: draftReplyTo, commentId: draftEditId },
    threads: threadsList,
    filePaths: diffFilePaths,
    panelDrawn: (id) => panelCards.has(id),
  });

  // A "+" / Reply / file comment pressed at another target that kept this draft (`keepDraft`, docs/design.md §16 "残った下書きへ寄せる",
  // Issues #1585, #1584): its editor is brought under the header unless it is fully in view, and focused; when it is not drawn (outside the
  // virtualizer's window, in a far file that is a shell or has no diff yet, or only in the tail of a file whose rows are not read yet) the
  // diff lands on its place like a search does (`selectDecl` with an anchor, no flash, no unfold), and when the editor mounts it is aligned
  // once more and takes the focus (`useFocusOnOpen`, which also hands the focus on when the editor moves). Only this diff's comment drafts:
  // a peek card's, the Conversation's and a note's are not (`diffDraftOfKind`). A nonce the diff mounts with counts as handled, and so does
  // one that arrives while the Conversation dialog covers the diff.
  const revealNonce = useAppStore((s) => (readOnly ? undefined : diffDraftOfKind(s.commentDraft, false)?.revealNonce));
  const handledRevealRef = useRef(revealNonce);
  const revealStopRef = useRef<(() => void) | null>(null);
  // Set when the diff unmounts: a file read that ends after it must not land or align.
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      revealStopRef.current?.();
    };
  }, []);
  const selectDeclForDraft = useAppStore((s) => s.selectDecl);
  useEffect(() => {
    if (revealNonce === undefined) {
      // The draft was closed: a reveal still waiting (for a file read, the editor) is dropped with its input listeners.
      revealStopRef.current?.();
      revealStopRef.current = null;
      return;
    }
    if (handledRevealRef.current === revealNonce) return;
    handledRevealRef.current = revealNonce;
    revealStopRef.current?.();
    revealStopRef.current = null;
    const pane = scrollRef.current;
    const draft = diffDraftOfKind(useAppStore.getState().commentDraft, false);
    if (!pane || !draft || draft.revealNonce !== revealNonce) return;
    if (covered || useAppStore.getState().conversationDialogOpen) return;
    const headerHeight = paneHeaderHeight(pane, FALLBACK_HEADER_HEIGHT_PX);
    const stillAsked = () => {
      const now = diffDraftOfKind(useAppStore.getState().commentDraft, false);
      return now !== null && now.revealNonce === revealNonce;
    };
    const align = (editor: HTMLElement) => {
      const findRoot = () => (editor.isConnected ? (editor.closest<HTMLElement>('[data-draft-root]') ?? editor) : null);
      return alignUnlessVisible(scrollRef, findRoot, headerHeight);
    };
    // The editor in the diff's own pane first; one found only elsewhere (a panel) is that panel's to show.
    const inPane = pane.querySelector<HTMLElement>('[data-comment-editor]');
    const elsewhere = inPane ? null : document.querySelector<HTMLElement>('[data-comment-editor]');
    if (elsewhere) return;
    // A field that scrolls itself (`onOpen`, wherever it is drawn) is left to itself.
    if (inPane?.hasAttribute('data-draft-self-reveal')) return;
    if (inPane && !inPane.closest('[data-rows-pending]')) {
      // Drawn: one in the diff is aligned.
      inPane.focus({ preventScroll: true });
      revealStopRef.current = align(inPane);
      return;
    }
    // Not drawn, or drawn only in the tail of a file whose rows are not read yet (it moves into the rows when they arrive).
    const isThreadDraft = draft.replyToThreadId !== null || draft.commentId !== null;
    // The reader's own input (wheel, touch, press, key; not a modifier alone) from the press on (Issue #1602) stops the reveal: the
    // landing that was asked for and has not landed yet is claimed (`markLanded`, as the §70 position restore does), one not yet asked
    // for is never asked for (so the cursor does not move either). Watched from here, not from the landing, because a new comment waits
    // for the file's diff first, and a read that fails is only known after the default retries (1 to 2 s). Typing or pressing inside
    // the editor the reveal is for does not count (it does not move the screen; when the rows arrive the editor moves into them and the
    // landing and the carried focus keep it in view). Dropped when the draft is closed or pressed again, the diff unmounts, or the
    // landing's own wait (`watchMount`) is over. That wait is 5 s from the landing's request and, when the landing has not landed by
    // then (the rows of a slow read), another 5 s from when it lands (the editor is drawn and aligned then): the 5 s alone does not end it.
    const paneEl: HTMLElement = pane;
    let readerActed = false;
    let askedNonce: number | null = null;
    let endWatch = () => {};
    let unsubscribe: (() => void) | undefined;
    let stopped = false;
    const READER_INPUT = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    const removeInput = () => {
      for (const type of READER_INPUT) pane.removeEventListener(type, onReaderInput, true);
      unsubscribe?.();
      unsubscribe = undefined;
    };
    const askedLandingIsOver = () => {
      const st = useAppStore.getState();
      if (askedNonce === null || st.landedNonce === askedNonce || st.selection.nonce !== askedNonce) return true;
      // A file-level selection (no decl, no anchor: the file landing of a failed read, or a draft with no place in the rows) is claimed by
      // none of SplitDiff / RenderedDiff / FileDiffSection (DiffView's scroll effect scrolls to the file at once), so `landedNonce` never
      // becomes this nonce: it counts as landed without `markLanded`.
      return st.selection.decl === null && st.selection.anchor === null;
    };
    const stopWatching = () => {
      stopped = true;
      removeInput();
      endWatch();
    };
    function onReaderInput(e: Event) {
      if (isNotReaderMovingAway(paneEl, e)) return;
      readerActed = true;
      if (askedNonce !== null) {
        const st = useAppStore.getState();
        // Only the landing this press asked for: a place the reader chose since has its own nonce.
        if (st.selection.nonce === askedNonce && st.landedNonce !== askedNonce) st.markLanded(askedNonce);
      }
      stopWatching();
    }
    for (const type of READER_INPUT) pane.addEventListener(type, onReaderInput, { capture: true, passive: true });
    revealStopRef.current = stopWatching;
    // When the editor mounts for this press it is aligned once (unless in view); dropped when the draft is closed or pressed again.
    const watchMount = () => {
      let stop = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      // The landing's own alignment (SplitDiff's / FileDiffSection's `alignLanding`) is allowed to finish first; then once more here.
      const alignWhenQuiet = (editor: HTMLElement) => {
        if (!stillAsked()) return stopWatching();
        if (isAligning()) {
          waitTimer = setTimeout(() => alignWhenQuiet(editor), 60);
          return;
        }
        stop = align(editor);
      };
      const observer = new MutationObserver(() => {
        if (!stillAsked()) return stopWatching();
        const editor = pane.querySelector<HTMLElement>('[data-comment-editor]');
        if (!editor || editor.closest('[data-rows-pending]')) return;
        observer.disconnect();
        // The editor is drawn: the wait is over (what is carried is still taken by this mount's effect).
        setRevealLanding(false, true);
        alignWhenQuiet(editor);
      });
      const finish = () => {
        setRevealLanding(false);
        observer.disconnect();
        if (timer !== undefined) clearTimeout(timer);
        if (waitTimer !== undefined) clearTimeout(waitTimer);
        stop();
        removeInput();
      };
      // The 5 s of the wait ran out. A landing that has not landed (its rows are slow) keeps everything as it is, including the wait for
      // the editor to be drawn (the carried focus, the last align) and the reader's input, until it lands: then 5 s more start. While it
      // waits like this (after the 5 s), the reader choosing another place ends it at once.
      const expire = () => {
        if (stopped) return;
        if (askedLandingIsOver()) return finish();
        unsubscribe?.();
        unsubscribe = useAppStore.subscribe(() => {
          const st = useAppStore.getState();
          if (st.selection.nonce !== askedNonce) return stopWatching();
          if (st.landedNonce !== askedNonce) return;
          unsubscribe?.();
          unsubscribe = undefined;
          timer = setTimeout(finish, 5000);
        });
      };
      observer.observe(pane, { childList: true, subtree: true });
      setRevealLanding(true);
      // The 5 s run from the landing's request, not from the press, so a slow file read does not use it up.
      timer = setTimeout(expire, 5000);
      endWatch = finish;
    };
    const land = (decl: string | null, anchor: LandingAnchor | null) => {
      if (readerActed) return;
      // The draft may have been closed, or pressed again, meanwhile.
      if (unmountedRef.current || !stillAsked() || handledRevealRef.current !== revealNonce) return stopWatching();
      const mounted = pane.querySelector<HTMLElement>('[data-comment-editor]');
      if (mounted && !mounted.closest('[data-rows-pending]')) {
        // It mounted meanwhile (the read took a moment): aligned like a drawn one.
        stopWatching();
        if (!mounted.hasAttribute('data-draft-self-reveal')) revealStopRef.current = align(mounted);
        return;
      }
      watchMount();
      selectDeclForDraft(draft.path, decl, { unfold: false, anchor, flash: false });
      askedNonce = useAppStore.getState().selection.nonce;
    };
    const thread = isThreadDraft
      ? threadsList?.find((t) => (draft.replyToThreadId !== null ? t.id === draft.replyToThreadId : t.comments.some((c) => c.id === draft.commentId)))
      : undefined;
    const target = draft.commentId !== null ? thread?.comments.find((c) => c.id === draft.commentId) : thread?.comments.at(-1);
    if (thread && target) {
      land(null, { kind: 'thread', threadId: thread.id, commentId: target.id });
    } else if (draft.subject === 'line') {
      // A new comment (or a thread that is gone from the list): its row, found in the file's diff (fetched if it is not yet).
      void queryClient.fetchQuery(fileDiffQueryOptions(sessionId, draft.path)).then(
        (diff) => {
          const rowIndex = lineRowIndex(diff.rows, draft.side, draft.line);
          const decl = rowIndex !== null && diff.decls ? (unitAtRow(diff.decls, rowIndex)?.key ?? null) : null;
          land(decl, rowIndex !== null ? { kind: 'row', rowIndex, side: draft.side, line: draft.line } : null);
        },
        () => land(null, null),
      );
    } else {
      land(null, null);
    }
  }, [revealNonce, threadsList, scrollRef, queryClient, sessionId, selectDeclForDraft, covered]);

  // A card's draft whose host file is no longer drawn (gone from the diff, hidden by Viewed, or folded) has no card on the
  // screen: a draft parked while Commits was shown comes back with its card, and the files may have changed meanwhile.
  // Handed back to the diff once the file list is read. A file that is still a shell (§105) is not meant: it was never drawn
  // and its cards come when it is. Not in Commits / Develop Changes (`readOnly`), which hold no such drafts.
  const draftCard = useAppStore((s) => s.commentDraft?.card ?? null);
  const releaseCardDraft = useAppStore((s) => s.releaseCardDraft);
  useEffect(() => {
    if (!draftCard || readOnly || !filesQuery.isSuccess) return;
    const host = visibleFiles.find((f) => f.path === draftCard.hostPath);
    if (!host || host.entry.collapsed) releaseCardDraft(draftCard);
  }, [draftCard, readOnly, filesQuery.isSuccess, visibleFiles, releaseCardDraft]);
  // A selection made in a card of such a file goes with it.
  const selectionCard = useAppStore((s) => s.lineSelection?.card ?? null);
  const releaseCardSelection = useAppStore((s) => s.releaseCardSelection);
  useEffect(() => {
    if (!selectionCard || readOnly || !filesQuery.isSuccess) return;
    const host = visibleFiles.find((f) => f.path === selectionCard.hostPath);
    if (!host || host.entry.collapsed) releaseCardSelection(selectionCard);
  }, [selectionCard, readOnly, filesQuery.isSuccess, visibleFiles, releaseCardSelection]);

  // docs/design.md §105: a file that has never been near the viewport and is not selected is drawn as a light shell
  // (`FileSectionShell`), not a `FileDiffSection`. `realState.paths` is the set that has been made real: it only grows
  // (a file is never put back to a shell), and is dropped with the sections' own key (session, commit, `resetKey`).
  // Without an IntersectionObserver (some test environments) everything is real, like `FileDiffBody`'s `nearViewport`.
  const lazySections = typeof IntersectionObserver !== 'undefined';
  const realScope = `${sessionId}:${commit ?? resetKey ?? ''}`;
  const [realState, setRealState] = useState<{ scope: string; paths: ReadonlySet<string> }>({ scope: realScope, paths: NO_PATHS });
  const realPaths = realState.scope === realScope ? realState.paths : NO_PATHS;
  // The files the shell observer made real in the commit being made: their `FileDiffBody`, if one mounts in that commit,
  // starts "near" (the observer has already said so, with the same margin), so a quick scroll past does not leave them
  // unfetched at their estimated height. A ref'd set, not state, so this costs no render. The children's initializers read
  // it while rendering and it is emptied by the layout effect below, so only that commit's mounts skip the wait: a file that
  // is real but has no body yet (collapsed, too large, Rendered) or one that remounts later (`h`) waits for its own observer.
  const nearStartRef = useRef(new Set<string>());
  // The selection and a peek's landing file (the same two reads as `dormant`, §58) are real in the very render that
  // selects them, not after an observer callback: their landing effects run on the real DOM. They are added to the set
  // while rendering (a state adjustment, as elsewhere in this file), so they stay real once the selection moves on.
  const peekPath = useAppStore((s) => s.peekRequest?.anchor.path ?? null);
  const forcedPaths = [selection.path, peekPath, keptDraftPath].filter((p): p is string => !!p && !realPaths.has(p));
  if (realState.scope !== realScope || forcedPaths.length > 0) {
    setRealState({ scope: realScope, paths: forcedPaths.length > 0 ? new Set([...realPaths, ...forcedPaths]) : realPaths });
  }
  const realScopeRef = useRef(realScope);
  const realPathsRef = useRef(realPaths);
  useLayoutEffect(() => {
    realScopeRef.current = realScope;
  }, [realScope]);
  useLayoutEffect(() => {
    realPathsRef.current = realPaths;
    nearStartRef.current.clear();
  }, [realPaths]);
  const markReal = useCallback((paths: readonly string[], near = false) => {
    // Outside the updater (it may run twice); only for a path that is not real yet, or the mark would outlive this commit.
    if (near) for (const p of paths) if (!realPathsRef.current.has(p)) nearStartRef.current.add(p);
    setRealState((prev) => {
      const scope = realScopeRef.current;
      const base = prev.scope === scope ? prev.paths : NO_PATHS;
      const add = paths.filter((p) => !base.has(p));
      if (add.length === 0 && prev.scope === scope) return prev;
      return { scope, paths: new Set([...base, ...add]) };
    });
  }, []);
  // One IntersectionObserver for every shell (not one per file), rooted at the pane, with `FileDiffBody`'s own wake margin.
  // A shell hands itself over (`observeShell`) when it mounts; the ones already there when this is made are found here.
  const shellObserverRef = useRef<IntersectionObserver | null>(null);
  const observeShell = useCallback((el: HTMLDivElement) => {
    shellObserverRef.current?.observe(el);
    return () => shellObserverRef.current?.unobserve(el);
  }, []);
  useLayoutEffect(() => {
    const pane = scrollRef.current;
    if (!scrollElAttached || !pane || !lazySections) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const near: string[] = [];
        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          if (!el.isConnected) {
            observer.unobserve(el); // Already replaced by a real section.
            continue;
          }
          if (!entry.isIntersecting) continue;
          const path = el.dataset.shellPath;
          if (path === undefined) continue;
          near.push(path);
          observer.unobserve(el);
        }
        if (near.length > 0) markReal(near, true);
      },
      { root: pane, rootMargin: `${WAKE_MARGIN_PX}px 0px` },
    );
    shellObserverRef.current = observer;
    for (const el of pane.querySelectorAll('[data-shell-path]')) observer.observe(el);
    return () => {
      observer.disconnect();
      shellObserverRef.current = null;
    };
  }, [scrollElAttached, lazySections, markReal]);
  // The shells' header band is as tall as a real header (measured from one; 40px until there is one). Measured again only when
  // the real sections change, not for a zoom or a font change: the difference is absorbed by the compensation above. Once measured the
  // value is kept when no real header is there, and written again whenever the content element has not got it (the pane
  // is attached anew, e.g. after the session was unavailable): compared with the element's own value, not a remembered one.
  const shellHeaderPxRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const pane = scrollRef.current;
    const contentEl = contentRef.current;
    if (!scrollElAttached || !pane || !contentEl) return;
    const px = pane.querySelector<HTMLElement>('[data-file-header]')?.offsetHeight ?? 0;
    const next = px > 0 ? px : shellHeaderPxRef.current;
    if (next === null) return;
    shellHeaderPxRef.current = next;
    const value = `${next}px`;
    if (contentEl.style.getPropertyValue(SHELL_HEADER_HEIGHT_VAR) !== value) contentEl.style.setProperty(SHELL_HEADER_HEIGHT_VAR, value);
  }, [scrollElAttached, realPaths]);

  // Compensates the pane's `scrollTop` for a section resizing ABOVE the
  // viewport — its "Loading diff…" placeholder swapping for the real grid
  // (or being a different size than `estimateDisplayedRows` guessed), a gap
  // folding/unfolding, etc. — so scrolling up through sections that are
  // still settling doesn't feel like being pushed back down. Disabling the
  // browser's own `overflow-anchor` (DiffView.module.css's `.scrollPane`)
  // was necessary for the *other* scroll-position bug this file already
  // works around (see the scroll-to-file effect above), but that leaves
  // nothing else compensating for this one — hence doing it ourselves,
  // deterministically, via `scrollCompensation` (lib/scrollCompensation.ts,
  // pure and independently tested).
  //
  // One `ResizeObserver`, over every section's own root element (not
  // `contentRef` as a whole, unlike the scroll-to-file effect's follow
  // logic above — that one only cares "did *anything* resize", this one
  // needs to know *which* section and *by how much* to decide whether it
  // was above the viewport). Made once per pane and `realScope` (§105): the elements are added and removed after every
  // commit that may have changed them (the second effect below), since a shell and its section are different elements.
  //
  // `top` (each section's offset within the scrollable content, in the
  // same coordinate space as `scrollTop`) is `el.offsetTop`: `.scrollPane`
  // (DiffView.module.css) is `position: relative` and no element between a
  // section and it is itself positioned, so a section's `offsetParent` is
  // `.scrollPane` itself — meaning `offsetTop` is already measured from
  // exactly where `scrollTop`'s own origin is, with no extra arithmetic
  // (`getBoundingClientRect()` subtraction, which would also need
  // re-reading `scrollTop` at the same instant) needed.
  //
  // Ordering against `SplitDiff`'s own per-file `scrollMargin` recompute
  // (also `ResizeObserver`-driven off `contentRef`, in SplitDiff.tsx): that
  // recompute reads `anchorRect.top - scrollRect.top + scrollEl.scrollTop`,
  // which is `scrollTop`-invariant *for a given layout* — scrolling by any
  // amount changes `anchorRect.top` (viewport-relative) by exactly the
  // negative of the `scrollTop` change, so the sum is unaffected by
  // whether it's read before or after we adjust `scrollTop` below, only by
  // whether layout itself has already settled — which it has, for every
  // `ResizeObserver` callback in this same batch, since layout is
  // recomputed before ANY of them run. So there's no race to get the
  // ordering of these two observers right.
  //
  // What isn't fully synchronous is `@tanstack/react-virtual`'s own
  // scroll-offset tracking (used to decide which rows to virtualize in the
  // first place, separately from `scrollMargin`): it learns of a new
  // `scrollTop` via a native `scroll` event on the pane, which our
  // `scrollTop +=` below triggers but does not synchronously dispatch to
  // listeners the way reading/writing a property normally is. That can
  // leave the virtualizer's notion of "what's visible" one paint behind
  // this adjustment for a single frame — in practice not visible, given
  // the overscan buffer of already-mounted rows just outside the
  // viewport — rather than a positioning bug (each row's own `translateY`
  // is `item.start - scrollMargin`, an absolute offset already unaffected
  // by any of this).
  //
  // Finally: while the scroll-to-file effect above is actively "following"
  // its target (`followingRef.current`), its own `scrollIntoView` already
  // re-aligns the pane exactly on every relevant resize — layering this
  // effect's independently-derived delta on top of that in the same batch
  // would just be a second, competing adjustment, so this skips applying
  // (though still records each section's latest height, so nothing is
  // missed once following stops and compensation resumes doing something).
  //
  // Same reasoning, same "still records heights, just skips applying" — for
  // `lib/scrollAlign.ts`'s `isAligning()` (2026-09-25 review, #131): while a
  // row/search/declaration landing's own `alignUnderHeader` watch is
  // actively correcting `scrollTop` for a target whose file section is
  // STILL settling (a gap it just opened, a placeholder swapping in), that
  // SAME resize is exactly what this effect's own `scrollCompensation`
  // would otherwise see — and, right after `virtualizer.scrollToOffset()`
  // already jumped `scrollTop` to an ESTIMATED position for that same
  // target in the same commit, `scrollCompensation`'s "was this section
  // entirely above scrollTop before it resized" check (deliberately old-
  // height-only, see that function's own doc — checking the NEW height too
  // was tried and reverted, since it broke the ordinary "reading up through
  // a file that's still settling shouldn't get shoved back down" case this
  // effect exists for) can't tell "genuinely scrolled past a while ago"
  // apart from "this is the very section a landing just jumped into, this
  // same batch" — applying its delta on top of `alignUnderHeader`'s own
  // correction double-compensates and shoves the reader past the landing
  // target entirely. `isAligning()` is `true` for as long as ANY watch,
  // anywhere, is still active (a module-level counter, not scoped to one
  // file) — broader than just this one target, but a landing settling
  // ANYWHERE is inherently a moment compensation can't reliably tell apart
  // from what it's meant to correct for, and the watch itself is short
  // (300ms at most, `ALIGN_WATCH_MS`).
  //
  // §105: a shell turning into a section REPLACES the element rather than resizing it, so the heights are kept per PATH,
  // not per element, and the observed elements are reconciled after every commit that may have swapped one (only the new
  // ones are observed, and the ones that left are unobserved) (a layout
  // effect, so the new element is observed before it is first painted): the new element's first notification is compared
  // with the shell's last height, and the difference above the viewport is compensated like any other resize. The
  // replaced element (gone from the document) reports a zero size; that is ignored.
  //
  // #1561 (docs/design.md §15 「見積もりの高さからの置き換え」): whether a height is an ESTIMATE (a shell, or a section
  // still showing "Loading diff…"; `data-estimated-height`, `lib/estimatedHeight.ts`) is read from the element on every
  // notification and recorded with the height — at notification time the element is already the real one, so the
  // change is judged by the PREVIOUS record's mark. A section straddling the viewport's top whose old height was an
  // estimate is compensated too (bottom pinned, or the proportion kept); `scrollCompensation` has the rules, and
  // processes the batch in `top` order against the running scrollTop (every `top` here is the post-change layout).
  const sectionObserverRef = useRef<ResizeObserver | null>(null);
  const sectionHeightsRef = useRef(new Map<string, { height: number; estimated: boolean }>());
  const sectionPathsRef = useRef(new WeakMap<Element, string>());
  const observedSectionsRef = useRef(new Set<Element>());
  // #1561: the estimate marks (placeholder divs) inside real sections, observed too — see the callback below.
  useLayoutEffect(() => {
    // No sections before the pane is attached (§70): run again once they are.
    if (!scrollElAttached) return;
    const contentEl = contentRef.current;
    if (!contentEl || typeof ResizeObserver === 'undefined') return;

    const heights = sectionHeightsRef.current;
    const paths = sectionPathsRef.current;
    const observed = observedSectionsRef.current;
    const markerPaths = new WeakMap<Element, string>();
    heights.clear();

    // Whether the section's root is drawn with an estimated height now. A placeholder inside it (not the shell root, which
    // goes with its element) is observed as well: its removal is the only notification a replacement of the same height gives.
    const readEstimated = (root: HTMLElement, path: string): boolean => {
      const marker = findEstimatedMarker(root);
      if (marker !== null && marker !== root && !markerPaths.has(marker)) {
        markerPaths.set(marker, path);
        observer.observe(marker);
      }
      return marker !== null;
    };

    const observer = new ResizeObserver((entries) => {
      const changes: SectionHeightChange[] = [];
      const markerEntries: Element[] = [];
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        if (markerPaths.has(el)) {
          markerEntries.push(el);
          continue;
        }
        if (!el.isConnected) continue; // Replaced (a shell by its section): the new element reports.
        const path = paths.get(el);
        if (path === undefined) continue;
        const newHeight = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        const prev = heights.get(path);
        // No prior height recorded means this is the observation that
        // immediately follows a fresh `observe()` call (`ResizeObserver`
        // always fires once for a newly-observed target) — nothing to
        // compensate for yet, just a baseline to compare the next one
        // against.
        // `estimated` is the PREVIOUS record's: by now the element is already the real one (#1561).
        if (prev !== undefined && prev.height !== newHeight) {
          changes.push({ top: el.offsetTop, oldHeight: prev.height, newHeight, estimated: prev.estimated });
        }
        heights.set(path, { height: newHeight, estimated: readEstimated(el, path) });
      }
      // After the sections (so a replacement that changed the height is compensated by the previous record's mark): a
      // placeholder that left (a zero size) means the mark is to be read again.
      for (const marker of markerEntries) {
        if (marker.isConnected) continue;
        const path = markerPaths.get(marker);
        observer.unobserve(marker);
        markerPaths.delete(marker);
        const record = path === undefined ? undefined : heights.get(path);
        const root = path === undefined ? null : document.getElementById(fileDomId(path));
        if (path !== undefined && record !== undefined && root !== null) {
          heights.set(path, { height: record.height, estimated: readEstimated(root, path) });
        }
      }
      if (changes.length === 0 || followingRef.current || isAligning()) return;
      const scrollEl = scrollRef.current;
      if (!scrollEl) return;
      const delta = scrollCompensation(changes, scrollEl.scrollTop, scrollEl.clientHeight);
      if (delta !== 0) scrollEl.scrollTop += delta;
    });
    sectionObserverRef.current = observer;

    return () => {
      observer.disconnect();
      sectionObserverRef.current = null;
      observed.clear();
    };
  }, [scrollElAttached, realScope]);
  useLayoutEffect(() => {
    const observer = sectionObserverRef.current;
    if (!observer) return;
    const heights = sectionHeightsRef.current;
    const paths = sectionPathsRef.current;
    const observed = observedSectionsRef.current;
    const alive = new Set<Element>();
    const visiblePaths = new Set<string>();
    for (const file of visibleFiles) {
      visiblePaths.add(file.path);
      const el = document.getElementById(fileDomId(file.path));
      if (!el) continue;
      alive.add(el);
      if (observed.has(el)) continue;
      observed.add(el);
      paths.set(el, file.path);
      observer.observe(el);
    }
    for (const el of observed) {
      if (alive.has(el)) continue;
      observer.unobserve(el);
      observed.delete(el);
    }
    // A file that left the list (`h`) is compared with nothing when it comes back.
    for (const path of heights.keys()) if (!visiblePaths.has(path)) heights.delete(path);
  }, [visibleFiles, realPaths, scrollElAttached, realScope]);

  // docs/design.md §70 「位置を覚えて戻す」. Remembers the item under the sticky header on every scroll (throttled by
  // rAF; never read at unmount), and once the session's files are drawn puts the pane back where it was.
  const visibleFilesRef = useRef(visibleFiles);
  // The files are still the other range's (a snapshot being made): what the pane shows is not this key's place yet.
  const filesStaleRef = useRef(false);
  const restoreSessionRef = useRef<PositionKey | null>(null);
  const restoreStopRef = useRef<(() => void) | null>(null);
  const [restoreRequest, setRestoreRequest] = useState<(Omit<RestoreRequest, 'done'> & { sessionId: PositionKey }) | null>(null);
  // A request left from another session goes (adjusted while rendering, once).
  if (restoreRequest !== null && restoreRequest.sessionId !== posKey) setRestoreRequest(null);
  const restoreActiveRef = useRef(false);
  const restoreSeqRef = useRef(0);
  const sessionIdRef = useRef<PositionKey>(posKey);
  useLayoutEffect(() => {
    sessionIdRef.current = posKey;
    visibleFilesRef.current = visibleFiles;
    filesStaleRef.current = filesQuery.isPlaceholderData;
    restoreActiveRef.current = restoreRequest !== null && restoreRequest.sessionId === posKey;
  });
  const finishRestore = useCallback((token: number) => {
    setRestoreRequest((r) => (r !== null && r.token === token ? null : r));
  }, []);
  const restoreContext = useMemo<RestoreRequest | null>(
    () => (restoreRequest !== null && restoreRequest.sessionId === posKey ? { ...restoreRequest, done: finishRestore } : null),
    [restoreRequest, posKey, finishRestore],
  );

  useEffect(() => {
    if (!trackPosition || !scrollElAttached) return;
    const pane = scrollRef.current;
    if (!pane) return;
    let frame: number | null = null;
    const capture = () => {
      frame = null;
      if (filesStaleRef.current) return; // Not before this range's own files are there: the DOM is the other range's.
      if (sessionIdRef.current !== posKey) return; // The DOM is already another session's: never write it under this key.
      // Not while a restore or a landing is moving the pane (its own scrolls are not the reader's); look again after.
      if (restoreActiveRef.current || isAligning()) {
        frame = requestAnimationFrame(capture);
        return;
      }
      // A position that is still waiting to be put back is not overwritten by the scrolls before that. After a switch to
      // a session with nothing remembered, the first scrolls may be the old session's scrollTop clamped to the new
      // content; that is still where the reader is looking, so it is recorded.
      if (planSessionRef.current === posKey && restoreSessionRef.current !== posKey) return;
      const position = measureDiffPosition(
        pane,
        visibleFilesRef.current.map((f) => f.path),
        paneHeaderHeight(pane, FALLBACK_HEADER_HEIGHT_PX),
      );
      if (!position) return;
      rememberDiffPosition(posKey, position);
    };
    const onScroll = () => {
      if (frame === null) frame = requestAnimationFrame(capture);
    };
    pane.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      pane.removeEventListener('scroll', onScroll);
      if (frame !== null) cancelAnimationFrame(frame); // A pending frame never writes into another session's key.
    };
  }, [trackPosition, scrollElAttached, posKey]);

  useEffect(() => {
    // A different session is decided afresh once its files are drawn; what was following the old one stops.
    restoreSessionRef.current = null;
    restoreActiveRef.current = false;
    restoreStopRef.current?.();
    restoreStopRef.current = null;
  }, [posKey]);
  // Moving to Commits before the restore happened ends the plan (it is decided at mount only): the files that
  // arrive next are a commit's, not the session's Changes.
  useEffect(() => {
    if (!trackPosition) planSessionRef.current = null;
  }, [trackPosition]);
  useEffect(() => {
    if (!trackPosition || planSessionRef.current !== posKey || !scrollElAttached || !filesQuery.isSuccess || filesQuery.isPlaceholderData) return;
    if (restoreSessionRef.current === posKey) return;
    restoreSessionRef.current = posKey;
    setPendingRestore(posKey, null);
    const position = recallDiffPosition(posKey);
    const pane = scrollRef.current;
    if (!position || !pane) return;
    restoreStopRef.current?.();
    restoreStopRef.current = null;
    const file = visibleFilesRef.current.find((f) => f.path === position.path);
    const section = file ? document.getElementById(fileDomId(position.path)) : null;
    if (!file || !section) {
      pane.scrollTo({ top: 0 }); // The file has left the diff (or is hidden): the top.
      return;
    }
    const headerHeight = paneHeaderHeight(pane, FALLBACK_HEADER_HEIGHT_PX);
    // A file drawn as the rendered Markdown view has no grid, so no item to put back: its header. (Any other file waits for
    // its `SplitDiff`, however late its diff arrives.)
    const noGrid = isRenderedMarkdownView(position.path, selectRendered(useAppStore.getState()), file.entry.too_large);
    if (file.entry.collapsed || noGrid || position.key === null) {
      // Nothing of the file's rows to put back: its header under the gap a file selection leaves (a collapsed file), or the
      // spot between rows / on the header, exactly.
      restoreStopRef.current = alignUnderHeader(
        scrollRef,
        () => document.getElementById(fileDomId(position.path)),
        file.entry.collapsed || noGrid ? CARD_GAP_PX : headerHeight + position.offset,
      );
      return;
    }
    // Bring the file's section near first, so it is awake and fetched; then its `SplitDiff` lands the item. The pane's own
    // scrolls from here on are not the reader's: `restoreActiveRef` is up before they can be seen.
    restoreActiveRef.current = true;
    markReal([position.path]); // its `SplitDiff` takes the request: not a shell (§105).
    alignOnce(pane, section, CARD_GAP_PX);
    setRestoreRequest({
      sessionId: posKey,
      path: position.path,
      key: position.key,
      offset: position.offset,
      print: position.print ?? null,
      sectionGap: CARD_GAP_PX,
      token: ++restoreSeqRef.current,
    });
  }, [trackPosition, scrollElAttached, filesQuery.isSuccess, filesQuery.isPlaceholderData, posKey, markReal]);
  useEffect(() => () => restoreStopRef.current?.(), []);
  // A selection made while a restore is under way (a key in the window, the file tree, a search, a comment) takes over:
  // the request ends and so does the follow, so the restore does not pull the pane back from the new landing.
  useEffect(() => {
    return useAppStore.subscribe((state, previous) => {
      if (state.selection.nonce === previous.selection.nonce) return;
      // The cursor put on the file about to be restored, without scrolling (`KeyboardNav`), pulls nothing away from the restore.
      if (!state.selection.scroll && state.selection.path === pendingRestore(sessionIdRef.current)) return;
      restoreStopRef.current?.();
      restoreStopRef.current = null;
      restoreActiveRef.current = false;
      setRestoreRequest(null);
    });
  }, []);
  // A request that is not taken (the diff never loads) or that the reader scrolls away from ends. When it gives up, the pane
  // stays where `alignOnce` brought it: at the file's section, not at the item.
  useEffect(() => {
    const pane = scrollRef.current;
    if (!restoreRequest || !pane) return;
    const clear = () => setRestoreRequest(null);
    const timer = setTimeout(clear, RESTORE_GIVE_UP_MS);
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    const options = { capture: true, passive: true } as const;
    for (const type of events) pane.addEventListener(type, clear, options);
    return () => {
      clearTimeout(timer);
      for (const type of events) pane.removeEventListener(type, clear, options);
    };
  }, [restoreRequest]);

  // Review n1 (docs/design.md §6 "トグル"): keeps whatever row the reader was
  // looking at fixed on screen across a `since_viewed` unit's `from viewed`/
  // `from base` toggle (a pill click, or the `s` shortcut's bulk switch) — see
  // `lib/sinceViewedScrollAnchor.ts`'s own top doc for why this lives HERE,
  // one PANE-WIDE mechanism, rather than each file's own `SplitDiff`
  // independently racing the others over this same pane's `scrollTop`.
  //
  // Subscribed at the STORE level (`useAppStore.subscribe`, which zustand
  // notifies SYNCHRONOUSLY inside `set()`, strictly before React has
  // re-rendered anything) rather than requiring the toggle's own caller to
  // capture inline — the `s` shortcut (`App.tsx`) and the sticky strip's own
  // pill (`FileHeader.tsx`) both call `setSinceViewedVsBase`/
  // `setAllSinceViewedVsBase` directly, from code that has no idea this
  // component (or any DOM position) exists at all, so there's no single
  // "caller" to capture from.
  //
  // Review p1: watches `sinceViewedToggleSeq`, NOT `sinceViewedVsBase`
  // itself — `useSetFileState`'s `onMutate` calls `clearSinceViewedVsBase`
  // on every plain Viewed PUT (dropping a stale `from base` override for a
  // unit that just stopped being `since_viewed`), which changes
  // `sinceViewedVsBase`'s own identity but is not a reader-initiated toggle
  // at all (nor is `pruneSinceViewedVsBase`, run on every `/files` that
  // drops a unit, or the per-`marked`-path `clearSinceViewedVsBase` of a
  // Viewed-pattern mark, Issue #1522) — watching the Set itself fired this same capture/correct dance
  // for a `v` landing too, fighting that landing's OWN `alignUnderHeader`
  // over `scrollTop`, and held `isAligning()` true for the whole 300ms watch
  // even when (usually) the Viewed PUT had just collapsed the very unit
  // being "aligned" to, so `getEl()` below never found anything at all.
  // `sinceViewedToggleSeq` only ever advances from an ACTUAL change made by
  // `setSinceViewedVsBase`/`setAllSinceViewedVsBase` (store's own doc).
  const pendingSinceViewedAnchorRef = useRef<ScrollAnchor | null>(null);
  useEffect(() => {
    return useAppStore.subscribe((state, previous) => {
      if (state.sinceViewedToggleSeq === previous.sinceViewedToggleSeq) return;
      const scrollEl = scrollRef.current;
      if (!scrollEl) return;
      const rect = scrollEl.getBoundingClientRect();
      pendingSinceViewedAnchorRef.current = captureVisibleScrollAnchor(scrollEl, rect.top, rect.bottom);
    });
  }, []);
  // A reactive read purely to re-run the layout effect below the instant
  // the toggle's own re-render commits — the VALUE itself is never read
  // here (the subscription above already saw it, before the render).
  const sinceViewedToggleSeqForScrollAnchor = useAppStore((s) => s.sinceViewedToggleSeq);
  useLayoutEffect(() => {
    const pending = pendingSinceViewedAnchorRef.current;
    if (!pending) return;
    pendingSinceViewedAnchorRef.current = null;
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const targetOffset = pending.top - scrollEl.getBoundingClientRect().top;
    const getEl = () => findScrollAnchorElement(pending);
    // Review n1: ONE synchronous correction first (`alignOnce`), so the
    // very first frame the toggle actually paints already has the target
    // back in place — `alignUnderHeader`'s own first pass only runs on the
    // FOLLOWING `requestAnimationFrame`, which would otherwise show one
    // frame of the pre-correction (potentially very different) layout.
    // `alignUnderHeader` then keeps watching for the rest of its window,
    // for any LATER reflow (the unit's own left-side tokenization finishing
    // asynchronously, say) — and, for exactly as long as it's active,
    // `isAligning()` also suppresses this component's own
    // `scrollCompensation` above from double-correcting the SAME resize.
    //
    // Review q2: if `el` isn't even found NOW, there's nothing to align to
    // yet — registering `alignUnderHeader` anyway would hold `isAligning()`
    // true for its whole window on the chance a LATER reflow makes the
    // anchor appear, which never happens for an anchor that's simply gone
    // (scrolled out, collapsed, or since_viewed's own `id`/`data-row` no
    // longer resolving) and would needlessly block `scrollCompensation`
    // elsewhere on the page for that whole window.
    const el = getEl();
    if (!el) return;
    alignOnce(scrollEl, el, targetOffset);
    return alignUnderHeader(scrollRef, getEl, targetOffset);
  }, [sinceViewedToggleSeqForScrollAnchor]);

  // Issue #229 (docs/design.md §2 "Unified 表示" "切り替えたら表示の状態は
  // 初期状態に戻す"): the half of a Split ⇄ Unified switch the store's own
  // `setDiffLayout` can't do — it resets the store-held view state, but
  // the file folds are server state (a PUT each), and the scroll position
  // belongs to this pane. Same shape as the `since_viewed` anchor just
  // above: a store subscription, which zustand runs synchronously inside
  // `set()` BEFORE React re-renders, sees the pre-switch DOM, so it can
  // note which file's header is at the top then; the layout effect below
  // puts that header back at the top once the switch has rendered
  // (anchoring on a row instead wouldn't work — the reset gaps fold back
  // up, so the row is often gone). Every way of switching (the header
  // toggle, its "…" menu row, `u`) only calls `setDiffLayout`, so all of
  // them land here.
  const resetFoldsForLayoutSwitch = useResetFoldsForLayoutSwitch(sessionId);
  const layoutSwitchInputsRef = useRef({ visibleFiles, resetFoldsForLayoutSwitch });
  useLayoutEffect(() => {
    layoutSwitchInputsRef.current = { visibleFiles, resetFoldsForLayoutSwitch };
  }, [visibleFiles, resetFoldsForLayoutSwitch]);
  const pendingLayoutTopFileRef = useRef<string | null>(null);
  useEffect(() => {
    return useAppStore.subscribe((state, previous) => {
      // The SHOWN layout (docs/design.md §13「幅が足りない Split は一時的に Unified にする」): it moves
      // when the saved one is switched, and also when the window / panels make a Split fit or not.
      const shown = selectShownDiffLayout(state);
      if (shown === selectShownDiffLayout(previous)) return;
      const inputs = layoutSwitchInputsRef.current;
      const scrollEl = scrollRef.current;
      if (scrollEl) {
        const boxes: FileSectionBox[] = [];
        for (const file of inputs.visibleFiles) {
          const el = document.getElementById(fileDomId(file.path));
          if (!el) continue;
          const rect = el.getBoundingClientRect();
          boxes.push({ path: file.path, top: rect.top, bottom: rect.bottom });
        }
        pendingLayoutTopFileRef.current = topFileSection(boxes, scrollEl.getBoundingClientRect().top);
      }
      // "Viewed または生成ファイルなら畳む、そうでなければ展開" — only for the files whose
      // fold differs, and only in this (the open) session. One batch, not a
      // `useSetFileState` per file — see `resetFoldsForLayoutSwitch`'s doc.
      if (state.diffLayout !== previous.diffLayout) {
        inputs.resetFoldsForLayoutSwitch();
      } else {
        // A temporary switch keeps the view state (gaps, peeks, history, folds are not
        // layout-specific). Only the open rendered popover goes: its unit key is re-keyed in
        // Unified (`unifyRenderedByUnit`), so a key opened in one layout may not exist in the other.
        useAppStore.setState({ renderedOpenPopover: new Map() });
      }
    });
  }, []);
  const diffLayoutForScrollAnchor = useAppStore(selectShownDiffLayout);
  useLayoutEffect(() => {
    const path = pendingLayoutTopFileRef.current;
    if (path === null) return;
    pendingLayoutTopFileRef.current = null;
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const getEl = () => document.getElementById(fileDomId(path));
    const el = getEl();
    if (!el) return;
    // `CARD_GAP_PX` below the pane's top — where a file selection
    // (`scrollIntoView` with `.section`'s own `scroll-margin-top`) puts a
    // card too. `alignUnderHeader` keeps it there while the switched
    // sections (and the folds the PUTs above change) settle.
    alignOnce(scrollEl, el, CARD_GAP_PX);
    return alignUnderHeader(scrollRef, getEl, CARD_GAP_PX);
  }, [diffLayoutForScrollAnchor]);

  function handleRefresh() {
    refresh.mutate(undefined, {
      onSuccess: (outcome) => {
        // An `updated` outcome is announced by the head reconcile above
        // (the refreshed session info shows the new head); toasting here
        // too would just duplicate that message.
        // Not when the refreshed info still carries a `poll_error` (a PR
        // session whose GitHub lookup failed fell back to a local refresh):
        // the PR's head was not checked, and the header's "Auto-update
        // failed" stays (docs/design.md §1 "巡回の失敗の通知"). `useRefresh`
        // awaits the session info refetch before this runs.
        const pollError = queryClient.getQueryData<SessionInfo>(keys.session(sessionId))?.poll_error;
        if (outcome.type === 'unchanged' && !pollError) {
          pushToast(t('diff.upToDate'));
        }
      },
      onError: (err) => pushToast(t('diff.refreshFailed', { message: err.message }), 'danger'),
    });
  }

  // Issue #293: `DiffFooter` consumes `lspTrustOpenRequest`, but it is not
  // mounted while `SessionUnavailable` stands in below — drop a request that
  // arrives then, or it would sit in the store and open the popover later.
  const hasSessionData = sessionQuery.data !== undefined;
  const hasLspTrustOpenRequest = useAppStore((s) => s.lspTrustOpenRequest !== null);
  const clearLspTrustOpenRequest = useAppStore((s) => s.clearLspTrustOpenRequest);
  useEffect(() => {
    if (!hasSessionData && hasLspTrustOpenRequest) clearLspTrustOpenRequest();
  }, [hasSessionData, hasLspTrustOpenRequest, clearLspTrustOpenRequest]);

  // Issue #191 (docs/design.md §7「セッション情報の取得の失敗」): with no data
  // yet there is no `info` to build `HeaderBar` from, so a small header
  // (sidebar toggle + SessionSwitcher) and a body stand in — never a
  // header-less screen that traps the reader on this session. With data
  // left over from before, a failed refetch (`isError` stays true) keeps
  // rendering from it, and `sessionError` becomes a `'session'` notice.
  if (!sessionQuery.data && develop) {
    // The Develop screen has its own header and no footer: the failure is said in the pane (§69).
    return (
      <div className={styles.root} {...coveredProps(covered)}>
        {/* No `setScrollEl`: this pane holds no files and no spacer, and a ref here would leave `scrollElAttached` true
            when the real pane takes over, so the files would mount in the same commit as the pane (§70). */}
        <div className={styles.scrollPane} tabIndex={-1} data-diff-scroll>
          <div className={styles.scrollContent}>
            {sessionQuery.isError && <div className={styles.error}>{sessionQuery.error.message}</div>}
          </div>
        </div>
      </div>
    );
  }
  if (!sessionQuery.data) {
    return (
      <SessionUnavailable
        // A 404 is `StaleSessionGuard` about to drop the selection: say
        // nothing for the frame before it does.
        error={
          sessionQuery.isError && !(sessionQuery.error instanceof ApiError && sessionQuery.error.status === 404)
            ? sessionQuery.error.message
            : null
        }
        sessionId={sessionId}
        cloneMissing={
          sessionQuery.error instanceof ApiError && sessionQuery.error.code === 'clone_missing'
            ? { displayPath: sessionQuery.error.displayPath }
            : null
        }
        onRetry={() => void retrySession(queryClient, sessionId)}
        onClose={closeSession}
        covered={covered}
      />
    );
  }

  const info = sessionQuery.data;
  const sessionError = sessionQuery.isError ? sessionQuery.error.message : null;
  const githubSyncNotice: GithubSyncNotice = {
    state: info.github_sync.state,
    error: info.github_sync.error,
    enabled: info.github_sync.enabled,
    longPending,
  };
  // Stage 2: a single language's own active install overrides the plain
  // `'lsp'` notice's text (and, on failure, its tone) — computed BEFORE
  // calling `headerNotices` (a plain function of worktree/connection/
  // GitHub/comments/missing-languages, with no notion of an install in
  // progress, and `lib/headerNotices.test.ts` already covers it as such),
  // then applied via `.map` below rather than mutating that function's own
  // freshly-built result in place.
  const singleLspInstallState =
    missingLanguages.length === 1 ? effectiveLspInstallState(missingLanguages[0], installStateOnly(lspInstallState[missingLanguages[0].id])) : undefined;
  const lspTextOverride =
    missingLanguages.length === 1 ? lspInstallStatusOverride(missingLanguages[0].server, singleLspInstallState, t) : null;
  // `NoticesOverflowChip`'s summary chip and list rows read `notice.tone`
  // (Issue #160 stage 2; since Issue #262 the only place the trust
  // notice's tone shows at all) and have no other way to know a trust POST
  // failed, so a failed one flows through here, same shape as
  // `lspTextOverride` above.
  const wordedNotices = (
    headerNotices(
      language,
      info.worktree_status,
      effectiveConnectionStatus,
      githubSyncNotice,
      info.remote_head,
      threadsQuery.error?.message ?? null,
      // A language whose install just succeeded but hasn't finished fading
      // out yet is already included here (`missingLanguages`'s own
      // `keepActive` argument above), so it keeps producing the `'lsp'`
      // notice for as long as its section/chip stays visible.
      missingLanguages,
      // Same "still showing through its own fade-out" reasoning as
      // `missingLanguages` above, via `activeTrustLanguageIds`.
      untrustedLanguages,
      failedLanguages,
      info.worktree_update_skipped,
      info.pr_candidate,
      sessionError,
      info.poll_error,
      warnedLanguages,
      info.setup,
      updateLanguages,
      info.worktree_head?.relation ?? null,
    ).map((n): Notice => {
      if (n.key === 'lsp' && lspTextOverride !== null) {
        return { ...n, text: lspTextOverride, tone: singleLspInstallState?.status === 'error' ? 'danger' : n.tone };
      }
      if (n.key === 'lspTrust' && trustState?.status === 'error') {
        return { ...n, tone: 'danger' as const };
      }
      return n;
    })
  ).filter(
    // The Mac's own rows, whose buttons and reads the outward listener does not serve (§94): not drawn, in the narrow "⋯" menu either.
    (n) => (n.key !== 'prPromote' || canPrPromote) && (n.key !== 'setupFailed' || canSetupLog) && (n.key !== 'worktreeUnassigned' || canWorktreePrepare),
  );
  // Issue #1033: a running / finished / failed update words its row (and makes a failure `danger`).
  const notices = sortNoticesBySeverity(applyLspUpdateOverrides(wordedNotices, updateLanguages, lspInstallState, t));
  // Derived from `notices` (not the raw `connectionStatus`) so Refresh only
  // gets the amber "pay attention to me" treatment exactly when the
  // "Live updates off" chip is actually showing — not during `idle`/the
  // `CONNECTING_GRACE_MS` window, which `headerNotices` already treats as
  // quiet (see `effectiveConnectionStatus` above).
  const connectionAttention = notices.some((n) => n.key === 'connection');
  // Only a FAILED GitHub sync (danger tone) gives Refresh the attention
  // treatment — the plain "waiting" (warn) notice isn't something Refresh
  // fixes on its own (it's waiting on a head match the syncer will notice
  // by itself), but a failure's retry path genuinely is a manual refresh
  // (see docs/design.md §16, "失敗の扱い").
  const githubSyncAttention = notices.some((n) => n.key === 'github' && n.tone === 'danger');
  // A held `remote_head` (docs/design.md §16 "行コメント"): Refresh is
  // exactly the fix (manually catching up releases the hold, same as any
  // other refresh), so it gets the same attention treatment as a failed
  // GitHub sync or a dead connection.
  const newCommitsAttention = notices.some((n) => n.key === 'newCommits');
  const refreshAttention = connectionAttention || githubSyncAttention || newCommitsAttention;
  // No Viewed progress for a commit (docs/design.md §28).
  const viewedCount = readOnly ? 0 : orderedFiles.filter((f) => f.entry.viewed).length;
  const totalCount = readOnly ? 0 : orderedFiles.length;
  // What the commit's diff compares: its first parent (the merge-base for a
  // root commit, where there is no better sha for a GitHub link) and itself.
  // A Develop worktree snapshot's (§69): its left side and the tree written from the working tree.
  const commitEntry = commit !== null ? commitsQuery.data?.commits.find((c) => c.sha === commit) : undefined;
  const diffBaseSha = snapshot !== null ? snapshot.base : commitEntry ? (commitEntry.parents[0] ?? info.merge_base_sha) : info.merge_base_sha;
  const diffHeadSha = snapshot !== null ? snapshot.tree : (commit ?? info.head_sha);
  const footerProps = {
    sessionId,
    info,
    sha: diffHeadSha,
    filePaths,
    diffPaneRef: scrollRef,
    notices,
    missingLanguages,
    untrustedLanguages,
    updateLanguages,
    onDismissLspLanguage: handleDismissLspLanguage,
    onCheckAgainLsp: recheckLanguageServers,
    lspTrustAuthorValue: lspTrustAuthor(lspStatusQuery.data),
    connectionStatus,
    commentsErrorMessage: threadsQuery.error?.message ?? null,
    sessionErrorMessage: sessionError,
    onRetrySession: () => retrySession(queryClient, sessionId),
    onOpenSetupLog: openSetupLog,
    onRefresh: handleRefresh,
    refreshPending: refresh.isPending,
  };
  return (
    <NarrowBarSlotContext.Provider value={barSlot}>
    <div className={styles.root} ref={setRootEl} {...coveredProps(covered)}>
      {!develop && (
      <InHeaderSlot>
      {narrow ? (
        <NarrowHeaderBar
          sessionId={sessionId}
          info={info}
          totalCount={totalCount}
          viewedCount={viewedCount}
          commentCount={commentCount}
          onRefresh={handleRefresh}
          refreshPending={refresh.isPending}
          noticesProps={footerProps}
        />
      ) : (
      <HeaderBar
        sessionId={sessionId}
        info={info}
        scrollElRef={scrollRef}
        totalCount={totalCount}
        viewedCount={viewedCount}
        commentCount={commentCount}
        refreshAttention={refreshAttention}
        githubSyncAttention={githubSyncAttention}
        newCommitsAttention={newCommitsAttention}
        connectionAttention={connectionAttention}
        onRefresh={handleRefresh}
        refreshPending={refresh.isPending}
        reviewRequestCount={reviewRequestCount}
        reviewRequestNewCount={reviewRequestNewCount}
        reviewRequestsOpen={reviewRequestsOpen}
        onOpenReviewRequests={onOpenReviewRequests}
        // §39: the `…` menu's `Setup script…` row — every managed worktree, script set or not (Issue #786).
        onOpenSetupLog={hasSetupScriptRow(info) ? openSetupLog : undefined}
      />
      )}
      </InHeaderSlot>
      )}
      {/* §38: base…head and SHA, Synced, the language servers and the "✦ N" / "⚠ N" chips, in the window's footer.
          Not in the Develop screen (§69): it has its own footer. Not on the narrow screen (§92). */}
      {!develop && !narrow && <DiffFooter {...footerProps} />}
      {setupLogOpen && !develop && <SetupLogDialog sessionId={sessionId} setup={info.setup} repo={repoRecord} worktreeStatus={info.worktree_status} onClose={closeSetupLog} fallbackFocusRef={scrollRef} />}

      {/* `tabIndex={-1}`: programmatically focusable (never in the tab
          order) — `SearchBar.tsx`'s Esc/× close hands focus
          back here (docs/design.md §20 "検索" "キー": "閉じる（Esc / ×）と
          フォーカスを差分のペインへ戻す"). */}
      <div className={styles.scrollPane} ref={setScrollEl} tabIndex={-1} data-diff-scroll>
        <RestorePositionContext.Provider value={restoreContext}>
        <div className={narrow ? `${styles.scrollContent} ${styles.scrollContentNarrow}` : styles.scrollContent} ref={contentRef}>
          {readOnly && !develop && commitsQuery.isError && (
            <div className={styles.error}>{t('common.commitsLoadFailed', { message: commitsQuery.error.message })}</div>
          )}
          {readOnly && !develop && commitsQuery.isSuccess && commitsQuery.data.commits.length === 0 && (
            <div className={styles.empty}>{t('common.noCommits')}</div>
          )}
          {filesQuery.isError && (
            <div className={styles.error}>{t('common.filesLoadFailed', { message: filesQuery.error.message })}</div>
          )}
          {filesQuery.isSuccess && orderedFiles.length === 0 && (
            <div className={styles.empty}>
              {emptyText ?? (readOnly ? t('diff.noChangedFilesCommit') : t('common.noChangedFilesSession'))}
            </div>
          )}
          {/* Every file exists, but `hideViewed` hides all of them — a
              distinct state from the "no changed files" one above (that's
              the session itself being empty; this is the toggle's doing).
              Drawn as a mark in the middle of the pane rather than a line
              of text at the top (2026-09-20, at the user's request): this
              is the end of a review, and it should look like one. The
              sentence stays underneath, naming the toggle so it's obvious
              how to get the files back. The whole mark (snake and
              sentence) fades out while Party Snake plays — that reaction
              is the same snake, bigger, in the same middle of the pane,
              and two of them read as a double image (2026-09-21, at the
              user's request). Only hidden, never unmounted, so it can
              fade back in over the same element. */}
          {filesQuery.isSuccess && orderedFiles.length > 0 && visibleFiles.length === 0 && (
            <div className={`${styles.allViewed} ${partySnakePlaying ? styles.allViewedHidden : ''}`}>
              <AllViewedIcon size={128} />
              <p className={styles.allViewedText}>{t('diff.allViewed')}</p>
            </div>
          )}
          {scrollElAttached && visibleFiles.map((file, i) => {
            const key = `${commit ?? resetKey ?? ''}:${file.path}`;
            const sectionRef = i === visibleFiles.length - 1 ? setLastCardEl : undefined;
            // §105: a file that has not been near the viewport and is not selected is a shell.
            if (lazySections && !realPaths.has(file.path)) {
              return <FileSectionShell key={key} entry={file.entry} layout={diffLayoutForScrollAnchor} observe={observeShell} sectionRef={sectionRef} />;
            }
            return (
            <FileDiffSection
              key={key}
              sessionId={sessionId}
              entry={file.entry}
              scrollElRef={scrollRef}
              contentRef={contentRef}
              // M4 段階 3b review fix: passed down from `info` (which
              // `DiffView` already has) rather than `FileDiffSection`/
              // `SplitDiff` each calling `useSession` themselves —
              // `useThreads` alone stays self-fetched per-file (one shared
              // query key, no extra network cost).
              isPullRequest={isPullRequestSession === true}
              commentsHeld={commentsHeld}
              // Issue #774 (docs/design.md §41): a session takes questions
              // (a pull request or a local branch), a commit's diff does not.
              questionsAllowed={!readOnly}
              sessionHeadSha={diffHeadSha}
              // Issue #109 a4: same "DiffView already has it" reasoning as
              // `sessionHeadSha` above — `repo` may still be `null` for a
              // moment (`useRepos` hasn't resolved yet); `baseSha` is
              // `info.merge_base_sha` itself, not re-derived.
              repo={repo}
              baseSha={diffBaseSha}
              // Only the actually-last file gets measured (see
              // `setLastCardEl`) — every earlier one is unaffected by the
              // trailing spacer below and doesn't need the extra
              // `ResizeObserver`.
              sectionRef={sectionRef}
              nearStart={nearStartRef}
              // Kept past `h` only for the draft: drawn as a folded file (header, the draft's thread and editor).
              keptForDraft={hideViewed && file.path === keptDraftPath && isHiddenByViewed(file.entry, hideViewed)}
            />
            );
          })}
          {/* A draft whose file is not in the diff (also a diff with no file left): its editor after the last card, Submit off. Outside
              the last card (`sectionRef`), so the measuring below is the card's alone. */}
          {endDraftKind !== null && <EndDraftBlock sessionId={sessionId} kind={endDraftKind} scrollElRef={scrollRef} headerHeight={CARD_GAP_PX} />}
          {/* Trailing space after the last file's card, sized so the
              browser's native max scroll lands that card's own STICKY
              HEADER flush with the pane's bottom edge (2026-09-20: "スク
              ロールの下限はヘッダまで") — every row scrolled out above it,
              header included, reading as a closed card regardless of the
              card's own length (see FileHeader's `atEnd` styling). Two
              reasons this needs to exist at all:
              1. A short last card's own top needs `CARD_GAP_PX` of
                 clearance below the pane's top edge to satisfy
                 `scroll-margin-top` (`scrollIntoView`, the scroll-to-file
                 effect above and FileTree/KeyboardNav) — without room past
                 the content's own bottom edge, the native max scroll is
                 capped before that alignment is reachable.
              2. The sticky header itself needs room to scroll clear of the
                 card, or it stays visually pinned over the card's own
                 final lines forever (2026-09-19, from the real app).
              Sized off the last card's own HEADER height alone
              (`lastHeaderHeight`, measured live by `setLastCardEl` — not
              the whole card: reaching "header flush with the pane's
              bottom" no longer depends on how long the card's body is)
              rather than a fixed guess; this value is always large enough
              to also satisfy job 1, so nothing needs to combine the two.
              `marginTop: -CARD_GAP_PX` cancels one `.scrollContent` `gap`
              that otherwise falls between the last card and this spacer,
              adding reachable scroll room this height doesn't account for
              (2026-09-19, measured in the real app). Only rendered when
              there's at least one VISIBLE file. */}
          {visibleFiles.length > 0 && (
            <div
              aria-hidden
              style={{
                height: Math.max(0, paneHeight - CARD_GAP_PX - lastHeaderHeight),
                marginTop: -CARD_GAP_PX,
              }}
            />
          )}
        </div>
        </RestorePositionContext.Provider>
      </div>
      {/* Issue #161 (docs/design.md §21 "web"): a sibling of `.scrollPane`
          above, not inside it — a fixed-height (well, resizable) block
          after a `flex: 1; min-height: 0` pane naturally takes real layout
          space from it rather than overlaying it, exactly like
          `SidebarResizer`/`.sidebar` do for the sidebar's own width. Renders
          nothing at all while the dock is closed (`StorybookDock`'s own
          early return). */}
      {!readOnly && (
        <StorybookDock
          sessionId={sessionId}
          baseSha={info.merge_base_sha}
          headSha={info.head_sha}
          rootHeight={rootHeight}
        />
      )}
      {/* The narrow screen's selection bar (docs/design.md §92) is drawn here by the `SplitDiff` that holds the selection. */}
      {narrow && <div ref={setBarSlot} className={styles.narrowBarSlot} />}
    </div>
    </NarrowBarSlotContext.Provider>
  );
}
