// Client-only UI state (zustand): selected session/file. Server state
// (sessions, files, diffs) lives in TanStack Query, not here.

import { create } from 'zustand';
import { persist, type PersistStorage, type StorageValue } from 'zustand/middleware';

import type { NoteRange } from './lib/worktreeNotes';
import type { CliError, DiffSide, FileEntry, PartySnakeEvent, Sha } from './api/types';
import { sinceViewedUnitsIn } from './lib/decls';
import type { FoldOverride } from './lib/decls';
import { addDismissedLspLanguage, DISMISSED_LSP_LANGUAGES_KEY, loadDismissedLspLanguages } from './lib/lspDismissed';
import { goBack, goForward, pushHistory, type History, type HistoryEntry, type ScrollAnchor } from './lib/history';
import type { Range } from './lib/hunks';
import type { PrAction } from './lib/prActions';
import { cardTabKey } from './lib/questions';
import type { ThreadsFilter } from './lib/threadsPanel';
import { subscribeStorageKeys } from './lib/storageSync';
import { DEVELOP_COLLAPSED_SECTIONS_KEY, loadCollapsedSections, persistCollapsedSections, withSectionCollapsed, type DevelopSection } from './lib/collapsedSections';
import { COLLAPSED_REPOS_KEY, DEVELOP_COLLAPSED_REPOS_KEY, loadRepoIdSet, persistRepoIdSet, withRepoCollapsed } from './lib/collapsedRepos';
import type { LineSelection } from './lib/rangeDrag';
import type { LspInstallUiState } from './lib/lspInstall';
import type { LspTrustUiState } from './lib/lspTrust';
import {
  addKeptOffTrustSession,
  KEPT_OFF_TRUST_SESSIONS_KEY,
  loadKeptOffTrustSessions,
  removeKeptOffTrustSession,
} from './lib/lspTrustDismissed';
import type { PeekChain } from './lib/peekChain';
import { firstVisible, peekCardId } from './lib/peekChain';
import type { MatchKey } from './lib/search';
import { clampCommitGraphWidth, DEFAULT_COMMIT_GRAPH_WIDTH } from './lib/commitGraphWidth';
import { clampFullFileRatio, DEFAULT_FULL_FILE_RATIO, pushFullFile, stepFullFile } from './lib/fullFile';
import type { FullFileHistory, FullFileOpen } from './lib/fullFile';
import { clampSidebarWidth, DEFAULT_SIDEBAR_WIDTH } from './lib/sidebarWidth';
import { clampDevelopListWidth, DEFAULT_DEVELOP_LIST_WIDTH } from './lib/developListWidth';
import {
  clampDevelopPanelWidth,
  DEVELOP_PANEL_ORDER,
  DEFAULT_DEVELOP_PANEL,
  DEFAULT_DEVELOP_PANEL_WIDTH,
  isDevelopPanelId,
  type DevelopPanelForm,
  type DevelopPanelId,
} from './lib/developPanel';
import type { AppMode } from './lib/appMode';
import { can } from './lib/capabilities';
import { isNarrowScreen, narrowUsesMouse } from './lib/isNarrowScreen';
import { isRemoteMode } from './lib/remoteAccess';
import { isReviewOnly, readTabSelection, writeTabSelection } from './lib/reviewOnly';
import { translator } from './i18n/translate';
import type { DevelopFilesView, DevelopRange } from './lib/developChanges';
import {
  DEFAULT_SIDEBAR_PANEL,
  isSidebarPanelId,
  migrateSidebarPanel,
  type SidebarPanelId,
} from './lib/sidebarPanels';
import { canDockSidebar, shownDiffLayout, sidebarForm, type SidebarForm, type SidebarLayoutInput } from './lib/sidebarLayout';
import { clampStorybookPanelHeight, DEFAULT_STORYBOOK_PANEL_HEIGHT } from './lib/storybookPanelHeight';
import {
  clampRightPanelWidth,
  DEFAULT_RIGHT_PANEL_TAB,
  DEFAULT_RIGHT_PANEL_WIDTH,
  isRightPanelTab,
  MIN_RIGHT_PANEL_WIDTH,
  type RightPanelTab,
} from './lib/rightPanel';
import { clampTerminalHeight, DEFAULT_TERMINAL_HEIGHT } from './lib/terminalPanelHeight';
import { forwardToOtherWindow, type ForwardedActionName } from './lib/otherWindow';
import { type UpdaterOverlayState } from './lib/tauri';
import type { ThemePreference } from './lib/theme';
import {
  APP_PREF_KEYS,
  createAppPrefsSync,
  parsePrefsText,
  pickPrefs,
  readEmbeddedPrefs,
  usesAppPrefs,
  type AppPrefKey,
  type AppPrefs,
} from './lib/appPrefs';
import { addToast, type Toast, type ToastTone } from './lib/toasts';
import type { UnseenRun } from './lib/suggestionRunWatch';
import { newerPolledAt } from './lib/syncedAt';
import { clickMovedAway } from './lib/clickTrack';
import { isLatestDefinitionClick, PENDING_PREPARING_TIMEOUT_MS } from './lib/lspStartingText';

/** How long a click waits for its answer before the pending mark shows (docs/design.md §10
 * "待っている間の印"): an answer that comes sooner never flickers one. */
export const PENDING_MARK_DELAY_MS = 200;

/** Which part of the screen a click was made on. */
export type PendingMarkSurface = 'diff' | 'peek' | 'fullFile';

/** The identifier a click is waiting on, until the pending mark is drawn under it (§10). Matched
 * against a line when it is drawn (`lib/usePendingMark.ts`), never held as a DOM node: a virtual
 * list reuses its rows. `start`/`end` are UTF-16 indexes into the line text (`identifierAt`'s), for the DOM. */
export interface PendingMark {
  /** The click's number (`nextDefinitionClick`): an answer ends only its own click's mark. */
  seq: number;
  surface: PendingMarkSurface;
  path: string;
  /** The clicked side's line number. The full-file pane is always `'right'`. */
  line: number;
  side: 'left' | 'right';
  start: number;
  end: number;
  commit: Sha | null;
  /** A peek card, told apart from other cards of the same `path` (`hostPath`, root row, depth). */
  cardKey?: string;
  /** `false` until `PENDING_MARK_DELAY_MS` has passed. */
  visible: boolean;
  /** The click was an Option+click: its answer is the Usages root's (the Callers panel ends it). */
  waitingUsages: boolean;
}

/** The reason a click could not show anything, drawn at the click point (`components/ClickNote`,
 * docs/design.md §8 「出ない理由を見せる」 ピーク). One at a time; `seq` is the click's number. */
export interface ClickNote {
  seq: number;
  text: string;
  tone: ToastTone;
  /** The "opens when it's ready" note: wears the spinner and ends when the click is answered. */
  busy: boolean;
  /** The click's position in the viewport. */
  point: { x: number; y: number };
  /** Bumped by every show, so a replaced note of the same click gets its own timeout. */
  nonce: number;
}

/** Where a surface's pending mark lives, for dropping it when that place goes away. */
export interface PendingMarkPlace {
  surface: PendingMarkSurface;
  path?: string;
  cardKey?: string;
}

let clickNoteNonce = 0;

let pendingMarkTimer: ReturnType<typeof setTimeout> | null = null;
/** The insurance for a Usages root that never answers (see `awaitUsagesRoot`). */
let usagesMarkTimer: ReturnType<typeof setTimeout> | null = null;

/** Empty jump history — no jump has happened yet this session (or the
 * session just changed — see `setSelectedSessionId`). */
const EMPTY_HISTORY: History = { entries: [], index: -1 };

/** Two columns or one — see `AppState.diffLayout` (docs/design.md §2
 * "Unified 表示"). */
export type DiffLayout = 'split' | 'unified';

/** Issue #493: the diff colour palette (docs/design.md §2 「色覚への配慮」). */
export type DiffPalette = 'default' | 'pd' | 'tritan';

/** Key for one declaration unit within `sinceViewedVsBase` (Issue #113,
 * docs/design.md §6 "前回 Viewed 時点との差分" "トグル") — `path` and `key`
 * joined with a separator that can't appear in either (a `\u0000` byte
 * never appears in a real file path or declaration key), same convention as
 * every other "join two strings into one Map/Set key" spot in this file
 * (e.g. `useSetFileState`'s own `seqKey` in `api/queries.ts`). Exported so
 * `SplitDiff.tsx`/`FileHeader.tsx`/`App.tsx` all build the exact same key a
 * given unit resolves to. */
export function sinceViewedUnitKey(path: string, key: string): string {
  return `${path}\u0000${key}`;
}

/** The `vsBase` value the `s` shortcut's bulk toggle should apply to EVERY
 * one of `units` (docs/design.md §6 "キー `s`"): `false` (`from viewed`, the
 * default) if even ONE of `units` is currently `from base`; `true` (`from
 * base`) only when NONE of them are — i.e. every `since_viewed` unit is
 * already showing `from viewed`, so there's nothing left to switch except
 * "all the way to `from base`". A pure function of `units`/`vsBase` (not a
 * store action itself) so `App.tsx`'s `KeyboardNav` can decide the value to
 * pass `setAllSinceViewedVsBase` without reaching into `useAppStore.getState()`
 * mid-render, and so the rule itself is unit-testable on its own. */
export function decideAllSinceViewedVsBase(units: { path: string; key: string }[], vsBase: Set<string>): boolean {
  return !units.some((u) => vsBase.has(sinceViewedUnitKey(u.path, u.key)));
}

export interface Selection {
  /** The file path the diff pane should scroll to next (set by clicking a
   * FileTree entry, or by j/k navigation). Not persisted: it's a one-shot
   * scroll target, not durable state. */
  path: string | null;
  /** The declaration (by key) within `path` the diff pane should scroll to
   * — set by `n`/`p` navigation or a FileTree declaration click, `null`
   * for a plain file-level selection. `j`/`k` reset this to `null` (see
   * `selectPath`): a file move without a specific declaration in mind
   * shouldn't leave a stale one selected, which would otherwise make `v`
   * (below) toggle Viewed on the wrong thing. Not persisted, same as
   * `path`. */
  decl: string | null;
  /** `false` for a selection made by clicking the code itself (`focusUnit`):
   * the cursor moves, nothing scrolls — the user is already looking at it.
   * `true` for `selectPath`/`selectDecl` (tree click, j/k/n/p), which bring
   * the target into view. */
  scroll: boolean;
  /** Bumped on every `selectPath`/`selectDecl` call, including re-selecting
   * the same target. `DiffView`'s scroll-to-file effect depends on this
   * whole object (not just `path`), so clicking the same file twice — or
   * j/k landing back on the file it started from — still re-triggers the
   * scroll, which a plain `path` dependency wouldn't (its value wouldn't
   * change). */
  nonce: number;
  /** Whether landing on this selection should UNFOLD a folded declaration
   * first — docs/design.md §11, "ジャンプ先が畳まれていたら展開する":
   * `true` for an explicit jump (the store's own `jumpTo`,
   * and `[`/`]` via `lib/useJumpTo.ts`'s `historyBack`/`historyForward`,
   * which pass `{ unfold: true }` to `selectDecl`) — landing a reader on a
   * declaration that's folded (Viewed → server `collapsed`, or manually
   * folded via ▾) would otherwise show them nothing. `false` for every other
   * caller of `selectPath`/`selectDecl`/`focusUnit` (a FileTree declaration
   * click, `n`/`p`, a code click) — those don't reveal anything folded on
   * their own — and, since a 2026-09-25 review (#131), for EVERY search
   * landing too (`SearchBar.tsx`'s `landOn`): docs/design.md §20 "検索"
   * "範囲" changed the rule from "open whatever's hidden in place" to
   * "anything not currently displayed is skipped" — `lib/useSearch.ts`'s own
   * `filterNavigable` already keeps a match behind a fold/gap/run/popover
   * from ever becoming "current" to begin with (the same way it already kept
   * one behind a collapsed FILE or a `hideViewed`-hidden declaration from
   * ever being navigable), so `landOn` never has anything left to reveal.
   *
   * `SplitDiff`/`RenderedDiff`'s own scroll-to-declaration effect is what
   * actually acts on this: a `declFolds` override (the same "temporary
   * look" mechanism a ▾ click uses — `lib/decls.ts`'s `isFolded` doc), or
   * expanding a hunk gap/rendered "run" — never a server `collapsed` patch,
   * which is paired with Viewed and must stay that way. */
  unfold: boolean;
  /** Precisely where within `path`'s diff to land — docs/design.md §11,
   * "戻り先は行" and "着地", and §20 "検索" "着地". `null` for every ordinary
   * selection (land on the declaration's own first line). Non-`null` in two
   * cases: `[`/`]` (via `lib/useJumpTo.ts`'s `historyBack`/`historyForward`)
   * returning to a history entry that was itself pushed as the ORIGIN of a
   * Ctrl+Shift+click or a peek's "Go" (`jumpTo`'s own `origin` option,
   * `{kind: 'row'}`/`{kind: 'peek'}`) — or a search landing
   * (`SearchBar.tsx`'s `landOn`, never pushed to `history` at all), which
   * builds `{kind: 'row'}`/`{kind: 'renderedRow'}` for a line match or
   * `{kind: 'thread'}` for a comment match — see `lib/history.ts`'s
   * `ScrollAnchor` for all four kinds. `SplitDiff`/`RenderedDiff`'s own
   * scroll-to-declaration effects are the readers: each prefers whichever
   * anchor kind is its own over the ordinary declaration-first-line landing,
   * degrading back to it if the anchor's row has no display item right now
   * (a gap, a fold, a since-changed diff, or simply the other view's own
   * anchor kind while THIS one is mounted). */
  anchor: ScrollAnchor | null;
  /** Whether landing on this selection should FLASH (the durable-ish "just
   * navigated here" film — `SplitDiff.tsx`'s `RowProps.flash`/`FileHeader`'s
   * `.flash`/`FileTree`'s `.fileRowActive`, all keyed off `useFlash`).
   * `true` for every `unfold: true` selection (the store's own `jumpTo`,
   * `lib/useJumpTo.ts`'s `historyBack`/`historyForward`) — `false` for a
   * search landing (docs/design.md §20 "検索" "着地", `SearchBar.tsx`'s
   * `landOn` is the one caller that passes `{ flash: false }`): a search
   * result is expected to be landed on repeatedly (Enter held, stepping
   * through dozens of matches), and flashing every single one would be
   * constant noise the reader can't turn off, unlike an explicit jump/`[`/`]`
   * (rare, deliberate, one-at-a-time). Since search now also always passes
   * `unfold: false` (that field's own doc, 2026-09-25 review, #131), `flash`
   * and `unfold` happen to agree for every caller today — `flash` is kept as
   * its own separate field regardless, rather than folded into `unfold`,
   * since the two answer genuinely different questions (open what's hidden,
   * vs. draw attention once landed) that a future caller could still want to
   * mix independently. Also read by `FileDiffSection.tsx`/`FileTree.tsx`'s
   * own file-level `useFlash` calls (a search landing with no covering
   * declaration lands with `decl: null`, which would otherwise read as an
   * ordinary file-level jump and flash the header/tree row). Meaningless
   * whenever `unfold` is `false` for a NON-search caller too (`useFlash` is
   * never even invoked from a state where nothing scrolled), so every OTHER
   * selection (`selectPath`/`focusUnit`, `n`/`p`, a plain code click) simply
   * leaves this at its default `true` too — it's inert there. */
  flash: boolean;
}

/**
 * The one open line-comment editor app-wide (M4 段階 3b, docs/design.md §16
 * "行コメント"): a new comment ("+" on `(path, side, line)`) or an edit of
 * an existing one (`commentId` set, PATCH on submit instead of POST) — both
 * share this shape since the editor UI and its "does my target row still
 * exist" resolution (`SplitDiff.tsx`, against whatever `rows` a refresh
 * hands it) work identically either way. Lives in the store, not local
 * `DiffView` state, for two reasons: `ReviewDialog` (a sibling of
 * `DiffView` under `App.tsx`, not a descendant) needs to know at open time
 * whether an editor with unsaved text is open, for its own info line; and a
 * draft must survive the `SplitDiff` instance that opened it being torn
 * down and rebuilt across a `head_updated` refresh (docs/design.md §16
 * "行コメント" "下書き" — refreshing re-resolves the draft's position
 * against the new `rows`/`decls` instead of losing it).
 * Not persisted (page reload, unlike an in-session refresh, does lose it).
 */
export type CommentDraftMode = 'comment' | 'question';
/** Which of a line's `Comments` / `✦ Questions` tabs is chosen (Issue #774). */
export type CardTab = 'comment' | 'question';
/** A chosen tab with the order it was chosen in (`seq` counts up across all keys), so a Rendered popover can
 * follow the latest of several keys (`lib/questions.ts`'s `resolveCardTab`). */
export interface CardTabChoice {
  tab: CardTab;
  seq: number;
  /** Where it was chosen: absent for the main diff (also a landing and a send), else the peek card's own key
   * (`lib/questions.ts`'s `cardPlaceKey`). A place that holds an editor follows only the choices of its own place. */
  place?: string;
}

/** Where a reply / edit was started (Issue #1019): the diff (and the Threads panel's off-diff
 * cards) or the Conversation panel. The same thread can be drawn in both, and there is one
 * `commentDraft`, so only the side that started it shows the editor. */
export type CommentDraftOrigin = 'diff' | 'conversation';

/**
 * One open peek card, by what makes it that card (docs/design.md §10 "カードの行へのコメント"): the host file's chain
 * (`hostPath`, `originRow`), its absolute `depth`, and `cardId` (`peekCardId`: every link from the root down, so a card
 * of the same declaration under another parent is another card).
 */
export interface PeekCardRef {
  hostPath: string;
  originRow: number;
  depth: number;
  cardId: string;
  /** The text of the card's file's rows (`rawRowsSignature`) the draft was started on, so a card that reads another text
   * hands the draft back to the diff (docs/design.md §10). Not part of the card's identity (`sameCardRef`). */
  rowsSig?: string | null;
}

export function sameCardRef(a: PeekCardRef | undefined, b: PeekCardRef | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.hostPath === b.hostPath && a.originRow === b.originRow && a.depth === b.depth && a.cardId === b.cardId;
}

interface CommentDraftBase {
  /** Issue #1595 (docs/design.md §16 「送ったセッションの下書きだけ」): the session this draft was opened in (`selectedSessionId` when it was made).
   * Set only where a fresh draft object is built; every spread / move / restore keeps it. The send hooks apply a result only to a draft of the
   * session that sent it. For a Develop note (`noteSurface`, §103) the value is just the Review selection at the time it was opened and
   * means nothing: the send hooks never match a note. */
  sessionId: number | null;
  /** Where this draft was started; absent means `'diff'`. */
  origin?: CommentDraftOrigin;
  /** Set when the draft was started inside a peek card: only that card draws its editor, and the diff, the tail and the
   * panels draw none (`diffDraftOf`). Moved to wherever it is pressed again, and dropped when the card goes
   * (`settleCardDraft`), so the draft is always drawn somewhere. */
  card?: PeekCardRef;
  /** Set when the draft was handed back from a card that is gone (`releasedCardDraft`): the file's section then shows its
   * editor even where the file is folded or hidden, so the text is never left with no place. Cleared when the draft is
   * pressed again (moved), sent or closed. */
  releasedFromCard?: boolean;
  path: string;
  text: string;
  /** Set when editing an existing comment (PATCH on submit) instead of
   * creating a new one (POST): one of the viewer's own pending comments
   * (`editThreadId` null → `PATCH /comments/{id}`) or published ones
   * (`editThreadId` set). Always `null` for a reply (`replyToThreadId` set
   * instead — a reply is never an edit). */
  commentId: string | null;
  /** Id of the thread that holds `commentId`, set only when editing one of
   * the viewer's own PUBLISHED comments (issue #43,
   * `PATCH /threads/{thread_id}/comments/{comment_id}`, docs/design.md §16
   * "スレッド"). `null` for an edit of a pending comment (that still goes
   * through `PATCH /comments/{id}`, which guards "still pending"), a new
   * comment, and a reply. */
  editThreadId: string | null;
  /** M4 段階 4b: set when this draft is a REPLY to an existing thread
   * (`store.ts`'s `openReplyDraft`) rather than a new/edited comment —
   * `commentId` stays `null` (a reply is always a fresh `ThreadComment`,
   * never an edit of one). `path`/`side`/`line` mirror the thread's own
   * position (`Thread.line ?? Thread.original_line`) — used for
   * `ReviewDialog`'s "unsaved comment" warning location and for matching
   * "same target" on a repeat click, but NOT for placement: the reply
   * editor always renders inside its own thread's `ThreadCard` (replacing
   * the card's foot buttons), never spliced into `hunks.ts`'s display
   * items the way a new/edit draft is. */
  replyToThreadId: string | null;
  /** Set once a moved head is noticed while this draft has
   * non-empty text — `SplitDiff`'s editor shows the "diff was refreshed"
   * warning exactly when this is true AND its target row still resolves;
   * see `markCommentDraftRefreshed`'s own doc. Reset to `false` every time
   * a fresh draft opens (`openCommentDraft` always replaces the whole
   * object). */
  refreshedSinceOpened: boolean;
  /** Issue #774 (docs/design.md §41 "表示（web）"): which tab of a NEW draft's
   * editor is showing — a line `comment` or a `question` to Claude. The text is
   * shared: switching tabs keeps it. Always `comment` for a reply and an edit
   * (they have no tabs). */
  mode: CommentDraftMode;
  /** Bumped every time `openCommentDraft`/`openReplyDraft` actually moves
   * focus to this editor — a fresh open, or a repeat "+"/Edit/Reply that
   * decided to keep rather than replace (see those actions' own doc).
   * `CommentEditor` compares this against a module-level "last nonce I
   * focused" so it only steals focus when the reader just asked for it,
   * not on every remount (the virtualizer scrolling its row back into
   * view). */
  openedNonce: number;
  /** Issue #1586 (docs/design.md §16 「送信の失敗」): why the last send of this draft failed, worded when drawn. Written by the
   * mutation hooks' `onError` (the editor may be gone by then), cleared by the next send; a draft opened anew has none, a kept one
   * (same object spread) keeps it. */
  submitError?: DraftSubmitError;
  /** Set (to the `openedNonce` of that press) when a "+" / Reply / file comment pressed at ANOTHER target kept this draft
   * (`keepDraft`, not a same-target press): the diff then brings the draft's editor into view, landing on its place when it
   * is not drawn (docs/design.md §16 "残った下書きへ寄せる", Issue #1585 / #1584). Dropped by a same-target press. */
  revealNonce?: number;
}

/** What failed, kept unworded: a request's own message (`''`: none), the head having moved (409 of a new comment), or Ask's error. */
export type DraftSubmitError = { message: string } | { headMoved: true } | { askError: unknown };

/**
 * Where a Develop note's (docs/design.md §103) editor is: the Develop diff, the `Files` range's text, or the full-file pane beside
 * the diff. A draft with one is a note for Claude, not a comment: it is never sent to GitHub and `diffDraftOf` leaves it out
 * of every diff but the Develop one.
 */
export type NoteSurface = 'diff' | 'files' | 'pane';

/** A draft on a diff line (new, edit or reply). */
export interface LineCommentDraft extends CommentDraftBase {
  subject: 'line';
  side: DiffSide;
  line: number;
  /** Set on a note's draft (§103): which surface its editor is on. A `files` / `pane` draft has `side: 'right'` (a full file has one text). */
  noteSurface?: NoteSurface;
  /** On a `diff` note's draft: the range of the changes it was opened in (§103). Its left side is that range's base, so a left draft is drawn only while that range is shown;
   * a right one is the working tree, in any. What `Add` records. */
  noteRange?: NoteRange;
  /** Issue #1007 (docs/design.md §41 "行コメントにする"): set on a NEW draft made by a question card's
   * `Post as comment`: the thread it came from, which a successful send deletes. Kept through edits of the text
   * and the range; a draft opened later never has it (every open builds a fresh object). */
  fromQuestionThreadId?: number;
  /** M4 段階 4b (docs/design.md §16 "スレッド"): the first line of a
   * multi-line NEW draft's range, set by dragging the "+" (`openCommentDraft`'s
   * `opts.startLine`, or `setCommentDraftRange` while the draft is open —
   * `SplitDiff.tsx`'s drag handler, #374) — `null` for a single-line draft, an EDIT, or a
   * reply (none of which can carry a range: an edit never moves its
   * position, and a reply isn't anchored to a line at all). Always
   * `start_line < line` once set (`lib/rangeDrag.ts`'s `dragRangeLines`
   * normalizes the order — the pointer may travel up or down — before
   * `SplitDiff.tsx` calls into this store). */
  startLine: number | null;
}

/** Issue #801 (docs/design.md §16 "ファイル単位のコメント"): a draft on the
 * file as a whole — a new "Comment on this file", or an edit / reply of a
 * file thread's comment. No position: it's drawn at the end of the file's
 * "File comments" section, never spliced into the rows, and has no range, no
 * Question tab and no suggestion. */
export interface FileCommentDraft extends CommentDraftBase {
  subject: 'file';
  side: null;
  line: null;
  startLine: null;
  fromQuestionThreadId?: undefined;
}

export type CommentDraft = LineCommentDraft | FileCommentDraft;

/** The draft if it is a line draft (the range / "+" logic only ever deals with those). */
export function lineDraftOf(draft: CommentDraft | null | undefined): LineCommentDraft | null {
  return draft?.subject === 'line' ? draft : null;
}

/** The draft if it was started in the diff (or in the Threads panel's cards, which count as the
 * diff; `origin` absent means so). A reply / edit started in the Conversation panel
 * (`origin: 'conversation'`, Issue #1019) has its editor there, so the diff must not keep a card
 * visible or open a popover for it. */
export function diffDraftOf(draft: CommentDraft | null | undefined): CommentDraft | null {
  // A note's draft on a full-file text (§103) is that text's, not the diff's; a draft of a peek card is that card's.
  return draft && !draft.card && (draft.origin ?? 'diff') === 'diff' && (draft.subject !== 'line' || (draft.noteSurface ?? 'diff') === 'diff') ? draft : null;
}

/** The draft if it was started in the peek card `card` (and only there), else `null`. */
export function cardDraftOf(draft: CommentDraft | null | undefined, card: PeekCardRef): CommentDraft | null {
  return draft && draft.card && sameCardRef(draft.card, card) && (draft.origin ?? 'diff') === 'diff' && draft.subject === 'line' && draft.noteSurface === undefined ? draft : null;
}

type PeeksByPath = Map<string, { version: string | null; chains: Map<number, PeekChain> }>;

/**
 * Whether the card is drawn as a card now (docs/design.md §10 "カードが見えなくなったときの書きかけ"): its chain is open, the
 * card is at or below `firstVisible` (shallower ones are bands) and is the same card (`peekCardId`). Read off the chain
 * state, never the DOM, so a card the virtual scroll merely unmounted still counts. `current` names a host file whose rows
 * moved on: its entry (stamped with the old rows) no longer counts, which is how a stale chain is gone without a write.
 */
export function peekCardVisible(peeks: PeeksByPath, card: PeekCardRef, current?: { hostPath: string; version: string | null }): boolean {
  const entry = peeks.get(card.hostPath);
  if (!entry) return false;
  if (current && current.hostPath === card.hostPath && entry.version !== current.version) return false;
  const chain = entry.chains.get(card.originRow);
  if (!chain || card.depth >= chain.length || card.depth < firstVisible(chain)) return false;
  return peekCardId(chain, card.depth) === card.cardId;
}

/** A draft whose card has gone: with text (an edit counts as having some) it keeps living, as the diff's own, marked as
 * handed back so its file shows it wherever the file is; empty, it closes. */
function releasedCardDraft(draft: CommentDraft): CommentDraft | null {
  if (draft.text.trim().length === 0 && draft.commentId === null) return null;
  const { card: _card, ...rest } = draft;
  return { ...rest, releasedFromCard: true } as CommentDraft;
}

/** The patch for a draft that became `next`: the draft, and the tab of its place for a draft that lives on (`withDraftTab`,
 * as when it was opened, so its editor is on the tab of its mode). Empty when nothing changed. */
function draftPatch(state: { commentDraft: CommentDraft | null; cardTabs: Record<string, CardTabChoice> }, next: CommentDraft | null): { commentDraft?: CommentDraft | null; cardTabs?: Record<string, CardTabChoice> } {
  if (next === state.commentDraft) return {};
  if (next === null) return { commentDraft: null };
  const cardTabs = withReleasedTab(state.cardTabs, next);
  return cardTabs === state.cardTabs ? { commentDraft: next } : { commentDraft: next, cardTabs };
}

/** The selection after the chains became `peeks`: a card's selection goes (it is cleared, never moved) once its card is no longer drawn
 * (docs/design.md §10 "範囲と Suggest change"), by the same decision as a card's draft (`peekCardVisible`). */
export function settleCardSelection(selection: LineSelection | null, peeks: PeeksByPath, current?: { hostPath: string; version: string | null }): LineSelection | null {
  if (!selection?.card || peekCardVisible(peeks, selection.card, current)) return selection;
  return null;
}

/** The patch for a write of `peeksByPath`: the `commentDraft` (empty when it is not a card's or its card is still there) and
 * the `lineSelection` (the same for a selection made in a card). */
function settledDraftPatch(
  state: { commentDraft: CommentDraft | null; cardTabs: Record<string, CardTabChoice>; lineSelection: LineSelection | null },
  peeks: PeeksByPath,
): { commentDraft?: CommentDraft | null; cardTabs?: Record<string, CardTabChoice>; lineSelection?: LineSelection | null } {
  const patch: { commentDraft?: CommentDraft | null; cardTabs?: Record<string, CardTabChoice>; lineSelection?: LineSelection | null } = draftPatch(state, settleCardDraft(state.commentDraft, peeks));
  const selection = settleCardSelection(state.lineSelection, peeks);
  if (selection !== state.lineSelection) patch.lineSelection = selection;
  return patch;
}

/** The draft after the chains became `peeks`: unchanged unless it belongs to a card that is no longer drawn. The one place
 * every write to `peeksByPath` goes through, so a draft is never left naming a card that is not there. */
export function settleCardDraft(draft: CommentDraft | null, peeks: PeeksByPath, current?: { hostPath: string; version: string | null }): CommentDraft | null {
  if (!draft?.card || peekCardVisible(peeks, draft.card, current)) return draft;
  return releasedCardDraft(draft);
}

/** The line numbers chosen on a full-file text (§103), by line number like `LineSelection`. */
export interface NoteFileSelection {
  surface: Exclude<NoteSurface, 'diff'>;
  path: string;
  anchorLine: number;
  endLine: number;
}

/** Why a send was refused (§103 「送る」): the chat is open but not connected (`disconnected`), or no chat is open to take it (`no_chat`). */
export type NoteSendFailure = 'disconnected' | 'no_chat';

/** A jump to a diff note's line, kept in the store until the diff of `range` is there to resolve it. */
export interface DevelopJump {
  nonce: number;
  sessionId: number;
  path: string;
  side: 'left' | 'right';
  line: number;
  /** The range to land in. */
  range: 'branch' | 'unpushed';
  /** The line is anchored (flashed and scrolled to): not when a left side's range is not the one it was written in, whose lines are another text. */
  anchored: boolean;
}

/** A request to send notes to a worktree's chat (§103 「送る」). */
export interface DevelopNoteSend {
  nonce: number;
  sessionId: number;
  /** The message. */
  text: string;
  /** The notes it is made of: removed once the chat has taken it. */
  ids: string[];
}

/**
 * The diff's draft, narrowed to the kind its screen offers (§103): where notes are on (the Develop changes) a line draft is shown only if it is a note's,
 * and where they are not only if it is a comment's or a question's. File drafts and replies are left as they are.
 */
export function diffDraftOfKind(draft: CommentDraft | null | undefined, notesOn: boolean, shown: NoteRange = 'branch', unpushedGone = false): CommentDraft | null {
  const d = diffDraftOf(draft);
  if (d !== null && d.subject === 'line' && (d.noteSurface !== undefined) !== notesOn) return null;
  // A note's left draft of another range is not this diff's (§103).
  return notesOn && noteDraftOutOfRange(d, shown, unpushedGone) ? null : d;
}

/** A note's draft on a diff's left side that was opened in another range than `shown`: its line is of another base, so no editor is drawn for it (§103). */
export function noteDraftOutOfRange(draft: CommentDraft | null | undefined, shown: NoteRange, unpushedGone = false): boolean {
  // The range it was written in, `Unpushed`, cannot be chosen now (the pull request is gone): it is drawn in Branch, where it can be cancelled (`NoteEditor` stops Add).
  if (unpushedGone && shown === 'branch' && draft?.subject === 'line' && draft.noteRange === 'unpushed') return false;
  return draft?.subject === 'line' && draft.noteSurface === 'diff' && draft.side === 'left' && draft.noteRange !== undefined && draft.noteRange !== shown;
}

/** The draft if it is a note's on the full-file text of `surface` (§103), else `null`. */
export function fullFileDraftOf(draft: CommentDraft | null | undefined, surface: Exclude<NoteSurface, 'diff'>): LineCommentDraft | null {
  return draft?.subject === 'line' && draft.noteSurface === surface ? draft : null;
}

/** The state patch that shows the Conversation panel, for a "+" / Reply / Edit in the diff that is
 * refused because a draft with unsaved text started in the Conversation panel is open (Issue #1019).
 * That editor may be out of sight (another panel, the sidebar closed, the pop-out closed), and
 * a refused press with nothing to see looks like a dead button. Nothing when the pop-out is
 * already open (it shows the draft) or the draft is not a Conversation one. */
function conversationReveal(
  state: { conversationDialogOpen: boolean },
  current: CommentDraft,
  requested: CommentDraftOrigin,
): { sidebarPanel?: SidebarPanelId; sidebarLastPanel?: SidebarPanelId } {
  if (requested !== 'diff' || current.origin !== 'conversation' || state.conversationDialogOpen) return {};
  return { sidebarPanel: 'conversation', sidebarLastPanel: 'conversation' };
}

/** `AppState.viewedPatternsDialog`: the open dialog of the Viewed-by-pattern feature (§40).
 * `autoRun`: the confirmation was opened by the creation-time run, so resolving it (Mark or
 * Cancel) also clears the session's pending mark. `fromEdit`: the confirmation was opened by the
 * editor's Apply, so its Cancel goes back to the editor. */
export interface ViewedPatternsDialogState {
  kind: 'confirm' | 'edit';
  sessionId: number;
  autoRun?: boolean;
  fromEdit?: boolean;
}

/** A pressed stack row of the Review popover (`AppState.stackMove`). */
export interface StackMove {
  sessionId: number;
  number: number;
  kind: 'create' | 'switch';
}

interface AppState {
  /** The session currently shown in the right-hand diff pane. Persisted so
   * a reload comes back to the same session. */
  selectedSessionId: number | null;
  setSelectedSessionId: (id: number | null) => void;
  /** When `setSelectedSessionId` last ran (`Date.now()`), 0 for a selection
   * restored from storage. NOT persisted (not in `partializeAppState`'s
   * whitelist). The session list drops a selection it lacks only if the
   * list is newer than this (docs/design.md §7 「一覧に無いセッションの選択」,
   * Issue #486), so a session created elsewhere and selected before the list
   * caught up is kept. */
  selectedSessionAt: number;

  /** The repository last used to create (or picked in) a session, in
   * `NewSessionForm`. Persisted so the form defaults to it next time,
   * rather than always falling back to "register a new repo…". */
  lastRepoId: number | null;
  setLastRepoId: (id: number | null) => void;

  /** Which screen the diff column belongs to (docs/design.md §28): the
   * session's own `Changes`, or `Commits` (sidebar | graph | a commit's
   * read-only diff). Not persisted — every session opens on Changes. */
  view: 'changes' | 'commits';
  /** Switches the view. Everything keyed by a file path (selection, folds,
   * peeks, the jump history, ...) belongs to one screen's files, so it is
   * reset on the way in and out; the Changes selection is put back when
   * returning to Changes (`savedChanges`), and entering Commits
   * starts with no selection (the first file of the commit is selected once
   * its files load). */
  setView: (view: 'changes' | 'commits') => void;
  /** What Changes keeps by file path (selection, comment draft, folds,
   * peeks, history, ...), set aside while the view is Commits and put back on
   * the way out (docs/design.md §28). Commits' own is thrown away. */
  savedChanges: SavedChangesView | null;
  /** Session id -> the commit chosen in Commits (docs/design.md §28
   * "画面": remembered per session, not persisted). */
  selectedCommits: Record<number, string>;
  /** Chooses a commit of a session. A different commit than the current one
   * resets what is keyed by file path, like switching the view does, and
   * clears the file selection (the first file is selected once the commit's
   * files load); choosing the same commit again is a no-op. */
  selectCommit: (sessionId: number, sha: string) => void;
  /** The graph column's width in px (all sessions; persisted like
   * `sidebarWidth`). */
  commitGraphWidth: number;
  setCommitGraphWidth: (width: number) => void;
  /** The full-file pane (docs/design.md §36): its places, oldest first, and which one shows;
   * `null` while it is closed. Not persisted; `setSelectedSessionId` closes it. */
  fullFile: FullFileHistory | null;
  /** Opens the pane at a place (pushing onto its history). Opening the same place again lands
   * and lights it up again (a fresh `nonce`). */
  openFullFile: (open: FullFileOpen) => void;
  closeFullFile: () => void;
  /** ‹ › of the pane's own history (§36); a no-op at either end. Not the global `[` `]`
   * history (`history`), which the pane's moves never touch. */
  fullFileBack: () => void;
  fullFileForward: () => void;
  /** Counts `openFullFile` calls — the `nonce` of the entry it pushes. */
  fullFileNonce: number;
  /** The pane's width as a share of the diff area, all sessions (persisted;
   * `lib/fullFile.ts`'s `clampFullFileRatio`). */
  fullFileRatio: number;
  setFullFileRatio: (ratio: number) => void;
  /** The right panel's open tab (docs/design.md §47, §13「レールと 1 区画ずつの表示」), null while the
   * panel is closed (rail only); all sessions (persisted). Closed by default. */
  rightPanelTab: RightPanelTab | null;
  /** The tab opened last: written whenever a tab is opened and kept (persisted; `claude` at first)
   * for a future entry point that opens the panel without naming a tab. Nothing reads it now. */
  rightPanelLastTab: RightPanelTab;
  closeRightPanel: () => void;
  /** A rail icon: opens `tab`, or closes the panel if `tab` is `shown`, the tab actually drawn
   * (not the saved one, which a session may hide, §13). */
  toggleRightPanelTab: (tab: RightPanelTab, shown: RightPanelTab | null) => void;
  /** The right panel's width in px, all sessions (persisted; `lib/rightPanel.ts`'s
   * `clampRightPanelWidth`). */
  rightPanelWidth: number;
  setRightPanelWidth: (width: number) => void;
  /** The right panel's width on screen now (the saved width cut by the row, `RightPanelSplit`), 0 while
   * it is closed or not drawn: what Party Snake keeps clear of (docs/design.md §13). Never persisted. */
  rightPanelDrawnWidth: number;
  setRightPanelDrawnWidth: (width: number) => void;
  /** The reader's own file folds in a commit's diff: sha -> path -> collapsed
   * (a commit has no server-side fold state, docs/design.md §28). Not
   * persisted. */
  commitCollapsed: Record<string, Record<string, boolean>>;
  setCommitCollapsed: (sha: string, path: string, collapsed: boolean) => void;

  selection: Selection;
  /** Selects a whole file, clearing any specific declaration selection —
   * used by FileTree clicks and j/k. */
  selectPath: (path: string | null) => void;
  /** Selects a specific declaration within a file — used by a FileTree
   * declaration click and n/p navigation. `opts.unfold` (default `false`)
   * sets `Selection.unfold`; `opts.anchor` (default `null`) sets
   * `Selection.anchor` — only `lib/useJumpTo.ts`'s `historyBack`/
   * `historyForward` (`[`/`]`) pass either, since those are the one other
   * caller of this action (besides the store's own `jumpTo`, which builds
   * its own `Selection` directly) that's an explicit jump. `opts.flash`
   * (default `true`) sets `Selection.flash` — the ONE caller that passes
   * `false` is `SearchBar.tsx`'s `landOn` (docs/design.md
   * §20 "検索"; see `Selection.flash`'s own doc). */
  selectDecl: (
    path: string,
    decl: string | null,
    opts?: { unfold?: boolean; anchor?: ScrollAnchor | null; flash?: boolean },
  ) => void;
  /** Select without scrolling — see `Selection.scroll`. */
  focusUnit: (path: string, decl: string | null) => void;

  /** The jump history (docs/design.md §11, "ジャンプと履歴") — only `jumpTo`
   * pushes; `j`/`k`/`n`/`p` and `focusUnit` never do. Not persisted, and
   * reset (along with `callsPin`/`peekRequest`) on `setSelectedSessionId`:
   * a history entry naming a path/decl in a DIFFERENT session's diff would
   * be meaningless. */
  history: History;
  /** An explicit jump: the pushed origin is `opts.origin` if given, else
   * the current `selection` (skipped entirely if that's `path: null` too —
   * nothing to jump FROM yet); `dest` (`{ path, decl }`, no `anchor` — a
   * jump always lands on the declaration's own first line, see
   * `Selection.anchor`'s own doc) is then pushed and selected (`scroll:
   * true`, `unfold: true` — see `Selection.unfold`'s own doc for why a
   * jump, and only a jump, sets it).
   *
   * `opts.origin` (docs/design.md §11, "戻り先は行") lets a caller record
   * exactly where the jump was made FROM, down to a `ScrollAnchor` — a
   * Ctrl+Shift+click knows the row
   * it was clicked on (which may not match `selection` at all: the cursor
   * doesn't move for a jump-click), and a peek's "Go" knows the row its
   * whole chain was opened from, neither of which this store could derive
   * on its own. Building the origin from `selection` remains the default
   * for every OTHER jump site (`FileTree`, `CallsTree`), unchanged from
   * before this option existed.
   *
   * Deliberately does NOT touch `hideViewed`/collapsed state itself — this
   * store has no access to the session's `FileEntry`/`DeclEntry` data
   * needed to know whether `dest` is actually hidden or its file
   * collapsed. `lib/useJumpTo.ts`'s `useJumpTo` wraps this with that
   * "reveal, then jump" step (docs/design.md §7, "h（hideViewed）": ジャン
   * プ先が隠れていれば false にしてから飛ぶ) and is what every M3 段階
   * 4 jump site (`FileTree`, `SplitDiff`, `PeekPanel`, `CallsTree`) should
   * actually call — this raw action exists for that hook to call, not to
   * be used directly. */
  jumpTo: (path: string, decl: string | null, opts?: { origin?: HistoryEntry }) => void;
  /** Moves the history cursor back one step and returns the entry it now
   * points at (`null` at the start — see `lib/history.ts`'s `goBack` — or
   * if there's nothing there, which can't currently happen but keeps the
   * return type honest). Deliberately does NOT select/reveal anything
   * itself — same reasoning as `jumpTo`'s own doc: this store has no
   * access to `FileEntry`/`DeclEntry` data. `lib/useJumpTo.ts`'s
   * `useJumpTo` (used by `App.tsx`'s `KeyboardNav` and `DiffView`'s
   * header buttons, the only two callers of this) wraps it with that same
   * reveal step and then calls `selectDecl(path, decl, { unfold: true,
   * anchor: entry.anchor ?? null })` itself — `[`/`]` land on the target
   * the same way an explicit jump does (`Selection.unfold`'s own doc), and
   * precisely where the entry's own `anchor` says to, if it has one
   * (`Selection.anchor`'s own doc).
   * Does NOT correct for the cursor having drifted from `entries[index]`
   * via `n`/`p` since the last jump — docs/design.md §11
   * ("押した時点のカーソルのずれは補正しない"): only a jump moves the
   * history cursor, so only a jump is undone by moving it back. */
  historyBack: () => HistoryEntry | null;
  /** See `historyBack`; moves forward instead (`lib/history.ts`'s
   * `goForward`). */
  historyForward: () => HistoryEntry | null;

  /** The Calls tab's pinned root, or `null` while it follows the cursor
   * (`selection.decl`) instead — docs/design.md §12. Not
   * persisted, and reset on `setSelectedSessionId`: a pin naming a
   * declaration in a different session's diff would be meaningless. It
   * carries the scope it was made in (`commit`, docs/design.md §28): Changes'
   * pin is parked in `savedChanges` while Commits shows, and a commit's pin is
   * dropped when the view or the chosen commit changes. */
  callsPin: CallsPin | null;
  setCallsPin: (pin: CallsPin | null) => void;
  /** The Callers panel's pinned root — `callsPin`'s counterpart for the other panel
   * (docs/design.md §12 "呼び出し元", Issue #55): the two panels pin independently. Not
   * persisted, and reset on `setSelectedSessionId` like `callsPin` (which also
   * describes the `commit` scope, parking and dropping). */
  callersPin: CallersPin | null;
  setCallersPin: (pin: CallersPin | null) => void;
  /** An Option+click on an identifier (docs/design.md §12): pins the Usages root at that position
   * and shows it — the left sidebar switched to the Usages panel (the open one is hidden, §13). */
  pinUsagesAt: (pin: Omit<PositionPin, 'kind'>) => void;
  /** Bumped by every `pinUsagesAt` (and by nothing else), so the Usages root row can flash once
   * per Option+click, the same identifier again included. Not persisted. */
  usagesPinNonce: number;

  /** The one pending mark (§10 "待っている間の印"): the last click's, until its answer. Not persisted. */
  pendingMark: PendingMark | null;
  /** A click has begun: replaces any mark and shows the new one after `PENDING_MARK_DELAY_MS`. */
  beginPendingMark: (mark: Omit<PendingMark, 'visible' | 'waitingUsages'>) => void;
  /** Ends click `seq`'s mark; a newer click's mark is left alone. */
  clearPendingMark: (seq: number) => void;
  /** Ends the mark if it sits in `place` (a file / card that was redrawn or went away). The commit
   * is not compared: one path has one main diff, and when the view switches the old diff unmounts
   * (and clears) before the new one can be clicked. */
  clearPendingMarkIn: (place: PendingMarkPlace) => void;
  /** Click `seq` pinned the Usages root: the Callers panel's answer ends its mark. A root that is
   * still preparing (a 503 `preparing` is not asked again) is given up after
   * `PENDING_PREPARING_TIMEOUT_MS`, like a definition click waiting for the server. */
  awaitUsagesRoot: (seq: number) => void;

  /** The one click note (docs/design.md §8 「出ない理由を見せる」 ピーク): the last identifier click's
   * reason, at the click point. Not persisted. */
  clickNote: ClickNote | null;
  /** Shows click `seq`'s text at `point`, replacing any note. A click that is no longer the newest
   * shows nothing; one whose word has scrolled or whose pointer has wandered off since the click
   * (`lib/clickTrack.ts`) gets a toast instead. */
  showClickNote: (seq: number, point: { x: number; y: number }, text: string, tone: ToastTone, busy?: boolean) => void;
  /** Clears the note (of click `seq` if given; a newer click's is left alone). */
  clearClickNote: (seq?: number) => void;
  /** Clears click `seq`'s note only if it is the "opens when it's ready" one: the click was answered
   * some other way (a peek, a list, a flash, a jump). A reason that came in its place stays. */
  endBusyClickNote: (seq: number) => void;
  /** The note went away by the reader's doing. */
  dismissClickNote: () => void;

  /** A one-shot request from `CallsTree` for the main diff's `SplitDiff`
   * (of `anchor.path`) to open `chain` as a fresh top-level peek —
   * docs/design.md §12: clicking an in-repo, not-in-diff Calls node opens
   * a peek anchored to the actual call site, not just the declaration's
   * first line. `anchor.line` is the actual call-site line INSIDE
   * `anchor.key`'s own declaration (its right/head-side line number, not a
   * display index — `SplitDiff` resolves that itself), not just that
   * declaration's first line the way the earlier version (a lone
   * `target: DeclRef`) always did; `chain` is the whole path from the
   * clicked node's closest in-diff ancestor down to the clicked node
   * itself (`lib/callsTree.ts`'s `peekRequestForClick`), not just one link — the
   * previous "one card only" rule is withdrawn. `SplitDiff` consumes this
   * in an effect and calls `clearPeekRequest()`; until it does (the file
   * may not even be mounted yet), the request just sits here. `nonce`
   * guarantees a fresh object identity on every `requestPeek` call even
   * when `anchor`/`chain` happen to be identical to the last request (e.g.
   * clicking the same Calls node twice), so an effect keyed on the whole
   * object always re-fires. Not persisted. */
  peekRequest: { anchor: { path: string; key: string; line: number }; chain: PeekChain; nonce: number } | null;
  requestPeek: (anchor: { path: string; key: string; line: number }, chain: PeekChain) => void;
  clearPeekRequest: () => void;

  /** Whether `ConversationDialog` (M4 段階 5 追補, #41, docs/design.md §16
   * "Conversation" "ポップアウト") is open — the Conversation panel header's
   * pop-out button. Not persisted, same as `reviewOpen`/`helpOpen`: always
   * starts closed on a fresh load, and `setSelectedSessionId` also resets
   * it to `false` on every session switch (a dialog naming one session
   * must never carry over onto the next one it happens to render behind).
   * `lib/conversation.ts`'s `isConversationDialogVisible` is what actually
   * decides whether the dialog renders (this flag AND the session being a
   * PR one), not this field alone. */
  conversationDialogOpen: boolean;
  setConversationDialogOpen: (open: boolean) => void;

  /** The check run whose detail dialog (Issue #427 stage 4, docs/design.md §29 "詳細のダイアログ",
   * `components/Sidebar/CheckRunDialog.tsx`) is open, `null` when closed. Not persisted; reset on
   * every session switch like `conversationDialogOpen`. It covers the same diff area as the
   * Conversation dialog, so opening either closes the other (inside the two setters). The dialog
   * renders only while the run is in the cached Checks list. */
  checkDialogRunId: number | null;
  setCheckDialogRunId: (id: number | null) => void;

  /** When (`Date.now()`) a check re-run last succeeded in the open session, `null` if none
   * (Issue #427 stage 5, §29 "再実行"). `useChecks` polls every 3 s for 60 s after it even with
   * nothing pending (`checksRefetchInterval`). Not persisted; reset on every session switch. */
  checksRerunAt: number | null;
  setChecksRerunAt: (at: number | null) => void;

  /** Whether the Suggestions run dialog (Issue #347, docs/design.md §24
   * "画面", `components/SuggestionsDialog/RunSuggestionsDialog.tsx`) is open —
   * the Suggestions panel header's `Run` button. Not persisted, same as
   * `reviewOpen`; reset to `false` on every session switch (the dialog
   * describes one session's diff). */
  suggestionRunDialogOpen: boolean;
  setSuggestionRunDialogOpen: (open: boolean) => void;

  /** The Conversation composer's own typed-but-unsent text, keyed by
   * session id — lifted out of `ConversationComposer`'s own `useState`
   * (the send's error and the in-flight guard are no longer local either:
   * `conversationPostErrors` below, and the mutation cache; docs/design.md §16
   * "送信の失敗", Issue #1594) so the SAME draft survives the
   * composer unmounting and remounting as the reader moves it between the
   * sidebar panel and `ConversationDialog` (docs/design.md §16
   * "Conversation" "ポップアウト": only one of the two is ever actually
   * mounted at a time — the sidebar shows a "Shown in the dialog" line in
   * its place while the dialog is open — so this is never read from two
   * places at once). Not persisted: same "in-memory only, gone on reload"
   * treatment as `commentDraft`. A session absent from this record simply
   * reads as `''` (`ConversationComposer` does `conversationDrafts[id] ??
   * ''`) — no entry needed for "nothing typed yet". */
  conversationDrafts: Record<number, string>;
  setConversationDraft: (sessionId: number, text: string) => void;
  /** Issue #1594 (docs/design.md §16 「送信の失敗」): why the last post of a session's Conversation comment failed, kept raw
   * (the composer words it when drawn). Written by `useAddConversationComment`'s `onError` (the composer may be gone by then),
   * cleared by the next post and by a success. Not persisted. A session with none has no key. */
  conversationPostErrors: Record<number, unknown>;
  setConversationPostError: (sessionId: number, error: unknown | null) => void;
  /** Issue #1594: why the last delete of a Conversation comment failed, raw, keyed `conversationDeleteKey(sessionId, itemId)`.
   * Written by `useDeleteConversationComment`'s `onError`, cleared by the next delete of that item and by a success. Not persisted. */
  conversationDeleteErrors: Record<string, unknown>;
  setConversationDeleteError: (sessionId: number, itemId: string, error: unknown | null) => void;
  /** Issue #1594: sets (or, with `null`, clears) the open edit's `submitError`, only while the edit is still on `itemType`/`itemId`
   * (the item that was sent). A no-op otherwise. */
  setConversationEditSubmitError: (
    sessionId: number,
    itemType: 'comment' | 'review',
    itemId: string,
    error: unknown | null,
  ) => void;

  /** The open edit box of your own Conversation comment / review body, keyed by session id
   * (Issue #43, docs/design.md §16 "Conversation" "自分の項目の編集"). One per session.
   * Lifted into the store for the same reason as `conversationDrafts` (the sidebar ↔ dialog
   * swap remounts the panel). `original` is the body when the box opened (to tell whether
   * `text` was changed); `openedNonce` is bumped when the box should take the focus back
   * (same idea as `CommentDraft.openedNonce`). Not persisted. */
  conversationEdits: Record<number, ConversationEdit | undefined>;
  /** Opens the edit box on an item. The same item: stays open (refocus). Another item: replaces
   * the box only if the current one is unchanged (`text === original`); otherwise keeps it and
   * refocuses, so a stray click does not discard what was typed. */
  openConversationEdit: (sessionId: number, itemType: 'comment' | 'review', itemId: string, body: string) => void;
  setConversationEditText: (sessionId: number, text: string) => void;
  closeConversationEdit: (sessionId: number) => void;

  /** `ReviewDialog`'s body, per session (docs/design.md §24 "サマリーの
   * レポート"): kept across closes (Esc must not lose what the reader has
   * been typing) and cleared only by a successful submit.
   * Same treatment as `conversationDrafts`: not persisted, not reset on a
   * session switch. */
  reviewDrafts: Record<number, string>;
  setReviewDraft: (sessionId: number, text: string) => void;

  /** Whether a viewed file/declaration (not also `changed_since_viewed`)
   * is hidden from the file tree and the diff pane — the `h` shortcut and
   * `DiffView`'s header-bar toggle next to Refresh.
   * See `lib/hideViewed.ts`'s `isHiddenByViewed` for the exact rule, which
   * `FileTree`, `DiffView`/`SplitDiff`, and `App.tsx`'s `KeyboardNav` all
   * call rather than re-deriving it themselves. An app-wide preference,
   * persisted like `sidebarWidth`. Defaults to `false` —
   * hiding is opt-in. */
  hideViewed: boolean;
  setHideViewed: (on: boolean) => void;

  /** M4 "Markdown" k3 (#37, docs/design.md §19 "レンダー差分"): whether a
   * `.md`/`.markdown` file's diff shows as the rendered block-level split
   * view instead of the raw line diff — the file header's own
   * toggle. SESSION-WIDE, not per-file (the design comment: "切替はセッション
   * 全体で共通（h と同じ扱い）") — same persisted-app-wide-preference
   * treatment as `hideViewed`.
   *
   * Defaults to `true` (the design's own "rendered が既定") now that stage b
   * (#37) lands comments in the rendered view — a reader who opens a
   * Markdown file to review it can comment on it without first knowing
   * about a toggle. Stage a shipped with this defaulting to `false` for
   * everyone as a temporary measure (rendered mode had no "+"/comment
   * cards yet); the persist `migrate` below promotes that stored `false`
   * to `true` once, on load, so a returning reader isn't stuck on the old
   * default just because their browser already has it saved. Has no effect
   * on a non-Markdown file, which always shows the raw diff regardless of
   * this flag. */
  rendered: boolean;
  setRendered: (on: boolean) => void;

  /** docs/design.md §20 "検索": whether the search bar is
   * open — Ctrl+F/⌘+F, or `×`/Esc to close. Not persisted, same as
   * `helpOpen`/`reviewOpen` (always starts closed on a fresh load); reset
   * to `false` on `setSelectedSessionId` along with the rest of the search
   * slice (see `searchQuery`'s own doc for why the whole slice resets
   * there, not just this flag). */
  searchOpen: boolean;
  /** Opens the bar. Seeding `searchQuery` from a text selection is the UI's
   * own job, via `setSearchQuery` — this store has no access to it. Does
   * NOT touch `searchCurrent` (2026-09-25 review, #131 — it used to,
   * unconditionally, every open/reopen): whether the NEXT Enter/Shift+Enter
   * continues from "いま" or restarts from the screen's current top row
   * is decided at THAT moment instead, by whether "いま" is actually on
   * screen right now (`SearchBar.tsx`'s `restartOriginIfCurrentOffscreen`,
   * docs/design.md §20) — opening (or reopening, or just refocusing) the
   * bar no longer needs its own opinion on that; a `searchCurrent` left
   * over from before still gets restarted from exactly when it should
   * (invisible or gone), and otherwise picking back up where the reader
   * left off is the more useful default. */
  openSearch: () => void;
  /** Closes the bar. Leaves `searchQuery`/`searchCurrent` exactly as they
   * are — the query stays for the rest of the session, so reopening (Ctrl+F/
   * ⌘+F) picks back up on the same search rather than an empty bar.
   * A closed bar has no next/prev trigger at all — Enter/Shift+Enter only
   * exist inside the bar's own input, and F3/Shift+F3 have no key
   * assignment (docs/design.md §20 "検索" "キー", user decision 2026-09-25,
   * #131 — F3/Shift+F3 used to work while closed too, restarting from the
   * screen's current top row the same way as while open; removed as
   * needless complexity once Enter/Shift+Enter alone were judged enough). */
  closeSearch: () => void;

  /** The search bar's text — kept for the session's lifetime (not persisted
   * across a reload, unlike `searchCaseSensitive`/`searchRegex` below). */
  searchQuery: string;
  /** Sets the query text. Always clears `searchCurrent` — a changed query
   * makes the old "current" match meaningless, there's nothing sensible to
   * reattach it to. */
  setSearchQuery: (query: string) => void;

  /** `Aa` — case-sensitive matching (default off, i.e. case-insensitive).
   * PERSISTED, unlike `searchQuery`/`searchOpen`/`searchCurrent`. */
  searchCaseSensitive: boolean;
  /** Also clears `searchCurrent` — same reasoning as `setSearchQuery`'s own
   * doc: flipping this can add or drop matches (a query that was
   * case-sensitively wrong before now matches, or vice versa), which is
   * just as much a "the result set changed under the query" event as
   * editing the text itself, so it's treated the same way rather than run
   * through `lib/search.ts`'s `reattachCurrent` (which is for a push or the
   * raw/rendered toggle — changes to WHAT'S being searched, not to the
   * query that decides what counts as a match). */
  setSearchCaseSensitive: (on: boolean) => void;
  /** `.*` — regex matching (default off: `searchQuery` is escaped and
   * matched literally). Persisted, same as `searchCaseSensitive`. */
  searchRegex: boolean;
  /** The chat's send key (docs/design.md §47): off (default) = Enter and ⌘/Ctrl+Enter send, Shift+Enter is a
   * new line; on = only ⌘/Ctrl+Enter sends. Persisted, shared by all sessions. */
  chatCmdEnterToSend: boolean;
  setChatCmdEnterToSend: (on: boolean) => void;
  /** See `setSearchCaseSensitive`'s own doc — same "clears searchCurrent"
   * rule. */
  setSearchRegex: (on: boolean) => void;

  /** The "current" (orange) match, held as a `lib/search.ts` `MatchKey`
   * rather than an index into the result column, so it survives a
   * result-set change (a push, or the raw/rendered toggle) that would
   * otherwise shift indices out from under it — `lib/search.ts`'s
   * `reattachCurrent` is what recomputes this when the results change
   * (`lib/useSearch.ts` calls it and writes the result back here). `null`
   * while nothing is current yet (freshly opened, or the query/Aa/.* was
   * just edited — see `setSearchQuery`/`setSearchCaseSensitive`/
   * `setSearchRegex`). Not persisted, same as `searchQuery`.
   *
   * There is deliberately no stored "search origin" alongside this
   * (removed 2026-09-25 review, #131): docs/design.md §20 now decides
   * whether the NEXT Enter/Shift+Enter continues from here or restarts
   * from the screen's current top row at THAT moment, by checking whether
   * this match's own row is actually on screen right now
   * (`SearchBar.tsx`'s `restartOriginIfCurrentOffscreen`, `lib/searchOrigin.ts`'s
   * `isRowOnScreen`) — a `null`/stale/off-screen `searchCurrent` and a
   * freshly measured origin both end up meaning the same thing to
   * `lib/useSearch.ts`'s `next`/`prev` (see their own `restart` param), so
   * there is nothing left for a separately time-stamped "origin" field to
   * hold that this field plus a live DOM check doesn't already cover — and
   * so nothing that goes stale the way the old one could (pinned to
   * whenever the bar happened to open, even across a later scroll). */
  searchCurrent: MatchKey | null;
  setSearchCurrent: (key: MatchKey | null) => void;

  /** The highest `selection.nonce` a landing effect has actually SCROLLED
   * for — store-level rather than a per-component `useRef` because toggling
   * the raw/rendered display mode (or reopening a collapsed file) remounts
   * `SplitDiff`/`RenderedDiff`: a `useRef` would reset to `null` on that
   * remount and re-land a `selection.nonce` that had ALREADY been landed on
   * by whichever component was mounted before the toggle — a needless, and
   * potentially WRONG (see `lib/history.ts`'s `ScrollAnchor` doc on `'row'`
   * vs. `'renderedRow'`), scroll from switching views alone. Store-level
   * state survives that remount, so only a genuinely NEW `selectDecl`/
   * `jumpTo` call (which always bumps `nonce`) triggers a fresh landing.
   *
   * Read and written IMPERATIVELY (`useAppStore.getState().landedNonce`,
   * never a reactive `useAppStore(s => s.landedNonce)` subscription) by
   * every landing effect — `SplitDiff.tsx`'s own peek-request and
   * scroll-to-declaration effects claim this in a specific ORDER within the
   * same commit, and the second effect's guard has to see that claim
   * immediately, not on some later render. `markLanded` itself is a normal,
   * referentially-stable store action; only the VALUE is read this way. Not
   * persisted (`nonce` itself resets across a fresh page load too). */
  landedNonce: number | null;
  /** Claims `nonce` as landed — see `landedNonce`'s own doc. A landing
   * effect calls this ONLY at the point it actually issues a scroll (or
   * decides there is nothing to scroll to), never at an intermediate pass
   * that merely unfolds a declaration/expands a gap and returns early to
   * let a later run finish the job — same rule the `useRef` it replaces
   * always followed. */
  markLanded: (nonce: number) => void;

  /** The gear button's popover choice (docs/design.md §7 "テーマ"):
   * 'system' follows the OS/webview's `prefers-color-scheme` (the app's
   * only behavior before this setting existed), 'light'/'dark' pin it
   * regardless. `lib/theme.ts`'s `resolveTheme`/`useTheme` turn this into
   * the actual `Theme` to render; `lib/applyTheme.ts` mirrors that onto
   * `<html data-theme>` — see that module's own doc for why it must run
   * before the first React render, and `index.css` for why the dark
   * variables live under `:root[data-theme="dark"]` now instead of a bare
   * `prefers-color-scheme` media query.
   *
   * Persisted, same treatment as `hideViewed`, and
   * defaults to 'system' — the app's behavior before this setting existed.
   * A returning reader whose `localStorage` predates
   * this field simply has no `themePreference` key at all — the shallow
   * `merge` below already falls back to this in-code default for any key
   * `partialize` didn't find in storage, so no `migrate`/version bump is
   * needed to backfill it. */
  themePreference: ThemePreference;
  setThemePreference: (preference: ThemePreference) => void;

  /** Issue #489 (docs/design.md §2 「色覚への配慮」「記号」): show the `+` /
   * `-` sign column in raw diff rows and the signs beside a rendered
   * Markdown diff's changed units. Persisted per device (not a server
   * setting), default on — a returning reader with no stored key gets the
   * default through the shallow `merge`, like `themePreference`. */
  showDiffSigns: boolean;
  setShowDiffSigns: (on: boolean) => void;

  /** Issue #201 (docs/design.md §2 「空白の記号」): overlay glyphs on
   * whitespace in diff text (`TokenizedText`'s `showWhitespace`). Persisted
   * per device, default off — a stored value of another type falls back to
   * the default in `merge`. */
  showWhitespace: boolean;
  setShowWhitespace: (on: boolean) => void;

  /** Issue #548 (docs/design.md §44 "辞書"): the language the screens are in,
   * `GET /api/language` copied here by `i18n/LanguageBridge`
   * (the server is the source of truth, so NOT persisted: not in
   * `partializeAppState`'s whitelist). `en` until the first read lands; any
   * other value than `ja` is taken as `en`. */
  language: 'en' | 'ja';
  setLanguage: (language: string) => void;

  /** Issues #489 / #493 (docs/design.md §2 「色覚への配慮」): the diff colour
   * palette — `'default'`, `'pd'` (blue / orange, protanopia & deuteranopia)
   * or `'tritan'` (blue / red, tritanopia). Persisted per device;
   * `lib/applyTheme` mirrors it onto `<html data-diff-palette>`. */
  diffPalette: DiffPalette;
  setDiffPalette: (palette: DiffPalette) => void;

  /** #108: an SVG file's own rendered/raw toggle in `FileHeader` — visually
   * identical to Markdown's `rendered` above (same `RenderedIcon`, same
   * button), but a SEPARATE app-wide setting: a file is never both
   * Markdown and SVG, but a reader may still want the two defaults to
   * differ (Markdown's own default flipped to rendered in #37; GitHub's
   * own SVG diff still opens on the raw line diff, which is why this one
   * defaults to `false`). */
  svgRendered: boolean;
  setSvgRendered: (on: boolean) => void;

  /** Issue #229 (docs/design.md §2 "Unified 表示"): whether a file's diff is
   * laid out as two columns (`'split'`, the default and the only layout
   * before this setting existed) or one (`'unified'`, GitHub's own
   * "Unified"). App-wide and persisted, same treatment as `rendered`. */
  diffLayout: DiffLayout;
  /** Switches the layout — the ONE path every switch goes through (the
   * header toggle, its "…" menu row, `u`). docs/design.md §2 "Unified 表示"
   * "切り替えたら表示の状態は初期状態に戻す": an actual change also drops
   * the per-file view state that was built against the old layout — hunk
   * gaps opened (`gapExpanded`), temporary declaration folds (`declFolds`),
   * open peeks (`peeksByPath`), the jump history (`history` — its anchors
   * are row numbers, not layout positions, so they'd still resolve; it's
   * dropped because the design says so, and because a `peek`/`peekLine`
   * anchor points into a peek this same switch closes), rendered runs opened
   * (`renderedExpandedRows`), and the open rendered popover
   * (`renderedOpenPopover` — a unit key opened in Split may not be where
   * Unified draws it, since a really-same pair's base-side unit is folded
   * onto the head side). Setting the layout it already has changes
   * nothing. The file folds are SERVER state, so they aren't reset here —
   * `DiffView.tsx` watches `diffLayout` and sends those PUTs itself
   * (`resetFoldsForLayoutSwitch`, api/queries.ts — the open session
   * only), along with keeping the top file in place. None of that happens when the switch leaves the
   * SHOWN layout as it was (`selectShownDiffLayout`: pressing the toggle in the temporary-Unified state
   * only saves Unified). While a column resizer is being dragged (`columnDragShownLayout !== null`)
   * it does nothing at all (docs/design.md §13「リサイザのドラッグ」, Issue #992); resizing with ← →
   * begins no drag, so the layout can still be switched then. */
  setDiffLayout: (layout: DiffLayout) => void;

  /** The mode of the whole window (docs/design.md §59): the review screens or the Develop mode.
   * Persisted; `?session=` and a CLI / Orca open ask for `review` (`openSessionInReview`), and
   * `?session=&mode=develop` and `serp worktree open` for `develop` (`openSessionInDevelop`, §62). The review-request dialog's
   * Open / Create (§34, from either mode) also asks for `review`. */
  appMode: AppMode;
  setAppMode: (mode: AppMode) => void;
  /** The mode this window is fixed to while the app has a Review window and a Develop window (docs/design.md §89), or `null`
   * (the one window switches freely, as does a browser). Not persisted. While it is set, `appMode` is it, and an action that
   * would take the window to the other mode is handed to the other window (`forwardToOtherWindow`) instead of changing this one. */
  fixedMode: AppMode | null;
  /** Sets `fixedMode` (`lib/windowRole.ts`, from the app's answer): a window fixed to a mode it is not in goes there. */
  setFixedMode: (mode: AppMode | null) => void;
  /** Whether the app can open a second window (docs/design.md §89, §109: macOS only), from its answer to `window_role`. `false` until it
   * has answered and outside the app. The header's `Open … in New Window` button is drawn only while it is `true`. Not persisted. */
  canOpenNewWindow: boolean;
  setCanOpenNewWindow: (can: boolean) => void;
  /** Whether the app has an icon badge to set (the Dock's, macOS only; docs/design.md §34, §109), from the same answer. */
  canSetDockBadge: boolean;
  setCanSetDockBadge: (can: boolean) => void;
  /** The worktree (a session) last open in the Develop mode, kept apart from `selectedSessionId`
   * so each mode comes back to what it had (docs/design.md §59 「モードのトグル」). Persisted. */
  developSessionId: number | null;
  /** Choosing a worktree without saying which of its chats: `developChatId` is cleared, and the screen
   * opens the worktree's first chat (docs/design.md §59 「1 つのワークツリーで複数のセッション」). */
  setDevelopSessionId: (id: number | null) => void;
  /** The bot (docs/design.md §76) last open in the Develop mode: the chat alone, no rail and no terminal. Persisted. At most one of this and
   * `developSessionId` / `developCreating` is set: choosing a worktree row (any way) lets go of the bot and choosing the bot lets go of the row. */
  developBotId: number | null;
  /** Chooses a bot (`developSessionId` / `developChatId` / `developCreating` become `null`); `null` lets it go and leaves the rest. */
  setDevelopBotId: (id: number | null) => void;
  /** The standalone chat (docs/design.md §104) last open in the Develop mode: the chat alone, like a bot. Persisted. At most one of this, `developBotId` and
   * `developSessionId` / `developCreating` is set (the same exclusion as the bot's, §76 e3). */
  developStandaloneId: number | null;
  /** Chooses a standalone chat (the other selections become `null`); `null` lets it go and leaves the rest. */
  setDevelopStandaloneId: (id: number | null) => void;
  /** Opens the bot in the Develop mode from outside the screen: the Review footer's bell chip (§59, §76). Like `openChatInDevelop`. */
  openBotInDevelop: (botId: number) => void;
  /** Opens a standalone chat (docs/design.md §104) in the Develop mode from outside the screen: the Review footer's bell chip. Like `openBotInDevelop`. */
  openStandaloneInDevelop: (chatId: number) => void;
  /** The placeholder row of a worktree being made that the Develop list has chosen (docs/design.md §59 「作成を裏で進める」),
   * while `developSessionId` is `null`: `key` is the creation's, `name` the worktree's name, `repoId` its repository's; `failed` once the creation
   * ended without opening it (nothing is chosen then, until another row is); `left` once the reader started to go elsewhere
   * (an add-session click, a clone row being opened): the creation's end does not open or move anything. Not persisted. Any choice of a row clears it. */
  developCreating: { key: string; name: string; repoId: number; failed: boolean; left: boolean; createdSessionId: number | null } | null;
  /** Chooses the placeholder row of a creation (`developSessionId` / `developChatId` become `null`). */
  selectDevelopCreating: (key: string, name: string, repoId: number) => void;
  /** The creation `key` failed: if its placeholder is the chosen row, it is marked `failed`. */
  failDevelopCreating: (key: string) => void;
  /** The reader started to leave the placeholder row without choosing a session yet (an add-session click, a clone row being opened). */
  leaveDevelopCreating: () => void;
  /** The creation `key` succeeded while the reader had left the placeholder: nothing is opened, but the session is remembered
   * (`returnDevelopCreating` opens it when the reader's move came to nothing). */
  endDevelopCreating: (key: string, sessionId: number) => void;
  /** The reader's move away from the placeholder came to nothing (the new chat failed): back to the placeholder, or, when the
   * creation has ended meanwhile, to what it made (or, when it failed, the screen moves to the clone as a failure does). */
  returnDevelopCreating: () => void;
  /** The chat (`claude_chats.id`) last open in the Develop mode, with `developSessionId` the pair the
   * list's row is chosen by. Persisted. A chat that is gone moves on to the worktree's first chat,
   * then the list's first row. */
  developChatId: number | null;
  /** Chooses one chat of a worktree (a row of the list). */
  setDevelopChat: (sessionId: number, chatId: number) => void;
  /** The Develop mode's worktree list's width in px (default 260), apart from `sidebarWidth`.
   * Persisted; clamped on every set and on restore. */
  developListWidth: number;
  setDevelopListWidth: (width: number) => void;
  /** The Develop screen's right panel (docs/design.md §68 「画面」), apart from the Review sidebar's
   * `sidebarPanel`: the open panel (`null` closed; a new install starts closed), the one `b` opens
   * again, and the width. Persisted; the width is clamped on every set and on restore. */
  developPanel: DevelopPanelId | null;
  developLastPanel: DevelopPanelId;
  developPanelWidth: number;
  setDevelopPanelWidth: (width: number, max?: number) => void;
  /** While the right panel's resizer is dragged: the form (docked / card) it had when the drag began, which then
   * stands in for the live answer so a drag never docks or floats the panel midway (docs/design.md §68 「並べる・重ねる」);
   * judged afresh at the end. `null` otherwise. Never persisted. The Review sidebar's counterpart is `columnDragCanDock`. */
  developPanelDragForm: DevelopPanelForm | null;
  beginDevelopPanelDrag: (form: DevelopPanelForm) => void;
  endDevelopPanelDrag: () => void;
  /** A rail icon: the open panel's closes, any other opens (switches to) its panel. `shown` is the one drawn. */
  toggleDevelopPanel: (panel: DevelopPanelId, shown: DevelopPanelId | null) => void;
  closeDevelopPanel: () => void;
  /** `b` in the Develop mode: closes the open panel, or opens `developLastPanel`. */
  toggleDevelopPanelOpen: () => void;
  /** The panels the Develop screen's rail draws now, in order (§68, §69): what `toggleDevelopPanelOpen` chooses from. Not persisted. */
  developPanelsShown: readonly DevelopPanelId[];
  setDevelopPanelsShown: (panels: readonly DevelopPanelId[]) => void;
  /** Whether the Develop screen shows the rail (the worktree has a pull request, or its changes are shown): what `b` reads. Not persisted. */
  developPanelAvailable: boolean;
  setDevelopPanelAvailable: (available: boolean) => void;
  /** Whether the Develop screen's middle shows the worktree's changes instead of the chat (docs/design.md §69 「画面」):
   * one flag for every worktree. Not persisted. Entering parks what Review keeps by file path (selection, folds,
   * peeks, history, ...) in `developDiffSaved` and starts empty; leaving puts it back (as Commits does with `savedChanges`). */
  developDiffOpen: boolean;
  setDevelopDiffOpen: (open: boolean) => void;
  /** What the Review mode kept while the Develop changes show, with the Review session it belongs to (a restore is
   * dropped when `selectedSessionId` has moved on). */
  developDiffSaved: {
    sessionId: number | null;
    view: SavedChangesView;
    /** Review's full-file pane (§36), which the Develop changes' own pane replaces while they show. */
    fullFile: FullFileHistory | null;
    search: { open: boolean; query: string };
  } | null;
  /** Which session Review's view state (the live fields, `savedChanges`, `developDiffSaved`) belongs to, while it is not the
   * current `selectedSessionId`: another window changed the selection while this one was not in Review and the view was not
   * cleaned up then (docs/design.md §89「Develop モードの間の Review の選択」). `null` means it belongs to `selectedSessionId`.
   * Set by `reconcileSelections` (the first taken-in selection wins, so A → B → C remembers A); `enterMode` into Review cleans up
   * when it differs from the selection and clears it; `setSelectedSessionId` clears it. Not persisted. */
  reviewViewOwner: { sessionId: number | null } | null;
  /** The Develop changes' own file-keyed state is thrown away (another worktree is shown, §69 「store の差分の状態」). */
  resetDevelopDiffView: () => void;
  /** An image of a snapshot failed to load (`<img>` has no status to tell `snapshot_unknown` by): `requested` asks the screen
   * for a retake, `done` counts the retakes that answered it (the images read their URL again). Not persisted. */
  snapshotRetake: { requested: number; done: number };
  requestSnapshotRetake: () => void;
  markSnapshotRetaken: () => void;
  /** The range the reader picked in each worktree's changes (session id -> range). Not persisted. */
  developRanges: Record<number, DevelopRange>;
  setDevelopRange: (sessionId: number, range: DevelopRange) => void;
  /** The file `Files` has open per worktree and where its text was scrolled to (docs/design.md §103 「範囲 `Files`」): kept while the
   * range changes back and forth, not saved. */
  developFiles: Record<number, DevelopFilesView>;
  /** Opens `path` (`null` closes it) in the worktree's `Files`, at the top, or at `line` (a note's jump, §103) lit. */
  setDevelopFilesPath: (sessionId: number, path: string | null, line?: number, start?: number) => void;
  /** Remembers where the open file was scrolled to (the pixel offset of its text). */
  setDevelopFilesScroll: (sessionId: number, path: string, scrollTop: number, top?: { line: number; offset: number }) => void;
  /** A request, from `MergeDialog`'s `Delete worktree…`, to open the Develop screen's delete confirmation for
   * this session (the screen holds the rows); the screen clears it. Not persisted. */
  developDeleteRequest: number | null;
  setDevelopDeleteRequest: (sessionId: number | null) => void;
  /** Opens session `id` in the Review mode: what `?session=` and a CLI / Orca / Chrome-extension
   * open do, and the review-request dialog's Open / Create (§34) — all entrances to a review
   * (docs/design.md §59). */
  openSessionInReview: (id: number) => void;
  /** Opens session `id` in the Develop mode (`?session=&mode=develop` and `serp worktree open`,
   * docs/design.md §62): sets `developSessionId`, which the Develop screen shows; `selectedSessionId`
   * (the Review mode's) is left alone. */
  openSessionInDevelop: (id: number) => void;
  /** Opens chat `chatId` of session `sessionId` in the Develop mode: the Review footer's Develop bell chip (docs/design.md §59
   * 「Review のフッターの Develop のベル」). Like `openSessionInDevelop` (the open count moves, so the screen drops what it was in
   * the middle of) but `developChatId` is the chat, not cleared. */
  openChatInDevelop: (sessionId: number, chatId: number) => void;
  /** Counts the opens from outside the Develop screen (`openSessionInDevelop`). Not persisted. The
   * screen drops what it was in the middle of (a default-branch row being opened or failed, its
   * dialogs) when this moves: the open from outside wins (docs/design.md §59 「作成中に別の行を選べば、
   * できたセッションに引き戻さない」, §62). Its own picks go through `setDevelopSessionId` and do not move it. */
  developOpenNonce: number;
  /** The highest `developOpenNonce` the screen has already opened the repository of (§59 「リポジトリごとに畳む」): each open from outside
   * opens its repository's fold once, and a later fold by the reader is not undone. Not persisted. */
  developOpenHandled: number;
  markDevelopOpenHandled: (nonce: number) => void;
  /** `Open in Develop` on a Review PR session with no Develop session for its branch (docs/design.md §59「Develop と
   * Review のセッションを分ける」, Issue #1168): the New worktree dialog is to open on this repository with Branch `#<prNumber>`.
   * Set by `requestDevelopFromPr` (which also switches to Develop and moves `developOpenNonce`), cleared by the screen
   * when the dialog closes. Not persisted. */
  developPrRequest: { repoId: number; prNumber: number; nonce: number } | null;
  requestDevelopFromPr: (repoId: number, prNumber: number) => void;
  clearDevelopPrRequest: () => void;
  /** A stack row of the Review header's popover that has been pressed and is not finished (docs/design.md §74 「ローディング」):
   * `sessionId` is the session the popover is of, `number` the row's pull request, `kind` `create` (a session is being made) or
   * `switch` (the session is being read before the move). It is here, not in `HeaderBar`, because the chip, the "…" row and the popover
   * all read it and the bar can be made again by a read. Each move ends it (`endStackMove`, in a `finally`). Not persisted. */
  stackMove: StackMove | null;
  beginStackMove: (move: StackMove) => void;
  /** Ends `move` (the object `beginStackMove` was given); a newer move is left alone. */
  endStackMove: (move: StackMove) => void;

  /** The sidebar's width in px, dragged via `SidebarResizer`. Persisted so
   * a reload keeps the user's preferred width, clamped on every set (not
   * just when read back) so a drag can't be driven outside
   * `[MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH]` in the first place. */
  sidebarWidth: number;
  setSidebarWidth: (width: number) => void;

  /** Whether `HelpOverlay` (the keyboard-shortcuts modal) is open. Not
   * persisted — always starts closed on a fresh load, like `NewSessionForm`
   * being open in `SessionList`. */
  helpOpen: boolean;
  setHelpOpen: (open: boolean) => void;

  /** Whether `RemoteAccessDialog` (「スマホからの接続」, docs/design.md §91) is open. One flag for its two entrances (the settings popover
   * and the home screen's "…" menu), the dialog drawn once by `App`, so the two cannot open it twice. Not persisted. */
  remoteAccessOpen: boolean;
  setRemoteAccessOpen: (open: boolean) => void;
  /** The phone's notification sheet (docs/design.md §97) is open. Not persisted. */
  pushSheetOpen: boolean;
  setPushSheetOpen: (open: boolean) => void;
  /** A PR URL a notification opened the page with (`?pr=`, §97): `PushPrSheetHost` shows the §93 PR sheet with it filled in, until closed.
   * Not persisted. */
  requestedPrUrl: string | null;
  setRequestedPrUrl: (url: string | null) => void;

  /** Whether `ReviewDialog` (docs/design.md §16 "レビュー送信") is open —
   * the header bar's Review button and the `r` shortcut, both only for a
   * `pull_request` session. Not persisted, same as `helpOpen`. */
  reviewOpen: boolean;
  setReviewOpen: (open: boolean) => void;

  /** The session `MergeDialog` (Issue #433, docs/design.md §16 「マージと close」) is open for, `null`
   * while closed — the header bar's Merge / Merged / Closed button (Review's, or the Develop
   * screen's, §68). The dialog works on the session it was opened with, not on the Review mode's
   * `selectedSessionId`. Modal like `reviewOpen`. Not persisted. */
  mergeSessionId: number | null;
  setMergeSessionId: (id: number | null) => void;
  /** The session whose merge `MergeDialog` has in flight: its mutation is pending, or the re-reads
   * after an unfinished answer (504 and the like) are still going. `null` when none. A mirror written by the dialog, read by `OpenBridge`, which does not close the dialog
   * for that session meanwhile (docs/design.md §7「セッションを開く間の表示」). Not persisted. */
  mergeRunningFor: number | null;
  setMergeRunningFor: (id: number | null) => void;
  /** The confirmation of a PR action row of the Details panel (Close / Reopen / Convert to draft / Ready for review,
   * `PrActionsSection`, Issue #1167, docs/design.md §68), and the session it is for; `null` while none. `PrActionDialog` draws it. Modal like
   * `mergeSessionId`, and listed with it wherever the page's keys stand down. Not persisted. */
  prActionRequest: { sessionId: number; action: PrAction } | null;
  setPrActionRequest: (request: { sessionId: number; action: PrAction } | null) => void;

  /** Which Viewed-by-pattern dialog is open, and for which session (Issue #773, docs/design.md
   * §40 「画面」); `null` while none. Modal like `reviewOpen`. Not persisted. */
  viewedPatternsDialog: ViewedPatternsDialogState | null;
  setViewedPatternsDialog: (state: ViewedPatternsDialogState | null) => void;

  /** Whether `ReviewRequestsDialog` (Issue #497, docs/design.md §34) is open.
   * Modal like `reviewOpen`: `App.tsx`'s key handlers stand down while it is
   * set, wherever focus has gone (a row that vanished on a refetch drops focus
   * to `<body>`). Its own keys and focus are `Dialog`'s. Not persisted, same as `helpOpen`. */
  reviewRequestsOpen: boolean;
  setReviewRequestsOpen: (open: boolean) => void;

  /** Whether `SettingsPopover` (docs/design.md §7 "テーマ") is open — the
   * header bar's gear button (or its row in the "…" overflow menu once
   * the gear itself has moved there, Issue #160) and the `,` shortcut both
   * toggle this. Lives here rather than as `HeaderBar.tsx` local state
   * (like it did before the `,` shortcut existed) specifically so
   * `App.tsx`'s `GlobalShortcuts` — a sibling, not a parent, of
   * `HeaderBar` — can reach it; `HeaderBar` itself still owns WHICH anchor
   * (gear vs. "…") the popover actually renders under. Not persisted,
   * same as `helpOpen`/`reviewOpen`. */
  settingsOpen: boolean;
  setSettingsOpen: (open: boolean) => void;

  /** Whether `SetupDialog` (docs/design.md §18 "Setup（依存チェック）") is
   * open — the manual path to the Setup screen, via the "Setup…" row of the
   * header's "…" menu (`HeaderBar`) (the automatic path is `App.tsx` rendering the Setup
   * screen outright when `useSetup()` reports `!ready`, which doesn't touch
   * this flag at all). Not persisted, same as `helpOpen`/`reviewOpen`. */
  setupOpen: boolean;
  setSetupOpen: (open: boolean) => void;

  /** `serp --open` failures being shown in `CliErrorsDialog` (docs/design.md
   * §32); the dialog is open while this is non-empty. Not persisted. */
  cliErrors: CliError[];
  addCliErrors: (errors: CliError[]) => void;
  clearCliErrors: () => void;
  /** The modes of the CLI open requests the server is processing (`GET /api/open`'s `opening_modes`, docs/design.md
   * §7「セッションを開く間の表示」, §89「1 つのウィンドウにだけ出すもの」): the header's `OpeningIndicator` (next to the
   * mode toggle) is shown while it includes the current `appMode`; the window itself stays usable. A mirror of the
   * server, written by `OpenBridge`; also set by `openRequestedSession` while `?session=` reads the session's mode
   * (docs/design.md §59 "Develop と Review のセッションを分ける"). Empty when nothing is processed. Not persisted. */
  openingModes: readonly AppMode[];
  setOpeningModes: (modes: readonly AppMode[]) => void;
  /** The app is updating itself (`updater://state`, docs/design.md §17 「更新の間の表示」): the
   * stage `LoadingOverlay` says, ahead of every other line. `null` when it is not. A mirror of the
   * app, written only by `UpdaterBridge`. Not persisted. */
  updaterState: UpdaterOverlayState | null;
  setUpdaterState: (state: UpdaterOverlayState | null) => void;

  /** Whether `WhatsNewView` (docs/design.md §17 「更新の後の変更点の表示」) is showing. The global
   * shortcuts and {@link anyModalOpen} stand down for it, but it is not in
   * {@link selectFrontDialogOpen}: that is what the non-dialog readers (the Conversation and check-run
   * pop-outs, the filter bar's Escape) yield to, and they must not yield to this one. Not persisted. */
  whatsNewOpen: boolean;
  setWhatsNewOpen: (open: boolean) => void;

  /** Which LSP languages the reader has dismissed ("Don't show for <Lang>")
   * from the header bar's missing-language chip (Issue #130 stage 1) —
   * `lib/lspDismissed.ts`'s own `localStorage`-backed set, seeded here ONCE
   * at store creation (`loadDismissedLspLanguages()`, below), same
   * treatment `lspTrustKeptOff` below gets (Issue #245 stage 3 review
   * "d1", moved here from a component-local `useState` for the identical
   * reason `lspTrustKeptOff`'s own doc gives: `DiffView.tsx`'s header bar
   * and `CallsTree.tsx`'s own Calls empty-state wording — review "m4" —
   * are SIBLINGS, not parent/child, so only a shared, observed slice keeps
   * the two from disagreeing about which languages are dismissed while
   * both stay mounted). NOT in `partializeAppState`'s whitelist: no need
   * for zustand's own `persist` round trip, since `dismissLspLanguage`
   * already writes straight through to the SAME `localStorage` key via
   * `lib/lspDismissed.ts`'s own `addDismissedLspLanguage`. */
  dismissedLspLanguages: Set<string>;
  dismissLspLanguage: (id: string) => void;

  /** Issue #130 stage 2 (docs/design.md §8's "Language Server が無いときの
   * 提案"): each language's own "Install…" flow state, keyed by
   * `LspLanguage::id` — absent means idle. Lives here (module-level,
   * outside any one popover/Setup row's own mount) rather than local
   * component state, and is NOT persisted (see `partializeAppState`'s own
   * whitelist, which omits it): an in-flight/just-settled install must
   * survive the popover/row that started it closing, but there's no reason
   * for it to survive a page reload — the server-side state
   * (`LspState`/`GET /api/setup`) is the real source of truth for that.
   * See `lib/lspInstall.ts`'s `runLspInstall`, the only writer other than
   * `setLspInstallState`'s own callers starting/cancelling the confirm
   * step. */
  lspInstall: Record<string, LspInstallUiState>;
  setLspInstallState: (langId: string, state: LspInstallUiState | undefined) => void;

  /** Issue #1033 (docs/design.md §8 「入っている言語サーバーの更新」 → 画面): the version of each language's
   * server whose footer row the reader put off with `Later` (language id -> version). The row stays hidden
   * for that version until the next launch; a newer one shows again, and the Setup row never hides. NOT
   * persisted (`partializeAppState`'s whitelist omits it): "until the next launch" is the point. */
  lspUpdateLater: Record<string, string>;
  laterLspUpdate: (langId: string, version: string) => void;

  /** Issue #290 (docs/design.md §7 "言語サーバーの起動の失敗も通知にする"):
   * languages whose server was not installed (`setup`'s `missing` /
   * `too_old`) when "Check again" started, mapped to how many Check agains
   * are still running for them. While a language is here (count > 0)
   * `failedLspLanguages` keeps its `lspFailed` row hidden — the `setup`
   * refetch flips it to `ok` (lifting the missing/too_old exclusion) a
   * moment before the retry and the `lsp/status` refetch clear the stale
   * `failed`. A counter, not a flag, so two overlapping Check agains
   * don't release each other's languages. Not persisted (see
   * `partializeAppState`'s whitelist). Only `useRecheckLanguageServers`
   * writes it. */
  recheckingLanguages: Record<string, number>;
  beginLanguageRecheck: (langIds: readonly string[]) => void;
  endLanguageRecheck: (langIds: readonly string[]) => void;

  /** Issue #164 stage 2 (docs/design.md §8's "web: 信頼のチップとポップ
   * オーバー"): each SESSION's own "Trust this PR" flow state, keyed by
   * session id — absent means idle. Same treatment as `lspInstall` above
   * (module-level, not persisted — see `partializeAppState`'s whitelist —
   * so it survives the popover closing but not a page reload; the server's
   * own `sessions.lsp_trusted` column, reflected through `lsp/status`, is
   * the real source of truth). See `lib/lspTrust.ts`'s `runLspTrust`, the
   * only writer other than `setLspTrustState`'s own callers. */
  lspTrust: Record<number, LspTrustUiState>;
  setLspTrustState: (sessionId: number, state: LspTrustUiState | undefined) => void;

  /** Which sessions the reader has told "Keep off" on the trust popover
   * (Issue #164 review "b1"; covers every trust-requiring language — Rust,
   * Kotlin, Swift, Java, C# and C++ — since trust is per session) — `lib/lspTrustDismissed.ts`'s own
   * `localStorage`-backed set, seeded here ONCE at store creation
   * (`loadKeptOffTrustSessions()`, below) rather than a component-local
   * `useState`: `DiffView.tsx`'s header chip and `CallsTree.tsx`'s
   * empty-state "Turn on…" link are SIBLINGS (not parent/child),
   * so only a shared, observed slice keeps the two in sync — see
   * `lib/lspTrustDismissed.ts`'s own doc for the fuller reasoning. NOT in
   * `partializeAppState`'s whitelist: it doesn't need zustand's own
   * `persist` round trip, since `keepOffLspTrust`/`clearLspTrustKeptOff`
   * already write straight through to the SAME `localStorage` key via
   * `lib/lspTrustDismissed.ts`'s own reducers — persisting it a second way
   * here would just be redundant. */
  lspTrustKeptOff: Set<number>;
  keepOffLspTrust: (sessionId: number) => void;
  /** The inverse of `keepOffLspTrust` — un-hides the trust chip for
   * `sessionId` again. Callers: `api/queries.ts`'s `useDeleteSession` and
   * its repo-deletion path, cleaning up deleted sessions' own entries
   * (review "c7"). `requestLspTrustPopover` below (Issue #293) does the same
   * thing through `removeKeptOffTrustSession` directly. */
  clearLspTrustKeptOff: (sessionId: number) => void;
  /** Issue #293 (docs/design.md §8 「Calls の空状態」, 「開き方」): a one-shot
   * "open this session's trust popover" request. `CallsTree`'s `Turn on…`
   * raises it; `HeaderBar` consumes it (opens the "⚠ N" list and the trust
   * row's popover, or does nothing when the session has no trust row) and
   * clears it either way. The two popovers' `open` states stay local to
   * their components. Not in `partializeAppState`. */
  lspTrustOpenRequest: { sessionId: number } | null;
  /** Clears `sessionId`'s Keep off (so the trust row is back in the same
   * update) and raises {@link lspTrustOpenRequest}. */
  requestLspTrustPopover: (sessionId: number) => void;
  clearLspTrustOpenRequest: () => void;

  /** Repo ids the session list has folded (Issue #343) — seeded once from
   * `lib/collapsedRepos.ts`'s `localStorage` set and written straight back by
   * `setRepoCollapsed`, so (like `lspTrustKeptOff`) it is not in
   * `partializeAppState`. In the store so `SessionSwitcher` and
   * `SessionPanelInline` see the same state. */
  collapsedRepos: ReadonlySet<number>;
  setRepoCollapsed: (repoId: number, collapsed: boolean) => void;
  /** Repo ids the Develop worktree list has folded (Issue #1502, docs/design.md §59 「リポジトリごとに畳む」): the same shape as
   * `collapsedRepos`, under its own `localStorage` key (`lib/developCollapsedRepos.ts`), not in `partializeAppState`. */
  developCollapsedRepos: ReadonlySet<number>;
  setDevelopRepoCollapsed: (repoId: number, collapsed: boolean) => void;
  /** The Develop list's folded sections (Issue #1549, §59 「区画ごとに畳む」): `lib/collapsedSections.ts`'s set, under its own `localStorage` key, not in `partializeAppState`. */
  developCollapsedSections: ReadonlySet<DevelopSection>;
  setDevelopSectionCollapsed: (section: DevelopSection, collapsed: boolean) => void;

  /** Whether Party Snake (docs/design.md §16) is on screen right now —
   * `PartySnakeHost` raises it for the 3.2s the reaction plays (or until a
   * click on its scrim or Esc closes it early). `DiffView` reads it to fade its own all-viewed
   * mark out for the duration: that mark is the same snake at 128px,
   * dimmed, and with the reaction playing over it there were two snakes
   * in the middle of the pane (2026-09-21, at the user's request).
   * `sidebarCard`'s `blocked()` reads it too, to leave Esc to the snake. Not
   * persisted, same as `reviewOpen`. */
  partySnakePlaying: boolean;
  setPartySnakePlaying: (playing: boolean) => void;
  /** The play itself — `event` (which of the three reactions) plus a
   * `playId` counter, `null` while nothing is playing. Lives here (not
   * local state inside whichever component TRIGGERS a play) so any
   * successful action that wants Party Snake can trigger it: a submitted
   * review (`ReviewDialog`) and a posted Conversation comment
   * (`ConversationComposer`, docs/design.md §16 "投稿欄") both just call
   * {@link playPartySnake} — see that action's own doc. `PartySnakeHost`
   * (mounted once, unconditionally, in `App.tsx` — same "always mounted so
   * the reaction survives whatever triggered it going away" reasoning
   * `ReviewDialog` used to need for its OWN mount, back when this state was
   * local to it) is the only thing that reads this and actually renders
   * `<PartySnake>`. Not persisted, same as `partySnakePlaying`. */
  partySnake: { event: PartySnakeEvent; playId: number } | null;
  /** Starts (or restarts) a Party Snake play for `event` — bumps `playId`
   * so a caller re-triggering this while a previous play is still
   * finishing (or re-triggering the SAME kind twice in a row) always
   * restarts the animation from 0%, same as every other "play counter as
   * `key`" trigger in this app (docs/design.md §14). */
  playPartySnake: (event: PartySnakeEvent) => void;
  /** Clears `partySnake` back to `null` — `PartySnakeHost` calls this as
   * `<PartySnake>`'s own `onDone` (the play finished on its own, or a
   * click on the scrim or Esc dismissed it early). */
  clearPartySnake: () => void;
  /** Issue #829 (docs/design.md §16 「Approve の後のセッションの片付け」): the session an Approve was
   * just sent for, set by `ReviewDialog` right before it plays Party Snake. `PartySnakeHost` reads
   * it when that play ends (and always clears it), opening `ApproveCloseDialog` when it still
   * applies. `null` when there is nothing to offer. Not persisted. */
  approveCloseCandidate: number | null;
  setApproveCloseCandidate: (id: number | null) => void;
  /** The session `ApproveCloseDialog` is open for, `null` while it is closed. Counts as a front
   * dialog ({@link selectFrontDialogOpen}). Not persisted. */
  approveCloseOpenFor: number | null;
  setApproveCloseOpenFor: (id: number | null) => void;
  /** M4 段階 3b (docs/design.md §16 "行コメント") — see {@link CommentDraft}'s
   * own doc. `null` while no editor is open. */
  commentDraft: CommentDraft | null;
  /** Issue #774: the text in each question thread's follow-up box, keyed by thread id. Lives here (not in
   * the card) so a card the virtualizer unmounts as its row scrolls away keeps what was typed. Not
   * persisted; cleared on a session switch. */
  followUpDrafts: Record<number, string>;
  /** Sets a follow-up box's text (an empty text drops the entry). */
  setFollowUpDraft: (threadId: number, text: string) => void;
  /** Issue #774 (docs/design.md §41 "行の下のタブ"): which of `Comments` / `✦ Questions` each place with both
   * shows, keyed by `lib/questions.ts`'s `cardTabKey` (Split / Unified) or a Rendered popover's key. No
   * entry means Comments. Lives here so the choice survives the virtualizer unmounting the row. Not
   * persisted; cleared on a session switch. */
  cardTabs: Record<string, CardTabChoice>;
  /** Records the choice for `key` with the next `seq` (also when the tab is unchanged: it is the latest choice). */
  setCardTab: (key: string, tab: CardTab, place?: string) => void;
  /** Drops every choice (the head moved, so the line numbers in the keys mean something else). */
  clearCardTabs: () => void;
  /** Opens a draft at `(path, side, line)` — only one editor at a time
   * (the singular `commentDraft` field itself; docs/design.md §16 "行コメント"
   * "「+」/Edit/Reply を別の場所で押したとき" covers what happens when this is
   * called while one is already open). `opts.commentId`/
   * `opts.text` (plus `opts.editThreadId` for a published comment — see
   * {@link CommentDraft.editThreadId}) turn this into an EDIT of an existing comment (its own
   * `id`, prefilled with its current `body`) rather than a fresh draft.
   *
   * Does NOT always replace what's already open: if a draft is already
   * open at a DIFFERENT target (a different `commentId`, or a different
   * `(path, side, line)`) and has unsaved (non-empty, trimmed) text, this
   * leaves it exactly as it is — text included — and just bumps
   * `openedNonce` so `CommentEditor` refocuses it, rather than discarding
   * what the reader already typed because they clicked a second "+"/Edit
   * by mistake. Re-clicking "+"/Edit on the SAME target it's already open
   * on behaves the same way (keep the text, just refocus) regardless of
   * whether there's text yet — clicking it twice should never reset a
   * draft back to `opts.text`. Only when there's no draft open yet, or the
   * open one is still empty AND targets somewhere else, does this actually
   * open/replace with the requested target. `opts.startLine` (#374) opens
   * it as a multi-line range `startLine`–`line` (a "+" drag); it is
   * ignored when an open draft is kept instead. */
  openCommentDraft: (
    path: string,
    side: DiffSide,
    line: number,
    opts?: {
      commentId?: string;
      editThreadId?: string;
      text?: string;
      startLine?: number;
      mode?: CommentDraftMode;
      fromQuestionThreadId?: number;
      origin?: CommentDraftOrigin;
      /** Opens a note's draft (§103) on that surface. */
      noteSurface?: NoteSurface;
      /** With `noteSurface: 'diff'`: the range shown (kept on the draft). */
      noteRange?: NoteRange;
      /** The peek card the draft is started in (docs/design.md §10 "カードの行へのコメント"). */
      card?: PeekCardRef;
    },
  ) => void;
  /** Switches the open NEW draft's tab (the text is kept). A no-op without a draft. */
  setCommentDraftMode: (mode: CommentDraftMode) => void;
  /** M4 段階 4b: opens a REPLY draft on `threadId` (a `ThreadCard`'s own
   * Reply button) — same one-editor-at-a-time / "don't replace unsaved
   * text" rules as `openCommentDraft` (see its own doc), keyed by
   * `replyToThreadId` instead of `(commentId, path, side, line)`: re-
   * clicking Reply on the SAME thread just refocuses it, clicking Reply (or
   * "+"/Edit) elsewhere while this one still has unsaved text leaves it
   * alone. `path`/`side`/`line` are the thread's own position (for
   * `ReviewDialog`'s warning — see {@link CommentDraft.replyToThreadId}'s
   * own doc), not used for placement. */
  openReplyDraft: (threadId: string, path: string, side: DiffSide, line: number, origin?: CommentDraftOrigin, card?: PeekCardRef) => void;
  /** Issue #801: the file-level counterparts of `openCommentDraft` (a new
   * "Comment on this file", or — with `opts.commentId` — an edit of a file
   * thread's comment) and `openReplyDraft`, with the same keep-unsaved-text
   * rules. The draft has no `side` / `line`. */
  openFileCommentDraft: (path: string, opts?: { commentId?: string; editThreadId?: string; text?: string; origin?: CommentDraftOrigin }) => void;
  openFileReplyDraft: (threadId: string, path: string, origin?: CommentDraftOrigin) => void;
  setCommentDraftText: (text: string) => void;
  /** Issue #1586: sets (or, with `null`, clears) the open draft's `submitError`. A no-op if no draft is open. */
  setCommentDraftSubmitError: (error: DraftSubmitError | null) => void;
  /** M4 段階 4b: sets the CURRENT draft's `line`/`startLine` together from
   * a `{ start, end }` range — `SplitDiff.tsx`'s range-drag handler
   * computes `start`/`end` itself (already normalized: `start <= end`,
   * `start` the smaller of the anchor and the newly-clicked line) and
   * calls this with them; `start >= end` makes a single-line draft at that
   * line (`line: end, startLine: null`), anything else sets both fields
   * (`line: end, startLine: start`). Nothing happens when the range is
   * already that; when it changes, `openedNonce` is bumped so the editor
   * takes the focus back (as `openCommentDraft` does). A no-op if no draft is open; the caller is
   * responsible for only calling this while a NEW draft (`commentId ===
   * null && replyToThreadId === null`) is open on the same file/side — an
   * edit or a reply never gets a range. */
  setCommentDraftRange: (range: { start: number; end: number }) => void;
  closeCommentDraft: () => void;
  /** Issue #1596 (docs/design.md §16 「退避中の下書き」): `closeCommentDraft` for the result of a send. Closes the first draft
   * `match` accepts among the live one, the one parked for Changes (`savedChanges`) and the one parked while the Develop
   * changes show (`developDiffSaved`) — a draft a send comes from lives in exactly one of them (a note's draft is never reached, see `locateCommentDraft`); a no-op when none matches. */
  closeCommentDraftWhere: (match: (draft: CommentDraft) => boolean) => void;
  /** Same search as `closeCommentDraftWhere`; writes `error` to the matching draft's `submitError` (the shape of `setCommentDraftSubmitError`). */
  setCommentDraftSubmitErrorWhere: (match: (draft: CommentDraft) => boolean, error: DraftSubmitError | null) => void;
  /** A reply / edit follows its thread to another path (a push that renamed the file moved the thread, Issue #1580): rewrites the open
   * draft's `path` (and `side` / `line`, for a line draft) to `home`, nothing else, when it is still the reply / edit of `target`. */
  rehomeCommentDraft: (target: { replyToThreadId: string | null; commentId: string | null }, home: { path: string; side?: DiffSide; line?: number }) => void;
  /** Bumps the open draft's `openedNonce` so its editor takes the focus back
   * even though nothing about it changed (a selection's "+" that re-made the
   * same range; `setCommentDraftRange` leaves the nonce alone then). A no-op
   * with no draft. */
  refocusCommentDraft: () => void;
  /** docs/design.md §16 "スレッド" "複数行の作成" "行番号の選択" (#374): the
   * one line-number selection (across files) — see `LineSelection`. Not
   * persisted; cleared on a session switch. */
  lineSelection: LineSelection | null;
  /** The line numbers chosen in a full-file text (§103), for a note's range: the `+` of the last-chosen line makes it. One at a time, like
   * `lineSelection`, which is the diff's. Not persisted; dropped with it. */
  noteFileSelection: NoteFileSelection | null;
  setNoteFileSelection: (selection: NoteFileSelection | null) => void;
  /** The request "send these notes to this worktree's chat" (§103 「送る」), handled by that chat's `ClaudeChat` (the only one that can call its `send`): it
   * sends `text`, removes the notes of `ids` when the chat took it, and answers with `finishDevelopNoteSend`. Not persisted. */
  developNoteSend: DevelopNoteSend | null;
  /** Why the last send of each worktree was refused (the band says it, until that worktree's next send or the reader closes it). */
  developNoteSendFailed: Record<number, NoteSendFailure>;
  /** How many Develop chats of a worktree are open to take a send request (`ClaudeChat` says so while it is mounted): without one a request fails at once. */
  developNoteReceivers: Record<number, number>;
  registerDevelopNoteReceiver: (sessionId: number) => () => void;
  /** Returns the nonce of the request that was accepted, `null` when none was (no chat of the worktree is open: refused at once). A request of another worktree still waiting is given back as refused. */
  requestDevelopNoteSend: (request: Omit<DevelopNoteSend, 'nonce'>) => number | null;
  finishDevelopNoteSend: (nonce: number, failure: NoteSendFailure | null) => void;
  dismissDevelopNoteSendFailed: (sessionId: number) => void;
  /** A jump to a line of a diff note's file, waiting for the changes of its range to be read and drawn (§103 「メモ」: the list's jump); the diff resolves it. */
  developJump: DevelopJump | null;
  requestDevelopJump: (jump: Omit<DevelopJump, 'nonce'>) => void;
  clearDevelopJump: (nonce: number) => void;
  /** docs/design.md §2 "画像" LFS section (Issue #148): per path, the
   * `head_sha` at which an LFS image's `<img>` failed to load, i.e. the file
   * is shown as its pointer's text diff. The single source for both the
   * display (`FileDiffBody`) and the search (`useSearch`); read it through
   * `lib/imageDiffMode.ts`'s `isLfsFallback`, which ignores a value whose
   * `head_sha` differs from the current one. Not persisted; dropped on a
   * session switch, and (path-scoped, §28) on a Changes / Commits switch or a
   * commit re-pick — Changes' value is parked in `savedChanges` and
   * restored on return. */
  lfsFallback: Record<string, string>;
  /** Per path, how many times "Retry" was pressed — folded into
   * `ImageDiff`'s cache-busting `v`. Lives here (not in component state) so
   * a virtualized unmount/remount doesn't reset it to 0 and re-request a URL
   * the browser's HTTP cache may remember as failed. Same lifetime as
   * `lfsFallback`. */
  lfsRetry: Record<string, number>;
  /** Records that `path`'s LFS image failed to load at `headSha`. */
  setLfsFallback: (path: string, headSha: string) => void;
  /** "Retry": drops the fallback for `path` and bumps its retry counter. */
  retryLfs: (path: string) => void;
  /** docs/design.md §2 "強制表示" (Issue #52): per path, the `head_sha` (a
   * commit's own sha in Commits) at which "Show diff anyway" was pressed for
   * a `too_large` file. A value that differs from the current one counts as
   * none (`lib/forceShown.ts`'s `isForceShown`), so a head change puts the
   * button back with no reset code. Not persisted; same lifetime and reset
   * as `lfsFallback`. */
  forceShown: Record<string, string>;
  /** Records that `path`'s diff was forced at `headSha`. */
  setForceShown: (path: string, headSha: string) => void;
  setLineSelection: (selection: LineSelection) => void;
  clearLineSelection: () => void;
  /** Called once per moved head or merge-base (`DiffView.tsx`'s `useHeadReconcile`
   * callback, docs/design.md §3 "head の照合") — marks the live draft and the parked copies as
   * refreshed-since-opened, each only when it has non-empty text at that moment (docs/design.md §16: "On
   * head_updated while an editor with text is open"); a no-op otherwise
   * (no draft open, or its textarea is still empty). The parked copies are `savedChanges` and
   * `developDiffSaved`. A head move the Develop diff saw first is announced by Review on return (Issue #1609), after
   * `leaveDevelopDiffPatch` put the parked drafts back, so this marks them too. */
  markCommentDraftRefreshed: () => void;
  /** Drops the card of the draft started in `card` (it goes on as the diff's own, or closes when empty): the card can no longer
   * draw it (its line or thread is gone, its file's text changed, the card or its host closed). A no-op for any other draft. */
  releaseCardDraft: (card: Pick<PeekCardRef, 'hostPath' | 'originRow' | 'depth'>) => void;
  /** The open draft, as it is, is pressed in another place: only its place changes (`card` absent: the diff's own),
   * its text, target, mode and range stay, and its editor takes the focus there. */
  moveCardDraft: (card?: PeekCardRef) => void;
  /** `hostPath`'s rows were replaced (`version`): its chains are gone with them, though nothing was written to `peeksByPath`. */
  settleCardDraftForRows: (hostPath: string, version: string | null) => void;
  /** Drops the selection made in that card (the origin row is not drawn, the host file is gone: the card is not on screen). */
  releaseCardSelection: (card: Pick<PeekCardRef, 'hostPath' | 'originRow' | 'depth'>) => void;

  /** Whether pending-comment cards (inline + the tail block) are hidden —
   * the header bar's `c` toggle, next to `h`. The "+", the editor, and
   * every count stay regardless (docs/design.md §16 "行コメント" "末尾ブロック":
   * "カードとヘッダだけ消え... NEW 下書きエディタはどちらの場合も残る"). NOT persisted, unlike `hideViewed`
   * (docs/design.md §16 "行コメント"'s UI rules): a page reload should show
   * comments again, since they're the thing GitHub itself surfaces by
   * default. */
  hideComments: boolean;
  setHideComments: (on: boolean) => void;

  /** M4 段階 4b (review fix, docs/design.md §16 "スレッド"): per-thread fold
   * state, keyed by `Thread.id`. A thread not present in this map falls
   * back to its own `resolved` (resolved starts folded, everything else
   * starts expanded — `ThreadCard`'s caller computes the effective boolean
   * with `threadFolds.get(thread.id) ?? thread.resolved` and passes it down
   * as `folded`, `ThreadCard` itself holds no fold state of its own
   * anymore). Held HERE, not as component-local state the way `declFolds`/
   * `peeks` are in `SplitDiff.tsx`, because the SAME thread's card can be
   * rendered from two different component trees depending on where
   * `placeThreads` currently puts it (`SplitDiff`'s virtualized inline rows,
   * or `FileDiffSection`'s tail `CommentsTail`) — component-local state
   * would lose (or diverge) the fold whenever a thread migrates between the
   * two, or whenever the virtualizer remounts its card. Not persisted, same
   * as `hideComments`. Also read by `lib/useSearch.ts` (docs/design.md §20
   * "検索" "範囲" "s4", 2026-09-25 review, #131): a folded card's comments
   * don't show their full body, so a comment match behind one is skipped by
   * search rather than (as it used to) unfolded on landing — being global
   * state already is what lets that check see a thread's fold state
   * regardless of which tree currently renders its card, or whether either
   * does at all right now. */
  threadFolds: Map<string, boolean>;
  setThreadFolded: (threadId: string, folded: boolean) => void;
  /** Issue #1019 (docs/design.md §16 "Conversation" "行コメントとスレッド"): the fold of the threads
   * the Conversation panel draws under a review, apart from `threadFolds` (the diff's card and this
   * one are not linked). Absent means `lib/conversation.ts`'s `defaultConversationThreadFolded`
   * (a reply or resolved: folded). Held here so the sidebar and the pop-out share it. Not
   * persisted; cleared on a session switch. */
  conversationThreadFolds: Map<string, boolean>;
  setConversationThreadFolded: (threadId: string, folded: boolean) => void;

  /** docs/design.md §20 "検索" 段階 2a "b3": one file's `CommentsTail`
   * (`FileDiffSection.tsx`) manual collapse state, keyed by file path —
   * lifted out of that component's own local `useState` (stage 4b's original
   * home for it) so it survives a `CommentsTail` remount (a display-mode
   * switch) within the session — see that field's own doc there. Also read
   * by `lib/useSearch.ts` (§20 "s5", 2026-09-25 review, #131) to decide
   * whether a TAIL-placed comment match is currently displayed, even for a
   * file whose tail block isn't mounted at all right now — search no longer
   * force-opens a collapsed tail block on landing the way it used to
   * (docs/design.md §20 "範囲": "anything not currently displayed is
   * skipped"). A path not present here defaults to `false` (expanded —
   * `CommentsTail`'s own original default). Not persisted, same as
   * `threadFolds`; cleared on `setSelectedSessionId` (unlike a `Thread.id`, a
   * file path can repeat across sessions — same reasoning as `declFolds`). */
  tailFolds: Map<string, boolean>;
  setTailFolded: (path: string, collapsed: boolean) => void;

  /** Issue #42 (docs/design.md §16 "outdated の公開済みスレッド"): whether a
   * file's "Outdated" block (`FileDiffSection.tsx`) is OPEN, keyed by file
   * path. Unlike `tailFolds` the value means "open" and a path not present
   * here is CLOSED (the block defaults to collapsed) — the two defaults are
   * opposite, hence the opposite polarity so neither reads as the other.
   * Not persisted; cleared on `setSelectedSessionId`, same as `tailFolds`.
   * Also read by `lib/useSearch.ts`: a closed block's comments aren't
   * searchable. */
  outdatedOpen: Map<string, boolean>;
  setOutdatedOpen: (path: string, open: boolean) => void;

  /** Issue #807 (docs/design.md §16 "Threads 区画と New の印"): the Threads panel's filter for
   * the selected session; `null` is the default (`defaultThreadsFilter`: New with a boundary, else
   * Unresolved). Not persisted; reset to the default on `setSelectedSessionId`. */
  threadsFilter: ThreadsFilter | null;
  setThreadsFilter: (filter: ThreadsFilter | null) => void;
  /** Issue #1557 (docs/design.md §13「ファイル名の絞り込み」): the text typed in the Files panel's filter box. Kept across Changes /
   * Commits; not persisted. Dropped when the session changes: `setSelectedSessionId` (like `threadsFilter`), and the Develop screen's
   * worktree or the mode changing (`dropFilesFilterOnSessionChange` below, since many setters change those). */
  filesFilter: string;
  setFilesFilter: (text: string) => void;
  /** `/` asks the Files panel's filter box to take the focus and select its text (§13「ファイル名の絞り込み」). The box may not
   * be visible yet (the sidebar closed, another panel open), so the request waits here and the box
   * consumes it once it is drawn (like `threadItemFocus`). Not persisted; dropped on `setSelectedSessionId`. */
  filesFilterFocus: { nonce: number } | null;
  /** `/`: shows the Files panel (opening the sidebar / the Develop screen's right panel, and replacing another open panel) and asks for the focus. */
  requestFilesFilterFocus: () => void;
  consumeFilesFilterFocus: (nonce: number) => void;
  /** Issue #818 (§16 "ジャンプ"): the ids of the threads on a path missing from the diff whose card
   * is open in the Threads panel. Not persisted; cleared on `setSelectedSessionId`. */
  threadsPanelOpen: Set<string>;
  setThreadPanelOpen: (threadId: string, open: boolean) => void;
  /** Issue #818: "scroll to this Threads panel item and focus it", asked by the `t` / `Shift+T`
   * keys; `ThreadsPanel` does it after it has rendered (the panel may only just have been opened)
   * and each request has a new `nonce`. Not persisted; cleared on `setSelectedSessionId`. */
  threadItemFocus: { threadId: string; nonce: number } | null;
  requestThreadItemFocus: (threadId: string) => void;
  /** Clears the request, only when it is still the one with this `nonce`. */
  consumeThreadItemFocus: (nonce: number) => void;
  /** The thread the reader last went to, from the panel or the `t` / `Shift+T` keys: where the
   * next / previous key starts. Not persisted; cleared on `setSelectedSessionId`. */
  lastThreadId: string | null;
  setLastThreadId: (id: string | null) => void;

  /** Issue #161 (docs/design.md §21 "Storybook"): the ONE story file (if
   * any) whose dock is currently open — `null` when it's closed. This is a
   * `stories_path` value (Issue #161 stage 3, "コンポーネントとペアの story"),
   * not necessarily a file that's itself in the diff — a component-only
   * change opens the dock at its PAIRED story's path instead. The dock is a
   * single, full-width panel below the diff pane (`components/DiffView/
   * StorybookDock.tsx`), not an inline replacement of a file's own diff
   * body (an earlier version worked that way — see this field's own
   * history for why it was dropped: the reader wants to keep reading the
   * diff WHILE looking at the story, not choose one or the other). Pressing
   * a file's `Stories` toggle opens the dock for that file's `stories_path`
   * (closing whatever was open before, if any — only one file's stories
   * show at a time) or closes it if it's already the one showing.
   * Session-scoped, not persisted — cleared on `setSelectedSessionId`
   * (opening the previous session's file's stories in a freshly switched-to
   * session would be meaningless), and never restored on reload either
   * (docs/design.md §21 "web": "開いているかどうかは永続化しない"). */
  storybookPanelPath: string | null;
  /** Issue #161 stage 3: the path of the file whose `Stories` toggle most
   * recently opened (or re-pointed) the dock — always a real diff entry's
   * `entry.path`, unlike `storybookPanelPath` above (which can be a paired
   * story that ISN'T in the diff). `StorybookDock.tsx`'s heading click
   * falls back to this when the story itself isn't in the diff (`lib/
   * storybook.ts`'s `storybookDockJumpTarget`) — there's nowhere else to
   * jump to otherwise. `null` exactly when `storybookPanelPath` is `null`
   * (kept in lockstep by `setStorybookPanelPath` below, never set
   * independently). */
  storybookPanelOpenedFromPath: string | null;
  setStorybookPanelPath: (path: string | null, openedFromPath?: string | null) => void;

  /** The dock's own height in px, dragged via `StorybookDock.tsx`'s resize
   * handle — same persistence convention as `sidebarWidth` (`lib/
   * storybookPanelHeight.ts`'s `clampStorybookPanelHeight`, docs/design.md
   * §21 "web"). Persisted (unlike `storybookPanelPath` above): a reader who
   * sized the dock to fit their screen shouldn't have to redo that on every
   * session, even though the dock itself starts closed each time. */
  storybookPanelHeight: number;
  setStorybookPanelHeight: (height: number) => void;

  /** Whether the terminal panel (docs/design.md §27 "画面") is open. One flag
   * for every session — switching sessions keeps the panel open and
   * reconnects it to the new session's shell. Persisted (persist version 16,
   * docs/design.md §27 "画面"): a reload or a restart of the app keeps the panel
   * open; the shell itself outlives the page on the server, so the first
   * connection (a plain one, without `open=1`) replays the output. */
  terminalOpen: boolean;
  setTerminalOpen: (open: boolean) => void;
  /** `Ctrl+Shift+\`` while the panel is closed: it opens, and the layout, once loaded, gets a new
   * tab (docs/design.md §27 「タブと分割」). The session it was asked for (another session's panel
   * ignores it); the panel clears it when it has made the tab, and closing the panel does. */
  terminalNewTabPending: number | null;
  /** What the new tab's shell is typed first, once (docs/design.md §47: `claude auth login`); with
   * `terminalNewTabPending`, set and cleared together. */
  terminalNewTabInput: string | null;
  setTerminalNewTabPending: (sessionId: number | null, input?: string) => void;
  /** Counts the first inputs the terminal could not serve (it said why in a toast), so the login
   * button (§47) can be pressed again. */
  terminalFirstInputDrops: number;
  noteFirstInputDropped: () => void;
  /** The panel's height in px, dragged via `TerminalPanel.tsx`'s resize
   * handle. Persisted, like `storybookPanelHeight`. */
  terminalHeight: number;
  setTerminalHeight: (height: number) => void;

  /** The Develop mode's own terminal panel (docs/design.md §59 「ターミナル」): open / closed and
   * height are kept apart from the Review's above (`terminalOpen`, `terminalHeight`), so a reader who
   * keeps one closed and the other open does not open and close it on every mode switch. Persisted (open
   * too, from persist version 16), like `terminalOpen`. `setDevelopTerminalOpen(false)` clears `terminalNewTabPending` too. */
  developTerminalOpen: boolean;
  setDevelopTerminalOpen: (open: boolean) => void;
  /** Persisted, like `terminalHeight` (same default and range). */
  developTerminalHeight: number;
  setDevelopTerminalHeight: (height: number) => void;
  /** What the Develop screen tells the keys of `App.tsx` (not persisted; `DevelopScreen` sets them and
   * puts them back when it unmounts): the session the terminal can be aimed at now (the worktree the
   * chat shows; null while none is chosen, one is being made or the list is not settled), and whether
   * its New worktree / delete dialog is open. */
  developTerminalSession: number | null;
  setDevelopTerminalSession: (sessionId: number | null) => void;
  developDialogOpen: boolean;
  setDevelopDialogOpen: (open: boolean) => void;

  /** M4 "Markdown" k3b (#37): a declaration's manual fold state — set by a
   * ▾/▸ (the status lane or the sticky strip), or by landing on a folded
   * declaration via an explicit jump (`selection.unfold` — see
   * `Selection.unfold`'s own doc) — `lib/decls.ts`'s `FoldOverride`/
   * `isFolded`. Keyed by file path, each file's own map keyed by
   * declaration key. Held HERE, not component-local the way `SplitDiff.tsx`
   * kept it before this (mirroring `RenderedDiff.tsx`'s own separate copy),
   * because the SAME file's manual fold must read the same whichever of
   * `SplitDiff` (raw) / `RenderedDiff` (rendered) is currently mounted for
   * it — the file header's rendered/raw switch unmounts one and mounts the
   * other, and a component-local map reset to empty every time that
   * happened (docs/design.md §19/§7: "節の手動の開閉は raw と rendered で
   * 共有"). Not persisted, same as `threadFolds`; cleared entirely on
   * `setSelectedSessionId` (unlike a `Thread.id`, a file path can repeat
   * across sessions) and per-file via `clearDeclFolds`, which
   * `SplitDiff`/`RenderedDiff` both call the moment they notice the file's
   * `useFileDiff` data — the SAME cache entry either view reads — changed
   * identity (a `head_updated` refetch), so a rendered/raw toggle alone
   * never clears anything. */
  declFolds: Map<string, Map<string, FoldOverride>>;
  /** Sets one declaration's override within `path`'s own map. `updater`
   * mirrors `useState`'s functional-update shape (`(prev) => next`), the
   * same signature `SplitDiff.tsx`/`RenderedDiff.tsx` called their local
   * `setDeclFolds` with before this moved here, so each call site stayed a
   * near-verbatim `next.set(entry.key, ...)` against whatever `path`'s map
   * currently holds. */
  setDeclFolds: (path: string, updater: (prev: Map<string, FoldOverride>) => Map<string, FoldOverride>) => void;
  /** Drops `path`'s entire override map — the reset raw's local `declFolds`
   * used to do on every `rows`-identity change, now called by whichever of
   * `SplitDiff`/`RenderedDiff` is mounted the moment it notices that same
   * change (see `declFolds`'s own doc). A no-op (bails out before touching
   * the outer map's identity) if `path` has no entries. */
  clearDeclFolds: (path: string) => void;
  /** Issue #137 (docs/design.md §7 "ファイルの宣言の一括開閉" 閉じる): the
   * "collapse all" write — in ONE `set`, replaces `path`'s `declFolds` map
   * with `folds` and drops `path`'s `gapExpanded` and `renderedExpandedRows`
   * entries (the gaps and rendered runs the reader had opened), so the file
   * folds back to its resting look. Local only: no server call, and
   * `threadFolds` is left alone. */
  collapseFileFolds: (path: string, folds: Map<string, FoldOverride>) => void;
  /** Issue #933 (docs/design.md §7 "Viewed のファイルを開くと中身も開く"):
   * drops `path`'s temporary opens and folds — `declFolds`, `gapExpanded` and
   * `renderedExpandedRows` — in ONE `set`, so a Viewed file opened by its
   * header chevron starts from the resting look before its changed
   * declarations are expanded. `threadFolds` is left alone. A no-op when
   * none of the three has an entry for `path`. */
  resetFileFolds: (path: string) => void;

  /** Issue #137 (docs/design.md §7 "ファイルの宣言の一括開閉" 開く): the
   * files whose "expand changed declarations" was pressed before their diff
   * arrived. `SplitDiff`/`RenderedDiff` clear `declFolds` when the diff's
   * rows change identity, and an unfetched diff has no `DeclEntry.collapsed`
   * to record `against` from, so the intent waits here and whichever of the
   * two is mounted spends it (via `consumeDeclExpand`, after its own clear)
   * once the diff is in. The two consume at different moments: `SplitDiff`
   * only mounts once the diff has arrived (so arrival IS its mount, and its
   * clear branch doesn't run), while `RenderedDiff` is mounted before the
   * diff arrives and its clear branch runs on arrival. So the consume is
   * "if decls are defined, `consumeDeclExpand` then `expandedFolds`", run on
   * mount AND on rows/decls changes, after the clear effect. Not persisted;
   * cleared on `setSelectedSessionId` and on a view / commit switch
   * (`pathScopedViewReset`; not parked in `savedChanges`), since a path can
   * repeat across sessions and scopes. */
  pendingDeclExpand: Set<string>;
  /** Marks `path` as waiting to be expanded (see `pendingDeclExpand`). A no-op if already marked. */
  requestDeclExpand: (path: string) => void;
  /** Removes `path`'s mark and returns whether it was there — read and spent
   * in one step so the raw and rendered views can't both act on it. Bails
   * out before `set` when absent. Call it inside a layout effect, after the
   * component's own `clearDeclFolds` — never while rendering (no store
   * writes during render; same reason as the comment near `SplitDiff.tsx`'s
   * `clearDeclFolds`). */
  consumeDeclExpand: (path: string) => boolean;
  /** Drops a stale mark without acting on it. Called by `FileDiffSection`
   * when the file gets collapsed (a `collapsed` false -> true change) and by
   * `FileDiffBody` and `RenderedDiff` (whichever reads the file's diff, via
   * `lib/useCancelUnservableDeclExpand.ts`) once the enabled, settled diff
   * query can never spend it (error, binary / too_large, or no `decls`);
   * never while that query is
   * fetching (its data / error may be the previous attempt's). A no-op (no
   * `set`) if `path` isn't marked. */
  cancelDeclExpand: (path: string) => void;

  /** Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "トグル"):
   * the set of `since_viewed` units the reader has switched to `from base`
   * (the plain, always-was diff against the merge-base) — the opposite of
   * the default `from viewed` display. Keyed by `sinceViewedUnitKey(path,
   * key)`; membership means `from base`, absence means `from viewed` (the
   * default), so a unit that just BECAME `since_viewed` (a fresh push after
   * a Viewed mark) never needs an entry added for it here — the default
   * already matches. Not persisted (unlike `declFolds`): this is a
   * per-viewing-session look, same "temporary, not a standing choice"
   * reasoning as `declFolds`'s own manual fold override, and — unlike
   * `declFolds` — not cleared per-file on a refetch. A stale entry is never
   * consulted while its unit isn't `since_viewed`, but it would resurface as
   * `from base` once a later push makes the unit `since_viewed` again, so
   * `pruneSinceViewedVsBase` drops every entry whose unit the selected
   * session's `/files` no longer reports as `since_viewed` (Issue #1522, §6
   * "トグル"). Cleared entirely on `setSelectedSessionId`, same as
   * `declFolds` — a path can repeat across sessions. */
  sinceViewedVsBase: Set<string>;
  /** Review p1 (docs/design.md §6 "トグル"): bumped ONLY by
   * `setSinceViewedVsBase`/`setAllSinceViewedVsBase` actually changing
   * `sinceViewedVsBase` — never by `clearSinceViewedVsBase` (called from
   * `useSetFileState`'s `onMutate` on every plain Viewed PUT, which is not a
   * reader-initiated toggle at all) and never by a call that leaves the Set
   * unchanged (a no-op pill click; an `s` bulk-switch whose target value
   * every one of `units` already has). `DiffView.tsx`'s pane-wide scroll
   * anchor (`lib/sinceViewedScrollAnchor.ts`'s own doc) subscribes to THIS,
   * not to `sinceViewedVsBase`'s own identity — watching the Set itself
   * would also fire for a Viewed PUT's `clearSinceViewedVsBase` (racing a
   * `v` landing's own `alignUnderHeader` over the same `scrollTop`, and
   * holding `isAligning()` true for its whole window even when the toggle's
   * own `el` lookup finds nothing to align to at all, since a Viewed PUT is
   * usually collapsing the very unit that changed). */
  sinceViewedToggleSeq: number;
  /** Sets (or clears) one unit's `from base` membership directly — used by the
   * per-unit pill (`DeclControls`'s own toggle, all three places it
   * appears). */
  setSinceViewedVsBase: (path: string, key: string, vsBase: boolean) => void;
  /** The `s` shortcut's bulk toggle (docs/design.md §6 "キー `s`"): sets
   * every one of `units` to the SAME `vsBase` value in one `set()` call —
   * `App.tsx`'s `KeyboardNav` decides `vsBase` itself (`true` unless at
   * least one of `units` is already `from base`, in which case `false`) and
   * passes the full, current list of every `since_viewed` unit in the
   * session (every file's `DeclSummary.since_viewed`, regardless of
   * scroll/mount position) — this store has no access to that list on its
   * own. */
  setAllSinceViewedVsBase: (units: { path: string; key: string }[], vsBase: boolean) => void;
  /** Review m7 (docs/design.md §6 "トグル"): drops a `from base` override once
   * its unit is no longer `since_viewed` — `key` given removes just that
   * one unit's entry; omitted removes EVERY entry for `path` (a whole-file
   * Viewed patch views every changed declaration in it at once). Called
   * from `api/queries.ts`'s `useSetFileState` `onMutate`, for a `viewed:
   * true` patch — without this, an override left over from before would
   * resurface already set to `from base` the next time this same key happens
   * to become `since_viewed` again after a future push. Viewed marks that
   * don't go through this PUT are covered elsewhere: a pattern mark (§40)
   * calls this per `marked` path from `markViewedByPatternMutationOptions`;
   * the rest (GitHub import §16, another window once this window reads
   * `/files` again) by `pruneSinceViewedVsBase` (Issue #1522). */
  clearSinceViewedVsBase: (path: string, key?: string) => void;
  /** Issue #1522 (docs/design.md §6 "トグル"): drops every `from base`
   * override whose unit `files` (the selected session's `/files`) no longer
   * reports as `since_viewed` — a declaration by `decls[].since_viewed`, key
   * `""` (a file without declaration units, #1510) by `FileEntry.since_viewed`
   * with `decls == null`, and any path absent from `files`. Like
   * `clearSinceViewedVsBase`, never bumps `sinceViewedToggleSeq`; leaves the
   * Set's identity alone (and notifies no listener) when nothing is dropped. Its
   * input is the `/files` data including optimistic updates; a Viewed done in
   * another window, or a GitHub import (§16) while Commits is shown or in
   * Develop, shows up only once this window reads `/files` again. */
  pruneSinceViewedVsBase: (files: FileEntry[]) => void;

  /** 2026-09-25 review, #131 (docs/design.md §20 "検索" "範囲"): raw
   * hunk-gap expansion (a `{ type: 'gap' }` row's own ▲/▼/"Expand all"),
   * keyed by file path — lifted out of `SplitDiff.tsx`'s own local
   * `useState` (M2's original home for it, `lib/hunks.ts`'s `Range[]`) so
   * `lib/useSearch.ts` can tell whether a match inside a gap is CURRENTLY
   * displayed even for a file that isn't mounted at all right now
   * (virtualization only renders a `SplitDiff` near the viewport) — the
   * whole point of search's "anything not currently displayed is skipped"
   * rule.
   *
   * Each entry is stamped with the `version` it was recorded against — b3
   * review fix (2026-09-26, #131, rework: an earlier version of this instead
   * tried to CLEAR a path's entry the moment its `rows` changed identity,
   * both for a MOUNTED file (`SplitDiff.tsx`'s own effect) and, for an
   * unmounted one, via a separate action compared against two `/diffs`
   * snapshots taken at different times (`lib/useSearch.ts`) — Opus review
   * found four distinct races in that snapshot-comparison approach (a map
   * with no clear at all for a mounted-rows change; a mount-time baseline
   * against since-GC'd data; nothing yet to compare a first snapshot
   * against; and a just-reopened range wrongly cleared by a comparison
   * against old data). `setGapExpanded` (below) now takes the CURRENT
   * version and stamps every write with it; `versionedRanges` (also below)
   * is what every reader (`SplitDiff.tsx`, `lib/useSearch.ts`) calls to
   * resolve an entry — it simply treats one whose stamp doesn't match the
   * version passed in as empty, whichever side (the store entry, or the
   * reader's own idea of "current") is the one that's actually moved on. No
   * clearing race is possible this way: a reader always compares against its
   * OWN current version, never a snapshot taken at some earlier,
   * possibly-already-stale moment — a stale entry is simply dropped lazily,
   * overwritten the next time `setGapExpanded` is called for that path (see
   * its own doc).
   *
   * `version` is a per-file CONTENT signature (`lib/rowsSignature.ts`'s
   * `rawRowsSignature(rows)`, computed by whichever of `SplitDiff.tsx`/
   * `lib/useSearch.ts` is writing/reading) — b3 rework v2 (2026-09-26
   * review): the FIRST version of this tag used `FileDiff.head_sha` instead
   * (simple, and carried identically by `/diff`/`/rendered`/`/diffs`), but
   * that field is SESSION-wide, not per-file — it invalidated this state on
   * ANY push, even one that never touched a given file at all, regressing
   * the very "an unchanged file keeps its opened gaps across a push"
   * behavior this whole store lift was meant to preserve (TanStack Query's
   * structural sharing keeps an unchanged file's `rows` reference, and used
   * to keep its local `useState` alive right along with it, before the
   * lift). A content signature fixes this: it's the SAME string for the
   * SAME content regardless of which fetch produced the array, and it only
   * changes when the file's own rows genuinely do — see that module's own
   * top doc for the full reasoning and why `head_sha` was rejected.
   *
   * A path with no entry, or one whose version has since moved on, resolves
   * to `EMPTY_RANGES` (`versionedRanges`'s own default). Not persisted, same
   * as `declFolds`; cleared entirely on `setSelectedSessionId` (a file path
   * can repeat across sessions). */
  gapExpanded: Map<string, { version: string | null; ranges: Range[] }>;
  /** Resolves `prev` against the entry CURRENTLY stored for `path` — `prev`
   * is that entry's own `ranges` if its `version` matches, else
   * `EMPTY_RANGES` (a stale entry is never handed to `updater` as if it were
   * still live) — then stamps the result with `version` and stores it,
   * lazily dropping whatever was there before regardless of whether IT
   * matched (see `gapExpanded`'s own doc: no eager clearing needed). */
  setGapExpanded: (path: string, version: string | null, updater: (prev: Range[]) => Range[]) => void;

  /** 2026-09-25 review, #131: the RENDERED counterpart of `gapExpanded` — a
   * collapsed "run" of unchanged Markdown blocks, expanded by ROW INDEX
   * (`RenderedDiff.tsx`'s own ▸, `isRunExpanded`/`buildItems` in
   * `lib/renderedComments.ts`), keyed by file path — lifted out of that
   * component's own local `expandedRows` `useState` for the exact same
   * "search needs to see this even while unmounted" reason as
   * `gapExpanded`. Version-tagged the same way (b3 rework, 2026-09-26
   * review) — see `gapExpanded`'s own doc for the full reasoning;
   * `versionedExpandedRows` (below) is the reader-side counterpart of
   * `versionedRanges`. A path with no entry, or a stale one, resolves to
   * `EMPTY_EXPANDED_ROWS`. Not persisted; cleared entirely on
   * `setSelectedSessionId`. */
  renderedExpandedRows: Map<string, { version: string | null; rows: Set<number> }>;
  /** See `setGapExpanded`'s own doc — identical shape, one level down
   * (`Set<number>` in place of `Range[]`). */
  setRenderedExpandedRows: (path: string, version: string | null, updater: (prev: Set<number>) => Set<number>) => void;

  /** 2026-09-25 review, #131: which rendered inline-comment popover (if
   * any) is currently MANUALLY open in `path`'s `RenderedDiff` —
   * `lib/renderedComments.ts`'s `renderedUnitKey`, or no entry at all for
   * none open — lifted out of that component's own local `manualOpenRef`
   * `useState`, same reasoning as `gapExpanded`/`renderedExpandedRows`
   * above: a rendered-mode comment only SHOWS inside this popover (docs/
   * design.md §20 "検索" "範囲" "s6"), so `lib/useSearch.ts` needs to know
   * whether it's open even for an unmounted file. Deliberately does NOT
   * cover a FORCED-open popover (an active draft/edit targeting a thread in
   * it, `RenderedDiff.tsx`'s own `forcedRef`) — a reader can't be typing in
   * that editor and driving the search bar at the same moment, so
   * `lib/useSearch.ts` only ever consults this field, not `commentDraft`
   * too (a narrow, deliberate gap, not an oversight).
   *
   * Version-tagged the same way as `gapExpanded`/`renderedExpandedRows`
   * (b3 rework, 2026-09-26 review) — a popover pointing at a unit from
   * before a refresh could otherwise name something that means completely
   * different now, or no longer exists; `versionedOpenPopoverKey` (below) is
   * the reader-side counterpart. Not persisted; ALSO cleared per-file the
   * moment `RenderedDiff.tsx` UNMOUNTS (m3/2026-09-26 review — this part is
   * a UX choice, not a correctness one, unlike before the version tag
   * existed: a manually opened popover is exactly as ephemeral as
   * `SplitDiff.tsx`'s own `peeks`, and leaving it behind would reopen itself
   * the instant the file remounts, which the version tag alone doesn't
   * prevent since nothing about a remount changes the version), and entirely
   * on `setSelectedSessionId`. */
  renderedOpenPopover: Map<string, { version: string | null; key: string }>;
  /** `key: null` closes the popover outright (deletes the entry) regardless
   * of `version` — there's nothing stale about "closed". Otherwise stamps
   * `key` with `version` and stores it, same lazy-drop-whatever-was-there
   * convention as `setGapExpanded`. */
  setRenderedOpenPopover: (path: string, version: string | null, key: string | null) => void;

  /** 2026-09-26 review, #131, 段階 2b: open peek CHAINS (`lib/peekChain.ts`'s
   * `PeekChain`), keyed by file path then by the row each chain was opened
   * from — lifted out of `SplitDiff.tsx`'s own local `useState` (M3 段階 3's
   * original home for it, docs/design.md §10 "ピーク") so `lib/useSearch.ts`
   * can search a peek's body (段階 2b) even for a file that isn't mounted at
   * all right now, the same "search needs to see this while unmounted"
   * reasoning `gapExpanded`/`renderedExpandedRows`/`renderedOpenPopover`
   * already have. Unlike those three, there's no version tag: a peek's own
   * body content isn't just a display-state toggle over otherwise-unchanged
   * rows, it genuinely depends on a DIFFERENT declaration's `rows`/`source`
   * text (via `lib/peekBody.ts`'s `sliceDeclBodyRows`), which
   * `lib/useSearch.ts` re-slices fresh every time anyway — so a stale entry
   * here would simply search the OLD chain's declarations, not stale rows of
   * a since-changed one, and the lifecycle below prevents that regardless.
   *
   * VERSION-TAGGED, like `gapExpanded` (#149 e1): each entry carries the
   * `rawRowsSignature` of the `rows` the chains were opened against, and every
   * reader (`versionedPeeks`) treats a mismatched entry as `EMPTY_PEEKS`. An
   * earlier version cleared the entry from a `useLayoutEffect` once `rows`
   * changed identity, but that is a store write after the render that already
   * read the old chains against the new `rows` (and `lib/useSearch.ts` built
   * its column from them); a stamp makes the replacement of `rows` and the
   * disappearance of the chains one and the same render. `setPeeksForPath`
   * overwrites a stale entry on the next write (its `prev` is empty).
   * `SplitDiff.tsx` is the only writer. Since this is store state that would
   * otherwise outlive the component, it is also cleared via
   * `clearPeeksForPath` the moment `SplitDiff` UNMOUNTS (file collapse, or the
   * raw/rendered toggle unmounting it in favor of `RenderedDiff`), the exact
   * same "ephemeral, remount-only" unmount effect `renderedOpenPopover`
   * already uses for the identical reason (that field's own doc). Not
   * persisted; cleared entirely on `setSelectedSessionId` (a file path can
   * repeat across sessions). */
  peeksByPath: Map<string, { version: string | null; chains: Map<number, PeekChain> }>;
  /** See `setDeclFolds`'s own doc — identical shape, one level down (a
   * `Map<number, PeekChain>`, keyed by origin row, in place of
   * `Map<string, FoldOverride>`). */
  setPeeksForPath: (
    path: string,
    version: string | null,
    updater: (prev: Map<number, PeekChain>) => Map<number, PeekChain>,
  ) => void;
  /** Drops `path`'s entire chain map — called by `SplitDiff.tsx`'s own
   * unmount effect (see `peeksByPath`'s own doc). A no-op if `path` has no entries. */
  clearPeeksForPath: (path: string) => void;

  /** The left sidebar's open panel (docs/design.md §13「レールと 1 区画ずつの表示」, Issue #988), null
   * while no panel is open (the rail only): the one open/closed state, for the docked panel and
   * the floating card alike — `b`, the rail icons, the buttons and every way of closing the card
   * write it. Persisted, all sessions; Files at first. A session that hides the saved panel
   * (Reviewers on a local branch) draws Files meanwhile and leaves this alone
   * (`effectiveSidebarPanel`). `sidebarWidth` is untouched by opening and closing, so re-showing
   * restores the same width. */
  sidebarPanel: SidebarPanelId | null;
  /** The panel opened last: where `b` and the header's open button go back to. Persisted. */
  sidebarLastPanel: SidebarPanelId;
  /** Opens `panel` (switching if another is open) and remembers it as the last one. */
  openSidebarPanel: (panel: SidebarPanelId) => void;
  closeSidebar: () => void;
  /** A rail icon: opens `panel`, or closes the sidebar if `panel` is `shown`, the panel actually
   * drawn (after the hidden-panel fallback, not the saved one: §13). */
  toggleSidebarPanel: (panel: SidebarPanelId, shown: SidebarPanelId | null) => void;
  /** The window's width (`window.innerWidth`), kept current by `useSidebarLayoutSync`. Never
   * persisted. With `sidebarWidth`, `view` and `commitGraphWidth` it decides whether the sidebar
   * can sit beside the diff (docs/design.md §13「並べる・重ねる」, `lib/sidebarLayout.ts`). */
  windowWidth: number;
  /** The narrow screen's full-screen list (Files / Threads, docs/design.md §92) is open. Not persisted; closed whenever the
   * screen is not narrow (`useNarrowScreen`). */
  narrowListOpen: boolean;
  /** The tab of that list. Not persisted. */
  narrowListTab: 'files' | 'threads';
  setNarrowListOpen: (open: boolean) => void;
  setNarrowListTab: (tab: 'files' | 'threads') => void;
  /** Which of its three full screens the narrow Develop shows (docs/design.md §98): the list, the chat, or the worktree's changes. The worktree and the chat
   * are the Develop screen's own (`developSessionId`, `developChatId`), and "changes" is `developDiffOpen`, so the wide screen reads the same state. Not persisted. */
  developNarrowView: 'list' | 'chat';
  setDevelopNarrowView: (view: 'list' | 'chat') => void;
  /** The narrow Develop's "⋯" menu (the conversations' picker, a new conversation, Stop) is open. Not persisted. */
  developNarrowMenuOpen: boolean;
  setDevelopNarrowMenuOpen: (open: boolean) => void;
  /** While a column resizer (sidebar, Commits graph) is being dragged: whether the sidebar could
   * be docked when the drag began, which then stands in for the live answer, so narrowing the
   * graph column does not switch the sidebar's shape (and move the column under the pointer) midway.
   * `null` otherwise. Never persisted. `beginColumnDrag` / `endColumnDrag` bracket the drag; the
   * shape is judged afresh at the end. */
  columnDragCanDock: boolean | null;
  /** Held with `columnDragCanDock`: the layout the diff was drawn in when the drag began (docs/design.md
   * §13「幅が足りない Split は一時的に Unified にする」), so the temporary Unified does not flip midway. */
  columnDragShownLayout: DiffLayout | null;
  beginColumnDrag: () => void;
  endColumnDrag: () => void;
  setWindowWidth: (width: number) => void;
  /** `b` and the header's open button: opens `sidebarLastPanel` when no panel is open, closes the
   * open one otherwise, in whichever shape the sidebar is (docs/design.md §13「並べる・重ねる」). The
   * focus the panel held goes back to the diff when it closes (`useReturnFocusWhenSidebarCloses`,
   * App.tsx). */
  toggleSidebar: () => void;

  /** Transient toasts shown by `ToastStack` (bottom-right of the viewport)
   * — one-off events (a push landed, a refresh failed), not durable state,
   * so this is never persisted. Capped at `MAX_TOASTS` (see `addToast`). */
  toasts: Toast[];
  /** `tone` defaults to `'info'`. */
  pushToast: (text: string, tone?: ToastTone) => void;
  /** The Review-only page (docs/design.md §107) cannot open Develop: says where the diff before a pull request can be seen instead. Not twice while the toast is up. */
  noteDevelopUnavailable: () => void;
  /** The Review-only page (docs/design.md §107 「もう一度実行すると閉じる」) was asked to close and kept itself open for an unsent draft: says why. Not twice while the toast is up. */
  noteReviewKeptOpen: () => void;
  dismissToast: (id: number) => void;

  /** Issue #380 (docs/design.md §24 「ほかのセッションの実行の状態」): sessions
   * whose Suggestions run finished (`done`/`failed`) while another one was
   * being viewed, keyed by session id — behind the footer's `✦ N` chip and
   * the session list's row marks. `useSuggestionRunWatch` fills it;
   * `setSelectedSessionId` drops the session being opened. Not persisted
   * (a reload forgets it). */
  suggestionRunUnseen: Record<number, UnseenRun>;
  /** The latest SSE `polled` time per session (docs/design.md §38), RFC 3339. Kept here, not in the
   * session query, so a push redraws only the footer's "Synced …". The footer shows the newer of
   * this and `SessionInfo.polled_at`. Not persisted. */
  polledAt: Record<number, string>;
  /** Keeps the newer of the stored time and `at`. A no-op (same state) when `at` is not newer. */
  notePolled: (sessionId: number, at: string) => void;
  /** Drops a session's pushed time (the SSE reconnected: the server may have restarted, and the
   * session info read again is the truth). */
  forgetPolled: (sessionId: number) => void;
  markSuggestionRunUnseen: (sessionId: number, run: UnseenRun) => void;
  /** Drops one session's entry without opening it (the `✦ N` row's Dismiss). */
  clearSuggestionRunUnseen: (sessionId: number) => void;
  /** Drops every entry whose session is not in `liveIds` (a deleted
   * session). A no-op (same state object) when nothing is dropped. */
  pruneSuggestionRunUnseen: (liveIds: ReadonlySet<number>) => void;

  /** Issue #380: session id -> the id of a run the reader has "seen" — the
   * `✦ N` chip does not count it as running. Recorded when the viewed
   * session shows a running run (`useSuggestionRunWatch`; the store cannot
   * read the list), when a row is dismissed, and on the response of a run
   * this tab starts (`useStartSuggestionRun`). Dropped when the run is over,
   * replaced or its session gone — see `pruneSuggestionRunSeenRunning`. Not
   * persisted. */
  suggestionRunSeenRunning: Record<number, number>;
  markSuggestionRunSeenRunning: (sessionId: number, runId: number) => void;
  /** Drops the entries that are over, given each listed session's latest
   * run (`null` = none): the session is gone, or its latest run is the
   * recorded one but no longer running, or a newer run. An entry is KEPT
   * while the list shows no run, or an older one (a list read before the
   * recorded run — one this tab just started — arrived). A no-op when
   * nothing is dropped. Run ids are compared by size because
   * `suggestion_runs.id` is AUTOINCREMENT, so a later run always has a
   * larger id. */
  pruneSuggestionRunSeenRunning: (latest: ReadonlyMap<number, { id: number; status: string } | null>) => void;
}

/** Each pushed toast gets the next value — a plain module-level counter
 * (not, say, `crypto.randomUUID()`) is enough since these only ever need
 * to be unique within one browser tab's lifetime, for React keys and
 * `dismissToast` lookups. */
let nextToastId = 1;

/** One session's open Conversation edit box — see `AppState.conversationEdits`. */
export interface ConversationEdit {
  itemType: 'comment' | 'review';
  itemId: string;
  text: string;
  original: string;
  openedNonce: number;
  /** Issue #1594 (docs/design.md §16 「送信の失敗」): why the last send of this edit failed, raw (the editor words it when
   * drawn). Written by `useUpdateConversationItem`'s `onError` while the edit is still on the sent item; cleared by the next send;
   * closing or replacing the edit drops it with the edit. */
  submitError?: unknown;
}

/** The key of `AppState.conversationDeleteErrors`. */
export function conversationDeleteKey(sessionId: number, itemId: string): string {
  return `${sessionId}:${itemId}`;
}

/** `threadItemFocus.nonce`'s counter (module-level, like the other nonces). */
let nextThreadItemFocusNonce = 1;
/** `filesFilterFocus.nonce`'s counter. */
let nextFilesFilterFocusNonce = 1;

/** `ConversationEdit.openedNonce`'s counter (module-level, like `nextCommentDraftOpenedNonce`). */
let nextConversationEditNonce = 1;

/** The next `CardTabChoice.seq`. */
let nextCardTabSeq = 1;

/** The open draft is kept and its editor taken to the foreground (a "+" elsewhere that must not discard it, a
 * repeat click): refocused, and its place's tab set to its mode in case something moved the tab away. */
function keepDraft(
  state: { cardTabs: Record<string, CardTabChoice>; conversationDialogOpen: boolean },
  current: CommentDraft,
  requested: CommentDraftOrigin = 'diff',
  sameTarget = false,
  requestedCard?: PeekCardRef,
  /** A range made where the draft is moved to (a new draft pressed again from another place with a start line): it takes the range. */
  range?: { startLine: number },
): { commentDraft: CommentDraft; cardTabs: Record<string, CardTabChoice>; sidebarPanel?: SidebarPanelId; sidebarLastPanel?: SidebarPanelId } {
  // The same target pressed from the other side moves the editor there (#1019); a kept draft at a
  // different target that only the Conversation panel shows brings that panel up.
  // The same target pressed from another place (the diff, a card, another card) moves the editor there, text kept.
  let kept: CommentDraft = { ...current, openedNonce: nextCommentDraftOpenedNonce++ };
  if (!sameTarget) kept = { ...kept, revealNonce: kept.openedNonce };
  if (sameTarget) {
    const { card: _old, releasedFromCard: _released, revealNonce: _reveal, ...rest } = kept;
    kept = { ...rest, origin: requested, ...(requestedCard ? { card: requestedCard } : {}), ...(range && kept.subject === 'line' ? { startLine: range.startLine } : {}) } as CommentDraft;
  }
  return {
    commentDraft: kept,
    cardTabs: withDraftTab(state.cardTabs, kept),
    ...(sameTarget ? {} : conversationReveal(state, current, requested)),
  };
}

/** `withDraftTab` for a draft handed back to the diff: a new draft takes the tab of its mode, a reply / edit (whose editor
 * is under Comments) takes Comments, as a choice of the diff's own place so the diff, which follows only its own
 * choices where it holds an editor, shows it. */
function withReleasedTab(cardTabs: Record<string, CardTabChoice>, draft: CommentDraft): Record<string, CardTabChoice> {
  if (draft.subject === 'line' && draft.noteSurface === undefined && (draft.replyToThreadId !== null || draft.commentId !== null)) {
    const key = cardTabKey(draft.path, draft.side, draft.line);
    const now = cardTabs[key];
    if (now?.tab === 'comment' && now.place === undefined) return cardTabs;
    return { ...cardTabs, [key]: { tab: 'comment', seq: nextCardTabSeq++ } };
  }
  return withDraftTab(cardTabs, draft);
}

/** Issue #1007 (docs/design.md §41 "下書きの欄をタブの中に"): `cardTabs` with the place of a NEW line draft set to
 * the draft's mode, so the tab of an open draft is the one chosen there (and stays after it closes). The key is the
 * draft's end line, like the cards'. */
function withDraftTab(cardTabs: Record<string, CardTabChoice>, draft: CommentDraft): Record<string, CardTabChoice> {
  if (draft.subject !== 'line' || draft.commentId !== null || draft.replyToThreadId !== null || draft.noteSurface !== undefined) return cardTabs;
  const key = cardTabKey(draft.path, draft.side, draft.line);
  if (cardTabs[key]?.tab === draft.mode) return cardTabs;
  return { ...cardTabs, [key]: { tab: draft.mode, seq: nextCardTabSeq++ } };
}

/** `CommentDraft.openedNonce`'s own counter — same "plain module-level,
 * unique for this tab's lifetime" convention as `nextToastId`. */
let nextCommentDraftOpenedNonce = 1;

/** How long a jump of the notes' list may wait for its range's diff once that diff is up (the same as a restore's, `DiffView`): counted by `DevelopNoteJump`, from its mount, not from the request (a big repository's snapshot may take longer). */
export const DEVELOP_JUMP_GIVE_UP_MS = 3000;

/** `DevelopNoteSend.nonce`'s counter. */
let nextDevelopNoteSendNonce = 1;

/** A pinned Calls / Callers root (docs/design.md §12, §28). `commit` is the
 * scope the pin was made in: `null` for the session's head (Changes), the SHA
 * for a commit of Commits — `CallsTree` ignores a pin of another scope, so
 * head's and a commit's call trees never mix. */
export interface CallsPin {
  /** Discriminant against {@link PositionPin}: absent (or `'decl'`) for a declaration. */
  kind?: 'decl';
  path: string;
  key: string;
  commit: Sha | null;
}

/** A Usages root named by a position instead of a declaration: an Option+click on an identifier
 * (docs/design.md §12 「Option+クリックで根を指定する」). `line` is 1-based, `character` the
 * identifier's start in that line, in Unicode scalars (`IdentAt.charStart`, docs/design.md §8 「座標」; the position `lsp/usages` is asked at); `text` is the clicked
 * identifier, the root row's name (always, never the response's). `commit` is the scope the
 * click was made in, as for {@link CallsPin}. Only `callersPin` ever holds one. */
export interface PositionPin {
  kind: 'position';
  path: string;
  line: number;
  character: number;
  text: string;
  commit: Sha | null;
}

/** What the Usages panel (`callersPin`) can be pinned to. */
export type CallersPin = CallsPin | PositionPin;

/** The part of the state Changes keeps while Commits is showing (`savedChanges`). */
type SavedChangesView = Pick<
  AppState,
  | 'selection'
  | 'commentDraft'
  | 'history'
  | 'declFolds'
  | 'tailFolds'
  | 'outdatedOpen'
  | 'sinceViewedVsBase'
  | 'storybookPanelPath'
  | 'storybookPanelOpenedFromPath'
  | 'gapExpanded'
  | 'renderedExpandedRows'
  | 'renderedOpenPopover'
  | 'peeksByPath'
  | 'callsPin'
  | 'callersPin'
  | 'lfsFallback'
  | 'lfsRetry'
  | 'forceShown'
>;

/** Where a comment draft is: the live one, or one of the two parked copies (docs/design.md §16 「退避中の下書き」). */
type DraftPlace = 'live' | 'savedChanges' | 'developDiffSaved';

/** Every place a comment draft can be kept, with what is there now (`locateCommentDraft` and `markCommentDraftRefreshed` share it). */
function commentDraftPlaces(
  state: Pick<AppState, 'commentDraft' | 'savedChanges' | 'developDiffSaved'>,
): [DraftPlace, CommentDraft | null | undefined][] {
  return [
    ['live', state.commentDraft],
    ['savedChanges', state.savedChanges?.commentDraft],
    ['developDiffSaved', state.developDiffSaved?.view.commentDraft],
  ];
}

/** The one place that knows where a draft can be: the first draft `match` accepts, with where it is. Add a new parking spot here.
 * A note's draft (`noteSurface`) is never a candidate, though it can be the live `commentDraft` while the Develop changes, Files or
 * the full-file pane show (so it can sit beside a parked Review draft): the send hooks never send a note, and one at the same
 * position as the sent comment would match `draftMatchesNew` and be closed or marked in the place of the real draft. Dropped
 * here, at the candidates, so every `match` is spared it. */
function locateCommentDraft(
  state: Pick<AppState, 'commentDraft' | 'savedChanges' | 'developDiffSaved'>,
  match: (draft: CommentDraft) => boolean,
): { place: DraftPlace; draft: CommentDraft } | null {
  for (const [place, draft] of commentDraftPlaces(state)) {
    if (draft && !(draft.subject === 'line' && draft.noteSurface !== undefined) && match(draft)) return { place, draft };
  }
  return null;
}

/** The draft `match` accepts wherever it is (live or parked); `null` when there is none. */
export function findCommentDraft(
  state: Pick<AppState, 'commentDraft' | 'savedChanges' | 'developDiffSaved'>,
  match: (draft: CommentDraft) => boolean,
): CommentDraft | null {
  return locateCommentDraft(state, match)?.draft ?? null;
}

/** The patch that replaces the draft at `place` by `next` (`null` closes it). */
function draftAtPlacePatch(state: AppState, place: DraftPlace, next: CommentDraft | null): Partial<AppState> {
  if (place === 'live') return { commentDraft: next };
  if (place === 'savedChanges') return state.savedChanges ? { savedChanges: { ...state.savedChanges, commentDraft: next } } : {};
  const saved = state.developDiffSaved;
  return saved ? { developDiffSaved: { ...saved, view: { ...saved.view, commentDraft: next } } } : {};
}

/** What a screen keeps by file path, picked from the state to be put back later (`savedChanges`, `developDiffSaved`). */
function pickChangesView(state: AppState): SavedChangesView {
  return {
    selection: state.selection,
    commentDraft: state.commentDraft,
    history: state.history,
    declFolds: state.declFolds,
    tailFolds: state.tailFolds,
    outdatedOpen: state.outdatedOpen,
    sinceViewedVsBase: state.sinceViewedVsBase,
    storybookPanelPath: state.storybookPanelPath,
    storybookPanelOpenedFromPath: state.storybookPanelOpenedFromPath,
    gapExpanded: state.gapExpanded,
    renderedExpandedRows: state.renderedExpandedRows,
    renderedOpenPopover: state.renderedOpenPopover,
    peeksByPath: state.peeksByPath,
    callsPin: state.callsPin,
    callersPin: state.callersPin,
    lfsFallback: state.lfsFallback,
    lfsRetry: state.lfsRetry,
    forceShown: state.forceShown,
  };
}

const EMPTY_SELECTION: Selection = { path: null, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 0 };

/** What is keyed by a file path of the screen being shown (docs/design.md
 * §28): reset whenever the Changes / Commits view or the chosen commit
 * changes, so one screen's folds, peeks or history never land on another's
 * files of the same name. The Calls / Callers pins are path-scoped too (they
 * name a declaration of one scope's files): Changes' are parked in
 * `savedChanges` and Commits starts with none. */
function pathScopedViewReset() {
  return {
    history: EMPTY_HISTORY,
    peekRequest: null,
    commentDraft: null,
    lineSelection: null,
    noteFileSelection: null,
    lfsFallback: {} as Record<string, string>,
    lfsRetry: {} as Record<string, number>,
    forceShown: {} as Record<string, string>,
    declFolds: new Map(),
    // Issue #137: dropped, not parked in `savedChanges` (see `pendingDeclExpand`).
    pendingDeclExpand: new Set<string>(),
    tailFolds: new Map(),
    outdatedOpen: new Map(),
    sinceViewedVsBase: new Set<string>(),
    storybookPanelPath: null,
    storybookPanelOpenedFromPath: null,
    gapExpanded: new Map(),
    renderedExpandedRows: new Map(),
    renderedOpenPopover: new Map(),
    peeksByPath: new Map(),
    searchCurrent: null,
    callsPin: null,
    callersPin: null,
  };
}

/** Whether the action that goes to `target` is handed to the other window instead (docs/design.md §89): this window is
 * fixed to the other mode. Every action that changes `appMode` asks first, so none can leave a fixed window's mode. */
function handedOver(fixedMode: AppMode | null, target: AppMode, action: ForwardedActionName, args: unknown[]): boolean {
  if (fixedMode === null || fixedMode === target) return false;
  // The app refused: when the other window is gone this window is no longer fixed and does what was asked itself; when it
  // is still fixed (the refusal was something else) nothing is done.
  forwardToOtherWindow(action, args, (stillFixed) => {
    if (stillFixed) return;
    const state = useAppStore.getState();
    state.setFixedMode(null);
    (state as unknown as Record<string, (...a: unknown[]) => void>)[action]!(...args);
  });
  return true;
}

/** What a session switch resets, everything but `selectedSessionId` / `selectedSessionAt` (docs/design.md §89「Develop モードの間の Review の選択」).
 * Shared by `setSelectedSessionId` and by Review's re-entry after another window changed the selection while this one was in Develop
 * (`enterMode`), so the two end in the same state. `id` is the session the view is to show. */
function selectedSessionResetPatch(state: AppState, id: number | null): Partial<AppState> {
  return {
    // Opening a session is what "seen" means (Issue #380).
    suggestionRunUnseen:
      id !== null && id in state.suggestionRunUnseen
        ? Object.fromEntries(Object.entries(state.suggestionRunUnseen).filter(([k]) => Number(k) !== id))
        : state.suggestionRunUnseen,
    selection: { path: null, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: state.selection.nonce + 1 },
    // Every session opens on Changes (docs/design.md §28).
    view: 'changes',
    savedChanges: null,
    // Session-scoped, not durable across sessions — see each field's
    // own doc.
    history: EMPTY_HISTORY,
    // §36: the full-file pane closes on a session switch (its width is persisted and stays).
    fullFile: null,
    callsPin: null,
    callersPin: null,
    peekRequest: null,
    commentDraft: null,
    followUpDrafts: {},
    cardTabs: {},
    lineSelection: null,
    lfsFallback: {},
    lfsRetry: {},
    forceShown: {},
    // docs/design.md §16 "Conversation" "ポップアウト": a dialog open
    // for one session must never carry over onto the next one it
    // happens to render behind (`conversationDrafts` is NOT reset
    // here — that one's keyed by session id specifically so it DOES
    // survive a switch away and back, same as `lspTrust`).
    conversationDialogOpen: false,
    checkDialogRunId: null,
    checksRerunAt: null,
    suggestionRunDialogOpen: false,
    // Issue #773: a Viewed-by-pattern dialog belongs to its session (the creation-time run's
    // pending mark is cleared by `ViewedPatternsAutoRun` when it sees the dialog go).
    viewedPatternsDialog: null,
    // A path can repeat across sessions (unlike a `Thread.id`), so
    // unlike `threadFolds` this must be cleared here too — see
    // `declFolds`'s own doc. `tailFolds` is keyed by path too, same
    // reasoning — as are `gapExpanded`/`renderedExpandedRows`/
    // `renderedOpenPopover` (2026-09-25 review, #131).
    declFolds: new Map(),
    pendingDeclExpand: new Set(),
    conversationThreadFolds: new Map(),
    tailFolds: new Map(),
    outdatedOpen: new Map(),
    // Issue #807: the panel's filter and the key's start belong to the session.
    threadsFilter: null,
    // Issue #1557: the Files panel's filter box belongs to the session too.
    filesFilter: '',
    filesFilterFocus: null,
    threadsPanelOpen: new Set(),
    threadItemFocus: null,
    lastThreadId: null,
    // Issue #113 s2: same "a path can repeat across sessions" reason
    // as `declFolds`/`tailFolds` just above.
    sinceViewedVsBase: new Set(),
    // Issue #161 (docs/design.md §21 "web"): the dock closes on a
    // session switch — its own field's own doc for why (its `height`
    // is NOT reset here, unlike this whole block — it's persisted,
    // session-independent).
    storybookPanelPath: null,
    storybookPanelOpenedFromPath: null,
    gapExpanded: new Map(),
    renderedExpandedRows: new Map(),
    renderedOpenPopover: new Map(),
    peeksByPath: new Map(),
    // docs/design.md §20 "検索": a bar naming a
    // different session's matches would be meaningless — see each
    // field's own doc. `searchCaseSensitive`/`searchRegex` are
    // app-wide preferences (persisted) and stay as they are.
    searchOpen: false,
    searchQuery: '',
    searchCurrent: null,
  };
}

/** The session Review's view state (the live fields, `savedChanges`, `developDiffSaved`: card tabs, from-base overrides, ...) belongs to:
 * `reviewViewOwner`'s while a selection another window made in Develop is not cleaned up yet, else `selectedSessionId`
 * (docs/design.md §89「Develop モードの間の Review の選択」). What writes Review's view state for a session compares with this,
 * not with `selectedSessionId`. */
export function reviewViewSessionId(state: Pick<AppState, 'selectedSessionId' | 'reviewViewOwner'>): number | null {
  return state.reviewViewOwner !== null ? state.reviewViewOwner.sessionId : state.selectedSessionId;
}

/** What changes in the store when the window goes to `mode`, whichever way it got there
 * (`setAppMode`, `setFixedMode`, `openSessionInReview`, `openSessionInDevelop`). Going to Review also cleans up Review's view when
 * another window changed the selection meanwhile (§89「Develop モードの間の Review の選択」). A pending new tab
 * (`Ctrl+Shift+\``, `terminalNewTabPending`) was asked of the other mode's terminal panel and must not
 * be served by this one's. */
function enterMode(requested: AppMode, state: AppState): Partial<AppState> {
  // Every way into Develop (`?mode=develop`, `Open in Develop`, the stack chip, ...) ends here and asks the capability table (a paired phone has Develop, §98).
  const mode: AppMode = requested === 'develop' && !can('developMode', state) ? 'review' : requested;
  // A pending `Open in Develop` dialog request is dropped on leaving Develop: coming back must not open it again.
  // Leaving Develop with its changes shown puts Review's file-keyed state back in the same update (§69), so the Review
  // diff's first render is already on its own selection and peeks.
  return {
    appMode: mode,
    // The settings popover belongs to the mode's header (§83): a switch that is not a click on the toggle closes it too.
    settingsOpen: false,
    terminalNewTabPending: null,
    terminalNewTabInput: null,
    ...(mode === 'review'
      ? {
          developPrRequest: null,
          ...(state.developDiffOpen ? leaveDevelopDiffPatch(state) : {}),
          // A selection another window changed while this one was in Develop: the view still belongs to the old session (§89「Develop モードの間の Review の選択」).
          ...(state.reviewViewOwner !== null && state.reviewViewOwner.sessionId !== state.selectedSessionId
            ? selectedSessionResetPatch(state, state.selectedSessionId)
            : {}),
          reviewViewOwner: null,
        }
      : {}),
  };
}

/** What closing the Develop changes puts back (docs/design.md §69 「store の差分の状態」): Review's file-keyed state, full-file
 * pane and search when its session is still the one Review's view belongs to (`reviewViewSessionId`: the selection, or the session
 * remembered when another window moved it on, §89 「Develop モードの間の Review の選択」 — so A to B to A while the changes show keeps
 * A's even when they are closed in Develop; `enterMode` cleans up after this when the selection has moved on, and an `Open in Review`
 * of another session resets it itself, after); otherwise the changes' own state is simply dropped. The changes' own folds go either way. */
function leaveDevelopDiffPatch(state: AppState): Partial<AppState> {
  const nonce = state.selection.nonce + 1;
  const saved = state.developDiffSaved;
  const folds = Object.fromEntries(Object.entries(state.commitCollapsed).filter(([k]) => !k.startsWith('snapshot:')));
  const base = { developDiffOpen: false, developDiffSaved: null, commitCollapsed: folds, fullFile: null, searchOpen: false, searchQuery: '' };
  if (saved === null || saved.sessionId !== reviewViewSessionId(state)) {
    return { ...base, ...pathScopedViewReset(), selection: { ...EMPTY_SELECTION, nonce } };
  }
  const { selection, ...kept } = saved.view;
  return {
    ...base,
    ...pathScopedViewReset(),
    ...kept,
    fullFile: saved.fullFile,
    searchOpen: saved.search.open,
    searchQuery: saved.search.query,
    selection: { ...selection, scroll: true, flash: false, nonce },
  };
}

/** The persisted subset of `AppState` (`persist`'s own `partialize`) — a
 * plain, exported function (not an inline arrow inside the `persist(...)`
 * call below) purely so `store.test.ts` can call it directly: this app's
 * vitest suite runs under `environment: 'node'` (no `window`), which means
 * `createJSONStorage`'s own `window.localStorage` lookup throws and
 * `persist` never sets `useAppStore.persist` at all — there is no
 * `useAppStore.persist.getOptions()` to read `partialize`/`merge` back off
 * of in a test, unlike in a real browser. */
export function partializeAppState(state: AppState): Partial<AppState> {
  return {
    selectedSessionId: state.selectedSessionId,
    appMode: state.appMode,
    developSessionId: state.developSessionId,
    developChatId: state.developChatId,
    developBotId: state.developBotId,
    developStandaloneId: state.developStandaloneId,
    developListWidth: state.developListWidth,
    developPanel: state.developPanel,
    developLastPanel: state.developLastPanel,
    developPanelWidth: state.developPanelWidth,
    lastRepoId: state.lastRepoId,
    sidebarWidth: state.sidebarWidth,
    commitGraphWidth: state.commitGraphWidth,
    fullFileRatio: state.fullFileRatio,
    rightPanelTab: state.rightPanelTab,
    rightPanelLastTab: state.rightPanelLastTab,
    rightPanelWidth: state.rightPanelWidth,
    sidebarPanel: state.sidebarPanel,
    sidebarLastPanel: state.sidebarLastPanel,
    storybookPanelHeight: state.storybookPanelHeight,
    terminalOpen: state.terminalOpen,
    developTerminalOpen: state.developTerminalOpen,
    terminalHeight: state.terminalHeight,
    developTerminalHeight: state.developTerminalHeight,
    searchCaseSensitive: state.searchCaseSensitive,
    searchRegex: state.searchRegex,
    // The display preferences are the app's DB's when this window uses it (docs/design.md §102): not written here.
    ...(usesAppPrefs() ? {} : displayPrefsOf(state)),
  };
}

/** The display preferences (`APP_PREF_KEYS`) of `state`, as a plain object. */
export function displayPrefsOf(state: AppState): Pick<AppState, AppPrefKey> {
  const out: Record<string, unknown> = {};
  for (const key of APP_PREF_KEYS) out[key] = state[key];
  return out as Pick<AppState, AppPrefKey>;
}

/**
 * The keys an embedded object lacks (a key added to the list after the row was saved) that `persisted` (what `serpiff-ui-state`
 * holds) has a usable value for: these are read from localStorage and handed over once (§102 「引き継ぎ」).
 */
export function prefKeysToHandOver(embedded: Record<string, unknown>, persisted: unknown): AppPrefKey[] {
  if (typeof persisted !== 'object' || persisted === null) return [];
  const own = pickPrefs(persisted as Record<string, unknown>);
  return APP_PREF_KEYS.filter((key) => !Object.hasOwn(embedded, key) && Object.hasOwn(own, key));
}

/**
 * `persisted` (what `serpiff-ui-state` holds) as the display preferences leave it (§102 「保存」「読み方」). At startup: an embedded
 * object supplies them, except the keys it lacks, which are read from localStorage to be handed over; `null` (no row) and nothing
 * (a browser, an unreadable DB) keep localStorage as the source. For another window's write (`initial` false) any window with an
 * embedded value (object or `null`) leaves them out, so the state keeps this window's own; a browser's tabs follow each other as before.
 */
export function withAppPrefs(persisted: unknown, initial: boolean): unknown {
  const embedded = readEmbeddedPrefs();
  if (embedded === undefined) return persisted;
  const rest: Record<string, unknown> = { ...(persisted as Record<string, unknown> | null | undefined) };
  // Another window's write (§89) never brings the display preferences in: they reach this window through `app-prefs-changed` and
  // `load_app_prefs`, and taking them from localStorage too would make a loop of two paths (§102 「読み方」).
  if (!initial) {
    for (const key of APP_PREF_KEYS) delete rest[key];
    return rest;
  }
  if (embedded === null) return persisted;
  const handOver = prefKeysToHandOver(embedded, persisted);
  for (const key of APP_PREF_KEYS) if (!handOver.includes(key)) delete rest[key];
  return { ...rest, ...pickPrefs(embedded) };
}

/**
 * The set as stored (§89): the base of a change, so that what another window added or removed stays so, instead of `prev` (which
 * may not have it yet). Where localStorage cannot be read (no storage, a private window) the memory is all there is: `prev`.
 */
function storedOr<T>(prev: ReadonlySet<T>, load: () => Set<T>, key: string): ReadonlySet<T> {
  try {
    localStorage.getItem(key);
  } catch {
    return prev;
  }
  return typeof localStorage === 'undefined' ? prev : load();
}

/**
 * `mem` with one repo folded or unfolded, on the stored set as the base (§89: what another window changed stays) and written through.
 * Returns `mem` itself when it already is what the stored set (with the change) is.
 */
function withStoredRepoCollapsed(mem: ReadonlySet<number>, key: string, repoId: number, collapsed: boolean): ReadonlySet<number> {
  const base = storedOr(mem, () => loadRepoIdSet(key), key);
  const next = withRepoCollapsed(base, repoId, collapsed);
  if (next === base) return sameSet(base, mem) ? mem : base;
  persistRepoIdSet(key, next);
  return next;
}

/** `mem` with one Develop list section folded or unfolded, on the stored set as the base (§89) and written through. */
function withStoredSectionCollapsed(mem: ReadonlySet<DevelopSection>, section: DevelopSection, collapsed: boolean): ReadonlySet<DevelopSection> {
  const base = storedOr(mem, () => loadCollapsedSections(), DEVELOP_COLLAPSED_SECTIONS_KEY);
  const next = withSectionCollapsed(base, section, collapsed);
  if (next === base) return sameSet(base, mem) ? mem : base;
  persistCollapsedSections(DEVELOP_COLLAPSED_SECTIONS_KEY, next);
  return next;
}

/** Whether two sets hold the same elements. */
function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

/**
 * What a rehydrate for another window's write (§89) must not take in at once: `appMode` (each window's own, never taken in)
 * and the terminal panels' open flags (each window's own: two windows open on one shell take it from each other, 4001), and
 * the selections (taken in afterwards through their actions, `reconcileSelections`, so the clean-up they do runs).
 * `null` except while that rehydrate runs; it relies on `rehydrate()` being synchronous (localStorage is).
 */
type Selections = Pick<AppState, 'appMode' | 'selectedSessionId' | 'developSessionId' | 'developChatId' | 'developBotId' | 'developStandaloneId'>;
let keepOnRehydrate: (Selections & Pick<AppState, 'terminalOpen' | 'developTerminalOpen'>) | null = null;
/** What the stored selections were in that rehydrate (before they were kept back). */
let incomingSelections: Selections | null = null;

/**
 * The persisted state as last read from or written to localStorage by this window (§89 "自分が変えたキーだけを書く"):
 * `diffStorage.setItem` writes only the keys that differ from it. After a rehydrate for another window's write it is the
 * stored state with this window's own `appMode` (not taken in, so not "changed"). Null until the first merge.
 */
let persistedBaseline: Record<string, unknown> | null = null;
/** Set by `migrate`: the `setItem` right after it writes the whole state (the migration is then kept). */
let writeWholeNext = false;

/**
 * The display preferences this window may hand over to the app's DB (§102 「引き継ぎ」), decided when the store is created (after `migrate`
 * and the normalization, so it is what the page shows; localStorage is not read again): every key for an embedded `null`, the keys an
 * embedded object lacks for an object, none otherwise. `startAppPrefsSync` sends the ones the row does not have either.
 */
let handOver: Partial<Pick<AppState, AppPrefKey>> = {};

function decideHandOver(persisted: unknown, merged: AppState): void {
  const embedded = readEmbeddedPrefs();
  const keys = embedded === undefined ? [] : embedded === null ? [...APP_PREF_KEYS] : prefKeysToHandOver(embedded, persisted);
  const values: Record<string, unknown> = {};
  for (const key of keys) values[key] = merged[key];
  handOver = values as Partial<Pick<AppState, AppPrefKey>>;
}

/** `mergeAppState`, which also keeps `persistedBaseline` and, for another window's write, keeps this window's own selections. */
function mergeAppStateKeepingMode(persisted: unknown, current: AppState): AppState {
  const merged = mergeAppState(withAppPrefs(persisted, keepOnRehydrate === null), current);
  if (keepOnRehydrate === null) {
    decideHandOver(persisted, merged);
    persistedBaseline = { ...partializeAppState(merged) };
    return merged;
  }
  incomingSelections = {
    appMode: merged.appMode,
    selectedSessionId: merged.selectedSessionId,
    developSessionId: merged.developSessionId,
    developChatId: merged.developChatId,
    developBotId: merged.developBotId,
    developStandaloneId: merged.developStandaloneId,
  };
  persistedBaseline = {
    ...partializeAppState(merged),
    appMode: keepOnRehydrate.appMode,
    terminalOpen: keepOnRehydrate.terminalOpen,
    developTerminalOpen: keepOnRehydrate.developTerminalOpen,
  };
  return { ...merged, ...keepOnRehydrate };
}

const sameValue = (a: unknown, b: unknown) => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);

/**
 * `persist`'s storage (§89): the same JSON in the same key as `createJSONStorage(() => localStorage)`, but a write puts only the
 * keys that differ from `persistedBaseline` over what is stored at that moment, so another window's change to a key this window
 * did not touch is not written back with an old value (and an `appMode` that was not taken in is not written as a change).
 * Nothing is written when no key differs. A missing stored value (removed) or a migration is written whole.
 */
function makeDiffStorage(): PersistStorage<Partial<AppState>> | undefined {
  let ls: Storage;
  try {
    ls = localStorage;
  } catch {
    return undefined;
  }
  if (!ls) return undefined;
  const read = (name: string): { state?: Record<string, unknown>; version?: number } | null => {
    try {
      const raw = ls.getItem(name);
      if (raw === null) return null;
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === 'object' && parsed !== null ? (parsed as { state?: Record<string, unknown>; version?: number }) : null;
    } catch {
      return null;
    }
  };
  return {
    getItem: (name) => {
      // A hydrate starts here: a `migrate` whose `setItem` never came must not make a later write whole.
      writeWholeNext = false;
      return read(name) as StorageValue<Partial<AppState>> | null;
    },
    setItem: (name, value) => {
      const state = value.state as Record<string, unknown>;
      const stored = read(name);
      const whole = writeWholeNext || persistedBaseline === null || stored?.state === undefined;
      writeWholeNext = false;
      let next: Record<string, unknown>;
      if (whole) {
        next = state;
        // The Review-only page's `appMode` and selection are not the shared ones' to change (§107): what is stored stays.
        if (isReviewOnly() && stored?.state !== undefined) {
          next = { ...state };
          for (const k of ['appMode', 'selectedSessionId'] as const) if (k in stored.state) next[k] = stored.state[k];
        }
      } else {
        const base = persistedBaseline as Record<string, unknown>;
        const changed = Object.keys(state).filter((k) => !(k in base) || !sameValue(state[k], base[k]));
        if (changed.length === 0) return;
        next = { ...stored.state };
        for (const k of changed) next[k] = state[k];
      }
      ls.setItem(name, JSON.stringify({ state: next, version: value.version }));
      persistedBaseline = { ...state };
    },
    removeItem: (name) => ls.removeItem(name),
  };
}

/** `persist`'s own `merge` — see `partializeAppState`'s doc above for why
 * this is exported standalone rather than inline. Review fix (2026-09-20):
 * `setSidebarWidth`/the old `setSidebarSplit` both clamp on every SET, but
 * neither ran on RESTORE — a value hand-edited into localStorage, or left
 * over from a build with different `MIN_SIDEBAR_WIDTH`/`MAX_SIDEBAR_WIDTH`/
 * `MIN_SIDEBAR_SPLIT`/`MAX_SIDEBAR_SPLIT`, would load as-is and only get
 * clamped the NEXT time the reader actually dragged either one. Same
 * shallow merge zustand's own default `merge` does (`{ ...current,
 * ...persisted }` — persisted-store-not-yet-loaded's stand-in for
 * `current` is this slice's own defaults), plus clamping the px/weights
 * fields afterward either way (freshly loaded from storage, or still the
 * defaults) — `clampSidebarWidth` and the other clamps are idempotent on an
 * already-valid value, so this costs nothing on the common case. Any key
 * `partializeAppState` didn't find in `persisted` (an older build's
 * storage, from before that key existed — `themePreference` included)
 * simply keeps whatever `current` already had, i.e. this slice's own
 * in-code default. The left and right panel state of a build before
 * Issue #988 is the exception: it is a different shape (collapsed flags,
 * weights, `rightPanelOpen`), which `migrate` below — not this shallow
 * spread — turns into `sidebarPanel` and `rightPanelTab` before `merge`
 * ever runs. */
export function mergeAppState(persisted: unknown, current: AppState): AppState {
  const merged = { ...current, ...(persisted as Partial<AppState>) };
  return {
    ...merged,
    sidebarWidth: clampSidebarWidth(merged.sidebarWidth),
    chatCmdEnterToSend: merged.chatCmdEnterToSend === true,
    // Issue #1093 (docs/design.md §59): validated on restore like the rest.
    // §107: the Review-only page starts in Review whatever was saved. `persistedBaseline` is made from this result, so the saved `develop` of the
    // shared localStorage is not written over (a write carries only the keys that differ from the baseline).
    appMode: merged.appMode === 'develop' && !isReviewOnly() ? 'develop' : 'review',
    // §107: that page's own selection (the shared one may be another workspace's tab's). `?session=` still overrides it, after.
    ...(isReviewOnly() ? { selectedSessionId: readTabSelection() } : {}),
    developSessionId:
      typeof merged.developSessionId === 'number' && Number.isInteger(merged.developSessionId) && merged.developSessionId > 0
        ? merged.developSessionId
        : null,
    developChatId:
      typeof merged.developChatId === 'number' && Number.isInteger(merged.developChatId) && merged.developChatId > 0
        ? merged.developChatId
        : null,
    // Issue #1347 (docs/design.md §76): a bot is chosen instead of a worktree, never with one.
    developBotId:
      typeof merged.developBotId === 'number' && Number.isInteger(merged.developBotId) && merged.developBotId > 0 && merged.developSessionId === null
        ? merged.developBotId
        : null,
    // Issue #1546 (docs/design.md §104): a standalone chat is chosen instead of a worktree or a bot, never with one.
    developStandaloneId:
      typeof merged.developStandaloneId === 'number' && Number.isInteger(merged.developStandaloneId) && merged.developStandaloneId > 0 && merged.developSessionId === null && merged.developBotId === null
        ? merged.developStandaloneId
        : null,
    developListWidth: clampDevelopListWidth(merged.developListWidth),
    // Issue #1167 (docs/design.md §68): validated on restore; a store without them is closed.
    developPanel: isDevelopPanelId(merged.developPanel) ? merged.developPanel : null,
    developLastPanel: isDevelopPanelId(merged.developLastPanel) ? merged.developLastPanel : DEFAULT_DEVELOP_PANEL,
    developPanelWidth: clampDevelopPanelWidth(merged.developPanelWidth),
    commitGraphWidth: clampCommitGraphWidth(merged.commitGraphWidth),
    fullFileRatio: clampFullFileRatio(merged.fullFileRatio),
    // Issue #988: validate on restore. null is "closed" and kept; anything else unknown falls
    // back to the in-code default (Files on the left, closed on the right).
    sidebarPanel: merged.sidebarPanel === null || isSidebarPanelId(merged.sidebarPanel) ? merged.sidebarPanel : DEFAULT_SIDEBAR_PANEL,
    sidebarLastPanel: isSidebarPanelId(merged.sidebarLastPanel) ? merged.sidebarLastPanel : DEFAULT_SIDEBAR_PANEL,
    rightPanelTab: merged.rightPanelTab === null || isRightPanelTab(merged.rightPanelTab) ? merged.rightPanelTab : null,
    rightPanelLastTab: isRightPanelTab(merged.rightPanelLastTab) ? merged.rightPanelLastTab : DEFAULT_RIGHT_PANEL_TAB,
    rightPanelWidth: clampRightPanelWidth(merged.rightPanelWidth),
    storybookPanelHeight: clampStorybookPanelHeight(merged.storybookPanelHeight),
    // Persist version 16 (docs/design.md §27, §59): the open flags; anything but a boolean is closed.
    terminalOpen: typeof merged.terminalOpen === 'boolean' ? merged.terminalOpen : false,
    developTerminalOpen: typeof merged.developTerminalOpen === 'boolean' ? merged.developTerminalOpen : false,
    terminalHeight: clampTerminalHeight(merged.terminalHeight),
    // Issue #1110 (docs/design.md §59 「ターミナル」): the Develop mode's own height, validated alike.
    developTerminalHeight: clampTerminalHeight(merged.developTerminalHeight),
    // #108 review fix n5: validate on RESTORE, not just on SET — a
    // non-boolean `svgRendered` falls back to `false`. (`imageMode` used to
    // be persisted too; it is per-file local state in `ImageDiff.tsx` now.
    // A stray `imageMode` key left in an older browser's storage may be
    // spread onto `merged` for one load, but nothing declares or reads it,
    // and `partializeAppState` no longer writes it, so the next `set()`
    // drops it from storage.)
    svgRendered: typeof merged.svgRendered === 'boolean' ? merged.svgRendered : false,
    // Issue #489: the same validate-on-restore; anything but a boolean is on.
    showDiffSigns: typeof merged.showDiffSigns === 'boolean' ? merged.showDiffSigns : true,
    showWhitespace: typeof merged.showWhitespace === 'boolean' ? merged.showWhitespace : false,
    // Issue #493: anything but the two known palettes is 'default'.
    diffPalette: merged.diffPalette === 'pd' || merged.diffPalette === 'tritan' ? merged.diffPalette : 'default',
    // Issue #229: same validate-on-restore as `svgRendered` — anything but
    // the two known layouts falls back to `'split'`.
    diffLayout: merged.diffLayout === 'unified' ? 'unified' : 'split',
  };
}

/** `persist`'s own `migrate` — exported standalone same as
 * `partializeAppState`/`mergeAppState` above (and for the same reason:
 * `store.test.ts` calls this directly, since `useAppStore.persist` doesn't
 * exist at all under this repo's `environment: 'node'` vitest config —
 * see `partializeAppState`'s own doc). Cast, not a real full `AppState`:
 * this only ever hands back the PARTIAL shape `partialize` saved —
 * `mergeAppState` (called right after this, same load) is what layers it
 * back onto this slice's own in-code defaults. The keys of the pre-#988
 * layout state (`sidebarSplit`, `sidebarWeights`, the collapsed flags,
 * `rightPanelOpen`; destructured out below, not spread through) aren't keys
 * of `AppState` any more — they are read once here to derive `sidebarPanel`
 * and `rightPanelTab`, then dropped rather than left lingering in memory
 * until the next `set()` drops them from storage. See the `version` option's own comment (right below, in the
 * `persist(...)` call) for what each bump means. */
export function migrateAppState(persisted: unknown, version: number): AppState {
  const {
    sidebarSplit: _sidebarSplit,
    sidebarWeights: _sidebarWeights,
    sidebarCollapsed,
    rightPanelOpen,
    filesPanelCollapsed,
    callsPanelCollapsed,
    callersPanelCollapsed,
    reviewersPanelCollapsed,
    conversationPanelCollapsed,
    threadsPanelCollapsed,
    checksPanelCollapsed,
    suggestionsPanelCollapsed: _suggestionsPanelCollapsed,
    questionsPanelCollapsed: _questionsPanelCollapsed,
    pdDiffColors,
    ...rest
  } = persisted as Partial<AppState> & Record<string, unknown>;
  // Version 6 (Issue #493): the boolean `pdDiffColors` became `diffPalette`.
  const state: Partial<AppState> =
    version < 6 && rest.diffPalette === undefined
      ? { ...rest, ...(pdDiffColors === true ? { diffPalette: 'pd' as const } : {}) }
      : rest;
  const withRendered = version === 0 ? { ...state, rendered: true } : state;
  // Version 10 (Issue #988): the old keys (the scalar `sidebarSplit` and the weights, which every
  // step up to version 9 only reshaped; the collapsed flags; `rightPanelOpen`) are dropped above
  // whatever the version, and `sidebarPanel` / `rightPanelTab` are derived from them only for a
  // store older than 10: `sidebarCollapsed` and the `…PanelCollapsed` flags became `sidebarPanel`
  // (`migrateSidebarPanel`), `rightPanelOpen` became `rightPanelTab`.
  if (version >= 10) return withRendered as AppState; // 10 → 13 add keys only, see `version` below
  const migratedPanel = migrateSidebarPanel({
    sidebarCollapsed,
    filesPanelCollapsed,
    callsPanelCollapsed,
    callersPanelCollapsed,
    reviewersPanelCollapsed,
    conversationPanelCollapsed,
    threadsPanelCollapsed,
    checksPanelCollapsed,
  });
  return {
    ...withRendered,
    sidebarPanel: migratedPanel,
    // `b` twice comes back to the panel the reader had open (Files if the sidebar was closed).
    sidebarLastPanel: migratedPanel ?? DEFAULT_SIDEBAR_PANEL,
    rightPanelTab: rightPanelOpen === true ? DEFAULT_RIGHT_PANEL_TAB : null,
    rightPanelLastTab: DEFAULT_RIGHT_PANEL_TAB,
  } as AppState;
}

function stepState(state: AppState, delta: -1 | 1): Partial<AppState> {
  const next = stepFullFile(state.fullFile, delta, state.fullFileNonce + 1);
  return next === state.fullFile ? {} : { fullFile: next, fullFileNonce: state.fullFileNonce + 1 };
}

/** Window width before anything has measured it (no `window`, e.g. a node test): wide enough that
 * the sidebar docks, i.e. the layout this app had before the card existed. */
const DEFAULT_WINDOW_WIDTH = 1920;

type SidebarLayoutState = Pick<
  AppState,
  | 'windowWidth'
  | 'sidebarWidth'
  | 'view'
  | 'commitGraphWidth'
  | 'sidebarPanel'
  | 'columnDragCanDock'
  | 'columnDragShownLayout'
  | 'selectedSessionId'
  | 'diffLayout'
  | 'rightPanelTab'
>;

/** Whether the sidebar can be docked now: the live answer, or the one frozen for a column drag. */
function canDockNow(s: SidebarLayoutState): boolean {
  return s.columnDragCanDock ?? canDockSidebar({ ...sidebarLayoutInput(s), diffLayout: shownLayoutNow(s) });
}

/** The layout the diff is drawn in now: the live answer, or the one frozen for a column drag. No
 * session is open (home) means no sidebar is shown, so nothing to give way to. */
function shownLayoutNow(s: SidebarLayoutState): DiffLayout {
  return (
    s.columnDragShownLayout ??
    shownDiffLayout(sidebarLayoutInput(s), s.sidebarPanel === null || s.selectedSessionId === null)
  );
}

function sidebarLayoutInput(s: SidebarLayoutState): SidebarLayoutInput {
  return {
    windowWidth: s.windowWidth,
    narrow: selectIsNarrow(s),
    sidebarWidth: s.sidebarWidth,
    view: s.view,
    commitGraphWidth: s.commitGraphWidth,
    diffLayout: s.diffLayout,
    // No right panel is drawn where it is not offered (the narrow screen, a remote connection), so it takes no width in the dock rule.
    rightPanelWidth: can('rightPanel', s) ? openRightPanelWidth(s) : 0,
  };
}

/** The right panel's width in the dock rule (docs/design.md §13, §47): always its minimum while it
 * is open, 0 while closed (the rails are counted apart, `RAILS_WIDTH` in `lib/sidebarLayout.ts`). A constant, so dragging the panel's edge never changes the sidebar's
 * shape; a narrow row cuts the panel on screen, not the diff. */
export function openRightPanelWidth(s: Pick<AppState, 'rightPanelTab'>): number {
  return s.rightPanelTab !== null ? MIN_RIGHT_PANEL_WIDTH : 0;
}

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      selectedSessionId: null,
      selectedSessionAt: 0,
      setSelectedSessionId: (id) =>
        set((state) => ({
          selectedSessionId: id,
          selectedSessionAt: Date.now(),
          reviewViewOwner: null,
          ...selectedSessionResetPatch(state, id),
        })),

      lastRepoId: null,
      setLastRepoId: (id) => set({ lastRepoId: id }),

      view: 'changes',
      setView: (view) =>
        set((state) => {
          if (state.view === view) return state;
          const nonce = state.selection.nonce + 1;
          if (view === 'commits') {
            return {
              view,
              savedChanges: pickChangesView(state),
              selection: { ...EMPTY_SELECTION, nonce },
              ...pathScopedViewReset(),
            };
          }
          const { selection, ...kept } = state.savedChanges ?? { ...pathScopedViewReset(), selection: EMPTY_SELECTION };
          return {
            view,
            savedChanges: null,
            ...pathScopedViewReset(),
            ...kept,
            selection: { ...selection, scroll: true, flash: false, nonce },
          };
        }),
      savedChanges: null,
      selectedCommits: {},
      selectCommit: (sessionId, sha) =>
        set((state) => {
          if (state.selectedCommits[sessionId] === sha) return state;
          return {
            selectedCommits: { ...state.selectedCommits, [sessionId]: sha },
            selection: { ...EMPTY_SELECTION, nonce: state.selection.nonce + 1 },
            ...pathScopedViewReset(),
          };
        }),
      commitGraphWidth: DEFAULT_COMMIT_GRAPH_WIDTH,
      setCommitGraphWidth: (width) => set({ commitGraphWidth: clampCommitGraphWidth(width) }),
      fullFile: null,
      fullFileNonce: 0,
      openFullFile: (open) =>
        set((state) => ({
          fullFile: pushFullFile(state.fullFile, open, state.fullFileNonce + 1),
          fullFileNonce: state.fullFileNonce + 1,
        })),
      closeFullFile: () => set({ fullFile: null }),
      fullFileBack: () => set((state) => stepState(state, -1)),
      fullFileForward: () => set((state) => stepState(state, 1)),
      fullFileRatio: DEFAULT_FULL_FILE_RATIO,
      setFullFileRatio: (ratio) => set({ fullFileRatio: clampFullFileRatio(ratio) }),
      rightPanelTab: null,
      rightPanelLastTab: DEFAULT_RIGHT_PANEL_TAB,
      rightPanelDrawnWidth: 0,
      setRightPanelDrawnWidth: (width) => {
        if (get().rightPanelDrawnWidth !== width) set({ rightPanelDrawnWidth: width });
      },
      closeRightPanel: () => set({ rightPanelTab: null }),
      toggleRightPanelTab: (tab, shown) =>
        set(() => (shown === tab ? { rightPanelTab: null } : { rightPanelTab: tab, rightPanelLastTab: tab })),
      rightPanelWidth: DEFAULT_RIGHT_PANEL_WIDTH,
      setRightPanelWidth: (width) => set({ rightPanelWidth: clampRightPanelWidth(width) }),
      commitCollapsed: {},
      setCommitCollapsed: (sha, path, collapsed) =>
        set((state) => ({
          commitCollapsed: { ...state.commitCollapsed, [sha]: { ...state.commitCollapsed[sha], [path]: collapsed } },
        })),

      selection: { path: null, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 0 },
      selectPath: (path) =>
        set((state) => ({
          selection: { path, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: state.selection.nonce + 1 },
        })),
      selectDecl: (path, decl, opts) =>
        set((state) => ({
          selection: {
            path,
            decl,
            scroll: true,
            unfold: opts?.unfold ?? false,
            anchor: opts?.anchor ?? null,
            flash: opts?.flash ?? true,
            nonce: state.selection.nonce + 1,
          },
        })),
      // Same nonce bump as the two above (so a `useFlash` keyed on it still
      // marks the new cursor), but `scroll: false` keeps both scroll-to
      // effects (DiffView's file-level, SplitDiff's declaration-level) out
      // of it — the user clicked what they can already see.
      focusUnit: (path, decl) =>
        set((state) => ({
          selection: { path, decl, scroll: false, unfold: false, anchor: null, flash: true, nonce: state.selection.nonce + 1 },
        })),

      history: EMPTY_HISTORY,
      jumpTo: (path, decl, opts) =>
        set((state) => {
          const origin =
            opts?.origin ??
            (state.selection.path !== null ? { path: state.selection.path, decl: state.selection.decl } : null);
          return {
            history: pushHistory(state.history, origin, { path, decl }),
            // `anchor: null` — a jump DESTINATION always lands on the
            // declaration's own first line; only an ORIGIN (above, via
            // `opts.origin`) ever carries a `ScrollAnchor`.
            selection: { path, decl, scroll: true, unfold: true, anchor: null, flash: true, nonce: state.selection.nonce + 1 },
          };
        }),
      historyBack: () => {
        const current = get().history;
        const history = goBack(current);
        if (history === current) return null; // Already at the start — no-op.
        set({ history });
        return history.entries[history.index] ?? null;
      },
      historyForward: () => {
        const current = get().history;
        const history = goForward(current);
        if (history === current) return null; // Already at the end — no-op.
        set({ history });
        return history.entries[history.index] ?? null;
      },

      callsPin: null,
      setCallsPin: (pin) => set({ callsPin: pin }),
      callersPin: null,
      setCallersPin: (pin) => set({ callersPin: pin }),
      usagesPinNonce: 0,
      pinUsagesAt: (pin) =>
        set((state) => ({
          callersPin: { kind: 'position', ...pin },
          usagesPinNonce: state.usagesPinNonce + 1,
          // Switches the left sidebar to Usages (§13): the open panel is hidden, not closed.
          sidebarPanel: 'callers' as const,
          sidebarLastPanel: 'callers' as const,
        })),

      clickNote: null,
      showClickNote: (seq, point, text, tone, busy = false) => {
        if (!isLatestDefinitionClick(seq)) return;
        if (clickMovedAway(seq)) {
          get().pushToast(text, tone);
          return;
        }
        set({ clickNote: { seq, text, tone, busy, point, nonce: ++clickNoteNonce } });
      },
      clearClickNote: (seq) => {
        const n = get().clickNote;
        if (!n || (seq !== undefined && n.seq !== seq)) return;
        set({ clickNote: null });
      },
      endBusyClickNote: (seq) => {
        const n = get().clickNote;
        if (n && n.seq === seq && n.busy) set({ clickNote: null });
      },
      dismissClickNote: () => {
        if (get().clickNote) set({ clickNote: null });
      },

      pendingMark: null,
      beginPendingMark: (mark) => {
        if (pendingMarkTimer !== null) clearTimeout(pendingMarkTimer);
        if (usagesMarkTimer !== null) clearTimeout(usagesMarkTimer);
        usagesMarkTimer = null;
        set({ pendingMark: { ...mark, visible: false, waitingUsages: false } });
        pendingMarkTimer = setTimeout(() => {
          pendingMarkTimer = null;
          set((state) => (state.pendingMark?.seq === mark.seq ? { pendingMark: { ...state.pendingMark, visible: true } } : {}));
        }, PENDING_MARK_DELAY_MS);
      },
      clearPendingMark: (seq) => {
        if (get().pendingMark?.seq !== seq) return;
        if (pendingMarkTimer !== null) clearTimeout(pendingMarkTimer);
        pendingMarkTimer = null;
        if (usagesMarkTimer !== null) clearTimeout(usagesMarkTimer);
        usagesMarkTimer = null;
        set({ pendingMark: null });
      },
      clearPendingMarkIn: (place) => {
        const m = get().pendingMark;
        if (!m || m.surface !== place.surface) return;
        if (place.path !== undefined && m.path !== place.path) return;
        if (place.cardKey !== undefined && m.cardKey !== place.cardKey) return;
        if (pendingMarkTimer !== null) clearTimeout(pendingMarkTimer);
        pendingMarkTimer = null;
        if (usagesMarkTimer !== null) clearTimeout(usagesMarkTimer);
        usagesMarkTimer = null;
        set({ pendingMark: null });
      },
      awaitUsagesRoot: (seq) => {
        if (get().pendingMark?.seq !== seq) return;
        set((state) => (state.pendingMark ? { pendingMark: { ...state.pendingMark, waitingUsages: true } } : {}));
        if (usagesMarkTimer !== null) clearTimeout(usagesMarkTimer);
        usagesMarkTimer = setTimeout(() => {
          usagesMarkTimer = null;
          get().clearPendingMark(seq);
        }, PENDING_PREPARING_TIMEOUT_MS);
      },

      peekRequest: null,
      requestPeek: (anchor, chain) =>
        set((state) => ({
          peekRequest: { anchor, chain, nonce: (state.peekRequest?.nonce ?? 0) + 1 },
        })),
      clearPeekRequest: () => set({ peekRequest: null }),

      conversationDialogOpen: false,
      setConversationDialogOpen: (open) => set(open ? { conversationDialogOpen: true, checkDialogRunId: null } : { conversationDialogOpen: false }),
      checkDialogRunId: null,
      setCheckDialogRunId: (id) => set(id !== null ? { checkDialogRunId: id, conversationDialogOpen: false } : { checkDialogRunId: null }),
      checksRerunAt: null,
      setChecksRerunAt: (at) => set({ checksRerunAt: at }),
      suggestionRunDialogOpen: false,
      setSuggestionRunDialogOpen: (open) => set({ suggestionRunDialogOpen: open }),

      conversationDrafts: {},
      setConversationDraft: (sessionId, text) =>
        set((prev) => ({ conversationDrafts: { ...prev.conversationDrafts, [sessionId]: text } })),
      conversationPostErrors: {},
      setConversationPostError: (sessionId, error) =>
        set((prev) => {
          if (error === null && !(sessionId in prev.conversationPostErrors)) return prev;
          const { [sessionId]: _old, ...rest } = prev.conversationPostErrors;
          return { conversationPostErrors: error !== null ? { ...rest, [sessionId]: error } : rest };
        }),
      conversationDeleteErrors: {},
      setConversationDeleteError: (sessionId, itemId, error) =>
        set((prev) => {
          const key = conversationDeleteKey(sessionId, itemId);
          if (error === null && !(key in prev.conversationDeleteErrors)) return prev;
          const { [key]: _old, ...rest } = prev.conversationDeleteErrors;
          return { conversationDeleteErrors: error !== null ? { ...rest, [key]: error } : rest };
        }),
      setConversationEditSubmitError: (sessionId, itemType, itemId, error) =>
        set((prev) => {
          const current = prev.conversationEdits[sessionId];
          if (!current || current.itemType !== itemType || current.itemId !== itemId) return prev;
          if (error === null && !('submitError' in current)) return prev;
          const { submitError: _old, ...rest } = current;
          return { conversationEdits: { ...prev.conversationEdits, [sessionId]: error !== null ? { ...rest, submitError: error } : rest } };
        }),
      conversationEdits: {},
      openConversationEdit: (sessionId, itemType, itemId, body) =>
        set((prev) => {
          const current = prev.conversationEdits[sessionId];
          const same = current?.itemType === itemType && current.itemId === itemId;
          if (current && (same || current.text !== current.original)) {
            return {
              conversationEdits: {
                ...prev.conversationEdits,
                [sessionId]: { ...current, openedNonce: nextConversationEditNonce++ },
              },
            };
          }
          return {
            conversationEdits: {
              ...prev.conversationEdits,
              [sessionId]: { itemType, itemId, text: body, original: body, openedNonce: nextConversationEditNonce++ },
            },
          };
        }),
      setConversationEditText: (sessionId, text) =>
        set((prev) => {
          const current = prev.conversationEdits[sessionId];
          return current ? { conversationEdits: { ...prev.conversationEdits, [sessionId]: { ...current, text } } } : prev;
        }),
      closeConversationEdit: (sessionId) =>
        set((prev) => ({ conversationEdits: { ...prev.conversationEdits, [sessionId]: undefined } })),
      reviewDrafts: {},
      setReviewDraft: (sessionId, text) =>
        set((prev) => ({ reviewDrafts: { ...prev.reviewDrafts, [sessionId]: text } })),


      hideViewed: false,
      setHideViewed: (on) => set({ hideViewed: on }),

      rendered: true,
      setRendered: (on) => set({ rendered: on }),

      searchOpen: false,
      openSearch: () => set({ searchOpen: true }),
      closeSearch: () => set({ searchOpen: false }),

      searchQuery: '',
      setSearchQuery: (query) => set({ searchQuery: query, searchCurrent: null }),

      searchCaseSensitive: false,
      setSearchCaseSensitive: (on) => set({ searchCaseSensitive: on, searchCurrent: null }),
      chatCmdEnterToSend: false,
      setChatCmdEnterToSend: (on) => set({ chatCmdEnterToSend: on }),
      searchRegex: false,
      setSearchRegex: (on) => set({ searchRegex: on, searchCurrent: null }),

      searchCurrent: null,
      setSearchCurrent: (key) => set({ searchCurrent: key }),

      landedNonce: null,
      markLanded: (nonce) => set({ landedNonce: nonce }),

      themePreference: 'system',
      setThemePreference: (preference) => set({ themePreference: preference }),

      showDiffSigns: true,
      setShowDiffSigns: (on) => set({ showDiffSigns: on }),
      showWhitespace: false,
      setShowWhitespace: (on) => set({ showWhitespace: on }),
      language: 'en',
      setLanguage: (language) => set({ language: language === 'ja' ? 'ja' : 'en' }),
      diffPalette: 'default',
      setDiffPalette: (palette) => set({ diffPalette: palette }),

      svgRendered: false,
      setSvgRendered: (on) => set({ svgRendered: on }),

      diffLayout: 'split',
      setDiffLayout: (layout) =>
        set((state) => {
          // While a column resizer is dragged nothing switches (docs/design.md §13「リサイザのドラッグ」):
          // the shown layout is pinned by `columnDragShownLayout`, so the switch would always take the
          // "same shown layout" branch below and the drag's end would then be read by DiffView as a
          // width-driven temporary switch (gaps/peeks/history kept, no fold PUT) — Issue #992.
          if (state.columnDragShownLayout !== null) return state;
          if (state.diffLayout === layout) return state;
          // Saving the layout the diff is already drawn in (Unified while a Split is shown as
          // Unified for want of width, docs/design.md §13「幅が足りない Split は一時的に Unified にする」)
          // changes nothing on screen, so nothing is reset.
          if (shownLayoutNow(state) === shownLayoutNow({ ...state, diffLayout: layout })) return { diffLayout: layout };
          return {
            diffLayout: layout,
            // Back to the initial look (docs/design.md §2): a pending
            // expand goes too (Issue #137).
            pendingDeclExpand: new Set<string>(),
            gapExpanded: new Map(),
            declFolds: new Map(),
            peeksByPath: new Map(),
            ...settledDraftPatch(state, new Map()),
            history: EMPTY_HISTORY,
            renderedExpandedRows: new Map(),
            renderedOpenPopover: new Map(),
          };
        }),

      appMode: 'review',
      fixedMode: null,
      canOpenNewWindow: false,
      setCanOpenNewWindow: (can) => set((state) => (state.canOpenNewWindow === can ? state : { canOpenNewWindow: can })),
      canSetDockBadge: false,
      setCanSetDockBadge: (can) => set((state) => (state.canSetDockBadge === can ? state : { canSetDockBadge: can })),
      setFixedMode: (mode) =>
        set((state) => {
          if (mode === state.fixedMode && (mode === null || state.appMode === mode)) return state;
          // Out of a fixed state: the mode stays as it is (§89) and is what the next start has to find in the shared storage.
          // While fixed it was not written (the other window's write is not taken in and this one's was not changed), so
          // the stored one may be the other window's: not being in the baseline makes the write below carry it.
          if (mode === null && state.fixedMode !== null && persistedBaseline !== null) delete persistedBaseline.appMode;
          return { ...(mode !== null && state.appMode !== mode ? enterMode(mode, state) : {}), fixedMode: mode };
        }),
      setAppMode: (mode) => {
        // §107: no way into Develop on the Review-only page (`enterMode` stops it too; this leaves the state alone).
        if (mode === 'develop' && isReviewOnly()) return;
        if (handedOver(get().fixedMode, mode, 'setAppMode', [mode])) return;
        set((state) => (state.appMode === mode ? state : enterMode(mode, state)));
      },
      developSessionId: null,
      // A worktree row chosen lets go of the bot (§76); `null` (nothing chosen) leaves it.
      setDevelopSessionId: (id) =>
        set((state) => ({ developSessionId: id, developChatId: null, developCreating: null, developBotId: id === null ? state.developBotId : null, developStandaloneId: id === null ? state.developStandaloneId : null })),
      developBotId: null,
      setDevelopBotId: (id) =>
        set((state) => (id === null ? (state.developBotId === null ? state : { developBotId: null }) : { developBotId: id, developStandaloneId: null, developSessionId: null, developChatId: null, developCreating: null })),
      developStandaloneId: null,
      setDevelopStandaloneId: (id) =>
        set((state) => (id === null ? (state.developStandaloneId === null ? state : { developStandaloneId: null }) : { developStandaloneId: id, developBotId: null, developSessionId: null, developChatId: null, developCreating: null })),
      developCreating: null,
      selectDevelopCreating: (key, name, repoId) =>
        set({ developCreating: { key, name, repoId, failed: false, left: false, createdSessionId: null }, developSessionId: null, developChatId: null, developBotId: null, developStandaloneId: null }),
      failDevelopCreating: (key) =>
        set((state) =>
          state.developCreating?.key === key && !state.developCreating.failed
            ? { developCreating: { ...state.developCreating, failed: true } }
            : state,
        ),
      leaveDevelopCreating: () =>
        set((state) => (state.developCreating === null || state.developCreating.left ? state : { developCreating: { ...state.developCreating, left: true } })),
      endDevelopCreating: (key, sessionId) =>
        set((state) =>
          state.developCreating?.key === key ? { developCreating: { ...state.developCreating, failed: true, createdSessionId: sessionId } } : state,
        ),
      returnDevelopCreating: () =>
        set((state) => {
          const c = state.developCreating;
          if (c === null || !c.left) return state;
          if (c.failed && c.createdSessionId !== null) return { developCreating: null, developSessionId: c.createdSessionId, developChatId: null, developBotId: null, developStandaloneId: null };
          return { developCreating: { ...c, left: false } };
        }),
      developChatId: null,
      setDevelopChat: (sessionId, chatId) => set({ developSessionId: sessionId, developChatId: chatId, developCreating: null, developBotId: null, developStandaloneId: null }),
      developListWidth: DEFAULT_DEVELOP_LIST_WIDTH,
      setDevelopListWidth: (width) => set({ developListWidth: clampDevelopListWidth(width) }),
      developPanel: null,
      developLastPanel: DEFAULT_DEVELOP_PANEL,
      developPanelWidth: DEFAULT_DEVELOP_PANEL_WIDTH,
      setDevelopPanelWidth: (width, max) => set({ developPanelWidth: clampDevelopPanelWidth(width, max) }),
      developPanelDragForm: null,
      // Only the first begin counts: a second pointerdown mid-drag must not overwrite the form held from the start.
      beginDevelopPanelDrag: (form) => set((s) => (s.developPanelDragForm === null ? { developPanelDragForm: form } : s)),
      endDevelopPanelDrag: () => set({ developPanelDragForm: null }),
      toggleDevelopPanel: (panel, shown) =>
        set(() => (shown === panel ? { developPanel: null } : { developPanel: panel, developLastPanel: panel })),
      closeDevelopPanel: () => set({ developPanel: null }),
      toggleDevelopPanelOpen: () =>
        set((s) => {
          // What the rail draws now: the saved panel, or Files in its place while the changes show (`effectiveDevelopPanel`).
          const shown = s.developPanelsShown;
          const drawn = s.developPanel !== null && shown.includes(s.developPanel) ? s.developPanel : s.developPanel !== null && shown.includes('files') ? 'files' : null;
          if (drawn !== null) return { developPanel: null };
          // Closed to the eye: open the last one when this screen draws it now, else the first it draws (the saved value
          // may be one it hides, which `b` must not just clear).
          const next = shown.includes(s.developLastPanel) ? s.developLastPanel : shown[0];
          return next === undefined ? s : { developPanel: next };
        }),
      developPanelsShown: [...DEVELOP_PANEL_ORDER],
      setDevelopPanelsShown: (panels) =>
        set((s) => (s.developPanelsShown.length === panels.length && s.developPanelsShown.every((p, i) => p === panels[i]) ? s : { developPanelsShown: panels })),
      developPanelAvailable: false,
      setDevelopPanelAvailable: (available) => set({ developPanelAvailable: available }),
      developDiffOpen: false,
      developDiffSaved: null,
      reviewViewOwner: null,
      setDevelopDiffOpen: (open) =>
        set((state) => {
          if (state.developDiffOpen === open) return state;
          if (!open) return leaveDevelopDiffPatch(state);
          return {
            developDiffOpen: true,
            developDiffSaved: {
              // The session the view belongs to, not the current selection (§89「Develop モードの間の Review の選択」).
              sessionId: reviewViewSessionId(state),
              view: pickChangesView(state),
              fullFile: state.fullFile,
              search: { open: state.searchOpen, query: state.searchQuery },
            },
            selection: { ...EMPTY_SELECTION, nonce: state.selection.nonce + 1 },
            // A search and a full-file pane belong to the screen they were made in (`searchCurrent` is in `pathScopedViewReset`).
            searchOpen: false,
            searchQuery: '',
            fullFile: null,
            ...pathScopedViewReset(),
          };
        }),
      resetDevelopDiffView: () =>
        set((state) => ({
          selection: { ...EMPTY_SELECTION, nonce: state.selection.nonce + 1 },
          ...pathScopedViewReset(),
          // The full-file pane and the search belong to the worktree shown, and so does a note's jump still waiting (§103).
          fullFile: null,
          developJump: null,
          searchOpen: false,
          searchQuery: '',
          commitCollapsed: Object.fromEntries(Object.entries(state.commitCollapsed).filter(([k]) => !k.startsWith('snapshot:'))),
        })),
      snapshotRetake: { requested: 0, done: 0 },
      requestSnapshotRetake: () => set((s) => ({ snapshotRetake: { ...s.snapshotRetake, requested: s.snapshotRetake.requested + 1 } })),
      markSnapshotRetaken: () => set((s) => ({ snapshotRetake: { ...s.snapshotRetake, done: s.snapshotRetake.requested } })),
      developRanges: {},
      developFiles: {},
      setDevelopFilesPath: (sessionId, path, line, start) =>
        set((state) => {
          const before = state.developFiles[sessionId];
          if (line !== undefined && path !== null) {
            return { developFiles: { ...state.developFiles, [sessionId]: { path, scrollTop: 0, jump: { line, start: Math.min(start ?? line, line), nonce: (before?.jump?.nonce ?? 0) + 1 } } } };
          }
          if (before !== undefined && before.path === path) return state;
          return { developFiles: { ...state.developFiles, [sessionId]: { path, scrollTop: 0 } } };
        }),
      setDevelopFilesScroll: (sessionId, path, scrollTop, top) =>
        set((state) => {
          const before = state.developFiles[sessionId];
          // A scroll of a file that is no longer the open one (the reader has moved on) is not kept.
          if (
            before === undefined ||
            before.path !== path ||
            (before.scrollTop === scrollTop && before.jump === undefined && before.top?.line === top?.line && before.top?.offset === top?.offset)
          ) {
            return state;
          }
          // The jump (§103) was a landing: once the text has been left it is not made again.
          return { developFiles: { ...state.developFiles, [sessionId]: { path, scrollTop, ...(top === undefined ? {} : { top }) } } };
        }),
      setDevelopRange: (sessionId, range) =>
        set((state) => (state.developRanges[sessionId] === range ? state : { developRanges: { ...state.developRanges, [sessionId]: range } })),
      developDeleteRequest: null,
      setDevelopDeleteRequest: (sessionId) => set({ developDeleteRequest: sessionId }),
      openSessionInReview: (id) => {
        if (handedOver(get().fixedMode, 'review', 'openSessionInReview', [id])) return;
        set((state) => (state.appMode === 'review' ? state : enterMode('review', state)));
        get().setSelectedSessionId(id);
      },
      developOpenNonce: 0,
      developOpenHandled: 0,
      markDevelopOpenHandled: (nonce) => set((state) => (state.developOpenHandled >= nonce ? state : { developOpenHandled: nonce })),
      openSessionInDevelop: (id) => {
        if (isReviewOnly()) return get().noteDevelopUnavailable();
        if (handedOver(get().fixedMode, 'develop', 'openSessionInDevelop', [id])) return;
        set((state) => ({ ...enterMode('develop', state), developSessionId: id, developChatId: null, developCreating: null, developBotId: null, developStandaloneId: null, developOpenNonce: state.developOpenNonce + 1 }));
      },
      openChatInDevelop: (sessionId, chatId) => {
        if (isReviewOnly()) return get().noteDevelopUnavailable();
        if (handedOver(get().fixedMode, 'develop', 'openChatInDevelop', [sessionId, chatId])) return;
        set((state) => ({ ...enterMode('develop', state), developSessionId: sessionId, developChatId: chatId, developCreating: null, developBotId: null, developStandaloneId: null, developOpenNonce: state.developOpenNonce + 1 }));
      },
      openBotInDevelop: (botId) => {
        // §107: the Review-only page has no way to these (the bell is not drawn); nothing changes.
        if (isReviewOnly()) return;
        // Bots are not offered from outside (§98).
        if (isRemoteMode()) return;
        if (handedOver(get().fixedMode, 'develop', 'openBotInDevelop', [botId])) return;
        set((state) => ({ ...enterMode('develop', state), developBotId: botId, developStandaloneId: null, developSessionId: null, developChatId: null, developCreating: null, developOpenNonce: state.developOpenNonce + 1 }));
      },
      openStandaloneInDevelop: (chatId) => {
        if (isReviewOnly()) return;
        // Chats are not offered from outside (§94, §104).
        if (isRemoteMode()) return;
        if (handedOver(get().fixedMode, 'develop', 'openStandaloneInDevelop', [chatId])) return;
        set((state) => ({ ...enterMode('develop', state), developStandaloneId: chatId, developBotId: null, developSessionId: null, developChatId: null, developCreating: null, developOpenNonce: state.developOpenNonce + 1 }));
      },
      developPrRequest: null,
      requestDevelopFromPr: (repoId, prNumber) => {
        if (isReviewOnly()) return get().noteDevelopUnavailable();
        // It would make a worktree, which is not offered from outside (§98).
        if (isRemoteMode()) return;
        if (handedOver(get().fixedMode, 'develop', 'requestDevelopFromPr', [repoId, prNumber])) return;
        set((state) => ({
          ...enterMode('develop', state),
          developOpenNonce: state.developOpenNonce + 1,
          developPrRequest: { repoId, prNumber, nonce: state.developOpenNonce + 1 },
        }));
      },
      clearDevelopPrRequest: () => set((state) => (state.developPrRequest === null ? state : { developPrRequest: null })),
      stackMove: null,
      beginStackMove: (move) => set({ stackMove: move }),
      endStackMove: (move) => set((state) => (state.stackMove === move ? { stackMove: null } : state)),
      sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
      setSidebarWidth: (width) => set({ sidebarWidth: clampSidebarWidth(width) }),

      helpOpen: false,
      setHelpOpen: (open) => set({ helpOpen: open }),
      remoteAccessOpen: false,
      setRemoteAccessOpen: (open) => set({ remoteAccessOpen: open }),
      pushSheetOpen: false,
      setPushSheetOpen: (open) => set({ pushSheetOpen: open }),
      requestedPrUrl: null,
      setRequestedPrUrl: (url) => set({ requestedPrUrl: url }),

      reviewOpen: false,
      setReviewOpen: (open) => set({ reviewOpen: open }),
      mergeSessionId: null,
      setMergeSessionId: (id) => set({ mergeSessionId: id }),
      mergeRunningFor: null,
      setMergeRunningFor: (id) => set({ mergeRunningFor: id }),
      prActionRequest: null,
      setPrActionRequest: (request) => set({ prActionRequest: request }),
      viewedPatternsDialog: null,
      setViewedPatternsDialog: (state) => set({ viewedPatternsDialog: state }),

      reviewRequestsOpen: false,
      setReviewRequestsOpen: (open) => set({ reviewRequestsOpen: open }),

      settingsOpen: false,
      setSettingsOpen: (open) => set({ settingsOpen: open }),

      setupOpen: false,
      setSetupOpen: (open) => set({ setupOpen: open }),

      cliErrors: [],
      addCliErrors: (errors) =>
        set((state) =>
          errors.length === 0 ? state : { cliErrors: [...state.cliErrors, ...errors].slice(-CLI_ERRORS_MAX) },
        ),
      clearCliErrors: () => set({ cliErrors: [] }),
      openingModes: [],
      setOpeningModes: (openingModes) => set({ openingModes }),
      updaterState: null,
      setUpdaterState: (updaterState) => set({ updaterState }),

      whatsNewOpen: false,
      setWhatsNewOpen: (open) => set({ whatsNewOpen: open }),

      dismissedLspLanguages: loadDismissedLspLanguages(),
      dismissLspLanguage: (id) =>
        set((prev) => ({ dismissedLspLanguages: addDismissedLspLanguage(storedOr(prev.dismissedLspLanguages, loadDismissedLspLanguages, DISMISSED_LSP_LANGUAGES_KEY), id) })),

      lspInstall: {},
      // `undefined` removes the entry (back to idle) rather than leaving a
      // stale `{ status: ... }` around — used by "Cancel" (confirm ->
      // idle) and by the popover/row's own auto-dismiss once a success
      // fades out (`LSP_INSTALL_SUCCESS_FADE_MS`). Rebuilt from `prev`
      // (not a fresh empty object) for the same "don't lose a sibling
      // language's own in-flight state" reason `lib/lspDismissed.ts`'s
      // `addDismissedLspLanguage` already documents for its own map.
      setLspInstallState: (langId, state) =>
        set((prev) => {
          const next = { ...prev.lspInstall };
          if (state === undefined) {
            delete next[langId];
          } else {
            next[langId] = state;
          }
          return { lspInstall: next };
        }),

      lspUpdateLater: {},
      laterLspUpdate: (langId, version) => set((prev) => ({ lspUpdateLater: { ...prev.lspUpdateLater, [langId]: version } })),

      recheckingLanguages: {},
      // Rebuilt from `prev` like `setLspInstallState`; a count that reaches
      // 0 is deleted so the map only ever lists languages still checking.
      beginLanguageRecheck: (langIds) =>
        set((prev) => {
          const next = { ...prev.recheckingLanguages };
          for (const id of langIds) next[id] = (next[id] ?? 0) + 1;
          return { recheckingLanguages: next };
        }),
      endLanguageRecheck: (langIds) =>
        set((prev) => {
          const next = { ...prev.recheckingLanguages };
          for (const id of langIds) {
            const left = (next[id] ?? 0) - 1;
            if (left > 0) next[id] = left;
            else delete next[id];
          }
          return { recheckingLanguages: next };
        }),

      lspTrust: {},
      // Same "rebuild from `prev`, `undefined` deletes" shape as
      // `setLspInstallState` above.
      setLspTrustState: (sessionId, state) =>
        set((prev) => {
          const next = { ...prev.lspTrust };
          if (state === undefined) {
            delete next[sessionId];
          } else {
            next[sessionId] = state;
          }
          return { lspTrust: next };
        }),

      lspTrustKeptOff: loadKeptOffTrustSessions(),
      keepOffLspTrust: (sessionId) =>
        set((prev) => ({ lspTrustKeptOff: addKeptOffTrustSession(storedOr(prev.lspTrustKeptOff, loadKeptOffTrustSessions, KEPT_OFF_TRUST_SESSIONS_KEY), sessionId) })),
      clearLspTrustKeptOff: (sessionId) =>
        set((prev) => ({ lspTrustKeptOff: removeKeptOffTrustSession(storedOr(prev.lspTrustKeptOff, loadKeptOffTrustSessions, KEPT_OFF_TRUST_SESSIONS_KEY), sessionId) })),

      lspTrustOpenRequest: null,
      requestLspTrustPopover: (sessionId) =>
        set((prev) => ({
          // Only touch the set (and `localStorage`) when there is a Keep off to undo.
          ...(prev.lspTrustKeptOff.has(sessionId)
            ? { lspTrustKeptOff: removeKeptOffTrustSession(storedOr(prev.lspTrustKeptOff, loadKeptOffTrustSessions, KEPT_OFF_TRUST_SESSIONS_KEY), sessionId) }
            : {}),
          lspTrustOpenRequest: { sessionId },
        })),
      clearLspTrustOpenRequest: () => set({ lspTrustOpenRequest: null }),

      collapsedRepos: loadRepoIdSet(COLLAPSED_REPOS_KEY),
      setRepoCollapsed: (repoId, collapsed) =>
        set((prev) => {
          const next = withStoredRepoCollapsed(prev.collapsedRepos, COLLAPSED_REPOS_KEY, repoId, collapsed);
          return next === prev.collapsedRepos ? prev : { collapsedRepos: next };
        }),
      developCollapsedRepos: loadRepoIdSet(DEVELOP_COLLAPSED_REPOS_KEY),
      setDevelopRepoCollapsed: (repoId, collapsed) =>
        set((prev) => {
          const next = withStoredRepoCollapsed(prev.developCollapsedRepos, DEVELOP_COLLAPSED_REPOS_KEY, repoId, collapsed);
          return next === prev.developCollapsedRepos ? prev : { developCollapsedRepos: next };
        }),
      developCollapsedSections: loadCollapsedSections(),
      setDevelopSectionCollapsed: (section, collapsed) =>
        set((prev) => {
          const next = withStoredSectionCollapsed(prev.developCollapsedSections, section, collapsed);
          return next === prev.developCollapsedSections ? prev : { developCollapsedSections: next };
        }),

      partySnakePlaying: false,
      setPartySnakePlaying: (playing) => set({ partySnakePlaying: playing }),
      partySnake: null,
      playPartySnake: (event) =>
        set((prev) => ({ partySnake: { event, playId: (prev.partySnake?.playId ?? 0) + 1 } })),
      clearPartySnake: () => set({ partySnake: null }),
      approveCloseCandidate: null,
      setApproveCloseCandidate: (id) => set({ approveCloseCandidate: id }),
      approveCloseOpenFor: null,
      setApproveCloseOpenFor: (id) => set({ approveCloseOpenFor: id }),
      commentDraft: null,
      followUpDrafts: {},
      cardTabs: {},
      setCardTab: (key, tab, place) =>
        set((state) => ({ cardTabs: { ...state.cardTabs, [key]: { tab, seq: nextCardTabSeq++, ...(place !== undefined ? { place } : {}) } } })),
      // A head change drops the choices (the line numbers moved), but an open new line draft keeps its place's tab:
      // its editor would be hidden otherwise.
      clearCardTabs: () =>
        set((state) => {
          const next = state.commentDraft ? withDraftTab({}, state.commentDraft) : {};
          return Object.keys(state.cardTabs).length === 0 && Object.keys(next).length === 0 ? {} : { cardTabs: next };
        }),
      setFollowUpDraft: (threadId, text) =>
        set((state) => {
          if (text === '') {
            if (!(threadId in state.followUpDrafts)) return {};
            const { [threadId]: _dropped, ...rest } = state.followUpDrafts;
            return { followUpDrafts: rest };
          }
          return { followUpDrafts: { ...state.followUpDrafts, [threadId]: text } };
        }),
      openCommentDraft: (path, side, line, opts) =>
        set((state) => {
          const requestedCommentId = opts?.commentId ?? null;
          const current = state.commentDraft;
          if (current) {
            const sameTarget =
              requestedCommentId !== null
                ? current.commentId === requestedCommentId
                : current.commentId === null &&
                  current.replyToThreadId === null &&
                  current.subject === 'line' &&
                  current.path === path &&
                  current.side === side &&
                  current.line === line &&
                  current.noteSurface === opts?.noteSurface &&
                  // A left side is of the range's base: another range is another line.
                  (side !== 'left' || current.noteRange === opts?.noteRange);
            // Keep whatever's already open — text included — and just
            // refocus it: either the reader clicked the very same "+"/Edit
            // again, or there's unsaved text at a DIFFERENT target that a
            // stray click must not discard. See this action's own doc.
            // A draft of the other kind (a note's in Review, a comment's in the Develop changes: the diff the reader is on cannot show it) does not hold the
            // "+" back: only text the reader can see is kept (§103 「メモ」). A reply or an edit from the Conversation panel is always kept, and an open from there
            // (an Edit in the Conversation panel) never replaces one.
            const hidden = (current.origin ?? 'diff') === 'diff' && (opts?.origin ?? 'diff') === 'diff' && (current.subject === 'line' && current.noteSurface !== undefined) !== (opts?.noteSurface !== undefined);
            if (sameTarget || (current.text.trim().length > 0 && !hidden)) {
              // The same end line pressed from another place (the diff <-> a card) with a range: the draft moves and takes the range, its
              // text kept. A plain "+" (no start line), and a press in the same place, are as they were.
              const remade =
                sameTarget && requestedCommentId === null && current.replyToThreadId === null && opts?.startLine !== undefined && opts.startLine < line && !sameCardRef(current.card, opts.card);
              return keepDraft(state, current, opts?.origin ?? 'diff', sameTarget, opts?.card, remade ? { startLine: opts!.startLine! } : undefined);
            }
          }
          const opened: CommentDraft = {
            origin: opts?.origin ?? 'diff',
              ...(opts?.card ? { card: opts.card } : {}),
              subject: 'line',
              path,
              side,
              line,
              text: opts?.text ?? '',
              commentId: requestedCommentId,
              editThreadId: requestedCommentId !== null ? (opts?.editThreadId ?? null) : null,
              startLine: opts?.startLine !== undefined && opts.startLine < line ? opts.startLine : null,
              replyToThreadId: null,
              refreshedSinceOpened: false,
              mode: opts?.mode ?? 'comment',
              ...(opts?.noteSurface !== undefined ? { noteSurface: opts.noteSurface } : {}),
              ...(opts?.noteSurface === 'diff' && opts.noteRange !== undefined ? { noteRange: opts.noteRange } : {}),
              ...(opts?.fromQuestionThreadId !== undefined && requestedCommentId === null
                ? { fromQuestionThreadId: opts.fromQuestionThreadId }
                : {}),
              sessionId: state.selectedSessionId,
              openedNonce: nextCommentDraftOpenedNonce++,
          };
          return { commentDraft: opened, cardTabs: withDraftTab(state.cardTabs, opened) };
        }),
      openFileCommentDraft: (path, opts) =>
        set((state) => {
          const requestedCommentId = opts?.commentId ?? null;
          const current = state.commentDraft;
          if (current) {
            const sameTarget =
              requestedCommentId !== null
                ? current.commentId === requestedCommentId
                : current.commentId === null &&
                  current.replyToThreadId === null &&
                  current.subject === 'file' &&
                  current.path === path;
            if (sameTarget || current.text.trim().length > 0) {
              return keepDraft(state, current, opts?.origin ?? 'diff', sameTarget);
            }
          }
          return {
            commentDraft: {
              origin: opts?.origin ?? 'diff',
              subject: 'file',
              path,
              side: null,
              line: null,
              text: opts?.text ?? '',
              commentId: requestedCommentId,
              editThreadId: requestedCommentId !== null ? (opts?.editThreadId ?? null) : null,
              startLine: null,
              replyToThreadId: null,
              refreshedSinceOpened: false,
              mode: 'comment',
              sessionId: state.selectedSessionId,
              openedNonce: nextCommentDraftOpenedNonce++,
            },
          };
        }),
      openFileReplyDraft: (threadId, path, origin = 'diff') =>
        set((state) => {
          const current = state.commentDraft;
          if (current) {
            const sameTarget = current.replyToThreadId === threadId;
            if (sameTarget || current.text.trim().length > 0) {
              return keepDraft(state, current, origin, sameTarget);
            }
          }
          return {
            commentDraft: {
              origin,
              subject: 'file',
              path,
              side: null,
              line: null,
              text: '',
              commentId: null,
              editThreadId: null,
              startLine: null,
              replyToThreadId: threadId,
              refreshedSinceOpened: false,
              mode: 'comment',
              sessionId: state.selectedSessionId,
              openedNonce: nextCommentDraftOpenedNonce++,
            },
          };
        }),
      setCommentDraftMode: (mode) =>
        set((state) => {
          if (!state.commentDraft || state.commentDraft.mode === mode) return {};
          const commentDraft = { ...state.commentDraft, mode, openedNonce: nextCommentDraftOpenedNonce++ };
          return { commentDraft, cardTabs: withDraftTab(state.cardTabs, commentDraft) };
        }),
      openReplyDraft: (threadId, path, side, line, origin = 'diff', card) =>
        set((state) => {
          const current = state.commentDraft;
          if (current) {
            const sameTarget = current.replyToThreadId === threadId;
            // Same "keep unsaved text, just refocus" rule as
            // `openCommentDraft` — see that action's own doc.
            if (sameTarget || current.text.trim().length > 0) {
              return keepDraft(state, current, origin, sameTarget, card);
            }
          }
          return {
            commentDraft: {
              origin,
              ...(card ? { card } : {}),
              subject: 'line',
              path,
              side,
              line,
              text: '',
              commentId: null,
              editThreadId: null,
              startLine: null,
              replyToThreadId: threadId,
              refreshedSinceOpened: false,
              mode: 'comment',
              sessionId: state.selectedSessionId,
              openedNonce: nextCommentDraftOpenedNonce++,
            },
          };
        }),
      setCommentDraftText: (text) =>
        set((state) => (state.commentDraft ? { commentDraft: { ...state.commentDraft, text } } : {})),
      setCommentDraftSubmitError: (error) =>
        set((state) => {
          const d = state.commentDraft;
          if (!d || (error === null && d.submitError === undefined)) return {};
          const { submitError: _old, ...rest } = d;
          return { commentDraft: (error === null ? rest : { ...rest, submitError: error }) as CommentDraft };
        }),
      setCommentDraftRange: ({ start, end }) =>
        set((state) => {
          const current = state.commentDraft;
          if (!current || current.subject === 'file') return {};
          const startLine = start >= end ? null : start;
          // Nothing moved (a drag that landed on the same range): leave it be.
          if (current.line === end && current.startLine === startLine) return {};
          // Re-making the range refocuses the editor, same as
          // `openCommentDraft` does.
          const moved = { ...current, line: end, startLine, openedNonce: nextCommentDraftOpenedNonce++ };
          return { commentDraft: moved, cardTabs: withDraftTab(state.cardTabs, moved) };
        }),
      closeCommentDraft: () => set({ commentDraft: null }),
      closeCommentDraftWhere: (match) =>
        set((state) => {
          const found = locateCommentDraft(state, match);
          return found ? draftAtPlacePatch(state, found.place, null) : {};
        }),
      setCommentDraftSubmitErrorWhere: (match, error) =>
        set((state) => {
          const found = locateCommentDraft(state, match);
          if (!found || (error === null && found.draft.submitError === undefined)) return {};
          const { submitError: _old, ...rest } = found.draft;
          return draftAtPlacePatch(state, found.place, (error === null ? rest : { ...rest, submitError: error }) as CommentDraft);
        }),
      rehomeCommentDraft: (target, home) =>
        set((state) => {
          const d = state.commentDraft;
          if (!d || d.replyToThreadId !== target.replyToThreadId || d.commentId !== target.commentId) return {};
          if (d.path === home.path && (d.subject !== 'line' || (home.line === undefined && home.side === undefined) || (d.line === home.line && d.side === home.side))) return {};
          const moved = d.subject === 'line' ? { ...d, path: home.path, side: home.side ?? d.side, line: home.line ?? d.line } : { ...d, path: home.path };
          return { commentDraft: moved };
        }),
      refocusCommentDraft: () =>
        // Its own target again: no side moves and no panel opens.
        set((state) => (state.commentDraft ? keepDraft(state, state.commentDraft, state.commentDraft.origin ?? 'diff', true, state.commentDraft.card) : state)),
      lineSelection: null,
      noteFileSelection: null,
      setNoteFileSelection: (selection) => set((state) => (selection === null && state.noteFileSelection === null ? state : { noteFileSelection: selection })),
      developNoteSend: null,
      developNoteSendFailed: {},
      developNoteReceivers: {},
      registerDevelopNoteReceiver: (sessionId) => {
        set((state) => ({ developNoteReceivers: { ...state.developNoteReceivers, [sessionId]: (state.developNoteReceivers[sessionId] ?? 0) + 1 } }));
        return () =>
          set((state) => {
            const { [sessionId]: count = 0, ...rest } = state.developNoteReceivers;
            return { developNoteReceivers: count > 1 ? { ...rest, [sessionId]: count - 1 } : rest };
          });
      },
      requestDevelopNoteSend: (request) => {
        let accepted: number | null = null;
        set((state) => {
          const { [request.sessionId]: _before, ...others } = state.developNoteSendFailed;
          // No chat of the worktree is open to take it: refused at once, not after a wait.
          if ((state.developNoteReceivers[request.sessionId] ?? 0) === 0) return { developNoteSendFailed: { ...others, [request.sessionId]: 'no_chat' as const } };
          // Another worktree's request that is still waiting is overwritten: it is given back as refused, so its notes and its band are not left waiting.
          const pending = state.developNoteSend;
          const failed = pending !== null && pending.sessionId !== request.sessionId ? { ...others, [pending.sessionId]: 'no_chat' as const } : others;
          accepted = nextDevelopNoteSendNonce++;
          return { developNoteSend: { ...request, nonce: accepted }, developNoteSendFailed: failed };
        });
        return accepted;
      },
      finishDevelopNoteSend: (nonce, failure) =>
        set((state) => {
          const request = state.developNoteSend;
          if (request === null || request.nonce !== nonce) return state;
          if (failure !== null) return { developNoteSend: null, developNoteSendFailed: { ...state.developNoteSendFailed, [request.sessionId]: failure } };
          // Taken (§103 「送る」): the centre goes to the chat that took it, unless the reader has moved to another worktree meanwhile.
          return { developNoteSend: null, ...(state.developDiffOpen && state.developSessionId === request.sessionId ? leaveDevelopDiffPatch(state) : {}) };
        }),
      dismissDevelopNoteSendFailed: (sessionId) =>
        set((state) => {
          if (!(sessionId in state.developNoteSendFailed)) return state;
          const { [sessionId]: _gone, ...rest } = state.developNoteSendFailed;
          return { developNoteSendFailed: rest };
        }),
      developJump: null,
      requestDevelopJump: (jump) => {
        const nonce = nextDevelopNoteSendNonce++;
        set({ developJump: { ...jump, nonce } });
      },
      clearDevelopJump: (nonce) => set((state) => (state.developJump?.nonce === nonce ? { developJump: null } : state)),
      lfsFallback: {},
      lfsRetry: {},
      forceShown: {},
      setForceShown: (path, headSha) =>
        set((state) =>
          state.forceShown[path] === headSha ? state : { forceShown: { ...state.forceShown, [path]: headSha } },
        ),
      setLfsFallback: (path, headSha) =>
        set((state) =>
          state.lfsFallback[path] === headSha ? state : { lfsFallback: { ...state.lfsFallback, [path]: headSha } },
        ),
      retryLfs: (path) =>
        set((state) => {
          const { [path]: _dropped, ...rest } = state.lfsFallback;
          return { lfsFallback: rest, lfsRetry: { ...state.lfsRetry, [path]: (state.lfsRetry[path] ?? 0) + 1 } };
        }),
      setLineSelection: (selection) => set({ lineSelection: selection }),
      // Same object back when there's nothing to clear (no subscriber wakes).
      clearLineSelection: () => set((state) => (state.lineSelection === null ? state : { lineSelection: null })),
      markCommentDraftRefreshed: () =>
        set((state) => {
          let patch: Partial<AppState> = {};
          for (const [place, d] of commentDraftPlaces(state)) {
            if (!d || d.refreshedSinceOpened || d.text.trim().length === 0) continue;
            patch = { ...patch, ...draftAtPlacePatch({ ...state, ...patch }, place, { ...d, refreshedSinceOpened: true }) };
          }
          return Object.keys(patch).length === 0 ? state : patch;
        }),
      releaseCardDraft: (card) =>
        set((state) => {
          const d = state.commentDraft;
          if (!d?.card || d.card.hostPath !== card.hostPath || d.card.originRow !== card.originRow || d.card.depth !== card.depth) return {};
          return draftPatch(state, releasedCardDraft(d));
        }),
      moveCardDraft: (card) =>
        set((state) => {
          const d = state.commentDraft;
          if (!d) return {};
          // Only the place changes: the target, the mode, the range and what the draft came from stay (a question's memo).
          const { card: _old, releasedFromCard: _released, ...rest } = d;
          const moved = { ...rest, origin: 'diff', ...(card ? { card } : {}), openedNonce: nextCommentDraftOpenedNonce++ } as CommentDraft;
          return { commentDraft: moved, cardTabs: withDraftTab(state.cardTabs, moved) };
        }),
      settleCardDraftForRows: (hostPath, version) =>
        set((state) => {
          const d = state.commentDraft;
          const patch: { commentDraft?: CommentDraft | null; cardTabs?: Record<string, CardTabChoice>; lineSelection?: LineSelection | null } =
            d?.card && d.card.hostPath === hostPath ? draftPatch(state, settleCardDraft(d, state.peeksByPath, { hostPath, version })) : {};
          const sel = state.lineSelection;
          if (sel?.card && sel.card.hostPath === hostPath) {
            const settled = settleCardSelection(sel, state.peeksByPath, { hostPath, version });
            if (settled !== sel) patch.lineSelection = settled;
          }
          return patch;
        }),
      releaseCardSelection: (card) =>
        set((state) => {
          const sel = state.lineSelection;
          if (!sel?.card || sel.card.hostPath !== card.hostPath || sel.card.originRow !== card.originRow || sel.card.depth !== card.depth) return {};
          return { lineSelection: null };
        }),

      hideComments: false,
      setHideComments: (on) => set({ hideComments: on }),

      threadFolds: new Map(),
      setThreadFolded: (threadId, folded) =>
        set((state) => {
          const next = new Map(state.threadFolds);
          next.set(threadId, folded);
          return { threadFolds: next };
        }),

      conversationThreadFolds: new Map(),
      setConversationThreadFolded: (threadId, folded) =>
        set((state) => {
          const next = new Map(state.conversationThreadFolds);
          next.set(threadId, folded);
          return { conversationThreadFolds: next };
        }),

      tailFolds: new Map(),
      setTailFolded: (path, collapsed) =>
        set((state) => {
          const next = new Map(state.tailFolds);
          next.set(path, collapsed);
          return { tailFolds: next };
        }),

      outdatedOpen: new Map(),
      setOutdatedOpen: (path, open) =>
        set((state) => {
          const next = new Map(state.outdatedOpen);
          next.set(path, open);
          return { outdatedOpen: next };
        }),

      threadsFilter: null,
      setThreadsFilter: (filter) => set({ threadsFilter: filter }),
      filesFilter: '',
      setFilesFilter: (text) => set({ filesFilter: text }),
      filesFilterFocus: null,
      requestFilesFilterFocus: () =>
        set((s) => ({
          // The Develop screen's right panel is its own saved state (§68); the Review sidebar's is `sidebarPanel`.
          ...(s.appMode === 'develop'
            ? { developPanel: 'files' as const, developLastPanel: 'files' as const }
            : { sidebarPanel: 'files' as const, sidebarLastPanel: 'files' as const }),
          filesFilterFocus: { nonce: nextFilesFilterFocusNonce++ },
        })),
      consumeFilesFilterFocus: (nonce) => set((state) => (state.filesFilterFocus?.nonce === nonce ? { filesFilterFocus: null } : {})),
      threadItemFocus: null,
      requestThreadItemFocus: (threadId) => set({ threadItemFocus: { threadId, nonce: nextThreadItemFocusNonce++ } }),
      consumeThreadItemFocus: (nonce) => set((state) => (state.threadItemFocus?.nonce === nonce ? { threadItemFocus: null } : {})),
      threadsPanelOpen: new Set(),
      setThreadPanelOpen: (threadId, open) =>
        set((state) => {
          if (state.threadsPanelOpen.has(threadId) === open) return {};
          const next = new Set(state.threadsPanelOpen);
          if (open) next.add(threadId);
          else next.delete(threadId);
          return { threadsPanelOpen: next };
        }),
      lastThreadId: null,
      setLastThreadId: (id) => set({ lastThreadId: id }),

      storybookPanelPath: null,
      storybookPanelOpenedFromPath: null,
      setStorybookPanelPath: (path, openedFromPath = null) =>
        set({
          storybookPanelPath: path,
          storybookPanelOpenedFromPath: path === null ? null : openedFromPath,
        }),

      storybookPanelHeight: DEFAULT_STORYBOOK_PANEL_HEIGHT,
      setStorybookPanelHeight: (height) => set({ storybookPanelHeight: clampStorybookPanelHeight(height) }),

      terminalOpen: false,
      // Closing drops a new tab that was asked for but not served.
      setTerminalOpen: (open) => set(open ? { terminalOpen: true } : { terminalOpen: false, terminalNewTabPending: null, terminalNewTabInput: null }),
      terminalNewTabPending: null,
      terminalNewTabInput: null,
      terminalFirstInputDrops: 0,
      noteFirstInputDropped: () => set((s) => ({ terminalFirstInputDrops: s.terminalFirstInputDrops + 1 })),
      setTerminalNewTabPending: (pending, input) =>
        set({ terminalNewTabPending: pending, terminalNewTabInput: pending === null ? null : (input ?? null) }),
      terminalHeight: DEFAULT_TERMINAL_HEIGHT,
      setTerminalHeight: (height) => set({ terminalHeight: clampTerminalHeight(height) }),
      developTerminalOpen: false,
      setDevelopTerminalOpen: (open) =>
        set(open ? { developTerminalOpen: true } : { developTerminalOpen: false, terminalNewTabPending: null, terminalNewTabInput: null }),
      developTerminalHeight: DEFAULT_TERMINAL_HEIGHT,
      setDevelopTerminalHeight: (height) => set({ developTerminalHeight: clampTerminalHeight(height) }),
      developTerminalSession: null,
      setDevelopTerminalSession: (sessionId) => set({ developTerminalSession: sessionId }),
      developDialogOpen: false,
      setDevelopDialogOpen: (open) => set({ developDialogOpen: open }),

      sinceViewedVsBase: new Set(),
      sinceViewedToggleSeq: 0,
      setSinceViewedVsBase: (path, key, vsBase) =>
        set((state) => {
          const unitKey = sinceViewedUnitKey(path, key);
          const already = state.sinceViewedVsBase.has(unitKey);
          if (already === vsBase) return {};
          const next = new Set(state.sinceViewedVsBase);
          if (vsBase) next.add(unitKey);
          else next.delete(unitKey);
          return { sinceViewedVsBase: next, sinceViewedToggleSeq: state.sinceViewedToggleSeq + 1 };
        }),
      setAllSinceViewedVsBase: (units, vsBase) =>
        set((state) => {
          // Review p1: a no-op `s` (every unit already at `vsBase`) must
          // change neither the Set's identity nor the seq — bail out before
          // allocating `next` at all rather than allocating an
          // element-for-element-identical Set, which would still be a NEW
          // object other code keying off `sinceViewedVsBase`'s own identity
          // (this store's `persist` middleware aside) could mistake for a
          // real change.
          if (units.every((u) => state.sinceViewedVsBase.has(sinceViewedUnitKey(u.path, u.key)) === vsBase)) {
            return {};
          }
          const next = new Set(state.sinceViewedVsBase);
          for (const u of units) {
            const unitKey = sinceViewedUnitKey(u.path, u.key);
            if (vsBase) next.add(unitKey);
            else next.delete(unitKey);
          }
          return { sinceViewedVsBase: next, sinceViewedToggleSeq: state.sinceViewedToggleSeq + 1 };
        }),
      clearSinceViewedVsBase: (path, key) =>
        set((state) => {
          if (key !== undefined) {
            const unitKey = sinceViewedUnitKey(path, key);
            if (!state.sinceViewedVsBase.has(unitKey)) return {};
            const next = new Set(state.sinceViewedVsBase);
            next.delete(unitKey);
            return { sinceViewedVsBase: next };
          }
          const prefix = `${path}\u0000`;
          let changed = false;
          const next = new Set(state.sinceViewedVsBase);
          for (const k of next) {
            if (k.startsWith(prefix)) {
              next.delete(k);
              changed = true;
            }
          }
          return changed ? { sinceViewedVsBase: next } : {};
        }),
      pruneSinceViewedVsBase: (files) =>
        set((state) => {
          if (state.sinceViewedVsBase.size === 0) return state;
          // The one rule for "a live unit" (`lib/decls.ts`'s `sinceViewedUnitsIn`, also what the `s` key uses).
          const live = new Set(sinceViewedUnitsIn(files).map((u) => sinceViewedUnitKey(u.path, u.key)));
          let next: Set<string> | null = null;
          for (const k of state.sinceViewedVsBase) {
            if (live.has(k)) continue;
            next ??= new Set(state.sinceViewedVsBase);
            next.delete(k);
          }
          return next ? { sinceViewedVsBase: next } : state;
        }),

      declFolds: new Map(),
      setDeclFolds: (path, updater) =>
        set((state) => {
          const prev = state.declFolds.get(path) ?? EMPTY_DECL_FOLDS;
          const next = new Map(state.declFolds);
          next.set(path, updater(prev));
          return { declFolds: next };
        }),
      clearDeclFolds: (path) =>
        set((state) => {
          if (!state.declFolds.has(path)) return {};
          const next = new Map(state.declFolds);
          next.delete(path);
          return { declFolds: next };
        }),
      collapseFileFolds: (path, folds) =>
        set((state) => {
          const declFolds = new Map(state.declFolds);
          declFolds.set(path, folds);
          const out: Partial<AppState> = { declFolds };
          if (state.gapExpanded.has(path)) {
            const gapExpanded = new Map(state.gapExpanded);
            gapExpanded.delete(path);
            out.gapExpanded = gapExpanded;
          }
          if (state.renderedExpandedRows.has(path)) {
            const renderedExpandedRows = new Map(state.renderedExpandedRows);
            renderedExpandedRows.delete(path);
            out.renderedExpandedRows = renderedExpandedRows;
          }
          return out;
        }),
      resetFileFolds: (path) =>
        set((state) => {
          const out: Partial<AppState> = {};
          if (state.declFolds.has(path)) {
            const declFolds = new Map(state.declFolds);
            declFolds.delete(path);
            out.declFolds = declFolds;
          }
          if (state.gapExpanded.has(path)) {
            const gapExpanded = new Map(state.gapExpanded);
            gapExpanded.delete(path);
            out.gapExpanded = gapExpanded;
          }
          if (state.renderedExpandedRows.has(path)) {
            const renderedExpandedRows = new Map(state.renderedExpandedRows);
            renderedExpandedRows.delete(path);
            out.renderedExpandedRows = renderedExpandedRows;
          }
          return out;
        }),
      pendingDeclExpand: new Set(),
      requestDeclExpand: (path) => {
        if (get().pendingDeclExpand.has(path)) return;
        set((state) => ({ pendingDeclExpand: new Set(state.pendingDeclExpand).add(path) }));
      },
      cancelDeclExpand: (path) => {
        if (!get().pendingDeclExpand.has(path)) return;
        set((state) => {
          const next = new Set(state.pendingDeclExpand);
          next.delete(path);
          return { pendingDeclExpand: next };
        });
      },
      consumeDeclExpand: (path) => {
        if (!get().pendingDeclExpand.has(path)) return false;
        set((state) => {
          const next = new Set(state.pendingDeclExpand);
          next.delete(path);
          return { pendingDeclExpand: next };
        });
        return true;
      },

      gapExpanded: new Map(),
      setGapExpanded: (path, version, updater) =>
        set((state) => {
          const existing = state.gapExpanded.get(path);
          const prev = existing && existing.version === version ? existing.ranges : EMPTY_RANGES;
          const next = new Map(state.gapExpanded);
          next.set(path, { version, ranges: updater(prev) });
          return { gapExpanded: next };
        }),

      renderedExpandedRows: new Map(),
      setRenderedExpandedRows: (path, version, updater) =>
        set((state) => {
          const existing = state.renderedExpandedRows.get(path);
          const prev = existing && existing.version === version ? existing.rows : EMPTY_EXPANDED_ROWS;
          const next = new Map(state.renderedExpandedRows);
          next.set(path, { version, rows: updater(prev) });
          return { renderedExpandedRows: next };
        }),

      renderedOpenPopover: new Map(),
      setRenderedOpenPopover: (path, version, key) =>
        set((state) => {
          const next = new Map(state.renderedOpenPopover);
          if (key === null) {
            if (!next.has(path)) return {};
            next.delete(path);
          } else {
            next.set(path, { version, key });
          }
          return { renderedOpenPopover: next };
        }),

      peeksByPath: new Map(),
      setPeeksForPath: (path, version, updater) =>
        set((state) => {
          const prev = versionedPeeks(state.peeksByPath.get(path), version);
          const next = new Map(state.peeksByPath);
          next.set(path, { version, chains: updater(prev) });
          return { peeksByPath: next, ...settledDraftPatch(state, next) };
        }),
      clearPeeksForPath: (path) =>
        set((state) => {
          if (!state.peeksByPath.has(path)) return {};
          const next = new Map(state.peeksByPath);
          next.delete(path);
          return { peeksByPath: next, ...settledDraftPatch(state, next) };
        }),

      sidebarPanel: DEFAULT_SIDEBAR_PANEL,
      sidebarLastPanel: DEFAULT_SIDEBAR_PANEL,
      openSidebarPanel: (panel) => set({ sidebarPanel: panel, sidebarLastPanel: panel }),
      closeSidebar: () => set({ sidebarPanel: null }),
      toggleSidebarPanel: (panel, shown) =>
        set(() => (shown === panel ? { sidebarPanel: null } : { sidebarPanel: panel, sidebarLastPanel: panel })),
      windowWidth: typeof window === 'undefined' ? DEFAULT_WINDOW_WIDTH : window.innerWidth,
      setWindowWidth: (width) => {
        if (get().windowWidth !== width) set({ windowWidth: width });
      },
      narrowListOpen: false,
      narrowListTab: 'files',
      setNarrowListOpen: (open) => set((s) => (s.narrowListOpen === open ? s : { narrowListOpen: open })),
      setNarrowListTab: (tab) => set((s) => (s.narrowListTab === tab ? s : { narrowListTab: tab })),
      developNarrowView: 'list',
      setDevelopNarrowView: (view) => set((s) => (s.developNarrowView === view ? s : { developNarrowView: view })),
      developNarrowMenuOpen: false,
      setDevelopNarrowMenuOpen: (open) => set((s) => (s.developNarrowMenuOpen === open ? s : { developNarrowMenuOpen: open })),
      columnDragCanDock: null,
      columnDragShownLayout: null,
      beginColumnDrag: () =>
        set((s) => ({ columnDragCanDock: canDockNow(s), columnDragShownLayout: shownLayoutNow(s) })),
      endColumnDrag: () => set({ columnDragCanDock: null, columnDragShownLayout: null }),
      toggleSidebar: () =>
        set((s) => (s.sidebarPanel !== null ? { sidebarPanel: null } : { sidebarPanel: s.sidebarLastPanel })),

      toasts: [],
      pushToast: (text, tone = 'info') =>
        set((state) => ({
          toasts: addToast(state.toasts, { id: nextToastId++, text, tone }),
        })),
      noteDevelopUnavailable: () => {
        // The key, not the text: this runs before `GET /api/language` has answered (`language` is `en` until then); the toast is translated when drawn.
        const textKey = 'reviewOnly.developUnavailable';
        if (get().toasts.some((t) => t.textKey === textKey)) return;
        set((state) => ({ toasts: addToast(state.toasts, { id: nextToastId++, text: translator(state.language)(textKey), tone: 'info', textKey }) }));
      },
      noteReviewKeptOpen: () => {
        const textKey = 'reviewOnly.keptOpenForDraft';
        if (get().toasts.some((t) => t.textKey === textKey)) return;
        set((state) => ({ toasts: addToast(state.toasts, { id: nextToastId++, text: translator(state.language)(textKey), tone: 'info', textKey }) }));
      },
      dismissToast: (id) =>
        set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) })),

      polledAt: {},
      notePolled: (sessionId, at) =>
        set((state) => {
          const kept = newerPolledAt(state.polledAt[sessionId] ?? null, at);
          return kept === (state.polledAt[sessionId] ?? null) ? state : { polledAt: { ...state.polledAt, [sessionId]: at } };
        }),
      forgetPolled: (sessionId) =>
        set((state) => {
          if (!(sessionId in state.polledAt)) return state;
          const { [sessionId]: _dropped, ...rest } = state.polledAt;
          return { polledAt: rest };
        }),
      suggestionRunUnseen: {},
      markSuggestionRunUnseen: (sessionId, run) =>
        set((state) => ({ suggestionRunUnseen: { ...state.suggestionRunUnseen, [sessionId]: run } })),
      suggestionRunSeenRunning: {},
      markSuggestionRunSeenRunning: (sessionId, runId) =>
        set((state) =>
          state.suggestionRunSeenRunning[sessionId] === runId
            ? state
            : { suggestionRunSeenRunning: { ...state.suggestionRunSeenRunning, [sessionId]: runId } },
        ),
      pruneSuggestionRunSeenRunning: (latest) =>
        set((state) => {
          const entries = Object.entries(state.suggestionRunSeenRunning);
          const kept = entries.filter(([k, runId]) => {
            const run = latest.get(Number(k));
            if (run === undefined) return false;
            return run === null || run.id < runId || (run.id === runId && run.status === 'running');
          });
          return kept.length === entries.length ? state : { suggestionRunSeenRunning: Object.fromEntries(kept) };
        }),
      clearSuggestionRunUnseen: (sessionId) =>
        set((state) => {
          if (!(sessionId in state.suggestionRunUnseen)) return state;
          return {
            suggestionRunUnseen: Object.fromEntries(
              Object.entries(state.suggestionRunUnseen).filter(([k]) => Number(k) !== sessionId),
            ),
          };
        }),
      pruneSuggestionRunUnseen: (liveIds) =>
        set((state) => {
          const entries = Object.entries(state.suggestionRunUnseen);
          const kept = entries.filter(([k]) => liveIds.has(Number(k)));
          return kept.length === entries.length ? state : { suggestionRunUnseen: Object.fromEntries(kept) };
        }),
    }),
    {
      name: 'serpiff-ui-state',
      partialize: partializeAppState,
      merge: (persisted, current) => mergeAppStateKeepingMode(persisted, current),
      storage: makeDiffStorage(),
      // `rendered`'s own doc comment: version 0 (every build before #37
      // stage b) persisted `false` for everyone as a temporary measure, not
      // a real user choice — bump to 1 and promote a stored `false` to
      // `true` exactly once, so a returning reader picks up the new
      // default instead of being stuck on the old one forever just because
      // their browser already had SOMETHING saved.
      //
      // Versions 2-5 and 7-9 only reshaped `sidebarWeights` (the scalar
      // `sidebarSplit` became the record, then each new panel joined it);
      // Issue #988 removed the weights, so those steps went with them.
      // Version 6 (Issue #493): `pdDiffColors: boolean` became `diffPalette`
      // (`'default' | 'pd' | 'tritan'`); a stored `true` becomes `'pd'`.
      // Version 10 (Issue #988): the collapsed flags, `sidebarWeights` and
      // `rightPanelOpen` became `sidebarPanel` / `rightPanelTab` (and their
      // `…Last…` values) — see `migrateAppState`.
      // Version 11 (Issue #1093, docs/design.md §59): `appMode`, `developSessionId` and
      // `developListWidth` were added. Nothing to convert: a store without them gets the
      // defaults (`review`, none, 260) from `mergeAppState`.
      // Version 12 (Issue #1110, docs/design.md §59 「ターミナル」): `developTerminalHeight` was added.
      // Nothing to convert: a store without it gets the default (300) from `mergeAppState`.
      // Version 13 (Issue #1123, docs/design.md §59 「1 つのワークツリーで複数のセッション」): `developChatId`
      // was added. A store without it gets `null` from `mergeAppState` (`migrateAppState` passes it
      // through): the worktree's first chat is opened, and then remembered.
      // Version 14 (Issue #1167, docs/design.md §68): `developPanel`, `developLastPanel` and
      // `developPanelWidth` were added. Nothing to convert: a store without them gets the defaults
      // (closed, Details, 360) from `mergeAppState`.
      // Version 15 (Issue #1347, docs/design.md §76): `developBotId` was added. Nothing to convert: a store without it gets
      // `null` from `mergeAppState` (and a stored bot next to a worktree is dropped there: the two are never set together).
      // Version 16 (docs/design.md §27, §59): `terminalOpen` and `developTerminalOpen` were added. Nothing to convert: a
      // store without them gets `false` (closed) from `mergeAppState`.
      // Version 17 (Issue #1546, docs/design.md §104): `developStandaloneId` was added. Nothing to convert: a store without it gets
      // `null` from `mergeAppState` (and a stored chat next to a worktree or a bot is dropped there: the selections are never set together).
      version: 17,
      migrate: (persisted, version) => {
        writeWholeNext = true;
        return migrateAppState(persisted, version);
      },
    },
  ),
);

// The Review-only page (docs/design.md §107) keeps its selection in its own `sessionStorage` too, and restores it from there (`mergeAppState`).
useAppStore.subscribe((state, prev) => {
  if (state.selectedSessionId !== prev.selectedSessionId && isReviewOnly()) writeTabSelection(state.selectedSessionId);
});

/**
 * Issue #1557 (docs/design.md §13「ファイル名の絞り込み」): the Files filter text and a pending `/` focus request belong to the session. The Develop
 * screen's worktree (`developSessionId`) is changed by many setters and does not pass `setSelectedSessionId`, so the drop watches the value
 * itself; the mode switching counts as a session change too (the Review and Develop trees are not the same one). Moving between the chats of one
 * worktree keeps the text (`developSessionId` does not change).
 */
useAppStore.subscribe((state, prev) => {
  // The worktree counts only while Develop is the mode: in Review it is changed by other things (another window's selection, a creation's clean-up).
  const modeChanged = state.appMode !== prev.appMode;
  const worktreeChanged = state.appMode === 'develop' && state.developSessionId !== prev.developSessionId;
  if (!modeChanged && !worktreeChanged) return;
  if (state.filesFilter === '' && state.filesFilterFocus === null) return;
  useAppStore.setState({ filesFilter: '', filesFilterFocus: null });
});

/**
 * Takes in what another window wrote (§89 "localStorage の共有"): `serpiff-ui-state` is rehydrated, except `appMode`
 * (each window's own; the stored one is only for §64's restore at launch) and the terminal panels' open flags
 * (`terminalOpen`, `developTerminalOpen`: likewise each window's own, since a panel opened by following another window would
 * connect to the same shell and replace that window's connection, 4001). The selections (`selectedSessionId`, `developSessionId`,
 * `developChatId`, `developBotId`) are kept during the rehydrate and then taken in through their actions: setting them
 * as plain values would skip the clean-up the actions do (a closed session's view, history and dialogs; a creation in
 * progress). `rehydrate` sets the state without writing it back, and a write only carries the keys that changed (`diffStorage`),
 * so a taken-in value is never written back and the two windows cannot trade writes. `rehydrate()` is synchronous for
 * localStorage; the `finally` resets the keep either way.
 */
export function rehydrateFromOtherWindow(): void {
  const persist = useAppStore.persist;
  if (persist === undefined) return;
  const s = useAppStore.getState();
  keepOnRehydrate = {
    appMode: s.appMode,
    selectedSessionId: s.selectedSessionId,
    developSessionId: s.developSessionId,
    developChatId: s.developChatId,
    developBotId: s.developBotId,
    developStandaloneId: s.developStandaloneId,
    terminalOpen: s.terminalOpen,
    developTerminalOpen: s.developTerminalOpen,
  };
  incomingSelections = null;
  try {
    void persist.rehydrate();
  } finally {
    keepOnRehydrate = null;
  }
  const incoming = incomingSelections as Selections | null;
  incomingSelections = null;
  if (incoming !== null) reconcileSelections(incoming);
}

/**
 * Puts the selections another window stored in. Only the selections of this window's own mode go through their actions (their
 * clean-up resets the view the mode shares: the Develop changes screen, §69, uses the Review's selection, history and dialogs, so
 * a Review selection must not reset it); the other mode's are set as values, which equal the baseline and are not written.
 */
function reconcileSelections(incoming: Selections): void {
  const now = useAppStore.getState();
  const inReview = now.appMode === 'review';
  if (incoming.selectedSessionId !== now.selectedSessionId) {
    if (!inReview) {
      // Review's view state is not cleaned up here (the Develop changes share its selection, history and dialogs, and a draft of it is parked
      // in `developDiffSaved`): it is left as it is, with the session it belongs to remembered, and `enterMode` cleans it up when Review is back
      // (§89「Develop モードの間の Review の選択」). A send's result reaches a draft only by its `CommentDraft.sessionId` (§16「送ったセッションの下書きだけ」).
      // Closing (null) also closes the review dialog right away (§89, Issue #1614): Develop has no opener for it, so an open one was carried in
      // from Review, and `App` draws it in either mode. `mergeSessionId` / `prActionRequest` are left (the Develop screen opens the same ones, and
      // the ids cannot tell them apart). A switch to another session keeps it, as `setSelectedSessionId` does.
      useAppStore.setState({
        selectedSessionId: incoming.selectedSessionId,
        reviewViewOwner: now.reviewViewOwner ?? { sessionId: now.selectedSessionId },
        ...(incoming.selectedSessionId === null ? { reviewOpen: false } : {}),
      });
    }
    else if (incoming.selectedSessionId === null) closeSession();
    else now.setSelectedSessionId(incoming.selectedSessionId);
  }
  const cur = useAppStore.getState();
  const developChanged =
    incoming.developSessionId !== cur.developSessionId || incoming.developChatId !== cur.developChatId || incoming.developBotId !== cur.developBotId || incoming.developStandaloneId !== cur.developStandaloneId;
  if (!developChanged) return;
  if (inReview) {
    useAppStore.setState({ developSessionId: incoming.developSessionId, developChatId: incoming.developChatId, developBotId: incoming.developBotId, developStandaloneId: incoming.developStandaloneId });
  } else if (incoming.developStandaloneId !== null) {
    cur.setDevelopStandaloneId(incoming.developStandaloneId);
  } else if (incoming.developBotId !== null) {
    cur.setDevelopBotId(incoming.developBotId);
  } else if (incoming.developSessionId !== null) {
    if (incoming.developChatId !== null) cur.setDevelopChat(incoming.developSessionId, incoming.developChatId);
    else cur.setDevelopSessionId(incoming.developSessionId);
  } else {
    cur.setDevelopSessionId(null);
    useAppStore.getState().setDevelopBotId(null);
    useAppStore.getState().setDevelopStandaloneId(null);
  }
}

/** Re-reads the localStorage-backed sets from another window's write (§89); the keys are those of `lib/`'s modules. */
export function reloadStoredSets(): void {
  useAppStore.setState({
    dismissedLspLanguages: loadDismissedLspLanguages(),
    lspTrustKeptOff: loadKeptOffTrustSessions(),
    collapsedRepos: loadRepoIdSet(COLLAPSED_REPOS_KEY),
    developCollapsedRepos: loadRepoIdSet(DEVELOP_COLLAPSED_REPOS_KEY),
    developCollapsedSections: loadCollapsedSections(),
  });
}

/**
 * Starts keeping the display preferences in the app's DB (docs/design.md §102), for a window that has them embedded (an object, or
 * `null` for "no row yet"; `undefined` means the DB could not be read, and nothing is done: localStorage is used and nothing is saved).
 * Called by `main.tsx` inside the app only. It sends each change of a display preference (one `save_app_prefs` at a time, §102
 * 「書き方」), takes in what the app reports (`app-prefs-changed`, and `load_app_prefs` once for a reload, which keeps the page
 * but not the embedded value), and hands over the keys missing from the row (all of them for `null`, keys added to the list later
 * for an object) once: with the values fixed when the store was built, and only those `load_app_prefs` shows are still missing
 * (§102 「引き継ぎ」). What is taken in goes through `mergeAppState`'s validation and is not sent back.
 */
export function startAppPrefsSync(deps: {
  save: (patch: string) => Promise<unknown>;
  load: () => Promise<string | null>;
  listen: (handler: (payload: unknown) => void) => Promise<() => void>;
}): () => void {
  const embedded = readEmbeddedPrefs();
  if (embedded === undefined) return () => {};
  let applying = false;
  const sync = createAppPrefsSync({
    save: deps.save,
    apply: (values) => {
      applying = true;
      try {
        // `mergeAppState` normalizes (an unknown palette is the default); only the keys that came in are taken.
        const merged = mergeAppState(values, useAppStore.getState());
        const next: Record<string, unknown> = {};
        for (const key of APP_PREF_KEYS) if (Object.hasOwn(values, key)) next[key] = merged[key];
        useAppStore.setState(next as Partial<AppState>);
      } finally {
        applying = false;
      }
    },
  });
  // Keys the row may lack (all of them for `null`, the ones added to the list later for an object) are handed over from what this window
  // read from localStorage, but only after asking the app: a reload keeps the embedded value of when the window was created, and
  // localStorage then holds only the old values of an earlier hand-over (§102 「引き継ぎ」). Saves wait for the answer; what the user
  // changes meanwhile is sent after it.
  const handOverKeys = APP_PREF_KEYS.filter((key) => Object.hasOwn(handOver, key));
  if (handOverKeys.length > 0) sync.hold();
  /** The keys the app has reported to have a row for (the answer of `load_app_prefs` and every event). */
  const rowKeys = new Set<string>();
  const noteRow = (all: Record<string, unknown> | null) => {
    if (all !== null) for (const key of Object.keys(all)) rowKeys.add(key);
  };
  const unsubscribe = useAppStore.subscribe((state, prev) => {
    if (applying) return;
    const patch: AppPrefs = {};
    for (const key of APP_PREF_KEYS) if (!Object.is(state[key], prev[key])) patch[key] = state[key];
    if (Object.keys(patch).length > 0) sync.queue(patch);
  });
  let stopped = false;
  let unlisten: (() => void) | null = null;
  let eventsSeen = 0;
  const listening = deps
    .listen((payload) => {
      eventsSeen++;
      if (typeof payload === 'string') {
        noteRow(parsePrefsText(payload));
        sync.receive(payload);
      }
    })
    .then(
      (off) => {
        if (stopped) off();
        else unlisten = off;
      },
      (err: unknown) => console.warn('listening for the display preferences failed', err),
    );
  // Once after the listener is in place (what is saved afterwards reaches this window as an event): a reload (⌘R) keeps the page's
  // state but shows the embedded value of when the window was created. An answer that comes after an event is dropped (the event is newer;
  // and an event means there is a row).
  void listening.then(() => {
    if (stopped) return;
    const eventsBefore = eventsSeen;
    deps.load().then(
      (text) => {
        if (stopped) return;
        // An event before the answer means there is a row, and the event is newer than the answer.
        const sawEvent = eventsSeen !== eventsBefore;
        if (!sawEvent && text !== null) {
          noteRow(parsePrefsText(text));
          sync.receive(text);
        }
        if (handOverKeys.length > 0) {
          const patch: Record<string, unknown> = {};
          for (const key of handOverKeys) if (!rowKeys.has(key) && !sync.hasUnsaved(key)) patch[key] = handOver[key];
          if (Object.keys(patch).length > 0) sync.queue(patch as AppPrefs);
          sync.release();
        }
      },
      (err: unknown) => {
        console.warn('reading the display preferences failed', err);
        // The app could not be asked: nothing is handed over (it could put old values over the saved ones). A window with no row does
        // not save at all from here; one with a row goes on saving what the user changes.
        if (embedded === null) sync.off();
        else if (handOverKeys.length > 0) sync.release();
      },
    );
  });
  return () => {
    stopped = true;
    sync.off();
    unsubscribe();
    unlisten?.();
  };
}

/**
 * Starts following the shared `serpiff-ui-state` of the app's other window (§89). Called by `main.tsx` inside the app only: in
 * a browser the tabs are independent, as they were (and `isApp()` is known only once the token is captured, so it cannot be a
 * load-time `if`). The write side (`makeDiffStorage`) is the same in both: it writes the keys this page changed, which in a
 * browser also keeps another tab's change to another key.
 */
export function startStoreStorageSync(): () => void {
  return subscribeStorageKeys(['serpiff-ui-state'], rehydrateFromOtherWindow);
}

subscribeStorageKeys(
  [DISMISSED_LSP_LANGUAGES_KEY, KEPT_OFF_TRUST_SESSIONS_KEY, COLLAPSED_REPOS_KEY, DEVELOP_COLLAPSED_REPOS_KEY, DEVELOP_COLLAPSED_SECTIONS_KEY],
  reloadStoredSets,
);

/** The selection as it concerns ONE file: the real `selection` while it
 * points at `path`, otherwise a shared, never-changing "not here" value.
 * Subscribing through this (instead of to `selection` itself) means a
 * component that only cares whether *its* file is selected doesn't
 * re-render when the selection moves between two OTHER files — with a
 * few dozen mounted file sections and tree rows, that was most of the
 * ~300 ms a single j/k keypress used to cost. */
export const NOT_SELECTED: Selection = { path: null, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: -1 };

/** A stable empty map, same "avoid a fresh identity every render" trick
 * `NOT_SELECTED` above uses — the fallback `SplitDiff.tsx`/`RenderedDiff.tsx`
 * read `declFolds.get(path)` against for a file with no manual fold
 * overrides at all (either because none were ever set, or `setDeclFolds`'s
 * own `updater` also used this as ITS `prev` in that case). */
export const EMPTY_DECL_FOLDS: Map<string, FoldOverride> = new Map();

/** Same "stable empty fallback" trick as `EMPTY_DECL_FOLDS`, for
 * `gapExpanded.get(path)` (no gap manually expanded in this file). */
export const EMPTY_RANGES: Range[] = [];

/** Same "stable empty fallback" trick as `EMPTY_DECL_FOLDS`, for
 * `renderedExpandedRows.get(path)` (no run manually expanded in this
 * file). */
export const EMPTY_EXPANDED_ROWS: Set<number> = new Set();

/** Same "stable empty fallback" trick as `EMPTY_DECL_FOLDS`, for
 * `peeksByPath.get(path)` (no peek open in this file at all). */
export const EMPTY_PEEKS: Map<number, PeekChain> = new Map();

/** {@link versionedRanges}'s counterpart for `peeksByPath` (#149 e1): an entry
 * opened against a different `rawRowsSignature` than the reader's current one
 * is `EMPTY_PEEKS`, so the render that first sees a replaced `rows` never
 * builds (or searches) a chain from the old ones. */
export function versionedPeeks(
  entry: { version: string | null; chains: Map<number, PeekChain> } | undefined,
  version: string | null,
): Map<number, PeekChain> {
  return entry && entry.version === version ? entry.chains : EMPTY_PEEKS;
}

/** Resolves a `gapExpanded.get(path)` entry against the CURRENT `version`
 * (2026-09-26 review, b3 rework — `gapExpanded`'s own doc has the full
 * reasoning): an entry whose stamp doesn't match `version` is exactly as
 * good as no entry at all — `EMPTY_RANGES`, never its own (stale) `ranges`.
 * A plain, exported function (not inlined at each of the three call sites —
 * `SplitDiff.tsx`, `lib/useSearch.ts`) so the version-match rule can only
 * ever be written, and tested, once. */
export function versionedRanges(entry: { version: string | null; ranges: Range[] } | undefined, version: string | null): Range[] {
  return entry && entry.version === version ? entry.ranges : EMPTY_RANGES;
}

/** {@link versionedRanges}'s counterpart for `renderedExpandedRows`. */
export function versionedExpandedRows(
  entry: { version: string | null; rows: Set<number> } | undefined,
  version: string | null,
): Set<number> {
  return entry && entry.version === version ? entry.rows : EMPTY_EXPANDED_ROWS;
}

/** {@link versionedRanges}'s counterpart for `renderedOpenPopover` — `null`
 * (not a stable empty fallback; there's nothing to share a reference for)
 * for no entry, or a version-mismatched one. */
export function versionedOpenPopoverKey(entry: { version: string | null; key: string } | undefined, version: string | null): string | null {
  return entry && entry.version === version ? entry.key : null;
}

export function useSelectionFor(path: string): Selection {
  return useAppStore((s) => (s.selection.path === path ? s.selection : NOT_SELECTED));
}

/** Most `serp` failures `CliErrorsDialog` keeps (the server's queue cap, §32); oldest dropped first. */
export const CLI_ERRORS_MAX = 5;

/** Whether `MergeDialog` or `PrActionDialog` (a header button's confirmation, §68) is open: both are modal, and the
 * page's keys stand down for either. */
export const selectMergeLayerOpen = (s: Pick<AppState, 'mergeSessionId' | 'prActionRequest'>): boolean =>
  s.mergeSessionId !== null || s.prActionRequest !== null;

/** Whether `CliErrorsDialog` (§32), `ApproveCloseDialog`
 * (§16 「Approve の後のセッションの片付け」) is open. They are the
 * front-most dialogs: the global single-key shortcuts and the readers that are not `Dialog`s (the
 * Conversation and check-run pop-outs, the filter bar's Escape, What's new's `yieldWhile`) stand down
 * while any is. The modal dialogs themselves do not read it: the front-most `aria-modal` in the DOM
 * takes their keys (§48). */
export const selectFrontDialogOpen = (
  s: Pick<AppState, 'cliErrors' | 'approveCloseOpenFor'>,
): boolean =>
  s.cliErrors.length > 0 || s.approveCloseOpenFor !== null;
/** The front dialogs, or the what's-new dialog under them: the App's global shortcuts stand down for both. */
export const selectKeysBlockedByDialog = (
  s: Pick<AppState, 'cliErrors' | 'approveCloseOpenFor' | 'whatsNewOpen'>,
): boolean => selectFrontDialogOpen(s) || s.whatsNewOpen;
/** Same, read outside React (key handlers of the readers above). */
export const isFrontDialogOpen = (): boolean => selectFrontDialogOpen(useAppStore.getState());

/** Whether a modal whose open state lives in the store is up: the front dialogs, the Conversation / check-run dialogs, Help, Setup, Review, Merge, the Suggestions run, the
 * review requests and the Viewed-pattern dialogs. It is the union of what `App.tsx`'s key handlers
 * check (each of them checks a slightly different subset), for callers that need "is anything modal
 * open". Modals that hold their own state in a component are not here (`aria-modal` in the DOM). */
export const anyModalOpen = (s: AppState): boolean =>
  selectFrontDialogOpen(s) ||
  s.whatsNewOpen ||
  selectDiffCovered(s) ||
  s.helpOpen ||
  s.remoteAccessOpen ||
  s.pushSheetOpen ||
  s.requestedPrUrl !== null ||
  s.setupOpen ||
  s.reviewOpen ||
  selectMergeLayerOpen(s) ||
  s.suggestionRunDialogOpen ||
  s.reviewRequestsOpen ||
  s.viewedPatternsDialog !== null;

/** Whether a dialog covering the diff area is open (the Conversation pop-out or a check run's
 * detail, §16 / §29): the diff is covered (`data-covered`, `aria-hidden`; docs/design.md §48「覆われた側に `inert` を使わない」) and the global single-key shortcuts and search stand
 * down. Use as `useAppStore(selectDiffCovered)`. */
export const selectDiffCovered = (s: Pick<AppState, 'conversationDialogOpen' | 'checkDialogRunId'>): boolean =>
  s.conversationDialogOpen || s.checkDialogRunId !== null;

/** The sidebar's shape right now (docs/design.md §13「並べる・重ねる」). Use as
 * `useAppStore(selectSidebarForm)`; a string, so it only re-renders when the shape changes. */
export const selectSidebarForm = (s: SidebarLayoutState): SidebarForm =>
  sidebarForm(sidebarLayoutInput(s), s.sidebarPanel === null, canDockNow(s));

/** The layout the diff is drawn in (docs/design.md §13「幅が足りない Split は一時的に Unified にする」):
 * the saved `diffLayout`, except Unified while a Split would force the sidebar over the diff.
 * Everything that decides how the diff is drawn reads this; the saved setting is `diffLayout`. */
export const selectShownDiffLayout = (s: SidebarLayoutState): DiffLayout => shownLayoutNow(s);

/** Whether the narrow-screen layout is shown (docs/design.md §92): a browser (never the app, whose zoom takes the CSS width
 * under 800px, §57) whose window is narrower than `NARROW_MAX_WIDTH`. Use as `useAppStore(selectIsNarrow)`. */
export function selectIsNarrow(s: Pick<AppState, 'windowWidth'>): boolean {
  return isNarrowScreen(s.windowWidth);
}

/** The narrow screen used by touch: what the line numbers' tap and the selection bar under the pane follow (docs/design.md §92). Not the
 * narrow Review-only page used with a mouse (§107, `narrowUsesMouse`), whose "+" and selection are the desktop's. */
export function selectIsNarrowTouch(s: Pick<AppState, 'windowWidth'>): boolean {
  return selectIsNarrow(s) && !narrowUsesMouse();
}

/** Whether Markdown is drawn rendered: the saved `rendered` setting, except on the narrow screen, which draws raw only
 * (docs/design.md §92; the saved setting is left alone). */
export const selectRendered = (s: Pick<AppState, 'rendered' | 'windowWidth'>): boolean => s.rendered && !selectIsNarrow(s);

/** Closes the open session — back to the session list — without deleting
 * anything. The one place the "nothing selected" cleanup is reached from: a
 * deleted session or repo (`api/queries.ts`), a persisted id the server says
 * is gone (`StaleSessionGuard`), and the app's `Session > Close Session` menu
 * item (docs/design.md §17 「メニュー」). The cleanup itself (selection, view,
 * session-scoped state) lives in `setSelectedSessionId`. */
export function closeSession(): void {
  const { selectedSessionId, mergeSessionId, setSelectedSessionId, setReviewOpen, setMergeSessionId, setViewedPatternsDialog } =
    useAppStore.getState();
  setSelectedSessionId(null);
  setViewedPatternsDialog(null);
  // The review dialog belongs to the session being closed; it isn't reset by
  // `setSelectedSessionId` (a session switch keeps it), so close it here.
  setReviewOpen(false);
  // The merge dialog of another session (the Develop screen's) is not the closed one's.
  if (mergeSessionId === selectedSessionId) setMergeSessionId(null);
  // Same for a Details panel PR action's confirmation.
  const { prActionRequest, setPrActionRequest } = useAppStore.getState();
  if (prActionRequest !== null && prActionRequest.sessionId === selectedSessionId) setPrActionRequest(null);
}
