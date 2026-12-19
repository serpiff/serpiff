// The React glue over `lib/search.ts` (docs/design.md §20 "検索"): pulls a
// session's whole diff (`useAllDiffs`) and, for a `pull_request` session,
// its review threads (`useThreads`), builds the screen-order match column —
// interleaving each file's own NAME, its diff rows/rendered blocks, its
// comment threads' bodies (段階 2a), and any open peek's own body (段階 2b)
// via `lib/search.ts`'s `assembleFileMatches`
// — filters it down to the NAVIGABLE subset (a next/prev/current target is
// only ever something CURRENTLY DISPLAYED — "範囲", widened by a 2026-09-25
// review, #131, from "skip a few specific hidden cases" to "skip anything
// not currently displayed": a collapsed file, `hideViewed`, `hideComments`,
// a hunk gap/rendered run that isn't expanded, a declaration/section folded
// via `declFolds`, a folded thread card, a collapsed tail block, and a
// rendered inline comment whose popover isn't open all skip the same way
// now — nothing is opened in place to make a match reachable anymore), and
// keeps `store.ts`'s `searchCurrent` attached across a result-set OR
// navigability change via `reattachCurrent`. The search BAR/highlighting/
// landing themselves live elsewhere (`SearchBar.tsx`, `SplitDiff.tsx`/
// `RenderedDiff.tsx`/`FileDiffSection.tsx`/`FileHeader.tsx`/`FileTree.tsx`/
// `ThreadCard.tsx`) — this hook only computes state; nothing here scrolls or
// renders anything.
//
// The navigability decision (`computeRawDisplayedRows`/
// `computeRenderedDisplayedRows` below) reuses the exact same PURE
// display-item computations the components themselves render from
// (`lib/hunks.ts`'s `computeDisplayItems`, `lib/renderedComments.ts`'s
// `buildRenderedDisplayItems`) rather than re-deriving "is this row shown"
// some other way — the one way a match's navigability can never disagree
// with what's actually on screen, even for a FILE THAT ISN'T MOUNTED at all
// right now (virtualization: only a file near the viewport has a mounted
// `SplitDiff`/`RenderedDiff`). That's also why the UI state those
// computations need (a hunk gap's own expansion, a rendered run's, which
// rendered popover is open) had to move from component-local `useState`
// into the store (`gapExpanded`/`renderedExpandedRows`/`renderedOpenPopover`)
// alongside `declFolds`/`threadFolds`/`tailFolds`, which were already there.
// Two DELIBERATE, narrow gaps this does NOT replicate (documented on the
// functions themselves): a peek's own pin on its ORIGIN row out of a folded
// hunk gap (`SplitDiff.tsx`'s own `pinnedRows`, `peeks.keys()` — never
// mirrored into `computeRawDisplayedRows`'s own `threadInlineRows`-shaped
// input, since a peek can only ever be opened on an already-displayed row in
// the first place, so this only matters for a row that ALSO happens to fall
// inside a gap for some independent reason afterward — rare), and a comment
// draft/edit's own pin or FORCED-open popover (`store.ts`'s `commentDraft` —
// a reader can't be typing in that editor and driving the search bar at the
// same instant). Peek BODY content itself IS searched now (段階 2b,
// `peeksByPath` below, `lib/search.ts`'s `assemblePeekChainMatches`/
// `PeekSearchMatch` — `store.ts`'s own doc on `peeksByPath` has the lift's
// full reasoning; `buildPeeksByRowForFile`/`peekBodyRowsForDepth` below are
// this hook's own glue over it).
//
// This hook is meant to be called from exactly ONE place in the component
// tree (`SearchContext.tsx`'s `SearchProvider`), with its result handed
// down via TWO separate contexts, not one — see `SearchResults`/
// `SearchCurrentNav`'s own docs for why the split matters (a perf fix: most
// consumers only need the rarely-changing `SearchResults` half and must
// never re-render just because "current" stepped to a different match).
// Calling this hook twice would run `useFiles`/`useAllDiffs`/`useThreads`
// and rebuild the whole column twice, defeating the memoization this module
// works to keep cheap.

import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { diffScopeOf, useDiffSource } from './diffSource';
import { isAllDiffsInvalidated, keys, readOnlyKey, sinceViewedQueryOptions, sourceQueryOptions, useLspScope, useAllDiffs, useFiles, useQuestions, useSession, useSuggestions, useThreads } from '../api/queries';
import type { CheckAnnotation, DeclEntry, DeclRef, DeclSummary, DiffRow, FileEntry, QuestionThread, RenderedBlock, RenderedRow, SessionFileDiff, SinceViewedResponse, SourceResponse, Suggestion, FileThread, LineThread, Thread } from '../api/types';
import { anchorRow, isFolded } from './decls';
import type { FoldOverride } from './decls';
import { buildFileTree, flattenFiles, orderedPathsWithPlaceholder } from './fileTree';
import { isHiddenByViewed } from './hideViewed';
import { computeDisplayItems, type FoldedRange, type Range } from './hunks';
import { headLineIndexOfSegments, pinWithLeftoverAnchors, planSinceViewedGaps, sinceViewedPinnedRows } from './sinceViewed';
import { isLfsFallback } from './imageDiffMode';
import { isMarkdownPath, isSvgPath } from './paths';
import { fileThreadsOf, lineThreadsOf, placeThreads } from './comments';
import { placeAnnotations } from './checks';
import { canAskFile, cardTabKey, placeableQuestions, placeQuestions, effectiveDraftMode, resolveCardTab, shownCardTab } from './questions';
import { isPlaceableSuggestion, placeSuggestions } from './suggestions';
import { useSessionAnnotations } from './useSessionAnnotations';
import { sliceDeclBodyRows } from './peekBody';
import { firstVisible } from './peekChain';
import type { PeekChain } from './peekChain';
import { rawRowsSignature, renderedRowsSignature } from './rowsSignature';
import type { DeclAnchor, DeclRange } from './renderedComments';
import {
  buildRenderedDisplayItems,
  collapseMermaidRowsCached,
  isRunExpanded,
  parseRenderedUnitKey,
  placeRenderedQuestions,
  placeRenderedSuggestions,
  placeRenderedThreads,
  renderedDeclLayout,
  renderedInlineThreadsByRow,
} from './renderedComments';
import {
  assembleFileMatches,
  assemblePeekChainMatches,
  buildSearchColumn,
  commentMatchesByRow,
  commentMatchesForThreads,
  compileSearch,
  countMatchesInRows,
  themedExtractHtmlText,
  fileHeaderText,
  filterNavigable,
  isMatchNavigable,
  firstMatchIndexFromOrigin,
  isShownAsImage,
  matchKey,
  reattachCurrent,
  resolveCurrentIndex,
  searchFileName,
  searchModeForFile,
  searchRawRowsCached,
  searchRenderedRowsCached,
  stepMatch,
  toFileNameSearchMatch,
  toPeekSearchMatch,
  toRawSearchMatch,
  toRenderedSearchMatch,
  type CommentSearchMatch,
  type CompiledSearch,
  type ExtractHtmlText,
  type FileMatchSource,
  type FileNameSearchMatch,
  type LineSearchMatch,
  type MatchKey,
  type PeekSearchMatch,
  type SearchColumn,
  type SearchMatch,
} from './search';
import { useTheme, type Theme } from './theme';
import { unitOfOffset, unitTagOf, unitTextIndex, type UnitTextSegment } from './renderedMerge';
import { unifiedBlockMerge, unifyRenderedByUnit } from './unified';

/** The narrowed `{type: 'ok'}` arm of `CompiledSearch` — every per-file
 * match-building helper below (`fileNameMatchesFor`, and the column loop's
 * own inline comment/line searching) only ever runs once the top of
 * `column`'s own `useMemo` has already confirmed the query parses, but each
 * still needs its OWN parameter type (a module-level function can't inherit
 * a caller's `if (compiled.type !== 'ok') return` narrowing). */
type OkCompiled = Extract<CompiledSearch, { type: 'ok' }>;
import { sinceViewedUnitKey, useAppStore, versionedExpandedRows, versionedOpenPopoverKey, versionedPeeks, versionedRanges, EMPTY_DECL_FOLDS, type DiffLayout, selectRendered, selectShownDiffLayout } from '../store';

/**
 * The column-derived half of search state — everything that only changes
 * when the MATCHES THEMSELVES do (the query, Aa/`.*`, a push, the
 * raw/rendered toggle, `hideViewed`/a file collapsing, or (段階 2a)
 * `hideComments`/a thread's own resolved-ness — "範囲"), never when
 * "current" merely steps to a different match. `SplitDiff.tsx`/
 * `RenderedDiff.tsx`/`FileDiffSection.tsx`/`FileTree.tsx`/`FileHeader.tsx`/
 * `ThreadCard.tsx` consume this (`useSearchContext`, `searchContextValue.ts`)
 * instead of `SearchCurrentNav` for exactly that reason: a component that
 * only reads `matchesForRow`/`fileMatchCount` must not re-render every time
 * Enter/Shift+Enter moves "current" somewhere else entirely — a `Row`/`RowItem`/
 * `FileHeader`/`ThreadCard` reads "am I current" from the store directly
 * instead (`lib/search.ts`'s `currentInRow`/`currentInFileName`/
 * `currentInComment`).
 */
export interface SearchResults {
  /** Whether the bar is open at all (mirrors `store.searchOpen` — exposed so
   * a consumer doesn't need to also read the store directly). */
  open: boolean;
  /** The query is non-empty and parses, but the whole-session diff
   * (`useAllDiffs`) hasn't come back yet — `SearchBar`'s count area shows
   * `…` rather than a misleading `No results`/`0` while this is true. */
  loading: boolean;
  /** A mark (`'Invalid regex'`, not shown as is) when `regex` mode is on and the query doesn't parse;
   * `null` otherwise, including for an empty query (which is simply zero
   * results, not an error). */
  error: string | null;
  /** Count of NAVIGABLE matches only ("範囲": a collapsed file's or a
   * `hideViewed`-hidden declaration's matches don't count toward this, nor
   * does a comment while `hideComments` is on). Exact while `!truncated`,
   * else `MAX_MATCHES` (the UI renders that as `10000+`; this hook doesn't
   * format it). */
  total: number;
  truncated: boolean;
  /** Per-file match count (file header / tree badge) — counts EVERY match,
   * navigable or not, of EVERY kind (a collapsed / `h`-hidden file: its full
   * count, body included, though its body matches stay out of the column;
   * an open file cut short by the cap: what made it in) (docs/design.md §20 "検索" 段階 2a "a5":
   * a file-name match and a comment match both count here too — a collapsed
   * file still shows how many matches it holds, so a reader knows there's
   * something to open). `0` for a file with no matches (unlike
   * `SearchColumn.fileCounts`, which simply omits it). */
  fileMatchCount: (path: string) => number;
  /** Every LINE match in `path` at exactly `row` (navigable or not) — for
   * highlighting one displayed row (raw `FileDiff.rows` index, or rendered
   * `RenderedRow[]` index, matching whichever mode `path` is currently
   * searched in) without filtering the whole file's match list per row.
   * Never includes a `'fileName'`/`'comment'` match, even one anchored to
   * the same `row` — those render in a completely different spot
   * (`FileHeader`'s path text, a `ThreadCard`'s own comment body) and have
   * their own accessors below. */
  matchesForRow: (path: string, row: number) => LineSearchMatch[];
  /** Every FILE NAME match for `path` (docs/design.md §20 "検索" 段階 2a
   * "a5") — `FileHeader.tsx`/`FileTree.tsx` mark these in the header's/tree
   * row's own path text. Empty for a file with none. */
  fileNameMatches: (path: string) => FileNameSearchMatch[];
  /** Every match within one specific comment's rendered body (段階 2a "b5")
   * — `ThreadCard.tsx`'s `CommentBody` marks these. Empty for a comment
   * with none (including every comment while the bar is closed — callers
   * already gate on `open` themselves, same convention as `matchesForRow`). */
  commentMatchesFor: (threadId: string, commentId: string) => CommentSearchMatch[];
  /** Every match on one specific LINE inside an open peek's body (段階 2b
   * "見せ方") — `PeekPanel.tsx`'s own `PeekLine` marks these. `path`/`row` are
   * the chain's own HOST file/origin row (never `depth`'s own declaration's
   * file — `PeekSearchMatch`'s own doc), `depth`/`localIndex` the exact line
   * within it. Empty for a line with none (including every line while the
   * bar is closed — same convention as `matchesForRow`). */
  peekLineMatches: (path: string, row: number, depth: number, localIndex: number) => PeekSearchMatch[];
  /** Match count (navigable or not) within `path`'s row range `[startRow,
   * endRow)` — for a folded gap's own "N matches" (naturally including an
   * INLINE comment anchored to a row in that range — see
   * `countMatchesInRows`'s own doc). */
  countInRowRange: (path: string, startRow: number, endRow: number) => number;
}

/**
 * The "current" half of search state — changes on every next/prev step.
 * `SearchBar.tsx` is the only consumer (`useSearchCurrentNav`,
 * `searchContextValue.ts`); see `SearchResults`'s own doc for why this is a
 * SEPARATE context rather than a field on that one.
 */
/** A restart point for `SearchCurrentNav.next`/`prev` — `lib/searchOrigin.ts`'s
 * `computeSearchOrigin`/`SearchBar.tsx`'s `measureOrigin` own return shape
 * (mode-less: `firstMatchIndexFromOrigin` only ever compares `path`/`row`). */
export type SearchRestartOrigin = { path: string; row: number } | null;

export interface SearchCurrentNav {
  /** 1-based position of the "current" match within the NAVIGABLE matches
   * (`3 / 42`), or `null` while nothing is current. */
  currentNumber: number | null;
  /** Moves "current" forward/backward among the NAVIGABLE matches only,
   * wrapping. Two ways to call it (docs/design.md §20 "検索" "起点"):
   * - Omit `restart` (`undefined`) entirely: step from the EXISTING
   *   `store.searchCurrent`, or — only if there isn't one at all — from
   *   "either end" (same as passing `restart: null`).
   * - Pass `restart` explicitly (an origin, or `null` for "no particular
   *   spot, just either end"): IGNORE `store.searchCurrent` outright and
   *   jump from `restart` instead, exactly as if nothing were current.
   *   `SearchBar.tsx`'s `restartOriginIfCurrentOffscreen` passes this
   *   whenever "いま" isn't actually on screen right now (or doesn't exist
   *   yet) — a freshly measured `computeSearchOrigin`, taken at the exact
   *   moment of THIS keypress, not whenever the bar happened to open.
   *
   * Either way, returns the match that became "current" (the same one
   * written to `store.searchCurrent`), or `null` on an empty (navigable)
   * column — a no-op either way. `SearchBar.tsx` is the caller: every one
   * of its own next/prev triggers (the ↑/↓ buttons, Enter/Shift+Enter)
   * needs the LANDING target right away, not just on some
   * later render once `store.searchCurrent` has propagated back down. */
  next: (restart?: SearchRestartOrigin) => SearchMatch | null;
  prev: (restart?: SearchRestartOrigin) => SearchMatch | null;
}

export interface UseSearchResult {
  results: SearchResults;
  currentNav: SearchCurrentNav;
}

const EMPTY_COLUMN: SearchColumn = { matches: [], total: 0, truncated: false, fileCounts: new Map() };
const EMPTY_MATCHES: SearchMatch[] = [];
const EMPTY_LINE_MATCHES: LineSearchMatch[] = [];
const EMPTY_FILE_NAME_MATCHES: FileNameSearchMatch[] = [];
const EMPTY_COMMENT_MATCHES: CommentSearchMatch[] = [];
const EMPTY_PEEK_MATCHES: PeekSearchMatch[] = [];
/** `buildPeeksByRowForFile`'s own stable empty fallback for a file with no
 * open peek at all — the overwhelming majority. */
const EMPTY_PEEKS_BY_ROW: Map<number, PeekSearchMatch[]> = new Map();
/** `useSearch`'s `useQueries` `combine` for the open peeks' `source` entries —
 * module-level so its identity is stable (TanStack Query re-runs `combine`
 * whenever its reference changes). */
function combineSourceData(results: Array<{ data: SourceResponse | undefined }>): Array<SourceResponse | undefined> {
  return results.map((r) => r.data);
}
/** Issue #113 s2: same `combine` trick as `combineSourceData` above, for the
 * `since-viewed` subscribe-only queries. */
function combineSinceViewedData(results: Array<{ data: SinceViewedResponse | undefined }>): Array<SinceViewedResponse | undefined> {
  return results.map((r) => r.data);
}
const EMPTY_DECLS: DeclEntry[] = [];
const EMPTY_RENDERED_ROWS: RenderedRow[] = [];
const EMPTY_THREADS: Thread[] = [];
const EMPTY_INLINE_COMMENTS: Map<number, CommentSearchMatch[]> = new Map();
const EMPTY_COMMENT_LIST: CommentSearchMatch[] = [];
/** `displayedByPath`'s own stable empty fallback for a raw-mode file (which
 * never has a rendered popover to key by thread). */
const EMPTY_THREAD_UNIT_KEYS: Map<string, string> = new Map();
/** `displayedByPath`'s own stable empty fallback for a file with no threads
 * at all — same "skip `placeRenderedThreads` entirely" short-circuit
 * `buildRenderedCommentMatches` already uses. */
const EMPTY_BY_UNIT: Map<string, LineThread[]> = new Map();
const EMPTY_SUGGESTIONS: Suggestion[] = [];
const EMPTY_QUESTIONS: QuestionThread[] = [];
const EMPTY_ANNOTATIONS: CheckAnnotation[] = [];

/** One file's `displayedByPath` entry — see `displayedFor`. */
type DisplayedEntry = DisplayedCacheEntry['result'];

/** One file's body matches (rows, threads, peeks) in the pieces
 * `assembleFileMatches` takes, plus their total — what `bodyFor` caches, so
 * a collapsed file can report its count without assembling anything. */
interface BodyMatches {
  lineMatches: LineSearchMatch[];
  inlineCommentsByRow: Map<number, CommentSearchMatch[]>;
  tailComments: CommentSearchMatch[];
  fileComments: CommentSearchMatch[];
  peeksByRow: Map<number, PeekSearchMatch[]>;
  count: number;
}

/** One `SessionFileDiff`'s own cached `displayedByPath` result, plus every
 * OTHER reference/value the computation actually read to produce it —
 * `displayedByPathCache`'s own doc (below) explains the caching itself; this
 * is just the entry shape. The 5 global scalars are duplicated into every
 * entry (rather than checked once, separately) specifically so a change to
 * one of them invalidates each file independently, the moment its own entry
 * is next looked up — no separate bookkeeping (or clearing) needed at all. */
interface DisplayedCacheEntry {
  declFolds: Map<string, FoldOverride>;
  gapExpanded: Range[];
  renderedExpandedRows: Set<number>;
  fileThreads: Thread[];
  fileSuggestions: Suggestion[];
  fileQuestions: QuestionThread[];
  fileAnnotations: CheckAnnotation[];
  fileEntry: FileEntry | undefined;
  hideViewed: boolean;
  hideComments: boolean;
  globalRendered: boolean;
  commentsHeadMatches: boolean;
  /** Issue #113 s2: which `since_viewed` units are ACTIVE (`from viewed`,
   * unfolded) for this file — a plain reference, same "whole map, not a
   * per-path lookup" reasoning as `declFolds`/`gapExpanded` etc. above, so a
   * toggle anywhere invalidates every file's cache entry independently, the
   * moment it's next looked up. */
  sinceViewedVsBase: Set<string>;
  sinceViewedResponse: SinceViewedResponse | undefined;
  /** Issue #229: `store.ts`'s `diffLayout` — feeds `lineLeftHidden`. */
  diffLayout: DiffLayout;
  /** #188: `renderedBaseHidden`'s unit index counts text after the theme's `dropColorModeOnly`. */
  theme: Theme;
  result: {
    mode: 'raw' | 'rendered';
    rows: Set<number>;
    threadUnitKeyById: Map<string, string>;
    /** Issue #229 — `DisplayedRows.lineLeftHidden`, `mode: 'raw'` only. */
    lineLeftHidden?: Set<number>;
    /** Issue #229 d5/d6 — `mode: 'rendered'` in Unified only: per merged
     * row, its base units drawn as head ones (`renderedBaseHidden`). */
    renderedBaseHidden?: Map<number, HiddenBaseUnits>;
    /** Issue #113 s2 — `DisplayedRows.sinceViewedLeftHidden`, `mode: 'raw'`
     * only (rendered mode is out of scope, docs/design.md §6: "Markdown の
     * rendered モードは対象外"). `undefined` for `mode: 'rendered'`. */
    sinceViewedLeftHidden?: Set<number>;
  };
}

/** `displayedByPath`'s own per-file cache — b1 review fix (2026-09-26,
 * #131): a `WeakMap` keyed by the `SessionFileDiff` object itself, exactly
 * like `lib/search.ts`'s own `rawIndexCache`/`renderedIndexCache` (keyed by
 * `rows`/`RenderedRow[]`) — NOT a path-keyed `Map` with a separately tracked
 * "last-seen globals" object needing its own clearing (an earlier version of
 * this cache, which not only needed extra bookkeeping but retained every
 * past SESSION's entries forever, keyed by a path string that means nothing
 * once the session changes). Keying by the `SessionFileDiff` object instead
 * means: (1) a push that hands back a genuinely new object for a changed
 * file naturally misses the cache, no invalidation logic needed; (2) a push
 * that DOESN'T touch a file (TanStack Query's structural sharing keeps that
 * file's own `SessionFileDiff` reference stable) keeps hitting; (3) a
 * session switch — a wholly different `AllDiffsResponse`, so entirely
 * different `SessionFileDiff` objects even for a path name that happens to
 * collide across sessions — naturally misses too; and (4) nothing has to
 * ever explicitly evict a stale entry at all: once nothing else references
 * an old `SessionFileDiff` (the next push's response replaced it), the
 * `WeakMap` entry for it becomes collectible right along with it. */
const displayedByPathCache = new WeakMap<SessionFileDiff, DisplayedCacheEntry>();

/** Returns `paths` itself unless its CONTENT (not identity) differs from
 * the last render's — `filesQuery.data` gets a new array identity on every
 * Viewed/collapsed toggle (an unrelated optimistic cache update) even
 * though the actual set and order of paths hasn't moved at all; without
 * this, that alone would invalidate every `useMemo` downstream that takes
 * `orderedPaths` as a dependency (in particular the whole search column),
 * rebuilding it on every checkbox click for no reason. A plain `useMemo`
 * keyed on `paths` wouldn't help — `paths` itself is a fresh array every
 * time, so it would "change" on every call just the same.
 *
 * Uses React's own "adjust state during rendering" pattern (`setState`
 * called conditionally, mid-render, when the derived value needs to
 * change) rather than a ref: a ref read/written directly in a component's
 * render body is itself a footgun (nothing re-renders when it changes, and
 * reading it during render can disagree with what actually got committed),
 * which is exactly what this pattern exists to avoid — the conditional
 * `setStable` below re-renders synchronously with the corrected value
 * before the browser ever paints, and returning the freshly-computed value
 * directly (not the pre-update `stable`) on the SAME call avoids even that
 * extra render being visible. */
function useStablePaths(paths: string[]): string[] {
  const joined = paths.join('\u0000');
  const [stable, setStable] = useState({ joined, paths });
  if (joined !== stable.joined) {
    setStable({ joined, paths });
    return paths;
  }
  return stable.paths;
}

/** Returns the previous column when `next` holds the very same matches
 * (reference-equal, in order) with the same per-file counts. The column is
 * rebuilt on fold / Viewed / thread-fold toggles now (the cap depends on what
 * is displayed, Issue #803), but those rarely change its content, and
 * `index` below (and so every `matchesForRow` array a memo'd row holds) must
 * keep its identity then. Same "adjust state during rendering" pattern as
 * `useStablePaths`. */
function useStableColumn(next: SearchColumn): SearchColumn {
  const [stable, setStable] = useState({ source: next, column: next });
  // Already compared against this very `next` (every render until `scan`
  // changes): no O(n) walk again.
  if (stable.source === next) return stable.column;
  if (sameColumn(stable.column, next)) {
    setStable({ source: next, column: stable.column });
    return stable.column;
  }
  setStable({ source: next, column: next });
  return next;
}

function sameColumn(a: SearchColumn, b: SearchColumn): boolean {
  if (a.truncated !== b.truncated || a.matches.length !== b.matches.length || a.fileCounts.size !== b.fileCounts.size) return false;
  for (let i = 0; i < a.matches.length; i++) if (a.matches[i] !== b.matches[i]) return false;
  for (const [path, n] of a.fileCounts) if (b.fileCounts.get(path) !== n) return false;
  return true;
}

/** `bodyFor`'s cache entry: the body matches plus every input they were built from. */
interface BodyCacheEntry {
  compiled: OkCompiled;
  globalRendered: boolean;
  svgRendered: boolean;
  lfsFallback: unknown;
  extractHtmlText: ExtractHtmlText;
  fileThreads: Thread[];
  commentsHeadMatches: boolean;
  peeksForPath: unknown;
  peekSourceByPath: unknown;
  byPath: Map<string, SessionFileDiff>;
  result: BodyMatches;
}
const bodyCache = new WeakMap<SessionFileDiff, BodyCacheEntry>();

/** One file's own structural declaration data — `diffRows`/`renderedRows`
 * are needed alongside `decls` to resolve a rendered-mode row's own covering
 * section (`lib/renderedComments.ts`'s `declAnchorRows`) — as read from
 * `allDiffs.data` (a `/diffs`-time snapshot; see `livePatchedDecls`'s own doc
 * for why that matters). */
export interface DeclStructure {
  decls: DeclEntry[];
  diffRows: DiffRow[];
  renderedRows: RenderedRow[];
}

/**
 * `decls` (a `/diffs`-time snapshot), each entry's `viewed`/
 * `changed_since_viewed` overridden by the LIVE `DeclSummary` `liveSummaryFor`
 * finds for it, when there is one — `useFiles`' own `FileEntry.decls`,
 * optimistically updated the instant a Viewed checkbox fires, unlike
 * `allDiffs.data` (`/diffs`), which never receives that same optimistic
 * update and so can disagree with what's actually on screen right now until
 * the next push refetches it. Only `viewed`/`changed_since_viewed` are ever
 * overridden — `collapsed` (what `isFolded` needs) has no live/optimistic
 * counterpart at all (`DeclSummary` carries no such field; a manual ▾/▸
 * override is exactly the `declFolds` mechanism this function's caller
 * layers on top separately), so it's left as the structural snapshot's own
 * value, same as every other field. Used by `computeRawDisplayedRows`/
 * `computeRenderedDisplayedRows` below so their own `isHiddenByViewed` check
 * agrees with what `SplitDiff.tsx`/`RenderedDiff.tsx` actually show, the
 * same "prefer live" rule this module's own (now removed) `resolveIsRowDeclHidden`
 * applied per-row before this — done once per FILE here instead, since a
 * full display-item pass needs every declaration's state, not just one row's
 * covering unit. Issue #113 s2: `since_viewed` is patched the same way — a
 * Viewed toggle that clears it optimistically must be reflected here too, or
 * `sinceViewedActiveRanges` (below) would keep treating a just-viewed unit as
 * `since_viewed` until the next push.
 */
function livePatchedDecls(
  path: string,
  decls: DeclEntry[],
  liveSummaryFor: (path: string, key: string) => DeclSummary | undefined,
): DeclEntry[] {
  return decls.map((d) => {
    const live = liveSummaryFor(path, d.key);
    return live
      ? { ...d, viewed: live.viewed, changed_since_viewed: live.changed_since_viewed, since_viewed: live.since_viewed }
      : d;
  });
}

/**
 * Issue #113 s2 (docs/design.md §6 "検索"): EVERY segment (review m2 — not
 * just `DeclEntry.segments[0]`) of every unit in `decls` CURRENTLY shown `from
 * viewed` — the exact same "`since_viewed`, confirmed by the fetched
 * response, not folded, not toggled to `from base`" rule `SplitDiff.tsx`'s own
 * `activeSinceViewedUnits` applies (this module's own top doc: search must
 * never disagree with what's actually on screen). All of a unit's segments
 * are included, not just its first, because review m2's fix means a row in
 * ANY of them can end up carrying its content into the displayed
 * replacement block (a moved declaration's HEAD-side rows can land entirely
 * in a segment other than the first) — `computeRawDisplayedRows`'s own
 * range-adjustment (its "right visible, left hidden" rule) needs to cover
 * all of them for the same reason `lib/sinceViewed.ts`'s `applySinceViewed`
 * does.
 *
 * `response` is `undefined` (no
 * candidate, fetch unsettled/failed) OR its own `head_sha` doesn't match
 * `fileDiffHeadSha` (review m5 — a stale response left over from before a
 * push) both answer "no unit is active" the same way (docs/design.md §6:
 * "取得に失敗したら base との差分で出す" — search follows the same
 * fallback). A FOLDED unit is excluded (`declFolds`/`isFolded`) even though
 * it's still `since_viewed`: its rows are already excluded from
 * `computeRawDisplayedRows`'s own `rows` by the ordinary `folded` handling
 * regardless, and including its range here too would wrongly ADD them back
 * (this function's own range-adjustment pass only ever runs for a genuinely
 * UNFOLDED unit's rows).
 */
export function sinceViewedActiveUnits(
  decls: DeclEntry[],
  response: SinceViewedResponse | undefined,
  fileDiffHeadSha: string | null,
  vsBase: Set<string>,
  path: string,
  declFoldsForPath: Map<string, FoldOverride>,
  /** Issue #1510: a file without declaration units — one unit over all `rowCount` rows of the base diff, when the
   * live file list says `since_viewed` and the response carries its `file` (same rule as `SplitDiff.tsx`'s unit with key `""`). */
  file?: { sinceViewed: boolean; rowCount: number },
): SinceViewedSearchUnit[] {
  if (!response || response.head_sha !== fileDiffHeadSha) return [];
  const svByKey = new Map(response.decls.map((d) => [d.key, d]));
  const units: SinceViewedSearchUnit[] = [];
  for (const d of decls) {
    const sv = svByKey.get(d.key);
    if (!d.since_viewed || d.segments.length === 0 || !sv) continue;
    if (vsBase.has(sinceViewedUnitKey(path, d.key))) continue;
    if (isFolded(d, declFoldsForPath.get(d.key))) continue;
    units.push({ rows: sv.rows, segments: d.segments.map((seg) => ({ start: seg.start, end: seg.end })) });
  }
  if (file?.sinceViewed && response.file && !vsBase.has(sinceViewedUnitKey(path, ''))) {
    units.push({ rows: response.file.rows, segments: [{ start: 0, end: file.rowCount }] });
  }
  return units;
}

/** The segment ranges of {@link sinceViewedActiveUnits}, flattened. */
export function sinceViewedActiveRanges(
  decls: DeclEntry[],
  response: SinceViewedResponse | undefined,
  fileDiffHeadSha: string | null,
  vsBase: Set<string>,
  path: string,
  declFoldsForPath: Map<string, FoldOverride>,
  file?: { sinceViewed: boolean; rowCount: number },
): Range[] {
  return sinceViewedActiveUnits(decls, response, fileDiffHeadSha, vsBase, path, declFoldsForPath, file).flatMap(
    (u) => u.segments,
  );
}

/** Issue #1200: an active since-viewed unit as search needs it — its own
 * `rows` (`SinceViewedDecl.rows`) and every segment, enough to decide which
 * right-side rows its gaps fold (`planSinceViewedGaps`). */
export interface SinceViewedSearchUnit {
  rows: DiffRow[];
  segments: Range[];
}

/** Inputs {@link computeRawDisplayedRows} needs — one file's raw structural
 * data plus the navigability-relevant UI state `SplitDiff.tsx`'s own
 * `baseDisplayItems` is built from (docs/design.md §20 "検索" "範囲"
 * "s1"/"s2"). `decls` should already be {@link livePatchedDecls}'d. Two
 * DELIBERATE gaps versus `SplitDiff.tsx`'s own `pinnedRows` (this module's
 * own top doc comment): no peek pinning, no comment-draft pinning —
 * `threadInlineRows` is the only pinning source here. */
export interface RawDisplayInputs {
  diffRows: DiffRow[];
  decls: DeclEntry[];
  hideViewed: boolean;
  declFolds: Map<string, FoldOverride>;
  /** `store.ts`'s `gapExpanded.get(path)`, already resolved against the
   * file's current version via `versionedRanges` (or `[]` for no entry, or a
   * stale one). */
  gapExpanded: Range[];
  /** `lib/paths.ts`'s `isMarkdownPath(path)` — a Markdown file's own changed
   * section anchor is never pinned (unlike Go's), matching
   * `SplitDiff.tsx`'s `pinnedRows` own doc on why. */
  isMarkdown: boolean;
  /** Row indices with an INLINE thread anchored to them (`lib/comments.ts`'s
   * `placeThreads(...).inline.keys()`) — pinned out of a gap unconditionally,
   * regardless of `hideComments`, matching `SplitDiff.tsx`'s own
   * `commentPinnedRows` (its own doc: "Kept independent of `hideComments`"). */
  threadInlineRows: number[];
  /** Issue #113 s2 / Issue #1200 (docs/design.md §6 "検索"): every `since_viewed`
   * unit CURRENTLY shown `from viewed` in this file (`sinceViewedActiveUnits` —
   * folded or `from base`-toggled units are never in this list, same as
   * `SplitDiff.tsx`'s own `activeSinceViewedUnits`), with ALL its segments and
   * its since-viewed rows. The segments are the ranges whose rows show their
   * right side only; the rows decide which right-side rows its gaps fold (NOT
   * displayed). Defaults to `[]`. */
  sinceViewedUnits?: SinceViewedSearchUnit[];
  /** Issue #1200: the rows a since-viewed gap never swallows
   * (`sinceViewedPinnedRows` — right-side cards only). Defaults to an empty set. */
  sinceViewedPinnedRows?: ReadonlySet<number>;
  /** Issue #229: whether the diff is laid out as one column
   * (`diffLayout === 'unified'`) — only feeds `DisplayedRows.lineLeftHidden`.
   * Defaults to `false`. */
  unified?: boolean;
}

/** {@link computeRawDisplayedRows}'s result — `rows` alone answers "is this
 * row displayed at all" for every `hideViewed`/fold/gap/pin rule Issue #113
 * predates; `sinceViewedLeftHidden` is the ADDITIONAL Issue #113 rule
 * layered on top of it (see its own doc). */
export interface DisplayedRows {
  /** The set of raw `FileDiff.rows` indices CURRENTLY DISPLAYED as their own
   * `{ type: 'row' }` item — docs/design.md §20 "検索" "範囲" "s1"/"s2": a row
   * folded into an un-expanded hunk gap, or hidden/folded by a declaration
   * (`hideViewed`, or `declFolds` — unlike 段階 2a's `isRowDeclHidden`, which
   * only ever checked `hideViewed`), is NOT in this set. Built by feeding
   * `lib/hunks.ts`'s own `computeDisplayItems` the exact same
   * `folded`/`hidden`/`pinned`/`anchors`/`expanded` `SplitDiff.tsx` computes —
   * the ONE way this can never disagree with what that component actually
   * renders (this module's own top doc comment). `splitMarkdownGaps` is
   * deliberately NOT applied here (unlike `SplitDiff.tsx`'s own
   * `baseDisplayItems`) — it only ever SPLITS an existing `gap` item into
   * several smaller ones at a heading, never changes which rows are `{ type:
   * 'row' }` items to begin with, so it has nothing to add to this set.
   *
   * Issue #113 s2 (docs/design.md §6 "検索"): for a row within
   * `sinceViewedActiveRanges`, this instead means "the unit's OWN diff still
   * shows this row's RIGHT side" — added when it has a `right` (the row's
   * `{ type: 'since-viewed-row' }` replacement carries it forward, docs/design.md
   * §6 "右側は対応する row が表示されていれば表示扱い"), removed when it
   * doesn't (a base-only row, or one belonging to a dropped extra segment —
   * neither side is ever shown for those). See `sinceViewedLeftHidden` for
   * that SAME row's LEFT side, which this set alone can't distinguish. */
  rows: Set<number>;
  /** Row indices within an ACTIVE `since_viewed` unit's main range — a LEFT-
   * side match on one of these is ALWAYS hidden (docs/design.md §6 "検索":
   * "from viewed の単位の左側の一致は「隠れている行」扱い"), regardless of what
   * `rows` says about that same index (which, once a row is in this set,
   * only ever reflects its RIGHT side — see `rows`'s own doc). Empty
   * whenever `sinceViewedActiveRanges` is (every caller before Issue #113). */
  sinceViewedLeftHidden: Set<number>;
  /** Issue #229 (docs/design.md §2 "Unified 表示"): in the Unified layout
   * only (empty otherwise), every `whitespace` row — drawn as its head line
   * alone, so a LEFT line match on it has nowhere to show and is left out
   * of the count and navigation (`filterNavigable`'s `isUnifiedLeftHidden`).
   * Deliberately NOT folded into `sinceViewedLeftHidden`: that set also
   * hides LEFT threads (`isCommentDisplayed`), and a whitespace row's LEFT
   * thread is still drawn under its line. */
  lineLeftHidden: Set<number>;
}

export function computeRawDisplayedRows(inputs: RawDisplayInputs): DisplayedRows {
  const {
    diffRows,
    decls,
    hideViewed,
    declFolds,
    gapExpanded,
    isMarkdown,
    threadInlineRows,
    sinceViewedUnits = [],
    sinceViewedPinnedRows: svPinned = new Set<number>(),
    unified = false,
  } = inputs;
  const folded: FoldedRange[] = [];
  const hidden: Range[] = [];
  const anchorPinned: number[] = [];
  const anchors: number[] = [];
  for (const d of decls) {
    if (d.segments.length === 0) continue;
    const anchor = anchorRow(d);
    if (anchor !== null) anchors.push(anchor);
    if (isHiddenByViewed(d, hideViewed)) {
      for (const seg of d.segments) hidden.push({ start: seg.start, end: seg.end });
      continue;
    }
    if (isFolded(d, declFolds.get(d.key))) {
      for (const seg of d.segments) folded.push({ start: seg.start, end: seg.end, key: d.key });
      continue;
    }
    if (!isMarkdown && d.status !== 'unchanged') anchorPinned.push(anchor as number);
  }
  anchors.sort((a, b) => a - b);
  const pinned = [...anchorPinned, ...threadInlineRows];
  const items = computeDisplayItems(diffRows, { expanded: gapExpanded, folded, pinned, anchors, hidden });
  const rows = new Set<number>();
  for (const item of items) {
    if (item.type === 'row') rows.add(item.index);
  }
  // Issue #113 s2 (docs/design.md §6 "検索"): overrides everything the
  // fold/gap/hide computation above decided, for rows within an ACTIVE
  // `since_viewed` unit's main range — base-diff gaps never apply there while
  // `from viewed` is showing (its own gaps are applied just below, Issue
  // #1200), so every row in it either shows its RIGHT side
  // (added to `rows`) or shows NEITHER side (removed from `rows` — a
  // base-only row, since-viewed's own left-only display rows aren't real
  // `FileDiff.rows` indices to search at all). See `DisplayedRows.rows`'s
  // own doc.
  const sinceViewedLeftHidden = new Set<number>();
  for (const range of sinceViewedUnits.flatMap((u) => u.segments)) {
    const lo = Math.max(0, range.start);
    const hi = Math.min(diffRows.length, range.end);
    for (let i = lo; i < hi; i++) {
      sinceViewedLeftHidden.add(i);
      if (diffRows[i].right) rows.add(i);
      else rows.delete(i);
    }
  }
  // Issue #1200: then the rows a since-viewed gap folds are not displayed —
  // same plan (and same pinned rows, expanded ranges) as `applySinceViewed`.
  if (sinceViewedUnits.length > 0) {
    for (const unit of sinceViewedUnits) {
      const byHeadLine = headLineIndexOfSegments(diffRows, unit.segments);
      const pins = pinWithLeftoverAnchors(svPinned, unit.rows, byHeadLine, (idx) =>
        unit.segments.some((seg) => idx >= seg.start && idx < seg.end),
      );
      for (const plan of planSinceViewedGaps(unit.rows, byHeadLine, pins, gapExpanded)) {
        for (const i of plan.rows) rows.delete(i);
      }
    }
  }
  const lineLeftHidden = new Set<number>();
  if (unified) {
    diffRows.forEach((row, i) => {
      if (row.kind === 'whitespace') lineLeftHidden.add(i);
    });
  }
  return { rows, sinceViewedLeftHidden, lineLeftHidden };
}

/** Inputs {@link computeRenderedDisplayedRows} needs — the rendered
 * counterpart of {@link RawDisplayInputs} (docs/design.md §20 "検索" "範囲"
 * "s1"/"s2"/"s3"). `renderedRows` is the RAW (un-collapsed) `/diffs` payload —
 * collapsed inside {@link computeRenderedDisplayedRows} itself
 * (`collapseMermaidRowsCached`): the declaration layout reads `units`
 * (`findRenderedUnit` / `changedUnits`), so it must see the same
 * mermaid-collapsed rows `RenderedDiff.tsx` does. */
export interface RenderedDisplayInputs {
  renderedRows: RenderedRow[];
  diffRows: DiffRow[];
  decls: DeclEntry[];
  hideViewed: boolean;
  declFolds: Map<string, FoldOverride>;
  /** `store.ts`'s `renderedExpandedRows.get(path)`, already resolved against
   * the file's current version via `versionedExpandedRows` (or
   * `EMPTY_EXPANDED_ROWS` for no entry, or a stale one). */
  expandedRows: Set<number>;
  /** Row indices with an inline thread's own unit anchored to them
   * (`lib/renderedComments.ts`'s `placeRenderedThreads(...).byUnit` keys'
   * `rowIndex`) — the CALLER decides whether to include these at all: unlike
   * raw's `threadInlineRows`, `RenderedDiff.tsx`'s own `pinnedRowIndices`
   * pins them only while `!hideComments` (its own doc: no `hideComments`
   * carve-out the way raw's does), so a caller passing this while
   * `hideComments` is on would disagree with what's actually pinned there. */
  threadUnitRows: number[];
}

/**
 * The set of `RenderedDiffResponse.rows` indices CURRENTLY DISPLAYED as
 * their own `{ type: 'row' }` item OR as part of an EXPANDED `{ type: 'run' }`
 * — docs/design.md §20 "検索" "範囲" "s1"(gap)/"s2"(fold)/"s3"(run/section):
 * a row inside a `'declFolded'` range, or inside a still-collapsed `'run'`,
 * is NOT in this set. Built the same "feed the component's own pure
 * display-item function the exact same inputs" way
 * {@link computeRawDisplayedRows} is, via `lib/renderedComments.ts`'s
 * `buildRenderedDisplayItems` (the same function `RenderedDiff.tsx` itself
 * calls for its own `items`).
 */
export function computeRenderedDisplayedRows(inputs: RenderedDisplayInputs): Set<number> {
  const { renderedRows, diffRows, decls, hideViewed, declFolds, expandedRows, threadUnitRows } = inputs;
  // m2/p2 review fix (2026-09-26): mermaid-collapsed, matching exactly what
  // `RenderedDiff.tsx` itself passes to `renderedDeclLayout`/its own
  // `buildRenderedDisplayItems` call (its `renderedRows` prop comes from
  // `useRenderedDiff`'s own `select`). Required, not cosmetic:
  // `renderedDeclLayout` reads `units` (`findRenderedUnit`/`changedUnits`),
  // which `collapseMermaidRows` rewrites, so the anchors could differ.
  const collapsedRows = collapseMermaidRowsCached(renderedRows);
  const { anchors, ranges } =
    decls.length > 0
      ? renderedDeclLayout(decls, diffRows, collapsedRows)
      : { anchors: [] as DeclAnchor[], ranges: [] as DeclRange[] };
  const rangeByRow: (DeclRange | undefined)[] = new Array(collapsedRows.length);
  for (const r of ranges) {
    for (let i = r.start; i < r.end; i++) rangeByRow[i] = r;
  }
  // m1 review fix (2026-09-26): a CHANGED decl's own anchor row must never
  // fold into a run's summary either, same as `RenderedDiff.tsx`'s own
  // `pinnedRowIndices` (its own doc: "unchanged の宣言は hunk gap に乗せる" —
  // only an UNCHANGED section is deliberately left out, so a run of several
  // untouched sections still merges into one gap instead of fragmenting).
  // Missing this let an unchanged HEADING whose body changed elsewhere read
  // as "inside a run" and drop its own match from both the column and the
  // count.
  const pinned = new Set(threadUnitRows);
  for (const a of anchors) {
    if (a.decl.status !== 'unchanged') pinned.add(a.rowIndex);
  }
  const items = buildRenderedDisplayItems(collapsedRows, pinned, rangeByRow, declFolds, hideViewed);
  const rows = new Set<number>();
  for (const item of items) {
    if (item.type === 'row') {
      rows.add(item.key);
    } else if (item.type === 'run' && isRunExpanded(item, expandedRows)) {
      for (let i = 0; i < item.rows.length; i++) rows.add(item.key + i);
    }
  }
  return rows;
}

/** `threadId -> lib/renderedComments.ts`'s `renderedUnitKey` string, from a
 * `PlacedRenderedThreads.byUnit` map — docs/design.md §20 "検索" "範囲" "s6":
 * `lib/useSearch.ts`'s own `isCommentDisplayed` compares this against
 * `store.ts`'s `renderedOpenPopover` to decide whether a rendered-mode
 * inline comment's popover is the one currently open. */
export function renderedThreadUnitKeys(byUnit: Map<string, LineThread[]>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, threads] of byUnit) {
    for (const t of threads) out.set(t.id, key);
  }
  return out;
}

/** One merged row's base units drawn as head ones, and its base block's
 * unit text index (`lib/renderedMerge.ts`) to find a match's unit by. */
export interface HiddenBaseUnits {
  index: UnitTextSegment[];
  units: Set<number>;
}

/** Issue #229 d5/d6: per row the Unified layout draws as a merged table or
 * list, the base units it draws once, as head ones (`MergePlan.baseTwin`) —
 * a base match in one isn't drawn, its head twin is, so it's left out of the
 * navigation ({@link isHiddenBaseOffset}) — the "N matches" counts still
 * count it (§20: counts take every match), the same as d2's whitespace-row
 * LEFT matches. `indexOf` is `unitTextIndex` (a DOM parse; a test passes its
 * own). */
export function renderedBaseHidden(
  rows: readonly RenderedRow[],
  diffRows: readonly DiffRow[],
  indexOf: (block: RenderedBlock, unitTag: 'tr' | 'li') => UnitTextSegment[],
): Map<number, HiddenBaseUnits> {
  const out = new Map<number, HiddenBaseUnits>();
  rows.forEach((row, rowIndex) => {
    const plan = unifiedBlockMerge(row, diffRows);
    if (!plan || !row.base) return;
    out.set(rowIndex, { index: indexOf(row.base, unitTagOf(plan)), units: new Set(plan.baseTwin.keys()) });
  });
  return out;
}

/** Whether a base match starting at `start` is in a unit drawn as a head one. */
export function isHiddenBaseOffset(hidden: HiddenBaseUnits, start: number): boolean {
  const pos = unitOfOffset(hidden.index, start);
  return pos !== null && hidden.units.has(pos.unit);
}

/**
 * Issue #347 (docs/design.md §24): Claude's suggestions are NOT searched, but
 * a row that holds one is pinned out of a hunk gap by `SplitDiff.tsx`
 * (`commentPinnedRows`, regardless of `hideComments`), so the "is this row
 * displayed" reproduction has to pin it too. `suggestions` are the file's
 * open, current ones; same `placeSuggestions` the renderer uses.
 */
export function rawSuggestionPinnedRows(suggestions: readonly Suggestion[], diffRows: readonly DiffRow[]): number[] {
  return suggestions.length > 0 ? [...placeSuggestions(suggestions, diffRows).keys()] : [];
}

/**
 * Issue #774 (docs/design.md §41): the same for question threads — never
 * searched, but `SplitDiff.tsx`'s `commentPinnedRows` pins the row under a
 * card out of a hunk gap (regardless of `hideComments`). `threads` are the
 * file's current ones; same `placeQuestions` the renderer uses.
 */
export function rawQuestionPinnedRows(threads: readonly QuestionThread[], diffRows: readonly DiffRow[]): number[] {
  return threads.length > 0 ? [...placeQuestions(threads, diffRows).keys()] : [];
}

/** {@link rawQuestionPinnedRows} for the rendered view, like
 * {@link renderedSuggestionPinnedRows}: pinned only while `!hideComments`. */
export function renderedQuestionPinnedRows(
  threads: readonly QuestionThread[],
  collapsedRows: RenderedRow[],
  diffRows: readonly DiffRow[],
  unified: boolean,
  hideComments: boolean,
): number[] {
  if (hideComments || threads.length === 0) return [];
  const raw = placeRenderedQuestions(threads, collapsedRows, diffRows);
  const byUnit = unified && raw.size > 0 ? unifyRenderedByUnit(raw, collapsedRows, diffRows) : raw;
  return [...byUnit.keys()].map((key) => parseRenderedUnitKey(key).rowIndex);
}

/**
 * Issue #427 (docs/design.md §29): the same for CI annotations — never searched, but the row
 * under which a card sits is pinned out of a gap by `SplitDiff.tsx` (regardless of
 * `hideComments`). Raw only: the rendered diff shows no annotations. `annotations` are the file's.
 */
export function rawAnnotationPinnedRows(annotations: readonly CheckAnnotation[], diffRows: readonly DiffRow[]): number[] {
  return annotations.length > 0 ? [...placeAnnotations(annotations, diffRows).keys()] : [];
}

/**
 * {@link rawSuggestionPinnedRows} for the rendered view: `RenderedDiff.tsx`'s
 * `pinnedRowIndices` pins a suggestion's unit row only while `!hideComments`,
 * keyed the same way as its threads (`placeRenderedSuggestions`, re-keyed for
 * Unified). `collapsedRows` are the mermaid-collapsed rows placement runs on.
 */
export function renderedSuggestionPinnedRows(
  suggestions: readonly Suggestion[],
  collapsedRows: RenderedRow[],
  diffRows: readonly DiffRow[],
  unified: boolean,
  hideComments: boolean,
): number[] {
  if (hideComments || suggestions.length === 0) return [];
  const raw = placeRenderedSuggestions(suggestions, collapsedRows, diffRows);
  const byUnit = unified && raw.size > 0 ? unifyRenderedByUnit(raw, collapsedRows, diffRows) : raw;
  return [...byUnit.keys()].map((key) => parseRenderedUnitKey(key).rowIndex);
}

/** `placeRenderedThreads(...).byUnit` in the layout the rendered diff is
 * drawn in — Issue #229 (docs/design.md §2 "Unified 表示" "描画差分"): in
 * Unified, `RenderedDiff.tsx` draws a really-same unchanged pair once and
 * keeps that pair's base-side threads in the head unit's popover
 * (`lib/unified.ts`'s `unifyRenderedByUnit`), so s6's "is its popover the
 * open one" has to compare against the same keys. `rows` are the
 * mermaid-collapsed rows placement ran on. Split: `byUnit` as is. */
export function renderedByUnitForLayout(
  byUnit: Map<string, LineThread[]>,
  rows: readonly RenderedRow[],
  diffRows: readonly DiffRow[],
  unified: boolean,
): Map<string, LineThread[]> {
  return unified && byUnit.size > 0 ? unifyRenderedByUnit(byUnit, rows, diffRows) : byUnit;
}

/**
 * The pure decision behind `useSearch`'s own `isCommentDisplayed` callback
 * (p5 review fix, 2026-09-26, #131 — factored out so it's testable without
 * mounting the hook, same reasoning as every other function in this file):
 * whether comment match `m` is CURRENTLY DISPLAYED — docs/design.md §20
 * "検索" "範囲" "s4"/"s5"/"s6". `thread` is the already-resolved `Thread`
 * `m.threadId` names (`undefined` if it isn't loaded, or genuinely gone —
 * treated as "not displayed", same as everything else here). `lineDisplayed`
 * is the caller's own `isLineDisplayed(m.path, m.mode, m.row)` result —
 * passed in already resolved rather than as a callback, since an INLINE
 * match is the only case that needs it at all (a `'tail'` one has no row to
 * check, and short-circuits before ever looking at it). `renderedOpenKey`/
 * `renderedThreadUnitKey` are `store.ts`'s `versionedOpenPopoverKey(
 * renderedOpenPopover.get(m.path), version)`/`lib/renderedComments.ts`'s
 * `renderedThreadUnitKeys(...).get(m.threadId)` respectively — both only
 * ever consulted for a rendered-mode match. `renderedOpenKey` is `string |
 * null | undefined` (not just `string | undefined`) since `null` is
 * `versionedOpenPopoverKey`'s own "no entry, or a stale one" return value —
 * treated identically to `undefined` below (both simply fail the `!==`
 * check with a real key).
 *
 * In order:
 * 1. No `thread` at all → not displayed.
 * 2. s4: the card's own EFFECTIVE fold (`threadFolds.get(id) ?? thread.resolved`
 *    — the same formula `ThreadCard`'s own caller computes) hides the full
 *    body regardless of placement, inline or tail alike.
 * 3. A `'tail'` match: s5 — displayed exactly when the file's tail block
 *    itself isn't manually collapsed (`tailFolds`); never gated on
 *    `lineDisplayed` at all (a tail card has no row to check). An
 *    `'outdated'` match (Issue #42) is the same, against the "Outdated"
 *    block — which defaults CLOSED, so it's displayed only when
 *    `outdatedOpen` says `true` for the file.
 * 4. An INLINE match not currently displayed as a row (s1/s2/s3, gap/fold/
 *    run) → not displayed.
 * 5. A `'rendered'` INLINE match additionally needs s6: its own unit's
 *    popover has to be the one currently open (`renderedOpenKey` matching
 *    `renderedThreadUnitKey` exactly — both present, and equal).
 * 6. `hiddenByQuestionTab` (see {@link commentHiddenByQuestionTab}): the
 *    thread's line shows its `✦ Questions` tab, so the comment is not drawn.
 */
export function resolveCommentDisplayed(
  m: CommentSearchMatch,
  thread: Thread | undefined,
  threadFolds: Map<string, boolean>,
  tailFolds: Map<string, boolean>,
  lineDisplayed: boolean,
  renderedOpenKey: string | null | undefined,
  renderedThreadUnitKey: string | undefined,
  outdatedOpen: ReadonlyMap<string, boolean>,
  hiddenByQuestionTab = false,
): boolean {
  if (!thread) return false;
  if (threadFolds.get(m.threadId) ?? thread.resolved) return false; // s4
  if (m.location === 'file') return true; // Issue #801: the "File comments" section is always open (a file / `c` gate is `filterNavigable`'s)
  if (m.location === 'outdated') return outdatedOpen.get(m.path) ?? false; // Issue #42
  if (m.location === 'tail') return !(tailFolds.get(m.path) ?? false); // s5
  if (!lineDisplayed) return false; // s1/s2/s3, inline's own row
  if (hiddenByQuestionTab) return false; // Issue #774
  if (m.mode === 'rendered') {
    // s6: a rendered inline comment only shows inside its own popover.
    if (!renderedOpenKey || !renderedThreadUnitKey || renderedOpenKey !== renderedThreadUnitKey) return false;
  }
  return true;
}

/**
 * Issue #774 (docs/design.md §41 "行の下のタブ"): whether an inline comment
 * match sits behind the `✦ Questions` tab of its line, i.e. the line's side
 * has a current question thread and the tab chosen there is Questions. Only
 * Split / Unified (`'raw'`): a Rendered popover's tab follows several keys and
 * is not looked at here.
 */
export function commentHiddenByQuestionTab(
  m: Pick<CommentSearchMatch, 'path' | 'mode' | 'location'>,
  thread: Pick<LineThread, 'side' | 'line'>,
  questions: readonly Pick<QuestionThread, 'side' | 'line'>[] | undefined,
  cardTabs: Readonly<Record<string, { tab: 'comment' | 'question'; seq: number; place?: string }>>,
  canHaveQuestionsTab = false,
  draftTab: 'comment' | 'question' | null = null,
): boolean {
  if (m.mode !== 'raw' || m.location !== 'inline' || thread.line === null) return false;
  const line = thread.line;
  const asked = (questions ?? []).filter((q) => q.side === thread.side && q.line === line).length;
  // Issue #1007: a place with comments only has the Questions tab too (where `CardTabs` gets `newDraft`).
  if (!canHaveQuestionsTab && asked === 0) return false;
  // The same rule `CardTabs` draws by: a side with no threads is shown only while its draft is open (`draftTab`).
  // The diff's own place: it holds the editor when `draftTab` is set, and then follows only choices made in the diff.
  const chosen = resolveCardTab(cardTabs, [cardTabKey(m.path, thread.side, line)], undefined, { place: undefined, editorTab: draftTab });
  return shownCardTab(chosen, { comment: 1, question: asked }, draftTab) === 'question';
}

/** How long a keystroke waits before it actually reruns the search —
 * docs/design.md §20 "検索". Only `searchQuery` is debounced (`Aa`/`.*`
 * apply immediately) — see `debouncedQuery` below. */
const SEARCH_DEBOUNCE_MS = 150;

/** A file's own header text plus its FILE NAME matches, converted to
 * `SearchMatch`es — 段階 2a "a1". Independent of whether the file's DIFF
 * BODY is even searched (too_large/binary/an image, or `/diffs` simply
 * hasn't returned this file's own entry yet) — the header text comes
 * straight from `FileEntry.kind` (`useFiles`, always loaded regardless of
 * `/diffs`), never from the diff itself. */
export function fileNameMatchesFor(path: string, entry: FileEntry | undefined, compiled: OkCompiled): FileNameSearchMatch[] {
  const renameFrom = entry && entry.kind.type === 'renamed' ? entry.kind.from : null;
  const headerText = fileHeaderText(path, renameFrom);
  // Memoized by (query, path, header text) so a rebuild that changes nothing
  // hands back the SAME match objects — `useStableColumn` compares by
  // reference, and a search term matching file names would otherwise make
  // every fold toggle look like a new column.
  let perQuery = fileNameMatchCache.get(compiled);
  if (!perQuery) {
    perQuery = new Map();
    fileNameMatchCache.set(compiled, perQuery);
  }
  const key = `${path}\u0000${headerText}`;
  let matches = perQuery.get(key);
  if (!matches) {
    matches = searchFileName(headerText, compiled).map((m) => toFileNameSearchMatch(path, m));
    perQuery.set(key, matches);
  }
  return matches;
}
const fileNameMatchCache = new WeakMap<OkCompiled, Map<string, FileNameSearchMatch[]>>();

/** `assembleFileMatches`' result per (body matches, file-name matches) pair,
 * so an open file whose inputs did not change gets the same array back. */
const assembledCache = new WeakMap<BodyMatches, { fileNameMatches: FileNameSearchMatch[]; matches: SearchMatch[] }>();

/** One file's own inline (row-grouped, screen order)/tail comment matches —
 * `useSearch`'s own `column` builder calls exactly one of this and
 * {@link buildRenderedCommentMatches} per file (n2, 2026-09-25 review:
 * factored out of that loop so the placement/ordering decision is a single,
 * directly-testable pure function instead of inline code no test ever
 * exercised on its own). Placement is `lib/comments.ts`'s `placeThreads` —
 * the SAME function `SplitDiff.tsx` renders from — so a comment's row/tail
 * split here can never disagree with where its card actually shows. Empty
 * `fileThreads` short-circuits before even calling `placeThreads`, matching
 * `assembleFileMatches`'s own "omit the empty case" convention. */
export function buildRawCommentMatches(
  path: string,
  fileThreads: Thread[],
  diffRows: DiffRow[],
  headMatches: boolean,
  compiled: OkCompiled,
  extractHtmlText: ExtractHtmlText,
): { inlineByRow: Map<number, CommentSearchMatch[]>; tail: CommentSearchMatch[]; file: CommentSearchMatch[] } {
  if (fileThreads.length === 0) return { inlineByRow: EMPTY_INLINE_COMMENTS, tail: EMPTY_COMMENT_LIST, file: EMPTY_COMMENT_LIST };
  const placed = placeThreads(fileThreads, diffRows, headMatches);
  const inlineByRow = commentMatchesByRow(path, 'raw', placed.inline, compiled, extractHtmlText);
  const tail = [
    ...commentMatchesForThreads(path, 'raw', diffRows.length, 'tail', placed.tail, compiled, extractHtmlText),
    ...commentMatchesForThreads(path, 'raw', diffRows.length, 'outdated', placed.outdated, compiled, extractHtmlText),
  ];
  return { inlineByRow, tail, file: fileCommentMatches(path, 'raw', placed.file, compiled, extractHtmlText) };
}

/** The "File comments" section's matches (Issue #801): `row` is `-1` (after
 * the file name, before every row). */
function fileCommentMatches(
  path: string,
  mode: 'raw' | 'rendered',
  threads: FileThread[],
  compiled: OkCompiled,
  extractHtmlText: ExtractHtmlText,
): CommentSearchMatch[] {
  return threads.length === 0 ? EMPTY_COMMENT_LIST : commentMatchesForThreads(path, mode, -1, 'file', threads, compiled, extractHtmlText);
}

/** {@link buildRawCommentMatches}'s rendered-mode counterpart.
 *
 * m2 (2026-09-25 review): placement runs against `collapseMermaidRowsCached(
 * renderedRows)`, NOT `renderedRows` as-is — a mermaid block's own per-line
 * `units` (what a raw/uncollapsed row still carries) never cover its fence
 * lines, so a thread anchored on one would resolve to no unit at all
 * (`findRenderedUnit` returning `null`) and land in `tail` here, while
 * `RenderedDiff.tsx` itself always renders from the COLLAPSED rows
 * (`useRenderedDiff`'s own `select`) and so shows that same thread INLINE,
 * on the diagram's one collapsed mark (`lib/renderedComments.ts`'s
 * `collapseMermaidUnits`/`placeRenderedThreads`'s own "M4 #128" test) — the
 * search index and the screen would disagree about where the thread even
 * IS. `collapseMermaidRowsCached` is what keeps this cheap across
 * keystrokes despite living outside `useRenderedDiff`'s own query-cache
 * `select` (see that function's own doc). LINE matches are unaffected and
 * stay on the raw rows (`useSearch`'s own column loop, and the `mode ===
 * 'rendered'` comment there) — `collapseMermaidRows` never changes a row's
 * `text`/`html` or the array's length/order, only which `units` a block
 * carries, which only placement (this function), never line search, reads.
 */
export function buildRenderedCommentMatches(
  path: string,
  fileThreads: Thread[],
  renderedRows: RenderedRow[],
  diffRows: DiffRow[],
  headMatches: boolean,
  compiled: OkCompiled,
  extractHtmlText: ExtractHtmlText,
): { inlineByRow: Map<number, CommentSearchMatch[]>; tail: CommentSearchMatch[]; file: CommentSearchMatch[] } {
  if (fileThreads.length === 0) return { inlineByRow: EMPTY_INLINE_COMMENTS, tail: EMPTY_COMMENT_LIST, file: EMPTY_COMMENT_LIST };
  const collapsedRows = collapseMermaidRowsCached(renderedRows);
  const placed = placeRenderedThreads(lineThreadsOf(fileThreads), collapsedRows, diffRows, headMatches);
  const inlineByRow = commentMatchesByRow(path, 'rendered', renderedInlineThreadsByRow(placed.byUnit), compiled, extractHtmlText);
  const tail = [
    ...commentMatchesForThreads(path, 'rendered', collapsedRows.length, 'tail', placed.tail, compiled, extractHtmlText),
    ...commentMatchesForThreads(path, 'rendered', collapsedRows.length, 'outdated', placed.outdated, compiled, extractHtmlText),
  ];
  const file = fileCommentMatches(path, 'rendered', fileThreadsOf(fileThreads), compiled, extractHtmlText);
  return { inlineByRow, tail, file };
}

// -- 段階 2b: searching an open peek's body ----------------------------------

/**
 * One depth's own body rows for peek-body search (段階 2b) — the exact same
 * `lib/peekBody.ts`'s `sliceDeclBodyRows` rule `PeekPanel.tsx`'s own
 * `useBodyRows` applies, read from the SAME react-query caches that hook
 * populates (`useFileDiff`/`useSource`) rather than fetching anything here —
 * a peek can only ever be opened on an already-displayed row, so by the time
 * its `peeksByPath` entry exists, `PeekPanel` has (almost always) already
 * populated whichever cache its body needs. `sfdByPath` is `column`'s own
 * `byPath` (this session's `/diffs` response, keyed by path) — reused here
 * since an in-diff peek target (`decl.in_diff`) is necessarily one of this
 * SAME session's files.
 *
 * A `source` read that's still in flight returns `null` for that depth (and
 * so every depth nested inside it, `assemblePeekChainMatches`'s own doc) —
 * which is the NORMAL state right after opening a peek outside the diff: the
 * `peeksByPath` write that rebuilds the column happens before the card has
 * even mounted to start its fetch. `useSearch` therefore subscribes to every
 * open chain's `source` cache entries itself (`peekSourceByPath`, disabled
 * observers — no fetch of its own) and rebuilds the column once the card's
 * fetch lands, rather than waiting for some unrelated later rebuild.
 */
function peekBodyRowsForDepth(
  sfdByPath: Map<string, SessionFileDiff>,
  sourceByPath: Map<string, SourceResponse>,
  decl: DeclRef,
): DiffRow[] | null {
  if (decl.in_diff) {
    const sfd = sfdByPath.get(decl.path);
    if (sfd && !sfd.diff.too_large && !sfd.diff.binary) {
      return sliceDeclBodyRows(decl, { kind: 'diff', rows: sfd.diff.rows });
    }
    // Not (yet) in `sfdByPath`, or unusable — fall through to `source`, same
    // as `useBodyRows`'s own `diffUnusable` branch.
  }
  const source = sourceByPath.get(decl.path);
  if (!source || source.unavailable) return null;
  return sliceDeclBodyRows(decl, { kind: 'source', text: source.text });
}

/**
 * One file's own `peeksByRow` — `assembleFileMatches`'s new 段階 2b
 * parameter — built from every chain `peeksForPath` holds (`peeksByPath.get(path)`,
 * `undefined`/empty for the overwhelming majority of files, which never open
 * a peek at all). Each chain's own matches are `lib/search.ts`'s
 * `assemblePeekChainMatches` (r2/r3: only the DRAWN portion,
 * `lib/peekChain.ts`'s `firstVisible(chain)`, in nested screen order),
 * converted to `PeekSearchMatch`es keyed by `path`/`originRow` (r4: a peek's
 * matches count toward the file the CARD is displayed in, never `depth`'s own
 * declaration's file). A `bodyRowsByDepth` cache is scoped to ONE chain (a
 * fresh `Map` per chain) rather than shared across chains — different
 * chains/depths practically never share a `(decl.path, range)` worth
 * memoizing across, and this keeps each chain's own slice trivially
 * garbage-collectible the moment its own walk finishes.
 */
function buildPeeksByRowForFile(
  sfdByPath: Map<string, SessionFileDiff>,
  sourceByPath: Map<string, SourceResponse>,
  path: string,
  peeksForPath: Map<number, PeekChain> | undefined,
  compiled: OkCompiled,
): Map<number, PeekSearchMatch[]> {
  if (!peeksForPath || peeksForPath.size === 0) return EMPTY_PEEKS_BY_ROW;
  const out = new Map<number, PeekSearchMatch[]>();
  for (const [originRow, chain] of peeksForPath) {
    const startDepth = firstVisible(chain);
    const bodyRowsCache = new Map<number, DiffRow[] | null>();
    const bodyRowsByDepth = (depth: number): DiffRow[] | null => {
      if (bodyRowsCache.has(depth)) return bodyRowsCache.get(depth)!;
      const link = chain[depth];
      const rows = link ? peekBodyRowsForDepth(sfdByPath, sourceByPath, link.decl) : null;
      bodyRowsCache.set(depth, rows);
      return rows;
    };
    const raw = assemblePeekChainMatches(chain, startDepth, bodyRowsByDepth, compiled);
    if (raw.length > 0) out.set(originRow, raw.map((m) => toPeekSearchMatch(path, originRow, m)));
  }
  return out;
}

/**
 * Builds the search state for the currently selected session.
 * `extractHtmlTextOverride` is injectable purely so a test can swap it out;
 * by default the hook uses `themedExtractHtmlText(useTheme())`, the real
 * `<template>`-based extractor over the html with the other theme's
 * `#gh-*-mode-only` elements removed (#188) — this hook otherwise runs in
 * the browser.
 */
export function useSearch(sessionId: number | undefined, extractHtmlTextOverride?: ExtractHtmlText): UseSearchResult {
  const theme = useTheme();
  const extractHtmlText = extractHtmlTextOverride ?? themedExtractHtmlText(theme);
  const searchOpen = useAppStore((s) => s.searchOpen);
  const query = useAppStore((s) => s.searchQuery);
  const caseSensitive = useAppStore((s) => s.searchCaseSensitive);
  const regexOn = useAppStore((s) => s.searchRegex);
  const current = useAppStore((s) => s.searchCurrent);
  const setSearchCurrent = useAppStore((s) => s.setSearchCurrent);
  const globalRendered = useAppStore(selectRendered);
  const svgRendered = useAppStore((s) => s.svgRendered);
  const lfsFallback = useAppStore((s) => s.lfsFallback);
  const hideViewed = useAppStore((s) => s.hideViewed);
  // Issue #229: the layout decides which LEFT matches have a line of their own.
  const diffLayout = useAppStore(selectShownDiffLayout);
  // docs/design.md §20 "検索" 段階 2a "b3": every thread match is skipped
  // outright while comments are hidden, kept simple ("b3": "hideComments
  // （`c`）が on の間：全スレッド").
  const hideComments = useAppStore((s) => s.hideComments);
  // The open new line draft's place and mode as one string (not the draft: it changes with every keystroke).
  const newDraftAt = useAppStore((s) => {
    const d = s.commentDraft;
    if (!d || d.card || d.subject !== 'line') return '';
    // A reply / edit holds its editor under Comments (`CardTabs`), so it is "comment" here.
    return d.commentId === null && d.replyToThreadId === null ? `${cardTabKey(d.path, d.side, d.line)}\0${d.mode}` : (d.origin ?? 'diff') === 'diff' && d.noteSurface === undefined ? `${cardTabKey(d.path, d.side, d.line)}\0reply` : '';
  });
  // 2026-09-25 review, #131 (docs/design.md §20 "検索" "範囲"): every one of
  // these now feeds `isLineDisplayed`/`isCommentDisplayed` below — the same
  // store-held UI state `SplitDiff.tsx`/`RenderedDiff.tsx`/
  // `FileDiffSection.tsx` themselves render from, so a match's navigability
  // can never disagree with what's actually on screen (this module's own top
  // doc comment). Whole maps, not per-path lookups — this hook works over
  // every file in the session, not one at a time.
  const declFolds = useAppStore((s) => s.declFolds);
  const gapExpanded = useAppStore((s) => s.gapExpanded);
  const renderedExpandedRowsByPath = useAppStore((s) => s.renderedExpandedRows);
  const renderedOpenPopoverByPath = useAppStore((s) => s.renderedOpenPopover);
  const threadFolds = useAppStore((s) => s.threadFolds);
  const tailFolds = useAppStore((s) => s.tailFolds);
  const outdatedOpen = useAppStore((s) => s.outdatedOpen);
  const cardTabs = useAppStore((s) => s.cardTabs);
  // 段階 2b (docs/design.md §20 "検索" 段階 2b "範囲"): every open peek chain,
  // by path — a peek's own body CONTENT (not just its displayed-ness) is
  // exactly what `column`'s own peek-matching depends on, so a change here
  // (any open/close/nest, at any depth, of any chain) rebuilds the whole
  // column, same as a push does.
  const peeksByPath = useAppStore((s) => s.peeksByPath);
  // Issue #113 s2 (docs/design.md §6 "検索"): which `since_viewed` units the
  // reader has switched to `from base` — same store slice `SplitDiff.tsx`
  // reads, feeding `displayedByPath` below (a unit's OWN active/from-base
  // state decides whether its rows are searched as `from viewed` or plain).
  const sinceViewedVsBase = useAppStore((s) => s.sinceViewedVsBase);

  // The bar's own `<input>` is bound straight to `query` (the store value)
  // and so updates on every keystroke with no delay — only the SEARCH
  // ITSELF (the regex compile below, and so the whole column) runs off this
  // debounced copy instead, so a fast typist doesn't re-scan the whole
  // session's diff on every single keystroke. Aa/`.*` (`caseSensitive`/
  // `regexOn`) are deliberately NOT debounced — flipping a toggle is one
  // discrete action, not a stream of keystrokes, so there's nothing to
  // coalesce.
  const [debouncedQuery, setDebouncedQuery] = useState(query);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  const filesQuery = useFiles(sessionId);
  // Same order as the diff pane/tree (dirs-first, alphabetical). Includes
  // every file (folded gaps, hidden-by-Viewed, collapsed) — none of that is
  // filtered out here (the "hidden" filter runs later, over `column.matches`
  // — see `navColumn` below). Stabilized (see `useStablePaths`'s own doc) so
  // a Viewed toggle alone doesn't ripple into a full column rebuild.
  const rawOrderedPaths = useMemo(
    () => flattenFiles(buildFileTree(filesQuery.data ?? [])).map((f) => f.path),
    [filesQuery.data],
  );
  const orderedPaths = useStablePaths(rawOrderedPaths);

  const fileByPath = useMemo(() => {
    const map = new Map<string, FileEntry>();
    for (const f of filesQuery.data ?? []) map.set(f.path, f);
    return map;
  }, [filesQuery.data]);

  // Issue #113 s2 (docs/design.md §6 "検索"): every path with at least one
  // `since_viewed` candidate (`DeclSummary.since_viewed`). Review a2:
  // `enabled: searchOpen`, not `false` — while the bar is open, this hook
  // fetches these itself (same `useQueries` shape as `peekSourceData`
  // above, just genuinely triggering the request rather than only
  // subscribing) rather than depending on `FileDiffSection.tsx`'s own
  // `useSinceViewedDiff` having already fetched a candidate file's diff
  // (most files matching a search are never actually scrolled into view at
  // all) — otherwise a candidate file that's never been opened would keep
  // reading as plain base-diff visibility for search even though it
  // genuinely has a `from viewed` unit. Harmless in cost: `staleTime: Infinity`
  // means every one of these is a one-time fetch per session per file, the
  // SAME cache entry `FileDiffSection.tsx` would otherwise have populated
  // anyway, and it only happens at all while the bar is open.
  const sinceViewedPaths = useMemo(() => {
    const paths: string[] = [];
    for (const f of filesQuery.data ?? []) {
      if ((f.since_viewed && f.decls == null) || f.decls?.some((d) => d.since_viewed)) paths.push(f.path);
    }
    return paths;
  }, [filesQuery.data]);
  const sinceViewedData = useQueries({
    queries: sinceViewedPaths.map((p) => ({
      ...sinceViewedQueryOptions(sessionId ?? -1, p),
      enabled: searchOpen,
    })),
    combine: combineSinceViewedData,
  });
  const sinceViewedByPath = useMemo(() => {
    const map = new Map<string, SinceViewedResponse>();
    sinceViewedPaths.forEach((p, i) => {
      const data = sinceViewedData[i];
      if (data) map.set(p, data);
    });
    return map;
  }, [sinceViewedPaths, sinceViewedData]);

  const compiled = useMemo(
    () => compileSearch({ query: debouncedQuery, caseSensitive, regex: regexOn }),
    [debouncedQuery, caseSensitive, regexOn],
  );

  // Enabled only while the bar is open AND the (debounced) query is
  // non-empty — `SearchBar.tsx`'s own `useAllDiffs` call is `enabled: false`
  // unconditionally (it only reads this same cache), so THIS is the one
  // instance that actually triggers the `/diffs` fetch. A closed bar has no
  // next/prev trigger at all (Enter/Shift+Enter only exist inside the bar's
  // own input, and F3/Shift+F3 have no key assignment — docs/design.md §20
  // "検索" "キー"), so there's no closed-bar fetch to account for here
  // either.
  const enabled = searchOpen && debouncedQuery.length > 0;
  const allDiffs = useAllDiffs(sessionId, enabled);
  // Every distinct declaration path an open chain DRAWS (depth >=
  // `firstVisible`, the same subset `buildPeeksByRowForFile` walks) — the
  // `source` cache entries `peekBodyRowsForDepth` may read. Sorted so an
  // unrelated reshape that keeps the same set doesn't churn the observers.
  const peekSourcePaths = useMemo(() => {
    const paths = new Set<string>();
    // Entries stamped with another version than the file's current `rows`
    // (#149 e1) read as empty everywhere, so they need no `source` either.
    const versionByPath = new Map((allDiffs.data?.files ?? []).map((f) => [f.path, rawRowsSignature(f.diff.rows)]));
    for (const [path, entry] of peeksByPath) {
      if (versionedPeeks(entry, versionByPath.get(path) ?? null) !== entry.chains) continue;
      for (const chain of entry.chains.values()) {
        for (let d = firstVisible(chain); d < chain.length; d++) paths.add(chain[d]!.decl.path);
      }
    }
    return [...paths].sort();
  }, [peeksByPath, allDiffs.data]);
  // docs/design.md §28: a commit's search snapshot is decided by its SHA.
  const diffSource = useDiffSource();
  const diffCommit = diffScopeOf(diffSource);
  const diffReadOnly = diffSource.readOnly;
  const lspScope = useLspScope();
  const qc = useQueryClient();
  // A push invalidates `/diffs` (`api/events.ts`) — `allDiffs.isStale`
  // itself is unreliable here (`isAllDiffsInvalidated`'s own doc: a query
  // OBSERVER built with `enabled: false`, which this one is whenever the
  // bar is closed, always reports `isStale: false` regardless of the
  // underlying query's real state in TanStack Query v5), so this reads the
  // query CLIENT's own state directly instead.
  const dataInvalidated = isAllDiffsInvalidated(qc, sessionId, diffCommit);
  // 段階 2b: the `source` bodies `peekBodyRowsForDepth` reads, SUBSCRIBED to
  // rather than read once off the query client — a peek outside the diff is
  // ALWAYS still loading at the moment its `peeksByPath` write rebuilds
  // `column` (its card hasn't even mounted to start the fetch yet), so a
  // one-off `getQueryData` read would leave its body unsearched until some
  // unrelated later rebuild. In Commits these are the commit's own `source`
  // entries (`['commit', id, sha, 'source', path]`, §28). `enabled: false`: subscribe only —
  // `PeekPanel.tsx`'s own `useSource` is what fetches (and only for a depth
  // that actually needs `source`); this just re-renders when that data
  // lands. `combineSourceData` keeps only `data`, and TanStack Query
  // structurally shares a `combine` result (`replaceEqualDeep`), so a status
  // flip alone (fetching → success with the same data, ...) hands back the
  // SAME array and doesn't rebuild `column`.
  const peekSourceData = useQueries({
    queries: peekSourcePaths.map((p) => ({ ...sourceQueryOptions(sessionId ?? -1, p, lspScope.commit), ...(lspScope.available ? {} : { queryKey: readOnlyKey(true, keys.source(sessionId ?? -1, p)) }), enabled: false })),
    combine: combineSourceData,
  });
  const peekSourceByPath = useMemo(() => {
    const map = new Map<string, SourceResponse>();
    peekSourcePaths.forEach((p, i) => {
      const data = peekSourceData[i];
      if (data) map.set(p, data);
    });
    return map;
  }, [peekSourcePaths, peekSourceData]);

  // docs/design.md §20 "検索" 段階 2a "b1": comment matches exist only for a
  // `pull_request` session, and only once its threads are loaded.
  // `useSession`/`useThreads` are both self-fetched, TanStack-Query-deduped
  // reads against the SAME cache keys other components already populate —
  // `DiffView.tsx` itself already calls `useThreads(sessionId, isPullRequest)`
  // UNCONDITIONALLY for the whole session (not gated on the bar, or on any
  // file being expanded), so this call never triggers a fetch of its own; it
  // only ever reads back whatever's already in the query cache. Gated on
  // `isPullRequest` alone (not also `enabled`/the bar being open) for exactly
  // that reason — there is no fetch here to gate in the first place, unlike
  // `/diffs` above (`allDiffs`), which genuinely is this hook's own.
  const sessionInfo = useSession(sessionId);
  const isPullRequest = sessionInfo.data?.kind.type === 'pull_request';
  const sessionHeadSha = sessionInfo.data?.head_sha;
  const threadsQuery = useThreads(sessionId, isPullRequest === true);
  // n5 (2026-09-25 review): the SAME expression `SplitDiff.tsx`/
  // `RenderedDiff.tsx`/`FileDiffSection.tsx` each compare their own threads
  // against `sessionHeadSha` with — kept textually identical rather than
  // adding this hook's own "what if `sessionHeadSha` itself isn't loaded yet"
  // branch, which never actually diverges from this in practice (`threadsQuery`
  // can't have `data` before `sessionInfo.data` does either, since `isPullRequest`
  // needs it first) and would just be one more thing to keep in sync by hand.
  const commentsHeadMatches = threadsQuery.data ? threadsQuery.data.head_sha === sessionHeadSha : true;
  // Issue #347: the open, current suggestions per file — only to reproduce
  // which rows they pin (never searched). Same cache and the same
  // `isSuggestionCurrent` the cards use.
  const suggestionsQuery = useSuggestions(sessionId);
  const sessionMergeBaseSha = sessionInfo.data?.merge_base_sha;
  const suggestionsByPath = useMemo(() => {
    const map = new Map<string, Suggestion[]>();
    if (sessionHeadSha === undefined || sessionMergeBaseSha === undefined) return map;
    const session = { head_sha: sessionHeadSha, merge_base_sha: sessionMergeBaseSha };
    for (const sg of suggestionsQuery.data?.suggestions ?? []) {
      if (!isPlaceableSuggestion(sg, session)) continue;
      const arr = map.get(sg.path);
      if (arr) arr.push(sg);
      else map.set(sg.path, [sg]);
    }
    return map;
  }, [suggestionsQuery.data, sessionHeadSha, sessionMergeBaseSha]);
  // Issue #774: the current question threads per file — same purpose, same
  // `isQuestionCurrent` the cards use.
  const questionsQuery = useQuestions(sessionId);
  const questionsByPath = useMemo(() => {
    const map = new Map<string, QuestionThread[]>();
    if (sessionHeadSha === undefined || sessionMergeBaseSha === undefined) return map;
    const session = { head_sha: sessionHeadSha, merge_base_sha: sessionMergeBaseSha };
    const paths = new Set((questionsQuery.data?.threads ?? []).map((t) => t.path));
    for (const path of paths) map.set(path, placeableQuestions(questionsQuery.data?.threads ?? [], session, path));
    return map;
  }, [questionsQuery.data, sessionHeadSha, sessionMergeBaseSha]);
  const annotationsByPath = useSessionAnnotations(sessionId).byPath;
  const threadsByPath = useMemo(() => {
    const map = new Map<string, Thread[]>();
    for (const t of threadsQuery.data?.threads ?? []) {
      let arr = map.get(t.path);
      if (!arr) {
        arr = [];
        map.set(t.path, arr);
      }
      arr.push(t);
    }
    return map;
  }, [threadsQuery.data]);

  // -- navigability ("範囲": 今表示されていないものは飛ばす) ------------------

  // Live per-file review state (viewed/collapsed/hideViewed) — recomputed
  // on every Viewed/collapsed toggle (`filesQuery.data` gets a new identity
  // then). Since Issue #803 `scan` below reads these too (a collapsed /
  // `h`-hidden file's body stays out of the column, and the cap counts only
  // navigable matches), so such a toggle rebuilds the column — cheaply:
  // every file's body search and displayed rows are cached per file.
  //
  // Two separate predicates (段階 2a "a3"): a `'fileName'` match is
  // navigable even in a COLLAPSED file (its header is still visible) — only
  // `h` hides it — while a `'line'`/`'comment'` match needs the STRICTER
  // "collapsed OR `h`-hidden" check `filterNavigable` already applied in
  // 段階 1.
  const isFileCollapsedOrHidden = useCallback(
    (path: string): boolean => {
      const f = fileByPath.get(path);
      if (!f) return false;
      return f.collapsed || isHiddenByViewed(f, hideViewed);
    },
    [fileByPath, hideViewed],
  );
  const isFileHiddenByViewedOnly = useCallback(
    (path: string): boolean => {
      const f = fileByPath.get(path);
      return f ? isHiddenByViewed(f, hideViewed) : false;
    },
    [fileByPath, hideViewed],
  );

  // Structural declaration data (segments, needed to find which unit covers
  // a given row, and fed into `computeRawDisplayedRows`/
  // `computeRenderedDisplayedRows` below) — from `allDiffs.data`, so this
  // only changes on a push, never on a Viewed/collapsed toggle (unlike
  // `fileByPath` above, whose `DeclSummary`s carry the LIVE
  // viewed/changed_since_viewed flags `livePatchedDecls` prefers —
  // `allDiffs.data`'s own `DeclEntry`s are a push-time snapshot and don't get
  // optimistically patched the way `useFiles`'s `FileEntry.decls` does).
  const declStructureByPath = useMemo(() => {
    const map = new Map<string, DeclStructure>();
    for (const f of allDiffs.data?.files ?? []) {
      map.set(f.path, { decls: f.diff.decls ?? EMPTY_DECLS, diffRows: f.diff.rows, renderedRows: f.rendered?.rows ?? EMPTY_RENDERED_ROWS });
    }
    return map;
  }, [allDiffs.data]);

  const liveSummaryFor = useCallback(
    (path: string, key: string): DeclSummary | undefined => fileByPath.get(path)?.decls?.find((d) => d.key === key),
    [fileByPath],
  );

  // Each file's own per-CONTENT signature — the version tag `store.ts`'s
  // `gapExpanded`/`renderedExpandedRows`/`renderedOpenPopover` entries are
  // stamped with by whichever of `SplitDiff.tsx`/`RenderedDiff.tsx` wrote
  // them (see those fields' own docs) — read back here so a STALE entry
  // (recorded against rows a push has since replaced) is treated as empty
  // rather than misapplied to the new `rows`/`rendered.rows`. `raw`/
  // `rendered` are SEPARATE signatures (`lib/rowsSignature.ts`'s
  // `rawRowsSignature`/`renderedRowsSignature`) since `gapExpanded` and
  // `renderedExpandedRows`/`renderedOpenPopover` index into two DIFFERENT row
  // spaces for the same file (`diff.rows` vs `rendered.rows`) — a Markdown
  // file's raw and rendered content can each change independently of the
  // other (well, not really — they're the same underlying diff — but they're
  // still two distinct arrays with their own signatures). `rendered: null`
  // for a non-Markdown file (nothing to version there at all).
  //
  // b3 rework v2 (2026-09-26 review, #131): an earlier version of this used
  // `FileDiff.head_sha` instead — simple, and carried identically by every
  // endpoint, but SESSION-wide, so it invalidated every file's row-indexed UI
  // state on ANY push, even one that never touched a given file — regressing
  // the very "an unchanged file keeps its opened gaps/runs/popover across a
  // push" behavior the store lift was meant to preserve. See
  // `lib/rowsSignature.ts`'s own top doc for the full reasoning.
  const fileVersionByPath = useMemo(() => {
    const map = new Map<string, { raw: string; rendered: string | null }>();
    for (const f of allDiffs.data?.files ?? []) {
      map.set(f.path, {
        raw: rawRowsSignature(f.diff.rows),
        rendered: f.rendered ? renderedRowsSignature(f.rendered.rows) : null,
      });
    }
    return map;
  }, [allDiffs.data]);

  // One file's "which rows are CURRENTLY DISPLAYED" (docs/design.md §20
  // "検索" "範囲" "s1"/"s2"/"s3"), plus (rendered only) which thread has which
  // popover unit key ("s6"). Called by `scan` below only for a file that is
  // open (not collapsed / `h`-hidden) and has a body match, so this stays
  // bounded by what the search itself touches rather than doing an O(rows)
  // pass over every file.
  // p1 review fix (2026-09-26, #131): per-FILE memoization —
  // `scan` reruns on every debounced keystroke even when NOT ONE relevant
  // navigability input changed, which would otherwise redo this whole
  // O(rows-of-every-matching-file) computation each time, not just on every
  // fold/gap/toggle. `displayedByPathCache` instead remembers, per
  // `SessionFileDiff`, the exact values this computation actually read last
  // time for it (`declFolds`/`gapExpanded`/`renderedExpandedRows`/
  // `fileThreads`/the live `FileEntry`, plus the global scalars — see that
  // cache's own doc) and reuses its prior RESULT verbatim when every one of
  // them is still reference-equal (`===`) — a query-only change (typing,
  // `Aa`/`.*`) touches none of those, so it hits every file's cache for
  // free; a fold/gap/Viewed toggle only invalidates the (typically one) file
  // it actually touched.
  const displayedFor = useCallback(
    (path: string, sfd: SessionFileDiff): DisplayedEntry => {
    const declFoldsForPath = declFolds.get(path) ?? EMPTY_DECL_FOLDS;
    const fileVersion = fileVersionByPath.get(path);
    const gapExpandedForPath = versionedRanges(gapExpanded.get(path), fileVersion?.raw ?? null);
    const renderedExpandedForPath = versionedExpandedRows(renderedExpandedRowsByPath.get(path), fileVersion?.rendered ?? null);
    const fileThreads = threadsByPath.get(path) ?? EMPTY_THREADS;
    const fileSuggestions = suggestionsByPath.get(path) ?? EMPTY_SUGGESTIONS;
    const fileQuestions = questionsByPath.get(path) ?? EMPTY_QUESTIONS;
    const fileAnnotations = annotationsByPath.get(path) ?? EMPTY_ANNOTATIONS;
    const fileEntry = fileByPath.get(path);
    const sinceViewedResponseForPath = sinceViewedByPath.get(path);
    const cached = displayedByPathCache.get(sfd);
    if (
      cached &&
      cached.declFolds === declFoldsForPath &&
      cached.gapExpanded === gapExpandedForPath &&
      cached.renderedExpandedRows === renderedExpandedForPath &&
      cached.fileThreads === fileThreads &&
      cached.fileSuggestions === fileSuggestions &&
      cached.fileQuestions === fileQuestions &&
      cached.fileAnnotations === fileAnnotations &&
      cached.fileEntry === fileEntry &&
      cached.hideViewed === hideViewed &&
      cached.hideComments === hideComments &&
      cached.globalRendered === globalRendered &&
      cached.commentsHeadMatches === commentsHeadMatches &&
      cached.sinceViewedVsBase === sinceViewedVsBase &&
      cached.sinceViewedResponse === sinceViewedResponseForPath &&
      cached.diffLayout === diffLayout &&
      cached.theme === theme
    ) {
      return cached.result;
    }
    const structure = declStructureByPath.get(path);
    const decls = livePatchedDecls(path, structure?.decls ?? EMPTY_DECLS, liveSummaryFor);
    const mode = searchModeForFile(path, sfd.rendered !== null, globalRendered);
    let result: {
      mode: 'raw' | 'rendered';
      rows: Set<number>;
      threadUnitKeyById: Map<string, string>;
      sinceViewedLeftHidden?: Set<number>;
      lineLeftHidden?: Set<number>;
      renderedBaseHidden?: Map<number, HiddenBaseUnits>;
    };
    if (mode === 'raw') {
      // docs/design.md §20 "s1"/"s2": `SplitDiff.tsx`'s own
      // `commentPinnedRows` pins an inline thread's row regardless of
      // `hideComments` — mirrored here unconditionally too (unlike the
      // rendered branch below).
      // Placed once: feeds both `threadInlineRows` and the since-viewed gaps'
      // pinned set (Issue #1200).
      const placedThreads = fileThreads.length > 0 ? placeThreads(fileThreads, sfd.diff.rows, commentsHeadMatches).inline : undefined;
      const placedSuggestions = fileSuggestions.length > 0 ? placeSuggestions(fileSuggestions, sfd.diff.rows) : undefined;
      const placedQuestions = fileQuestions.length > 0 ? placeQuestions(fileQuestions, sfd.diff.rows) : undefined;
      const placedAnnotations = fileAnnotations.length > 0 ? placeAnnotations(fileAnnotations, sfd.diff.rows) : undefined;
      const threadInlineRows = [
        ...(placedThreads?.keys() ?? []),
        ...(placedSuggestions?.keys() ?? []),
        ...(placedQuestions?.keys() ?? []),
        ...(placedAnnotations?.keys() ?? []),
      ];
      const { rows, sinceViewedLeftHidden, lineLeftHidden } = computeRawDisplayedRows({
        diffRows: sfd.diff.rows,
        decls,
        hideViewed,
        declFolds: declFoldsForPath,
        gapExpanded: gapExpandedForPath,
        isMarkdown: isMarkdownPath(path),
        threadInlineRows,
        sinceViewedPinnedRows: sinceViewedPinnedRows({
          threads: placedThreads,
          suggestions: placedSuggestions,
          questions: placedQuestions,
          annotations: placedAnnotations?.keys(),
        }),
        sinceViewedUnits: sinceViewedActiveUnits(
          decls,
          sinceViewedResponseForPath,
          sfd.diff.head_sha,
          sinceViewedVsBase,
          path,
          declFoldsForPath,
          { sinceViewed: (fileEntry?.since_viewed ?? false) && fileEntry?.decls == null, rowCount: sfd.diff.rows.length },
        ),
        unified: diffLayout === 'unified',
      });
      result = { mode, rows, threadUnitKeyById: EMPTY_THREAD_UNIT_KEYS, sinceViewedLeftHidden, lineLeftHidden };
    } else {
      const renderedRows = sfd.rendered!.rows;
      // m2 (`buildRawCommentMatches`'s own doc): placement (not line
      // search) needs the mermaid-COLLAPSED rows to agree with
      // `RenderedDiff.tsx`'s own placement.
      const collapsedRows = collapseMermaidRowsCached(renderedRows);
      const placedByUnit =
        fileThreads.length > 0
          ? placeRenderedThreads(lineThreadsOf(fileThreads), collapsedRows, sfd.diff.rows, commentsHeadMatches).byUnit
          : EMPTY_BY_UNIT;
      // Issue #229: the same re-keying `RenderedDiff.tsx` does.
      const byUnit = renderedByUnitForLayout(placedByUnit, collapsedRows, sfd.diff.rows, diffLayout === 'unified');
      // docs/design.md §20 "s1"/"s2"/"s3": `RenderedDiff.tsx`'s own
      // `pinnedRowIndices` pins an inline thread's row only while
      // `!hideComments` — unlike raw's, no carve-out.
      const threadUnitRows = [
        ...(hideComments ? [] : [...byUnit.keys()].map((key) => parseRenderedUnitKey(key).rowIndex)),
        ...renderedSuggestionPinnedRows(fileSuggestions, collapsedRows, sfd.diff.rows, diffLayout === 'unified', hideComments),
        ...renderedQuestionPinnedRows(fileQuestions, collapsedRows, sfd.diff.rows, diffLayout === 'unified', hideComments),
      ];
      const rows = computeRenderedDisplayedRows({
        renderedRows,
        diffRows: sfd.diff.rows,
        decls,
        hideViewed,
        declFolds: declFoldsForPath,
        expandedRows: renderedExpandedForPath,
        threadUnitRows,
      });
      result = {
        mode,
        rows,
        threadUnitKeyById: renderedThreadUnitKeys(byUnit),
        renderedBaseHidden: diffLayout === 'unified' ? renderedBaseHidden(collapsedRows, sfd.diff.rows, (b, t) => unitTextIndex(b, t, theme)) : undefined,
      };
    }
    displayedByPathCache.set(sfd, {
      declFolds: declFoldsForPath,
      gapExpanded: gapExpandedForPath,
      renderedExpandedRows: renderedExpandedForPath,
      fileThreads,
      fileSuggestions,
      fileQuestions,
      fileAnnotations,
      fileEntry,
      hideViewed,
      hideComments,
      globalRendered,
      commentsHeadMatches,
      sinceViewedVsBase,
      sinceViewedResponse: sinceViewedResponseForPath,
      diffLayout,
      theme,
      result,
    });
    return result;
    },
    [
      declStructureByPath,
      liveSummaryFor,
      fileByPath,
      globalRendered,
      threadsByPath,
      suggestionsByPath,
      questionsByPath,
      annotationsByPath,
      commentsHeadMatches,
      hideViewed,
      declFolds,
      gapExpanded,
      renderedExpandedRowsByPath,
      fileVersionByPath,
      hideComments,
      sinceViewedByPath,
      sinceViewedVsBase,
      diffLayout,
      theme,
    ],
  );

  // The "is it displayed right now" judgments `filterNavigable` takes
  // (`isLineDisplayed` / `isCommentDisplayed` / `isUnifiedLeftHidden`), over
  // a given per-file displayed-rows map. A factory rather than three
  // callbacks because `scan` below needs them over the map it is still
  // filling (the cap counts navigable matches while scanning, Issue #803),
  // and `navColumn` over the finished one — the same code either way, so the
  // cap can never disagree with `navColumn`.
  const displayPredicates = useCallback(
    (displayed: Map<string, DisplayedEntry>) => {
    // Issue #229 (docs/design.md §2 "Unified 表示"): a LEFT `'line'`/`'peek'`
    // match with no line of its own in the Unified layout — on a `whitespace`
    // row, drawn as its head line only (`DisplayedRows.lineLeftHidden`, and a
    // peek body row's own `whitespaceRow`). Never in Split.
    const isUnifiedLeftHidden = (m: LineSearchMatch | PeekSearchMatch): boolean => {
      if (diffLayout !== 'unified') return false;
      // d5: a base match inside a merged table's row drawn once (as head).
      if (m.kind === 'line' && m.mode === 'rendered' && m.side === 'base') {
        const hidden = displayed.get(m.path)?.renderedBaseHidden?.get(m.row);
        return hidden !== undefined && isHiddenBaseOffset(hidden, m.start);
      }
      if (m.side !== 'left') return false;
      if (m.kind === 'peek') return m.whitespaceRow === true;
      if (m.mode !== 'raw') return false;
      return displayed.get(m.path)?.lineLeftHidden?.has(m.row) ?? false;
    };

    // Issue #113 s2 (docs/design.md §6 "検索"): `side` is `undefined` for a
    // caller with no side of its own to name (a comment's anchor row — see
    // `isCommentDisplayed` below) — treated as `'right'` (never hidden by
    // `sinceViewedLeftHidden`), which is the correct default there: a thread's
    // OWN side is already checked separately for one (`resolveCommentDisplayed`'s
    // own doc), so this generic row-visibility check only needs to answer "is
    // there anything left/right of `row` at all right now" for the OTHER
    // fold/gap/hide reasons it already covered before Issue #113 existed.
    const isLineDisplayed = (path: string, mode: 'raw' | 'rendered', row: number, side?: 'left' | 'right' | 'both' | 'base' | 'head'): boolean => {
      const entry = displayed.get(path);
      if (entry === undefined || entry.mode !== mode) return false;
      if (mode === 'raw' && side === 'left' && entry.sinceViewedLeftHidden?.has(row)) return false;
      return entry.rows.has(row);
    };

    // docs/design.md §20 "検索" "範囲" "s4"/"s5"/"s6" — a comment's own
    // displayed-ness depends on strictly more than a row's ever does
    // (`filterNavigable`'s own doc explains why this is ONE callback, not
    // several combined the way `'line'` gets just `isLineDisplayed`).
    // The same judgement as `CardTabs`' `newDraft`, which gives a comments-only place its Questions tab.
    const canHaveQuestionsTab = (path: string): boolean => {
      const entry = fileByPath.get(path);
      return isPullRequest && !diffReadOnly && !hideComments && threadsQuery.data !== undefined && entry !== undefined && canAskFile(entry);
    };
    const isCommentDisplayed = (m: CommentSearchMatch): boolean => {
      const thread = threadsByPath.get(m.path)?.find((t) => t.id === m.threadId);
      return resolveCommentDisplayed(
        m,
        thread,
        threadFolds,
        tailFolds,
        // Issue #113 s2 (docs/design.md §6 "検索"): a thread on the BASE
        // (left) side of an ACTIVE `since_viewed` unit's range is never
        // shown individually — only as the heading's own aggregate count
        // (`SinceViewedHeaderItem.baseCommentCount`) — so it must read as
        // "not displayed" here too, same as a plain `'line'` match's left
        // side does.
        isLineDisplayed(m.path, m.mode, m.row, thread?.side ?? undefined),
        versionedOpenPopoverKey(renderedOpenPopoverByPath.get(m.path), fileVersionByPath.get(m.path)?.rendered ?? null),
        displayed.get(m.path)?.threadUnitKeyById.get(m.threadId),
        outdatedOpen,
        thread !== undefined &&
          thread.subject === 'line' &&
          commentHiddenByQuestionTab(
            m,
            thread,
            questionsByPath.get(m.path),
            cardTabs,
            canHaveQuestionsTab(m.path),
            // The new line draft open at this thread's place, as its editor shows the mode.
            thread.line !== null && newDraftAt.startsWith(`${cardTabKey(m.path, thread.side, thread.line)}\0`)
              // `modes` as `CardTabs` gets them in `newDraft`: Question where the place can have a Questions tab.
              ? newDraftAt.endsWith('reply')
                ? 'comment'
                : effectiveDraftMode({ comment: true, question: canHaveQuestionsTab(m.path) }, newDraftAt.endsWith('question') ? 'question' : 'comment')
              : null,
          ),
      );
    };

      return { isUnifiedLeftHidden, isLineDisplayed, isCommentDisplayed };
    },
    [diffLayout, questionsByPath, cardTabs, newDraftAt, isPullRequest, diffReadOnly, hideComments, threadsQuery.data, fileByPath, threadsByPath, threadFolds, tailFolds, outdatedOpen, renderedOpenPopoverByPath, fileVersionByPath],
  );

  // A file's BODY matches (rows, threads, peeks) before they are assembled
  // into the screen-order list — everything about them that doesn't depend
  // on whether the file is open or folded. Built lazily, one file at a time,
  // by `scan` below (a collapsed / `h`-hidden file only needs `count`, never
  // the assembled list, and a file past the cap isn't reached at all), and
  // cached per file until one of its own inputs changes. Deliberately NOT
  // keyed on `fileByPath` (a Viewed / collapse toggle must not redo any
  // search): the file's open/folded state is `scan`'s business.
  // Cached in `bodyCache` (per `SessionFileDiff`, like `displayedByPathCache`)
  // against every value it reads, so a fold / Viewed toggle reuses it and a
  // keystroke redoes only the matching (the per-file `searchRawRowsCached` /
  // `searchRenderedRowsCached` underneath are keyed on the rows themselves).
  const bodyFor = useCallback(
    (path: string, sfd: SessionFileDiff, byPath: Map<string, SessionFileDiff>, c: OkCompiled): BodyMatches => {
      const fileThreads = threadsByPath.get(path) ?? EMPTY_THREADS;
      const peeksForPath = peeksByPath.get(path);
      const cached = bodyCache.get(sfd);
      if (
        cached &&
        cached.compiled === c &&
        cached.globalRendered === globalRendered &&
        cached.svgRendered === svgRendered &&
        cached.lfsFallback === lfsFallback &&
        cached.extractHtmlText === extractHtmlText &&
        cached.fileThreads === fileThreads &&
        cached.commentsHeadMatches === commentsHeadMatches &&
        cached.peeksForPath === peeksForPath &&
        cached.peekSourceByPath === peekSourceByPath &&
        cached.byPath === byPath
      ) {
        return cached.result;
      }
      // A file currently shown as a picture (any raster image, or an SVG
      // whose header toggle switched it to the image view), too_large, or
      // binary has no displayed text to search — see `isShownAsImage`'s own
      // doc (an LFS image that fell back to its pointer text is searched).
      const skipBody =
        sfd.diff.too_large ||
        sfd.diff.binary ||
        isShownAsImage(
          sfd.diff.image != null,
          isSvgPath(path),
          svgRendered,
          isLfsFallback(sfd.diff.image?.lfs ?? false, lfsFallback[path], sfd.diff.head_sha),
        );
      const mode = searchModeForFile(path, sfd.rendered !== null, globalRendered);
      let lineMatches: LineSearchMatch[] = [];
      if (!skipBody) {
        if (mode === 'rendered') {
          // `sfd.rendered.rows` here is the RAW `/diffs` response (or, via
          // `seedDiffCaches`, the same raw shape seeded into
          // `/rendered/{path}`'s own query cache) — NOT run through
          // `api/queries.ts`'s `selectRenderedDiff` (`collapseMermaidRows`)
          // the way `RenderedDiff.tsx`/`FileDiffSection.tsx` see it (`select`
          // is a read-time transform over the query cache, so seeding raw
          // data there is never inconsistent with it — `select` still runs
          // on every read regardless of what produced the cached value).
          // Searching the RAW rows directly for LINE matches is still safe:
          // `collapseMermaidRows` only ever replaces a mermaid block's
          // `units` (comment-anchoring ranges) — never the row array's
          // length/order, and never `text`/`html` — so it can't move a LINE
          // match to a different `row` index. A THREAD's own placement is a
          // different question (`units` is exactly what decides which unit,
          // if any, a comment attaches to) — `buildRenderedCommentMatches`
          // below deliberately does NOT reuse `sfd.rendered.rows` as-is for
          // that (m2, 2026-09-25 review): see its own doc.
          lineMatches = searchRenderedRowsCached(sfd.rendered!.rows, c, extractHtmlText).map((m) =>
            toRenderedSearchMatch(path, m),
          );
        } else {
          lineMatches = searchRawRowsCached(sfd.diff.rows, c).map((m) => toRawSearchMatch(path, m));
        }
      }

      // b1/b2: this file's own threads, placed and matched by ONE pure
      // function per mode (`buildRawCommentMatches`/`buildRenderedCommentMatches`,
      // below) — the SAME way `SplitDiff.tsx`/`RenderedDiff.tsx`/
      // `FileDiffSection.tsx` place threads for display, so a comment's own
      // row/tail placement here can never disagree with where its card
      // actually renders (n2, 2026-09-25 review: previously this loop did
      // the placement AND the row/side/unitIndex ordering inline, which is
      // what let m2's mermaid-fence bug slip in unnoticed and untestable).
      const { inlineByRow: inlineCommentsByRow, tail: tailComments, file: fileComments } =
        mode === 'raw'
          ? buildRawCommentMatches(path, fileThreads, sfd.diff.rows, commentsHeadMatches, c, extractHtmlText)
          : buildRenderedCommentMatches(
              path,
              fileThreads,
              // `mode === 'rendered'` implies `sfd.rendered !== null`
              // (`searchModeForFile`'s own doc).
              sfd.rendered!.rows,
              sfd.diff.rows,
              commentsHeadMatches,
              c,
              extractHtmlText,
            );

      // 段階 2b: this file's own open peek chains, if any — `peeksByPath`
      // only ever holds entries for a file whose `SplitDiff` is (or was,
      // until unmount) actually mounted for it, so most files simply have
      // none. `buildPeeksByRowForFile`'s own doc has the full reasoning.
      // Raw-mode, displayed-body files only: a peek lives only in
      // `SplitDiff` (docs/design.md §10), and its `peeksByPath` entry is only
      // cleared by that component's unmount EFFECT — so for one render after
      // a raw/rendered toggle (or an SVG switching to its image view) a
      // stale entry can still be here, keyed by RAW row indices that would
      // otherwise be interleaved into the rendered row-space.
      const peeksByRow =
        mode === 'raw' && !skipBody
          ? buildPeeksByRowForFile(
              byPath,
              peekSourceByPath,
              path,
              // #149 e1: chains opened against other `rows` than this file's
              // current ones are empty (`versionedPeeks`), same stamp
              // `SplitDiff` reads with.
              versionedPeeks(peeksByPath.get(path), rawRowsSignature(sfd.diff.rows)),
              c,
            )
          : EMPTY_PEEKS_BY_ROW;
      let count = lineMatches.length + tailComments.length + fileComments.length;
      for (const v of inlineCommentsByRow.values()) count += v.length;
      for (const v of peeksByRow.values()) count += v.length;
      const built: BodyMatches = { lineMatches, inlineCommentsByRow, tailComments, fileComments, peeksByRow, count };
      bodyCache.set(sfd, {
        compiled: c,
        globalRendered,
        svgRendered,
        lfsFallback,
        extractHtmlText,
        fileThreads,
        commentsHeadMatches,
        peeksForPath,
        peekSourceByPath,
        byPath,
        result: built,
      });
      return built;
    },
    [globalRendered, svgRendered, lfsFallback, extractHtmlText, threadsByPath, commentsHeadMatches, peeksByPath, peekSourceByPath],
  );


  // The column (Issue #803): files are walked in screen order and the cap
  // applies to NAVIGABLE matches only (`buildSearchColumn`), so deciding
  // what goes into the column needs each open file's displayed rows
  // (`displayedFor`) — column and `displayedByPath` are therefore built
  // together, file by file. A collapsed / `h`-hidden file contributes only
  // its file-name matches to the column plus a count of its body matches
  // (`fileCounts` for its header/tree badge); its body matches are never
  // turned into column entries or index entries. Opening it changes
  // `fileByPath`, hence this memo, and the file is then scanned in full (its
  // body search itself stays cached in `bodyCache` / `searchRawRowsCached`).
  const diffsByPath = useMemo(() => new Map<string, SessionFileDiff>((allDiffs.data?.files ?? []).map((f) => [f.path, f])), [allDiffs.data]);
  const scan = useMemo<{ column: SearchColumn; displayedByPath: Map<string, DisplayedEntry> }>(() => {
    const displayedByPath = new Map<string, DisplayedEntry>();
    // `dataInvalidated` holds the column at `EMPTY_COLUMN` — same as "no
    // data yet" — until a refetch lands, rather than searching/highlighting
    // a diff that may no longer match reality. `loading` (below) reflects
    // this too, so the count area shows `…`, not a misleading `No results`,
    // while it's happening. Every kind (fileName/line/comment) waits on the
    // SAME `/diffs` fetch, even though a fileName match's own text doesn't
    // technically need it (`FileEntry.kind` is already loaded via
    // `useFiles`) — a simpler, single "loading" story for the whole bar
    // beats a fileName-only match count popping in slightly before the rest
    // of a fresh search's results do.
    if (compiled.type !== 'ok' || !allDiffs.data || dataInvalidated || sessionId === undefined) {
      return { column: EMPTY_COLUMN, displayedByPath };
    }
    const okCompiled = compiled;
    const byPath = diffsByPath;
    const { isUnifiedLeftHidden, isLineDisplayed, isCommentDisplayed } = displayPredicates(displayedByPath);
    const isNavigable = (m: SearchMatch) =>
      isMatchNavigable(m, isFileCollapsedOrHidden, isFileHiddenByViewedOnly, isLineDisplayed, hideComments, isCommentDisplayed, isUnifiedLeftHidden);
    // Lazy: `buildSearchColumn` stops pulling once the cap is proven
    // exceeded, so later files' matches are never built (their
    // `searchRawRowsCached` entries stay absent rather than half-filled).
    function* sources(): Generator<FileMatchSource> {
      for (const path of orderedPaths) {
        const sfd = byPath.get(path);
        if (!sfd) continue; // `/diffs` doesn't (yet) have this file at all.
        // a1: a file's own NAME is searched regardless of too_large/binary/
        // image — those only ever gate its BODY (`bodyFor`).
        const fileNameMatches = fileNameMatchesFor(path, fileByPath.get(path), okCompiled);
        const body = bodyFor(path, sfd, byPath, okCompiled);
        if (isFileCollapsedOrHidden(path)) {
          // e2: only the name goes into the column; the body is just counted.
          const count = fileNameMatches.length + body.count;
          if (count > 0) yield { path, matches: fileNameMatches, isNavigable, count };
          continue;
        }
        if (body.count === 0) {
          if (fileNameMatches.length > 0) yield { path, matches: fileNameMatches, isNavigable };
          continue;
        }
        // Before any `isNavigable` call on this file's matches (the cap
        // checks them as it consumes the column).
        displayedByPath.set(path, displayedFor(path, sfd));
        let assembled = assembledCache.get(body);
        if (!assembled || assembled.fileNameMatches !== fileNameMatches) {
          assembled = {
            fileNameMatches,
            matches: assembleFileMatches(
              fileNameMatches,
              body.lineMatches,
              body.inlineCommentsByRow,
              body.peeksByRow,
              body.tailComments,
              body.fileComments,
            ),
          };
          assembledCache.set(body, assembled);
        }
        const matches = assembled.matches;
        if (matches.length > 0) yield { path, matches, isNavigable };
      }
    }
    return { column: buildSearchColumn(sources()), displayedByPath };
  }, [
    sessionId,
    allDiffs.data,
    dataInvalidated,
    orderedPaths,
    compiled,
    fileByPath,
    diffsByPath,
    bodyFor,
    displayedFor,
    displayPredicates,
    isFileCollapsedOrHidden,
    isFileHiddenByViewedOnly,
    hideComments,
  ]);
  const { displayedByPath } = scan;
  const column = useStableColumn(scan.column);


  // Groups `column.matches` for O(1) per-file/per-row/per-comment lookups
  // (`matchesForRow`/`fileNameMatches`/`commentMatchesFor`/`countInRowRange`
  // below), instead of each of those `.filter()`-ing the whole column on
  // every call — cheap to rebuild (one pass over `column.matches`) and only
  // runs when `column` itself actually changed. Deliberately over the FULL
  // `column`, not the navigable subset below — a folded gap/file header
  // still counts every match it hides (docs/design.md §20 "検索").
  //
  // `byPathRowLine`/`byPathFileName`/`byComment` each hold only ONE kind —
  // `matchesForRow`/`fileNameMatches`/`commentMatchesFor` all promise a
  // STABLE array reference across renders that don't change `column` (the
  // same "reused as-is, not copied/mapped, so passing it doesn't itself
  // defeat a memo'd row/card" contract 段階 1's `matchesForRow` already
  // made) — filtering `byPath`'s mixed-kind arrays at CALL time instead
  // would allocate a fresh array on every call and break that.
  const index = useMemo(() => {
    const byPath = new Map<string, SearchMatch[]>();
    const byPathRowLine = new Map<string, Map<number, LineSearchMatch[]>>();
    const byPathFileName = new Map<string, FileNameSearchMatch[]>();
    const byComment = new Map<string, CommentSearchMatch[]>();
    const byPeekLine = new Map<string, PeekSearchMatch[]>();
    for (const m of column.matches) {
      let inFile = byPath.get(m.path);
      if (!inFile) {
        inFile = [];
        byPath.set(m.path, inFile);
      }
      inFile.push(m);

      if (m.kind === 'line') {
        let rows = byPathRowLine.get(m.path);
        if (!rows) {
          rows = new Map();
          byPathRowLine.set(m.path, rows);
        }
        let inRow = rows.get(m.row);
        if (!inRow) {
          inRow = [];
          rows.set(m.row, inRow);
        }
        inRow.push(m);
      } else if (m.kind === 'fileName') {
        let inFileName = byPathFileName.get(m.path);
        if (!inFileName) {
          inFileName = [];
          byPathFileName.set(m.path, inFileName);
        }
        inFileName.push(m);
      } else if (m.kind === 'peek') {
        // 段階 2b: keyed by (path, row, depth, localIndex) — the exact same
        // four values `PeekPanel.tsx`'s `PeekLine` calls `peekLineMatches`
        // with, one line's worth of matches (side left/right/both) at a
        // time, mirroring `byPathRowLine`'s own "one row's worth" grouping.
        const key = `${m.path}\u0000${m.row}\u0000${m.depth}\u0000${m.localIndex}`;
        let inLine = byPeekLine.get(key);
        if (!inLine) {
          inLine = [];
          byPeekLine.set(key, inLine);
        }
        inLine.push(m);
      } else {
        const key = `${m.threadId}\u0000${m.commentId}`;
        let inComment = byComment.get(key);
        if (!inComment) {
          inComment = [];
          byComment.set(key, inComment);
        }
        inComment.push(m);
      }
    }
    return { byPath, byPathRowLine, byPathFileName, byComment, byPeekLine };
  }, [column]);

  // The displayed-ness judgments over the finished map, for `navColumn`
  // (and nothing else — `scan` has its own, over the map it was filling).
  const { isUnifiedLeftHidden, isLineDisplayed, isCommentDisplayed } = useMemo(() => displayPredicates(displayedByPath), [displayPredicates, displayedByPath]);


  // The NAVIGABLE subset — what Enter/Shift+Enter/next/prev/current
  // actually step through. Recomputes whenever `column` itself changes OR
  // navigability does (`isFileCollapsedOrHidden`/`isFileHiddenByViewedOnly`/
  // `isLineDisplayed`/`isCommentDisplayed`'s own identity, i.e. `hideViewed`/
  // a collapse toggle/a push/`declFolds`/`gapExpanded`/
  // `renderedExpandedRows`/`renderedOpenPopover`/`threadFolds`/`tailFolds`,
  // or — 段階 2a — `hideComments`) — NOT on a plain current-only step, since
  // none of those inputs depends on `current`.
  const navColumn = useMemo<SearchColumn>(() => {
    const matches = filterNavigable(
      column.matches,
      isFileCollapsedOrHidden,
      isFileHiddenByViewedOnly,
      isLineDisplayed,
      hideComments,
      isCommentDisplayed,
      isUnifiedLeftHidden,
    );
    return { matches, total: matches.length, truncated: column.truncated, fileCounts: column.fileCounts };
  }, [column, isFileCollapsedOrHidden, isFileHiddenByViewedOnly, isLineDisplayed, hideComments, isCommentDisplayed, isUnifiedLeftHidden]);

  // Reattach "current" across a change to `navColumn` (a push, the
  // raw/rendered toggle, or navigability itself changing — a file
  // collapsing/expanding, `hideViewed`/`hideComments` flipping — "開閉や
  // hideViewed が変わって辿れる一致が変わったら... 付け替える"; editing the
  // query text or flipping Aa/.* clears `current` outright instead, in
  // `store.ts`, rather than going through this). `store.ts`'s
  // `searchCurrent` is external state this component synchronizes with, not
  // local render output, so this belongs in an effect, not computed during
  // render.
  //
  // Waits out `dataInvalidated`/`allDiffs.isFetching`: right after a push,
  // `column` (and so `navColumn`) briefly goes back to empty until the
  // refetch lands — reattaching against THAT empty column would wrongly
  // conclude "current" has no matches left and null it out, even though the
  // very next render (once the fresh data arrives) would have found it
  // again. Only runs once real, CURRENT data has settled.
  //
  // Safe to depend on `current` itself despite this effect WRITING it:
  // once `current` is genuinely still present in `navColumn`,
  // `reattachCurrent` returns it UNCHANGED (its own early-return rule), so
  // the re-render this effect's own write causes sees
  // `sameMatchKey(nextKey, current)` hold and skips calling
  // `setSearchCurrent` again — no loop.
  useEffect(() => {
    if (!current || !allDiffs.data || dataInvalidated || allDiffs.isFetching) return;
    const reattachOrderedPaths = orderedPathsWithPlaceholder(filesQuery.data ?? [], current.path);
    const nextKey = reattachCurrent(reattachOrderedPaths, navColumn, current);
    if (!nextKey) {
      setSearchCurrent(null);
    } else if (!sameMatchKey(nextKey, current)) {
      setSearchCurrent(nextKey);
    }
  }, [current, allDiffs.data, allDiffs.isFetching, dataInvalidated, filesQuery.data, navColumn, setSearchCurrent]);

  // Resolves `current`'s index robustly — reattaching
  // it first (synchronously, via `resolveCurrentIndex`) when it's gone
  // stale under a push, rather than reading `-1` and letting `next`/`prev`
  // below misread that as "nothing selected". A push refetches `/diffs`
  // while the bar is open (this hook's own `useAllDiffs` is enabled then),
  // and `SearchBar.tsx`'s Enter/Shift+Enter handler can run the very render
  // the fresh data lands, before this hook's own reattach EFFECT (below) has
  // had a chance to — effect ordering between this hook and `SearchBar.tsx` isn't
  // guaranteed, so `next`/`prev` can't rely on `current` having already been
  // corrected by the time they're called.
  const currentIndex = useMemo(() => {
    if (compiled.type !== 'ok' || !current) return -1;
    const reattachOrderedPaths = orderedPathsWithPlaceholder(filesQuery.data ?? [], current.path);
    return resolveCurrentIndex(reattachOrderedPaths, navColumn, current);
  }, [compiled.type, current, navColumn, filesQuery.data]);

  // `restart === undefined` (the caller omitted it): step from the
  // existing `current`, or "either end" if there isn't one — the ORIGINAL
  // behavior, still exactly right once `SearchBar.tsx`'s own on-screen
  // check (`restartOriginIfCurrentOffscreen`) has already confirmed "いま"
  // is visible (or couldn't be checked, e.g. no scroll pane to measure).
  // `restart !== undefined` (including `restart: null`): the caller has
  // ALREADY decided to restart — "いま" wasn't on screen, or there wasn't
  // one — and measured exactly where from, at the exact moment of this
  // keypress; `current`/`currentIndex` are ignored outright rather than
  // re-checked here, since re-deriving "is it visible" needs the DOM this
  // module deliberately doesn't touch (docs/design.md §20 "検索" "起点").
  const next = useCallback(
    (restart?: SearchRestartOrigin): SearchMatch | null => {
      if (compiled.type !== 'ok') return null;
      const idx =
        restart !== undefined
          ? firstMatchIndexFromOrigin(orderedPaths, navColumn, restart, 'next')
          : current
            ? stepMatch(navColumn, currentIndex, 'next')
            : firstMatchIndexFromOrigin(orderedPaths, navColumn, null, 'next');
      if (idx < 0) return null;
      const m = navColumn.matches[idx]!;
      setSearchCurrent(matchKey(m));
      return m;
    },
    [compiled.type, current, navColumn, currentIndex, orderedPaths, setSearchCurrent],
  );

  const prev = useCallback(
    (restart?: SearchRestartOrigin): SearchMatch | null => {
      if (compiled.type !== 'ok') return null;
      const idx =
        restart !== undefined
          ? firstMatchIndexFromOrigin(orderedPaths, navColumn, restart, 'prev')
          : current
            ? stepMatch(navColumn, currentIndex, 'prev')
            : firstMatchIndexFromOrigin(orderedPaths, navColumn, null, 'prev');
      if (idx < 0) return null;
      const m = navColumn.matches[idx]!;
      setSearchCurrent(matchKey(m));
      return m;
    },
    [compiled.type, current, navColumn, currentIndex, orderedPaths, setSearchCurrent],
  );

  const fileMatchCount = useCallback((path: string) => column.fileCounts.get(path) ?? 0, [column]);
  const matchesForRow = useCallback(
    (path: string, row: number) => index.byPathRowLine.get(path)?.get(row) ?? EMPTY_LINE_MATCHES,
    [index],
  );
  const fileNameMatches = useCallback((path: string) => index.byPathFileName.get(path) ?? EMPTY_FILE_NAME_MATCHES, [index]);
  const commentMatchesFor = useCallback(
    (threadId: string, commentId: string) => index.byComment.get(`${threadId}\u0000${commentId}`) ?? EMPTY_COMMENT_MATCHES,
    [index],
  );
  const peekLineMatches = useCallback(
    (path: string, row: number, depth: number, localIndex: number) =>
      index.byPeekLine.get(`${path}\u0000${row}\u0000${depth}\u0000${localIndex}`) ?? EMPTY_PEEK_MATCHES,
    [index],
  );
  const countInRowRange = useCallback(
    (path: string, startRow: number, endRow: number) => countMatchesInRows(index.byPath.get(path) ?? EMPTY_MATCHES, startRow, endRow),
    [index],
  );

  const errorMessage = compiled.type === 'error' ? compiled.message : null;
  // `enabled` (query non-empty) but `allDiffs.data` hasn't landed yet OR it
  // HAS landed but is now invalidated (a push, same condition `column`'s own
  // memo above bails on) — and the query itself at least parses (an invalid
  // regex is never "loading" — `errorMessage` already covers that case, and
  // takes priority in `lib/searchBar.ts`'s `formatMatchCount` regardless).
  const loading = enabled && (!allDiffs.data || dataInvalidated) && compiled.type === 'ok';

  const results = useMemo<SearchResults>(
    () => ({
      open: searchOpen,
      loading,
      error: errorMessage,
      total: navColumn.total,
      truncated: navColumn.truncated,
      fileMatchCount,
      matchesForRow,
      fileNameMatches,
      commentMatchesFor,
      peekLineMatches,
      countInRowRange,
    }),
    [
      searchOpen,
      loading,
      errorMessage,
      navColumn.total,
      navColumn.truncated,
      fileMatchCount,
      matchesForRow,
      fileNameMatches,
      commentMatchesFor,
      peekLineMatches,
      countInRowRange,
    ],
  );
  const currentNav = useMemo<SearchCurrentNav>(
    () => ({ currentNumber: currentIndex >= 0 ? currentIndex + 1 : null, next, prev }),
    [currentIndex, next, prev],
  );

  return useMemo<UseSearchResult>(() => ({ results, currentNav }), [results, currentNav]);
}

/**
 * Whether the reattach EFFECT's freshly-computed `nextKey` is worth writing
 * back to the store — deliberately NOT the same comparison `lib/search.ts`'s
 * own `sameKey` (identity) makes: for a `'comment'` key this ALSO compares
 * `row` (n7, 2026-09-25 review), even though `row` isn't part of a
 * comment's IDENTITY — `reattachCurrent`'s own "still exactly present"
 * fast path now refreshes a comment's `row` to wherever it currently is
 * (its own doc), and that refreshed value only actually reaches
 * `store.searchCurrent` if THIS comparison notices it changed; comparing
 * only identity here (the way `sameKey` does) would judge the refreshed key
 * "the same" as the stale one and skip `setSearchCurrent`, silently
 * discarding the very update `reattachCurrent` just computed. */
export function sameMatchKey(a: MatchKey, b: MatchKey): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'fileName') return b.kind === 'fileName' && a.path === b.path && a.start === b.start;
  if (a.kind === 'comment') {
    return (
      b.kind === 'comment' &&
      a.threadId === b.threadId &&
      a.commentId === b.commentId &&
      a.segment === b.segment &&
      a.start === b.start &&
      a.row === b.row
    );
  }
  if (a.kind === 'peek') {
    // 段階 2b: identical to `lib/search.ts`'s own `sameKey` for `'peek'` —
    // nothing is dropped from a peek's identity (its own doc, `MatchKey`),
    // so there's no "refreshed field" this comparison needs to catch beyond
    // plain equality. `cardId` (#149 e2) is part of it: `reattachCurrent` can
    // return a key differing only by `cardId` (the root card was replaced and
    // the nearest match is at the same position), and that must still be
    // written back, or the stale `cardId` stays in the store and nothing is
    // highlighted.
    return (
      b.kind === 'peek' &&
      a.path === b.path &&
      a.row === b.row &&
      a.depth === b.depth &&
      a.cardId === b.cardId &&
      a.localIndex === b.localIndex &&
      a.side === b.side &&
      a.start === b.start
    );
  }
  return (
    b.kind === 'line' &&
    a.path === b.path &&
    a.mode === b.mode &&
    a.side === b.side &&
    a.row === b.row &&
    a.line === b.line &&
    a.start === b.start
  );
}
