import { useVirtualizer } from '@tanstack/react-virtual';
import type { VirtualItem } from '@tanstack/react-virtual';
import { Fragment, memo, useCallback, useContext, useEffect, useInsertionEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from 'react';

import { RestorePositionContext, registerItemKeys } from '../../lib/diffPosition';
import { findCommentEl } from '../../lib/commentDom';
import type { ItemReader } from '../../lib/diffPosition';
import { beginIdentifierClick, endIdentifierClick, showClickReason } from '../../lib/identifierClick';
import { beginMeasureCommit, measureRowBudgeted, noteMeasureCommit } from '../../lib/syncMeasureBudget';
import { usePendingMarkMatches } from '../../lib/usePendingMark';
import { useIsMounted } from '../../lib/useIsMounted';
import type { IdentifierClickArgs } from '../../lib/identifierClick';
import { isLatestDefinitionClick, pendingPreparingExpired } from '../../lib/lspStartingText';
import type { Preparing } from '../../lib/lspStartingText';
import { currentT, useT } from '../../i18n';
import { hoverReason, statusReason } from '../../lib/lspUnavailableText';
import { implementationProbeStep, onImplementationsMark, shouldProbeImplementation } from '../../lib/interfaceClick';
import { definitionStep, isClickedWord, outsideRepoToast } from '../../lib/peekOutcome';
import type { LspTargetKind } from '../../lib/peekOutcome';
import { useDefinition, useHover, useLspScope, useLspStatus, useThreads, useTokenKind, isSettledIdentifier } from '../../api/queries';
import type { CallMark, CharRange, CheckAnnotation, DeclEntry, DeclRef, DiffRow, DiffSide, QuestionThread, RowKind, SinceViewedDecl, SinceViewedFile, Suggestion, LineThread } from '../../api/types';
import { commentableRows, draftPositionLabel, isRowFoldedOrHidden, isRowGoneForReleasedDraft, lineRowIndex, lineThreadsOf, placeThreads, rowOfInlineThread } from '../../lib/comments';
import type { CommentableSides } from '../../lib/comments';
import { commentHalfSpan, rowColumns, unifiedRowColumns } from '../../lib/diffColumns';
import { splitSign, unifiedSign } from '../../lib/diffSigns';
import type { ShikiLine } from '../../lib/diffText';
import { addTokensByLineNumber, indexTokensByLineNumber, reconstructSide } from '../../lib/diffText';
import type { FoldOverride } from '../../lib/decls';
import { pickerTitle } from '../../lib/definitionCandidates';
import { fullFileOpenOf, resolveJumpClick } from '../../lib/fullFile';
import { anchorRow, cardLandingNeedsStrip, declContains, declLabel, isFolded, unitAtRow } from '../../lib/decls';
import { useCan } from '../../lib/useCan';
import { useReadOnly } from '../../lib/diffSource';
import { computeRangeLines, type RangeLine } from '../../lib/declRange';
import { declDomId, fileDomId } from '../../lib/domId';
import type { Theme } from '../../lib/highlighter';
import { streamTokens, tokenizeLines } from '../../lib/highlighter';
import { expandedFolds } from '../../lib/foldAll';
import { isHiddenByViewed } from '../../lib/hideViewed';
import type {
  DisplayItem,
  FoldedRange,
  Range,
  SinceViewedHeaderItem,
  SinceViewedRowItem,
  SinceViewedUnifiedLineItem,
  UnifiedDisplayItem,
  UnifiedSide,
} from '../../lib/hunks';
import { commentsItemKey, computeDisplayItems, expandGap, insertComments, insertPeeks, splitMarkdownGaps } from '../../lib/hunks';
import { annotationKeys, placeAnnotations } from '../../lib/checks';
import { cardTabAnchor, cardTabKey, cardTabsShown, placeQuestions, type CommentModes } from '../../lib/questions';
import { placeSuggestions, visibleSuggestionsByRow } from '../../lib/suggestions';
import { useFileQuestions } from '../../lib/useFileQuestions';
import { allRowSides, placeNotes, snapshotNoteRange } from '../../lib/worktreeNoteLines';
import type { Note } from '../../lib/worktreeNotes';
import { revealKeptNote, useWorktreeNotes } from '../../lib/worktreeNotesContext';
import { useNotes } from '../../lib/worktreeNotesStore';
import { useFileSuggestions } from '../../lib/useFileSuggestions';
import { useFileAnnotations } from '../../lib/useSessionAnnotations';
import { clipGlyphs, clipMatches, glyphPieces, indentDiff, leadingWhitespace, splitTokensAt } from '../../lib/indentSpan';
import type { GlyphPiece } from '../../lib/indentSpan';
import type { InlineRange } from '../../lib/inlineDiff';
import { langByExtension, lspLanguageForPath } from '../../lib/langByExtension';
import { declGapLabels } from '../../lib/declGapLabel';
import { yamlRowPaths } from '../../lib/yamlOutline';
import { isMarkdownPath } from '../../lib/paths';
import { isImplementationModifier, isPeekModifier, isUsagesModifier } from '../../lib/platform';
import { clickSlopPx, isTapPeek } from '../../lib/tapPeek';
import { dragLineClass, lineNumberProps } from './rangeCells';
import { CardSelectionBar } from './CardSelectionBar';
import { peekHeaderSelector, peekLineBaseSelector, peekLineSelector } from '../../lib/peekBody';
import type { PeekChain } from '../../lib/peekChain';
import { closeAt, expandBodyWindowAt, openAt, resetBodyWindowAt, returnTo, sameChain, viewedSuffixStart, wasTicked } from '../../lib/peekChain';
import { cascadeFollowsTick, isPeekAlignTargetOffscreen, movedSince, PEEK_HEADER_FALLBACK_PX, peekAlignClearance, peekAlignHold, peekAlignRowIndex, peekLinkOrigin } from '../../lib/peekAlign';
import type { PeekAlignTarget, TickMark } from '../../lib/peekAlign';
import { choosePeekLanding } from '../../lib/peekLanding';
import {
  draftTookTarget,
  dragLineFor,
  dragOutcome,
  dragRowIndices,
  rowIndexAtPoint,
  selectionEndRow,
  selectionOutcome,
  selectionRowIndices,
} from '../../lib/rangeDrag';
import type { DragLine, LineSelection } from '../../lib/rangeDrag';
import { useKeepSelectionEndAboveBar, useRangeGestures } from '../../lib/useRangeGestures';
import { rawRowsSignature } from '../../lib/rowsSignature';
import { applySinceViewed, buildRowDisplayIndex, countSinceViewedGapMatches, sinceViewedPinnedRows, type SinceViewedUnit } from '../../lib/sinceViewed';
import { refLineHit, refMatchesForLine, withRefMatches } from '../../lib/refMarks';
import { callDotsForLine, clipDots, splitTokensAtAll, type CallDot } from '../../lib/callMarks';
import { CallMarkDot } from './CallMarkDot';
import { currentInRow, markTokens, parseCurrentInRow, type LineSearchMatch, type LineSearchMatches } from '../../lib/search';
import { useChainViewed } from '../../lib/useChainViewed';
import { identifierUnderPoint, useHoverIdentifier } from '../../lib/useHoverIdentifier';
import { useFlashPhase } from '../../lib/useFlash';
import { useJumpTo } from '../../lib/useJumpTo';
import { alignOnce, alignUnderHeader, STICKY_SLIVER_PX, STRIP_HEIGHT_PX } from '../../lib/scrollAlign';
import { stripSourceItem } from '../../lib/stickyStrip';
import { useTheme } from '../../lib/theme';
import {
  commentsSideMarks,
  estimateCommentsHeight,
  sinceViewedUnifiedMatchShown,
  unifiedMatchShown,
  unifiedRangeCell,
  unifyDisplayItems,
} from '../../lib/unified';
import { diffDraftOf, noteDraftOutOfRange, EMPTY_DECL_FOLDS, lineDraftOf, sinceViewedUnitKey, type PendingMarkSurface, useAppStore, useSelectionFor, versionedPeeks, versionedRanges, selectIsNarrow, selectIsNarrowTouch, selectShownDiffLayout } from '../../store';
import { useSearchContext } from '../Search/searchContextValue';
import { CommentEditor } from './CommentEditor';
import { AnnotationCard } from './AnnotationCard';
import { SideCards } from './SideCards';
import type { PeekCommentsContext } from '../../lib/peekComments';
import { NoteCard } from './NoteCard';
import { SuggestionCard } from './SuggestionCard';
import commentStyles from './Comment.module.css';
import { DeclControls, type SinceViewedToggleProps } from './DeclControls';
import { Chevron } from '../Chevron/Chevron';
import { PlusIcon } from '../Icons/PlusIcon';
import { DefinitionPicker } from '../DefinitionPicker/DefinitionPicker';
import { HoverReasonTooltip, HoverTooltip } from './HoverTooltip';
import { PeekStack } from './PeekPanel';
import { rowClassName, unifiedGutterBgClass, unifiedRowClassName } from './rowStyle';
import { rowInlineDiff } from '../../lib/rowInlineDiff';
import { NarrowSelectionBar } from './NarrowSelectionBar';
import { SignCell } from './SignCell';
import styles from './SplitDiff.module.css';

/** A stable empty map, reused so `insertComments` (and its callers'
 * `useMemo`s) don't see a fresh identity every render when there's nothing
 * to insert — same trick as `NOT_SELECTED` in `store.ts`. */
const EMPTY_THREADS_BY_ROW = new Map<number, LineThread[]>();

/** {@link EMPTY_THREADS_BY_ROW}'s counterpart for Claude's suggestions
 * (Issue #347) — what `hideComments` swaps the placed map for. */
const EMPTY_SUGGESTIONS_BY_ROW = new Map<number, Suggestion[]>();

/** The same for question threads (Issue #774). */
const EMPTY_QUESTIONS_BY_ROW = new Map<number, QuestionThread[]>();

/** The same for the worktree notes (docs/design.md §103). */
const EMPTY_NOTES_BY_ROW = new Map<number, Note[]>();

/** The same for CI annotations (Issue #427). */
const EMPTY_ANNOTATIONS_BY_ROW = new Map<number, CheckAnnotation[]>();

/** docs/design.md §20 "検索"): a stable empty array for a
 * row with no search matches (the overwhelming majority, and every row at
 * all while the bar is closed — see `Row`'s own `searchMatches` doc) —
 * same "reuse one empty constant so `Row`'s `memo` isn't defeated by a
 * fresh `[]` every render" trick as `EMPTY_MATCHES` in `lib/useSearch.ts`,
 * which this mirrors rather than imports (that one is keyed differently —
 * per hook instance — and importing it here would be a strange
 * cross-module coupling for what's just "an empty array"). */
const EMPTY_SEARCH_MATCHES: LineSearchMatch[] = [];

/**
 * M3 stage 3, 2026-09-19 revision (docs/design.md §10 "ピーク": 入れ子は
 * 「連鎖」、上限は「窓」 — this replaces the original depth-capped `PeekState`/
 * `MAX_PEEK_DEPTH` design). One root row's open peeks are a single CHAIN
 * (`PeekChain`, `lib/peekChain.ts`) rather than a tree: at most one
 * descendant per card, so opening a nested peek from a different row
 * simply replaces whatever descendant chain was already open. `peeks`
 * (this file's own `versionedPeeks(useAppStore((s) => s.peeksByPath.get(path)), rowsVersion)`
 * read, below) is keyed by the row the chain was opened from
 * (`Map<rowIndex, PeekChain>`) — lifted into `store.ts` (2026-09-26 review,
 * #131, 段階 2b) so `lib/useSearch.ts` can search a peek's body even for a
 * file that isn't mounted right now; see `peeksByPath`'s own doc (store.ts)
 * for the full reasoning and its lifecycle. As when
 * this was local `useState`: not persisted, and version-tagged like
 * `expanded` (see its own doc, 2026-09-26 review; #149 e1): the chains are
 * kept while the rows' version (`rawRowsSignature`) is unchanged and simply
 * not read once it changes (`declFolds` below is the one still reset by an
 * effect). Unlike a `useState`, store state outlives the component, so it is
 * also explicitly cleared on unmount (file collapse, or the raw/rendered
 * toggle).
 * `PeekPanel`/`PeekStack` (PeekPanel.tsx) hold none of this themselves —
 * they're pure functions of the chain plus their own absolute depth, and
 * report opens/closes back up here. There is no longer a depth cap: a
 * chain can grow arbitrarily long, and only its last `PEEK_WINDOW` links
 * render as cards (`PeekStack`) — the "深すぎます" toast is gone.
 */

/**
 * Initial height estimate for a not-yet-measured row, in px — matches an
 * unwrapped single-line row exactly (the common case), so most rows never
 * need re-measuring at all.
 *
 * A wrapped row's *actual* height can be a multiple of this, and until
 * that row is mounted and measured (see `measureRef`/`data-index` on
 * `Row`, and `virtualizer.measureElement` below), the virtualizer
 * positions everything after it using this estimate — which can shift
 * once the real height comes in. Two things keep that from being visibly
 * jarring rather than eliminating it outright (a true fix would mean
 * measuring every row up front, which defeats virtualizing at all):
 *   - `overscan` (below) keeps a healthy buffer of off-screen rows already
 *     mounted and measured just outside the viewport in the scroll
 *     direction, so by the time they actually scroll into view they're
 *     already using their real height, not the estimate.
 *   - Each row is measured by its own stable `data-index` (its position in
 *     the *virtualized* `DisplayItem[]` — see `hunks.ts` — not e.g. a
 *     content hash or virtualizer-internal id), so a re-render that leaves
 *     a given item's index unchanged reuses its already-known measured
 *     size rather than re-guessing.
 * The residual case this doesn't fully smooth over: scrolling fast enough
 * to jump past the overscan buffer straight to a not-yet-measured, heavily
 * wrapped row (e.g. a very long single line) can still produce a brief
 * jump as it's measured; a window resize likewise briefly re-estimates
 * every row still off-screen until each is remeasured after rewrapping.
 *
 * Expanding/collapsing a gap changes which `DisplayItem` sits at a given
 * *virtual* index without changing `rows` itself — so measurements can't
 * be keyed by that virtual index (an earlier version of this file called
 * `virtualizer.measure()` on every `expanded` change to compensate, but
 * that only clears the cache; a row whose DOM node is reused at the same
 * index with an unchanged real height never fires its `ResizeObserver`
 * again, so it silently falls back to this estimate and rows below it
 * overlap). Instead, `getItemKey` below keys each item by *what* it is
 * (a specific row, or a specific gap) rather than *where* it currently
 * sits, so a measurement follows its row across an expansion and a gap
 * whose bounds change is simply a new key with a fresh (exact) estimate.
 *
 * Also exported for `FileDiffSection`'s "Loading diff…" placeholder (see
 * `estimateRows.ts`), which sizes itself to `estimateDisplayedRows(entry) *
 * ROW_HEIGHT` — the same per-row height virtualization here assumes,
 * so the placeholder's height is a reasonable guess at the real diff's,
 * rather than always some fixed, usually-wrong size.
 */
export const ROW_HEIGHT = 20;

/**
 * Fixed height, in px, of a collapsed declaration's `{ type: 'folded' }`
 * row (M2) — unlike an ordinary `Row`, a `FoldedRow` is never `measureRef`'d
 * (its content is always exactly one line), so this has to be *exactly*
 * right, not just a good initial guess: it's fed straight into
 * `estimateSize` below for folded items specifically, and nothing ever
 * corrects it via `ResizeObserver` the way a wrapped `Row`'s estimate gets
 * corrected.
 */
export const FOLD_ROW_HEIGHT = 22;

/**
 * Initial height estimate, in px, for a not-yet-measured `{ type: 'peek' }`
 * item (M3 stage 3) — unlike `FOLD_ROW_HEIGHT`, this is only a GUESS: a
 * peek's real content (its header plus however many lines the target
 * declaration spans) is genuinely variable, so — like an ordinary `Row` —
 * it IS `measureRef`'d, and this is just what the virtualizer assumes
 * until that first measurement lands (see this file's own module doc
 * comment on `ROW_HEIGHT` for the general mechanism). Sized for "a small
 * peek's header plus a handful of body lines" as a reasonable common case.
 */
export const PEEK_ESTIMATE_HEIGHT = ROW_HEIGHT * 8 + 24;

/** Initial height estimate, in px, for ONE not-yet-measured `ThreadCard`
 * within a `{ type: 'comments' }` item (M4 段階 3b) — same "just a guess,
 * `measureElement` corrects it" status as `PEEK_ESTIMATE_HEIGHT`, sized for
 * a short card (a couple of body lines plus its header) rather than a
 * whole declaration. `estimateSize` below multiplies this by however many
 * cards the item's taller side stacks. */
export const COMMENT_ESTIMATE_HEIGHT = 72;

/** Additional height estimate, in px, added on top of a side's own
 * `COMMENT_ESTIMATE_HEIGHT * <card count>` when that side also carries the
 * open NEW-draft editor (`{ type: 'comments' }.editor`) — a bit taller than
 * a card estimate, to account for the textarea's own `min-height: 64px`
 * plus its header and bottom bar. */
export const COMMENT_EDITOR_ESTIMATE_HEIGHT = 128;

/** Initial height estimate, in px, for ONE not-yet-measured `QuestionCard` (Issue #774): its heading,
 * one Q / A pair and the follow-up box (a textarea and its bar) — taller than a thread card. */
export const QUESTION_ESTIMATE_HEIGHT = 200;

/** How many px of a row may peek out from under the sticky header without
 * counting as "visible below it" for the sticky strip's choice of current
 * declaration — see `belowChromeY` in `SplitDiff`. 2px: the 1px
 * `alignUnderHeader` tolerates, plus one for a snapped fractional
 * `scrollTop`. Well under a row's 20px, so a row that is genuinely showing
 * is never mistaken for a sliver. */
// `STICKY_SLIVER_PX`/`alignUnderHeader`: `../../lib/scrollAlign.ts` (M4
// "Markdown" k3 stage c review fix B2 — extracted so `RenderedDiff.tsx` can
// reuse them without a `.tsx` component file exporting a plain
// function/constant, which breaks React Fast Refresh for that file).

interface TokenMaps {
  left: Map<number, ShikiLine>;
  right: Map<number, ShikiLine>;
}

/**
 * Computes both sides' token-by-line-number maps for one file, re-running
 * whenever the row set, path (hence language), or active theme changes.
 *
 * Only the currently active `theme` is tokenized (not both light and dark
 * up front) — a theme flip re-runs this effect and re-tokenizes once,
 * rather than always paying for both.
 *
 * `rows` is a full dependency (not omitted): after a refresh, `useFileDiff`
 * hands back a brand new `rows` array for the same path, and without this
 * dependency the old tokens (keyed by line number) would keep being shown
 * against the new rows' text. The effect's cleanup cancels both streams,
 * and `streamTokens` never calls back after a cancel, so a stream for stale
 * rows/theme can't touch the new state.
 *
 * Each side is its own `streamTokens` stream (the worker advances them one
 * chunk at a time, alternating; docs/design.md §2 "ハイライト"), and colors
 * appear as lines arrive: every chunk publishes new `TokenMaps` whose
 * changed side is a fresh `Map` (React needs a new identity to re-render;
 * a copy is a few ms even at 18k lines, and the worker sends about every
 * 100 ms) holding the SAME `ShikiLine` objects as before, so rows that
 * already have their colors keep memo-equal props. Updates are not
 * coalesced per frame: each side posts at most ~10 times a second, which
 * React batches well enough, and `requestAnimationFrame` would stall
 * entirely in a background tab.
 *
 * Only a fully finished result goes into `tokenCache`. A side that fails
 * (no language, a broken worker, ...) drops whatever colors it had and
 * stays an empty map, the same plain-text fallback as before; that outcome
 * is cached too, since retrying fails the same way. Never an error to
 * catch or report. There is no row limit: a huge file just stays plain
 * for its lower lines until the worker gets there.
 */
function useDiffTokens(rows: DiffRow[], path: string, theme: Theme): TokenMaps | null {
  // Seeded from the cache so a file that's re-expanded (collapsed by hand,
  // or folded by its own Viewed and then un-viewed) paints its highlighted
  // colors on the very first frame — before this cache, every remount
  // showed a beat of plain text until the worker answered, which read as
  // comments flickering from the text color to their grey.
  const [tokens, setTokens] = useState<TokenMaps | null>(() => cachedTokens(rows, path, theme));

  useEffect(() => {
    const cached = cachedTokens(rows, path, theme);
    setTokens(cached);
    if (cached) return;
    const lang = langByExtension(path);
    const sides = {
      left: reconstructSide(rows, 'left'),
      right: reconstructSide(rows, 'right'),
    };
    // What `setTokens` last got; each chunk replaces only its own side.
    let published: TokenMaps = { left: new Map(), right: new Map() };
    const accumulated = { left: new Map<number, ShikiLine>(), right: new Map<number, ShikiLine>() };
    const settled = { left: false, right: false };

    const publish = (side: 'left' | 'right', map: Map<number, ShikiLine>) => {
      published = { ...published, [side]: map };
      setTokens(published);
    };
    const finishSide = (side: 'left' | 'right') => {
      settled[side] = true;
      if (settled.left && settled.right) rememberTokens(rows, path, theme, published);
    };

    const cancels = (['left', 'right'] as const).map((side) =>
      streamTokens(
        sides[side].text,
        lang,
        theme,
        (start, tokenLines, done) => {
          addTokensByLineNumber(accumulated[side], sides[side].lineNumbers, start, tokenLines);
          publish(side, new Map(accumulated[side]));
          if (done) finishSide(side);
        },
        () => {
          // Nothing colored yet on this side (no language, an empty side):
          // `published[side]` is already the empty map, so skip a re-render
          // that would change nothing.
          if (accumulated[side].size > 0) {
            accumulated[side].clear();
            publish(side, new Map());
          }
          finishSide(side);
        },
      ),
    );

    return () => {
      for (const cancel of cancels) cancel();
    };
  }, [path, theme, rows]);

  return tokens;
}

/**
 * Token maps already computed for a given `rows` array. Keyed by the rows
 * array's identity (a `WeakMap`, so an entry lives exactly as long as
 * TanStack Query keeps that `FileDiff` cached and vanishes with it — a
 * refresh that produces new rows never sees stale tokens), then by
 * path + theme, since the same rows tokenize differently per language and
 * per theme.
 */
const tokenCache = new WeakMap<DiffRow[], Map<string, TokenMaps>>();

function cachedTokens(rows: DiffRow[], path: string, theme: Theme): TokenMaps | null {
  return tokenCache.get(rows)?.get(`${theme}\u0000${path}`) ?? null;
}

function rememberTokens(rows: DiffRow[], path: string, theme: Theme, maps: TokenMaps): void {
  let byKey = tokenCache.get(rows);
  if (!byKey) {
    byKey = new Map();
    tokenCache.set(rows, byKey);
  }
  byKey.set(`${theme}\u0000${path}`, maps);
}

/** Same "token maps already computed" cache as `tokenCache` above, one level
 * deeper: keyed by a `since_viewed` unit's OWN `rows` array identity (from
 * `SinceViewedDecl.rows`, `staleTime: Infinity` in the query cache, so it's
 * stable for as long as the tokens stay valid), then by theme — see
 * `useSinceViewedLeftTokens`'s own doc for why this is a SEPARATE cache from
 * `tokenCache` (the unit's `rows` are an entirely different array from the
 * file's own `rows`, never `===` to anything in that cache). */
const sinceViewedLeftTokenCache = new WeakMap<DiffRow[], Map<Theme, Map<number, ShikiLine>>>();

/**
 * Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "表示"): each
 * ACTIVE `since_viewed` unit's own LEFT-side (`viewed_text`) token map,
 * tokenized SEPARATELY from the file's own left side — "構文ハイライトは左を
 * viewed 時点の本文...で別にトークン化（既存の worker / `tokenizeLines` 系を
 * 使う）". The RIGHT side needs no equivalent: it reuses the file's own
 * `useDiffTokens` result (`tokens.right`, keyed by HEAD line number)
 * unchanged, since a since-viewed row's right side IS the same HEAD content
 * `rows` already carries at that line.
 *
 * Uses `reconstructSide`/`tokenizeLines`/`indexTokensByLineNumber` — the
 * exact same pipeline `useDiffTokens` above uses for a whole file — applied
 * to just `unit.rows` instead: `reconstructSide(unit.rows, 'left')`
 * reconstructs `viewed_text` (every row's `left`, in order — the FULL
 * saved snapshot, since a `since_viewed` unit's rows cover it exhaustively),
 * with `Line::number` already the right 1-based key straight out of the
 * server's own `diff_bytes` (docs/design.md §6 "API": "左は viewed_text の
 * 中での 1 始まりの番号"). Like `useDiffTokens` it has no size cap,
 * but it still waits for the whole result (`tokenizeLines`): a single
 * declaration's body is small, and a whole-file unit (Issue #1510, key `""`,
 * a file without declaration units — typically a config file) is bounded by
 * the server's `max_diff_bytes` (`too_large` files never get one).
 *
 * Unlike `useDiffTokens`, this doesn't seed its initial state from the cache
 * (a small, deliberate simplification: `since_viewed` units are secondary
 * content, shown behind an already-loading fetch, so one extra frame of
 * plain text on first mount is a fair trade against the complexity of
 * threading a synchronous seed through a keyed-by-unit map).
 */
function useSinceViewedLeftTokens(units: SinceViewedUnit[], path: string, theme: Theme): Map<string, Map<number, ShikiLine>> {
  const [tokensByKey, setTokensByKey] = useState<Map<string, Map<number, ShikiLine>>>(new Map());

  useEffect(() => {
    let cancelled = false;
    const abort = new AbortController();
    const lang = langByExtension(path);
    // `units.length === 0` (nothing active right now) still runs this same
    // async path rather than an early synchronous `setTokensByKey` — the
    // loop below simply never executes, and `next` resolves to an empty Map
    // exactly the same way, without a separate synchronous-setState-in-effect
    // branch (avoids doubling this file's one known `react(set-state-in-effect)`
    // lint warning — see `useDiffTokens`'s own doc above for why that one
    // single instance is accepted).
    void (async () => {
      const next = new Map<string, Map<number, ShikiLine>>();
      for (const unit of units) {
        const cached = sinceViewedLeftTokenCache.get(unit.rows)?.get(theme);
        if (cached) {
          next.set(unit.key, cached);
          continue;
        }
        const base = reconstructSide(unit.rows, 'left');
        const baseTokens = await tokenizeLines(base.text, lang, theme, abort.signal);
        const map = baseTokens ? indexTokensByLineNumber(base.lineNumbers, baseTokens) : new Map<number, ShikiLine>();
        let byTheme = sinceViewedLeftTokenCache.get(unit.rows);
        if (!byTheme) {
          byTheme = new Map();
          sinceViewedLeftTokenCache.set(unit.rows, byTheme);
        }
        byTheme.set(theme, map);
        next.set(unit.key, map);
      }
      if (!cancelled) setTokensByKey(next);
    })();
    return () => {
      cancelled = true;
      abort.abort();
    };
  }, [units, path, theme]);

  return tokensByKey;
}

/** A `whitespace` row's own leading-indent highlight for ONE side
 * (`TokenizedText`'s `indent` prop) — the piece of `lib/indentSpan.ts`'s
 * `IndentDiff` that's specific to this side: `extra` (that side's own
 * `leftExtra`/`rightExtra`) and which tint class covers it
 * (`styles.indentRemoved`/`styles.indentAdded`, decided by the caller,
 * which knows which side it's rendering). `commonPrefixLen` is shared
 * between both sides' props (the same `IndentDiff.commonPrefixLen`). */
interface IndentHighlight {
  commonPrefixLen: number;
  extra: string;
  extraClassName: string;
}

/** The whitespace-glyph spans of one wrapper's content (docs/design.md §2
 * "空白の記号"): `content` is the text at `[offset, offset + content.length)`
 * of the zone `glyphs` is relative to; the real characters stay in the DOM,
 * each glyph piece wrapped in a `.wsSpaces`/`.wsTab`/`.wsIdeo` span the CSS
 * overlays a glyph on. With no glyph in range it is `content` itself. */
function withGlyphs(content: string, offset: number, glyphs: GlyphPiece[] | undefined): ReactNode {
  if (!glyphs) return content;
  const out: ReactNode[] = [];
  const end = offset + content.length;
  let pos = offset;
  for (const g of glyphs) {
    if (g.end <= pos || g.start >= end) continue;
    const gs = Math.max(g.start, pos);
    const ge = Math.min(g.end, end);
    if (gs > pos) out.push(content.slice(pos - offset, gs - offset));
    out.push(
      <span
        key={gs}
        className={g.kind === 'tab' ? styles.wsTab : g.kind === 'ideo' ? styles.wsIdeo : styles.wsSpaces}
        data-ws={g.kind === 'spaces' ? '·'.repeat(ge - gs) : undefined}
      >
        {content.slice(gs - offset, ge - offset)}
      </span>,
    );
    pos = ge;
  }
  if (out.length === 0) return content;
  if (pos < end) out.push(content.slice(pos - offset));
  return out;
}

/** The non-indent-aware core of `TokenizedText` — every existing caller
 * before Issue #162's `indent` prop existed, and what `TokenizedText`
 * itself falls back to once it's carved the indent span (if any) off the
 * front of `text`/`tokens`/`matches`.
 *
 * `glyphs` (Issue #201), relative to `text`: whitespace to overlay a glyph
 * on. Each glyph span goes INSIDE the mark / token span that covers it (a
 * mark's background stays one piece; the glyph colour is a CSS variable, so
 * it ignores the token colour). With no glyphs the DOM is exactly as before. */
function renderTokenizedContent(
  text: string,
  tokens: ShikiLine | undefined,
  matches: LineSearchMatches | undefined,
  glyphs?: GlyphPiece[],
  dots?: CallDot[],
) {
  // docs/design.md §72: a call mark's dot goes after the piece that ends at its offset, so the
  // tokens are cut there first (search marks and refs are cut by `markTokens` as before, and a
  // mark that spans the cut simply becomes two `<mark>`s with the dot between them).
  const src = dots && dots.length > 0 ? splitTokensAtAll(tokens ?? [{ content: text }], dots.map((d) => d.at)) : tokens;
  let di = 0;
  const dotsAfter = (end: number, key: number): ReactNode => {
    let out: ReactNode = null;
    while (dots && di < dots.length && dots[di].at <= end) {
      out = (
        <>
          {out}
          <CallMarkDot key={`${key}:${dots[di].at}`} dot={dots[di]} />
        </>
      );
      di++;
    }
    return out;
  };
  // A dot at offset 0 opens the piece (the end of the inline range before it).
  const leading = dots && dots[0]?.at === 0 ? dotsAfter(0, -1) : null;
  if (matches && matches.length > 0) {
    const marked = markTokens(src ?? [{ content: text }], matches);
    let offset = 0;
    return (
      <>
        {leading}
        {marked.map((t, i) => {
          const body = withGlyphs(t.content, offset, glyphs);
          offset += t.content.length;
          const piece =
            t.mark === 'none' ? (
              <span key={i} style={t.color ? { color: t.color } : undefined}>
                {body}
              </span>
            ) : t.mark === 'current' ? (
              // Review fix f2: no `style={{ color: t.color }}` here — a
              // Shiki token's own colour would otherwise win the cascade
              // over `.searchCurrentMark`'s `color: var(--search-current-text)`
              // (an inline `style` always beats a class), leaving illegible
              // text on the bright `--search-current` background for
              // whatever token colour didn't happen to already be dark/light
              // enough. `.searchMatchMark` (below) keeps it: THAT background
              // (`--search-match`) is deliberately muted/pale specifically so
              // the token's own colour keeps reading through it.
              <mark key={i} className={styles.searchCurrentMark}>
                {body}
              </mark>
            ) : t.mark === 'pending' ? (
              // The identifier a click is waiting on (`lib/usePendingMark.ts`).
              <span key={i} className={styles.pendingMark} style={t.color ? { color: t.color } : undefined}>
                {body}
              </span>
            ) : t.mark === 'ref' ? (
              // The call / use site a Calls / Usages peek was opened for (`lib/refMarks.ts`).
              <mark key={i} className={styles.refMark} style={t.color ? { color: t.color } : undefined}>
                {body}
              </mark>
            ) : (
              <mark key={i} className={styles.searchMatchMark} style={t.color ? { color: t.color } : undefined}>
                {body}
              </mark>
            );
          const after = t.content.length > 0 ? dotsAfter(offset, i) : null;
          return after ? (
            <Fragment key={i}>
              {piece}
              {after}
            </Fragment>
          ) : (
            piece
          );
        })}
      </>
    );
  }
  if (!src) return <>{withGlyphs(text, 0, glyphs)}</>;
  let offset = 0;
  return (
    <>
      {leading}
      {src.map((t, i) => {
        const body = withGlyphs(t.content, offset, glyphs);
        offset += t.content.length;
        const piece = (
          <span key={i} style={t.color ? { color: t.color } : undefined}>
            {body}
          </span>
        );
        const after = t.content.length > 0 ? dotsAfter(offset, i) : null;
        return after ? (
          <Fragment key={i}>
            {piece}
            {after}
          </Fragment>
        ) : (
          piece
        );
      })}
    </>
  );
}

/** A `modified` row's inline diff for ONE side (`TokenizedText`'s `inline`
 * prop, Issue #228 / docs/design.md §2 "行内差分"): the changed `ranges`
 * (`lib/inlineDiff.ts`, UTF-16 `[start, end)`, sorted), the tint class for
 * them (`styles.inlineRemoved`/`styles.inlineAdded`) and the underline class
 * for the part of a range past the line's leading whitespace
 * (`styles.inlineRemovedLine`/`styles.inlineAddedLine` — an indentation
 * change is tinted but never underlined). */
export interface InlineHighlight {
  ranges: InlineRange[];
  className: string;
  lineClassName: string;
}

/** Renders a line with `inline.ranges` wrapped in a tinted `<span>`: the
 * line is cut at every range boundary (Shiki tokens via `splitTokensAt`,
 * search matches via `clipMatches` — the same approach as the indent span
 * above), and each piece goes through `renderTokenizedContent`, so syntax
 * colours and `<mark>`s look the same inside and outside a range. The text
 * itself is untouched, so hover, copy and selection behave as before. */
function renderInline(text: string, tokens: ShikiLine | undefined, matches: LineSearchMatches | undefined, inline: InlineHighlight, glyphs: GlyphPiece[] | undefined, dots?: CallDot[]) {
  // A dot at the right end of a range goes after the range (outside its tinted background), as the
  // first thing of the piece that follows; the last range running to the line's end keeps it inside.
  const piece = (start: number, end: number, edges?: { startInclusive?: boolean; endExclusive?: boolean }) => {
    const [, fromStart] = splitTokensAt(tokens, start);
    const [inRange] = splitTokensAt(fromStart, end - start);
    return renderTokenizedContent(text.slice(start, end), inRange, clipMatches(matches, start, end), clipGlyphs(glyphs, start, end), clipDots(dots, start, end, edges));
  };
  const lead = leadingWhitespace(text).length;
  const out: ReactNode[] = [];
  let pos = 0;
  inline.ranges.forEach((r, i) => {
    if (r.start > pos) out.push(<Fragment key={`p${i}`}>{piece(pos, r.start, { startInclusive: i > 0 })}</Fragment>);
    // A range may run from the indentation into the body: only the part
    // past the leading whitespace is underlined.
    const body = Math.max(r.start, Math.min(r.end, lead));
    const next = inline.ranges[i + 1];
    const outsideFollows = r.end < text.length && (next === undefined || next.start > r.end);
    out.push(
      <span key={`r${i}`} className={inline.className}>
        {body > r.start && piece(r.start, body, { endExclusive: body === r.end && outsideFollows })}
        {body < r.end && <span className={inline.lineClassName}>{piece(body, r.end, { endExclusive: outsideFollows })}</span>}
      </span>,
    );
    pos = r.end;
  });
  if (pos < text.length) out.push(<Fragment key="tail">{piece(pos, text.length, { startInclusive: inline.ranges.length > 0 })}</Fragment>);
  return <>{out}</>;
}

/** Exported for `PeekPanel.tsx`'s own line rendering (a peek's body reuses
 * the same token-painting as an ordinary diff row, just outside this
 * file's virtualized grid — 段階 2b: `PeekPanel.tsx`'s own `PeekLine` now
 * DOES pass `matches` too, docs/design.md §20 "検索" 段階 2b "見せ方", the
 * same yellow/orange marks a diff row's own `Row` gets).
 *
 * `matches`, when non-empty, routes through `markTokens` — splitting
 * `tokens` (or, with no Shiki tokens at all, a single synthetic
 * `[{ content: text }]` "token", so highlighting works equally in a plain
 * (unhighlighted) display — docs/design.md §20 "検索" still applies with no
 * Shiki tokens at all) at each match boundary and wrapping the
 * matched pieces in `<mark>` (`.searchMatch`/`.searchCurrent`,
 * SplitDiff.module.css) — instead of the plain per-token `<span>` loop,
 * which stays the fast/common path for the vast majority of rows that have
 * no matches at all (most of the time, matches.length is 0).
 *
 * `indent`, when given (a `whitespace` row only — `Row`/`PeekLine` compute
 * it via `lib/indentSpan.ts`'s `indentDiff`, docs/design.md §2 "インデント
 * だけの変更"), splits the line into three zones instead of one: the
 * shared `commonPrefixLen` characters (plain text, no highlight — they
 * match the other side, rendered through `renderTokenizedContent` like
 * any other sub-line so a search match landing there still gets its own
 * `<mark>`), then `extra` (this side's own leftover indentation, possibly
 * empty — always with its whitespace glyphs, `showWhitespace` or not),
 * then the REST of the line (`text`/`tokens` sliced past that point via
 * `splitTokensAt`, through `renderTokenizedContent` again so the actual
 * code after the indentation keeps its normal syntax highlighting
 * untouched). `matches` is clipped+re-based to each zone's own window by
 * `clipMatches` before being handed to that zone's renderer — review b2:
 * a match straddling a zone boundary shows up (correctly marked) in every
 * zone it overlaps, rather than being dropped.
 *
 * `showWhitespace` (Issue #201, docs/design.md §2 "空白の記号") overlays glyphs
 * on the line's whitespace (`lib/indentSpan.ts`'s `glyphPieces`, computed on
 * the whole line and clipped to each zone/piece). The indent `extra` always
 * gets them. */
export function TokenizedText({
  text,
  tokens,
  matches,
  indent,
  inline,
  showWhitespace = false,
  dots,
}: {
  text: string;
  tokens: ShikiLine | undefined;
  matches?: LineSearchMatches;
  indent?: IndentHighlight;
  inline?: InlineHighlight;
  showWhitespace?: boolean;
  /** The call marks' dots of this line (docs/design.md §72, `lib/callMarks.ts`), UTF-16 offsets. */
  dots?: CallDot[];
}) {
  const hasExtra = !!indent && indent.extra.length > 0;
  // Boundaries (line start / end) are decided on the whole line; each zone
  // gets its clipped share. The indent `extra` shows glyphs even with
  // `showWhitespace` off (docs/design.md §2 "空白の記号").
  const all = showWhitespace || hasExtra ? glyphPieces(text) : undefined;
  const lineGlyphs = showWhitespace ? all : undefined;
  if (inline && inline.ranges.length > 0) return renderInline(text, tokens, matches, inline, lineGlyphs, dots);
  if (!indent || (indent.commonPrefixLen === 0 && indent.extra.length === 0)) {
    return renderTokenizedContent(text, tokens, matches, lineGlyphs, dots);
  }
  const at = indent.commonPrefixLen + indent.extra.length;
  const [, restTokens] = splitTokensAt(tokens, at);
  return (
    <>
      {renderTokenizedContent(
        text.slice(0, indent.commonPrefixLen),
        undefined,
        clipMatches(matches, 0, indent.commonPrefixLen),
        clipGlyphs(lineGlyphs, 0, indent.commonPrefixLen),
        clipDots(dots, 0, indent.commonPrefixLen),
      )}
      {indent.extra.length > 0 && (
        <span className={indent.extraClassName}>
          {renderTokenizedContent(indent.extra, undefined, clipMatches(matches, indent.commonPrefixLen, at), clipGlyphs(all, indent.commonPrefixLen, at), clipDots(dots, indent.commonPrefixLen, at))}
        </span>
      )}
      {renderTokenizedContent(text.slice(at), restTokens, clipMatches(matches, at, text.length), clipGlyphs(lineGlyphs, at, text.length), clipDots(dots, at, text.length))}
    </>
  );
}

/**
 * Issue #229 (docs/design.md §2 "Unified 表示" "行の見た目"): the cells
 * after the gutter of ONE Unified line — `base-number head-number
 * [sign] text` (`lib/diffColumns.ts`'s `unifiedRowColumns`). A `-` line (`side:
 * 'left'`) shows the base number and base text, a `+` line (`'right'`) the
 * head number and head text, and a `context`/`whitespace` row's one line
 * (`'both'`) both numbers and the HEAD text — for a `whitespace` row with
 * Split's own head-side indent marks (`indentAdded`). Shared
 * by `UnifiedRow`/`SinceViewedUnifiedRow` below and `PeekPanel.tsx`'s
 * `UnifiedPeekLine`, which each keep their own row element, gutter and
 * pointer handling (the same split `Row`/`SinceViewedRow`/`PeekLine` have).
 *
 * `plus` (the comment "+", already wired by the caller) goes in the number
 * cell of the line's own side — base for a `-` line, head otherwise.
 * `textDataSide` marks the text cell `data-side="right"` (hover, peek and
 * definition jumps only ever act on head text — `Row`'s own LEFT-cell doc),
 * which only a head line (`'right'`/`'both'`) may set. `matches` are this
 * line's own search matches, already picked by side
 * (`lib/unified.ts`'s `unifiedMatchShown`).
 */
export function UnifiedLineCells({
  row,
  side,
  leftTokens,
  rightTokens,
  matches,
  dots,
  showBaseNumber = true,
  signs,
  showWhitespace,
  baseNumClassName = '',
  headNumClassName = '',
  plus = null,
  baseDragMark = false,
  baseNumProps,
  headNumProps,
  textClassName = '',
  textDataSide = false,
  onTextMouseMove,
  onTextMouseLeave,
  markPath,
  markSurface = 'diff',
  markCardKey,
  oneNumber = false,
}: {
  /** The narrow screen's single number cell (docs/design.md §92; `SplitDiff` and `PeekPanel` hold the flag, so no line subscribes to the store). */
  oneNumber?: boolean;
  /** Where a click's pending mark would sit on this line's head text (`lib/usePendingMark.ts`): the
   * file's path (and for a peek card its key). Without `markPath` no mark is drawn. */
  markPath?: string;
  markSurface?: Exclude<PendingMarkSurface, 'fullFile'>;
  markCardKey?: string;
  row: DiffRow;
  side: UnifiedSide;
  leftTokens: ShikiLine | undefined;
  rightTokens: ShikiLine | undefined;
  matches: LineSearchMatches | undefined;
  /** The call marks' dots of this line (docs/design.md §72); only a head line (`side !== 'left'`) draws them. */
  dots?: CallDot[];
  /** Issue #489: draw the sign cell (the `showDiffSigns` setting). */
  signs: boolean;
  /** Issue #201: the `showWhitespace` setting (whitespace glyphs). */
  showWhitespace: boolean;
  /** `false` for a since-viewed line, whose base side (`viewed_text`) never
   * shows a number (§6, same as `SinceViewedRow`'s LEFT). */
  showBaseNumber?: boolean;
  baseNumClassName?: string;
  headNumClassName?: string;
  plus?: ReactNode;
  /** A drag's left end is on this context (`both`) line: its "+" is the
   * right one, so the base number cell shows an inert marker instead. */
  baseDragMark?: boolean;
  /** Pointer wiring of the base / head number cell (`lineNumberProps`). */
  baseNumProps?: ReturnType<typeof lineNumberProps>;
  headNumProps?: ReturnType<typeof lineNumberProps>;
  textClassName?: string;
  textDataSide?: boolean;
  onTextMouseMove?: (e: React.MouseEvent<HTMLDivElement>) => void;
  onTextMouseLeave?: () => void;
}) {
  // The narrow screen (docs/design.md §92) draws ONE number cell: the base number of a `-` line, the head number of a `+` or context
  // line (`unifiedRowColumns`' `oneNumber`). It takes the pointer wiring and the "+" of the line's own side; a range tint or a
  // drag line aimed at either number lands on it.
  const line = side === 'left' ? row.left : row.right;
  const shownMatches = usePendingMarkMatches(matches, {
    surface: markSurface,
    path: markPath,
    line: side === 'left' ? undefined : row.right?.number,
    side: 'right',
    cardKey: markCardKey,
  });
  const whitespaceIndent =
    side === 'both' && row.kind === 'whitespace' && row.left && row.right ? indentDiff(row.left.text, row.right.text) : undefined;
  // Issue #228: a `-` line paints the LEFT ranges, a `+` line the RIGHT ones.
  const inlineDiff = side === 'both' ? null : rowInlineDiff(row);
  const inline: InlineHighlight | undefined = inlineDiff
    ? side === 'left'
      ? { ranges: inlineDiff.left, className: styles.inlineRemoved, lineClassName: styles.inlineRemovedLine }
      : { ranges: inlineDiff.right, className: styles.inlineAdded, lineClassName: styles.inlineAddedLine }
    : undefined;
  const numberCells = oneNumber ? (
    <div
      className={`${styles.num}${side === 'both' && row.kind === 'whitespace' ? ` ${styles.unifiedWsHead}` : ''}${(side === 'left' ? baseNumClassName : headNumClassName) ? ` ${side === 'left' ? baseNumClassName : headNumClassName}` : ''}${side === 'both' && baseNumClassName ? ` ${baseNumClassName}` : ''}`}
      {...(side === 'left' ? baseNumProps : headNumProps)}
    >
      {side === 'left' ? (showBaseNumber ? (row.left?.number ?? '') : '') : (row.right?.number ?? '')}
      {plus}
    </div>
  ) : (
    <>
      <div
        className={`${styles.num}${side === 'both' && row.kind === 'whitespace' ? ` ${styles.unifiedWsBase}` : ''}${baseNumClassName ? ` ${baseNumClassName}` : ''}`}
        {...baseNumProps}
      >
        {showBaseNumber && side !== 'right' ? (row.left?.number ?? '') : ''}
        {side === 'left' && plus}
        {baseDragMark && side === 'both' && <span className={`${styles.plus} ${styles.plusDragEnd}`} aria-hidden />}
      </div>
      <div
        className={`${styles.num}${side === 'both' && row.kind === 'whitespace' ? ` ${styles.unifiedWsHead}` : ''}${headNumClassName ? ` ${headNumClassName}` : ''}`}
        {...headNumProps}
      >
        {side !== 'left' ? (row.right?.number ?? '') : ''}
        {side !== 'left' && plus}
      </div>
    </>
  );
  return (
    <>
      {numberCells}
      {signs && <SignCell sign={unifiedSign(side)} side="unified" />}
      <div
        data-side={textDataSide && side !== 'left' ? 'right' : undefined}
        data-copy-side="unified"
        className={`${styles.text}${textClassName ? ` ${textClassName}` : ''}`}
        onMouseMove={onTextMouseMove}
        onMouseLeave={onTextMouseLeave}
      >
        {line && (
          <TokenizedText
            showWhitespace={showWhitespace}
            text={line.text}
            tokens={side === 'left' ? leftTokens : rightTokens}
            matches={shownMatches}
            dots={side === 'left' ? undefined : dots}
            inline={inline}
            indent={
              whitespaceIndent
                ? { commonPrefixLen: whitespaceIndent.commonPrefixLen, extra: whitespaceIndent.rightExtra, extraClassName: styles.indentAdded }
                : undefined
            }
          />
        )}
      </div>
    </>
  );
}

/**
 * The declaration gutter's own background, matching the row's LEFT cell so
 * a removed/modified row's red block runs edge to edge into the gutter
 * instead of leaving a bare strip beside it (docs/design.md §7, "余白列" —
 * the gutter is drawn as part of the row's existing color blocks, not a
 * separate neutral column). An added row's left cell has no
 * content of its own, but — see `.rowAdded .textLeft`/`.numLeft` in
 * SplitDiff.module.css — that paints `--diff-context-bg`, NOT
 * `--diff-empty-bg` (`.emptyHalf`'s rule loses the cascade there: both
 * rules have two classes' worth of specificity, but `.rowAdded .textLeft`
 * is more specific by selector structure and so always wins regardless of
 * source order). So an added row's gutter, like a context row's, needs no
 * override at all — `.gutter`'s own base background already IS
 * `--diff-context-bg`, matching both. */
function gutterBgClass(kind: RowKind): string {
  switch (kind) {
    case 'removed':
    case 'modified':
    case 'whitespace':
      return styles.gutterRemovedBg;
    case 'added':
    case 'context':
      return '';
  }
}

/** Review a9: shallow `Range[]` equality (same length, same `start`/`end`
 * pairs in order) — used to tell whether `activeSinceViewedUnits`'
 * `d.segments.slice(1)` (a fresh array every render regardless of whether
 * `d` itself changed) actually differs, rather than always treating it as
 * "changed" by reference alone. */
function sameRanges(a: Range[], b: Range[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((r, i) => r.start === b[i].start && r.end === b[i].end);
}

/** Every row a unit occupies (all of its segments) — what the cursor bar
 * and the hover tint cover, starting on the same row as its ▾. */
function visibleUnitRows(unit: DeclEntry): Set<number> {
  const set = new Set<number>();
  for (const seg of unit.segments) for (let i = seg.start; i < seg.end; i++) set.add(i);
  return set;
}

/**
 * Watches ONE open chain and pops its innermost trailing run of VIEWED (or
 * simply non-reviewable) links the moment a Viewed TICK makes that run
 * longer (2026-09-19, replacing the earlier "whole chain closes once
 * everything's viewed" rule — from the real app: "the innermost link
 * closes as soon as it is viewed, and the close cascades outward through
 * links that are already viewed"; a link outside the diff has no checkbox
 * at all, so it counts as already handled rather than blocking the
 * cascade — see `lib/peekChain.ts`'s own doc on `viewedSuffixStart`).
 * `viewedSuffixStart` computes WHAT would close; this decides WHETHER
 * anything should, and calls `onCloseAt(row, newLength)` — the SAME
 * callback a card's own × or a Ctrl+click toggle uses (`closeAt`'s
 * `chain.slice(0, depth)`, which already deletes the row's `peeks` entry
 * once empty) — only when it does. Renders nothing.
 *
 * Mounted once per entry of `SplitDiff`'s own `peeks` map, OUTSIDE the
 * virtualizer (see the render below) rather than living inside `PeekStack`/
 * `PeekPanel`: a chain's links can span several files, and a link outside
 * the visible window (`lib/peekChain.ts`'s `PEEK_WINDOW`) collapses into a
 * band that mounts no `PeekPanel` at all — putting the watch there would
 * stop it the instant the chain grows past the window, or scrolls out of
 * the virtualizer's own range. One `PeekChainWatcher` per row, always
 * mounted for as long as the chain itself is open, has neither problem.
 *
 * `useChainViewed` (`lib/useChainViewed.ts`) does the actual cross-file
 * subscribing; this only has to turn its result into an edge, and — unlike
 * the single-boolean version this replaces — has THREE hazards to guard
 * against, all handled by `prevRef` holding the whole `{ chain, viewed }`
 * pair rather than one derived boolean:
 *
 *  - **Mount guard**: the very first observation must never act, whether
 *    for a freshly opened chain or one just reshaped by an open/close/
 *    return (see below) — a chain opened on an already-viewed declaration
 *    has to stay open until something changes AFTER that. `prevRef`
 *    starts at the CURRENT `{ chain, viewed }` (not a sentinel), so the
 *    first effect run always compares equal to itself and no-ops (there's
 *    no index where a same-array `viewed[i]` could read as "ticked" —
 *    see the tick guard just below).
 *  - **Chain-identity guard**: only an actual Viewed tick may trigger the
 *    cascade — an open/close/return producing a NEW `chain` array
 *    (`openAt`/`closeAt`/`returnTo` never mutate the old one in place)
 *    must not, even though `viewed`'s VALUES can look exactly like a
 *    cascade-worthy change. Concretely (reproduced in the real app on a
 *    5-link chain with only the innermost unviewed): × on that innermost
 *    card, or clicking a band to "return to this peek", drops it from
 *    `chain` — and the new innermost link, one level out, may already be
 *    viewed. Without this guard, that single × would read as "the
 *    innermost just became viewed" and cascade straight through the rest
 *    of an already-viewed chain, wiping the whole thing instead of just
 *    the one card the reader closed. `prev.chain !== chain` catches this:
 *    a tick never replaces `chain`'s own array (it only patches the
 *    declaration's cached `DeclEntry` / file-list `DeclSummary` that
 *    `useChainViewed` reads), so a
 *    changed reference unambiguously means "the chain was reshaped, not
 *    ticked" and the cascade is skipped for that render — the reshape
 *    itself (closeAt/returnTo) already applied whatever length change was
 *    intended, and nothing here should second-guess it.
 *    (The identity guard itself has no test of its own —
 *    `PeekChainWatcher.dom.test.ts` covers the tick guard below — so the
 *    two scenarios above are worked-through cases instead: (1) × on the innermost unviewed card of `[true, true,
 *    false]` calls `onCloseAt(row, 2)` from the CLICK handler itself, not
 *    from this watcher — the resulting `chain` is a new `[true, true]`
 *    array, this watcher's next run sees `prev.chain !== chain` and skips,
 *    leaving exactly that two-link prefix open, no further cascade; (2) a
 *    band's "return to this peek" on a fully-viewed prefix behaves
 *    identically — `returnTo` likewise produces a new array, so the
 *    watcher never even evaluates `viewedSuffixStart` against it that
 *    render.)
 *  - **Tick guard**: a cascade is triggered by a TICK, and ONLY a tick —
 *    some index `i` with `prev.viewed[i] === false && viewed[i] === true`
 *    (`lib/peekChain.ts`'s `wasTicked`). Anything else — an UNTICK, a
 *    no-op re-render, or a link's Viewed resolving for the first
 *    time (`'unknown'` becoming a real value, see the paragraph on the
 *    "from" side below; a non-reviewable link is `null` from the start,
 *    see the all-`null`-chain paragraph) — leaves the chain exactly as it
 *    is. This is deliberately NOT "did `viewedSuffixStart`'s result
 *    change" or "did any value change": both of those still fire on an
 *    UNTICK. Bug, reproduced in the real app (2026-09-19): peek `Outside`
 *    (in the diff, already ticked) from `uses.go`, then `store.Memory`
 *    inside it (not in the diff, no checkbox) — chain `[Outside, Memory]`,
 *    `viewed = [true, null]`, open and stays (mount guard). UNTICK
 *    `Outside`: `viewed` becomes `[false, null]`; `viewedSuffixStart`
 *    still returns `1` (the trailing `null` still pops on its own), so a
 *    naive "did the suffix start move" check reads that as "close down to
 *    1" and drops the `Memory` card — from an UNTICK, which must never
 *    remove a card the reader is still looking at. Requiring a genuine
 *    `false → true` transition at some index rules this out categorically:
 *    an untick only ever produces `true → false` transitions, never the
 *    reverse, so `wasTicked` is `false` for it and nothing closes.
 *
 *    The "from" side must be a REAL `false`, not an `'unknown'` (Issue
 *    #612, docs/design.md §10): a link's Viewed is read from its file's
 *    `FileDiff`, then the file list, and is `'unknown'` while neither has
 *    it — never from the `DeclRef`'s frozen `viewed`, which comes from the
 *    long-lived Calls response and can be stale. Otherwise a frozen `false`
 *    meeting the real `true` when the `FileDiff` arrived read as a tick and
 *    closed the card the reader had just opened.
 *
 * A chain made ENTIRELY of non-reviewable links (every `viewed[i] ===
 * null`, e.g. every peek in it is of a file outside the diff or of an
 * unchanged declaration) never auto-closes on its own, even though
 * `viewedSuffixStart([null, ...])` itself resolves to `0` — trivially so
 * now, given the tick guard above:
 * `wasTicked` needs an actual `false` in `prev.viewed`, and such a chain's
 * `viewed` is exactly the same `null`s on every single render forever
 * (nothing can ever tick a checkbox that was never shown in the first
 * place — for a link outside the diff the `null` is a frozen property of
 * its `DeclRef` snapshot, which no query settling ever changes; see
 * `lib/decls.ts`'s `liveDeclState` and `lib/useChainViewed.ts`'s own doc —
 * a `!decl.in_diff` link is never even queried), so there is never a
 * `false` for any index to transition FROM. An `unchanged` link's `null`
 * comes from its LIVE status instead (`chainLinkViewed`), so an edit that
 * makes it `modified` turns it into a real `false` — a later tick of it is
 * then a genuine `false → true`.
 */
export function PeekChainWatcher({
  sessionId,
  row,
  chain,
  onCloseAt,
}: {
  sessionId: number;
  row: number;
  chain: PeekChain;
  onCloseAt: (row: number, depth: number) => void;
}) {
  const viewed = useChainViewed(sessionId, chain);
  const prevRef = useRef({ chain, viewed });
  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { chain, viewed };
    if (prev.chain !== chain) return; // Reshaped (open/close/return), not ticked — see doc comment above.
    if (!wasTicked(prev.viewed, viewed)) return; // Mount, an untick, or any other non-tick change — never cascade.
    const newLength = viewedSuffixStart(viewed);
    if (newLength < chain.length) onCloseAt(row, newLength);
  }, [chain, viewed, row, onCloseAt]);
  return null;
}

/** The `.rangeLine` element's classes for one slice (docs/design.md §7
 * 「範囲線」, `lib/declRange.ts`). */
function rangeLineClassName(line: RangeLine): string {
  return `${styles.rangeLine}${line.top === 'anchor' ? ` ${styles.rangeTopAnchor}` : line.top === 'cap' ? ` ${styles.rangeTopCap}` : ''}${
    line.bottom === 'ball' ? ` ${styles.rangeBottomBall}` : ''
  }`;
}

interface RowProps {
  row: DiffRow;
  leftTokens: ShikiLine | undefined;
  rightTokens: ShikiLine | undefined;
  columns: string;
  /** Issue #489: the sign cells (the `showDiffSigns` setting, read once by `SplitDiff`). */
  signs: boolean;
  /** Issue #201: the `showWhitespace` setting (whitespace glyphs). */
  showWhitespace: boolean;
  style: CSSProperties;
  /** This row's *virtual* index — its position in the `DisplayItem[]`
   * passed to `useVirtualizer` (NOT `row`'s index in `rows`, which a fold
   * can make a different number) — set as `data-index` so TanStack
   * Virtual's `ResizeObserver` (installed via `measureRef`) can map the
   * measured DOM node back to the virtual item it resized. */
  index: number;
  /** `virtualizer.measureElement` from the parent, attached as this row's
   * `ref` so its *actual* rendered height (which now varies with wrapped
   * line count) feeds back into the virtualizer instead of the constant
   * `estimateSize`. */
  measureRef: (node: HTMLDivElement | null) => void;
  /** Set only for the row that anchors a (non-folded) declaration unit —
   * see `decls.ts`'s `anchorRow`. Draws the ▾ fold toggle in the gutter and
   * floats `DeclControls` over the row's right edge. */
  anchorUnit?: DeclEntry;
  path?: string;
  onToggleFold?: (entry: DeclEntry) => void;
  onToggleDeclViewed?: (key: string, viewed: boolean) => void;
  /** This row belongs to the selected declaration unit (the durable
   * cursor — every row of the unit, not just its anchor, gets the 2px
   * accent bar). Computed once per unit by `SplitDiff`, so only the rows
   * of the previously and newly selected units ever re-render on a
   * selection change. */
  current?: boolean;
  /** A genuine click (not a text-selection drag, see `onRowMouseUp`)
   * anywhere on this row except its own controls: `SplitDiff` resolves the
   * row to its unit and moves the cursor there without scrolling. */
  onSelectRow?: (rowIndex: number) => void;
  /** Pointer enters (`rowIndex`) / leaves (`null`) this row. `SplitDiff`
   * turns that into `hovered` on every row of the same unit, so the hover
   * tint covers exactly what a click would select. */
  onHoverRow?: (rowIndex: number | null) => void;
  /** This row belongs to the unit under the pointer — tinted as a whole,
   * like the cursor bar. */
  hovered?: boolean;
  /** M3 段階 4 (docs/design.md §11, "着地点を光らせる"):
   * this row belongs to the unit an explicit jump/`[`/`]` just landed on
   * (`selection.unfold` — n/p/j/k/row click never set this at all, PR
   * #11's decision to drop their own flash stands). `'on'` the instant it
   * lands, `'out'` once the hold ends and it's fading — see
   * `SplitDiff.module.css`'s own `.rowFlash`/`.rowFlashOut` doc for why
   * two classes instead of one. `undefined` outside that window. */
  flash?: 'on' | 'out';
  /** This row's index into `rows` (not the virtual index), for
   * `onSelectRow`. */
  rowIndex: number;
  /** M3 stage 3: the pointer moved within a text cell that has an
   * identifier to offer — `SplitDiff` feeds this straight into
   * `lib/useHoverIdentifier.ts`'s dwell tracking. Omitted (not just
   * `undefined`-called) when hover isn't available at all (LSP not ready,
   * or a non-Go file) — see `SplitDiff`'s own `onIdentifierHover`. Only
   * ever invoked with `side: 'right'` in practice: the RIGHT cell is the
   * only one wired up below at all (see this file's own comment on the
   * left cell for why). `side` stays part of the signature (rather than
   * being dropped) since `IdentifierTarget`/`HoverTooltip` still carry it
   * for bookkeeping. */
  onIdentifierHover?: (side: 'left' | 'right', line: number, lineText: string, cellEl: HTMLElement, clientX: number, clientY: number) => void;
  /** The pointer left the right-hand text cell — cancels whatever
   * `onIdentifierHover` above left in flight (a dwell timer, or a
   * trailing-edge throttle replay), same condition as `onIdentifierHover`
   * (present exactly when hover is available at all) and attached to the
   * SAME element. This is what actually catches the pointer moving off a
   * row and straight into a peek card rendered right below it: the card
   * sits INSIDE this grid, so it never crosses `.grid`'s own
   * `onMouseLeave` — see `lib/useHoverIdentifier.ts`'s own doc on
   * `onLeave` for why a container-level handler alone isn't enough. */
  onIdentifierLeave?: () => void;
  /** M3 stage 3/4: a Ctrl/Cmd+click (`intent: 'peek'`) or Ctrl/Cmd+Shift+click
   * (`intent: 'jump'`, M3 段階 4) resolved to a specific text cell — see
   * `onRowMouseUp` below, which checks the modifier BEFORE `onSelectRow`
   * so a peek/jump click never also moves the cursor. Only ever called
   * with `side: 'right'`, same reasoning as `onIdentifierHover` above. */
  onIdentifierClick?: (
    rowIndex: number,
    side: 'left' | 'right',
    cellEl: HTMLElement,
    clientX: number,
    clientY: number,
    /** `'usages'` for an Option+click (docs/design.md §12): the Usages root, no definition asked. */
    intent: 'peek' | 'jump' | 'usages',
    /** `'implementation'` for a Ctrl/Cmd+Option+click (docs/design.md §10 「実装へのピークとジャンプ」). */
    kind: LspTargetKind,
  ) => void;
  /** M4 段階 3b (docs/design.md §16 "行コメント"): which side(s) of this
   * row accept a "+" (`lib/comments.ts`'s `commentableRows`) — `undefined`
   * while comments are held (`SessionInfo.remote_head != null`) or this
   * row isn't commentable at all, in either case rendering no button. */
  commentSides?: CommentableSides;
  /** The "+"'s label where it is not a comment's (the Develop changes' note, docs/design.md §103). */
  plusLabel?: string;
  /** Opens the shared draft editor at `(side, line)` — see `onOpenComment`
   * in `SplitDiff`'s own body. Always provided together with
   * `commentSides`. */
  onOpenComment?: (side: DiffSide, line: number) => void;
  /** M4 段階 4b / #374 (docs/design.md §16 "スレッド", "複数行の作成"): the
   * side whose number cells get the `.numRange` tint — a NEW draft's own
   * side while it has a range, or the side being dragged — `undefined`
   * when there's neither. */
  rangeSide?: DiffSide;
  /** Whether THIS row falls within the range being shown (`SplitDiff`'s
   * own `tintIndices`) — tints the `rangeSide` half's number cell with
   * `--selected-bg` (`.numRange`), same visual as the mock's
   * `numRangeMark`. */
  inRange?: boolean;
  /** Pointerdown on this row's "+" (#374) — `SplitDiff` starts the
   * range-drag loop (`lib/rangeDrag.ts`) from it; the click that follows a
   * release inside the threshold still opens the draft through
   * `onOpenComment`. Always provided together with `onOpenComment`. */
  onPlusPointerDown?: (e: ReactPointerEvent<HTMLElement>, side: DiffSide, rowIndex: number) => void;
  /** The side whose "+" stays shown on THIS row without a hover: while a "+"
   * drag runs, the pressed row's dragged side (the grid's `data-range-drag`
   * hides the hover ones; as on GitHub the "+" doesn't follow the pointer);
   * otherwise the last-chosen line of the line-number selection. */
  keptPlusSide?: DiffSide;
  /** This row's part of the vertical line drawn along the dragged range
   * (`lib/rangeDrag.ts`'s `dragLineFor`), in the dragged side's number cell. */
  dragLine?: DragLine;
  /** Pointerdown on one of this row's line-number cells (#374, docs/design.md
   * §16 "行番号の選択") — `SplitDiff` starts the line-number selection
   * (`lib/rangeDrag.ts`) from it. Provided together with `onOpenComment`. */
  onNumPointerDown?: (e: ReactPointerEvent<HTMLElement>, side: DiffSide, rowIndex: number) => void;
  /** docs/design.md §20 "検索": every search match on THIS row (both sides
   * combined — split by `side` below), in a STABLE reference
   * (`lib/useSearch.ts`'s `matchesForRow`, or the module-level
   * `EMPTY_SEARCH_MATCHES` constant) so a row with no matches — almost
   * every row, almost always — never sees a fresh `[]` identity and never
   * re-renders just because SOME OTHER row's matches changed (`Row`'s own
   * `memo`). `undefined`/omitted has the same effect as `EMPTY_SEARCH_MATCHES`
   * (no highlighting) — `SplitDiff`'s own render loop always passes one or
   * the other explicitly, `PeekPanel.tsx`'s reuse of the same row-painting
   * pieces (`TokenizedText`) never wires this in at all.
   *
   * Which of these (if any) is "current" is deliberately NOT a prop —
   * `Row` reads it itself, directly off the store (`useAppStore(s =>
   * currentInRow(searchMatches, s.searchCurrent))`, below), rather than
   * receiving it from `SplitDiff`'s own render loop. `lib/search.ts`'s
   * `currentInRow` returns a content-comparable primitive (not a fresh
   * object), so zustand's default equality skips re-rendering every OTHER
   * row whenever "current" merely steps elsewhere — the perf reason this
   * whole file consumes `SearchResults` (never anything "current"-shaped)
   * from context at all. */
  /** The call sites of a Calls peek opened from this file's rows (`PeekLink.siteMarks` of a chain's first link, 1-based
   * lines of this file's head side): the line's film and the identifier's range, until the peek
   * closes (docs/design.md §10 / §12). Absent = none. Stable while the open peeks are. */
  refMarks?: CharRange[];
  /** The call marks (docs/design.md §72) of this row's head-side line, picked by its line number from the
   * file's marks (`callMarksByLine`); a stable reference per line. Absent = none (a since-viewed row never gets any). */
  callMarks?: readonly CallMark[];
  searchMatches?: LineSearchMatch[];
  /** Issue #113 s2 (docs/design.md §6 "トグル"): `anchorUnit`'s own `from
   * viewed`/`from base` pill, when `sinceViewedByKey` confirms it has one —
   * `null` otherwise. Only ever set alongside `anchorUnit` (a unit with
   * this pill active — expanded AND showing `from viewed` — never reaches
   * `Row` at all; `lib/sinceViewed.ts`'s `applySinceViewed` replaces its
   * anchor row with `SinceViewedHeaderRow` instead — so whenever this IS
   * set, the unit is either `from base`-toggled or folded (a folded unit
   * never reaches `Row` either, so in practice always the former), and this
   * pill reads `from base`). */
  sinceViewed?: SinceViewedToggleProps | null;
  /** Issue #165 (docs/design.md §7 「範囲線」): this row's slice of its
   * unit's range line (`lib/declRange.ts`'s `computeRangeLines`), or
   * `null`/omitted when the row draws none. */
  rangeLine?: RangeLine | null;
}

/** One diff row. Memoized so that, during virtualized scrolling, only the
 * rows entering/leaving the overscan window actually re-render — the vast
 * majority of visible rows keep the exact same props frame to frame. */
const Row = memo(function Row({
  row,
  leftTokens,
  rightTokens,
  columns,
  signs,
  showWhitespace,
  style,
  index,
  measureRef,
  anchorUnit,
  path,
  onToggleFold,
  onToggleDeclViewed,
  current = false,
  onSelectRow,
  onHoverRow,
  hovered = false,
  flash,
  rowIndex,
  onIdentifierHover,
  onIdentifierLeave,
  onIdentifierClick,
  commentSides,
  plusLabel: plusLabelProp,
  onOpenComment,
  rangeSide,
  inRange = false,
  onPlusPointerDown,
  keptPlusSide,
  dragLine,
  onNumPointerDown,
  searchMatches = EMPTY_SEARCH_MATCHES,
  refMarks,
  callMarks,
  sinceViewed = null,
  rangeLine = null,
}: RowProps) {
  const t = useT();
  const plusLabel = plusLabelProp ?? t('diff.addComment');
  // docs/design.md §20 "検索": which of THIS row's own `searchMatches` (if
  // any) is "current" — read directly off the store (see
  // `RowProps.searchMatches`'s own doc), not received as a prop.
  const currentKey = useAppStore((s) => currentInRow(searchMatches, s.searchCurrent));
  const { side: currentSearchSide, start: currentSearchStart } = parseCurrentInRow(currentKey);
  // Split once into left/right (a `'both'` match — a context row — applies
  // to both), each converted to `TokenizedText`'s own `LineSearchMatches`
  // shape, `current` resolved by comparing against the two plain
  // primitives above rather than an object identity. Both stay `undefined`
  // (not `[]`) when `searchMatches` is empty — `TokenizedText` treats an
  // empty/`undefined` `matches` identically (its fast, common path), so
  // this only ever allocates for a row that actually has a match.
  const leftSearch: LineSearchMatches | undefined =
    searchMatches.length > 0
      ? searchMatches
          .filter((m) => m.side === 'left' || m.side === 'both')
          .map((m) => ({ start: m.start, end: m.end, current: m.side === currentSearchSide && m.start === currentSearchStart }))
      : undefined;
  const rightSearchHits: LineSearchMatches | undefined =
    searchMatches.length > 0
      ? searchMatches
          .filter((m) => m.side === 'right' || m.side === 'both')
          .map((m) => ({ start: m.start, end: m.end, current: m.side === currentSearchSide && m.start === currentSearchStart }))
      : undefined;
  const refLine = !!refMarks && !!row.right && refLineHit(refMarks, row.right.number);
  const rightRefSearch = refLine && row.right ? withRefMatches(rightSearchHits, refMatchesForLine(refMarks, row.right.number, row.right.text)) : rightSearchHits;
  const rightSearch = usePendingMarkMatches(rightRefSearch, { surface: 'diff', path, line: row.right?.number, side: 'right' });
  // docs/design.md §2 "インデントだけの変更" (Issue #162): a `whitespace`
  // row always has both `left`/`right` (see `RowKind::Whitespace`'s own
  // doc), so this only ever computes for real — the `row.left &&
  // row.right` guard is defensive, matching every other place in this
  // component that narrows an `Option` before touching it.
  const whitespaceIndent =
    row.kind === 'whitespace' && row.left && row.right ? indentDiff(row.left.text, row.right.text) : undefined;
  // Issue #228 (docs/design.md §2 "行内差分"): a `modified` row's changed
  // ranges (`null` = painted whole-row); cached per row object.
  const inlineDiff = rowInlineDiff(row);
  // The margin-column's own
  // current-match indicator — docs/design.md §20 "検索": 「いま」の行は
  // 余白列に同じ色（`--search-current`）の
  // 縦線. True whenever THIS row holds the current match at all
  // (either side — `currentSearchSide`/`currentSearchStart` are only ever
  // set for the one row that does).
  const hasCurrentSearchMatch = currentSearchSide !== null;
  // "Click" = mouseup with no text selected and the pointer within a few
  // px of where it went down — so dragging to select/copy code, and
  // double-clicking a word, never move the cursor.
  const downAt = useRef<{ x: number; y: number } | null>(null);
  const onRowMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    // M3 段階 4: Ctrl/Cmd+Shift+mousedown, left alone, is also the
    // browser's own "extend the text selection from the existing caret"
    // gesture — at mouseup that leaves `window.getSelection()` non-
    // collapsed, so `onRowMouseUp` below bails out before ever checking
    // `isPeekModifier`, and the jump silently never fires (only reproduces
    // once something on the page already has a caret/selection — the FIRST
    // Ctrl+Shift+click of a session has nothing to extend yet, which is why
    // this hid for a while). Suppressing the default here, for exactly this
    // modifier combination, stops that selection from ever starting — a
    // plain click, a plain Shift+click, and a bare Ctrl/Cmd+click (peek)
    // must all keep their native behavior, so this only applies when BOTH
    // the peek modifier and Shift are held.
    if (isPeekModifier(e) && e.shiftKey) e.preventDefault();
    downAt.current = { x: e.clientX, y: e.clientY };
  };
  const onRowMouseUp = (e: React.MouseEvent) => {
    const down = downAt.current;
    downAt.current = null;
    if (!down) return;
    if ((e.target as HTMLElement).closest('button, input, label')) return;
    if (Math.abs(e.clientX - down.x) > clickSlopPx() || Math.abs(e.clientY - down.y) > clickSlopPx()) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    // The peek modifier is Cmd on macOS, Ctrl elsewhere (`isPeekModifier`)
    // — a plain `e.ctrlKey || e.metaKey` would ALSO fire on a macOS
    // Ctrl+click, which is the OS's own "open context menu" gesture: both
    // would fire at once. docs/design.md §7: 修飾キー付きのクリックでは
    // 選択しない — resolved and
    // dispatched here, BEFORE `onSelectRow`, and returning unconditionally
    // afterwards so a peek click never ALSO moves the cursor, regardless
    // of whether a peek actually opens (no identifier under the pointer,
    // the cell has no `data-side` at all — the LEFT half, see below — or
    // the caller didn't wire `onIdentifierClick` at all, e.g. LSP
    // unavailable).
    if (isPeekModifier(e)) {
      const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-side]');
      // M3 段階 4: Shift held too means "jump", not "peek" — see
      // `onIdentifierClick` below and docs/design.md §11's Ctrl+Shift+click
      // jump source.
      if (cell) {
        onIdentifierClick?.(rowIndex, cell.dataset.side as 'left' | 'right', cell, e.clientX, e.clientY, e.shiftKey ? 'jump' : 'peek', isImplementationModifier(e) ? 'implementation' : 'definition');
      }
      return;
    }
    // Option+click: the identifier's usages become the Usages root (docs/design.md §12); like a
    // peek click, it never also moves the cursor.
    if (isUsagesModifier(e)) {
      const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-side]');
      if (cell) onIdentifierClick?.(rowIndex, cell.dataset.side as 'left' | 'right', cell, e.clientX, e.clientY, 'usages', 'definition');
      return;
    }
    // A tap on code on the narrow screen opens the peek like a Cmd/Ctrl+click (docs/design.md §92); a tap elsewhere (a line number) selects.
    if (isTapPeek(e)) {
      const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-side]');
      if (cell) {
        onIdentifierClick?.(rowIndex, cell.dataset.side as 'left' | 'right', cell, e.clientX, e.clientY, 'peek', 'definition');
        return;
      }
    }
    onSelectRow?.(rowIndex);
  };
  return (
    <div
      ref={measureRef}
      data-index={index}
      // docs/design.md §20 "検索"): the row's own index into
      // `FileDiff.rows` — `SearchBar.tsx`'s origin measurement (`data-row`,
      // not `data-index`: the latter is the VIRTUAL index, which shifts
      // every time a gap/fold changes and means nothing outside this
      // render). `RenderedDiff.tsx` already carries the rendered-mode
      // equivalent, `data-row-index`.
      data-row={rowIndex}
      // 2026-09-25 review, #131: tells `SearchBar.tsx`'s
      // `measureCurrentRowRect` (checking whether "いま" is genuinely ON
      // SCREEN right now) an ACTUAL content row apart from `GapRow`/
      // `FoldedRow` below, which reuse the very same `data-row` attribute
      // (their own fold's start row) purely so `computeSearchOrigin` has
      // SOMETHING to measure against when one of them sits at the screen's
      // top edge — without this, a match whose row happens to equal a
      // still-folded gap/declaration's own start row read as "visible"
      // off that placeholder's box, even though the reader can't actually
      // see the match's real content at all. `RenderedDiff.tsx`'s own
      // `RowItem` already carries this same marker for its own (originally
      // unrelated — sticky-strip) reasons; its `data-row-kind="gap"`/
      // `"folded"` on ITS OWN placeholders are what this mirrors.
      data-row-kind="row"
      // Review q1 (`lib/sinceViewedScrollAnchor.ts`): whether this row has a
      // RIGHT side at all — a plain deletion-only row (base-only, `d.right
      // === null`) is still `data-row-kind="row"` but disappears entirely
      // across a `from base` → `from viewed` toggle for a `since_viewed` unit
      // (the replacement only ever carries right-side rows through — see
      // `applySinceViewed`'s own doc), so it can't be re-found by `data-row`
      // afterward. Present only when true (never `data-row-right="false"`)
      // so a plain CSS/DOM attribute-selector presence check works the same
      // way `data-row`'s own `undefined` (folded/gap rows, above) does.
      data-row-right={row.right !== null || undefined}
      id={anchorUnit && path ? declDomId(path, anchorUnit.key) : undefined}
      className={`${styles.row} ${rowClassName(row.kind, inlineDiff !== null)}${refLine ? ` ${styles.rowRef}` : ''}${hovered ? ` ${styles.rowHovered}` : ''}${
        flash === 'on' ? ` ${styles.rowFlash}` : flash === 'out' ? ` ${styles.rowFlashOut}` : ''
      }`}
      style={{ ...style, gridTemplateColumns: columns }}
      // Hover and click are both tracked on the whole row — line-number
      // columns and the seam between the panes included — so neither
      // blinks out or dead-ends right in the middle. The fold toggle and
      // `DeclControls` inside are excluded by `onRowMouseUp`. (When an
      // inline-comment "+" lands in the line-number column later, it
      // simply takes precedence there the same way.)
      onMouseEnter={() => onHoverRow?.(rowIndex)}
      onMouseLeave={() => onHoverRow?.(null)}
      onMouseDown={onRowMouseDown}
      onMouseUp={onRowMouseUp}
    >
      {/* The durable 2px cursor bar, covering every row of the selected
          unit, not only its anchor (see `RowProps.current`) — declarations
          used to ALSO get a one-second "just jumped here" wash here
          (`.flashOverlay`, tinted `--selected-bg` on top of the row's own
          added/removed/context color), the same idea as the durable bar but
          transient. Removed 2026-09-19, from the real app: on a large
          declaration that's most of the screen, that wash competed with the
          diff's own colors for the whole second it lasted, hiding exactly
          which rows were added/removed — the one thing a diff pane exists
          to show. The bar alone already answers "where's the cursor";
          FILE-level flashes (`FileHeader`'s own `.flash`, FileTree's
          `.fileRowActive`) are unaffected — those answer a different
          question ("which file did I just jump to") and don't compete with
          any diff coloring of their own.

          A DIFFERENT, narrower flash came back 2026-09-20 (`RowProps.flash`
          above): an explicit jump/`[`/`]` landing reuses the exact same
          film `hovered` already applies (a 7% `box-shadow`, not a solid
          wash) — composing with the row's own colour instead of competing
          with it, so the 2026-09-19 removal's own complaint doesn't apply
          here. That film is drawn by `className` itself (`.rowFlash`/
          `.rowFlashOut`), not a child element, so there's nothing to render
          in this JSX for it. */}
      {current && <div className={styles.currentBar} aria-hidden />}
      <div
        className={`${styles.gutter} ${gutterBgClass(row.kind)}${hasCurrentSearchMatch ? ` ${styles.gutterSearchCurrent}` : ''}`}
      >
        {anchorUnit && (
          <button
            type="button"
            className={styles.gutterToggle}
            onClick={() => onToggleFold?.(anchorUnit)}
            aria-label={t('diff.decl.collapse')}
            title={t('diff.collapse')}
          >
            <Chevron open size={10} />
          </button>
        )}
      </div>
      <div
        className={`${styles.num} ${styles.numLeft}${dragLineClass(dragLine, 'left')}${rangeSide === 'left' && inRange ? ` ${styles.numRange}` : ''}${dragLineClass(dragLine, 'left')}`}
        {...lineNumberProps(onNumPointerDown, 'left', rowIndex, row.left !== null)}
      >
        {row.left?.number ?? ''}
        {/* M4 段階 3b: the "+" affordance, shown only while the pointer is
            over THIS half (the num cell or its text cell — CSS in
            SplitDiff.module.css, no JS hover tracking needed here) — a
            modified row never shows two at once because only one half is
            ever hovered. `commentSides.left` is already gated on the row
            actually having a `left` line at all (`commentableRows`), so no
            extra `row.left` check is needed here. */}
        {commentSides?.left && onOpenComment && row.left && (
          <button
            type="button"
            className={`${styles.plus}${keptPlusSide === 'left' ? ` ${styles.plusDragEnd}` : ''}`}
            onPointerDown={(e) => onPlusPointerDown?.(e, 'left', rowIndex)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onOpenComment('left', row.left!.number);
            }}
            title={plusLabel}
            aria-label={plusLabel}
          >
            <PlusIcon />
          </button>
        )}
      </div>
      {signs && <SignCell sign={splitSign(row.kind, 'left', row.left !== null)} side="left" />}
      {/* The LEFT cell deliberately carries no `data-side` and no
          `onMouseMove`/hover wiring at all — it's base/old content
          (`FileDiff.rows[].left`), and a language server only ever
          answers about the HEAD worktree (docs/design.md §8, "座標":
          位置は head 側の (行, 文字)). Hovering or Ctrl+clicking here has
          NOTHING for a language server to resolve against: on an
          unmodified line the two sides' line numbers coincide by luck,
          but on a genuinely modified line
          they diverge, and sending the base line number to an API that
          reads the head file either answers about the wrong line or 400s
          outright (a base line past the head file's own length). Omitting
          `data-side` here also means a Ctrl/Cmd+click landing on this
          cell finds no match via `closest('[data-side]')` above and
          simply does nothing — the correct behavior for a Removed row
          (no right side to peek/hover at all) falls out of this for
          free, needing no separate check. */}
      <div
        data-copy-side="left"
        data-copy-empty={row.left ? undefined : ''}
        className={
          row.left ? `${styles.text} ${styles.textLeft}` : `${styles.text} ${styles.textLeft} ${styles.emptyHalf}`
        }
      >
        {row.left && (
          <TokenizedText
            showWhitespace={showWhitespace}
            text={row.left.text}
            tokens={leftTokens}
            matches={leftSearch}
            inline={inlineDiff ? { ranges: inlineDiff.left, className: styles.inlineRemoved, lineClassName: styles.inlineRemovedLine } : undefined}
            indent={
              whitespaceIndent
                ? { commonPrefixLen: whitespaceIndent.commonPrefixLen, extra: whitespaceIndent.leftExtra, extraClassName: styles.indentRemoved }
                : undefined
            }
          />
        )}
      </div>
      <div
        className={`${styles.num} ${styles.numRight}${rangeSide === 'right' && inRange ? ` ${styles.numRange}` : ''}${dragLineClass(dragLine, 'right')}`}
        {...lineNumberProps(onNumPointerDown, 'right', rowIndex, row.right !== null)}
      >
        {row.right?.number ?? ''}
        {commentSides?.right && onOpenComment && row.right && (
          <button
            type="button"
            className={`${styles.plus}${keptPlusSide === 'right' ? ` ${styles.plusDragEnd}` : ''}`}
            onPointerDown={(e) => onPlusPointerDown?.(e, 'right', rowIndex)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onOpenComment('right', row.right!.number);
            }}
            title={plusLabel}
            aria-label={plusLabel}
          >
            <PlusIcon />
          </button>
        )}
      </div>
      {signs && <SignCell sign={splitSign(row.kind, 'right', row.right !== null)} side="right" />}
      <div
        data-side="right"
        data-copy-side="right"
        data-copy-empty={row.right ? undefined : ''}
        className={
          row.right
            ? anchorUnit
              ? `${styles.text} ${styles.textRight} ${sinceViewed ? styles.anchorTextRight : styles.anchorTextRightNarrow}`
              : `${styles.text} ${styles.textRight} ${styles.textRange}`
            : anchorUnit
              ? `${styles.text} ${styles.textRight} ${styles.emptyHalf} ${sinceViewed ? styles.anchorTextRight : styles.anchorTextRightNarrow}`
              : `${styles.text} ${styles.textRight} ${styles.emptyHalf} ${styles.textRange}`
        }
        onMouseMove={
          row.right && onIdentifierHover
            ? (e) => onIdentifierHover('right', row.right!.number, row.right!.text, e.currentTarget, e.clientX, e.clientY)
            : undefined
        }
        onMouseLeave={row.right && onIdentifierHover ? onIdentifierLeave : undefined}
      >
        {row.right && (
          <TokenizedText
            showWhitespace={showWhitespace}
            text={row.right.text}
            tokens={rightTokens}
            matches={rightSearch}
            dots={callDotsForLine(callMarks, row.right.text)}
            inline={inlineDiff ? { ranges: inlineDiff.right, className: styles.inlineAdded, lineClassName: styles.inlineAddedLine } : undefined}
            indent={
              whitespaceIndent
                ? { commonPrefixLen: whitespaceIndent.commonPrefixLen, extra: whitespaceIndent.rightExtra, extraClassName: styles.indentAdded }
                : undefined
            }
          />
        )}
      </div>
      {rangeLine && <div className={rangeLineClassName(rangeLine)} aria-hidden />}
      {anchorUnit && path && (
        <div className={styles.anchorControls}>
          <DeclControls
            status={anchorUnit.status}
            changed={anchorUnit.changed_since_viewed}
            viewed={anchorUnit.viewed}
            onToggleViewed={(viewed) => onToggleDeclViewed?.(anchorUnit.key, viewed)}
            sinceViewed={sinceViewed}
          />
        </div>
      )}
    </div>
  );
});

interface GapRowProps {
  /** The folded range this gap stands in for, as row indices into `rows`
   * (`hunks.ts`'s `Range`) — passed straight through to `onExpand` so the
   * caller doesn't need to look it back up. */
  gap: Range;
  /** How many declaration units' anchor rows this gap swallows (M2's
   * `hunks.ts` `anchors` option) — `undefined`/`0` for a plain gap with
   * none (a non-Go file, or one with no `unchanged` unit long enough to
   * fold), in which case the label is unchanged from before this existed.
   * Always `undefined` when `heading` (below) is set — a Markdown gap never
   * shows this count (see `hunks.ts`'s own doc on `headingRow`). */
  anchorCount: number | undefined;
  /** Issue #1200: the number of lines the gap actually hides, when it is not
   * `gap.end - gap.start` (a gap inside a since-viewed range, whose span can
   * include base-only rows that show nowhere there). */
  hiddenLines?: number;
  /** M4 "Markdown" k3b: set when this gap piece is the result of
   * `splitMarkdownGaps` splitting a longer gap at a section heading, and
   * starts with that heading's own row (`hunks.ts`'s `headingRow`) — drawn
   * ahead of the "⋯ N lines hidden" text, in the text colour and semibold
   * (docs/design.md §7), with `entry`'s own `DeclControls` floated at the
   * row's right edge exactly like an anchor `Row`'s (`entry.status ===
   * 'unchanged'` renders no badge/checkbox there already — see
   * `DeclControls`'s own doc — so nothing extra is needed here for an
   * unchanged section). `undefined` for an ordinary gap piece (today's
   * label, unchanged). */
  heading?: { entry: DeclEntry; text: string; onToggleViewed: (viewed: boolean) => void };
  /** Issue #850 (docs/design.md §2 "YAML の親キーのパス"): the key path
   * enclosing the first line after this gap (`spec.containers[0]`), or, in a
   * file with declaration units, the name of the declaration the gap ends
   * inside (`func Foo`; Issue #1031, §2 "gap の行の宣言の名前"), shown
   * at the row's left edge in muted monospace and cut from its END
   * (`spec.template.spec.contai…`) when the row is too narrow, so the keys
   * nearest the root stay. `undefined` / `''` draws nothing — a
   * file with neither, a top-level YAML line, or a gap at the end of the file. */
  outlinePath?: string;
  columns: string;
  style: CSSProperties;
  onExpand: (gap: Range, where: 'up' | 'down' | 'all') => void;
  /** docs/design.md §20 "検索"): matches hidden inside this
   * gap's own row range — `0` (never rendered) while the bar is closed or
   * there are none. `SplitDiff`'s render loop computes this via
   * `lib/useSearch.ts`'s `countInRowRange`. */
  matchCount?: number;
  /** Issue #1134 (docs/design.md §7 「範囲線」): the slice of a unit's range
   * line that runs flat through this gap (the unit continues on both sides),
   * or `null`. The row always reserves the line's right margin. */
  rangeLine?: RangeLine | null;
}

/**
 * The single fixed-height row standing in for a folded run of context rows
 * (a `{ type: 'gap' }` `DisplayItem`, see `hunks.ts`): "⋯ N lines hidden"
 * — plus, when `anchorCount` is given, "(K declarations)" (docs/design.md
 * §7, "unchanged の宣言は hunk gap に乗せる": an `unchanged`
 * declaration's rows are ordinary context now, so a gap can merge several
 * of them, and this is how many), or (M4 "Markdown" k3b, `heading` instead
 * of `anchorCount`) that section's own heading text ahead of the label —
 * plus ▲ (reveal `step` rows from the gap's own start — i.e. the top of the
 * folded region), ▼ (reveal from its end — the bottom), and "Expand all".
 * Unlike `Row`, this is never `measureRef`'d: its height is always exactly
 * `ROW_HEIGHT`, so `estimateSize` is already exact and there's nothing for a
 * `ResizeObserver` to correct.
 */
export const GapRow = memo(function GapRow({
  gap,
  anchorCount,
  hiddenLines,
  heading,
  outlinePath,
  columns,
  style,
  onExpand,
  matchCount = 0,
  rangeLine = null,
}: GapRowProps) {
  const t = useT();
  const hidden = hiddenLines ?? gap.end - gap.start;
  const hiddenText = anchorCount
    ? t('diff.gap.linesHiddenWithDecls', { n: hidden, k: anchorCount })
    : t('diff.gap.linesHidden', { n: hidden });
  return (
    <div
      className={styles.row}
      style={{ ...style, gridTemplateColumns: columns }}
      data-row={gap.start}
      // Not a real content row — see `Row`'s own `data-row-kind="row"` doc
      // (mirrors `RenderedDiff.tsx`'s own `RowItem`'s `"gap"`/`"folded"`).
      data-row-kind="gap"
    >
      <div
        className={
          (heading && heading.entry.status !== 'unchanged'
            ? `${styles.gapCell} ${styles.gapCellWithHeading}`
            : outlinePath
              ? `${styles.gapCell} ${styles.gapCellWithPath}`
              : styles.gapCell) + ` ${styles.gapCellRange}`
        }
      >
        {/* Issue #850 / #1031: the YAML path, or the declaration name, sits at
            the row's left edge, outside the centred block below, cut with an
            ellipsis at its end when narrow. */}
        {outlinePath && (
          <span className={styles.gapPath} title={outlinePath}>
            {outlinePath}
          </span>
        )}
        {/* The centred block (▲, label, ▼, Expand all): `display: contents`
            unless there is a path, when it is the grid's middle column. */}
        <div className={styles.gapCenter}>
          <button
            type="button"
            className={styles.gapButton}
            onClick={() => onExpand(gap, 'up')}
            aria-label={t('diff.gap.expandAbove')}
            title={t('diff.gap.expandAbove')}
          >
            ▲
          </button>
          {/* Counts are always plural ("1 lines", "1 declarations"), per
              docs/design.md §7 "件数の文言". */}
          {/* Issue #205: one line, the heading shrinks first; `title` holds the
              whole text (heading + count [+ matches]) for when it is cut. */}
          <span
            className={styles.gapLabel}
            title={[
              heading?.text,
              `⋯ ${hiddenText}`,
              matchCount > 0 ? `· ${t('common.matches', { n: matchCount })}` : undefined,
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {heading && <span className={styles.gapHeading}>{heading.text}</span>}
            <span className={styles.gapLines}>
              ⋯ {hiddenText}
            </span>
            {/* docs/design.md §20 "検索"): a small badge for
                matches hidden inside this collapsed range — the bar being
                open is already baked into `matchCount` itself (`SplitDiff`'s
                render loop passes `0` while closed), so no extra gate here. */}
            {matchCount > 0 && <span className={styles.searchMatchBadge}>{t('common.matches', { n: matchCount })}</span>}
          </span>
          <button
            type="button"
            className={styles.gapButton}
            onClick={() => onExpand(gap, 'down')}
            aria-label={t('diff.gap.expandBelow')}
            title={t('diff.gap.expandBelow')}
          >
            ▼
          </button>
          <button type="button" className={styles.gapExpandAll} onClick={() => onExpand(gap, 'all')}>
            {t('diff.gap.expandAll')}
          </button>
        </div>
      </div>
      {rangeLine && <div className={rangeLineClassName(rangeLine)} aria-hidden />}
      {heading && (
        <div className={styles.anchorControls}>
          <DeclControls
            status={heading.entry.status}
            changed={heading.entry.changed_since_viewed}
            viewed={heading.entry.viewed}
            onToggleViewed={heading.onToggleViewed}
          />
        </div>
      )}
    </div>
  );
});

interface FoldedRowProps {
  entry: DeclEntry;
  path: string;
  style: CSSProperties;
  /** Rows this fold hides, or `undefined` for a `segments: []` unit (a
   * declaration this diff has no rows for at all — as of #166 that's only
   * the header of a file whose diff is otherwise empty; see `decls.ts`'s
   * `anchorRow` doc): that renders the same row
   * minus both the "N lines hidden" text (there's nothing to un-hide) and
   * the ▸ toggle itself (there's nothing to expand back to either) — a
   * `segments: []` unit shows no "N lines hidden" text. */
  hiddenLines: number | undefined;
  /** False for every segment after the first of a unit with more than one
   * (rare — a moved declaration; see `core::decls::align`'s own doc):
   * every segment renders its own `FoldedRow`, but only ONE element may
   * ever own a given `key`'s DOM id, so only the first segment sets it —
   * the others render `id=undefined`, same visual row otherwise. Defaults
   * to `true` for the `segments: []` trailing-row case (always exactly one
   * `FoldedRow` per such unit, so it's unconditionally "first"). */
  hasDomId?: boolean;
  /** Replaces `declLabel(entry)` when given — a Markdown section's heading
   * source text (`## Options`), so a folded section reads the same as a gap
   * that starts at its heading (M4 "Markdown" k3b). */
  label?: string;
  onToggle?: () => void;
  onToggleViewed: (viewed: boolean) => void;
  /** docs/design.md §20 "検索"): matches hidden inside this
   * folded unit's own rows — `0`/omitted (never rendered) while the bar is
   * closed, there are none, or this is a `segments: []` unit (no rows to
   * search in the first place). */
  matchCount?: number;
  /** docs/design.md §20 "検索": THIS `FoldedRow` instance's own first
   * row (`data-row`, for `SearchBar.tsx`'s origin measurement) —
   * `undefined` for the `segments: []` case (no rows at all). Passed in by
   * the caller rather than computed here via `decls.ts`'s `anchorRow(entry)`
   * — `anchorRow` is the UNIT's overall first row (its first SEGMENT's
   * start), which is only correct for the FIRST of a multi-segment unit's
   * `FoldedRow`s (a rare "moved declaration" — `core::decls::align`'s own
   * doc): every segment after the first renders its own separate
   * `FoldedRow` for ITS OWN row range, and using the unit-wide `anchorRow`
   * for those too would tag every one of them with the FIRST segment's row
   * instead of their own. The caller already has each render's own
   * `DisplayItem`/segment start on hand (`displayItem.start` for the
   * virtualized case), which this just threads through. */
  rowStart?: number;
  /** Issue #113 s2 (docs/design.md §6 "トグル"): `entry`'s own `from viewed`/
   * `from base` pill, when `sinceViewedByKey` confirms it has one — `null`
   * otherwise. Shown regardless of fold state (unlike `Row`'s own — a
   * FOLDED `since_viewed` unit still needs this reachable, since folding
   * doesn't take it out of scope). */
  sinceViewed?: SinceViewedToggleProps | null;
}

/**
 * The single 22px row standing in for a collapsed declaration unit (M2) —
 * `▸ <kind> <name>` plus "⋯ N lines hidden" (when it actually hides rows)
 * and `DeclControls`. Visually distinct from `GapRow` (dashed border, plain
 * background) since the two mean different things: a `GapRow` is
 * incidental ("nothing changed here"), a `FoldedRow` is a reviewed *unit*
 * the user (or the default rule) chose to collapse — see
 * docs/design.md §7 for the visual rationale.
 *
 * Used both for a `{ type: 'folded' }` `DisplayItem` (virtualized, `style`
 * absolutely positions it like `Row`/`GapRow`) and for a `segments: []`
 * unit rendered as a plain trailing row after the virtualized grid (not
 * virtualized at all — see `SplitDiff`'s render) — `style` is simply
 * `{}` in the latter case, letting it lay out normally in flow.
 */
export const FoldedRow = memo(function FoldedRow({
  entry,
  path,
  style,
  hiddenLines,
  hasDomId = true,
  label,
  onToggle,
  onToggleViewed,
  matchCount = 0,
  rowStart,
  sinceViewed = null,
}: FoldedRowProps) {
  const t = useT();
  const selection = useSelectionFor(path);
  const focusUnit = useAppStore((s) => s.focusUnit);
  const current = selection.path === path && selection.decl === entry.key;
  const name = label ?? declLabel(entry, path);
  return (
    <div
      id={hasDomId ? declDomId(path, entry.key) : undefined}
      data-row={rowStart}
      // Not a real content row — see `Row`'s own `data-row-kind="row"` doc.
      data-row-kind="folded"
      className={[styles.foldRow, current ? styles.foldRowCurrent : ''].join(' ')}
      // A click on the row's own surface (not the ▸ or the Viewed checkbox)
      // puts the cursor on this unit without scrolling — the folded
      // counterpart of clicking a code cell (see `RowProps.onSelectRow`).
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button, input, label')) return;
        focusUnit(path, entry.key);
      }}
      style={style}
    >
      {hiddenLines !== undefined ? (
        <button
          type="button"
          className={styles.foldChevron}
          onClick={onToggle}
          aria-label={t('diff.decl.expand')}
          title={t('diff.expand')}
        >
          <Chevron open={false} size={10} />
        </button>
      ) : (
        <span className={styles.foldChevron} aria-hidden />
      )}
      <span
        className={styles.foldText}
        title={[
          name,
          hiddenLines !== undefined ? `⋯ ${t('diff.gap.linesHidden', { n: hiddenLines })}` : undefined,
          matchCount > 0 ? `· ${t('common.matches', { n: matchCount })}` : undefined,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <span className={styles.foldName}>{name}</span>
        {hiddenLines !== undefined && <span className={styles.foldLines}>⋯ {t('diff.gap.linesHidden', { n: hiddenLines })}</span>}
        {/* docs/design.md §20 "検索") — same badge as
            `GapRow`'s own, for matches hidden inside this folded unit. */}
        {matchCount > 0 && <span className={styles.searchMatchBadge}>{t('common.matches', { n: matchCount })}</span>}
      </span>
      <DeclControls
        status={entry.status}
        changed={entry.changed_since_viewed}
        viewed={entry.viewed}
        onToggleViewed={onToggleViewed}
        sinceViewed={sinceViewed}
      />
    </div>
  );
});

interface SinceViewedHeaderRowProps {
  item: SinceViewedHeaderItem;
  entry: DeclEntry | undefined;
  path: string;
  columns: string;
  style: CSSProperties;
  onToggleFold: (entry: DeclEntry) => void;
  onToggleDeclViewed: (key: string, viewed: boolean) => void;
  sinceViewedToggle: SinceViewedToggleProps;
  /** Review a3 (docs/design.md §6 "表示"): the SAME durable cursor bar/hover
   * tint/landing flash `Row`'s own `current`/`hovered`/`flash` give an
   * ordinary anchor row — this heading fully replaces that row while
   * active, so it needs the identical treatment, judged the same way
   * (`currentRows`/`hoveredRows`/`flashRows`) against the unit's own anchor
   * row index (`decls.ts`'s `anchorRow(entry)`) rather than anything this
   * item itself would otherwise have no row index for. */
  current?: boolean;
  hovered?: boolean;
  flash?: 'on' | 'out';
  /** Reports pointer enter (`unitAnchorRowIndex`) / leave (`null`) for the
   * SAME hover-tint pipeline `Row`'s own `onHoverRow` feeds — `SplitDiff`
   * resolves whichever row index it's given back to this same unit via
   * `unitAtRow`, so any one of the unit's own row indices works equally;
   * this hands over its anchor row's. */
  onHoverRow?: (rowIndex: number | null) => void;
  unitAnchorRowIndex: number | null;
  /** Issue #165: the heading's slice of the unit's range line (starts under
   * the same checkbox position as an anchor row's). */
  rangeLine?: RangeLine | null;
}

/**
 * Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "表示"): the
 * fixed-height (`FOLD_ROW_HEIGHT`) heading `lib/sinceViewed.ts`'s
 * `applySinceViewed` inserts at a `since_viewed` unit's own anchor position
 * — "⟲ Since last viewed — left: when you marked it Viewed · right: now",
 * plus a base-side comment count when there is one. Carries the SAME
 * `DeclControls` (badge/`!`/`from viewed`↔`from base` pill/Viewed checkbox) the
 * unit's own anchor `Row` would otherwise show — this heading fully
 * replaces that row while `from viewed` is active, so the checkbox has to
 * live somewhere reachable, and the `id`/`data-row`/gutter ▾ this carries
 * (`Row`'s own anchor doc; not `data-row-kind="row"` — this is a summary
 * item, not a content row, same convention `GapRow`/`FoldedRow` already
 * follow) are what keep jump-to-declaration/the sticky strip's own "anchor
 * already visible" check working against this item's position instead.
 */
export const SinceViewedHeaderRow = memo(function SinceViewedHeaderRow({
  item,
  entry,
  path,
  columns,
  style,
  onToggleFold,
  onToggleDeclViewed,
  sinceViewedToggle,
  current = false,
  hovered = false,
  flash,
  onHoverRow,
  unitAnchorRowIndex,
  rangeLine = null,
}: SinceViewedHeaderRowProps) {
  const t = useT();
  return (
    <div
      id={declDomId(path, item.key)}
      data-row={unitAnchorRowIndex ?? undefined}
      data-row-kind="since-viewed-header"
      className={`${styles.row} ${styles.sinceViewedHeader}${hovered ? ` ${styles.rowHovered}` : ''}${
        flash === 'on' ? ` ${styles.rowFlash}` : flash === 'out' ? ` ${styles.rowFlashOut}` : ''
      }`}
      style={{ ...style, gridTemplateColumns: columns }}
      onMouseEnter={unitAnchorRowIndex !== null ? () => onHoverRow?.(unitAnchorRowIndex) : undefined}
      onMouseLeave={unitAnchorRowIndex !== null ? () => onHoverRow?.(null) : undefined}
    >
      {current && <div className={styles.currentBar} aria-hidden />}
      <div className={styles.gutter}>
        {entry && (
          <button
            type="button"
            className={styles.gutterToggle}
            onClick={() => onToggleFold(entry)}
            aria-label={t('diff.decl.collapse')}
            title={t('diff.collapse')}
          >
            <Chevron open size={10} />
          </button>
        )}
      </div>
      {/* `gridColumn` starts after the gutter column so
          this doesn't overlap/hide it — `GapRow`'s own `.gapCell` can span
          the FULL `1 / -1` because it never has a competing gutter column
          of its own (a gap's ▲/▼/label live inside that same cell); this
          heading's ▾ does, so its own content has to yield the first
          column to it. */}
      <div className={styles.sinceViewedHeaderText} style={{ gridColumn: '2 / -1' }}>
        ⟲ {t('diff.split.sinceViewedHeader')}
        {item.baseCommentCount > 0 && (
          <span className={styles.sinceViewedHeaderComments}>
            {t('diff.split.baseComments', { n: item.baseCommentCount })}
          </span>
        )}
        {item.baseChangedLines > 0 && (
          <span className={styles.sinceViewedHeaderComments}>
            {item.baseCommentCount > 0 && '· '}
            {t('diff.split.baseChangedLines', { n: item.baseChangedLines })}
          </span>
        )}
      </div>
      {rangeLine && <div className={rangeLineClassName(rangeLine)} aria-hidden />}
      {entry && (
        <div className={styles.anchorControls}>
          <DeclControls
            status={entry.status}
            changed={entry.changed_since_viewed}
            viewed={entry.viewed}
            onToggleViewed={(viewed) => onToggleDeclViewed(entry.key, viewed)}
            sinceViewed={sinceViewedToggle}
          />
        </div>
      )}
    </div>
  );
});

interface SinceViewedRowProps {
  item: SinceViewedRowItem;
  /** The file's path: where a click's pending mark sits (`lib/usePendingMark.ts`). */
  path: string;
  leftTokens: ShikiLine | undefined;
  rightTokens: ShikiLine | undefined;
  columns: string;
  /** Issue #489: as `RowProps.signs`. */
  signs: boolean;
  /** Issue #201: the `showWhitespace` setting (whitespace glyphs). */
  showWhitespace: boolean;
  style: CSSProperties;
  index: number;
  measureRef: (node: HTMLDivElement | null) => void;
  current?: boolean;
  onSelectRow?: (rowIndex: number) => void;
  onHoverRow?: (rowIndex: number | null) => void;
  hovered?: boolean;
  flash?: 'on' | 'out';
  onIdentifierHover?: (side: 'left' | 'right', line: number, lineText: string, cellEl: HTMLElement, clientX: number, clientY: number) => void;
  onIdentifierLeave?: () => void;
  onIdentifierClick?: (
    rowIndex: number,
    side: 'left' | 'right',
    cellEl: HTMLElement,
    clientX: number,
    clientY: number,
    mode: 'peek' | 'jump' | 'usages',
    kind: LspTargetKind,
  ) => void;
  /** RIGHT only ever consulted — see this component's own top doc: the
   * LEFT side (`viewed_text`) never shows a comment "+" regardless of what
   * `commentable.get(rowIndex)` (computed against the ORIGINAL base/head
   * diff) says about it. */
  commentSides?: CommentableSides;
  /** The "+"'s label where it is not a comment's (the Develop changes' note, docs/design.md §103). */
  plusLabel?: string;
  onOpenComment?: (side: 'left' | 'right', line: number) => void;
  /** See `RowProps.refMarks`. */
  refMarks?: CharRange[];
  searchMatches?: LineSearchMatch[];
  /** The same range tint / "+" drag `Row`'s own RIGHT side has —
   * `rangeSide`/`inRange`/`onPlusPointerDown` mean exactly what they do
   * there; never applicable to the LEFT side here (this component's own top
   * doc: no comment "+" on `viewed_text` at all). */
  rangeSide?: DiffSide;
  inRange?: boolean;
  onPlusPointerDown?: (e: ReactPointerEvent<HTMLElement>, side: DiffSide, rowIndex: number) => void;
  /** The side whose "+" stays shown on THIS row without a hover: while a "+"
   * drag runs, the pressed row's dragged side (the grid's `data-range-drag`
   * hides the hover ones; as on GitHub the "+" doesn't follow the pointer);
   * otherwise the last-chosen line of the line-number selection. */
  keptPlusSide?: DiffSide;
  /** This row's part of the vertical line drawn along the dragged range
   * (`lib/rangeDrag.ts`'s `dragLineFor`), in the dragged side's number cell. */
  dragLine?: DragLine;
  /** Pointerdown on one of this row's line-number cells (#374, docs/design.md
   * §16 "行番号の選択") — `SplitDiff` starts the line-number selection
   * (`lib/rangeDrag.ts`) from it. Provided together with `onOpenComment`. */
  onNumPointerDown?: (e: ReactPointerEvent<HTMLElement>, side: DiffSide, rowIndex: number) => void;
  /** Review a3: the unit's own anchor row index (`decls.ts`'s
   * `anchorRow(entry)`) — reported to `onHoverRow` on pointer enter/leave
   * REGARDLESS of this row's own `item.rowIndex` (including `null`, a
   * left-only row), so the hover tint covers the WHOLE unit the same way it
   * would for an ordinary `Row` — `SplitDiff` resolves whichever row index
   * it's given back to this same unit via `unitAtRow`, so any one of the
   * unit's own indices works equally. */
  unitAnchorRowIndex: number | null;
  /** Issue #165: this row's slice of the unit's range line. */
  rangeLine?: RangeLine | null;
}

/**
 * One row of a `since_viewed` unit's OWN diff — Issue #113 s2 (docs/design.md
 * §6 "前回 Viewed 時点との差分" "表示"). A dedicated component, not a variant
 * of `Row` above: this never touches `rows`/`Row`'s own props at all, so
 * `Row` itself (and everything that depends on its exact behavior — peek/
 * comment/search/selection wiring elsewhere in this file) is completely
 * unaffected by this feature's existence.
 *
 * LEFT (`item.row.left`, `viewed_text`) never shows a line number, hover, or
 * a comment "+" (docs/design.md §6: "左側はコメント・ホバー無し、行番号を出
 * さない") — same "no `data-side`, no `onMouseMove`" absence `Row`'s own LEFT
 * cell already has for its base content, just also dropping the number.
 * RIGHT (`item.row.right`, HEAD) keeps every one of `Row`'s own right-side
 * behaviors, wired through `item.rowIndex` (the ORIGINAL `rows` index this
 * line corresponds to) exactly the way `Row` wires them through its own
 * `rowIndex` prop — `data-row`/`data-row-kind="row"` (only when `rowIndex`
 * isn't `null`) is what keeps `SearchBar.tsx`'s existing `[data-row]
 * [data-row-kind="row"]` selector finding this row unchanged.
 *
 * `item.rowIndex === null` (a `viewed_text` line no longer on HEAD at all)
 * renders as a plain, non-interactive display row — no selection, hover,
 * comment, or search wiring at all, matching docs/design.md §6's own "左側
 * だけの行...は index を持たない表示だけの行".
 */
const SinceViewedRow = memo(function SinceViewedRow({
  item,
  path,
  leftTokens,
  rightTokens,
  columns,
  signs,
  showWhitespace,
  style,
  index,
  measureRef,
  current = false,
  onSelectRow,
  onHoverRow,
  hovered = false,
  flash,
  onIdentifierHover,
  onIdentifierLeave,
  onIdentifierClick,
  commentSides,
  plusLabel: plusLabelProp,
  onOpenComment,
  searchMatches = EMPTY_SEARCH_MATCHES,
  rangeSide,
  inRange = false,
  onPlusPointerDown,
  keptPlusSide,
  dragLine,
  onNumPointerDown,
  unitAnchorRowIndex,
  refMarks,
  rangeLine = null,
}: SinceViewedRowProps) {
  const t = useT();
  const plusLabel = plusLabelProp ?? t('diff.addComment');
  const { row, rowIndex } = item;
  // Issue #228: same inline diff as `Row`'s (this row is `viewed_text` vs HEAD).
  const inlineDiff = rowInlineDiff(row);
  // docs/design.md §20 "検索": same "current" resolution as `Row`'s own
  // (its doc comment on `searchMatches`) — read directly off the store so
  // the currently-selected match still gets its distinct highlight even
  // inside a since-viewed replacement row.
  const currentKey = useAppStore((s) => currentInRow(searchMatches, s.searchCurrent));
  const { side: currentSearchSide, start: currentSearchStart } = parseCurrentInRow(currentKey);
  const rightSearchHits: LineSearchMatches | undefined =
    rowIndex !== null && searchMatches.length > 0
      ? searchMatches
          .filter((m) => m.side === 'right' || m.side === 'both')
          .map((m) => ({ start: m.start, end: m.end, current: m.side === currentSearchSide && m.start === currentSearchStart }))
      : undefined;
  // The call site of an open Calls peek (as `Row`): HEAD text of a line that has a row index only.
  const refLine = rowIndex !== null && !!refMarks && !!row.right && refLineHit(refMarks, row.right.number);
  const rightRefSearch = refLine && row.right ? withRefMatches(rightSearchHits, refMatchesForLine(refMarks, row.right.number, row.right.text)) : rightSearchHits;
  const rightSearch = usePendingMarkMatches(rightRefSearch, { surface: 'diff', path, line: rowIndex !== null ? row.right?.number : undefined, side: 'right' });
  const downAt = useRef<{ x: number; y: number } | null>(null);
  const onRowMouseDown = (e: React.MouseEvent) => {
    if (rowIndex === null) return;
    if (e.button !== 0) return;
    if (isPeekModifier(e) && e.shiftKey) e.preventDefault();
    downAt.current = { x: e.clientX, y: e.clientY };
  };
  const onRowMouseUp = (e: React.MouseEvent) => {
    const down = downAt.current;
    downAt.current = null;
    if (!down || rowIndex === null) return;
    if ((e.target as HTMLElement).closest('button, input, label')) return;
    if (Math.abs(e.clientX - down.x) > clickSlopPx() || Math.abs(e.clientY - down.y) > clickSlopPx()) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    if (isPeekModifier(e)) {
      const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-side]');
      if (cell) {
        onIdentifierClick?.(rowIndex, cell.dataset.side as 'left' | 'right', cell, e.clientX, e.clientY, e.shiftKey ? 'jump' : 'peek', isImplementationModifier(e) ? 'implementation' : 'definition');
      }
      return;
    }
    // Option+click: the identifier's usages become the Usages root (docs/design.md §12); like a
    // peek click, it never also moves the cursor.
    if (isUsagesModifier(e)) {
      const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-side]');
      if (cell) onIdentifierClick?.(rowIndex, cell.dataset.side as 'left' | 'right', cell, e.clientX, e.clientY, 'usages', 'definition');
      return;
    }
    // A tap on code on the narrow screen opens the peek like a Cmd/Ctrl+click (docs/design.md §92); a tap elsewhere (a line number) selects.
    if (isTapPeek(e)) {
      const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-side]');
      if (cell) {
        onIdentifierClick?.(rowIndex, cell.dataset.side as 'left' | 'right', cell, e.clientX, e.clientY, 'peek', 'definition');
        return;
      }
    }
    onSelectRow?.(rowIndex);
  };
  return (
    <div
      ref={measureRef}
      data-index={index}
      data-row={rowIndex ?? undefined}
      data-row-kind={rowIndex !== null ? 'row' : 'since-viewed-row'}
      // Review q1: same marker as `Row`'s own (its doc) — in practice always
      // present here too whenever `data-row-kind` is already `'row'`
      // (`rowIndex` only ever resolves for a HEAD line, i.e. `row.right !==
      // null` — `unitRowIndexMap`'s own doc, `lib/sinceViewed.ts`), but kept
      // as its own explicit attribute rather than leaning on that
      // correlation, so `chooseScrollAnchor`'s selection stays a single,
      // simple rule regardless of which row component rendered it.
      data-row-right={row.right !== null || undefined}
      className={`${styles.row} ${rowClassName(row.kind, inlineDiff !== null)}${refLine ? ` ${styles.rowRef}` : ''}${hovered ? ` ${styles.rowHovered}` : ''}${
        flash === 'on' ? ` ${styles.rowFlash}` : flash === 'out' ? ` ${styles.rowFlashOut}` : ''
      }`}
      style={{ ...style, gridTemplateColumns: columns }}
      onMouseEnter={unitAnchorRowIndex !== null ? () => onHoverRow?.(unitAnchorRowIndex) : undefined}
      onMouseLeave={unitAnchorRowIndex !== null ? () => onHoverRow?.(null) : undefined}
      onMouseDown={onRowMouseDown}
      onMouseUp={onRowMouseUp}
    >
      {current && <div className={styles.currentBar} aria-hidden />}
      <div className={`${styles.gutter} ${gutterBgClass(row.kind)}`} />
      {/* LEFT: `viewed_text` — no line number, no hover, no comment "+" (this
          component's own top doc). */}
      <div className={`${styles.num} ${styles.numLeft}`} />
      {signs && <SignCell sign={splitSign(row.kind, 'left', row.left !== null)} side="left" />}
      <div
        data-copy-side="left"
        data-copy-empty={row.left ? undefined : ''}
        className={row.left ? `${styles.text} ${styles.textLeft}` : `${styles.text} ${styles.textLeft} ${styles.emptyHalf}`}
      >
        {row.left && (
          <TokenizedText
            showWhitespace={showWhitespace}
            text={row.left.text}
            tokens={leftTokens}
            inline={inlineDiff ? { ranges: inlineDiff.left, className: styles.inlineRemoved, lineClassName: styles.inlineRemovedLine } : undefined}
          />
        )}
      </div>
      {/* RIGHT: HEAD — every one of `Row`'s own right-side behaviors, keyed
          by `rowIndex` exactly the way `Row` keys them by its own prop of
          the same name. */}
      <div
        className={`${styles.num} ${styles.numRight}${rangeSide === 'right' && inRange ? ` ${styles.numRange}` : ''}${dragLineClass(dragLine, 'right')}`}
        {...lineNumberProps(onNumPointerDown, 'right', rowIndex, row.right !== null)}
      >
        {row.right?.number ?? ''}
        {rowIndex !== null && commentSides?.right && onOpenComment && row.right && (
          <button
            type="button"
            className={`${styles.plus}${keptPlusSide === 'right' ? ` ${styles.plusDragEnd}` : ''}`}
            onPointerDown={(e) => onPlusPointerDown?.(e, 'right', rowIndex)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onOpenComment('right', row.right!.number);
            }}
            title={plusLabel}
            aria-label={plusLabel}
          >
            <PlusIcon />
          </button>
        )}
      </div>
      {signs && <SignCell sign={splitSign(row.kind, 'right', row.right !== null)} side="right" />}
      <div
        data-side={rowIndex !== null && row.right ? 'right' : undefined}
        data-copy-side="right"
        data-copy-empty={row.right ? undefined : ''}
        className={`${styles.text} ${styles.textRight}${row.right ? '' : ` ${styles.emptyHalf}`} ${styles.textRange}`}
        onMouseMove={
          rowIndex !== null && row.right && onIdentifierHover
            ? (e) => onIdentifierHover('right', row.right!.number, row.right!.text, e.currentTarget, e.clientX, e.clientY)
            : undefined
        }
        onMouseLeave={rowIndex !== null && row.right && onIdentifierHover ? onIdentifierLeave : undefined}
      >
        {row.right && (
          <TokenizedText
            showWhitespace={showWhitespace}
            text={row.right.text}
            tokens={rightTokens}
            matches={rightSearch}
            inline={inlineDiff ? { ranges: inlineDiff.right, className: styles.inlineAdded, lineClassName: styles.inlineAddedLine } : undefined}
          />
        )}
      </div>
      {rangeLine && <div className={rangeLineClassName(rangeLine)} aria-hidden />}
    </div>
  );
});

/**
 * Issue #229: the "click" handling `Row`/`SinceViewedRow` each carry inline
 * (mousedown + mouseup within a few px, no text selected; a peek-modifier
 * click resolves a peek/jump on the `[data-side]` cell under it INSTEAD of
 * selecting — see `Row`'s own `onRowMouseDown`/`onRowMouseUp` for every
 * reason), shared by the two Unified line components below. `rowIndex`
 * `null` (a since-viewed line with no HEAD counterpart) makes the line
 * inert, like `SinceViewedRow`'s.
 */
function useLineClick(
  rowIndex: number | null,
  onSelectRow: ((rowIndex: number) => void) | undefined,
  onIdentifierClick: RowProps['onIdentifierClick'],
) {
  const downAt = useRef<{ x: number; y: number } | null>(null);
  const onMouseDown = (e: React.MouseEvent) => {
    if (rowIndex === null || e.button !== 0) return;
    if (isPeekModifier(e) && e.shiftKey) e.preventDefault();
    downAt.current = { x: e.clientX, y: e.clientY };
  };
  const onMouseUp = (e: React.MouseEvent) => {
    const down = downAt.current;
    downAt.current = null;
    if (!down || rowIndex === null) return;
    if ((e.target as HTMLElement).closest('button, input, label')) return;
    if (Math.abs(e.clientX - down.x) > clickSlopPx() || Math.abs(e.clientY - down.y) > clickSlopPx()) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    if (isPeekModifier(e)) {
      const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-side]');
      if (cell) {
        onIdentifierClick?.(rowIndex, cell.dataset.side as 'left' | 'right', cell, e.clientX, e.clientY, e.shiftKey ? 'jump' : 'peek', isImplementationModifier(e) ? 'implementation' : 'definition');
      }
      return;
    }
    // Option+click: the identifier's usages become the Usages root (docs/design.md §12); like a
    // peek click, it never also moves the cursor.
    if (isUsagesModifier(e)) {
      const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-side]');
      if (cell) onIdentifierClick?.(rowIndex, cell.dataset.side as 'left' | 'right', cell, e.clientX, e.clientY, 'usages', 'definition');
      return;
    }
    // A tap on code on the narrow screen opens the peek like a Cmd/Ctrl+click (docs/design.md §92); a tap elsewhere (a line number) selects.
    if (isTapPeek(e)) {
      const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-side]');
      if (cell) {
        onIdentifierClick?.(rowIndex, cell.dataset.side as 'left' | 'right', cell, e.clientX, e.clientY, 'peek', 'definition');
        return;
      }
    }
    onSelectRow?.(rowIndex);
  };
  return { onMouseDown, onMouseUp };
}

/** Issue #229: a Unified line's search matches for `TokenizedText` —
 * `Row`'s own left/right split, but by `unifiedMatchShown` (a `-` line
 * takes `left` matches, a `+` line `right`, a context line `both`/`right`),
 * `current` resolved against the same two primitives. `undefined` (the fast
 * path) when there's nothing on this line. */
function unifiedLineSearch(
  searchMatches: readonly { side: LineSearchMatch['side']; start: number; end: number }[],
  side: UnifiedSide,
  currentSide: LineSearchMatch['side'] | null,
  currentStart: number | null,
  isShown: (matchSide: LineSearchMatch['side'], lineSide: UnifiedSide) => boolean = unifiedMatchShown,
): LineSearchMatches | undefined {
  if (searchMatches.length === 0) return undefined;
  const shown = searchMatches.filter((m) => isShown(m.side, side));
  if (shown.length === 0) return undefined;
  return shown.map((m) => ({ start: m.start, end: m.end, current: m.side === currentSide && m.start === currentStart }));
}

interface UnifiedRowProps extends RowProps {
  /** The narrow screen's single number cell (`UnifiedLineCells`). */
  oneNumber?: boolean;
  /** Which of `row`'s lines this item draws — the `uline` item's own `side`
   * (`lib/hunks.ts`'s `UnifiedLineItem`). */
  side: UnifiedSide;
  /** This is the item `rowDisplayIndex` points at for `rowIndex` (its head
   * line, or its only line) — the one that carries `data-row`/
   * `data-row-kind="row"`/`data-row-right` (`SearchBar.tsx`,
   * `lib/sinceViewedScrollAnchor.ts`), so each row index is in the DOM once.
   * A modified row's `-` line is the other one: it carries
   * `data-row-base` instead (a LEFT search match's own line — review m2).
   * The declaration anchor (DOM id, ▾, `DeclControls`) is NOT tied to this:
   * `SplitDiff` passes `anchorUnit` only to the row's FIRST line
   * (`firstRowDisplayIndex`, review m1). */
  primary: boolean;
}

/**
 * Issue #229 (docs/design.md §2 "Unified 表示"): one line of a file row in
 * the one-column layout — `Row`'s counterpart for a `{ type: 'uline' }`
 * item, with the same props (so `SplitDiff`'s render loop wires both the
 * same way) plus `side`/`primary`. A separate component rather than a mode
 * of `Row`, so Split's rows stay exactly as they were.
 *
 * - Selection, the unit's hover tint, the cursor bar and the landing flash
 *   work on every line of the row (both of a modified row's lines tint).
 * - Hover, peek and definition jumps only on a head line (`'right'`/
 *   `'both'`), the same "`data-side="right"` only" rule as `Row`.
 * - The comment "+" opens LEFT on a `-` line and RIGHT otherwise (a context
 *   line's LEFT isn't offered, as on GitHub); the range tint follows the
 *   same side.
 */
const UnifiedRow = memo(function UnifiedRow({
  row,
  side,
  primary,
  leftTokens,
  rightTokens,
  columns,
  signs,
  showWhitespace,
  style,
  index,
  measureRef,
  anchorUnit,
  path,
  onToggleFold,
  onToggleDeclViewed,
  current = false,
  onSelectRow,
  onHoverRow,
  hovered = false,
  flash,
  rowIndex,
  onIdentifierHover,
  onIdentifierLeave,
  onIdentifierClick,
  commentSides,
  plusLabel: plusLabelProp,
  onOpenComment,
  rangeSide,
  inRange = false,
  onPlusPointerDown,
  keptPlusSide,
  dragLine,
  onNumPointerDown,
  searchMatches = EMPTY_SEARCH_MATCHES,
  refMarks,
  callMarks,
  sinceViewed = null,
  rangeLine = null,
  oneNumber = false,
}: UnifiedRowProps) {
  const t = useT();
  const plusLabel = plusLabelProp ?? t('diff.addComment');
  const currentKey = useAppStore((s) => currentInRow(searchMatches, s.searchCurrent));
  const { side: currentSearchSide, start: currentSearchStart } = parseCurrentInRow(currentKey);
  const searchHits = unifiedLineSearch(searchMatches, side, currentSearchSide, currentSearchStart);
  const refHead = side !== 'left' ? row.right : null;
  const refLine = !!refMarks && !!refHead && refLineHit(refMarks, refHead.number);
  const lineSearch = refLine && refHead ? withRefMatches(searchHits, refMatchesForLine(refMarks, refHead.number, refHead.text)) : searchHits;
  // The "いま" bar (docs/design.md §20 "検索") only on the line that shows
  // the current match.
  const hasCurrentSearchMatch = currentSearchSide !== null && unifiedMatchShown(currentSearchSide, side);
  const { onMouseDown, onMouseUp } = useLineClick(rowIndex, onSelectRow, onIdentifierClick);
  const commentSide: DiffSide = side === 'left' ? 'left' : 'right';
  const commentLine = commentSide === 'left' ? row.left : row.right;
  const plus =
    commentSides?.[commentSide] && onOpenComment && commentLine ? (
      <button
        type="button"
        className={`${styles.plus}${keptPlusSide === commentSide ? ` ${styles.plusDragEnd}` : ''}`}
        onPointerDown={rowIndex !== null ? (e) => onPlusPointerDown?.(e, commentSide, rowIndex) : undefined}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation();
          onOpenComment(commentSide, commentLine.number);
        }}
        title={plusLabel}
        aria-label={plusLabel}
      >
        <PlusIcon />
      </button>
    ) : null;
  // Review m5: a LEFT range tints the base number of a `-` or context line,
  // a RIGHT one the head number of a `+` or context line.
  const rangeCell = unifiedRangeCell(side, rangeSide, inRange);
  // A `-` / `+` pair shares one row index: the line of the other side just
  // passes through (a full-height piece).
  const lineHere: DragLine | undefined =
    dragLine && side !== 'both' && side !== dragLine.side ? { ...dragLine, part: 'mid' } : dragLine;
  const anchor = anchorUnit;
  const headLine = side !== 'left' ? row.right : null;
  return (
    <div
      ref={measureRef}
      data-index={index}
      // `Row`'s own `data-row`/`data-row-kind`/`data-row-right` docs — here
      // only on the row's `primary` line, so each row index is in the DOM
      // once (see `UnifiedRowProps.primary`).
      data-row={primary ? rowIndex : undefined}
      data-uline-side={side}
      data-row-kind={primary ? 'row' : undefined}
      data-row-right={(primary && row.right !== null) || undefined}
      // Review m2: a split row's `-` line — where `SearchBar.tsx` measures a
      // LEFT match that's "いま", and one more row `measureOrigin` sees.
      data-row-base={!primary && side === 'left' ? rowIndex : undefined}
      id={anchor && path ? declDomId(path, anchor.key) : undefined}
      className={`${styles.row} ${styles.unifiedRow} ${unifiedRowClassName(row.kind, side, side !== 'both' && rowInlineDiff(row) !== null)}${refLine ? ` ${styles.rowRef}` : ''}${hovered ? ` ${styles.rowHovered}` : ''}${
        flash === 'on' ? ` ${styles.rowFlash}` : flash === 'out' ? ` ${styles.rowFlashOut}` : ''
      }`}
      style={{ ...style, gridTemplateColumns: columns }}
      onMouseEnter={() => onHoverRow?.(rowIndex)}
      onMouseLeave={() => onHoverRow?.(null)}
      onMouseDown={onMouseDown}
      onMouseUp={onMouseUp}
    >
      {current && <div className={styles.currentBar} aria-hidden />}
      <div
        className={`${styles.gutter} ${unifiedGutterBgClass(row.kind, side)}${hasCurrentSearchMatch ? ` ${styles.gutterSearchCurrent}` : ''}`}
      >
        {anchor && (
          <button
            type="button"
            className={styles.gutterToggle}
            onClick={() => onToggleFold?.(anchor)}
            aria-label={t('diff.decl.collapse')}
            title={t('diff.collapse')}
          >
            <Chevron open size={10} />
          </button>
        )}
      </div>
      <UnifiedLineCells
        oneNumber={oneNumber}
        row={row}
        signs={signs}
        showWhitespace={showWhitespace}
        side={side}
        leftTokens={leftTokens}
        rightTokens={rightTokens}
        matches={lineSearch}
        dots={refHead ? callDotsForLine(callMarks, refHead.text) : undefined}
        markPath={path}
        baseNumClassName={`${rangeCell === 'base' ? styles.numRange : ''}${dragLineClass(lineHere, 'left')}`}
        headNumClassName={`${rangeCell === 'head' ? styles.numRange : ''}${dragLineClass(lineHere, 'right')}`}
        baseNumProps={lineNumberProps(onNumPointerDown, 'left', rowIndex, side !== 'right' && row.left !== null)}
        headNumProps={lineNumberProps(onNumPointerDown, 'right', rowIndex, side !== 'left' && row.right !== null, side === 'both')}
        plus={plus}
        baseDragMark={keptPlusSide === 'left'}
        textClassName={
          anchor
            ? sinceViewed
              ? styles.anchorTextRight
              : styles.anchorTextRightNarrow
            : styles.textRange
        }
        textDataSide={headLine !== null}
        onTextMouseMove={
          headLine && onIdentifierHover
            ? (e) => onIdentifierHover('right', headLine.number, headLine.text, e.currentTarget, e.clientX, e.clientY)
            : undefined
        }
        onTextMouseLeave={headLine && onIdentifierHover ? onIdentifierLeave : undefined}
      />
      {rangeLine && <div className={rangeLineClassName(rangeLine)} aria-hidden />}
      {anchor && path && (
        <div className={styles.anchorControls}>
          <DeclControls
            status={anchor.status}
            changed={anchor.changed_since_viewed}
            viewed={anchor.viewed}
            onToggleViewed={(viewed) => onToggleDeclViewed?.(anchor.key, viewed)}
            sinceViewed={sinceViewed}
          />
        </div>
      )}
    </div>
  );
});

interface SinceViewedUnifiedRowProps extends Omit<SinceViewedRowProps, 'item'> {
  /** The narrow screen's single number cell (`UnifiedLineCells`). */
  oneNumber?: boolean;
  item: SinceViewedUnifiedLineItem;
  /** Same meaning as `UnifiedRowProps.primary` — the line `rowDisplayIndex`
   * points at for `item.rowIndex`. */
  primary: boolean;
}

/**
 * Issue #229 (docs/design.md §2 "Unified 表示" "同じ規則で 1 列にするもの"):
 * one line of a `since_viewed` unit's own diff in the one-column layout —
 * `SinceViewedRow`'s counterpart for a `{ type: 'since-viewed-uline' }`
 * item, `viewed_text` as base and HEAD as head. The base side keeps
 * `SinceViewedRow`'s LEFT rules (no number, no hover, no "+", no search —
 * a match's offsets are into the file's own base text, not `viewed_text`);
 * a head line (`'right'`/`'both'`) keeps its RIGHT rules, wired through
 * `item.rowIndex`.
 */
const SinceViewedUnifiedRow = memo(function SinceViewedUnifiedRow({
  item,
  path,
  primary,
  leftTokens,
  rightTokens,
  columns,
  signs,
  showWhitespace,
  style,
  index,
  measureRef,
  current = false,
  onSelectRow,
  onHoverRow,
  hovered = false,
  flash,
  onIdentifierHover,
  onIdentifierLeave,
  onIdentifierClick,
  commentSides,
  plusLabel: plusLabelProp,
  onOpenComment,
  searchMatches = EMPTY_SEARCH_MATCHES,
  rangeSide,
  inRange = false,
  onPlusPointerDown,
  keptPlusSide,
  dragLine,
  onNumPointerDown,
  unitAnchorRowIndex,
  refMarks,
  rangeLine = null,
  oneNumber = false,
}: SinceViewedUnifiedRowProps) {
  const t = useT();
  const plusLabel = plusLabelProp ?? t('diff.addComment');
  const { row, rowIndex, side } = item;
  const currentKey = useAppStore((s) => currentInRow(searchMatches, s.searchCurrent));
  const { side: currentSearchSide, start: currentSearchStart } = parseCurrentInRow(currentKey);
  const headLine = side !== 'left' && rowIndex !== null ? row.right : null;
  // Review m4: a head line draws every `right`/`both` match of its row,
  // like `SinceViewedRow`'s RIGHT cell (`sinceViewedUnifiedMatchShown`).
  const searchHits = headLine
    ? unifiedLineSearch(searchMatches, side, currentSearchSide, currentSearchStart, sinceViewedUnifiedMatchShown)
    : undefined;
  const refLine = !!refMarks && !!headLine && refLineHit(refMarks, headLine.number);
  const lineSearch = refLine && headLine ? withRefMatches(searchHits, refMatchesForLine(refMarks, headLine.number, headLine.text)) : searchHits;
  const { onMouseDown, onMouseUp } = useLineClick(rowIndex, onSelectRow, onIdentifierClick);
  const plus =
    headLine && commentSides?.right && onOpenComment ? (
      <button
        type="button"
        className={`${styles.plus}${keptPlusSide === 'right' ? ` ${styles.plusDragEnd}` : ''}`}
        onPointerDown={rowIndex !== null ? (e) => onPlusPointerDown?.(e, 'right', rowIndex) : undefined}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation();
          onOpenComment('right', headLine.number);
        }}
        title={plusLabel}
        aria-label={plusLabel}
      >
        <PlusIcon />
      </button>
    ) : null;
  const rowKind = primary && rowIndex !== null ? 'row' : 'since-viewed-row';
  return (
    <div
      ref={measureRef}
      data-index={index}
      data-row={primary && rowIndex !== null ? rowIndex : undefined}
      data-uline-side={side}
      data-row-kind={rowKind}
      data-row-right={(rowKind === 'row' && row.right !== null) || undefined}
      className={`${styles.row} ${styles.unifiedRow} ${unifiedRowClassName(row.kind, side, side !== 'both' && rowInlineDiff(row) !== null)}${refLine ? ` ${styles.rowRef}` : ''}${hovered ? ` ${styles.rowHovered}` : ''}${
        flash === 'on' ? ` ${styles.rowFlash}` : flash === 'out' ? ` ${styles.rowFlashOut}` : ''
      }`}
      style={{ ...style, gridTemplateColumns: columns }}
      onMouseEnter={unitAnchorRowIndex !== null ? () => onHoverRow?.(unitAnchorRowIndex) : undefined}
      onMouseLeave={unitAnchorRowIndex !== null ? () => onHoverRow?.(null) : undefined}
      onMouseDown={onMouseDown}
      onMouseUp={onMouseUp}
    >
      {current && <div className={styles.currentBar} aria-hidden />}
      <div className={`${styles.gutter} ${unifiedGutterBgClass(row.kind, side)}`} />
      <UnifiedLineCells
        oneNumber={oneNumber}
        signs={signs}
        showWhitespace={showWhitespace}
        textClassName={styles.textRange}
        row={row}
        side={side}
        leftTokens={leftTokens}
        rightTokens={rightTokens}
        matches={lineSearch}
        markPath={headLine !== null ? path : undefined}
        showBaseNumber={false}
        headNumClassName={`${headLine && rangeSide === 'right' && inRange ? styles.numRange : ''}${dragLineClass(dragLine, 'right')}`}
        headNumProps={lineNumberProps(onNumPointerDown, 'right', rowIndex, headLine !== null)}
        plus={plus}
        textDataSide={headLine !== null}
        onTextMouseMove={
          headLine && onIdentifierHover
            ? (e) => onIdentifierHover('right', headLine.number, headLine.text, e.currentTarget, e.clientX, e.clientY)
            : undefined
        }
        onTextMouseLeave={headLine && onIdentifierHover ? onIdentifierLeave : undefined}
      />
      {rangeLine && <div className={rangeLineClassName(rangeLine)} aria-hidden />}
    </div>
  );
});

interface Props {
  /** M3 stage 3: needed for `useLspStatus`/`useHover`/`useDefinition`
   * (all keyed by session). */
  sessionId: number;
  rows: DiffRow[];
  path: string;
  scrollElRef: RefObject<HTMLDivElement | null>;
  /** The scroll pane's growing content wrapper (holds every file's
   * section) — observed for size changes so `scrollMargin` stays correct
   * when a file *above* this one expands/collapses or its diff loads in.
   * See the `ResizeObserver` in the layout effect below. */
  contentRef: RefObject<HTMLDivElement | null>;
  /** This file's per-declaration outline, or `null` for a language without
   * declaration support, a parse error, or a binary/too-large diff — see
   * `FileDiff.decls`. */
  decls: DeclEntry[] | null;
  /** The diff query is refetching (`isFetching`): the `rows` / `decls` here
   * may be stale cache about to be replaced. Holds back spending a pending
   * "expand all" (Issue #137) until the fetch is done. */
  diffFetching?: boolean;
  onToggleDeclViewed: (key: string, viewed: boolean) => void;
  /**
   * Reports the KEY of the declaration unit `FileHeader`'s sticky "current
   * declaration" strip should show, or `null` when none should (see the
   * computation below for the full list of when that is). Deliberately
   * just the key, not the whole `DeclEntry` — `FileDiffSection` already has
   * (and re-renders with) this file's own `decls`, so it looks the live
   * entry up by key itself; reporting the entry directly here would freeze
   * a stale snapshot (its `viewed`/`changed_since_viewed` wouldn't update
   * again until the KEY itself next changed, e.g. after checking Viewed
   * without scrolling). Bundled with `toggleFold` — the strip's own ▾
   * folds this exact unit (the whole point of the strip: collapsing a long
   * declaration from partway through it, without scrolling back up to its
   * anchor row first) — a STABLE function reference (`onToggleFold` below
   * is a `[]`-deps `useCallback`), so bundling it doesn't add any churn.
   * Only called when the reported `key` actually changes, not on every
   * scroll frame — see the effect that calls it.
   */
  onStickyUnitChange?: (sticky: { key: string; toggleFold: (entry: DeclEntry) => void } | null) => void;
  /** How much of the viewport's top `FileHeader`'s sticky chrome (its
   * header row, plus the strip when one is showing) actually covers right
   * now, in px — measured by `FileDiffSection` (a `ResizeObserver` on the
   * real header element; see its own `setHeaderEl`), not guessed here. Used
   * both for the sticky strip's own "which row counts as visible" threshold
   * and to keep a scroll-to-declaration jump from landing a row underneath
   * that chrome. */
  headerHeight: number;
  /** M4 段階 3b review fix: passed down from `DiffView` (via
   * `FileDiffSection`), which already has `SessionInfo` loaded — this
   * component no longer calls `useSession` itself just to re-derive the
   * same three things. `useThreads` stays self-fetched (one shared query
   * key, no extra network cost — same convention as `useLspStatus`). */
  isPullRequest: boolean;
  /** `SessionInfo.remote_head != null` (docs/design.md §16 "スレッド"'s
   * hold) — hides the "+" while true. */
  commentsHeld: boolean;
  /** Issue #774 (docs/design.md §41): whether a question can be asked about
   * this file — the session is not read-only (a commit in Commits) and the
   * file can be sent (`lib/questions.ts`'s `canAskFile`). Omitted means
   * `false`. Independent of
   * `commentsHeld` and of a `local_branch` session. */
  questionsAllowed?: boolean;
  /** This session's own tracked `head_sha` — compared against
   * `useThreads`'s own `head_sha` client-side (`headMatches` below) rather
   * than trusting a server-side `head_matches` field (unlike stage 3's
   * `CommentsInfo`, `ThreadsInfo` doesn't even have one — see that type's
   * own doc — since the client always has a more current `head_sha` on
   * hand to compare against anyway). */
  sessionHeadSha: string;
  /** Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "取得"):
   * this file's `since_viewed` declarations' diff against their saved
   * `viewed_text`, keyed by declaration key — `null` while the fetch hasn't
   * settled, failed, or the file has no `since_viewed` candidate at all
   * (`FileDiffSection.tsx`'s own computation, from `useSinceViewedDiff`). A
   * key present here is the SOLE authority for "this unit really has a `from
   * viewed` diff to show" — `DeclEntry.since_viewed` alone only means
   * "worth trying" (see that field's own doc, `api/types.ts`); a unit whose
   * `since_viewed` is `true` but whose key is absent here (a failed fetch, a
   * server-side UTF-8/range guard) renders exactly as it did before this
   * feature existed, with no toggle at all. */
  sinceViewedByKey: Map<string, SinceViewedDecl> | null;
  /** Issue #1510 (docs/design.md §6 "宣言単位を持たないファイルの前回 Viewed 時点との差分"): the whole-file diff of a
   * file without declaration units, shown as one unit with key `""` over all of `rows`. `null` / absent: none
   * (the same conditions as `sinceViewedByKey`, decided by `FileDiffSection.tsx`). Never mixed into `decls`. */
  sinceViewedFile?: SinceViewedFile | null;
  /** Issue #1075 (docs/design.md §58): this file is far from the viewport, so
   * stop virtualizing (no rows drawn, observers detached, no `scrollMargin`
   * re-measuring on resize) and draw an empty spacer instead, sized by the
   * row heights measured before sleeping (a snapshot) plus estimates for the
   * rest, summed over the current items. The component stays mounted, so
   * peeks, fold overrides and highlight tokens survive. Judged by
   * `FileDiffBody`; the selected file is never dormant. It applies from the
   * first render: a file whose fetch finishes while far away mounts asleep,
   * draws no rows, and takes the sum of the estimates as its height. */
  dormant?: boolean;
  /** docs/design.md §72: the call marks of this file's changed head-side lines, by line number
   * (`lib/callMarks.ts`'s `callMarksByLine`, only for the head the rows were read at). Absent = none. */
  callMarksByLine?: Map<number, CallMark[]>;
}

/** Where `anchor` (a file's grid) starts in the shared scroll pane's content
 * coordinates; `null` while either element is missing. */
function measureScrollMargin(scrollEl: HTMLElement | null, anchor: HTMLElement | null): number | null {
  if (!scrollEl || !anchor) return null;
  return anchor.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop;
}

const NO_MEASUREMENTS: VirtualItem[] = [];

/** The row number a §70 key was made from: a Split key is the row number, a Unified one `uline:<row>:<side>`. */
function hintRowOfKey(key: string | number): number | null {
  if (typeof key === 'number') return key;
  const m = /^uline:(\d+):/.exec(key);
  return m ? Number(m[1]) : null;
}

/** A little longer than `alignUnderHeader`'s own watch window. */
const RESTORE_FOLLOW_MS = 400;

/** Ends `stopAlign` (an `alignUnderHeader` watch) when a selection is made meanwhile, and after the watch has run out
 * anyway. The store is subscribed only for that while, not by every file all the time. Returns the way to stop both. */
function followWhileSelectionUnchanged(stopAlign: () => void): () => void {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.selection.nonce !== previous.selection.nonce) stop();
  });
  function stop() {
    if (done) return;
    done = true;
    stopAlign();
    unsubscribe();
    if (timer !== undefined) clearTimeout(timer);
  }
  timer = setTimeout(stop, RESTORE_FOLLOW_MS);
  return stop;
}

export function SplitDiff({
  sessionId,
  rows,
  path,
  scrollElRef,
  contentRef,
  decls,
  diffFetching = false,
  onToggleDeclViewed,
  onStickyUnitChange,
  headerHeight,
  isPullRequest,
  commentsHeld,
  questionsAllowed = false,
  sessionHeadSha,
  sinceViewedByKey,
  sinceViewedFile = null,
  dormant = false,
  callMarksByLine,
}: Props) {
  const anchorRef = useRef<HTMLDivElement>(null);
  // The narrow screen (docs/design.md §92): line numbers are tapped, not dragged; no "+"; no Questions.
  const narrow = useAppStore(selectIsNarrow);
  // How line numbers are chosen: a tap and the bar under the pane on a touch screen, the desktop's way on the narrow Review-only page (§107).
  const narrowTouch = useAppStore(selectIsNarrowTouch);
  const [scrollMargin, setScrollMargin] = useState(0);
  const pushToast = useAppStore((s) => s.pushToast);
  const openFullFile = useAppStore((s) => s.openFullFile);
  const pinUsagesAt = useAppStore((s) => s.pinUsagesAt);
  const awaitUsagesRoot = useAppStore((s) => s.awaitUsagesRoot);
  const lspScope = useLspScope();
  // M3 hide-viewed: whether a viewed (and not `changed_since_viewed`)
  // declaration's rows should disappear entirely rather than collapse to
  // one folded row — see `hiddenRanges`/`foldedRanges` below.
  const hideViewed = useAppStore((s) => s.hideViewed);
  // Issue #229 (docs/design.md §2 "Unified 表示"): two columns or one. Every
  // pass up to `applySinceViewed` is the same either way; Unified adds
  // `unifyDisplayItems` as the last one (`displayItems` below) and renders
  // its `uline`/`since-viewed-uline` items with `UnifiedRow`/
  // `SinceViewedUnifiedRow`. Split never goes through any of it.
  const unified = useAppStore(selectShownDiffLayout) === 'unified';
  // Issue #489: the `+` / `-` sign columns (docs/design.md §2 "色覚への配慮").
  const showSigns = useAppStore((s) => s.showDiffSigns);
  const showWhitespace = useAppStore((s) => s.showWhitespace);

  // docs/design.md §20 "検索": this file's own share of the
  // app-wide search state (`SearchProvider`, `App.tsx`) — `search.open`
  // gates EVERY visual trace of a match below (highlighting, the current-
  // match line, the gap/fold badges), even though `search.matchesForRow`/
  // `countInRowRange` themselves would happily keep answering while the
  // bar is closed (docs/design.md §20 "検索": "ハイライトと件数はバーが
  // 開いている間だけ") — a closed bar has no next/prev trigger at all
  // (Enter/Shift+Enter only exist inside the bar's own input), so there's
  // no closed-bar navigation left to draw for either.
  const search = useSearchContext();

  // -- M4 段階 4b: review threads (docs/design.md §16 "スレッド") ---------
  //
  // `useThreads` is called per-file, same "TanStack Query dedupes identical
  // keys" reasoning as `useLspStatus` above — no extra network traffic.
  // `isPullRequest`/`commentsHeld`/`sessionHeadSha` come down as props from
  // `DiffView` instead (M4 段階 3b review fix: it already has `SessionInfo`
  // loaded, so a second `useSession` here was redundant).
  const threadsQuery = useThreads(sessionId, isPullRequest);
  // The "+" only ever makes sense for a `pull_request` session (a
  // `local_branch` one has nothing to POST a comment against on GitHub —
  // the route itself 404s), not while the poller is holding this
  // session's head back for a pending comment (`commentsHeld` — it would
  // just 409 against a diff that no longer matches GitHub's head), and not
  // while `GET threads` itself is failing (nowhere to check the position
  // even resolves against — M4 段階 3b review fix).
  const commentsAllowed = isPullRequest && !commentsHeld && !threadsQuery.isError;
  // Issue #774: the "+" and the line-number selection open an editor when
  // either tab can be used there (a `local_branch` session, and a held head,
  // offer Question only).
  // docs/design.md §103: the Develop changes offer notes for Claude where Review offers comments and questions (and neither of those there).
  const notesCtx = useWorktreeNotes();
  const notesAllowed = notesCtx !== null;
  const noteRange = notesCtx?.range ?? 'branch';
  // The range whose base a left side is of (`Files` reads Branch's).
  const shownNoteRange = snapshotNoteRange(noteRange);
  const unpushedGone = notesCtx?.unpushedGone ?? false;
  const revealDraft = notesCtx?.reveal;
  const plusAllowed = commentsAllowed || questionsAllowed || notesAllowed;
  // What a peek card needs to draw its lines' comments (docs/design.md §10 "カードの行へのコメント"): one memoized
  // object, so a keystroke in a draft never reaches the cards. Commits (read-only) and Develop's Changes get none.
  const diffReadOnly = useReadOnly();
  // Whether questions exist in this session at all, as `FileDiffSection` judges before it adds the file's own eligibility
  // (a card judges its own file's).
  const canAsk = useCan('ask');
  const questionsOffered = !diffReadOnly && canAsk;
  const peekComments = useMemo<PeekCommentsContext | null>(
    () =>
      diffReadOnly || notesAllowed
        ? null
        : { isPullRequest, commentsHeld, questionsOffered, sessionHeadSha, threads: threadsQuery.data, threadsFailed: threadsQuery.isError, scrollElRef, headerHeight },
    [diffReadOnly, notesAllowed, isPullRequest, commentsHeld, questionsOffered, sessionHeadSha, threadsQuery.data, threadsQuery.isError, scrollElRef, headerHeight],
  );
  // Line numbers can be chosen where a comment could be written, even while a held head or a failing threads read forbids it for now: the narrow
  // screen's bar says why (docs/design.md §92). Elsewhere the "+" and the selection go together.
  const numSelectAllowed = narrowTouch ? isPullRequest : plusAllowed;
  // Issue #1007: a Comments tab (and its 0-count button) only once the threads are read; hidden comments leave no tabs.
  const commentTab = isPullRequest && threadsQuery.data !== undefined;
  const commentModes = useMemo<CommentModes>(
    () => ({ comment: commentsAllowed, question: questionsAllowed, held: isPullRequest && commentsHeld }),
    [commentsAllowed, questionsAllowed, isPullRequest, commentsHeld],
  );
  // Compared client-side against this session's own tracked `head_sha`
  // (M4 段階 3b review fix) — `ThreadsInfo` carries no `head_matches` of its
  // own at all (see that type's own doc): a thread's `line`/`outdated`
  // already say everything needed against the CURRENT diff, so this is the
  // one remaining comparison, against `head_sha` alone.
  const headMatches = threadsQuery.data ? threadsQuery.data.head_sha === sessionHeadSha : true;
  const fileThreads = useMemo(
    () => lineThreadsOf(threadsQuery.data?.threads ?? []).filter((t) => t.path === path),
    [threadsQuery.data, path],
  );
  // A note takes any line of the diff (§103); a comment only those GitHub accepts.
  const commentable = useMemo(() => (notesAllowed ? allRowSides(rows) : commentableRows(rows)), [rows, notesAllowed]);
  const placedThreads = useMemo(() => placeThreads(fileThreads, rows, headMatches), [fileThreads, rows, headMatches]);
  const hideComments = useAppStore((s) => s.hideComments);
  // Issue #347 (docs/design.md §24 "画面"): Claude's suggestions for this
  // file, placed by the same `(side, line)` -> row resolution the threads use.
  // The row stays pinned out of a gap regardless of `hideComments` (below,
  // `commentPinnedRows`); the cards themselves hide with it.
  const fileSuggestions = useFileSuggestions(sessionId, path);
  const placedSuggestions = useMemo(() => placeSuggestions(fileSuggestions, rows), [fileSuggestions, rows]);
  const suggestionsByRow = visibleSuggestionsByRow(placedSuggestions, hideComments, EMPTY_SUGGESTIONS_BY_ROW);
  // Issue #427 (docs/design.md §29 "差分の上の annotation"): CI annotations of this file, under
  // their `end_line` row (RIGHT). Same pinning / `hideComments` handling as the suggestions.
  const fileAnnotations = useFileAnnotations(sessionId, path);
  const placedAnnotations = useMemo(() => placeAnnotations(fileAnnotations, rows), [fileAnnotations, rows]);
  const annotationsByRow = hideComments ? EMPTY_ANNOTATIONS_BY_ROW : placedAnnotations;
  // Issue #774 (docs/design.md §41 "表示（web）"): the current question threads
  // of this file, placed like the suggestions — pinned out of a gap whatever
  // `hideComments` says, the cards hidden with it.
  const fileQuestions = useFileQuestions(sessionId, path);
  const placedQuestions = useMemo(() => placeQuestions(fileQuestions, rows), [fileQuestions, rows]);
  const questionsByRow = hideComments || narrow ? EMPTY_QUESTIONS_BY_ROW : placedQuestions;
  // docs/design.md §103: the worktree notes of this file, under their rows (those whose lines still read as they did; the rest are in the list).
  const allNotes = useNotes(sessionId);
  const placedNotes = useMemo(() => (notesAllowed ? placeNotes(allNotes, path, rows, noteRange) : EMPTY_NOTES_BY_ROW), [notesAllowed, allNotes, path, rows, noteRange]);
  const commentDraft = useAppStore((s) => diffDraftOf(s.commentDraft));
  const openCommentDraft = useAppStore((s) => s.openCommentDraft);
  // A note's draft is drawn only where notes are on, and a comment's only where they are not.
  const draft =
    commentDraft?.subject === 'line' &&
    commentDraft.path === path &&
    (commentDraft.noteSurface !== undefined) === notesAllowed &&
    !noteDraftOutOfRange(commentDraft, shownNoteRange, unpushedGone)
      ? commentDraft
      : null;
  // A plain NEW draft (never an edit of an existing pending comment, nor a
  // reply) — the only kind that still gets its own slot (the `editor`
  // field of its row's `{ type: 'comments' }` display item, below) and the
  // only kind the "+" drag's range-setting applies to. An EDIT or a REPLY both
  // render INSIDE their thread's own `ThreadCard` (swapped into that one comment's
  // slot, or the foot) — `threadsByRow` (below) never needs to filter
  // anything out for either, unlike stage 3's single-comment cards.
  const isNewDraft = draft !== null && draft.commentId === null && draft.replyToThreadId === null;
  // `rows`/`commentable` for callbacks that outlive a render (the drag loops
  // below, and a "+" click reading the selection) — see `rowsRef`'s doc.
  const rowsRef = useRef(rows);
  const commentableRef = useRef(commentable);
  useLayoutEffect(() => {
    rowsRef.current = rows;
    commentableRef.current = commentable;
  }, [rows, commentable]);
  // The diff's draft as this diff draws it: not a note's left draft of another range (§103).
  const diffDraftHere = useCallback(
    (draft: Parameters<typeof diffDraftOf>[0]) => {
      const d = diffDraftOf(draft);
      return noteDraftOutOfRange(d, shownNoteRange, unpushedGone) ? null : d;
    },
    [shownNoteRange, unpushedGone],
  );
  // #374 (docs/design.md §16 "スレッド", "複数行の作成", "行番号の選択"): the "+" drag and the line-number press share their pointer loop with the
  // peek cards (`useRangeGestures`); only how a row is found here and what a finished "+" drag does to the draft are this file's.
  const applyPlusRange = useCallback(
    (side: DiffSide, range: { start: number; end: number }) => {
      const store = useAppStore.getState();
      const outcome = dragOutcome(lineDraftOf(diffDraftHere(store.commentDraft)), path, side, range);
      if (outcome.type === 'setRange') store.setCommentDraftRange(outcome.range);
      else {
        const mode = commentsAllowed ? 'comment' : 'question';
        const noteSurface = notesAllowed ? ('diff' as const) : undefined;
        if (outcome.startLine === undefined) store.openCommentDraft(path, side, outcome.line, { mode, noteSurface, noteRange: noteSurface === undefined ? undefined : shownNoteRange });
        else store.openCommentDraft(path, side, outcome.line, { startLine: outcome.startLine, mode, noteSurface, noteRange: noteSurface === undefined ? undefined : shownNoteRange });
        if (revealDraft !== undefined && !draftTookTarget(lineDraftOf(diffDraftHere(useAppStore.getState().commentDraft)), path, side, outcome.line)) revealKeptNote(revealDraft);
      }
    },
    [path, commentsAllowed, notesAllowed, revealDraft, diffDraftHere, shownNoteRange],
  );
  const { drag, onPlusPointerDown, onNumPointerDown, clickSuppressed } = useRangeGestures({
    path,
    narrow: narrowTouch,
    oneNumber: narrow,
    rowsRef,
    commentableRef,
    scrollEl: () => scrollElRef.current,
    gridEl: () => anchorRef.current,
    topInset: () => headerHeight,
    rowAt: (x, y, side) => rowIndexAtPoint(x, y, anchorRef.current, side),
    onPlusRange: applyPlusRange,
  });
  const onOpenComment = useCallback(
    (side: DiffSide, line: number) => {
      if (clickSuppressed()) return;
      // #374: the "+" of a line-number selection's last-chosen line makes the
      // selection's range; any other "+" is a single line. A selection is
      // spent once a draft opened or its range was set (the draft's own range
      // takes over the tint).
      const store = useAppStore.getState();
      const outcome = selectionOutcome(store.lineSelection, lineDraftOf(diffDraftHere(store.commentDraft)), path, side, line, rowsRef.current, commentableRef.current);
      if (outcome?.type === 'setRange') {
        const nonce = store.commentDraft?.openedNonce;
        store.setCommentDraftRange(outcome.range);
        // The same range again changes nothing (no refocus of its own).
        if (useAppStore.getState().commentDraft?.openedNonce === nonce) store.refocusCommentDraft();
        store.clearLineSelection();
        return;
      }
      const target = outcome ?? { line, startLine: undefined };
      // Where comments aren't allowed the draft is a question from the start; in the Develop changes it is a note (§103).
      const mode = commentsAllowed ? 'comment' : 'question';
      const noteSurface = notesAllowed ? ('diff' as const) : undefined;
      if (target.startLine === undefined) openCommentDraft(path, side, target.line, { mode, noteSurface, noteRange: noteSurface === undefined ? undefined : shownNoteRange });
      else openCommentDraft(path, side, target.line, { startLine: target.startLine, mode, noteSurface, noteRange: noteSurface === undefined ? undefined : shownNoteRange });
      // A draft with text elsewhere is kept and refocused instead of opening
      // here: then nothing was made, and the selection stays.
      if (draftTookTarget(lineDraftOf(diffDraftHere(useAppStore.getState().commentDraft)), path, side, target.line)) store.clearLineSelection();
      else if (revealDraft !== undefined) revealKeptNote(revealDraft);
    },
    [openCommentDraft, path, commentsAllowed, notesAllowed, revealDraft, diffDraftHere, shownNoteRange, clickSuppressed],
  );
  // Where a NEW draft's editor belongs, resolved against THIS render's
  // `rows` — recomputed on every `rows` change (a `head_updated` refresh
  // included), which is exactly what lets a draft "survive" a refresh
  // (docs/design.md §16 "行コメント" "下書き"). It's kept at "the same line
  // number" per the design's own rule, always re-resolving
  // `(draft.side, draft.line)` directly — `null` means it does
  // NOT render inline — either the line doesn't exist at all, or (M4 段階
  // 3b review fix) it does but isn't currently RENDERED (a collapsed
  // declaration, or hidden by `h`) — `FileDiffSection`'s tail block picks
  // up both cases (see that component's own `draftPlacement`).
  const draftRowIndexBase = useMemo(() => {
    if (!isNewDraft || !draft) return null;
    const found = lineRowIndex(rows, draft.side, draft.line);
    const idx = found !== null && commentable.get(found)?.[draft.side] ? found : null;
    // Whether the row is drawn is decided below (`draftRowIndex`), by one rule or the other.
    return idx;
  }, [isNewDraft, draft, rows, commentable]);
  // A NEW draft's own header position — `L8`, `L8 (base)`, or (once a
  // multi-line range has been dragged out — see `onPlusPointerDown`
  // below) `L24–25`/`L24–25 (base)`. M4 review fix (a9): shared with
  // `FileDiffSection.tsx`'s own tail editor and `RenderedDiff.tsx`'s
  // popover editor — see `draftPositionLabel`'s own doc.
  const editorPosition = isNewDraft && draft ? draftPositionLabel(draft.side, draft.line, draft.startLine) : '';
  // M4 段階 4b review fix (S1a): which thread (if any) an EDIT/REPLY draft
  // in THIS file targets — `null` for a NEW draft (nothing to protect from
  // `hideComments` yet; its own `editor` slot on a `{ type: 'comments' }`
  // item is untouched by that toggle already) or when no draft is open at
  // all.
  const draftTargetThreadId = useMemo(() => {
    if (!draft) return null;
    if (draft.replyToThreadId !== null) return draft.replyToThreadId;
    if (draft.commentId !== null) {
      return fileThreads.find((t) => t.comments.some((c) => c.id === draft.commentId))?.id ?? null;
    }
    return null;
  }, [draft, fileThreads]);
  // `hideComments` empties this to `EMPTY_THREADS_BY_ROW` (cards hidden —
  // the "+"/editor/counts stay, only cards go) — EXCEPT a thread an open
  // EDIT/REPLY draft targets: that thread holds the editor itself, so
  // hiding it would make the reader's own in-progress edit/reply vanish
  // out from under them (M4 段階 4b review fix, S1a — "エディタのある
  // スレッドは c / 折りたたみ / 末尾送りでも消えない", docs/design.md §16
  // "スレッド"). A thread whose row is ALSO folded/hidden (not just
  // `hideComments`) still disappears from here regardless — that case
  // falls through to `FileDiffSection`'s own tail fallback instead (see
  // that component's own `draftTargetThread`).
  const threadsByRow = useMemo(() => {
    if (!hideComments) return placedThreads.inline;
    if (draftTargetThreadId === null) return EMPTY_THREADS_BY_ROW;
    for (const [rowIndex, threads] of placedThreads.inline) {
      const match = threads.find((t) => t.id === draftTargetThreadId);
      if (match) {
        const kept = new Map<number, LineThread[]>();
        kept.set(rowIndex, [match]);
        return kept;
      }
    }
    return EMPTY_THREADS_BY_ROW;
  }, [hideComments, placedThreads.inline, draftTargetThreadId]);
  // Split into primitives before the `useMemo`s below (rather than closing
  // over `draft` itself) specifically so their dep arrays can name exactly
  // `draftSide`/`draftLine`/`draftStartLine` — a fresh `draft` OBJECT on
  // every keystroke (its `text` changing) would otherwise force these (and
  // so `displayItems`, further down) to recompute on every keystroke too,
  // for a value that never actually needs to change until the position
  // itself does.
  const draftSide = isNewDraft ? draft?.side : undefined;
  const draftLine = isNewDraft ? draft?.line : undefined;
  const draftStartLine = isNewDraft ? (draft?.startLine ?? null) : null;
  // The selection of this file's line numbers (`store.lineSelection`): lit on
  // its side, with its last-chosen line's "+" kept visible.
  // A peek card's selection is the card's own (`PeekPanel`), not this file's.
  const fileSelection = useAppStore((s) => (s.lineSelection?.path === path && !s.lineSelection.card ? s.lineSelection : null));
  const selectionEnd = useMemo(() => (fileSelection ? selectionEndRow(rows, fileSelection) : null), [rows, fileSelection]);
  // The selection made in a peek card of THIS file's chains: its bar is drawn here (`CardSelectionBar`), so it lasts while the selection does.
  const hostCardSelection = useAppStore((s) => (s.lineSelection?.card?.hostPath === path ? (s.lineSelection as LineSelection & { card: NonNullable<LineSelection['card']> }) : null));
  // The narrow screen's selection bar (docs/design.md §92). The row of an end line may be out of the window (the pane scrolled on, the
  // file far away): `rowElementIn` finds it in the DOM, and the bar's Comment brings it into view first (the bar holds `useJumpToRow`,
  // the landing of a Suggestion's jump, so the desktop's `SplitDiff`s have no such subscription) so the editor is mounted, and gets the
  // focus, where the reader is.
  // In Unified a modified row is two lines: the `-` carries `data-row-base` and the `+` carries `data-row`; so the line of the selection's
  // SIDE is asked for (a `-` line that stands alone carries `data-row`).
  const rowElementIn = useCallback((rowIndex: number, side: DiffSide): HTMLElement | null => {
    const grid = anchorRef.current;
    if (!grid) return null;
    if (side === 'left') {
      return grid.querySelector<HTMLElement>(`[data-row-base="${rowIndex}"]`) ?? grid.querySelector<HTMLElement>(`[data-row="${rowIndex}"]`);
    }
    return grid.querySelector<HTMLElement>(`[data-row="${rowIndex}"]`);
  }, []);
  // The bar takes 44px from the pane when it appears: an end line that fell below the new edge is scrolled up by what is hidden.
  const barShown = narrowTouch && fileSelection !== null;
  const selectionEndRef = useRef(selectionEnd);
  const selectionSideRef = useRef<DiffSide>('right');
  useLayoutEffect(() => {
    selectionEndRef.current = selectionEnd;
    if (fileSelection) selectionSideRef.current = fileSelection.side;
  }, [selectionEnd, fileSelection]);
  useKeepSelectionEndAboveBar(
    barShown,
    selectionEnd,
    () => {
      const index = selectionEndRef.current;
      return index === null ? null : rowElementIn(index, selectionSideRef.current);
    },
    () => scrollElRef.current,
  );
  const selectionEndInView = useCallback((): boolean => {
    const index = selectionEndRef.current;
    const el = index === null ? null : rowElementIn(index, selectionSideRef.current);
    const pane = scrollElRef.current;
    if (!el || !pane) return false;
    const r = el.getBoundingClientRect();
    const p = pane.getBoundingClientRect();
    return r.top >= p.top && r.bottom <= p.bottom;
  }, [rowElementIn, scrollElRef]);
  const dragLineOf = (rowIndex: number | null): DragLine | undefined =>
    drag && rowIndex !== null ? (dragLineFor(rowIndex, drag.anchorRow, drag.endRow, drag.side) ?? undefined) : undefined;
  /** The side whose "+" is shown on `rowIndex` without a hover: the pressed
   * row of the "+" drag running, else the last-chosen line of the selection. */
  const endMarkSide = (rowIndex: number | null): DiffSide | undefined => {
    // The "+" pressed stays on its row (a line-number drag pressed none).
    if (drag) return drag.plus && drag.anchorRow === rowIndex ? drag.side : undefined;
    // A selection's mark only where its "+" exists (a commentable line).
    if (!fileSelection || selectionEnd === null || selectionEnd !== rowIndex) return undefined;
    return commentable.get(selectionEnd)?.[fileSelection.side] ? fileSelection.side : undefined;
  };
  // Which rows' number cells to tint, on which side: the range being dragged
  // while a drag runs, else the NEW draft's current range — only the rows
  // this file's `rows` actually has a matching line number for (defensive;
  // every line in a real range should resolve, but a stray gap in the
  // numbering shouldn't throw). Feeds `Row`'s own `.numRange` tint.
  // Deliberately does NOT force these rows to stay visible/pinned out of a
  // hunk gap the way the draft's own end row is (`commentPinnedRows` below,
  // via `draftRowIndex`) — GitHub itself accepts a range that spans a gap
  // (docs/github-api.md 表 3), so a mid-range row that's currently
  // folded away simply shows no tint until expanded; a known, accepted
  // limitation rather than pinning open potentially large stretches of a
  // gap just to paint a highlight.
  const tintSide = drag ? drag.side : fileSelection ? fileSelection.side : draftSide;
  const tintIndices = useMemo(() => {
    if (drag) return dragRowIndices(rows, drag.side, drag.anchorRow, drag.endRow);
    // A selection tints even one line (the "+" it shows must be findable);
    // it stands in for the draft's own range while it exists.
    if (fileSelection) return selectionRowIndices(rows, fileSelection);
    if (!isNewDraft || draftSide === undefined || draftLine === undefined) return null;
    const start = draftStartLine ?? draftLine;
    if (start === draftLine) return null; // No range yet — nothing to tint.
    const set = new Set<number>();
    for (let n = start; n <= draftLine; n++) {
      const idx = lineRowIndex(rows, draftSide, n);
      if (idx !== null) set.add(idx);
    }
    return set;
  }, [drag, fileSelection, isNewDraft, draftSide, draftLine, draftStartLine, rows]);

  // -- M3 stage 3: hover + peek (docs/design.md §9–§10) --------------
  //
  // `lsp/status` is polled by whichever `SplitDiff`s happen to be mounted
  // — TanStack Query dedupes identical query keys into one shared
  // subscription/network request, so calling this per-file (rather than
  // threading a prop down from `DiffView`, which also shows its own copy
  // in the header bar) costs nothing extra and keeps this component
  // self-contained.
  const lspStatusQuery = useLspStatus(sessionId);
  // Which LSP language (if any) serves `path` — `lspLanguageForPath` reads
  // `lsp/status`'s own `languages` table rather than a hardcoded extension
  // list (Issue #40 stage 2, docs/design.md §8). `undefined` `data` (status
  // not loaded yet) makes this `null`, same as an unrecognized extension —
  // the feature stays off until the first successful `lsp/status` answer,
  // same as before this stage (when `isGoFile` in effect meant "status
  // unknown" and "not Go" the same way, since `lspAllowed` already
  // required `data` to exist).
  const lspLanguage = lspLanguageForPath(path, lspStatusQuery.data?.languages);
  const lspLanguageStatus = lspLanguage ? lspStatusQuery.data?.languages[lspLanguage] : undefined;
  // `off` is allowed too (not just `ready`/`starting`): docs/design.md §8's
  // lazy start — a hover request while `off` is exactly
  // what lazily starts that language's server in the first place (see
  // `serpiff_core::lsp::LspManager::get`), and `lsp/status`'s own poll
  // picks up the transition to `starting`/`ready` shortly after. Only
  // `failed` (the server tried and gave up), `untrusted` (docs/design.md
  // §8 "信頼", Issue #164 — an untrusted Rust session, no process ever
  // spawned), the global `enabled: false`, and that language's OWN
  // `enabled: false` actually hide the feature — and a `path` no language
  // in the table matches at all never gets this far (`lspLanguage ===
  // null` short-circuits `hoverAllowed` below, avoiding a request the
  // server would just 422).
  // docs/design.md §28: on a commit's diff `useLspStatus` and the LSP queries
  // read the commit's scope (`commit=<sha>`), so this needs no read-only gate.
  const hoverAllowed =
    lspStatusQuery.data?.enabled === true &&
    lspLanguageStatus?.enabled === true &&
    lspLanguageStatus.state !== 'failed' &&
    // docs/design.md §8 "信頼", Issue #164: an untrusted Rust session's
    // hover is unavailable too — no process is ever spawned for it.
    lspLanguageStatus.state !== 'untrusted';
  // Whether some language serves `path` at all: the hover / click handlers are attached then, even
  // when the gate above stops the request — the reason is shown instead (docs/design.md §8
  // 「出ない理由を見せる」). A path no language matches stays silent.
  const lspServed = lspLanguage !== null;

  const hoverPointer = useHoverIdentifier();
  // The word's kind first (docs/design.md §10 「ホバーにも挟む」): only an identifier is asked of the server.
  const hoverTokenKindQuery = useTokenKind(
    sessionId,
    path,
    hoverPointer.target?.line,
    hoverPointer.target?.ident.charStart,
    hoverPointer.target !== null,
  );
  const hoverIsIdentifier = isSettledIdentifier(hoverTokenKindQuery);
  const hoverQuery = useHover(
    sessionId,
    path,
    hoverPointer.target?.line,
    hoverPointer.target?.ident.charStart,
    hoverAllowed && hoverPointer.target !== null && hoverIsIdentifier,
  );
  // Why there is no hover to show on the dwelled identifier (docs/design.md §8 「出ない理由を見せる」):
  // the gate stopped the request (`statusReason`) or it failed / is not ready (`errorReason`).
  // `suppressed`, an empty answer and a Rejected 422 give none.
  const t = useT();
  // The Develop changes' "+" adds a note, not a comment (§103); the rows are handed the label, so none of them reads the context.
  const notePlusLabel = notesAllowed ? t('develop.notes.addNote') : undefined;
  const hoverReasonShown =
    hoverPointer.target !== null && hoverIsIdentifier && (!hoverAllowed || !hoverQuery.data)
      ? hoverReason(lspStatusQuery.data, lspLanguage, hoverAllowed ? hoverQuery.error : null, t)
      : null;
  // Destructured to plain local bindings (not `hoverPointer.onMove`/
  // `.onLeave`/`.dismiss` inline below) so `useCallback`'s dependency
  // array names single stable identifiers — all three are themselves
  // STABLE across renders (see `useHoverIdentifier`'s own `useCallback`s),
  // which is what keeps `onIdentifierHover`/`onIdentifierLeave`/
  // `onIdentifierClick` below stable too, and so `Row`'s `memo` intact;
  // depending on the whole `hoverPointer` object (a fresh one every
  // render) would defeat that.
  const { onMove: hoverOnMove, onLeave: hoverOnLeave, dismiss: hoverDismiss } = hoverPointer;
  const onIdentifierHover = useCallback(
    (side: 'left' | 'right', line: number, lineText: string, cellEl: HTMLElement, clientX: number, clientY: number) => {
      if (!lspServed) return;
      hoverOnMove(side, line, lineText, cellEl, clientX, clientY);
    },
    [lspServed, hoverOnMove],
  );
  // Attached to the SAME cell as `onIdentifierHover` above (`Row`'s own
  // `onMouseLeave` on its right-hand text cell) — cancels a dwell/replay
  // left over from THIS cell the instant the pointer leaves it, rather
  // than waiting for `.grid`'s own `onMouseLeave` below, which a peek
  // card rendered inside this very grid never reaches; see
  // `lib/useHoverIdentifier.ts`'s own doc on `onLeave`.
  const onIdentifierLeave = useCallback(() => {
    if (!lspServed) return;
    hoverOnLeave();
  }, [lspServed, hoverOnLeave]);

  // Open peek CHAINS, keyed by the row they were opened from — see the
  // module doc comment above and `store.ts`'s own `peeksByPath` doc
  // (2026-09-26 review, #131, 段階 2b: lifted from local `useState` into the
  // store). Version-tagged against `rowsVersion` (like `expanded` below), and
  // cleared entirely on unmount (see the effect near this component's other
  // unmount-only cleanup, below).
  //
  // Version-tagged (#149 e1): `peeks` is empty unless the stored chains were
  // opened against THIS render's `rowsVersion`, so the render that first sees
  // a replaced `rows` never reads the old chains (see `peeksByPath`'s doc).
  //
  // `rowsVersion`: `lib/rowsSignature.ts`'s `rawRowsSignature`, memoized per
  // `rows` ARRAY identity, so the same content always yields the same string
  // (see `expanded`'s own doc below, which stamps `gapExpanded` with it too).
  const rowsVersion = rawRowsSignature(rows);
  const peeksEntry = useAppStore((s) => s.peeksByPath.get(path));
  const peeks = versionedPeeks(peeksEntry, rowsVersion);
  // This file's rows were replaced: `versionedPeeks` already reads its chains as gone, but nothing is written to the store
  // for that, so a draft started in one of its cards must be settled here (docs/design.md §10 "カードが見えなくなったときの書きかけ").
  useEffect(() => {
    useAppStore.getState().settleCardDraftForRows(path, rowsVersion);
  }, [path, rowsVersion]);
  // The call sites of the open Calls peeks hanging off this file's rows (docs/design.md §12): the
  // first link of a chain whose call is made in this file's own row, not in a card.
  // Keyed by content, so a peek change that leaves the marks alone (a window widened, a nested peek
  // opened) hands every `Row` the same array again and `memo` holds.
  const hostMarksKey = (() => {
    const all: CharRange[] = [];
    for (const chain of peeks.values()) if (chain[0]?.siteMarks) all.push(...chain[0].siteMarks);
    return all.length > 0 ? JSON.stringify(all) : '';
  })();
  const hostMarks = useMemo<CharRange[] | undefined>(() => (hostMarksKey ? JSON.parse(hostMarksKey) : undefined), [hostMarksKey]);
  const setPeeksForPath = useAppStore((s) => s.setPeeksForPath);
  const clearPeeksForPath = useAppStore((s) => s.clearPeeksForPath);
  const setPeeks = useCallback(
    (updater: (prev: Map<number, PeekChain>) => Map<number, PeekChain>) => setPeeksForPath(path, rowsVersion, updater),
    [setPeeksForPath, path, rowsVersion],
  );
  // 2026-09-26 review, #131: unlike the local `useState` this replaced, store
  // state outlives the component unless told otherwise — mirrors
  // `RenderedDiff.tsx`'s own `renderedOpenPopover` unmount cleanup exactly
  // (that field's own doc in store.ts). Empty deps: genuinely unmount-only,
  // never meant to re-run mid-life (`path` is stable for as long as this
  // component instance is mounted for a given file).
  // eslint-disable-next-line react-hooks/exhaustive-deps -- unmount-only; see the comment above.
  useEffect(() => () => clearPeeksForPath(path), []);

  // #101 (docs/design.md §10, "Viewed のチェックで閉じないときは起点行の位置を保つ"): finds
  // row `row`'s chain's own root row — the `{ type: 'row' }` item the whole
  // chain hangs off of — as a live DOM node, for `beginTickAnchorWatch`
  // below to measure and restore. `null` when nothing is currently open at
  // `row`, or the peek's own wrapper can't be found.
  //
  // The anchor is the peek's own `previousElementSibling`, not the row's
  // `data-index` or a declaration DOM id: an ordinary (non-anchor) row has
  // neither, but `computeDisplayItems`/`insertPeeks` always place a
  // `{ type: 'peek' }` item immediately after the `{ type: 'row' }` item it
  // belongs to, and TanStack Virtual renders `getVirtualItems()` in that
  // same array order — so as long as both are within the currently rendered
  // (non-virtualized-out) range, which they are here (the reader is looking
  // at the very card being ticked), the peek's previous sibling IS that
  // row's own DOM node. `data-peek-row` (set on the peek's wrapper `<div>`
  // below, in the render) is what locates the peek itself, since a chain's
  // `key` — unlike its row — never appears in the DOM as an attribute.
  // Issue #229 (Unified): still true — `unifyDisplayItems` keeps a peek
  // right after its row's HEAD line (`+`, or the one line of a context
  // row; a peek only ever opens from head text), after that line's RIGHT
  // comments like Split's, and never after a `-` line.
  const findChainRootRow = useCallback(
    (row: number): HTMLElement | null => {
      const container = scrollElRef.current;
      const peekEl = container?.querySelector(`[data-peek-row="${row}"]`);
      const anchorEl = peekEl?.previousElementSibling;
      return anchorEl instanceof HTMLElement ? anchorEl : null;
    },
    [scrollElRef],
  );

  // #101: a TICKED Viewed checkbox — `PeekPanel`'s own header control, at
  // ANY depth (`onBeforeViewedToggle`, PeekPanel.tsx's own doc) — is NOT
  // routed through the close alignment (`requestPeekAlign`, below),
  // which waits for `peeks` to change.
  // Ticking folds the peeked declaration in ITS OWN file as an IMMEDIATE
  // side effect of the mutation it triggers, but whether that tick ALSO
  // cascades a close (`PeekChainWatcher`, above) depends on the OTHER
  // links' own viewed state (`viewedSuffixStart`, `lib/peekChain.ts`) —
  // ticking an OUTER level first, while an inner one is still unviewed
  // (the common "outer-first" reading order), closes NOTHING at all. Since
  // "wait for `peeks` to change" is exactly what the close alignment
  // depends on, reusing it here would never fire for a tick that doesn't
  // cascade — leaving the fold's own shift uncompensated.
  //
  // So a tick starts its OWN `alignUnderHeader` watch immediately and
  // synchronously, right when the checkbox is clicked, entirely
  // independent of whether `peeks` ever changes afterward. Since
  // `alignUnderHeader` keeps re-checking its target for `ALIGN_WATCH_MS`
  // regardless of what moves it, ONE watch started here already covers
  // BOTH possible reflows a tick can cause: the fold's own (near-immediate)
  // and the cascade close's (a React tick later, if one happens at all).
  // When the cascade DOES close something, Issue #1366 (docs/design.md §10
  // 「閉じたら、画面外の行をヘッダの直下に合わせる」) takes over: `onCascadeClose` below
  // requests an alignment of the row that opened the outermost closed level,
  // whose watch (`startScrollWatch`) first stops this one — so the two never
  // fight over `scrollTop`. A row only the close brought into view is not
  // aligned, and this watch keeps running.
  // `scrollWatchStopRef` holds the currently-running watch's own stop
  // function so a second tick shortly after the first cancels it, rather
  // than two watches fighting over the same `scrollTop`; the effect below
  // does the same on unmount, so a watch never keeps nudging `scrollTop`
  // after this file's own `SplitDiff` is gone.
  //
  // Issue #1366 (docs/design.md §10 「閉じたら、画面外の行をヘッダの直下に合わせる」): the same slot also holds the
  // watch of the close alignment (`requestPeekAlign`, below), so the two never run at once and
  // fight over `scrollTop`: starting either stops the other (`startScrollWatch`).
  const scrollWatchStopRef = useRef<(() => void) | null>(null);
  useEffect(() => () => scrollWatchStopRef.current?.(), []);
  const startScrollWatch = useCallback((stop: () => void): void => {
    scrollWatchStopRef.current?.();
    scrollWatchStopRef.current = stop;
  }, []);
  // The tick's watch while it is still running, so a cascade close can put the root row back before it
  // measures the line it switches to.
  const tickWatchRef = useRef<{ el: HTMLElement; offset: number } | null>(null);
  // The last card-header Viewed toggle (any direction), for `onCascadeClose`'s `cascadeFollowsTick`.
  const tickMarkRef = useRef<TickMark | null>(null);
  const beginTickAnchorWatch = useCallback(
    (row: number): void => {
      tickMarkRef.current = { row, at: Date.now() };
      const anchorEl = findChainRootRow(row);
      const scrollEl = scrollElRef.current;
      if (!anchorEl || !scrollEl) {
        // Nothing to keep: the previous watch (a tick's or an alignment's) still ends.
        scrollWatchStopRef.current?.();
        scrollWatchStopRef.current = null;
        return;
      }
      const targetOffset = anchorEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
      const watch = { el: anchorEl, offset: targetOffset };
      tickWatchRef.current = watch;
      startScrollWatch(
        alignUnderHeader(scrollElRef, () => (anchorEl.isConnected ? anchorEl : null), targetOffset, () => {
          if (tickWatchRef.current === watch) tickWatchRef.current = null;
        }),
      );
    },
    [findChainRootRow, scrollElRef, startScrollWatch],
  );

  // Issue #1366, #1686 (docs/design.md §10 「閉じたら、画面外の行をヘッダの直下に合わせる」): the line an open or
  // close acted on. Recorded by `requestPeekAlign` right before `setPeeks` is called (outside the updater, from
  // the current `peeks`) and consumed by the `useLayoutEffect` after the display maps are built (next to the
  // `peekLanding` effect), i.e. on the `peeks` commit. `hold` is where the line stays (`peekAlignHold`);
  // `null` puts it under the header if the close left it off screen. A ref, so recording never renders,
  // expiring after one frame so a `setPeeks` that changes nothing cannot leave a target for some later,
  // unrelated commit. Closes use `peekLinkOrigin(chain before the close, outermost closed level, row)`.
  const pendingAlignRef = useRef<{ target: PeekAlignTarget; hold: number | null } | null>(null);
  // How to find and clear a target's line, from the latest commit's display maps (declared further down).
  const alignLookupRef = useRef<{ line: (target: PeekAlignTarget) => HTMLElement | null; clearance: (target: PeekAlignTarget) => number } | null>(null);
  const requestPeekAlign = useCallback(
    (target: PeekAlignTarget, mode: 'open' | 'close' = 'close'): void => {
      const lookup = alignLookupRef.current;
      const pane = scrollElRef.current;
      const hold =
        lookup && pane
          ? peekAlignHold(mode, lookup.line(target)?.getBoundingClientRect() ?? null, pane.getBoundingClientRect(), lookup.clearance(target), anchorRef.current?.getBoundingClientRect())
          : null;
      if (mode === 'open' && hold === null) return; // Nothing to keep: an open never goes under the header.
      const pending = { target, hold };
      pendingAlignRef.current = pending;
      requestAnimationFrame(() => {
        if (pendingAlignRef.current === pending) pendingAlignRef.current = null;
      });
    },
    [scrollElRef],
  );

  // The last time the reader acted on this pane with one of the inputs that also stop `alignUnderHeader`
  // (`lib/scrollAlign.ts`). A Viewed cascade close waits for the write; if the reader has moved since the
  // toggle, the close does not align (`onCascadeClose`, §10).
  const lastPaneInputAtRef = useRef(0);
  useEffect(() => {
    const paneEl = scrollElRef.current;
    if (!paneEl) return;
    const onInput = (e: Event) => {
      // Pressing a modifier again while waiting for the Viewed write is not the reader moving.
      if (e instanceof KeyboardEvent && ['Meta', 'Control', 'Shift', 'Alt'].includes(e.key)) return;
      lastPaneInputAtRef.current = Date.now();
    };
    const options = { capture: true, passive: true } as const;
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const type of events) paneEl.addEventListener(type, onInput, options);
    return () => {
      for (const type of events) paneEl.removeEventListener(type, onInput, options);
    };
  }, [scrollElRef]);

  // Closes a whole chain (the root card's × — depth 0 — or the Ctrl+click
  // toggle below): unlike `onCloseAt` further down, this always removes
  // the row's map entry outright rather than leaving a shorter, non-empty
  // chain behind. Keeps the chain's origin row in place, or aligns it under the header when off screen (§10).
  const closePeek = useCallback((row: number, side?: 'left' | 'right') => {
    const chain = peeks.get(row);
    if (chain) requestPeekAlign(peekLinkOrigin(chain, 0, row, side));
    setPeeks((prev) => {
      if (!prev.has(row)) return prev;
      const next = new Map(prev);
      next.delete(row);
      return next;
    });
  }, [peeks, requestPeekAlign, setPeeks]);

  // The three chain operations (`lib/peekChain.ts`) go through `setPeeks`'s
  // functional updater; the ones that measure a line first also read `peeks`.
  // Each takes the ROOT row explicitly rather than being bound to one row
  // apiece: the render below (the `{ type: 'peek' }` display item and
  // `PeekStack`'s own callbacks) closes over `displayItem.row` at the call
  // site instead, which is simpler than maintaining one callback per open row.
  // Keeps the clicked line in place: the card window may shift and move it (§10, #1686). Measured here,
  // not at the click, because the definition answer arrives later.
  const onOpenNested = useCallback((row: number, depth: number, localIndex: number, decl: DeclRef) => {
    if (peeks.has(row)) requestPeekAlign({ kind: 'peekLine', row, depth, localIndex, side: 'right' }, 'open');
    setPeeks((prev) => {
      const chain = prev.get(row);
      if (!chain) return prev; // Shouldn't happen — a nested open always comes from an already-open chain.
      const next = new Map(prev);
      next.set(row, openAt(chain, depth, { decl, fromLocalIndex: localIndex }));
      return next;
    });
  }, [peeks, requestPeekAlign, setPeeks]);
  // `closeAt`'s own `setPeeks` update, WITHOUT requesting an alignment — split
  // out from `onCloseAt` below. `PeekPanel`'s own refetch-reset effect
  // (its own doc, PeekPanel.tsx) calls it directly: that is not a
  // reader-initiated close at all (this panel's file simply refetched out
  // from under it, most often a genuine no-op per the bail-out below), so
  // there is no row worth aligning. `PeekChainWatcher`'s cascade goes
  // through `onCascadeClose` below, which aligns only when it really closed.
  const applyCloseAt = useCallback((row: number, depth: number) => {
    setPeeks((prev) => {
      const chain = prev.get(row);
      if (!chain) return prev;
      const closed = closeAt(chain, depth);
      // Nothing was open that deep — the common case for the refetch reset
      // a childless card runs (`PeekPanel`'s own `rows` effect). Bailing
      // out keeps the chain array, the `Map` and everything derived from
      // it (`peekKeysByRow`, `displayItems`) identical, so the virtualizer
      // sees no change at all.
      if (closed.length === chain.length) return prev;
      const next = new Map(prev);
      // Closing depth 0 empties the chain — same "delete the row entirely"
      // rule `closePeek` follows, so the row leaves `peekKeysByRow` (below)
      // instead of lingering as a peek item with nothing in it.
      if (closed.length === 0) next.delete(row);
      else next.set(row, closed);
      return next;
    });
  }, [setPeeks]);
  // The card's own × (and a Ctrl+click toggling a nested child closed) —
  // both genuine, direct clicks that always DO close something (the card
  // exists at `depth`/`depth + 1`, so `closeAt` can never be a no-op for
  // either), with no tick/fold involved at all. Keeps the line that opened level `depth` — the outermost
  // level closed — in place, or aligns it under the header when off screen (§10).
  const onCloseAt = useCallback(
    (row: number, depth: number, side?: 'left' | 'right') => {
      const chain = peeks.get(row);
      if (chain) requestPeekAlign(peekLinkOrigin(chain, depth, row, side));
      applyCloseAt(row, depth);
    },
    [peeks, requestPeekAlign, applyCloseAt],
  );
  // `PeekChainWatcher`'s cascade (a Viewed tick closing the trailing viewed
  // levels). The watcher fires for ANY false → true of a level's Viewed — the
  // `v` key, a file-level Viewed, the same declaration ticked in another
  // file's chain — which §10 leaves as it was, so it aligns only when this
  // chain's own card header checkbox was just ticked (`tickMarkRef`, set by
  // `beginTickAnchorWatch`, consumed here). Then it aligns the line that
  // opened the outermost closed level, like a ×; the alignment's
  // `startScrollWatch` stops the tick's watch first, so the two never fight
  // over `scrollTop`. A line only the close brought into view is not aligned
  // and the tick's watch keeps running, as it does for a tick that closes
  // nothing and so never reaches here.
  const onCascadeClose = useCallback(
    (row: number, depth: number) => {
      const chain = peeks.get(row);
      const mark = tickMarkRef.current;
      // The cascade waits for the write, so a pane input since the toggle (the checkbox's own pointerdown
      // comes before the mark) means the reader has moved on: do not pull them back.
      if (chain && cascadeFollowsTick(mark, row, Date.now()) && !movedSince(mark?.at, lastPaneInputAtRef.current)) {
        tickMarkRef.current = null;
        // Measure with the root row where the reader left it, not mid-shift from the tick's fold.
        const tick = tickWatchRef.current;
        if (tick?.el.isConnected && scrollElRef.current) alignOnce(scrollElRef.current, tick.el, tick.offset);
        requestPeekAlign(peekLinkOrigin(chain, depth, row));
      }
      applyCloseAt(row, depth);
    },
    [peeks, requestPeekAlign, applyCloseAt, scrollElRef],
  );
  // Issue #152: a peek card's window band was clicked — widens only that link's window
  // (`expandBodyWindowAt`); descendants stay open. Not a close, so no alignment.
  const onExpandWindow = useCallback((row: number, depth: number, side: 'above' | 'below', amount: number) => {
    setPeeks((prev) => {
      const chain = prev.get(row);
      if (!chain) return prev;
      const expanded = expandBodyWindowAt(chain, depth, side, amount);
      if (expanded === chain) return prev;
      const next = new Map(prev);
      next.set(row, expanded);
      return next;
    });
  }, [setPeeks]);
  // Issue #152: the card at `depth` re-read its body — its widened window / include indexes were of
  // the old body, so it goes back to the initial window (`PeekPanel`'s refetch-reset effect).
  const onBodyChanged = useCallback((row: number, depth: number) => {
    setPeeks((prev) => {
      const chain = prev.get(row);
      if (!chain) return prev;
      const reset = resetBodyWindowAt(chain, depth);
      if (reset === chain) return prev;
      const next = new Map(prev);
      next.set(row, reset);
      return next;
    });
  }, [setPeeks]);
  // A band's "return to this peek": closes levels `depth + 1` and deeper, so the line that opened level
  // `depth + 1` stays in place, or goes under the header when off screen (§10). Nothing is closed when `depth` is already the last level.
  const onReturnTo = useCallback((row: number, depth: number) => {
    const chain = peeks.get(row);
    if (chain && chain.length > depth + 1) requestPeekAlign(peekLinkOrigin(chain, depth + 1, row));
    setPeeks((prev) => {
      const chain = prev.get(row);
      if (!chain) return prev;
      const next = new Map(prev);
      next.set(row, returnTo(chain, depth));
      return next;
    });
  }, [peeks, requestPeekAlign, setPeeks]);

  // M3 段階 4: `CallsTree`'s one-shot "open this as a peek anchored at the
  // root" request (docs/design.md §12, "クリック") — the
  // SELECTOR itself narrows to THIS file's own path (not just the effect
  // body below), so a request naming some OTHER open file's anchor never
  // even changes what this component's `useAppStore` subscription returns,
  // and so never re-renders every other mounted `SplitDiff` for a request
  // that isn't theirs.
  const peekRequest = useAppStore((s) => (s.peekRequest?.anchor.path === path ? s.peekRequest : null));
  const clearPeekRequest = useAppStore((s) => s.clearPeekRequest);

  // The landing flash of a jump (docs/design.md §11, "着地点を光らせる") — declared up here because the
  // definition effect below also uses it: a Ctrl/Cmd+click that resolves to a line already on screen
  // flashes that one line (`kind: 'row'`, docs/design.md §8 「出ない理由を見せる」). Its nonces count down
  // from -1 so they never collide with a selection's.
  const [flash, setFlash] = useState<{
    nonce: number;
    target: { kind: 'unit'; key: string } | { kind: 'peek'; row: number } | { kind: 'row'; row: number };
  } | null>(null);
  const flashNonceRef = useRef(0);

  // A single in-flight "resolve this Ctrl/Cmd+click's definition" request
  // — M3 only ever opens ONE peek per click (docs/design.md §10:
  // definition の最初のターゲットを開く), so one slot is enough; a second
  // click before the first resolves simply replaces it (the first
  // response, once it lands, finds `pendingDefinition` already pointing
  // elsewhere and the effect below no-ops — see its own `queryKey`-derived
  // identity, `useDefinition`'s own memoized query).
  const [pendingDefinition, setPendingDefinition] = useState<{
    rowIndex: number;
    /** The clicked side: only the right (head) side's lines are comparable with a resolved target. */
    side: 'left' | 'right';
    line: number;
    character: number;
    /** The clicked word's end (Unicode scalars, like `character`), for "the target is the clicked word". */
    end: number;
    /** M3 段階 4: `'jump'` for a Ctrl/Cmd+Shift+click, `'peek'` for a plain
     * Ctrl/Cmd+click — see the effect below and `onIdentifierClick`. */
    intent: 'peek' | 'jump';
    /** Which question the click asked: `lsp/definition` or (with Option) `lsp/implementation`. */
    kind: LspTargetKind;
    /** Which query is asked now: `kind`, except that a Cmd+click on an interface call goes on to
     * `implementation` (docs/design.md §10 「interface 越しの呼び出しでは Cmd+クリックで実装を開く」). */
    ask: LspTargetKind;
    /** Set while the implementation probe of a Cmd+click is the query asked: the `definition` step's
     * own target (`null` at a position with a call mark, where `definition` is not asked first). */
    probe: { definition: DeclRef | null } | null;
    /** Whether the probe has been (or is being) done: the definition asked after a probe that
     * found nothing does not probe again. */
    probed: boolean;
    /** When the click happened and its sequence number (`lspStartingText`): a click
     * waiting for the server (503 `starting`) or a commit's worktree is dropped after a timeout or once a newer click happened. */
    at: number;
    seq: number;
    /** The click's position in the viewport: where a candidates list opens. */
    x: number;
    y: number;
    /** The clicked cell: the list closes only when a scroller holding it scrolls. */
    anchor: HTMLElement;
  } | null>(null);
  // The list of several definitions (`DefinitionPicker`, docs/design.md §10 「定義が複数あるとき」),
  // kept here beside `pendingDefinition` (the click that produced it) rather than in the store:
  // only this file's own click can open it, and it holds this file's `rowIndex`. `seq` is that
  // click's number — a newer Ctrl/Cmd+click anywhere (`nextDefinitionClick`) makes it stale.
  const [picker, setPicker] = useState<{
    candidates: DeclRef[];
    intent: 'peek' | 'jump';
    kind: LspTargetKind;
    rowIndex: number;
    point: { x: number; y: number };
    anchor: HTMLElement;
    seq: number;
  } | null>(null);
  const sawNotReady = useRef<Preparing>(false);
  // M3 段階 4: a `'jump'` intent resolving to an in-diff declaration calls
  // this instead of opening a peek — `useJumpTo` (not the store's raw
  // `jumpTo`) so the target is revealed (unhidden/expanded) first.
  const { jumpTo } = useJumpTo(sessionId);
  const definitionQuery = useDefinition(
    sessionId,
    path,
    pendingDefinition?.line,
    pendingDefinition?.character,
    pendingDefinition !== null,
    pendingDefinition?.ask ?? 'definition',
  );
  // What a Ctrl/Cmd+click does with ONE chosen definition (docs/design.md §10 / §11 / §36): the
  // single remaining candidate, or the one picked from the list, both come through here.
  // `from` is the click's own context (its `intent` and the clicked `rowIndex`).
  const openCandidate = useCallback(
    (target: DeclRef, from: { intent: 'peek' | 'jump'; kind: LspTargetKind; rowIndex: number; seq: number }, point: { x: number; y: number }) => {
      if (from.intent === 'jump') {
        // docs/design.md §11 "Ctrl+Shift+クリックの解決" / §36: what a JUMP gesture does with the
        // target (`resolveJumpClick`). It never opens a peek — a jump gesture silently opening one
        // reads as broken, not as a reasonable substitute.
        switch (resolveJumpClick(target)) {
          case 'jump':
            // M3 段階 4: a jump to an in-diff declaration.
            //
            // The origin (docs/design.md §11, "戻り先は行") is the CLICKED row,
            // not the cursor (`selection`): a jump-click never moves the cursor,
            // so `[` returning to "wherever the cursor was" would land somewhere
            // the reader never actually looked at. `decl` is whichever unit owns
            // that row — `decls` can be `null` for reasons that have nothing to
            // do with the LSP language table at all (a language `crates/lang`
            // doesn't parse declarations for, a parse error even in a
            // `.go`/`.ts` file, a binary/too-large diff — see `FileDiff.decls`'s
            // own doc), none of which a jump-click (gated on `hoverAllowed`,
            // itself gated on `lspLanguage`) rules out, so this stays defensive
            // rather than assuming `decls` is present.
            jumpTo(target.path, target.key!, {
              origin: {
                path,
                decl: (decls ? unitAtRow(decls, from.rowIndex) : null)?.key ?? null,
                anchor: { kind: 'row', rowIndex: from.rowIndex },
              },
            });
            break;
          case 'outside':
            // When every target is outside the repository, `definitionStep`'s outside arrives here
            // (docs/design.md §10: "in_repo: false は開かない").
            showClickReason(from.seq, point, outsideRepoToast(from.kind, currentT()));
            break;
          case 'full-file':
            // In the repo but not (both `in_diff` AND has a `key`): the full-file pane (§36).
            openFullFile(fullFileOpenOf(target, lspScope.commit));
            break;
        }
      } else if (!target.in_repo) {
        // Same: all targets outside the repository (`definitionStep`'s outside).
        showClickReason(from.seq, point, outsideRepoToast(from.kind, currentT()));
      } else {
        // A fresh root chain: one link, opened from the main diff (not from
        // inside any card, hence `fromLocalIndex: null` — see `PeekLink`'s
        // own doc comment).
        // Nothing above the clicked row moves here, so there is no place to keep (§10).
        setPeeks((prev) => {
          const next = new Map(prev);
          next.set(from.rowIndex, [{ decl: target, fromLocalIndex: null }]);
          return next;
        });
      }
    },
    [path, decls, jumpTo, openFullFile, lspScope.commit, setPeeks],
  );
  useEffect(() => {
    if (!pendingDefinition) return;
    if (definitionQuery.isPending) return; // Still in flight — wait for the next run.
    if (lspLanguage === null) {
      // The file lost its language (`lsp/status` changed under the click): nothing to ask about.
      endIdentifierClick(pendingDefinition.seq);
      // eslint-disable-next-line react/set-state-in-effect
      setPendingDefinition(null);
      return;
    }
    // What the answer means for this click — `lib/peekOutcome.ts`'s `definitionStep`, shared with
    // `PeekPanel` and the full-file pane (docs/design.md §8 「出ない理由を見せる」): wait while the
    // server is not ready (the query asks again by itself), a toast for each reason, a flash when
    // the target is already on screen, or a target to act on.
    const click = { x: pendingDefinition.x, y: pendingDefinition.y };
    const isVisible = (target: DeclRef) => declContains(target, path, pendingDefinition.line);
    const isClickSite = (target: DeclRef) =>
      pendingDefinition.side === 'right' && isClickedWord(target, { path, line: pendingDefinition.line, start: pendingDefinition.character, end: pendingDefinition.end });
    // The implementation probe of a Cmd+click (`lib/interfaceClick.ts`): switch to the implementation
    // or go on with the definition, silently. Both queries are the one click (same `seq` and `at`).
    if (pendingDefinition.probe) {
      const probe = implementationProbeStep({
        language: lspLanguage,
        error: definitionQuery.isError ? definitionQuery.error : null,
        data: definitionQuery.data,
        fetching: definitionQuery.isFetching,
        latest: isLatestDefinitionClick(pendingDefinition.seq),
        definition: pendingDefinition.probe.definition,
        visible: isVisible,
        isClickSite,
        t: currentT(),
      });
      if (probe.kind === 'idle') return;
      const probedDefinition = pendingDefinition.probe.definition;
      if (probe.kind === 'fallback' && probedDefinition === null) {
        // A position with a call mark: only now is `definition` asked (a normal Cmd+click from here).
        sawNotReady.current = false;
        // eslint-disable-next-line react/set-state-in-effect
        setPendingDefinition({ ...pendingDefinition, ask: 'definition', probe: null });
        return;
      }
      endIdentifierClick(pendingDefinition.seq);
      if (probe.kind === 'switch') {
        const from = { ...pendingDefinition, kind: 'implementation' as const };
        if (probe.step.kind === 'target') {
          openCandidate(probe.step.target, from, click);
        } else {
          // eslint-disable-next-line react/set-state-in-effect
          setPicker({ candidates: probe.step.candidates, intent: from.intent, kind: from.kind, rowIndex: from.rowIndex, point: click, anchor: from.anchor, seq: from.seq });
        }
      } else if (probe.kind === 'fallback' && probedDefinition) {
        openCandidate(probedDefinition, pendingDefinition, click);
      }
      // eslint-disable-next-line react/set-state-in-effect
      setPendingDefinition(null);
      return;
    }
    const step = definitionStep({
      kind: pendingDefinition.ask,
      language: lspLanguage,
      error: definitionQuery.isError ? definitionQuery.error : null,
      data: definitionQuery.data,
      latest: isLatestDefinitionClick(pendingDefinition.seq),
      expired: pendingPreparingExpired(pendingDefinition.at),
      sawNotReady: sawNotReady.current,
      // The click resolved back to the declaration the reader is already inside (its own name, a
      // parameter, a `:=` local, a recursive call, ...): a peek would show only the code already on
      // screen, so light the resolved line instead (2026-09-19, from the real app; the flash is #281).
      visible: isVisible,
      isClickSite,
      t: currentT(),
    });
    if (step.kind === 'idle') return;
    if (step.kind === 'wait') {
      if (step.toast) showClickReason(pendingDefinition.seq, { x: pendingDefinition.x, y: pendingDefinition.y }, step.toast.text, step.toast.tone, true);
      sawNotReady.current = step.preparing === 'setup' ? 'setup' : true;
      return;
    }
    // A Cmd+click whose definition is one member of a type (an interface's method): ask
    // `implementation` at the same position before opening it. The pending mark stays.
    if (!pendingDefinition.probed && pendingDefinition.kind === 'definition' && shouldProbeImplementation(step)) {
      sawNotReady.current = false;
      // eslint-disable-next-line react/set-state-in-effect
      setPendingDefinition({ ...pendingDefinition, ask: 'implementation', probe: { definition: step.target }, probed: true });
      return;
    }
    // From here the click is answered (a toast, a flash, a peek, a jump or a list): its pending mark
    // goes (docs/design.md §10 "待っている間の印").
    endIdentifierClick(pendingDefinition.seq);
    if (step.kind === 'drop') {
      if (step.toast) showClickReason(pendingDefinition.seq, { x: pendingDefinition.x, y: pendingDefinition.y }, step.toast.text, step.toast.tone);
      // eslint-disable-next-line react/set-state-in-effect
      setPendingDefinition(null);
      return;
    }
    if (step.kind === 'flash') {
      const row = rows.findIndex((r) => r.right?.number === step.line);
      if (row !== -1) {
        flashNonceRef.current -= 1;
        // eslint-disable-next-line react/set-state-in-effect
        setFlash({ nonce: flashNonceRef.current, target: { kind: 'row', row } });
      }
      // eslint-disable-next-line react/set-state-in-effect
      setPendingDefinition(null);
      return;
    }
    if (step.kind === 'target') {
      openCandidate(step.target, pendingDefinition, { x: pendingDefinition.x, y: pendingDefinition.y });
    } else {
      // eslint-disable-next-line react/set-state-in-effect
      setPicker({
        candidates: step.candidates,
        intent: pendingDefinition.intent,
        kind: pendingDefinition.kind,
        rowIndex: pendingDefinition.rowIndex,
        point: { x: pendingDefinition.x, y: pendingDefinition.y },
        anchor: pendingDefinition.anchor,
        seq: pendingDefinition.seq,
      });
    }
    setPendingDefinition(null);
  }, [
    pendingDefinition,
    definitionQuery.data,
    definitionQuery.isError,
    definitionQuery.isPending,
    definitionQuery.isFetching,
    definitionQuery.error,
    path,
    openCandidate,
    lspLanguage,
    rows,
  ]);

  // A Ctrl/Cmd+click resolved to a specific text cell (`Row`'s own
  // `onRowMouseUp`) — resolves the identifier under the click point and
  // either closes an already-open peek on this row (a small affordance:
  // Ctrl+click again toggles it away) or kicks off `pendingDefinition`
  // above to open a new one. `hoverDismiss()` fires first, unconditionally
  // — the reader has acted on whatever identifier the pointer is over, so
  // the hover tooltip's job is done regardless of what the click itself
  // resolves to (a peek opening, one closing, or nothing at all); a
  // second `hoverDismiss` call further down, once `ident` is actually
  // known, pins down the exact identifier so a coalesced trailing
  // `mousemove` can't re-arm it; see `useHoverIdentifier.ts`'s own doc on
  // `dismiss`.
  const isMounted = useIsMounted();
  // What a click does once `token-kind` says identifier. It runs after the wait, so it reads the
  // newest `rows` / `peeks` / gate (kept in `afterTokenKindRef`, set on every render) rather than the
  // values the click saw; a row that is gone by then drops the click.
  const afterTokenKindRef = useRef<(click: IdentifierClickArgs, seq: number) => void>(() => undefined);
  useEffect(() => {
    afterTokenKindRef.current = ({ rowIndex, side, line, ident, intent, kind, clientX, clientY, cellEl, commit }, seq) => {
      const lineObj = rows[rowIndex]?.[side];
      if (!lineObj || lineObj.number !== line) {
        endIdentifierClick(seq);
        return;
      }
      // The gate stopped the request (LSP off, untrusted, failed): say why instead of doing nothing
      // (docs/design.md §8 「出ない理由を見せる」). A path no language serves has no handler at all.
      if (!hoverAllowed) {
        const status = lspStatusQuery.data;
        const reason = status && lspLanguage ? statusReason(status, lspLanguage, currentT()) : null;
        endIdentifierClick(seq);
        if (reason) showClickReason(seq, { x: clientX, y: clientY }, reason.text);
        return;
      }
      // Option+click: the clicked identifier's position is the Usages root (docs/design.md §12). Its
      // answer is the Callers panel's, which ends the pending mark (`CallsTree`).
      if (intent === 'usages') {
        pinUsagesAt({ path, line, character: ident.charStart, text: ident.text, commit });
        awaitUsagesRoot(seq);
        return;
      }
      // A plain Ctrl/Cmd+click again on a row that already has a peek
      // toggles it closed — but a Ctrl/Cmd+Shift+click (a JUMP) on that
      // same row must still resolve and jump, not close the peek out from
      // under the reader. Nor does a Ctrl/Cmd+Option+click (an implementation)
      // close it: it replaces the open peek with the implementation's
      // (docs/design.md §10 「実装へのピークとジャンプ」).
      if (intent === 'peek' && kind === 'definition' && peeks.has(rowIndex)) {
        closePeek(rowIndex, side);
        endIdentifierClick(seq);
        return;
      }
      sawNotReady.current = false;
      setPicker(null);
      // A Cmd+click on a call with an implementations mark asks `implementation` first (the marks are
      // only drawn on the head side of an added / modified row); elsewhere `definition` goes first and
      // may go on to `implementation`.
      const row = rows[rowIndex];
      const marked =
        kind === 'definition' && side === 'right' && (row.kind === 'added' || row.kind === 'modified') && onImplementationsMark(callMarksByLine?.get(line), ident.charStart);
      setPendingDefinition({
        rowIndex, side, line, character: ident.charStart, end: ident.charEnd, intent, kind,
        ask: marked ? 'implementation' : kind,
        probe: marked ? { definition: null } : null,
        probed: marked || kind === 'implementation',
        at: Date.now(), seq, x: clientX, y: clientY, anchor: cellEl });
    };
  });
  const onIdentifierClick = useCallback(
    (rowIndex: number, side: 'left' | 'right', cellEl: HTMLElement, clientX: number, clientY: number, intent: 'peek' | 'jump' | 'usages', kind: LspTargetKind) => {
      hoverDismiss();
      const row = rows[rowIndex];
      const lineObj = side === 'left' ? row.left : row.right;
      if (!lineObj) return;
      const ident = identifierUnderPoint(cellEl, lineObj.text, clientX, clientY);
      if (!ident) return;
      // Re-dismiss now that the exact identifier is known — matches what
      // `onIdentifierHover` passes `onMove` for this same cell (`side`,
      // `lineObj.number`), so a coalesced `mousemove` that lands back on
      // it after the click is recognised as the SAME target and doesn't
      // re-arm the dwell timer.
      hoverDismiss({ side, line: lineObj.number, ident });
      // Only an identifier goes on (docs/design.md §10 "クリックの対象と待っている間の印").
      const click: IdentifierClickArgs = { rowIndex, side, line: lineObj.number, ident, intent, kind, clientX, clientY, cellEl, commit: lspScope.commit };
      beginIdentifierClick(
        { surface: 'diff', sessionId, path, line: lineObj.number, side, ident, commit: lspScope.commit, point: { x: clientX, y: clientY }, cellEl },
        isMounted,
        (seq) => afterTokenKindRef.current(click, seq),
      );
    },
    [hoverDismiss, rows, sessionId, path, lspScope.commit, isMounted],
  );

  // Read once here (not per-row, unlike `FoldedRow`'s own subscription) for the scroll-to-declaration effect further down —
  // this component-level subscription IS worth the re-render on every
  // selection change: unlike a single row, this whole component already
  // re-renders on every scroll frame regardless (TanStack Virtual), so one
  // more reactive input costs nothing extra in practice.
  const selection = useSelectionFor(path);
  const theme = useTheme();
  // Tokenization runs over the FULL `rows` (both here and inside
  // `useDiffTokens`, which reconstructs each side's text from every row,
  // folded or not) — so a gap's rows already have their tokens ready the
  // instant they're expanded, with no re-tokenize step.
  const tokens = useDiffTokens(rows, path, theme);

  // This file's own per-CONTENT signature of `rows` — the version tag
  // `gapExpanded` writes are stamped with (2026-09-26 review, b3 rework v2,
  // #131 — replaces an earlier attempt that used `FileDiff.head_sha`:
  // SESSION-wide, so it invalidated this state on ANY push, even one that
  // never touched this file, regressing the pre-lift behavior of an
  // unchanged file keeping its opened gaps across a push — TanStack Query's
  // structural sharing keeps ITS `rows` reference, and so its local state,
  // stable). `lib/rowsSignature.ts`'s `rawRowsSignature` is memoized per
  // `rows` ARRAY identity — computed directly from THIS component's own
  // `rows` prop, no threading needed: the same content (even fetched via a
  // different query, `/diffs` vs `/diff/{path}`) always yields the same
  // string, agreeing with `lib/useSearch.ts`'s own `fileVersionByPath`.
  // (`rowsVersion` itself is computed up by `peeks`, which needs it first.)

  // User-revealed gap ranges (row indices into `rows`, half-open) — store-
  // backed (`store.ts`'s `gapExpanded`, 2026-09-25 review, #131), not
  // component-local the way this used to be: `lib/useSearch.ts` needs to
  // tell whether a match inside a gap is CURRENTLY displayed even for a file
  // that isn't mounted at all right now (virtualization). `setExpanded` here
  // wraps the store action with `path`/`rowsVersion` baked in, same "keep
  // every call site's own `setExpanded((prev) => ...)` shape" convention
  // `setDeclFolds` already follows.
  //
  // Version-tagged, not cleared (2026-09-26 review, b3 rework — `store.ts`'s
  // own `gapExpanded` doc has the full reasoning): an earlier version of this
  // tried to CLEAR the stored entry the moment `rows` changed identity, both
  // here (a mounted file, a `useLayoutEffect` much like `declFolds`'s below)
  // and, for a file nothing had mounted, via a separate store action compared
  // against two `/diffs` snapshots taken at different times — Opus review
  // found four distinct races in that snapshot-comparison approach (missed
  // clears across an unmount, a baseline taken against since-GC'd data, no
  // snapshot yet to compare against, and a wrongly-cleared range the user had
  // just re-opened on the NEW rows). `setGapExpanded` now stamps every write
  // with `rowsVersion`, and `versionedRanges` simply treats an entry whose
  // stamp doesn't match the CURRENT `rowsVersion` as empty, whichever of the
  // two moved: no clearing race is possible when a reader always compares
  // against its OWN current version instead of a stale snapshot.
  const [prevRows, setPrevRows] = useState(rows);
  const expanded = versionedRanges(useAppStore((s) => s.gapExpanded.get(path)), rowsVersion);
  const setGapExpandedForPath = useAppStore((s) => s.setGapExpanded);
  const setExpanded = useCallback(
    (updater: (prev: Range[]) => Range[]) => setGapExpandedForPath(path, rowsVersion, updater),
    [setGapExpandedForPath, path, rowsVersion],
  );
  // (M2) the user's own fold/unfold clicks on top of the server's
  // `collapsed` flag (a key -> `FoldOverride` map — see `decls.ts`'s
  // `isFolded`, including why each override is paired with the server
  // `collapsed` it was taken against) — store-backed, not component-local,
  // so raw and rendered agree on it across the file header's rendered/raw
  // toggle; see `store.ts`'s own doc on `declFolds`. `setDeclFolds` here
  // wraps the store action with `path` baked in, so every call site below
  // keeps the exact `setDeclFolds((prev) => ...)` shape it had as local
  // `useState` state.
  const declFolds = useAppStore((s) => s.declFolds.get(path) ?? EMPTY_DECL_FOLDS);
  const setDeclFoldsForPath = useAppStore((s) => s.setDeclFolds);
  const clearDeclFoldsForPath = useAppStore((s) => s.clearDeclFolds);
  const setDeclFolds = useCallback(
    (updater: (prev: Map<string, FoldOverride>) => Map<string, FoldOverride>) => setDeclFoldsForPath(path, updater),
    [setDeclFoldsForPath, path],
  );
  if (prevRows !== rows) {
    setPrevRows(rows);
    setPendingDefinition(null);
    // The list's `rowIndex` would point at another row.
    setPicker(null);
  }
  // n2 review fix (2026-09-26, #131): `clearDeclFoldsForPath` writes to the
  // STORE — read by other components too (`SearchProvider`, and
  // `RenderedDiff.tsx`) — which calling mid-render risks React's "Cannot
  // update a component while rendering a different component" (the
  // render-time idiom just above is only safe for THIS component's OWN local
  // state, which is why `setPendingDefinition` above stays there). A
  // ref-guarded `useLayoutEffect`, not a plain dependency array, is what
  // tells "rows just changed" apart from "this is the first render for this
  // instance" (mount must NOT clear — a file that already had a manual decl
  // override before this component happened to mount, e.g. returning from
  // rendered mode, keeps it): `clearedForRowsRef` starts at THIS render's own
  // `rows`, so the very first run always finds it unchanged and skips; a
  // later run only sees a mismatch once `rows` itself genuinely changed
  // identity. Still a LAYOUT effect (not a plain one) so the clear — and any
  // re-render it causes — commits before paint, same as every other
  // settle-in-a-follow-up-pass effect in this file.
  //
  // `gapExpanded` and `peeks` (unlike `declFolds`) no longer need an effect
  // like this at all — see `expanded`'s own doc above: they're version-tagged
  // instead, so a stale entry simply never gets read again once `rowsVersion`
  // moves on. (`peeks` used to be cleared here, #149 e1: that store write
  // landed AFTER the render that had already read the old chains against the
  // new `rows`, and `lib/useSearch.ts` built its column from them too.)
  const clearedForRowsRef = useRef(rows);
  useLayoutEffect(() => {
    if (clearedForRowsRef.current === rows) return;
    clearedForRowsRef.current = rows;
    clearDeclFoldsForPath(path);
  }, [rows, path, clearDeclFoldsForPath]);

  // The pending mark (docs/design.md §10 "待っている間の印") ends when the rows it was placed on are
  // redrawn (`setPendingDefinition(null)` above drops the click itself) and when this file goes away.
  const markRowsRef = useRef(rows);
  useEffect(() => {
    if (markRowsRef.current === rows) return;
    markRowsRef.current = rows;
    useAppStore.getState().clearPendingMarkIn({ surface: 'diff', path });
  }, [rows, path]);
  useEffect(() => () => useAppStore.getState().clearPendingMarkIn({ surface: 'diff', path }), [path]);

  // Issue #137 (docs/design.md §7 "ファイルの宣言の一括開閉" 開く): spends the
  // "expand changed declarations" intent a header press left while this
  // file's diff was not yet here (or the file was collapsed), AFTER the clear
  // above so the clear can't wipe what it writes. Runs on mount too: this
  // component only mounts once a diff exists, so arrival IS the mount. Not
  // while the diff is refetching: the cached rows are about to be replaced,
  // and the clear would then wipe what was just opened.
  // Layout effect, not render: it writes the store (see the clear above).
  useLayoutEffect(() => {
    if (!decls || diffFetching) return;
    const state = useAppStore.getState();
    if (!state.consumeDeclExpand(path)) return;
    state.setDeclFolds(path, (prev) => expandedFolds(prev, decls, state.hideViewed));
  }, [rows, decls, diffFetching, path]);

  const declsByKey = useMemo(() => {
    const map = new Map<string, DeclEntry>();
    if (decls) for (const d of decls) map.set(d.key, d);
    return map;
  }, [decls]);

  // Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "トグル"):
  // units the reader has switched from the default `from viewed` back to `from
  // base` — see `store.ts`'s own doc.
  const sinceViewedVsBase = useAppStore((s) => s.sinceViewedVsBase);
  const setSinceViewedVsBase = useAppStore((s) => s.setSinceViewedVsBase);
  const onToggleSinceViewedVsBase = useCallback(
    (key: string) => setSinceViewedVsBase(path, key, !sinceViewedVsBase.has(sinceViewedUnitKey(path, key))),
    [setSinceViewedVsBase, path, sinceViewedVsBase],
  );

  // Review n1: the on-screen-position preservation across a `from viewed`/
  // `from base` toggle moved to `DiffView.tsx` — a SINGLE, pane-wide mechanism
  // (one shared anchor per toggle, not one competing per-file watch; see
  // `lib/sinceViewedScrollAnchor.ts` and that component's own doc) rather
  // than each mounted `SplitDiff` racing its own `alignUnderHeader` window,
  // which fought over `scrollTop` (whichever started last kept winning) the
  // instant the `s` shortcut flipped units in more than one file at once.
  // The `from viewed`/`from base` pill for a unit's ANCHOR `Row` or `FoldedRow`
  // (docs/design.md §6 "トグル": same three places — anchor row, folded row,
  // sticky strip — always agree). `null` unless BOTH `d.since_viewed` is
  // still true AND `sinceViewedByKey` confirms this key has something to
  // show. Review m8: `d.since_viewed` alone (not just `sinceViewedByKey`)
  // matters because the fetched `since-viewed` response is no longer
  // dropped the instant a unit is viewed (review m4 — it stays cached, keyed
  // by path, until the next head change) — without this check the pill
  // would keep showing, using STALE rows, for a unit that just got viewed
  // and so isn't `since_viewed` any more.
  const sinceViewedToggleFor = useCallback(
    (d: Pick<DeclEntry, 'key' | 'since_viewed'>): SinceViewedToggleProps | null =>
      d.since_viewed && sinceViewedByKey?.has(d.key)
        ? { vsBase: sinceViewedVsBase.has(sinceViewedUnitKey(path, d.key)), onToggle: () => onToggleSinceViewedVsBase(d.key) }
        : null,
    [sinceViewedByKey, sinceViewedVsBase, path, onToggleSinceViewedVsBase],
  );

  // Every EXPANDED, ACTIVE `since_viewed` unit (docs/design.md §6 "表示") —
  // fed to `applySinceViewed` below. A FOLDED unit is excluded on purpose:
  // it keeps showing its own `{ type: 'folded' }` row unchanged (that
  // section's own doc, "宣言が畳まれている...ときは今どおり畳んだ行"). A unit
  // the reader toggled to `from base` is excluded too — the whole point of the
  // toggle is falling back to exactly what rendered before this feature
  // existed. `sinceViewedByKey` (this component's own prop) is the sole
  // authority for whether there's really something to show (see that prop's
  // own doc); `d.since_viewed` alone only means "worth trying".
  // Review a9: stabilized against the PREVIOUS render's array — an
  // unrelated re-render (a `declFolds`/`placedThreads` change for some
  // OTHER declaration, say) would otherwise always produce a fresh
  // `units` array of fresh objects, which `applySinceViewed`'s own `useMemo`
  // and `useSinceViewedLeftTokens`'s effect below both treat as "everything
  // changed" (their own dependency is this exact array) — re-running a
  // whole `computeDisplayItems` pass, and re-tokenizing/re-fetching-from-
  // cache every active unit's left side, for nothing. Comparing by
  // `(key, rows)` (`rows` — `SinceViewedDecl.rows` — is itself `staleTime:
  // Infinity` cached, so it's reference-stable across renders for the SAME
  // unit) plus the handful of other primitives each unit actually carries
  // is enough to tell "nothing this unit cares about changed" apart from a
  // genuine content change, without a deep-equality library.
  const prevActiveSinceViewedUnitsRef = useRef<SinceViewedUnit[]>([]);
  const activeSinceViewedUnits = useMemo<SinceViewedUnit[]>(() => {
    // Never together with declaration units: a file has either `decls` or the whole-file unit (docs/design.md §6).
    // `rows.length > 0`: an empty base diff (the file emptied since Viewed) has no row or gap to start the replacement at.
    const fileUnitActive =
      decls == null && sinceViewedFile !== null && rows.length > 0 && !sinceViewedVsBase.has(sinceViewedUnitKey(path, ''));
    if ((!decls || !sinceViewedByKey) && !fileUnitActive) {
      if (prevActiveSinceViewedUnitsRef.current.length === 0) return prevActiveSinceViewedUnitsRef.current;
      prevActiveSinceViewedUnitsRef.current = [];
      return prevActiveSinceViewedUnitsRef.current;
    }
    const units: SinceViewedUnit[] = [];
    for (const d of decls ?? []) {
      if (!d.since_viewed || d.segments.length === 0) continue;
      const svDecl = sinceViewedByKey?.get(d.key);
      if (!svDecl) continue;
      if (sinceViewedVsBase.has(sinceViewedUnitKey(path, d.key))) continue;
      if (isFolded(d, declFolds.get(d.key))) continue;
      let baseCommentCount = 0;
      for (const segment of d.segments) {
        for (let i = segment.start; i < segment.end; i++) {
          const threads = placedThreads.inline.get(i);
          if (threads) baseCommentCount += threads.filter((t) => t.side === 'left').length;
        }
      }
      units.push({
        key: d.key,
        start: d.segments[0].start,
        end: d.segments[0].end,
        extraSegments: d.segments.slice(1),
        rows: svDecl.rows,
        baseCommentCount,
        baseChangedLines: svDecl.base_changed_lines,
      });
    }
    if (fileUnitActive && sinceViewedFile) {
      // Issue #1510: the whole file is one unit — key `""`, the whole of `rows` (a declaration's key is never
      // empty), never a made-up `DeclEntry`. Its base-side comments are all the left-side threads in the file.
      let baseCommentCount = 0;
      for (const threads of placedThreads.inline.values()) {
        baseCommentCount += threads.filter((t) => t.side === 'left').length;
      }
      units.push({
        key: '',
        start: 0,
        end: rows.length,
        extraSegments: [],
        rows: sinceViewedFile.rows,
        baseCommentCount,
        baseChangedLines: sinceViewedFile.base_changed_lines,
      });
    }
    const prev = prevActiveSinceViewedUnitsRef.current;
    const unchanged =
      prev.length === units.length &&
      units.every((u, i) => {
        const p = prev[i];
        return (
          p.key === u.key &&
          p.rows === u.rows &&
          p.start === u.start &&
          p.end === u.end &&
          p.baseCommentCount === u.baseCommentCount &&
          p.baseChangedLines === u.baseChangedLines &&
          sameRanges(p.extraSegments, u.extraSegments)
        );
      });
    if (unchanged) return prev;
    prevActiveSinceViewedUnitsRef.current = units;
    return units;
  }, [decls, sinceViewedByKey, sinceViewedFile, sinceViewedVsBase, path, declFolds, placedThreads.inline, rows.length]);

  // A draft handed back from a peek card that is gone also follows what the reviewer's own fold and a "from viewed" display
  // take off the screen (`isRowGoneForReleasedDraft`, the one function `FileDiffSection` asks for the tail too), so it is
  // drawn here or there and never in neither.
  const draftReleased = isNewDraft && draft?.releasedFromCard === true;
  const activeSinceViewedKeySet = useMemo(() => new Set(activeSinceViewedUnits.map((u) => u.key)), [activeSinceViewedUnits]);
  // A draft whose row is folded or hidden is treated the same as any other content on that row: it disappears from view
  // along with it (docs/design.md §16), rather than being force-pinned open — this is what routes a folded/hidden draft to
  // the tail instead. Exactly ONE of the two rules decides (`FileDiffSection` makes the same choice for the tail).
  const draftRowIndex = useMemo(() => {
    if (draftRowIndexBase === null || draftSide === undefined) return draftRowIndexBase;
    const gone = draftReleased
      ? isRowGoneForReleasedDraft(decls, hideViewed, declFolds, activeSinceViewedKeySet, draftRowIndexBase, draftSide)
      : isRowFoldedOrHidden(decls, hideViewed, draftRowIndexBase);
    return gone ? null : draftRowIndexBase;
  }, [draftRowIndexBase, draftReleased, draftSide, decls, hideViewed, declFolds, activeSinceViewedKeySet]);
  const editorForInsert = useMemo(
    () =>
      draftRowIndex !== null && draftSide !== undefined && draftLine !== undefined
        ? { row: draftRowIndex, side: draftSide, line: draftLine }
        : null,
    [draftRowIndex, draftSide, draftLine],
  );

  const sinceViewedLeftTokens = useSinceViewedLeftTokens(activeSinceViewedUnits, path, theme);

  // `peekRequest` (see its own declaration above) is consumed further down
  // (right after `virtualizer` is set up — see the comment there for why):
  // finding the real call-site row it now anchors at (M3 段階 4,
  // docs/design.md §12) needs `rowDisplayIndex`/`baseDisplayItems`, both
  // computed well after this point.

  // The selected declaration unit's rows (all of its segments), for the
  // durable cursor bar — spans the WHOLE unit, not just its anchor row, so
  // the selection reads as a block. Only ever non-empty for the one
  // `SplitDiff` whose file the selection names.
  const currentUnit =
    selection.path === path && selection.decl !== null ? declsByKey.get(selection.decl) : undefined;
  const currentRows = useMemo(() => {
    return currentUnit ? visibleUnitRows(currentUnit) : new Set<number>();
  }, [currentUnit]);

  // Units with rows at all (`segments` non-empty) that should currently
  // render folded, expanded into per-segment `FoldedRange`s for
  // `computeDisplayItems` — a unit with multiple segments (rare; see
  // `core::decls::align`'s own doc) gets one folded row per segment, all
  // sharing that unit's `key`. `segments: []` units (nothing to fold *in
  // the grid*) are handled entirely separately, as trailing rows below.
  const foldedRanges = useMemo<FoldedRange[]>(() => {
    if (!decls) return [];
    const ranges: FoldedRange[] = [];
    for (const d of decls) {
      if (d.segments.length === 0) continue;
      // A hidden unit (below) disappears entirely — it never renders even
      // the single-row folded summary a merely-folded unit gets.
      if (isHiddenByViewed(d, hideViewed)) continue;
      if (!isFolded(d, declFolds.get(d.key))) continue;
      for (const segment of d.segments) ranges.push({ start: segment.start, end: segment.end, key: d.key });
    }
    return ranges;
  }, [decls, declFolds, hideViewed]);

  // M3 hide-viewed: every VIEWED unit's segments (that aren't also
  // `changed_since_viewed`, which always stays visible, and that aren't
  // `unchanged` — the server marks every declaration in a Go file
  // `viewed`, `unchanged` ones included, as a side effect of ticking the
  // file's own checkbox, but an `unchanged` unit's rows are ordinary hunk
  // context and must never disappear with it; `isHiddenByViewed` itself
  // enforces this, so there's no separate check to remember here — see
  // `lib/hideViewed.ts`), expanded into per-segment ranges the same way
  // `foldedRanges` is, but fed to `computeDisplayItems`'s `hidden` option
  // instead of `folded`: no row survives at all, not even a folded
  // placeholder. Without `decls` there's no per-declaration breakdown to
  // hide pieces of (hiding the whole FILE, when every one of its
  // declarations is viewed, is `DiffView`'s job instead, via `orderedFiles`
  // filtering — this component doesn't need to know about that case).
  const hiddenRanges = useMemo<Range[]>(() => {
    if (!decls || !hideViewed) return [];
    const ranges: Range[] = [];
    for (const d of decls) {
      if (d.segments.length === 0) continue;
      if (!isHiddenByViewed(d, hideViewed)) continue;
      for (const segment of d.segments) ranges.push({ start: segment.start, end: segment.end });
    }
    return ranges;
  }, [decls, hideViewed]);

  // The row that anchors each *expanded* declaration unit (folded units
  // never reach here as individual `row` items at all — see
  // `computeDisplayItems` — so there's no need to also check `isFolded`
  // when building this map). Row index -> the unit it anchors; at most one
  // unit per row since segments don't overlap.
  const anchorByRow = useMemo(() => {
    const map = new Map<number, DeclEntry>();
    if (!decls) return map;
    for (const d of decls) {
      if (d.segments.length === 0) continue;
      if (isHiddenByViewed(d, hideViewed)) continue;
      if (isFolded(d, declFolds.get(d.key))) continue;
      const anchor = anchorRow(d);
      if (anchor !== null) map.set(anchor, d);
    }
    return map;
  }, [decls, declFolds, hideViewed]);

  // Declarations with no rows in this diff at all — as of #166 this is
  // only the header of a file whose diff is otherwise empty (a
  // `deleted`/renamed-away declaration with no rows of its own is dropped
  // from the unit list server-side, so it never reaches here) — rendered
  // as trailing `FoldedRow`s after the virtualized grid, not through
  // `computeDisplayItems`/the virtualizer at all, since there's no row
  // range for them to replace (docs/design.md §7:
  // `segments: []` の単位はファイル末尾に出す).
  const emptySegmentUnits = useMemo(
    () =>
      decls
        ? decls.filter((d) => d.segments.length === 0 && !isHiddenByViewed(d, hideViewed))
        : [],
    [decls, hideViewed],
  );

  // Every expanded CHANGED unit's own anchor row must always render as its
  // own `{ type: 'row' }` item, even deep inside what would otherwise be a
  // long hunk gap — otherwise a long declaration whose only real edit is
  // far from its doc-comment/signature (the anchor) loses its ▾ toggle,
  // `DeclControls`, and DOM id to "⋯ N lines hidden" the instant that gap
  // is worth folding. An `unchanged` unit's anchor is deliberately NOT
  // pinned (docs/design.md §7, "unchanged の宣言は hunk gap に乗せる":
  // pinning it would fragment what should be one merged gap
  // across several untouched declarations into several tiny ones) — its
  // rows, anchor included, are ordinary context that the CONTEXT/gap logic
  // handles on its own, same as any other unchanged row.
  // M3 stage 3: a row with an open peek must also stay pinned, independent
  // of the declaration anchors entirely — folding it into a gap would leave
  // `insertPeeks` (below) with no `{ type: 'row' }` item to attach the
  // peek after, silently dropping it from view (see that function's own
  // doc comment on this exact case). M3 hide-viewed: this pin does NOT
  // survive a `hidden` range, though — `hidden` wins over `pinned` in
  // `computeDisplayItems` (by design), so a peek anchored inside a
  // declaration the reader just hid disappears along with its row. That's
  // deliberate; see `insertPeeks`'s own doc for why, and why nothing about
  // the peek itself is lost (it comes back the moment the row does).
  // M4 段階 4b: a row with an inline thread (or a NEW draft's own open
  // editor, once `draftRowIndex` above has already ruled out folded/hidden
  // for it) also stays pinned out of a plain hunk GAP, same reasoning as a
  // peeked row just above: folding it into a gap would leave
  // `insertComments` (below) with no `{ type: 'row' }` item to attach to,
  // silently dropping the thread/editor from view. This is deliberately
  // NOT the same thing as rescuing it from a collapsed DECLARATION or a
  // `hideViewed`-hidden range — those two both still win over `pinned`
  // here exactly like they do for a peek (`computeDisplayItems`'s own
  // precedence), so a thread on a row the reader folded/hid disappears
  // WITH it (docs/design.md §16) — pinning only ever matters for the
  // "nothing changed here" GAP case, where hiding it was never a choice
  // anyone made. Kept independent of `hideComments` — a row stays pinned
  // even while its own card is hidden, so toggling cards back on never has
  // to also re-fold/unfold anything. An EDIT/REPLY never needs its own
  // entry here (unlike stage 3): editing/replying happens INSIDE the
  // thread's own card, which is already pinned via `placedThreads.inline`.
  const commentPinnedRows = useMemo(() => {
    const rows = Array.from(placedThreads.inline.keys());
    for (const row of placedSuggestions.keys()) rows.push(row);
    for (const row of placedAnnotations.keys()) rows.push(row);
    for (const row of placedQuestions.keys()) rows.push(row);
    for (const row of placedNotes.keys()) rows.push(row);
    if (draftRowIndex !== null) rows.push(draftRowIndex);
    return rows;
  }, [placedThreads.inline, placedSuggestions, placedAnnotations, placedQuestions, placedNotes, draftRowIndex]);

  // M4 "Markdown" k3b (docs/design.md §7): a Markdown file's changed section
  // anchor is deliberately NOT among `anchorPinned` below, unlike Go's. A
  // Markdown declaration is a whole heading SECTION, so pinning every
  // changed one's anchor (the heading line) fragmented an ordinary run of
  // untouched paragraphs into pieces too short (`<= CONTEXT * 2`) to ever
  // fold — a Markdown raw diff ended up showing almost every line. Instead,
  // gap folding runs over the WHOLE context run exactly as it does for a
  // non-declaration file, and the resulting gap is split at each heading
  // AFTERWARD (`splitMarkdownGaps`, applied to `baseDisplayItems` below) so
  // each section still gets its own name/controls — just as a `gap` piece,
  // not a pinned `row`. Peeks and comment threads still pin their own row
  // regardless of file type: those exist to keep a *currently open* UI
  // element from vanishing into a gap, not to keep a declaration's anchor
  // permanently visible, so the reasoning above doesn't apply to them.
  const pinnedRows = useMemo(() => {
    const anchorPinned = isMarkdownPath(path)
      ? []
      : Array.from(anchorByRow.entries()).flatMap(([row, d]) => (d.status === 'unchanged' ? [] : [row]));
    return [...anchorPinned, ...peeks.keys(), ...commentPinnedRows];
  }, [anchorByRow, peeks, commentPinnedRows, path]);

  // Every unit's own anchor row (regardless of fold state or status) — fed
  // to `computeDisplayItems` purely so a gap that happens to swallow one or
  // more UNCHANGED units' anchor rows can report how many in its label
  // ("⋯ 420 lines hidden (84 declarations)" — see `GapRow`). For Go, a
  // CHANGED unit's anchor is always pinned (above) so it's never actually
  // inside a gap in the first place, and a FOLDED unit's anchor is inside
  // its own `folded` item instead (`computeDisplayItems` never counts an
  // anchor toward a gap in either case) — so passing every unit's anchor
  // here, not just the unchanged/unfolded ones, is simplest and still
  // correct. For Markdown, a CHANGED section's anchor is NOT pinned
  // (`pinnedRows`'s own doc above), so it CAN land in a gap's `anchorCount`
  // here too — harmless, since `splitMarkdownGaps` below drops the whole
  // field from every Markdown gap regardless of what it ends up counting.
  const allAnchorRows = useMemo(() => {
    if (!decls) return [];
    const anchors: number[] = [];
    for (const d of decls) {
      if (d.segments.length === 0) continue;
      const anchor = anchorRow(d);
      if (anchor !== null) anchors.push(anchor);
    }
    anchors.sort((a, b) => a - b);
    return anchors;
  }, [decls]);

  // M4 "Markdown" k3b: every SECTION anchor row (a `## Heading` line) in
  // this file, regardless of its own fold/hidden/changed state — fed to
  // `splitMarkdownGaps` below so it can split a folded context run at each
  // heading it crosses. Empty (and so a no-op there) for a non-Markdown
  // file, or a Markdown file whose `decls` aren't loaded yet. A
  // folded or `hideViewed`-hidden section's own heading row never actually
  // lands inside a `gap` item in the first place — `computeDisplayItems`
  // already treats `folded`/`hidden` ranges as gap boundaries, same as
  // `allAnchorRows` above already relies on for ITS own count — so there's
  // no need to filter those out here either; only `kind === 'section'` is
  // excluded on purpose (the file's own `header` unit, the lead-in content
  // before the first heading, isn't a heading and has no marker text to
  // show as one).
  const headingRows = useMemo(() => {
    if (!decls || !isMarkdownPath(path)) return [];
    const result: number[] = [];
    for (const d of decls) {
      if (d.kind !== 'section' || d.segments.length === 0) continue;
      const anchor = anchorRow(d);
      if (anchor !== null) result.push(anchor);
    }
    result.sort((a, b) => a - b);
    return result;
  }, [decls, path]);

  // Issue #850 (docs/design.md §2 "YAML の親キーのパス"): the key path of
  // the line after each gap. YAML files only — every other file gets `null`
  // and computes nothing. `rows` holds every line of both sides.
  const yamlPathOfRow = useMemo(() => (langByExtension(path) === 'yaml' ? yamlRowPaths(rows) : null), [rows, path]);
  // Issue #1031 (docs/design.md §2 "gap の行の宣言の名前"): the declaration
  // a gap is folded inside, for files with units.
  const declNameOfGap = useMemo(() => declGapLabels(rows, decls, path), [rows, decls, path]);

  const baseDisplayItems = useMemo(() => {
    const items = computeDisplayItems(rows, {
      expanded,
      folded: foldedRanges,
      pinned: pinnedRows,
      anchors: allAnchorRows,
      hidden: hiddenRanges,
    });
    // Markdown only (see `headingRows`'s own doc) — every other file's
    // `headingRows` is empty, and `splitMarkdownGaps` is a no-op (returns
    // `items` unchanged) in that case.
    return splitMarkdownGaps(items, headingRows);
  }, [rows, expanded, foldedRanges, pinnedRows, allAnchorRows, hiddenRanges, headingRows]);

  // M3 stage 3: splices each open peek in right after its row — a
  // separate pass (see `insertPeeks`'s own doc) so `computeDisplayItems`
  // itself stays entirely unaware peeks exist, keeping it pure and its
  // existing tests unchanged. Everything downstream (the virtualizer, the
  // row/folded index maps, the render below) works off THIS array, not
  // `baseDisplayItems` directly.
  const peekKeysByRow = useMemo(() => {
    const map = new Map<number, string>();
    for (const row of peeks.keys()) map.set(row, `peek:${row}`);
    return map;
  }, [peeks]);
  const peekedDisplayItems = useMemo(
    () => insertPeeks(baseDisplayItems, peekKeysByRow),
    [baseDisplayItems, peekKeysByRow],
  );
  // A card's draft whose origin row is not drawn (folded, hidden by Viewed / `h`, inside an unopened gap) has no card on the
  // screen: `insertPeeks` puts no peek item there though the chain stays in the store. It goes back to the diff's own
  // copy of its line, read off the items that are really drawn (docs/design.md §10 "カードが見えなくなったときの書きかけ").
  const draftCard = useAppStore((s) => (s.commentDraft?.card?.hostPath === path ? s.commentDraft.card : null));
  const releaseCardDraft = useAppStore((s) => s.releaseCardDraft);
  useEffect(() => {
    if (!draftCard || !peeks.has(draftCard.originRow)) return;
    if (!peekedDisplayItems.some((item) => item.type === 'peek' && item.row === draftCard.originRow)) releaseCardDraft(draftCard);
  }, [draftCard, peeks, peekedDisplayItems, releaseCardDraft]);
  // The same for a line selection made in a card: it is dropped with the card, never moved (docs/design.md §10 "範囲と Suggest change").
  const selectionCard = useAppStore((s) => (s.lineSelection?.card?.hostPath === path ? s.lineSelection.card : null));
  const releaseCardSelection = useAppStore((s) => s.releaseCardSelection);
  useEffect(() => {
    if (!selectionCard || !peeks.has(selectionCard.originRow)) return;
    if (!peekedDisplayItems.some((item) => item.type === 'peek' && item.row === selectionCard.originRow)) releaseCardSelection(selectionCard);
  }, [selectionCard, peeks, peekedDisplayItems, releaseCardSelection]);
  // M4 段階 4b: threads/editor spliced in last (before Issue #113's own
  // pass, below), same separate-pass shape as peeks above (`insertComments`'s
  // own doc comment).
  const commentedDisplayItems = useMemo(
    () => insertComments(peekedDisplayItems, threadsByRow, editorForInsert, suggestionsByRow, annotationsByRow, questionsByRow, placedNotes),
    [peekedDisplayItems, threadsByRow, editorForInsert, suggestionsByRow, annotationsByRow, questionsByRow, placedNotes],
  );
  // Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "表示"): the
  // LAST pass — replaces each active `since_viewed` unit's own items with
  // its "from viewed" display, AFTER peeks/comments are already spliced in, so
  // one already attached to one of the unit's rows (`lib/sinceViewed.ts`'s
  // `applySinceViewed`'s own doc on why order matters here) survives.
  // Issue #1200: the range folds its unchanged lines into gaps too. Rows never
  // folded are those with something to show on the RIGHT of the since-viewed
  // display (`sinceViewedPinnedRows`: right-side threads, suggestions,
  // questions, annotations, a right draft, and open peeks) — NOT the
  // `pinnedRows` `computeDisplayItems` gets: a card on the base side only
  // draws nothing in "from viewed", so pinning its row would leave one
  // unexplained line between two gaps; declaration anchors are not pinned
  // either (the heading stands in for them). Ranges the reader opened come
  // from the same `gapExpanded`.
  const sinceViewedPinned = useMemo(
    () =>
      sinceViewedPinnedRows({
        threads: placedThreads.inline,
        suggestions: placedSuggestions,
        questions: placedQuestions,
        annotations: placedAnnotations.keys(),
        draft: draftRowIndex !== null && draftSide !== undefined ? { row: draftRowIndex, side: draftSide } : null,
        peeks: peeks.keys(),
      }),
    [placedThreads.inline, placedSuggestions, placedQuestions, placedAnnotations, draftRowIndex, draftSide, peeks],
  );
  const sinceViewedDisplayItems = useMemo(
    () => applySinceViewed(commentedDisplayItems, path, rows, activeSinceViewedUnits, sinceViewedPinned, expanded),
    [commentedDisplayItems, path, rows, activeSinceViewedUnits, sinceViewedPinned, expanded],
  );
  // Issue #229 (docs/design.md §2 "Unified 表示" "行の並べ方"): where a
  // changed run must be cut besides a gap — the first row of EVERY segment
  // of every declaration (not `allAnchorRows`, which is each unit's first
  // segment only: a unit's later segment must start its own run too), and
  // nothing for a file without `decls` (then Unified is GitHub's plain run
  // rule). Empty in Split, where it's never read.
  const unifiedBoundaries = useMemo(() => {
    const set = new Set<number>();
    if (!unified || !decls) return set;
    for (const d of decls) for (const segment of d.segments) set.add(segment.start);
    return set;
  }, [unified, decls]);
  // The list the virtualizer and the render loop work off — Split's own
  // list, or (Unified) the same list re-laid out as one column, the LAST
  // pass (`lib/unified.ts`'s `unifyDisplayItems`).
  const displayItems = useMemo<UnifiedDisplayItem[]>(
    () => (unified ? unifyDisplayItems(sinceViewedDisplayItems, rows, unifiedBoundaries) : sinceViewedDisplayItems),
    [unified, sinceViewedDisplayItems, rows, unifiedBoundaries],
  );

  // Issue #1200: the match badge of each since-viewed gap, by display index —
  // computed once per items / search index, not on every scroll frame.
  const searchOpen = search.open;
  const matchesForRowOf = search.matchesForRow;
  const sinceViewedGapMatchCounts = useMemo(() => {
    const counts = new Map<number, number>();
    if (!searchOpen) return counts;
    displayItems.forEach((item, i) => {
      if (item.type === 'gap' && item.hiddenRows) {
        counts.set(i, countSinceViewedGapMatches(item.hiddenRows, (r) => matchesForRowOf(path, r)));
      }
    });
    return counts;
  }, [displayItems, searchOpen, matchesForRowOf, path]);

  // Issue #165 (docs/design.md §7 「範囲線」): each row item's slice of its
  // unit's range line, by display index.
  const readOnly = useReadOnly();
  const rangeLines = useMemo(
    () => computeRangeLines(displayItems, decls, readOnly),
    [displayItems, decls, readOnly],
  );

  // Row index -> its position in `displayItems` (only for `{ type: 'row' }`
  // items, PLUS — Issue #113 — a `{ type: 'since-viewed-row' }` item's own
  // `rowIndex` when it has one, which is exactly as precise a target as an
  // ordinary `row` item's own index), declaration key -> the position of
  // its FIRST folded segment (the only one that ever carries a DOM id — see
  // `FoldedRow`'s `hasDomId` doc, for the rare case of a unit with more
  // than one segment), and (M3 段階 4) origin row -> the position of its
  // `{ type: 'peek' }` item, when that chain is open. All three translate
  // something row/declaration-shaped into a concrete virtualizer index:
  // the sticky strip's "is the anchor already visible" check and the
  // scroll-to-declaration effect below need exactly that.
  //
  // Review m3: `unit.start` (an ACTIVE unit's own anchor row index) is
  // pinned to its `{ type: 'since-viewed-header' }` item's position in a
  // SEPARATE, final pass below — never left to whatever the forEach above
  // happened to write for that same index via a `since-viewed-row` mapping.
  // The heading fully REPLACES the anchor row while active (docs/design.md
  // §6's own "アンカー = 見出しの行...として扱う" — not "the row that
  // happens to end up there"), so a jump/sticky-strip target for the unit
  // must land exactly on it, even when the anchor's own HEAD line survives
  // and would otherwise resolve to the first content row instead — landing
  // one row low would scroll the heading itself out from under the sticky
  // chrome, which then reads as "the anchor isn't visible" and draws the
  // strip right over that first content row (the bug this pass fixes).
  const {
    rowDisplayIndex,
    firstRowDisplayIndex,
    baseRowDisplayIndex,
    foldedDisplayIndexByKey,
    peekDisplayIndexByRow,
    sinceViewedHeaderDisplayIndexByKey,
  } = useMemo(
    () => buildRowDisplayIndex(displayItems, activeSinceViewedUnits),
    [displayItems, activeSinceViewedUnits],
  );

  const onExpand = useCallback(
    (gap: Range, where: 'up' | 'down' | 'all') => {
      setExpanded((prev) => expandGap(prev, gap, where));
    },
    [setExpanded],
  );

  // Click-to-select (see `RowProps.onSelectRow`): the unit owning the
  // clicked row when this file has declarations (and the
  // unit is a reviewable one — an `unchanged` unit has nothing for `v` to
  // act on, so a click inside one selects the file instead), else the file.
  const focusUnit = useAppStore((s) => s.focusUnit);
  const onSelectRow = useCallback(
    (rowIndex: number) => {
      const unit = decls ? unitAtRow(decls, rowIndex) : undefined;
      focusUnit(path, unit && unit.status !== 'unchanged' ? unit.key : null);
    },
    [decls, focusUnit, path],
  );

  // The unit (or lone row) under the pointer, for the hover tint that
  // previews click-to-select: a changed unit's rows all tint together; a
  // row outside any changed unit (non-Go file, or an `unchanged` unit,
  // where a click selects the file) tints alone.
  const [hoverRow, setHoverRow] = useState<number | null>(null);
  const onHoverRow = useCallback((rowIndex: number | null) => setHoverRow(rowIndex), []);
  const hoveredRows = useMemo(() => {
    const set = new Set<number>();
    if (hoverRow === null) return set;
    const unit = decls ? unitAtRow(decls, hoverRow) : undefined;
    if (unit && unit.status !== 'unchanged') return visibleUnitRows(unit);
    set.add(hoverRow);
    return set;
  }, [hoverRow, decls]);

  // M3 段階 4 (docs/design.md §11, "着地点を光らせる"): what
  // the scroll-to-declaration effect below most recently landed on for an
  // `selection.unfold` jump (explicit jumps and `[`/`]` only — n/p/j/k/row
  // click never set this, same set PR #11 stopped flashing for). `'unit'`
  // covers the plain declaration-first-line landing AND an anchor of kind
  // `'row'` (or a `'peek'` anchor that degraded to one) — either way, "the
  // unit containing that row"; `'peek'` is an anchor that resolved to an
  // actual `{ type: 'peek' }` display item, naming the chain's own root row
  // (`peeks`' map key) rather than a declaration at all. Set once per
  // landing (guarded by `store.ts`'s `landedNonce`, same as the scroll itself), not
  // cleared afterward — `flashPhase` below is what actually
  // gates whether it's still showing, so a stale `target` left over from the
  // last flash is harmless.
  // `useFlash`'s `FLASH_DURATION_MS` (1000ms) hold keyed on the landing's own nonce, so a FRESH
  // `selection.unfold` landing always restarts it even if `flash` was already non-null
  // (re-jumping to the same declaration, say), split into the `'on'` / `'out'` phases
  // `SplitDiff.module.css`'s `.rowFlash` / `.rowFlashOut` need — see `useFlashPhase`.
  const flashPhase = useFlashPhase(flash !== null, flash?.nonce ?? null);

  // Rows to paint `flash={flashPhase}` on — every row of `flash.target`'s
  // unit, the same range `hoveredRows`/`currentRows` above cover, computed
  // only while `flashPhase` is non-null (the empty-Set default the rest of
  // the render loop below already treats as "nothing flashing").
  const flashRows = useMemo(() => {
    if (flashPhase === null || flash === null) return new Set<number>();
    if (flash.target.kind === 'row') return new Set([flash.target.row]);
    if (flash.target.kind !== 'unit') return new Set<number>();
    const unit = declsByKey.get(flash.target.key);
    return unit ? visibleUnitRows(unit) : new Set<number>();
  }, [flashPhase, flash, declsByKey]);
  // The `{ type: 'peek' }` phase to hand `PeekStack` for whichever chain's
  // own root row matches `flash.target.row` — resolved per-chain in the
  // render loop below (each `PeekStack` compares its own `row` against
  // this).
  const flashPeekTarget = flash?.target.kind === 'peek' && flashPhase !== null ? { row: flash.target.row, phase: flashPhase } : null;

  // Records the override PAIRED WITH the server `collapsed` it's taken
  // against — `isFolded` (decls.ts) ignores it again the moment the
  // server's own `collapsed` moves on, e.g. a later Viewed toggle
  // re-pairing `collapsed` with `viewed` (the file checkbox, `v`, or the
  // sticky strip's own checkbox — none of which go through this component
  // at all, let alone this callback, so nothing here needs to anticipate or
  // clear itself for them; see `decls.ts`'s `isFolded` doc for the full
  // reasoning). This is what makes the override self-invalidating instead
  // of a standing veto over the server.
  // An override that the server's `collapsed` has moved away from is not
  // just ignored (`isFolded`) but dropped for good — otherwise it would
  // spring back the next time the server value returned to what it was
  // taken against (fold by hand → Viewed on → Viewed off: the server's
  // `collapsed` goes false → true → false, and a still-stored "folded,
  // against false" override would re-fold the unit the reviewer just
  // un-viewed). a1 review fix (2026-09-26, #131): a `useLayoutEffect`, NOT
  // adjusted during render the way this used to be (and the way
  // `RenderedDiff.tsx`'s own identical check used to be, before an earlier
  // n2 review fix moved it too) — `setDeclFolds` writes to the STORE (now
  // read by `SearchProvider` too, via `lib/useSearch.ts`'s own `declFolds`
  // subscription), which is only safe to touch mid-render for a component's
  // OWN local state; a shared store write mid-render risks React's "Cannot
  // update a component while rendering a different component" (reproduced:
  // fold a declaration with ▾, then toggle Viewed on — the server's
  // `collapsed` change makes this branch stale-prune the override in the
  // SAME render `SearchProvider` is subscribed to). No mount-skip guard
  // needed (unlike the `clearedForRowsRef` effect below) — this is
  // inherently idempotent (nothing stale, no write) and SHOULD also prune on
  // a fresh mount if `declFolds` already has a genuinely stale entry for
  // this path from before.
  useLayoutEffect(() => {
    if (!decls) return;
    let stale: string[] | null = null;
    for (const [key, override] of declFolds) {
      const entry = declsByKey.get(key);
      if (entry && entry.collapsed !== override.against) (stale ??= []).push(key);
    }
    if (stale) {
      setDeclFolds((prev) => {
        const next = new Map(prev);
        for (const key of stale) next.delete(key);
        return next;
      });
    }
  }, [decls, declFolds, declsByKey, setDeclFolds]);

  const onToggleFold = useCallback(
    (entry: DeclEntry) => {
      setDeclFolds((prev) => {
        const next = new Map(prev);
        next.set(entry.key, { folded: !isFolded(entry, prev.get(entry.key)), against: entry.collapsed });
        return next;
      });
      // Acting on a unit makes it the cursor, same as clicking its rows —
      // an `unchanged` one isn't selectable, so the file is.
      focusUnit(path, entry.status !== 'unchanged' ? entry.key : null);
    },
    [focusUnit, path, setDeclFolds],
  );

  // Dormancy (§58). It may apply from the very first render: the spacer's
  // height is summed from the snapshot and `estimateSize` (never 0), a missing
  // `virtualizerRef` just gives an empty snapshot, and waking re-measures
  // `scrollMargin` (below), which the skipped first measurement left at 0.
  // virtual-core with `enabled: false` empties its measurements (and its
  // measured row sizes) and `getTotalSize()` returns 0, so on the render that
  // goes to sleep the measured sizes are saved first (`takeSnapshot` on the
  // instance from the previous commit, `virtualizerRef`), before this render's
  // `getMeasurements` can clear them. The snapshot feeds both the dormant
  // spacer's height and `initialMeasurementsCache` for waking, and is dropped
  // once awake again.
  const wasSleepingRef = useRef(false);
  const sleeping = dormant;
  const virtualizerRef = useRef<ReturnType<typeof useVirtualizer<HTMLDivElement, Element>> | null>(null);
  const snapshotRef = useRef<VirtualItem[] | null>(null);
  // Snapshot sizes are keyed by `getItemKey` (a row's index into `rows`, ...).
  // If a push replaces `rows` while asleep, a size can attach to a different
  // row; drawing it measures it again, exactly as the itemSizeCache of an
  // awake file behaves across a push.
  if (sleeping && snapshotRef.current === null) {
    snapshotRef.current = virtualizerRef.current?.takeSnapshot() ?? [];
  }
  // §58: the render that wakes this file. The re-measuring effect was off while
  // asleep, so `scrollMargin` may be stale (a file above changed height, or a
  // zoom), and the landing effects of a file just woken by selection run in
  // THIS commit, before that effect's `setScrollMargin` can re-render. So read
  // it here, from the grid, which sat in the DOM all along (render-time state
  // adjustment, once: the re-render finds it equal). Chosen over correcting
  // each landing's offset (3 effects) because everything that reads
  // `scrollMargin` then sees one correct value.
  if (!sleeping && wasSleepingRef.current) {
    const margin = measureScrollMargin(scrollElRef.current, anchorRef.current);
    if (margin !== null && margin !== scrollMargin) setScrollMargin(margin);
  }

  useLayoutEffect(() => {
    // Dormant: no resize listener and no observer on the content wrapper (the
    // per-file cost §58 removes). Waking re-runs this and re-measures at once.
    if (sleeping) return;
    function recompute() {
      const margin = measureScrollMargin(scrollElRef.current, anchorRef.current);
      if (margin !== null) setScrollMargin(margin);
    }
    recompute();

    // The scroll pane's own size never changes when a sibling file above
    // expands/collapses (it's a fixed-height flex child) — only the
    // *content* wrapper's height does. Observing that wrapper (not the
    // scroll element) is what keeps `scrollMargin` correct as other files'
    // sections grow or shrink, instead of only recomputing on mount/resize.
    const contentEl = contentRef.current;
    let observer: ResizeObserver | null = null;
    if (contentEl && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(recompute);
      observer.observe(contentEl);
    }
    window.addEventListener('resize', recompute);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', recompute);
    };
    // Re-subscribe (and immediately recompute) whenever this file's own
    // row count changes too, e.g. switching to a different file's diff.
  }, [scrollElRef, contentRef, rows, sleeping]);

  // Keys each virtual item by *what* it is, not *where* it currently sits:
  // a `row` item is keyed by its (stable) index into `rows`, a `gap` by an
  // index derived from its own `start` — offset past `rows.length` so it
  // can never collide with a row key (gaps are disjoint, so distinct gaps
  // never share a `start` either) — and a `folded` item by its declaration
  // `key` PLUS its own `start` (not the key alone: a unit with more than
  // one segment — rare, a moved declaration — produces one `folded` item
  // per segment, all sharing that same `key`; without `start` they'd
  // collide on the SAME virtualizer key, which TanStack Virtual requires to
  // be unique per item). This is what lets a measurement (keyed by
  // TanStack Virtual internally off this same key) follow a row across an
  // expansion instead of being looked up by virtual index — see this
  // file's module doc comment on `ROW_HEIGHT` for why that distinction
  // matters here.
  const getItemKey = useCallback(
    (i: number) => {
      const item = displayItems[i];
      if (item.type === 'row') return item.index;
      if (item.type === 'gap') return rows.length + item.start;
      // M3 stage 3: a `peek` item's own key (`peek:<row>`, from
      // `peekKeysByRow` above) is already unique on its own — reused
      // verbatim rather than deriving yet another scheme, so a
      // measurement follows the SAME peek across re-renders exactly like
      // a `row`'s follows its row (see this file's module doc comment on
      // `ROW_HEIGHT`).
      if (item.type === 'peek') return item.key;
      // M4 段階 4b, keyed by ROW (#93 — one item per row now, not one per
      // thread/editor): a measurement follows the same row's whole
      // left+right bundle across re-renders (a reply/resolve, which don't
      // move the item to a different row) exactly like a `row`'s own key
      // follows its row. A range drag is the one thing that
      // CAN move the open editor onto a different row's item mid-draft
      // (`draftRowIndex` re-resolves `(draft.side, draft.line)` every
      // render) — `commentsItemKey` special-cases exactly that item (its
      // own doc), so this row-based key is only ever wrong for the editor,
      // never for a thread-only item.
      if (item.type === 'comments') return commentsItemKey(item, unified);
      // Issue #113 s2: a measurement follows the same unit's heading (there
      // is only ever one per unit) or the same `svIndex` within its own
      // diff — independent of `item`'s position the same way every other
      // key above is, so a re-render that shifts the unit's rows around
      // (an unrelated toggle elsewhere in the file) doesn't discard an
      // already-measured height for no reason.
      if (item.type === 'since-viewed-header') return `svh:${item.key}`;
      if (item.type === 'since-viewed-row') return `svr:${item.key}:${item.svIndex}`;
      // Issue #229: a Unified line follows its row AND side — a modified
      // row's `-` and `+` lines are two items with two heights.
      if (item.type === 'uline') return `uline:${item.index}:${item.side}`;
      if (item.type === 'since-viewed-uline') return `svu:${item.key}:${item.svIndex}:${item.side}`;
      return `decl:${item.key}:${item.start}`;
    },
    [displayItems, rows.length, unified],
  );

  // Per-item size for the virtualizer's INITIAL guess (a `row`'s can still
  // be corrected later by `measureRef`, below) — the one case this has to
  // be exact, not just a good guess, is `folded`: like `gap`, it's never
  // `measureRef`'d (see `FoldedRow`'s doc comment), so whatever this
  // returns for it IS its height as far as the virtualizer ever knows,
  // with nothing to later correct a wrong guess. A `peek` item, like a
  // `row`, IS `measureRef`'d — this is only its starting guess (see
  // `PEEK_ESTIMATE_HEIGHT`'s own doc). A `comments` item's guess (#93) is
  // driven by whichever SIDE stacks taller — its own left/right bundles
  // render side by side, so the item's real height is the taller column's,
  // not their sum. In Unified (Issue #229) the two sides stack in one
  // column, so it IS their sum.
  const estimateSize = useCallback((i: number) => {
    const item = displayItems[i];
    if (item?.type === 'folded') return FOLD_ROW_HEIGHT;
    if (item?.type === 'since-viewed-header') return FOLD_ROW_HEIGHT;
    if (item?.type === 'peek') return PEEK_ESTIMATE_HEIGHT;
    if (item?.type === 'comments') {
      return estimateCommentsHeight(item, unified, COMMENT_ESTIMATE_HEIGHT, COMMENT_EDITOR_ESTIMATE_HEIGHT, QUESTION_ESTIMATE_HEIGHT);
    }
    return ROW_HEIGHT;
  }, [displayItems, unified]);

  // `estimateSize` is only the INITIAL guess for a not-yet-measured row —
  // once `measureRef` (below) reports each row's actual rendered height,
  // the virtualizer uses that instead. A single-line (unwrapped) row is
  // the common case, so `ROW_HEIGHT` is a good estimate for it, but a
  // wrapped row's true height can be a multiple of it; see this
  // component's module doc comment for the (small, local) visible jitter
  // this can still cause.
  //
  // `initialOffset` matters a lot more than its name suggests, and is NOT
  // optional in serpiff's layout: serpiff mounts one `useVirtualizer` PER
  // FILE, all sharing the SAME physical scroll pane (`scrollElRef`) — every
  // file's rows scroll together in one continuous pane, which is the whole
  // point of `scrollMargin` below. Confirmed via a real (headless-browser)
  // repro: on to a brand-new `Virtualizer` instance's first internal
  // `_willUpdate()` (virtual-core, called from a layout effect the moment
  // this component first mounts — i.e. exactly when a file's placeholder
  // swaps for its real, virtualized grid), it detects `this.scrollElement`
  // just became non-null (a "new" scroll element, from its own point of
  // view — it has never seen this shared pane before) and, as part of
  // wiring itself up, immediately calls
  // `this._scrollToOffset(this.getScrollOffset(), ...)` to "sync" the DOM
  // to its own internal notion of the current offset. Without an
  // `initialOffset`, that notion defaults to plain `0` (virtual-core's own
  // default) — NOT the pane's actual current `scrollTop` — because this
  // brand-new instance's 'scroll' listener was only just attached and
  // hasn't observed a real scroll event yet. The result: `pane.scrollTo({
  // top: 0 })`, unconditionally, the instant any file's diff finishes
  // loading — which is exactly what made scrolling to the last file in a
  // large diff, then a single wheel tick, snap the whole pane's `scrollTop`
  // straight to 0 (a file admitted into range by that small scroll — see
  // `FileDiffSection.tsx`'s `nearViewport` — finishing its fetch and
  // mounting a fresh virtualizer right then). Passing the pane's actual
  // current `scrollTop` here means that "sync" is a no-op instead: the
  // virtualizer's very first idea of "where is the pane scrolled to" is
  // already correct, so it has nothing to (wrongly) correct.
  const virtualizer = useVirtualizer({
    count: displayItems.length,
    getScrollElement: () => scrollElRef.current,
    estimateSize,
    initialOffset: () => scrollElRef.current?.scrollTop ?? 0,
    overscan: 12,
    scrollMargin,
    getItemKey,
    measureElement: measureRowBudgeted,
    // §58: `false` detaches the virtualizer's scroll/rect observers and
    // empties its measurements. Re-enabling goes through `_willUpdate` again
    // with a fresh scroll element, which syncs to `initialOffset` above (the
    // pane's real `scrollTop`), so waking doesn't snap to 0. While disabled
    // virtual-core drops its measured row sizes; the snapshot saved on the way
    // to sleep (see `snapshotRef`) is restored on waking through
    // `initialMeasurementsCache`, so the rows keep their measured heights and
    // nothing jumps as the ones straddling the viewport's top are redrawn.
    // Only rows whose width-dependent height has since changed re-measure
    // (their section's change is then `scrollCompensation`'s, §15).
    enabled: !sleeping,
    initialMeasurementsCache: snapshotRef.current ?? NO_MEASUREMENTS,
  });
  // Bookkeeping of the committed render (cheap, every commit). The snapshot is
  // dropped once awake again; the wake render above has already restored from it.
  useLayoutEffect(() => {
    virtualizerRef.current = virtualizer;
    wasSleepingRef.current = sleeping;
    if (!sleeping) snapshotRef.current = null;
  });
  // docs/design.md §70: the grid tells `DiffView` which key the item at a DOM `data-index` has, so the position it
  // remembers (an item, never a `scrollTop`) can be read from the DOM and found again here after a remount.
  // What identifies display item `i` for §70: its key, and the content of the row it shows or hangs off (line numbers and
  // texts of both sides, the same in Split and Unified). A heading or a since-viewed item has no row: `null`, and a
  // remembered position on it is trusted by its key alone. The print is built only for the one item that is remembered.
  const rowOfItem = useCallback(
    (i: number): number | null => {
      const item = displayItems[i];
      if (!item) return null;
      if (item.type === 'row' || item.type === 'uline' || item.type === 'comments') return item.index;
      if (item.type === 'peek') return item.row;
      return null;
    },
    [displayItems],
  );
  const printOfRow = useCallback(
    (index: number | null): string | null => {
      const row = index === null ? undefined : rows[index];
      return row ? `${row.left?.number ?? ''}:${row.left?.text ?? ''}|${row.right?.number ?? ''}:${row.right?.text ?? ''}` : null;
    },
    [rows],
  );
  const itemReaderRef = useRef<ItemReader>({ key: () => null, print: () => null });
  useLayoutEffect(() => {
    itemReaderRef.current = {
      key: (i) => (i < displayItems.length ? (getItemKey(i) as string | number) : null),
      print: (i) => printOfRow(rowOfItem(i)),
    };
  });
  useLayoutEffect(() => {
    const grid = anchorRef.current;
    if (!grid) return;
    return registerItemKeys(grid, { key: (i) => itemReaderRef.current.key(i), print: (i) => itemReaderRef.current.print(i) });
  }, []);
  // §70: `DiffView` asks the file to put an item back under the header. The virtualizer may not have the item in the DOM,
  // so it is placed from `getOffsetForIndex` (like a j/k landing) and then followed by `alignUnderHeader` for a short
  // while, since rows above settle to their real heights late. Landed once per request. The follow ends with the user's
  // scroll, a selection made meanwhile (watched only while following) or a new request. The key is a row number in Split and
  // `uline:row:side` in Unified, and a push can replace the rows: an item whose key is not found or whose content is not the
  // remembered one is looked for by content (nearest to where it was first), and when there is none, the file's header.
  const restoreRequest = useContext(RestorePositionContext);
  const restoreDoneTokenRef = useRef<number | null>(null);
  const restoreStopRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!restoreRequest || restoreRequest.path !== path || sleeping) return;
    if (restoreDoneTokenRef.current === restoreRequest.token) return;
    // `scrollMargin` is still the initial 0 until the first measurement has re-rendered: the offsets would be off by it.
    if (scrollMargin === 0) return;
    let index = -1;
    for (let i = 0; i < displayItems.length; i++) {
      if (getItemKey(i) === restoreRequest.key) {
        index = i;
        break;
      }
    }
    restoreDoneTokenRef.current = restoreRequest.token;
    restoreStopRef.current?.();
    if (restoreRequest.print !== null && (index === -1 || printOfRow(rowOfItem(index)) !== restoreRequest.print)) {
      // Where the item was, as a row number, to pick the nearest of several with the same content.
      const hint = index !== -1 ? rowOfItem(index) : hintRowOfKey(restoreRequest.key);
      let best = -1;
      let bestDistance = Infinity;
      for (let i = 0; i < displayItems.length; i++) {
        const row = rowOfItem(i);
        if (row === null || printOfRow(row) !== restoreRequest.print) continue;
        const distance = hint === null ? 0 : Math.abs(row - hint);
        if (distance < bestDistance) {
          best = i;
          bestDistance = distance;
        }
      }
      index = best;
    }
    if (index === -1) {
      restoreStopRef.current = followWhileSelectionUnchanged(
        alignUnderHeader(scrollElRef, () => document.getElementById(fileDomId(path)), restoreRequest.sectionGap),
      );
    } else {
      const found = index;
      const offset = virtualizer.getOffsetForIndex(found, 'start');
      if (offset) virtualizer.scrollToOffset(Math.max(0, offset[0] - headerHeight - restoreRequest.offset), { align: 'start' });
      restoreStopRef.current = followWhileSelectionUnchanged(
        alignUnderHeader(
          scrollElRef,
          () => anchorRef.current?.querySelector(`[data-index="${found}"]`) ?? null,
          headerHeight + restoreRequest.offset,
        ),
      );
    }
    restoreRequest.done(restoreRequest.token);
  }, [restoreRequest, path, sleeping, scrollMargin, displayItems, getItemKey, virtualizer, headerHeight, scrollElRef, rowOfItem, printOfRow]);
  useEffect(() => () => restoreStopRef.current?.(), []);
  // The host's own selection bar for a selection made in one of its cards brings the chain's item in with this (`CardSelectionBar`).
  const scrollToPeek = useCallback(
    (originRow: number): boolean => {
      if (sleeping) return false;
      const index = displayItems.findIndex((item) => item.type === 'peek' && item.row === originRow);
      if (index < 0) return false;
      // A direct scroll of the pane like the other landings here: `scrollToIndex` would keep following the item for seconds and pull the pane back later.
      const offset = virtualizer.getOffsetForIndex(index, 'start');
      if (!offset) return false;
      virtualizer.scrollToOffset(Math.max(0, offset[0] - headerHeight), { align: 'start' });
      return true;
    },
    [sleeping, displayItems, virtualizer, headerHeight],
  );
  // The dormant spacer's height: the sizes measured before sleeping (from the
  // snapshot) or the estimate, summed over the CURRENT items — so a change of
  // `displayItems` while asleep (Split/Unified, fold all, new rows) is
  // reflected, not frozen at the old total.
  const dormantHeight = useMemo(() => {
    if (!sleeping) return 0;
    const measured = new Map<unknown, number>();
    for (const m of snapshotRef.current ?? []) measured.set(m.key, m.size);
    let total = 0;
    for (let i = 0; i < displayItems.length; i++) total += measured.get(getItemKey(i)) ?? estimateSize(i);
    return total;
  }, [sleeping, displayItems, getItemKey, estimateSize]);
  useInsertionEffect(beginMeasureCommit);
  useLayoutEffect(noteMeasureCommit);
  // Secondary hardening, NOT what caused the `scrollTop = 0` bug above
  // (that was `initialOffset`, immediately above) — this instead disables
  // TanStack Virtual's separate built-in "adjust scrollTop when a measured
  // item's size differs from its estimate" feature (virtual-core's
  // `resizeItem`, gated on `this.shouldAdjustScrollPositionOnItemSizeChange`
  // — an instance property, not a constructor option, in this installed
  // version: `virtual-core`'s own `setOptions` never copies it from
  // `options` onto the instance, so it can only be set imperatively like
  // this, not passed into the config object above).
  //
  // That feature has the exact same blind spot as the bug just fixed
  // above, just via a different path: it reads the pane's raw, GLOBAL
  // `scrollTop` and compares it against ITS OWN item positions (offset by
  // `scrollMargin`, so still in the shared coordinate space) to decide "did
  // one of my rows resize above the fold" — reasonable-sounding per file,
  // but blind to whether the user is even looking at THIS file anymore.
  // For a file positioned earlier in the document than wherever the user
  // currently is, every single one of its rows satisfies "above the fold",
  // so any of them getting (re-)measured — first real render replacing the
  // `estimateSize` guess, or this file's async syntax highlighting (a Web
  // Worker round-trip — see `lib/highlighter.ts`) swapping in later and
  // changing wrapped-row heights — sums into a `pane.scrollTo({ top: ... })`
  // computed purely from this one file's now-irrelevant frame of reference.
  // Not observed to fire in practice (unlike the bug above), but disabled
  // pre-emptively since `DiffView.tsx`'s own compensation effect
  // (`lib/scrollCompensation.ts`) already covers this exact class of
  // problem correctly: it reasons about whole SECTIONS in the shared,
  // global coordinate space (so it knows about every file, not just one),
  // and only adjusts `scrollTop` for a section genuinely entirely above the
  // CURRENT viewport — there's no way to make that same distinction from
  // inside one file's own virtualizer. Assigned on every render rather than
  // once (e.g. a `useRef` initializer): idempotent and cheap, and avoids
  // relying on `useVirtualizer` returning the exact same instance across
  // renders (true today, but not a documented guarantee).
  //
  // #101 (closing a nested peek scrolls the pane): NOT fixed here, despite
  // this being the mechanism the issue itself first suspected — confirmed
  // via a real (headless-browser) repro, measuring `scrollTop` and a
  // reference row's `getBoundingClientRect().top` around each close, that
  // the peek chain in the reported scenario sits AT/BELOW the current fold,
  // not above it, so this predicate would (correctly) decline to act even if
  // re-enabled for peeks specifically — the jump has a different, more
  // direct cause. See `beginTickAnchorWatch` (the Viewed tick's position
  // keeping) and the close alignment (`requestPeekAlign`, Issue #1366)
  // above (near `peeks`'s own declaration) instead.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;

  // The `selection.nonce` the scroll-to-declaration effect (below) — or the
  // `peekRequest`-consuming effect right after this one — has actually
  // scrolled to already. Guards against a dependency that's NOT `selection`
  // itself changing (`declsByKey` after a Viewed toggle produces a new
  // decl entry; `declFolds` after a ▾/▸; `rows` after "Expand all" or a
  // push) re-running that effect for the SAME target and snapping the pane
  // back to it — before this guard existed, any of those re-fired the
  // scroll every time, fighting the user's own scrolling the instant they,
  // say, checked a DIFFERENT declaration's Viewed box further down the
  // file. Claimed (via `markLanded`, `store.ts`) only once a scroll (or
  // `scrollIntoView`) for the CURRENT nonce is actually issued; a run that
  // bails out first (target not mounted yet, index not known yet)
  // deliberately leaves it unclaimed so the next run — once whatever it was
  // waiting on lands — can still complete the job.
  //
  // Store-level state (`store.ts`'s `landedNonce`),
  // not a component-local `useRef` (this effect used to own one directly) —
  // a `useRef` resets to `null` on every mount, which a raw/rendered
  // display-mode toggle or reopening a collapsed file both trigger; without
  // this being store-level, that remount would forget a nonce this SAME
  // selection already landed (via whichever component was mounted a moment
  // before) and re-scroll for no new selection at all. Read/written
  // IMPERATIVELY (`useAppStore.getState().landedNonce`, never a reactive
  // `useAppStore(s => s.landedNonce)` subscription) — see `landedNonce`'s
  // own doc for why: this effect and the `peekRequest`-consuming one right
  // after it must see each other's claim SYNCHRONOUSLY within the same
  // commit (whichever runs first, by textual/declaration order, claims it;
  // the other must see that claim immediately), the exact same contract a
  // plain mutable ref already had. `markLanded` itself (the action) is a
  // stable reference, safe to list in a dependency array like any other
  // store action.
  const markLanded = useAppStore((s) => s.markLanded);

  // A landing the `peekRequest` effect below has decided on but not yet
  // scrolled to — consumed by its OWN dedicated `useLayoutEffect` further
  // down, rather than scrolling directly from inside the `peekRequest`
  // effect itself. Review fix (2026-09-20): that effect's own deps include
  // `peeks`/`peekRequest` (it reads both), and reaching a landing means
  // calling `setPeeks`/`clearPeekRequest` — real state changes — in the
  // SAME pass that used to also call `scrollToOffset` + return
  // `alignUnderHeader` as this effect's cleanup. Since `peeks`/`peekRequest`
  // are in ITS deps, that state change reruns the effect on the very next
  // commit, and React tears down the JUST-RETURNED cleanup (cancelling the
  // `alignUnderHeader` watch, along with every one of its frames) before a
  // single `requestAnimationFrame` ever fires — the landing got only
  // `scrollToOffset`'s own one-shot estimate, none of the multi-frame
  // correction (or the `STRIP_HEIGHT_PX` clearance it was supposed to
  // maintain) `alignUnderHeader` exists for. Recording the landing here
  // instead, and scrolling from a SEPARATE effect keyed only on THIS state
  // (not `peeks`/`peekRequest`), means the state changes that finalize the
  // peek don't also cancel the watch a moment later.
  const [peekLanding, setPeekLanding] = useState<{ nonce: number; displayIndex: number; clearance: number } | null>(
    null,
  );

  // Consumes `peekRequest` (see its own declaration in store.ts) once both
  // it and this file's `decls` are available — `CallsTree` already calls
  // `selectDecl` before `requestPeek`, which is what guarantees this
  // component eventually mounts (expanding a collapsed file, scrolling a
  // just-expanded one into view) to pick it up. `useLayoutEffect` (not
  // `useEffect`), same reasoning as the scroll-to-declaration effect below:
  // the scroll this can trigger should land before the browser paints.
  //
  // M3 段階 4 (docs/design.md §12): `peekRequest.anchor.line` is the REAL call
  // site's right/head-side line number inside `anchor.key`'s own
  // declaration, not just that declaration's first line — this finds the
  // `rows` index whose right side is that line and attaches the chain
  // there instead, scrolling to it directly (the `selectDecl` call
  // `CallsTree` already made before `requestPeek` only lands on the
  // ANCHOR's own first line, via the separate scroll-to-declaration effect
  // below — not far enough for a call buried inside a large function).
  //
  // Three passes this can take, in order, each returning early to let a
  // later render (triggered by the state it just set) pick up where it
  // left off — same "unfold now, let the next run see it settled" pattern
  // the scroll-to-declaration effect's own `selection.unfold` branch uses:
  //   1. The anchor itself is folded — unfold it (a folded unit's rows,
  //      including the call line inside it, never reach `rowDisplayIndex`
  //      at all — see `computeDisplayItems`'s own doc on `folded`).
  //   2. The call line's row exists in `rows` but isn't currently a
  //      `{ type: 'row' }` display item — it's swallowed into an
  //      un-expanded hunk gap (an unchanged span far from any real edit) —
  //      expand that whole gap.
  //   3. The call line's row is now (or already was) a real display item —
  //      record a landing for it (see `peekLanding`'s own doc).
  // If the call line was never in `rows` at all (deleted-only content,
  // etc.) even after step 1, this falls back to the earlier behavior:
  // attach at the anchor's own anchor row instead, and STILL records a
  // landing for it (just with plain `headerHeight` clearance, no strip
  // headroom) — the scroll-to-declaration effect below would eventually
  // land there too once `peekRequest` clears and its own guard opens back
  // up, but only after this effect's own `landedNonce` claim (below) has
  // already made that a no-op, so this is the only thing that actually
  // scrolls the fallback into view.
  //
  // Whenever this effect reaches a genuinely TERMINAL outcome for the
  // current nonce (closes an existing peek, attaches the fallback, or finds
  // nothing to attach to at all) it ALSO claims `landedNonce` (via `markLanded`) for the
  // CURRENT `selection.nonce` — `CallsTree`'s `selectDecl` call (made right
  // before `requestPeek`) bumps that same nonce, and the scroll-to-
  // declaration effect below has no idea a peek request ever existed, so
  // without this claim it would, on some LATER re-render (once its own
  // `if (peekRequest) return` guard opens back up), belatedly scroll to the
  // anchor's own first line — wrong for a just-closed peek (nothing should
  // move), and merely redundant (not wrong) for the fallback, which already
  // targets that same row. See that other effect's own early
  // `if (peekRequest) return` guard, the other half of this coordination —
  // it skips its scroll entirely for as long as a peek request for this
  // file is in flight, at ANY of this effect's intermediate passes
  // (folded/gap), not just a terminal one.
  useLayoutEffect(() => {
    if (!peekRequest) return;
    const anchorEntry = declsByKey.get(peekRequest.anchor.key);
    if (!anchorEntry) {
      // `SplitDiff` only mounts once this file's `decls` have actually
      // loaded (see this effect's own module-level doc) — unlike the
      // scroll-to-declaration effect's OWN "not loaded yet" comment
      // (genuinely still waiting on a fetch), a missing key HERE means the
      // anchor declaration simply isn't in this diff at all (deleted,
      // renamed away, ...) between `CallsTree` resolving it and this effect
      // running. Nothing will ever load it — leaving the request pending
      // would strand it (and, via the OTHER effect's `if (peekRequest)
      // return` guard, block every ordinary n/p/tree landing in this file
      // right along with it) forever.
      clearPeekRequest();
      markLanded(selection.nonce);
      pushToast(currentT()('diff.peek.declGone'));
      return;
    }

    if (isFolded(anchorEntry, declFolds.get(anchorEntry.key))) {
      setDeclFolds((prev) => {
        const next = new Map(prev);
        next.set(anchorEntry.key, { folded: false, against: anchorEntry.collapsed });
        return next;
      });
      return;
    }

    const callRowIndex = rows.findIndex((r) => r.right?.number === peekRequest.anchor.line);
    const callDisplayIndex = callRowIndex !== -1 ? rowDisplayIndex.get(callRowIndex) : undefined;
    if (callRowIndex !== -1 && callDisplayIndex === undefined) {
      const gap = sinceViewedDisplayItems.find(
        (item): item is Extract<DisplayItem, { type: 'gap' }> =>
          item.type === 'gap' && callRowIndex >= item.start && callRowIndex < item.end,
      );
      // Issue #1200: a since-viewed gap's span can hold a row opening it would
      // not show (`hiddenRows` lists the ones it does) — same rule as the row landing.
      if (gap && (!gap.hiddenRows || gap.hiddenRows.includes(callRowIndex))) {
        setExpanded((prev) => expandGap(prev, { start: gap.start, end: gap.end }, 'all'));
        return;
      }
    }

    // Where to land, and with how much clearance — `lib/peekLanding.ts`: the requested
    // line when it's in the diff (and not the anchor row itself), else the anchor's own
    // first line (the row `requestPeek` used before this change, per its own doc).
    const landing = choosePeekLanding({
      callRowIndex,
      callDisplayIndex,
      anchorRow: anchorRow(anchorEntry),
      firstRowDisplayIndex,
      headerHeight,
      stripHeight: STRIP_HEIGHT_PX,
    });
    const targetRow = landing.targetRow;
    if (targetRow === null) {
      // `segments: []` — nothing in this diff to attach the peek to.
      clearPeekRequest();
      markLanded(selection.nonce);
      return;
    }

    // M3 段階 4 (docs/design.md §12, "同じノードをもう一度クリックしたら
    // 閉じる"): the SAME toggle Ctrl+click's own
    // peek already has — `CallsTree` holds no memory of what's open, so
    // every click just fires a fresh `requestPeek`; comparing the
    // structural identity of what's ALREADY at `targetRow` against this
    // request's own `chain` (`sameChain`, `lib/peekChain.ts`) is what makes
    // re-clicking the exact same node close it instead of reopening it. A
    // close aligns like a × on depth 0 (below); a reopen lands as usual.
    const existingChain = peeks.get(targetRow);
    if (existingChain && sameChain(existingChain, peekRequest.chain)) {
      // Issue #1366: another close path outside `closePeek`/`onCloseAt`/
      // `onReturnTo` — the same alignment (the chain's origin row, §10).
      requestPeekAlign(peekLinkOrigin(existingChain, 0, targetRow));
      setPeeks((prev) => {
        const next = new Map(prev);
        next.delete(targetRow);
        return next;
      });
      clearPeekRequest();
      markLanded(selection.nonce);
      return;
    }

    // Replaces whatever DIFFERENT chain (if any) was already open at this
    // row — "連鎖を...で置き換え".
    setPeeks((prev) => {
      const next = new Map(prev);
      next.set(targetRow, peekRequest.chain);
      return next;
    });
    clearPeekRequest();

    // Records where to scroll — the dedicated effect below actually does
    // it (see `peekLanding`'s own doc for why this doesn't scroll
    // directly). No flash (`.rowFlash`) either way — this isn't a jump
    // (`selection.unfold` stays `false` the whole time — `CallsTree` calls
    // `selectDecl` with no `opts` at all).
    // Issue #229 / #55: the fallback (and a request for the anchor row itself) lands on the
    // declaration as drawn — `firstRowDisplayIndex`, its `-` line in Unified when that comes
    // first — without the strip clearance; see `choosePeekLanding`.
    const targetDisplayIndex = landing.displayIndex;
    if (targetDisplayIndex === undefined) return; // Not mounted yet — see `store.ts`'s own `landedNonce` doc for why leaving it unclaimed here is deliberate: the scroll-to-declaration effect still catches this once `peekRequest` clears.
    const offset = virtualizer.getOffsetForIndex(targetDisplayIndex, 'start');
    if (!offset) return;
    const clearance = landing.clearance;
    markLanded(selection.nonce);
    setPeekLanding({ nonce: selection.nonce, displayIndex: targetDisplayIndex, clearance });
  }, [
    peekRequest,
    peeks,
    declsByKey,
    declFolds,
    setDeclFolds,
    setExpanded,
    rows,
    rowDisplayIndex,
    firstRowDisplayIndex,
    sinceViewedDisplayItems, // Issue #1200: also holds a since-viewed range's own gaps.
    virtualizer,
    headerHeight,
    selection,
    clearPeekRequest,
    pushToast,
    requestPeekAlign,
    markLanded,
    setPeeks,
  ]);

  // Performs the scroll `peekLanding` (above) records — split out into its
  // own effect, keyed ONLY on `peekLanding` (plus the couple of stable
  // handles `alignUnderHeader` itself needs), specifically so setting
  // `peeks`/clearing `peekRequest` in the effect above doesn't also tear
  // this one's `alignUnderHeader` watch down a commit later — see
  // `peekLanding`'s own doc for the full reasoning. `useLayoutEffect` so
  // the scroll still lands before paint, same as every other scroll in
  // this file.
  // Issue #1456: the measured height of the heading of the card at `depth` in the chain rooted at `row` (it
  // sticks under the file header and covers a line landed in that card); the CSS-derived fallback when that card
  // is not drawn yet. Measured afresh on every call, so a watch re-asking it follows the card's real heading.
  const peekHeaderHeightOf = useCallback((row: number, depth: number): number => {
    const h = anchorRef.current?.querySelector<HTMLElement>(peekHeaderSelector(row, depth))?.getBoundingClientRect().height;
    return h ? h : PEEK_HEADER_FALLBACK_PX;
  }, []);
  // The `alignUnderHeader` for a landing (a Calls/Usages open, a jump, a search...): first stops this file's
  // close alignment watch (`scrollWatchStopRef`), which only a pane input ends otherwise — a pointerdown
  // outside the pane (the Calls tree) does not — so the two would fight over `scrollTop` (Issue #1366).
  const alignLanding = useCallback((...args: Parameters<typeof alignUnderHeader>) => {
    scrollWatchStopRef.current?.();
    scrollWatchStopRef.current = null;
    return alignUnderHeader(...args);
  }, []);
  useLayoutEffect(() => {
    if (!peekLanding) return;
    const offset = virtualizer.getOffsetForIndex(peekLanding.displayIndex, 'start');
    if (!offset) return;
    virtualizer.scrollToOffset(Math.max(0, offset[0] - peekLanding.clearance), { align: 'start' });
    return alignLanding(
      scrollElRef,
      () => anchorRef.current?.querySelector(`[data-index="${peekLanding.displayIndex}"]`) ?? null,
      peekLanding.clearance,
    );
  }, [peekLanding, virtualizer, scrollElRef, alignLanding]);

  // The one way both the measurement before `setPeeks` and the alignment after it find a target's line. A
  // card's window shift recreates its rows, so the line is looked up every time, never held.
  const alignLineOf = useCallback(
    (target: PeekAlignTarget): HTMLElement | null => {
      const pane = anchorRef.current;
      if (!pane) return null;
      if (target.kind === 'row') {
        const index = peekAlignRowIndex(target.row, target.side, { rowDisplayIndex, baseRowDisplayIndex });
        return index === undefined ? null : pane.querySelector<HTMLElement>(`[data-index="${index}"]`);
      }
      // A left click in Unified lands on the body row's `-` line when it has one (like the `'peekLine'`
      // search landing).
      return (
        (target.side === 'left' ? pane.querySelector<HTMLElement>(peekLineBaseSelector(target.row, target.depth, target.localIndex)) : null) ??
        pane.querySelector<HTMLElement>(peekLineSelector(target.row, target.depth, target.localIndex))
      );
    },
    [rowDisplayIndex, baseRowDisplayIndex],
  );
  // How far below the pane's top the line counts as covered. A card line's includes its card's heading,
  // measured each time it is asked.
  const alignClearanceOf = useCallback(
    (target: PeekAlignTarget): number =>
      peekAlignClearance(target, {
        decls,
        headerHeight,
        rowDisplayIndex,
        baseRowDisplayIndex,
        firstRowDisplayIndex,
        peekHeaderHeight: target.kind === 'peekLine' ? peekHeaderHeightOf(target.row, target.depth) : PEEK_HEADER_FALLBACK_PX,
      }),
    [decls, headerHeight, rowDisplayIndex, baseRowDisplayIndex, firstRowDisplayIndex, peekHeaderHeightOf],
  );
  useLayoutEffect(() => {
    alignLookupRef.current = { line: alignLineOf, clearance: alignClearanceOf };
  }, [alignLineOf, alignClearanceOf]);

  // Issue #1366, #1686 (docs/design.md §10 「閉じたら、画面外の行をヘッダの直下に合わせる」): consumes `pendingAlignRef` on the
  // commit of the `peeks` change an open or close made. Instant (no animation). The `alignUnderHeader` watch is
  // deliberately NOT this effect's cleanup: right after a close `peeks` changes again (a card's window
  // initialising, ...), which would cut the watch short — same reason as `peekLanding` above. It lives in
  // `scrollWatchStopRef` (`startScrollWatch`) and is stopped by the next alignment or on unmount.
  useLayoutEffect(() => {
    const pending = pendingAlignRef.current;
    if (!pending) return;
    const { target, hold } = pending;
    const scrollEl = scrollElRef.current;
    if (hold !== null) {
      pendingAlignRef.current = null;
      // Later frames ask the latest maps. A line not drawn yet is put back once it is.
      const getLine = () => alignLookupRef.current?.line(target) ?? null;
      const el = alignLineOf(target);
      if (el && scrollEl) alignOnce(scrollEl, el, hold);
      startScrollWatch(alignUnderHeader(scrollElRef, getLine, hold));
      return;
    }
    const clearance = alignClearanceOf(target);
    // §10: a line already fully in view stays where it is (and the tick's watch, if any, keeps running).
    const keepInView = (el: Element | null): boolean =>
      !!scrollEl && !isPeekAlignTargetOffscreen(el ? el.getBoundingClientRect() : null, scrollEl.getBoundingClientRect(), clearance);
    const getLine = () => alignLineOf(target);
    if (target.kind === 'row') {
      const index = peekAlignRowIndex(target.row, target.side, { rowDisplayIndex, baseRowDisplayIndex });
      if (index === undefined) return; // Not displayed (yet): wait for a later commit, until the frame expiry.
      pendingAlignRef.current = null;
      if (keepInView(getLine())) return;
      // Scroll first so a row the virtualizer has not mounted is reached, then keep it under the header.
      const offset = virtualizer.getOffsetForIndex(index, 'start');
      if (offset) virtualizer.scrollToOffset(Math.max(0, offset[0] - clearance), { align: 'start' });
      startScrollWatch(alignUnderHeader(scrollElRef, getLine, clearance));
      return;
    }
    // A card's body is not virtualized: once its item is mounted the line is in the DOM.
    const lineEl = getLine();
    if (keepInView(lineEl)) {
      pendingAlignRef.current = null;
      return;
    }
    if (lineEl && scrollEl) {
      // Already drawn: align it right here, without first jumping to the top of the card stack
      // (which a deep chain would show for a frame).
      alignOnce(scrollEl, lineEl, clearance);
    } else {
      const peekIndex = peekDisplayIndexByRow.get(target.row);
      if (peekIndex === undefined) return; // The card is not displayed (yet).
      const offset = virtualizer.getOffsetForIndex(peekIndex, 'start');
      if (offset) virtualizer.scrollToOffset(Math.max(0, offset[0] - clearance), { align: 'start' });
    }
    pendingAlignRef.current = null;
    startScrollWatch(alignUnderHeader(scrollElRef, getLine, () => alignClearanceOf(target)));
  }, [peeks, rowDisplayIndex, baseRowDisplayIndex, peekDisplayIndexByRow, virtualizer, scrollElRef, startScrollWatch, alignLineOf, alignClearanceOf]);

  // Issue #229: `[gutter] base head [sign?] text` in Unified (`lib/diffColumns.ts`).
  // Every full-width item (`GapRow`, `FoldedRow`, `SinceViewedHeaderRow`)
  // spans by line (`1 / -1`), so it lays out the same on either template.
  const columns = unified ? unifiedRowColumns(showSigns, narrow) : rowColumns(showSigns);

  // Per-item positioned `style` objects, reused while an item's offset is
  // unchanged — see the render below. A plain ref'd Map (not `useMemo`):
  // entries are keyed by the virtualizer's item key and simply replaced
  // when the offset moves, so it never needs clearing.
  const rowStylesRef = useRef(new Map<unknown, { y: number; style: CSSProperties }>());
  const rowStyleFor = (key: unknown, y: number): CSSProperties => {
    const cached = rowStylesRef.current.get(key);
    if (cached && cached.y === y) return cached.style;
    const style: CSSProperties = {
      position: 'absolute',
      top: 0,
      left: 0,
      width: '100%',
      transform: `translateY(${y}px)`,
    };
    rowStylesRef.current.set(key, { y, style });
    return style;
  };

  // Issue #1456: a peek item's wrapper also carries its own `translateY` as `--peek-item-y`. The card's sticky
  // header (`PeekPanel.module.css`) subtracts it from its `top`: sticky is computed on the layout BEFORE the
  // transform, where every item sits at the top of the grid, and the transform then moves the stuck header
  // down with the item. Cached by key and offset, like `rowStyleFor`.
  const peekItemStylesRef = useRef(new Map<unknown, { y: number; style: CSSProperties }>());
  const peekItemStyleFor = (key: unknown, y: number): CSSProperties => {
    const cached = peekItemStylesRef.current.get(key);
    if (cached && cached.y === y) return cached.style;
    const style = { ...rowStyleFor(key, y), ['--peek-item-y']: `${y}px` } as CSSProperties;
    peekItemStylesRef.current.set(key, { y, style });
    return style;
  };

  const lastStickyKeyRef = useRef<string | null>(null);

  const virtualItems = virtualizer.getVirtualItems();
  const scrollTop = scrollElRef.current?.scrollTop ?? 0;
  const clientHeight = scrollElRef.current?.clientHeight ?? 0;
  // `headerHeight` (a prop, measured by `FileDiffSection` — see `Props`'s
  // own doc) is the header ROW alone, deliberately never the strip's own
  // height on top of it even while one is showing (see
  // `FileDiffSection.tsx`'s own `headerHeight` comment for why: folding
  // that in feeds back on itself). A row genuinely covered by the strip
  // still counts as "below the chrome" here, which is fine — the strip is
  // an overlay over a row of the very unit it names, so nothing further
  // down is actually hidden by it.
  //
  // `STICKY_SLIVER_PX` on top: a row counts as "below the chrome" only if
  // MORE than that many px of it show under the header. A landing is only
  // ever exact to within a pixel — `alignUnderHeader` stops nudging at
  // |delta| <= 1, and the browser may snap a fractional `scrollTop` — so
  // after `n` onto a FOLDED unit, the previous unit's last row could end a
  // sub-pixel to 1px below the header's edge. Without the slack that
  // invisible sliver made it the "first row below the chrome": the strip
  // kept naming the unit the reader had just LEFT, drawn right over the
  // folded row they had just landed on (2026-09-20, from the real app).
  const belowChromeY = scrollTop + headerHeight + STICKY_SLIVER_PX;

  // The sticky "current declaration" strip's content (`FileHeader`, one
  // level up) — the unit that owns the first row genuinely visible BELOW
  // the sticky header/strip (see `belowChromeY` above), unless:
  //  - this file has no `decls` at all;
  //  - there's no such row at all yet (nothing measured/`virtualizer.range`
  //    not established — e.g. the very first render);
  //  - that first-below-chrome item is itself a `folded` row (its own
  //    name/controls are already the thing on screen — showing the strip
  //    too would just duplicate it);
  //  - that unit's OWN anchor row is ALSO currently on screen (anywhere in
  //    the visible window, not just as this exact row — pinning anchors in
  //    `computeDisplayItems` means this is a real "is it rendered and
  //    within the viewport" check now, not the narrower "is it exactly the
  //    first item" one this used before anchors were pinned).
  // `virtualizer.range` (pre-overscan visible index bounds), not
  // `getVirtualItems()[0]` (which also includes overscan rows the user
  // isn't looking at yet), is the search's lower bound.
  let stickyEntry: DeclEntry | null = null;
  if (decls && decls.length > 0 && virtualizer.range) {
    const { startIndex } = virtualizer.range;
    const firstBelowChrome = virtualItems.find(
      (it) => it.index >= startIndex && it.start + it.size > belowChromeY,
    );
    // A thread card or draft editor hangs off the row just above it, so it
    // counts as that row: the strip stays up while one scrolls under the
    // header instead of blinking out for its height. A PEEK does not
    // (Issue #1456, docs/design.md §10 "ピークのヘッダーの追従"): while one is
    // at the top its header is stuck under the file header and names the
    // declaration being read, so the strip hides. `stripSourceItem` holds
    // the rule (and the Issue #113 s2 / #229 item kinds that carry their own
    // row or unit).
    const firstItem = firstBelowChrome ? (stripSourceItem(displayItems, firstBelowChrome.index) ?? undefined) : undefined;
    if (firstItem?.type === 'row' || firstItem?.type === 'uline') {
      const unit = unitAtRow(decls, firstItem.index);
      if (unit) {
        const anchor = anchorRow(unit);
        // Issue #229: the anchor as drawn — the row's first item
        // (`firstRowDisplayIndex`, see `UnifiedRow`'s `anchorUnit`).
        const anchorDisplayIndex = anchor !== null ? firstRowDisplayIndex.get(anchor) : undefined;
        const anchorVisible =
          anchorDisplayIndex !== undefined &&
          virtualItems.some(
            (it) =>
              it.index === anchorDisplayIndex &&
              it.index >= startIndex &&
              it.start < scrollTop + clientHeight &&
              it.start + it.size > belowChromeY,
          );
        if (!anchorVisible) stickyEntry = unit;
      }
    } else if (
      firstItem?.type === 'since-viewed-header' ||
      firstItem?.type === 'since-viewed-row' ||
      firstItem?.type === 'since-viewed-uline'
    ) {
      // Issue #113 s2 (docs/design.md §6 "sticky 帯"): same "hide the strip
      // once the unit's own anchor is on screen" rule, with the heading
      // item standing in for the anchor row (it fully replaces it while
      // active — see `SinceViewedHeaderRow`'s own doc).
      const unit = declsByKey.get(firstItem.key);
      if (unit) {
        const headerDisplayIndex = sinceViewedHeaderDisplayIndexByKey.get(unit.key);
        const headerVisible =
          headerDisplayIndex !== undefined &&
          virtualItems.some(
            (it) =>
              it.index === headerDisplayIndex &&
              it.index >= startIndex &&
              it.start < scrollTop + clientHeight &&
              it.start + it.size > belowChromeY,
          );
        if (!headerVisible) stickyEntry = unit;
      }
    }
    // A `gap` as the first visible item — an expanded changed unit's own
    // long-context interior, or (now that `unchanged` units' anchors aren't
    // pinned) a run of untouched declarations merged into one — leaves the
    // strip hidden too: the gap row's own "⋯ N lines hidden (K
    // declarations)" label IS the information, and the strip would sit
    // exactly on top of it (seen on big_table.go, whose very first item is
    // such a gap: the strip read "package gen" while covering the label).
    // `firstItem?.type === 'folded'` (or no `firstBelowChrome` found at
    // all) leaves `stickyEntry` `null` — hide the strip (docs/design.md
    // §7: 畳んだ行が先頭のときも出さない).
  }

  // Reports the sticky unit's KEY (plus the stable `onToggleFold`, so the
  // strip's own ▾ can fold it — see `Props.onStickyUnitChange`'s doc) to
  // the parent only when the key actually changes — `stickyEntry` above is
  // recomputed fresh every render (scroll included, since TanStack Virtual
  // re-renders this component on every scroll frame), but `FileHeader`
  // only needs to re-render when what it should show actually changes;
  // `FileDiffSection` looks the live entry back up by key itself, so
  // there's nothing stale about reporting only on key change (unlike
  // reporting the whole entry would be — see `Props`'s doc). Calling a prop
  // function during render itself (rather than in an effect) isn't an
  // option here — unlike the render-time state adjustments elsewhere in
  // this codebase (e.g. `prevRows`/`expanded` above, or
  // `FileDiffSection.tsx`'s own `prevExpanded`), THIS setState happens in a
  // *different* component (`FileDiffSection`, via this prop), and calling
  // into an ancestor's setter mid-render is exactly what React disallows.
  // `useLayoutEffect` (not `useEffect`) so the report — and so
  // `FileHeader`'s own re-render — happens before the browser paints this
  // frame, avoiding a one-frame-late strip update while scrolling.
  useLayoutEffect(() => {
    const key = stickyEntry?.key ?? null;
    if (lastStickyKeyRef.current === key) return;
    lastStickyKeyRef.current = key;
    onStickyUnitChange?.(key === null ? null : { key, toggleFold: onToggleFold });
  });

  // Scrolls to the declaration `selection` points at (marked once it
  // lands by the durable cursor bar alone — see `Row`'s `current`
  // prop/`FoldedRow`'s own `foldRowCurrent`, both driven by `selection`
  // independently; no flash here since 2026-09-19, see `.currentBar`'s own
  // comment in SplitDiff.module.css), whenever it (or its `nonce`) changes
  // and targets THIS file — every expanded file's
  // `SplitDiff` sees the same global `selection`, so each one checks
  // `selection.path === path` itself rather than relying on only the
  // "right" instance somehow being the one that runs this.
  //
  // Unlike `DiffView.tsx`'s own file-level scroll effect (`scrollIntoView`
  // on the file's DOM id), this goes through the virtualizer directly
  // (`scrollToOffset`) — a declaration's anchor/folded row is virtualized
  // and so may not have a DOM node at all yet (outside the current overscan
  // window), which is exactly the bug this replaces (the old
  // `document.getElementById(declDomId(...))` + poll approach in
  // `DiffView.tsx` could only ever find an ALREADY-mounted row). Finding
  // the row's *display-item* index instead (`rowDisplayIndex`/
  // `foldedDisplayIndexByKey`, both computed above) works regardless of
  // whether anything is currently mounted for it.
  //
  // `getOffsetForIndex(index, 'start')` gives the scroll offset that would
  // align the target row's top with the viewport's own top edge — flush
  // under nothing, which would tuck it right under the sticky header. This
  // shifts that offset up by `headerHeight` (always the header ROW alone —
  // see `FileDiffSection.tsx`'s own `headerHeight` comment for why it never
  // includes the strip) so the row ends up visible just below the header
  // instead.
  //
  // No poll/retry here (unlike the file-level fallback this leaves to
  // `DiffView.tsx`): `getOffsetForIndex` works off `displayItems`, which is
  // already known synchronously the moment this component (i.e. this
  // file's diff) is mounted at all — there's nothing further to wait on.
  // If the diff ISN'T mounted yet (file collapsed, or its diff hasn't
  // fetched), this component doesn't exist yet either, and `DiffView.tsx`'s
  // own file-level `scrollIntoView` is what the user sees instead, until
  // expanding/fetching finishes and remounts this — which re-runs this
  // effect (a fresh mount re-runs every effect) and finishes the job.
  useLayoutEffect(() => {
    // Review fix (2026-09-20): `selection.decl === null` alone used to bail
    // out here unconditionally — but `selection.anchor` (a `'row'` or
    // `'peek'` return-to-origin) can be set with NO covering declaration at
    // all (a location in a non-Go file, or one `lang::outline` doesn't
    // recognize as a declaration boundary — see `PeekPanel.tsx`'s/
    // `SplitDiff.tsx`'s own `originDeclKey`, which is exactly `null` in
    // that case). That anchor still names a perfectly real row to land on,
    // so only bail when NEITHER a decl NOR an anchor is present.
    if (selection.path !== path || (selection.decl === null && selection.anchor === null) || !selection.scroll) return;
    // M3 段階 4 (docs/design.md §12): a peek request for THIS file in flight
    // means `CallsTree` just called `selectDecl` immediately before
    // `requestPeek` — the peek-consuming effect above owns the ENTIRE
    // landing for that pairing (including the plain-anchor-row fallback,
    // when the real call site can't be found/shown), scrolling with
    // whatever clearance actually fits. Without this guard, this effect
    // would run in the very same commit and ALSO scroll — to the anchor's
    // first line unconditionally, fighting (or simply out-living, via its
    // own `alignUnderHeader` watch) the other effect's more specific one.
    if (peekRequest) return;
    if (useAppStore.getState().landedNonce === selection.nonce) return; // Already scrolled for this nonce.
    // `undefined` both when there's no `selection.decl` at all (see this
    // effect's own top guard) and when `decl` names a key this file's
    // current `decls` don't (yet, or ever) have — `DiffView.tsx`'s
    // file-level scroll is the fallback for the latter; the former isn't a
    // fallback case at all, just a landing with nothing UNIT-scoped
    // (folding, `segments: []`, a declaration DOM id) to do, which every
    // branch below that touches `unit` now guards for explicitly.
    const unit = selection.decl !== null ? declsByKey.get(selection.decl) : undefined;

    if (unit && unit.segments.length === 0) {
      // A `segments: []` unit's `FoldedRow` isn't virtualized at all (see
      // `SplitDiff`'s render) — it's a plain trailing DOM element, so a
      // normal `scrollIntoView` (with the same header-clearance nudge)
      // already works for it; no gap to expand around either (it has no
      // rows at all), so this skips straight to the same landing
      // correction the virtualized path below ends with.
      const targetId = declDomId(path, unit.key);
      const el = document.getElementById(targetId);
      if (!el) return;
      el.scrollIntoView({ block: 'start' });
      const scrollEl = scrollElRef.current;
      if (scrollEl) scrollEl.scrollTop -= headerHeight;
      markLanded(selection.nonce);
      // No rows to flash (a `segments: []` unit has none) — `flashRows`
      // above ends up empty regardless, so this is a harmless no-op, kept
      // only for consistency with "wherever `markLanded` is called".
      // `selection.flash` (docs/design.md §20 "検索"): `false` for a
      // search landing — see `Selection.flash`'s own doc (`store.ts`).
      if (selection.unfold && selection.flash) setFlash({ nonce: selection.nonce, target: { kind: 'unit', key: unit.key } });
      return alignLanding(scrollElRef, () => document.getElementById(targetId), headerHeight);
    }

    // M3 段階 4 (docs/design.md §11, "ジャンプ先が畳まれていたら展開する"):
    // an explicit jump/`[`/`]` (`selection.unfold` — see
    // `store.ts`'s `Selection.unfold` doc) landing on a FOLDED declaration
    // unfolds it first, via the SAME `declFolds` override a ▾ click
    // applies (`lib/decls.ts`'s `isFolded` doc: a "temporary look", never
    // a server `collapsed` patch — that stays paired with Viewed). Checks
    // `isFolded` again, not just `selection.unfold` — this guards against
    // looping: setting the override changes `declFolds`'s identity (a
    // dependency of this whole effect), which re-runs it, and this branch
    // must be a no-op on THAT run (`isFolded` is now `false`) rather than
    // setting an equivalent-but-freshly-allocated override forever. This
    // run's job is only to unfold, not to scroll — it returns WITHOUT
    // calling `markLanded`, so the re-run triggered by `declFolds`
    // changing still finds `landedNonce !== selection.nonce`
    // and falls through to the scroll below (the anchor is now a plain
    // `row` display item, per `pinnedRows`'s own "a row with an open
    // peek/unfolded unit stays pinned" logic upstream of this effect).
    if (unit && selection.unfold && isFolded(unit, declFolds.get(unit.key))) {
      setDeclFolds((prev) => {
        const next = new Map(prev);
        next.set(unit.key, { folded: false, against: unit.collapsed });
        return next;
      });
      return;
    }

    // docs/design.md §20 "検索" 段階 2a "b4": a search landing on a specific
    // INLINE comment thread (`SearchBar.tsx`'s `landOn` builds a
    // `{kind: 'thread', threadId, commentId}` anchor for a 'comment' search
    // match — the ONLY producer of this anchor kind). Entirely SELF-CONTAINED
    // — its own final scroll+align — rather than feeding into the
    // `'row'`/`'peek'` resolution below: a thread not placed INLINE here at
    // all (tail-placed, or `useThreads` hasn't loaded yet) must fall through
    // to NOTHING — never to the ordinary declaration-first-line landing
    // further down, which would land on the covering declaration's own
    // anchor row instead of (once `FileDiffSection.tsx`'s own tail-landing
    // effect gets its turn) the actual thread. `rowOfInlineThread` resolves
    // the row FRESH from THIS render's own `placedThreads` — never a row
    // index recorded at search time — so it can never disagree with what
    // `insertComments` actually rendered.
    //
    // No gap/decl/card unfolding here (2026-09-25 review, #131 — this used
    // to unfold whichever of those was hiding the thread, then re-run):
    // docs/design.md §20 "検索" "範囲" now skips a comment behind any of
    // those (`lib/useSearch.ts`'s own `filterNavigable`) rather than opening
    // it, so a `'thread'` anchor is only ever built for a comment that's
    // already displayed — `commentIndex` below is simply expected to find
    // it; if it doesn't (a transient render this effect hasn't caught up
    // with yet), this just waits for the run that does, same as any other
    // "not mounted yet" case elsewhere in this effect.
    if (selection.anchor?.kind === 'thread') {
      const threadRow = rowOfInlineThread(placedThreads.inline, selection.anchor.threadId);
      if (threadRow === null) return; // Not inline here — FileDiffSection.tsx's own tail effect (or a later run, once threads load) handles it.
      const { threadId, commentId } = selection.anchor;
      // #93: one `{ type: 'comments' }` item now holds BOTH sides' threads
      // for the row, so this only needs the row's single item — no longer
      // a per-thread item to pick out of several on the same row —, and
      // then checks `threadId` against whichever of `left`/`right` it lives
      // in (the anchor's own side isn't carried on `selection.anchor`
      // itself, so this can't just index straight into one side).
      const commentIndex = displayItems.findIndex(
        (item): item is Extract<DisplayItem, { type: 'comments' }> =>
          item.type === 'comments' &&
          item.index === threadRow &&
          (item.left.some((t) => t.id === threadId) || item.right.some((t) => t.id === threadId)),
      );
      if (commentIndex < 0) return; // Not displayed yet — a later run (once it is) finishes this.
      // The headroom rule a `'peek'` landing had until Issue #1456 (#149 e3,
      // Issue #250; docs/design.md §20 "検索" "着地"). A thread card has no
      // sticky heading of its own, so the strip still shows over it (a
      // `comments` item reads as the row above it): the card hangs below its row, so even
      // when that row is the unit's anchor row, landing the card under the
      // header pushes the row off-screen and the strip would cover the card.
      // Judged by the strip's own `unitAtRow`, not `selection.decl`'s `unit`.
      const clearance = cardLandingNeedsStrip(decls, threadRow)
        ? headerHeight + STRIP_HEIGHT_PX
        : headerHeight;
      const threadOffset = virtualizer.getOffsetForIndex(commentIndex, 'start');
      if (!threadOffset) return;
      virtualizer.scrollToOffset(Math.max(0, threadOffset[0] - clearance), { align: 'start' });
      markLanded(selection.nonce);
      return alignLanding(
        scrollElRef,
        () => findCommentEl(anchorRef.current, commentId),
        clearance,
      );
    }

    // docs/design.md §20 "検索" 段階 2b "着地": a search landing on one LINE
    // inside an OPEN peek card (`SearchBar.tsx`'s `landOn` builds a
    // `{kind: 'peekLine', rowIndex, depth, localIndex}` anchor for a 'peek'
    // search match — the ONLY producer of this anchor kind). Entirely
    // SELF-CONTAINED, same reasoning as the `'thread'` branch just above: a
    // chain that's since closed (no `{ type: 'peek' }` item left for
    // `rowIndex` at all) must fall through to NOTHING, never the
    // declaration-first-line fallback below — `lib/useSearch.ts`'s own
    // `filterNavigable` only ever keeps this anchor "current" while the
    // origin row is displayed, and rebuilds the whole search column the
    // instant `peeksByPath` itself changes (any open/close, at any depth, of
    // any chain), so a mismatch here just means this render hasn't caught up
    // with a just-closed chain yet — the very next one (once `peeks`/
    // `displayItems` catch up too) either finds it again or reattaches
    // elsewhere via `lib/search.ts`'s `reattachCurrent` (r8).
    //
    // `depth`/`localIndex` are resolved purely through the DOM
    // (`lib/peekBody.ts`'s `peekLineSelector`, over `PeekPanel.tsx`'s own
    // `data-depth`/`data-peek-body`/`data-peek-line-row`) rather than any
    // row-display-index math — a peek's body isn't virtualized at all
    // (`PeekPanel.tsx`'s own module doc), so there's no display-item index to
    // look up the way `'row'`/`'thread'` need.
    //
    // Clearance: `headerHeight` plus the measured height of that card's heading (Issue #1456, docs/design.md
    // §10 "ピークのヘッダーの追従"): the heading sticks right under the file header and would cover the
    // line just landed on, with or without a covering declaration. The strip is hidden while a peek is at the top
    // (`lib/stickyStrip.ts`), so no `STRIP_HEIGHT_PX`.
    if (selection.anchor?.kind === 'peekLine') {
      const { rowIndex, depth, localIndex, side: peekLineSide } = selection.anchor;
      const peekIndex = peekDisplayIndexByRow.get(rowIndex);
      if (peekIndex === undefined) return; // Chain not open/displayed here (yet, or not anymore).
      const peekOffset = virtualizer.getOffsetForIndex(peekIndex, 'start');
      if (!peekOffset) return;
      // The card's own heading (measured), stuck under the file header; not the strip (hidden while a peek is
      // at the top, Issue #1456).
      const peekLineClearance = () => headerHeight + peekHeaderHeightOf(rowIndex, depth);
      virtualizer.scrollToOffset(Math.max(0, peekOffset[0] - peekLineClearance()), { align: 'start' });
      markLanded(selection.nonce);
      return alignLanding(
        scrollElRef,
        () =>
          // Issue #229 (re-review y1): a LEFT match goes to the body row's
          // Unified `-` line when it has one (`data-peek-line-base`).
          (peekLineSide === 'left'
            ? anchorRef.current?.querySelector<HTMLElement>(peekLineBaseSelector(rowIndex, depth, localIndex))
            : null) ??
          anchorRef.current?.querySelector<HTMLElement>(peekLineSelector(rowIndex, depth, localIndex)) ??
          null,
        peekLineClearance,
      );
    }

    // M3 段階 4 (docs/design.md §11, "戻り先は行"): `selection.anchor` —
    // set only by `[`/`]` returning to a
    // Ctrl+Shift+click/peek "Go" origin (`lib/history.ts`'s `ScrollAnchor`)
    // — takes priority over the declaration-first-line landing below: a
    // `'peek'` anchor targets that origin row's `{ type: 'peek' }` display
    // item (degrading to `'row'`, the plain origin row, if that chain has
    // since been closed); either kind degrades further, to the ordinary
    // declaration-first-line logic just below, if the row itself has no
    // display item right now either (inside a gap, inside a fold, or the
    // diff has simply changed since — `rowIndex >= rows.length`).
    let targetIndex: number | undefined;
    let usedAnchor = false;
    // Set only once an anchor of kind `'peek'` actually resolves to a live
    // `{ type: 'peek' }` display item below — a degraded-to-`'row'` peek
    // anchor (chain since closed) leaves this `null`, and so flashes the
    // ROW's unit instead, same as a plain `'row'` anchor (see `flash`'s own
    // doc above).
    let flashPeekRow: number | null = null;
    // Set once the anchor resolves to a plain ROW display item — a genuine
    // `'row'` anchor, or a `'peek'` one that degraded to its origin row
    // (chain since closed) — for docs/design.md §11's "着地" below: `null`
    // for a `'peek'` anchor that resolved to
    // an actual `{ type: 'peek' }` item instead (`flashPeekRow` above), or
    // for no anchor at all (the declaration-first-line fallback further
    // down, which already lands ON the anchor row and so never needs this).
    let rowAnchorRowIndex: number | null = null;
    if (selection.anchor) {
      if (selection.anchor.kind === 'peek') {
        targetIndex = peekDisplayIndexByRow.get(selection.anchor.rowIndex);
        if (targetIndex !== undefined) flashPeekRow = selection.anchor.rowIndex;
      }
      // Explicitly `'row'` here (not just "not
      // `'peek'`") — `selection.anchor` can also be a `'renderedRow'`
      // (`lib/history.ts`'s `ScrollAnchor`), a RENDERED-mode search
      // landing's own row-space, meaningless against THIS view's raw
      // `rowDisplayIndex` (a `FileDiff.rows` index). Left unresolved here on
      // purpose — the declaration-first-line fallback below (reached via
      // `targetIndex === undefined`) is what a `'renderedRow'` anchor
      // degrades to when it's this component, not `RenderedDiff`, that's
      // mounted (a raw/rendered toggle after a rendered search landing,
      // e.g.) — never a wrong-row jump.
      if (targetIndex === undefined && selection.anchor.kind === 'row') {
        // Issue #229 (docs/design.md §2 "Unified 表示" "行 → 表示位置の索引"):
        // a search landing on a LEFT match goes to the row's `-` line
        // (`baseRowDisplayIndex`, empty in Split); every other row
        // landing — definition jumps, `[`/`]`, history — to its head line.
        targetIndex =
          (selection.anchor.side === 'left' ? baseRowDisplayIndex.get(selection.anchor.rowIndex) : undefined) ??
          rowDisplayIndex.get(selection.anchor.rowIndex);
        if (targetIndex !== undefined) rowAnchorRowIndex = selection.anchor.rowIndex;
      }
      usedAnchor = targetIndex !== undefined;
    }

    // Every unit that can actually be `selection.decl` here with
    // `scroll: true` (and no anchor, or an anchor that didn't resolve) is
    // either folded (has a `folded` display item) or an expanded CHANGED
    // unit — for Go, whose anchor is always pinned to its own `row` item
    // (see `pinnedRows`'s doc). NOT for Markdown, though: a changed
    // section's anchor is deliberately never pinned there (same doc), so it
    // can land inside an un-expanded hunk gap the same way an UNCHANGED
    // Go unit's anchor already could — handled by the `targetIndex ===
    // undefined` branch just below, same "find the gap, expand it, let the
    // re-run finish" pattern the M3 段階 4 peek-request effect above already
    // uses for its own call-site row. The tree doesn't list unchanged
    // declarations, `n`/`p` skip them, and the sticky strip's own ▾ folds a
    // unit before selecting it (see `FileDiffSection.tsx`'s
    // `onFoldSticky`), so an UNCHANGED unit (Go or Markdown) never reaches
    // this branch with `scroll: true` at all — only a Markdown CHANGED one
    // does; `selection.unfold` landing on a FOLDED unit is the branch above
    // this one instead, which already returned before reaching here.
    if (targetIndex === undefined) {
      // A `'row'` anchor whose row isn't a `{ type: 'row' }` display item
      // right now: `[`/`]` returning to a Ctrl+Shift+click's own origin
      // (`lib/history.ts`'s `ScrollAnchor`) — the ONLY other producer of a
      // `'row'` anchor besides a search landing (`SearchBar.tsx`'s `landOn`,
      // which since a 2026-09-25 review (#131) always passes `unfold: false`
      // — docs/design.md §20 "検索" "範囲" skips anything not currently
      // displayed rather than opening it, so a search `'row'` anchor is only
      // ever built for a row `useSearch`'s own `filterNavigable` already
      // confirmed is on screen). So this block — reveal exactly THAT row,
      // regardless of whether a covering declaration (`unit`) was found for
      // the SELECTION, and regardless of whether this file even has
      // declarations (`decls` may be `null`): (1) if a declaration covers the row and is folded, unfold it (`declFolds`,
      // the same temporary-look mechanism a ▾ click uses); (2) otherwise,
      // find the hunk gap (raw, or for Markdown a `splitMarkdownGaps` piece —
      // both are plain `{ type: 'gap' }` items in `baseDisplayItems`) the row
      // is swallowed by and expand it; (3) otherwise fall through to the
      // declaration-first-line landing below (only reachable when there IS a
      // `unit`) — only ever has anything left to DO for `[`/`]`'s own
      // `unfold: true` now; gated on `selection.unfold` so a search `'row'`
      // anchor (always `unfold: false`) never re-opens what `filterNavigable`
      // already decided to skip.
      if (selection.unfold && selection.anchor?.kind === 'row') {
        const rowIndex = selection.anchor.rowIndex;
        const rowUnit = decls ? unitAtRow(decls, rowIndex) : null;
        if (rowUnit && isFolded(rowUnit, declFolds.get(rowUnit.key))) {
          setDeclFolds((prev) => {
            const next = new Map(prev);
            next.set(rowUnit.key, { folded: false, against: rowUnit.collapsed });
            return next;
          });
          return;
        }
        const rowGap = sinceViewedDisplayItems.find(
          (item): item is Extract<DisplayItem, { type: 'gap' }> =>
            item.type === 'gap' && rowIndex >= item.start && rowIndex < item.end,
        );
        // Issue #1200: a since-viewed gap's span can hold a base-only row,
        // which opening the gap would not show — land on the heading instead.
        if (rowGap && (!rowGap.hiddenRows || rowGap.hiddenRows.includes(rowIndex))) {
          setExpanded((prev) => expandGap(prev, { start: rowGap.start, end: rowGap.end }, 'all'));
          return;
        }
      }
      if (!unit) {
        // Genuinely nowhere left to land — the row isn't hidden by
        // anything this component knows how to open (already visible but
        // simply not mounted/measured yet, or the diff changed since); the
        // next run of this effect (retriggered by whatever eventually DOES
        // mount it) finishes the job via the `targetIndex === undefined`
        // return just below instead.
        return;
      }
      if (isFolded(unit, declFolds.get(unit.key))) {
        targetIndex = foldedDisplayIndexByKey.get(unit.key);
      } else {
        const anchor = anchorRow(unit);
        // Issue #229: the declaration lands where it starts — see
        // `firstRowDisplayIndex` (same as `rowDisplayIndex` in Split).
        targetIndex = anchor !== null ? firstRowDisplayIndex.get(anchor) : undefined;
        if (targetIndex === undefined && anchor !== null) {
          // M4 "Markdown" k3b: the anchor isn't a `{ type: 'row' }` item
          // right now — it's inside a hunk gap. `splitMarkdownGaps` always
          // makes a heading row the START of its own gap PIECE, so the
          // piece `baseDisplayItems` finds it in here is exactly the one
          // to expand (no need to hunt for some larger pre-split range).
          const gap = sinceViewedDisplayItems.find(
            (item): item is Extract<DisplayItem, { type: 'gap' }> =>
              item.type === 'gap' && anchor >= item.start && anchor < item.end,
          );
          if (gap) {
            setExpanded((prev) => expandGap(prev, { start: gap.start, end: gap.end }, 'all'));
            return;
          }
        }
      }
    }
    if (targetIndex === undefined) return; // Not mounted/known yet — the next run finishes it.
    const finalTargetIndex = targetIndex; // Narrowed to `number`, and won't change again — safe to close over below.

    // M3 段階 4 (docs/design.md §11, "着地"): a
    // `rowAnchorRowIndex` landing (see its own doc above) that ISN'T its
    // own unit's anchor row needs `STRIP_HEIGHT_PX` of extra clearance —
    // that row is, by construction, mid-declaration, so its unit's own
    // anchor row is off-screen right after landing here, which is exactly
    // what makes `FileHeader`'s sticky "current declaration" strip show
    // and cover the row `[`/`]` just returned to. Landing ON the anchor row
    // itself (the strip's own trigger condition doesn't hold there) or via
    // any other path (the declaration-first-line
    // fallback, which already targets the anchor row) keeps the plain
    // `headerHeight` — as does a row anchor with NO covering unit at all
    // (`unit` undefined): there's no unit for it to BE the anchor row of,
    // so `unitAnchorRow` stays `null` and the comparison below still comes
    // out "needs the strip's headroom", which is the safer default for a
    // row this effect knows nothing else about.
    //
    // Compared by display ITEM, not row number (Issue #229 re-review x1): in
    // Unified a modified anchor row is two items, and the anchor is drawn on
    // its FIRST (`firstRowDisplayIndex`, its `-` line) — landing on its `+`
    // line leaves that above the header, so the strip shows and needs the
    // same headroom. In Split each row is one item and the two maps agree,
    // so this is exactly the old row-number comparison.
    const unitAnchorRow = unit ? anchorRow(unit) : null;
    const unitAnchorDisplayIndex = unitAnchorRow !== null ? firstRowDisplayIndex.get(unitAnchorRow) : undefined;
    // A `'peek'` landing (`flashPeekRow`) puts the card's TOP right under the header and takes no headroom
    // (Issue #1456): the card's own heading is in view there, and the strip hides while a peek is at the top.
    // (Before, the strip counted the peek as its origin row and covered the card's first lines, #149 e3.)
    const clearance =
      rowAnchorRowIndex !== null && finalTargetIndex !== unitAnchorDisplayIndex ? headerHeight + STRIP_HEIGHT_PX : headerHeight;

    const offset = virtualizer.getOffsetForIndex(finalTargetIndex, 'start');
    if (!offset) return;
    virtualizer.scrollToOffset(Math.max(0, offset[0] - clearance), { align: 'start' });
    markLanded(selection.nonce);
    // Same `selection.unfold`-only gate as the `segments: []` branch above
    // — a `'peek'` anchor that actually resolved (`flashPeekRow`) flashes
    // that chain's header instead of any row. Neither a peek target nor a
    // unit (a row anchor with no covering declaration at all — see this
    // effect's own top guard) simply doesn't flash: there's nothing
    // meaningful to flash as a "unit" there, so fabricating one isn't
    // worth it for what's already a rare edge case. `selection.flash`
    // (docs/design.md §20 "検索"): `false` for a search
    // landing — see `Selection.flash`'s own doc (`store.ts`).
    if (selection.unfold && selection.flash) {
      if (flashPeekRow !== null) {
        setFlash({ nonce: selection.nonce, target: { kind: 'peek', row: flashPeekRow } });
      } else if (unit) {
        setFlash({ nonce: selection.nonce, target: { kind: 'unit', key: unit.key } });
      }
    }
    // The offset above is computed from `displayItems`' CURRENT sizes,
    // which for any row not yet mounted/measured are still `estimateSize`'s
    // guess (see this file's module doc comment on `ROW_HEIGHT`) — a row
    // ABOVE the target that turns out taller/shorter than guessed, once it
    // mounts and its `ResizeObserver` fires, shifts the target's real
    // position out from under this offset. `alignUnderHeader` re-checks the
    // target's ACTUAL rendered position over the next few animation frames
    // and nudges `scrollTop` directly to correct any drift, landing it
    // exactly under the sticky header rather than "close enough" — the same
    // correction applies whether this run came from a FileTree click, `n`/
    // `p`, or the sticky strip's fold+rescroll (`FileDiffSection.tsx`'s
    // `onFoldSticky`), since all three land here through the same
    // `selection` change. `usedAnchor` picks the getter: an anchor's target
    // (a plain row, or a peek item) carries no stable DOM id, only its
    // `data-index` — found scoped to THIS file's own grid (`anchorRef`,
    // never a bare `document.querySelector`, which could match another
    // mounted file's row at the same display index); the declaration
    // fallback keeps using its own `declDomId` (`usedAnchor` false only
    // ever happens with `unit` defined — see the `targetIndex === undefined`
    // branch above, which returns otherwise). `clearance`, not
    // `headerHeight` — same value the initial `scrollToOffset` above
    // targeted, so the watch doesn't spend its 300ms undoing the strip's
    // own headroom.
    return alignLanding(
      scrollElRef,
      usedAnchor
        ? () => anchorRef.current?.querySelector(`[data-index="${finalTargetIndex}"]`) ?? null
        : () => (unit ? document.getElementById(declDomId(path, unit.key)) : null),
      clearance,
    );
    // `virtualizer`/`scrollElRef` included for `react-hooks/exhaustive-deps`
    // even though both are stable handles in practice (same as
    // `scrollElRef` already is in the `scrollMargin` layout effect above) —
    // harmless to list: re-running this effect on an unchanged reference is
    // a no-op past the `landedNonce`/`selection.path !== path` guards
    // at its top.
  }, [
    alignLanding,
    selection,
    path,
    peekRequest,
    declsByKey,
    declFolds,
    setDeclFolds,
    setExpanded,
    rowDisplayIndex,
    firstRowDisplayIndex,
    baseRowDisplayIndex,
    foldedDisplayIndexByKey,
    peekDisplayIndexByRow,
    // M4 "Markdown" k3b: the gap-expand fallback above reads this to find
    // (and expand) the piece a Markdown anchor is currently hidden inside —
    // same reasoning as the M3 段階 4 peek-request effect already listing it.
    // (Issue #1200: `sinceViewedDisplayItems`, which also holds a since-viewed
    // range's own gaps.)
    sinceViewedDisplayItems,
    // The `'row'`-anchor landing fallback above (search, and `[`/`]` back
    // to a Ctrl+Shift+click origin) looks up the row's covering unit itself
    // (`unitAtRow(decls, rowIndex)`) — same `decls` prop `declsByKey` is
    // built from, but read directly here since that fallback needs the
    // covering unit for an arbitrary ROW, not by key.
    decls,
    virtualizer,
    scrollElRef,
    headerHeight,
    peekHeaderHeightOf,
    markLanded,
    // 段階 2a "b4": the 'thread' anchor branch's own row/comment-item lookup.
    placedThreads,
    displayItems,
  ]);

  // `.grid` normally rounds its own bottom corners to match `.section`'s
  // (see SplitDiff.module.css's own comment on why each element that might
  // end up as the card's actual visual bottom has to round itself, rather
  // than relying on a clipping ancestor) — but when there ARE trailing
  // `segments: []` `FoldedRow`s below it (rare: only an otherwise-empty
  // file's header, per #166 — never a `deleted`/renamed-away declaration
  // any more), `.grid` ISN'T the bottom anymore, so
  // it must render square there instead, and whichever trailing row ends
  // up last takes over the rounding job.
  const gridIsLast = emptySegmentUnits.length === 0;

  // Whether the LAST item in `displayItems` (not necessarily currently
  // virtualized/rendered — this only needs the data, not a mounted DOM
  // node) is a `folded` row — when there ARE trailing `segments: []`
  // `FoldedRow`s below the grid, this decides whether the FIRST trailing
  // one needs its own top border suppressed: `.foldRow + .foldRow` (CSS)
  // only merges the border between two ADJACENT DOM siblings, and a
  // virtualized folded row (inside `.grid`) and a trailing one (`.grid`'s
  // own sibling) never are siblings, so without this both would draw their
  // own dashed line at that seam — a visibly doubled one.
  const lastVirtualizedItemIsFolded =
    displayItems.length > 0 && displayItems[displayItems.length - 1].type === 'folded';

  return (
    <>
      <div
        ref={anchorRef}
        data-diff-grid
        data-range-drag={drag ? '' : undefined}
        className={styles.grid}
        style={{ height: sleeping ? dormantHeight : virtualizer.getTotalSize(), ...(gridIsLast ? undefined : { borderRadius: 0 }) }}
        // M3 stage 3: a catch-all for the pointer leaving the WHOLE grid
        // without crossing any cell's own edge (e.g. straight out the
        // bottom, past the last row). The actual per-move work — clearing
        // the target the moment the pointer leaves a cell that had one —
        // is `Row`'s own `onIdentifierLeave` now, attached to each right-
        // hand text cell alongside `onIdentifierHover`: that also covers
        // the pointer moving from a row into a peek card rendered right
        // after it, which sits INSIDE this grid and so never reaches this
        // handler at all; see `lib/useHoverIdentifier.ts`'s own doc on
        // `onLeave` for why both levels are attached.
        onMouseLeave={lspServed ? () => hoverPointer.onLeave() : undefined}
      >
        {virtualizer.getVirtualItems().map((item) => {
          const displayItem = displayItems[item.index];
          // No explicit `height` for a `row` item — with wrapping, its
          // height must come from its own content (so text can actually
          // grow the box), not be forced to the virtualizer's estimate.
          // The `measureRef`'d element's real rendered height is what
          // `virtualizer.measureElement`'s internal `ResizeObserver` then
          // reports back for `item.start` further down to use. A `gap`/
          // `folded` item is fixed-height by construction (see `GapRow`/
          // `FoldedRow`), so this is simply exact for those, not just an
          // initial guess.
          //
          // Reused by identity (see `rowStyleFor`) so `Row`'s `memo`
          // actually holds: this component re-renders on every scroll
          // frame, and a fresh style object per item per frame would make
          // every mounted row re-render every frame regardless of memo.
          const commonStyle = rowStyleFor(item.key, item.start - scrollMargin);

          if (displayItem.type === 'gap') {
            // M4 "Markdown" k3b: `displayItem.headingRow`, when set, names
            // the row `splitMarkdownGaps` split this piece at — the entry
            // comes straight from `anchorByRow` (already built for every
            // non-folded, non-hidden unit's own anchor row) since a heading
            // that ever lands inside a `gap` is, by construction, neither
            // (see that function's own doc). The label text is the row's
            // OWN source text (marker included, e.g. "## Options"), not
            // `declLabel`/`entry.name` (the heading's rendered text only,
            // no `#`s) — right side preferred, same "current wins" reading
            // as everywhere else in this file, falling back to left for a
            // DELETED section's heading.
            const headingEntry = displayItem.headingRow !== undefined ? anchorByRow.get(displayItem.headingRow) : undefined;
            const headingText =
              displayItem.headingRow !== undefined
                ? (rows[displayItem.headingRow].right?.text ?? rows[displayItem.headingRow].left?.text ?? '')
                : undefined;
            return (
              <GapRow
                key={item.key}
                gap={displayItem}
                anchorCount={displayItem.anchorCount}
                hiddenLines={displayItem.hiddenLines}
                heading={
                  headingEntry
                    ? { entry: headingEntry, text: headingText ?? '', onToggleViewed: (viewed) => onToggleDeclViewed(headingEntry.key, viewed) }
                    : undefined
                }
                outlinePath={yamlPathOfRow?.(displayItem.end) || declNameOfGap(displayItem)}
                columns={columns}
                onExpand={onExpand}
                // Unlike a `row` item, a gap is never `measureRef`'d, so
                // nothing ever corrects a mismatch between its actual
                // rendered height and the virtualizer's `estimateSize` —
                // it must be pinned to exactly `ROW_HEIGHT` here instead.
                style={{ ...commonStyle, height: ROW_HEIGHT }}
                matchCount={
                  !search.open
                    ? 0
                    : displayItem.hiddenRows
                      ? // Issue #1200: a since-viewed gap counts only what opening it shows.
                        (sinceViewedGapMatchCounts.get(item.index) ?? 0)
                      : search.countInRowRange(path, displayItem.start, displayItem.end)
                }
                rangeLine={rangeLines?.get(item.index) ?? null}
              />
            );
          }

          if (displayItem.type === 'folded') {
            const entry = declsByKey.get(displayItem.key);
            if (!entry) return null; // Can't happen: every folded range came from `decls` above.
            // Only the FIRST segment of a multi-segment unit (rare — a
            // moved declaration) owns the DOM id — see `FoldedRow`'s
            // `hasDomId` doc.
            const hasDomId = foldedDisplayIndexByKey.get(displayItem.key) === item.index;
            return (
              <FoldedRow
                key={item.key}
                entry={entry}
                path={path}
                hiddenLines={displayItem.end - displayItem.start}
                hasDomId={hasDomId}
                label={entry.kind === 'section' ? (rows[displayItem.start].right?.text ?? rows[displayItem.start].left?.text) : undefined}
                onToggle={() => onToggleFold(entry)}
                onToggleViewed={(viewed) => onToggleDeclViewed(entry.key, viewed)}
                style={{ ...commonStyle, height: FOLD_ROW_HEIGHT }}
                matchCount={search.open ? search.countInRowRange(path, displayItem.start, displayItem.end) : 0}
                rowStart={displayItem.start}
                sinceViewed={sinceViewedToggleFor(entry)}
              />
            );
          }

          if (displayItem.type === 'peek') {
            const chain = peeks.get(displayItem.row);
            if (!chain) return null; // Dropped by a stale render — the effect above will clear `peeks` shortly.
            const row = displayItem.row;
            return (
              <div
                key={item.key}
                ref={virtualizer.measureElement}
                data-index={item.index}
                // #101: lets `findChainRootRow` (above) find THIS chain's
                // own wrapper by the row it's attached to, so it can read
                // `previousElementSibling` (that row's own DOM node); also
                // what the close alignment's selectors
                // (`lib/peekBody.ts`) start from.
                data-peek-row={row}
                style={peekItemStyleFor(item.key, item.start - scrollMargin)}
              >
                <PeekStack
                  sessionId={sessionId}
                  chain={chain}
                  theme={theme}
                  onOpenNested={(depth, localIndex, decl) => onOpenNested(row, depth, localIndex, decl)}
                  onCloseAt={(depth, side) => onCloseAt(row, depth, side)}
                  // #101: the non-aligning sibling of `onCloseAt` above —
                  // for `PeekPanel`'s own refetch-reset effect (its own
                  // doc), not a reader-initiated close. See
                  // `applyCloseAt`'s own doc, near `peeks`'s declaration.
                  applyCloseAt={(depth) => applyCloseAt(row, depth)}
                  onReturnTo={(depth) => onReturnTo(row, depth)}
                  onExpandWindow={(depth, side, amount) => onExpandWindow(row, depth, side, amount)}
                  onBodyChanged={(depth) => onBodyChanged(row, depth)}
                  // M3 段階 4 (docs/design.md §11, "戻り先は行"): a "Go" or
                  // in-body Ctrl+Shift+click anywhere in this chain jumps
                  // FROM the chain's own root row, in THIS (host) file's
                  // diff — regardless of how deep the click happened,
                  // since a `{ type: 'peek' }` display item exists only at
                  // the chain's origin row, never per nested depth.
                  hostPath={path}
                  originRow={row}
                  originDeclKey={(decls ? unitAtRow(decls, row) : null)?.key ?? null}
                  // #101: starts (or restarts) the self-contained watch
                  // that keeps THIS chain's root row fixed on screen across
                  // whatever a Viewed tick at any depth does — see
                  // `beginTickAnchorWatch`'s own doc above.
                  onBeforeViewedToggle={() => beginTickAnchorWatch(row)}
                  comments={peekComments}
                  // M3 段階 4 (docs/design.md §11, "着地点を光らせる"):
                  // only THIS chain's root row — the one an anchor of kind
                  // `'peek'` actually landed on — flashes its header; every
                  // other open chain's `PeekStack` sees `flashPeekTarget`
                  // too but its own `row` won't match.
                  flash={flashPeekTarget?.row === row ? flashPeekTarget.phase : undefined}
                />
              </div>
            );
          }

          // M4 段階 4b (docs/design.md §16 "スレッド" "表示項目"): one row's
          // whole comment/editor bundle, BOTH sides in a single `.half` grid
          // row (#93 — replaces the pre-#93 shape, where each thread and a
          // NEW draft's editor were each their own separate full-width
          // `.half`, so the same row's left/right cards could drift out of
          // vertical sync since nothing tied their two `.half`s to the same
          // height). The outer wrapper's own `grid-template-columns`
          // mirrors the row's `columns` (not a plain 1fr/1fr) so the seam
          // lines up with the row above it, gutter included
          // (`commentHalfSpan`'s own doc). `renderBundle` places one side's
          // stack — its threads (each still wrapped in `.inlineLeft`/
          // `.inlineRight` for its margin, same as before #93) then, if
          // this row's editor belongs to this side, the `CommentEditor` —
          // inside `commentStyles.bundle`, which CSS pins to `grid-row: 1`
          // with `align-self: start` so the two sides' bundles share the
          // same top edge and neither stretches to match a taller other
          // side (`Comment.module.css`'s own doc). A side with nothing to
          // show (no threads, and not the editor's side) renders nothing at
          // all — `null`, not an empty bundle div.
          if (displayItem.type === 'comments') {
            const editor = displayItem.editor;
            // Issue #229 (docs/design.md §2 "Unified 表示" "スレッドと「+」"):
            // one column — no `.half`/`commentHalfSpan` split, no #93 top
            // alignment to keep. LEFT cards (and a LEFT draft) first, then
            // RIGHT; under a context/whitespace row's one line, whose side
            // the line can't tell, `unifiedSideMarks` chips them (LEFT
            // `base` always, RIGHT `head` only next to a LEFT card). Under a
            // `-`/`+` line (`unifyDisplayItems` has already split a modified
            // row's item into its two `part`s) the line tells the side.
            if (unified) {
              const marks = commentsSideMarks(rows[displayItem.index]?.kind, displayItem);
              const renderSide = (side: DiffSide, threads: LineThread[]) => {
                const mark = side === 'left' ? marks.left : marks.right;
                const cardClass = side === 'left' ? commentStyles.inlineLeft : commentStyles.inlineRight;
                const suggestions = (side === 'left' ? displayItem.leftSuggestions : displayItem.rightSuggestions) ?? [];
                const questions = (side === 'left' ? displayItem.leftQuestions : displayItem.rightQuestions) ?? [];
                const sideNotes = (side === 'left' ? displayItem.leftNotes : displayItem.rightNotes) ?? [];
                const annotations = side === 'right' ? (displayItem.annotations ?? []) : [];
                const annotationKeyList = annotationKeys(annotations);
                const newDraft = hideComments || notesAllowed
                  ? undefined
                  : { path, anchor: cardTabAnchor(threads, questions), commentTab, modes: commentModes };
                // Issue #1007: with the tabs drawn, this side's new draft is edited inside them.
                const editorHere = editor?.side === side;
                const editorInTabs = editorHere && newDraft !== undefined && cardTabsShown(threads.length, questions.length, newDraft);
                return (
                  <>
                    <SideCards
                      sessionId={sessionId}
                      tabKey={cardTabKey(path, side, rows[displayItem.index]?.[side]?.number ?? 0)}
                      threads={threads}
                      questions={questions}
                      headMatches={headMatches}
                      rows={rows}
                      cardClass={cardClass}
                      sideMark={mark}
                      newDraft={newDraft}
                      editor={
                        editorInTabs ? (
                          <CommentEditor sessionId={sessionId} position={editorPosition} side={side} placement="inline" rows={rows} showRangeHint sideMark={mark} modes={commentModes} bare />
                        ) : undefined
                      }
                      post={commentTab ? { enabled: commentModes.comment, held: commentsHeld } : undefined}
                    />
                    {suggestions.map((suggestion) => (
                      <div key={`suggestion-${suggestion.id}`} className={cardClass}>
                        <SuggestionCard
                          sessionId={sessionId}
                          suggestion={suggestion}
                          canAccept={isPullRequest}
                          sideMark={mark}
                        />
                      </div>
                    ))}
                    {sideNotes.map((note) => (
                      <div key={`note-${note.id}`} className={cardClass}>
                        <NoteCard sessionId={sessionId} note={note} sideMark={mark} />
                      </div>
                    ))}
                    {annotations.map((annotation, i) => (
                      <div key={`annotation-${annotationKeyList[i]}`} className={cardClass}>
                        <AnnotationCard annotation={annotation} sideMark={mark} />
                      </div>
                    ))}
                    {editorHere && !editorInTabs && (
                      <CommentEditor
                        sessionId={sessionId}
                        position={editorPosition}
                        side={side}
                        placement="inline"
                        rows={rows}
                        showRangeHint
                        sideMark={mark}
                        modes={commentModes}
                      />
                    )}
                  </>
                );
              };
              return (
                <div key={item.key} ref={virtualizer.measureElement} data-index={item.index} style={commonStyle}>
                  <div className={commentStyles.unified}>
                    {renderSide('left', displayItem.left)}
                    {renderSide('right', displayItem.right)}
                  </div>
                </div>
              );
            }
            const renderBundle = (side: DiffSide, threads: LineThread[]) => {
              const suggestions = (side === 'left' ? displayItem.leftSuggestions : displayItem.rightSuggestions) ?? [];
              const questions = (side === 'left' ? displayItem.leftQuestions : displayItem.rightQuestions) ?? [];
              const sideNotes = (side === 'left' ? displayItem.leftNotes : displayItem.rightNotes) ?? [];
              const annotations = side === 'right' ? (displayItem.annotations ?? []) : [];
              const annotationKeyList = annotationKeys(annotations);
              if (
                threads.length === 0 &&
                suggestions.length === 0 &&
                questions.length === 0 &&
                sideNotes.length === 0 &&
                annotations.length === 0 &&
                editor?.side !== side
              ) {
                return null;
              }
              const cardClass = side === 'left' ? commentStyles.inlineLeft : commentStyles.inlineRight;
              const newDraft = hideComments || notesAllowed
                ? undefined
                : { path, anchor: cardTabAnchor(threads, questions), commentTab, modes: commentModes };
              // Issue #1007: with the tabs drawn, this side's new draft is edited inside them.
              const editorHere = editor?.side === side;
              const editorInTabs = editorHere && newDraft !== undefined && cardTabsShown(threads.length, questions.length, newDraft);
              return (
                <div className={commentStyles.bundle} style={{ gridColumn: commentHalfSpan(side, showSigns) }}>
                  <SideCards
                    sessionId={sessionId}
                    tabKey={cardTabKey(path, side, rows[displayItem.index]?.[side]?.number ?? 0)}
                    threads={threads}
                    questions={questions}
                    headMatches={headMatches}
                    rows={rows}
                    cardClass={cardClass}
                    newDraft={newDraft}
                    editor={
                      editorInTabs ? (
                        <CommentEditor sessionId={sessionId} position={editorPosition} side={side} placement="inline" rows={rows} showRangeHint modes={commentModes} bare />
                      ) : undefined
                    }
                    post={commentTab ? { enabled: commentModes.comment, held: commentsHeld } : undefined}
                  />
                  {suggestions.map((suggestion) => (
                    <div key={`suggestion-${suggestion.id}`} className={cardClass}>
                      <SuggestionCard sessionId={sessionId} suggestion={suggestion} canAccept={isPullRequest} />
                    </div>
                  ))}
                  {sideNotes.map((note) => (
                    <div key={`note-${note.id}`} className={cardClass}>
                      <NoteCard sessionId={sessionId} note={note} />
                    </div>
                  ))}
                  {annotations.map((annotation, i) => (
                    <div key={`annotation-${annotationKeyList[i]}`} className={cardClass}>
                      <AnnotationCard annotation={annotation} />
                    </div>
                  ))}
                  {editorHere && !editorInTabs && (
                    <CommentEditor
                      sessionId={sessionId}
                      position={editorPosition}
                      side={side}
                      placement="inline"
                      rows={rows}
                      showRangeHint
                      modes={commentModes}
                    />
                  )}
                </div>
              );
            };
            return (
              <div key={item.key} ref={virtualizer.measureElement} data-index={item.index} style={commonStyle}>
                <div className={commentStyles.half} style={{ gridTemplateColumns: columns }}>
                  {renderBundle('left', displayItem.left)}
                  {renderBundle('right', displayItem.right)}
                </div>
              </div>
            );
          }

          // Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分"
          // "表示"): the heading `lib/sinceViewed.ts`'s `applySinceViewed`
          // inserted at this unit's own anchor position.
          if (displayItem.type === 'since-viewed-header') {
            const entry = declsByKey.get(displayItem.key);
            // Review a3: judged the same way a normal anchor `Row`'s own
            // `current`/`hovered`/`flash` are — by the unit's ANCHOR row
            // index, not anything this item itself would otherwise have no
            // row index for.
            const anchor = entry ? anchorRow(entry) : null;
            return (
              <SinceViewedHeaderRow
                key={item.key}
                item={displayItem}
                entry={entry}
                path={path}
                columns={columns}
                onToggleFold={onToggleFold}
                onToggleDeclViewed={onToggleDeclViewed}
                sinceViewedToggle={{
                  vsBase: sinceViewedVsBase.has(sinceViewedUnitKey(path, displayItem.key)),
                  onToggle: () => onToggleSinceViewedVsBase(displayItem.key),
                }}
                current={anchor !== null && currentRows.has(anchor)}
                hovered={anchor !== null && hoveredRows.has(anchor)}
                flash={anchor !== null && flashRows.has(anchor) ? (flashPhase ?? undefined) : undefined}
                onHoverRow={onHoverRow}
                unitAnchorRowIndex={anchor}
                rangeLine={rangeLines?.get(item.index) ?? null}
                style={{ ...commonStyle, height: FOLD_ROW_HEIGHT }}
              />
            );
          }

          if (displayItem.type === 'since-viewed-row') {
            const svRow = displayItem.row;
            const leftTokens = svRow.left ? sinceViewedLeftTokens.get(displayItem.key)?.get(svRow.left.number) : undefined;
            const rightTokens = svRow.right ? tokens?.right.get(svRow.right.number) : undefined;
            const svRowIndex = displayItem.rowIndex;
            const svSearchMatches =
              search.open && svRowIndex !== null ? search.matchesForRow(path, svRowIndex) : EMPTY_SEARCH_MATCHES;
            // Review a3: same unit-anchor-based judgment as the heading
            // above — covers this row uniformly whether or not it has its
            // OWN `rowIndex` (a left-only row has none).
            const svEntry = declsByKey.get(displayItem.key);
            // Issue #1510: the whole-file unit (key `""`) has no declaration anchor — each row is judged by its own
            // row index, like a plain `Row` of a file without declarations.
            const svAnchor = svEntry ? anchorRow(svEntry) : displayItem.key === '' ? svRowIndex : null;
            return (
              <SinceViewedRow
                key={item.key}
                item={displayItem}
                path={path}
                leftTokens={leftTokens}
                rightTokens={rightTokens}
                columns={columns}
                signs={showSigns}
                showWhitespace={showWhitespace}
                index={item.index}
                measureRef={virtualizer.measureElement}
                current={svAnchor !== null && currentRows.has(svAnchor)}
                onSelectRow={onSelectRow}
                onHoverRow={onHoverRow}
                hovered={svAnchor !== null && hoveredRows.has(svAnchor)}
                flash={svAnchor !== null && flashRows.has(svAnchor) ? (flashPhase ?? undefined) : undefined}
                unitAnchorRowIndex={svAnchor}
                rangeLine={rangeLines?.get(item.index) ?? null}
                onIdentifierHover={lspServed && !drag && !narrow ? onIdentifierHover : undefined}
                onIdentifierLeave={lspServed ? onIdentifierLeave : undefined}
                onIdentifierClick={lspServed ? onIdentifierClick : undefined}
                commentSides={plusAllowed && svRowIndex !== null ? commentable.get(svRowIndex) : undefined}
                plusLabel={notePlusLabel}
                onOpenComment={plusAllowed ? onOpenComment : undefined}
                rangeSide={tintSide}
                inRange={svRowIndex !== null && (tintIndices?.has(svRowIndex) ?? false)}
                onPlusPointerDown={plusAllowed ? onPlusPointerDown : undefined}
                onNumPointerDown={numSelectAllowed ? onNumPointerDown : undefined}
                keptPlusSide={endMarkSide(svRowIndex)}
                dragLine={dragLineOf(svRowIndex)}
                searchMatches={svSearchMatches}
                refMarks={hostMarks}
                style={commonStyle}
              />
            );
          }

          // Issue #229 (docs/design.md §2 "Unified 表示"): one line of a
          // `since_viewed` unit's own diff, Unified — the same wiring as the
          // `since-viewed-row` branch above; `primary` is whether
          // `rowDisplayIndex` points at THIS line for its row (see
          // `UnifiedRowProps.primary`).
          if (displayItem.type === 'since-viewed-uline') {
            const svRow = displayItem.row;
            const leftTokens = svRow.left ? sinceViewedLeftTokens.get(displayItem.key)?.get(svRow.left.number) : undefined;
            const rightTokens = svRow.right ? tokens?.right.get(svRow.right.number) : undefined;
            const svRowIndex = displayItem.rowIndex;
            const svSearchMatches =
              search.open && svRowIndex !== null ? search.matchesForRow(path, svRowIndex) : EMPTY_SEARCH_MATCHES;
            const svEntry = declsByKey.get(displayItem.key);
            // Issue #1510: the whole-file unit (key `""`) has no declaration anchor — each row is judged by its own
            // row index, like a plain `Row` of a file without declarations.
            const svAnchor = svEntry ? anchorRow(svEntry) : displayItem.key === '' ? svRowIndex : null;
            return (
              <SinceViewedUnifiedRow
                key={item.key}
                oneNumber={narrow}
                item={displayItem}
                path={path}
                primary={svRowIndex !== null && rowDisplayIndex.get(svRowIndex) === item.index}
                leftTokens={leftTokens}
                rightTokens={rightTokens}
                columns={columns}
                signs={showSigns}
                showWhitespace={showWhitespace}
                index={item.index}
                measureRef={virtualizer.measureElement}
                current={svAnchor !== null && currentRows.has(svAnchor)}
                onSelectRow={onSelectRow}
                onHoverRow={onHoverRow}
                hovered={svAnchor !== null && hoveredRows.has(svAnchor)}
                flash={svAnchor !== null && flashRows.has(svAnchor) ? (flashPhase ?? undefined) : undefined}
                unitAnchorRowIndex={svAnchor}
                rangeLine={rangeLines?.get(item.index) ?? null}
                onIdentifierHover={lspServed && !drag && !narrow ? onIdentifierHover : undefined}
                onIdentifierLeave={lspServed ? onIdentifierLeave : undefined}
                onIdentifierClick={lspServed ? onIdentifierClick : undefined}
                commentSides={plusAllowed && svRowIndex !== null ? commentable.get(svRowIndex) : undefined}
                plusLabel={notePlusLabel}
                onOpenComment={plusAllowed ? onOpenComment : undefined}
                rangeSide={tintSide}
                inRange={svRowIndex !== null && (tintIndices?.has(svRowIndex) ?? false)}
                onPlusPointerDown={plusAllowed ? onPlusPointerDown : undefined}
                onNumPointerDown={numSelectAllowed ? onNumPointerDown : undefined}
                keptPlusSide={endMarkSide(svRowIndex)}
                dragLine={dragLineOf(svRowIndex)}
                searchMatches={svSearchMatches}
                refMarks={hostMarks}
                style={commonStyle}
              />
            );
          }

          const row = rows[displayItem.index];
          const leftTokens = row.left ? tokens?.left.get(row.left.number) : undefined;
          const rightTokens = row.right ? tokens?.right.get(row.right.number) : undefined;
          const anchorUnit = anchorByRow.get(displayItem.index);
          // docs/design.md §20 "検索": `matchesForRow` returns a STABLE
          // reference (see `Row.searchMatches`'s own doc) as long as
          // `search`'s own column hasn't changed — reused as-is, not
          // copied/mapped here, so passing it doesn't itself defeat `Row`'s
          // `memo`. `search.open` gates it the same way it gates the
          // gap/fold badges above. `Row` resolves "current" itself, off the
          // store, rather than this loop looking it up per row.
          const rowSearchMatches = search.open ? search.matchesForRow(path, displayItem.index) : EMPTY_SEARCH_MATCHES;
          // Issue #229 (docs/design.md §2 "Unified 表示"): one line of a file
          // row, Unified — every prop `Row` gets below, plus its `side` and
          // whether it's the row's `primary` line (the one
          // `rowDisplayIndex` points at: the anchor's id/▾/`DeclControls`
          // and `data-row` are drawn there only, so they never repeat).
          if (displayItem.type === 'uline') {
            const primary = rowDisplayIndex.get(displayItem.index) === item.index;
            // Issue #229 review m1: the declaration's anchor (DOM id, ▾,
            // `DeclControls`) sits on the row's FIRST line, where the
            // declaration starts on screen — not on `primary`.
            const firstLine = firstRowDisplayIndex.get(displayItem.index) === item.index;
            return (
              <UnifiedRow
                key={item.key}
                oneNumber={narrow}
                row={row}
                side={displayItem.side}
                primary={primary}
                leftTokens={leftTokens}
                rightTokens={rightTokens}
                columns={columns}
                signs={showSigns}
                showWhitespace={showWhitespace}
                index={item.index}
                measureRef={virtualizer.measureElement}
                style={commonStyle}
                anchorUnit={firstLine ? anchorUnit : undefined}
                path={path}
                onToggleFold={onToggleFold}
                onToggleDeclViewed={onToggleDeclViewed}
                current={currentRows.has(displayItem.index)}
                onSelectRow={onSelectRow}
                onHoverRow={onHoverRow}
                hovered={hoveredRows.has(displayItem.index)}
                flash={flashRows.has(displayItem.index) ? (flashPhase ?? undefined) : undefined}
                rowIndex={displayItem.index}
                onIdentifierHover={lspServed && !drag && !narrow ? onIdentifierHover : undefined}
                onIdentifierLeave={lspServed ? onIdentifierLeave : undefined}
                onIdentifierClick={lspServed ? onIdentifierClick : undefined}
                commentSides={plusAllowed ? commentable.get(displayItem.index) : undefined}
                plusLabel={notePlusLabel}
                onOpenComment={plusAllowed ? onOpenComment : undefined}
                rangeSide={tintSide}
                inRange={tintIndices?.has(displayItem.index) ?? false}
                onPlusPointerDown={plusAllowed ? onPlusPointerDown : undefined}
                onNumPointerDown={numSelectAllowed ? onNumPointerDown : undefined}
                keptPlusSide={endMarkSide(displayItem.index)}
                dragLine={dragLineOf(displayItem.index)}
                searchMatches={rowSearchMatches}
                refMarks={hostMarks}
                callMarks={row.right && (row.kind === 'added' || row.kind === 'modified') ? callMarksByLine?.get(row.right.number) : undefined}
                sinceViewed={firstLine && anchorUnit ? sinceViewedToggleFor(anchorUnit) : null}
                rangeLine={rangeLines?.get(item.index) ?? null}
              />
            );
          }
          // Every other item type returned above — this binding only
          // type-checks while that stays true (Issue #229: a new
          // `UnifiedDisplayItem` member without its own branch fails here
          // instead of reaching `Row`).
          const splitRowItem: Extract<DisplayItem, { type: 'row' }> = displayItem;
          return (
            <Row
              key={item.key}
              row={row}
              leftTokens={leftTokens}
              rightTokens={rightTokens}
              columns={columns}
              signs={showSigns}
              showWhitespace={showWhitespace}
              index={item.index}
              measureRef={virtualizer.measureElement}
              style={commonStyle}
              anchorUnit={anchorUnit}
              path={path}
              onToggleFold={onToggleFold}
              onToggleDeclViewed={onToggleDeclViewed}
              current={currentRows.has(displayItem.index)}
              onSelectRow={onSelectRow}
              onHoverRow={onHoverRow}
              hovered={hoveredRows.has(displayItem.index)}
              flash={flashRows.has(displayItem.index) ? (flashPhase ?? undefined) : undefined}
              rowIndex={splitRowItem.index}
              onIdentifierHover={lspServed && !drag && !narrow ? onIdentifierHover : undefined}
              onIdentifierLeave={lspServed ? onIdentifierLeave : undefined}
              onIdentifierClick={lspServed ? onIdentifierClick : undefined}
              commentSides={plusAllowed ? commentable.get(displayItem.index) : undefined}
                plusLabel={notePlusLabel}
              onOpenComment={plusAllowed ? onOpenComment : undefined}
              rangeSide={tintSide}
              inRange={tintIndices?.has(displayItem.index) ?? false}
              onPlusPointerDown={plusAllowed ? onPlusPointerDown : undefined}
              onNumPointerDown={numSelectAllowed ? onNumPointerDown : undefined}
              keptPlusSide={endMarkSide(displayItem.index)}
              dragLine={dragLineOf(displayItem.index)}
              searchMatches={rowSearchMatches}
              refMarks={hostMarks}
              callMarks={row.right && (row.kind === 'added' || row.kind === 'modified') ? callMarksByLine?.get(row.right.number) : undefined}
              sinceViewed={anchorUnit ? sinceViewedToggleFor(anchorUnit) : null}
              rangeLine={rangeLines?.get(item.index) ?? null}
            />
          );
        })}
      </div>
      {/* One watcher per open chain, OUTSIDE the virtualized grid above —
          see `PeekChainWatcher`'s own doc comment for why it can't live
          inside `PeekStack`/`PeekPanel` instead. Renders nothing; keyed by
          `row` (the chain's own root row, `peeks`' map key) like every
          other per-chain lookup in this file. `onCascadeClose`, NOT
          `onCloseAt`: it moves the pane only after the reader's own tick
          in this chain, and (via `startScrollWatch`) replaces the watch
          `beginTickAnchorWatch` started when the tick was made. */}
      {Array.from(peeks.entries()).map(([row, chain]) => (
        <PeekChainWatcher key={row} sessionId={sessionId} row={row} chain={chain} onCloseAt={onCascadeClose} />
      ))}
      {/* M3 stage 3: the hover tooltip floats via `position: fixed` (its
          own CSS), so its position in the DOM tree is irrelevant — rendered
          here, once per `SplitDiff`, rather than per-row. `suppressed`
          suppresses the tooltip entirely (not a pre-check that skips the
          fetch — only the server can tell): a non-`null` value means there's
          nothing new to show — the hovered identifier is its own
          declaration, or a Go builtin. */}
      {lspServed && hoverPointer.target && hoverPointer.point && (
        hoverIsIdentifier && hoverAllowed && hoverQuery.data ? (
          hoverQuery.data.suppressed === null && (
            <HoverTooltip
              signature={hoverQuery.data.signature}
              doc={hoverQuery.data.doc}
              target={hoverQuery.data.target}
              targets={hoverQuery.data.targets}
              language={hoverQuery.data.language}
              thisDecl={hoverQuery.data.this_decl ?? null}
              point={hoverPointer.point}
              theme={theme}
            />
          )
        ) : (
          hoverReasonShown && <HoverReasonTooltip reason={hoverReasonShown} point={hoverPointer.point} />
        )
      )}
      {picker && (
        <DefinitionPicker
          title={pickerTitle(picker.kind, picker.candidates.length, t)}
          candidates={picker.candidates}
          point={picker.point}
          anchor={picker.anchor}
          onSelect={(target) => {
            setPicker(null);
            // A newer Ctrl/Cmd+click (here or elsewhere) has replaced the one this list answered.
            if (isLatestDefinitionClick(picker.seq)) openCandidate(target, picker, picker.point);
          }}
          onClose={() => setPicker(null)}
        />
      )}
      {/* Declarations with no rows in this diff at all (`segments: []` —
          as of #166, only the header of a file whose diff is otherwise
          empty; a `deleted`/renamed-away declaration with no rows of its
          own is no longer a unit at all) have nowhere in the grid above to
          appear, so docs/design.md §7 places them after it instead, in
          plain document flow (not virtualized: there is at most one of
          these per file). Always the sole (so always "first") `FoldedRow`
          for their key — `hasDomId` defaults to `true`. */}
      {emptySegmentUnits.map((entry, i) => (
        <FoldedRow
          key={entry.key}
          entry={entry}
          path={path}
          hiddenLines={undefined}
          onToggleViewed={(viewed) => onToggleDeclViewed(entry.key, viewed)}
          sinceViewed={sinceViewedToggleFor(entry)}
          // Only the LAST one is the card's actual visual bottom — see
          // `gridIsLast`'s own comment above. Also suppresses the top
          // border on the FIRST trailing row when the last VIRTUALIZED item
          // was itself a folded row (`.foldRow + .foldRow`'s CSS sibling
          // rule doesn't reach across the `.grid` boundary between them,
          // since the two aren't DOM siblings — see this file's own
          // `lastVirtualizedItemIsFolded` above).
          style={{
            ...(i === emptySegmentUnits.length - 1 ? { borderRadius: '0 0 5px 5px' } : {}),
            ...(i === 0 && lastVirtualizedItemIsFolded ? { borderTop: 0 } : {}),
          }}
        />
      ))}
      {narrowTouch && hostCardSelection && peeks.get(hostCardSelection.card.originRow) && (
        <CardSelectionBar
          sessionId={sessionId}
          selection={hostCardSelection}
          chain={peeks.get(hostCardSelection.card.originRow)!}
          comments={peekComments}
          hostPath={path}
          hostRows={rows}
          gridRef={anchorRef}
          scrollElRef={scrollElRef}
          scrollToPeek={scrollToPeek}
        />
      )}
      {/* The narrow screen's selection bar (docs/design.md §92): instead of the "+", under the pane (`NarrowSelectionBar`). */}
      {narrowTouch && fileSelection && (
        <NarrowSelectionBar
          selection={fileSelection}
          blocked={
            commentsHeld || threadsQuery.isError
              ? t('narrow.bar.blocked.held')
              : selectionEnd === null || !commentable.get(selectionEnd)?.[fileSelection.side]
                ? t('narrow.bar.blocked.line')
                : null
          }
          sessionId={sessionId}
          path={path}
          isInView={selectionEndInView}
          onOpenComment={onOpenComment}
          onClear={() => useAppStore.getState().clearLineSelection()}
        />
      )}
    </>
  );
}
