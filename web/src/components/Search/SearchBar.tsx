// docs/design.md §20 "検索": the floating search bar —
// mounted by `SessionList.tsx`'s `SessionSwitcher`, inside its own
// `.headerRoot` (`position: relative`) — this bar's own `position: absolute`
// containing block, which `useBarAnchor` also reads back (off the bar's own
// `parentElement`) as the `root` rect `computeSearchBarAnchor`
// (`lib/searchBarAnchor.ts`) anchors against, together with `.headerBar`'s
// rect. Not rendered directly under `.headerBar` — it would mix into
// `HeaderBar.tsx`'s overflow measurement. Owns:
// Ctrl+F/⌘+F (always-on `window` listener — this
// component is mounted for as long as a session is selected, open or
// closed), the bar's own input shortcuts (Enter/Shift+Enter/Esc/Alt+C/
// Alt+R), deciding — right at each Enter/Shift+Enter/nav-button press —
// whether to step from "いま" or restart from the screen's current top row
// (`restartOriginIfCurrentOffscreen` below), and landing on whatever
// `searchNav`'s `next`/`prev` return (docs/design.md §20 "検索", "着地").
// F3/Shift+F3 have no key assignment at all (user decision 2026-09-25,
// #131: Enter/Shift+Enter in the search bar already cover next/previous) —
// the same always-on listener still swallows a plain F3/Shift+F3
// (`preventDefault`, so the WebView/browser's own find doesn't catch it)
// but does nothing else with it, open or closed.
//
// The always-on Ctrl+F/F3 listener below stands down while a truly modal
// dialog (`aria-modal="true"`, found in the DOM at the moment of the keypress —
// `isModalDialogOpen`, `lib/searchBar.ts`) or `diffCovered` (`selectDiffCovered`:
// `ConversationDialog`'s / `CheckRunDialog`'s backdrop-over-the-diff flag, not
// truly modal) is up. Not counting per-dialog store flags is deliberate: the
// PR/branch pickers keep their open state in local `useState`, and every new
// dialog would need its flag added here (Issue #147).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';

import { useAllDiffs, useFiles } from '../../api/queries';
import { unitAtRow } from '../../lib/decls';
import { findCommentEl } from '../../lib/commentDom';
import { fileDomId } from '../../lib/domId';
import { peekLineBaseSelector, peekLineSelector } from '../../lib/peekBody';
import { buildFileTree, flattenFiles } from '../../lib/fileTree';
import { useT } from '../../i18n';
import { isMac } from '../../lib/platform';
import { collapseMermaidRowsCached, coveringDeclAtRenderedRow } from '../../lib/renderedComments';
import { renderedMatchLandingSide } from '../../lib/renderedSearch';
import type { MatchKey, SearchMatch } from '../../lib/search';
import {
  formatMatchCount,
  isMatchCountDanger,
  isModalDialogOpen,
  isOpenSearchShortcut,
  isSwallowedFindKey,
  searchInputAction,
  seedQueryFromSelection,
} from '../../lib/searchBar';
import { computeSearchBarAnchor } from '../../lib/searchBarAnchor';
import { computeSearchOrigin, isRowOnScreen, type SearchOriginFile, type SearchOriginRow } from '../../lib/searchOrigin';
import type { SearchRestartOrigin } from '../../lib/useSearch';
import { isTerminalTarget } from '../../lib/typingTarget';
import { selectDiffCovered, useAppStore } from '../../store';
import { CloseButton } from '../IconButton/CloseButton';
import { IconButton } from '../IconButton/IconButton';
import { SearchIcon } from '../Icons/SearchIcon';
import { useSearchContext, useSearchCurrentNav } from './searchContextValue';
import styles from './SearchBar.module.css';

/**
 * Measures every file section's own box, and every row it currently has a
 * DOM element for (`data-row` — raw `SplitDiff` rows/gaps/folds — or
 * `data-row-index` — rendered `RenderedDiff` rows, which aren't
 * virtualized, so every one of them is always present), all relative to
 * `scrollEl`'s own top edge (where a sticky file header sits) — the
 * "screen-space" `lib/searchOrigin.ts`'s `computeSearchOrigin` expects.
 * Called right at the moment of a restart-triggering Enter/Shift+Enter
 * (see `restartOriginIfCurrentOffscreen` below), never cached across
 * keypresses — still cheap enough not to be worth trimming to just the
 * files actually near the viewport; `querySelectorAll` on a file with
 * nothing mounted simply returns nothing, so the cost already scales with
 * what's on screen, not with the session's total file/row count, and a
 * keypress is rare enough that even a large session doesn't make this hot.
 */
function measureOrigin(orderedPaths: string[], scrollEl: HTMLDivElement): SearchRestartOrigin {
  const paneTop = scrollEl.getBoundingClientRect().top;
  const files: SearchOriginFile[] = [];
  for (const path of orderedPaths) {
    const section = document.getElementById(fileDomId(path));
    if (!section) continue;
    const sectionRect = section.getBoundingClientRect();
    const rows: SearchOriginRow[] = [];
    // Issue #229: `data-row-base` — a Unified split row's `-` line
    // (`SplitDiff.tsx`'s `UnifiedRow`), which carries no `data-row` of its own.
    for (const el of section.querySelectorAll<HTMLElement>('[data-row], [data-row-base], [data-row-index]')) {
      const raw = el.dataset.row ?? el.dataset.rowBase ?? el.dataset.rowIndex;
      const row = raw === undefined ? NaN : Number(raw);
      if (Number.isNaN(row)) continue;
      rows.push({ row, top: el.getBoundingClientRect().top - paneTop });
    }
    rows.sort((a, b) => a.top - b.top);
    files.push({ path, top: sectionRect.top - paneTop, bottom: sectionRect.bottom - paneTop, rows });
  }
  return computeSearchOrigin(files, 0);
}

/**
 * The on-screen box of "いま"'s own row (screen-space, same convention as
 * `measureOrigin`) — `null` when there's currently no DOM element for it at
 * all: `current.path`'s section not mounted, or the row itself hidden inside
 * a folded hunk gap/declaration/rendered run — a search landing never lands
 * on one of those to begin with (2026-09-25 review, #131: `filterNavigable`
 * already keeps it from becoming "current"), so this only happens once the
 * reader folds/hides it back up again AFTER landing. Feeds `isRowOnScreen`
 * (`lib/searchOrigin.ts`) via `restartOriginIfCurrentOffscreen` below.
 * `current.mode` picks the attribute directly (`data-row` for raw,
 * `data-row-index` for rendered) — no need to re-derive "what's this file
 * mounted as right now" the way the old, now-removed `searchOrigin`
 * mode-tag did: if the raw/rendered toggle moved on since `current` was
 * set, the OLD mode's attribute simply won't match anything in the NEW
 * markup, `querySelector` returns nothing, and this correctly reads as
 * "not on screen" (`current` itself gets reattached to the file's own
 * first match by `lib/useSearch.ts`'s reattach effect regardless, same as
 * any other raw/rendered toggle).
 *
 * `[data-row-kind="row"]` (2026-09-25 review, #131) — required IN ADDITION
 * to the row-index attribute: `GapRow`/`FoldedRow` (raw) and their
 * `RenderedDiff.tsx` equivalents reuse the exact same `data-row`/
 * `data-row-index` attribute, tagged with their own fold's START row,
 * purely so `computeSearchOrigin` has something to measure when one of
 * them sits at the screen's top edge (`measureOrigin`'s own doc). Without
 * this extra filter, a match whose `row` happens to equal a still-folded
 * gap's or declaration's own start row would read as "visible" off THAT
 * placeholder's box — which the reader can see, but whose actual matched
 * text they can't — instead of correctly reading as not on screen and
 * restarting. Only `Row`/`RenderedDiff.tsx`'s `RowItem` (an ACTUAL content
 * row) carry `data-row-kind="row"`.
 *
 * 段階 2a widens this past `'line'` matches: a `'fileName'` current measures
 * `FileHeader.tsx`'s own root (`[data-file-header]` — always mounted the
 * instant the file's section is, collapsed or not, unlike a virtualized
 * row); a `'comment'` current measures `ThreadCard.tsx`'s own
 * `[data-comment-id]` (shared by every placement — inline raw, inline
 * rendered's popover, and the tail — so this needs no placement-specific
 * branch of its own: whichever one the thread is CURRENTLY rendered in
 * simply has that attribute somewhere inside `section`, or none do at all
 * if it's folded/hidden shut again since landing).
 */
function measureCurrentRowRect(current: MatchKey, scrollEl: HTMLDivElement): { top: number; bottom: number } | null {
  const section = document.getElementById(fileDomId(current.path));
  if (!section) return null;
  const el =
    current.kind === 'fileName'
      ? section.querySelector<HTMLElement>('[data-file-header]')
      : current.kind === 'comment'
        ? findCommentEl(section, current.commentId)
        : current.kind === 'peek'
          ? // 段階 2b: the exact same selector a `'peekLine'` landing uses
            // (`lib/peekBody.ts`'s `peekLineSelector`, shared with
            // `SplitDiff.tsx`'s own landing effect) — `null` (not on
            // screen) the instant the chain closes, or the window slides
            // past `current.depth`, since neither the card nor its line
            // exists in the DOM to find at all then.
            // Issue #229: a LEFT match measures the Unified `-` line first.
            ((current.side === 'left'
              ? section.querySelector<HTMLElement>(peekLineBaseSelector(current.row, current.depth, current.localIndex))
              : null) ?? section.querySelector<HTMLElement>(peekLineSelector(current.row, current.depth, current.localIndex)))
          : // Issue #229: a LEFT raw match measures the row's Unified `-`
            // line when there is one (`data-row-base` — Split never sets it,
            // so this falls through to the row there).
            ((current.mode === 'raw' && current.side === 'left'
              ? section.querySelector<HTMLElement>(`[data-row-base="${current.row}"]`)
              : null) ??
            section.querySelector<HTMLElement>(
              `[${current.mode === 'raw' ? 'data-row' : 'data-row-index'}="${current.row}"][data-row-kind="row"]`,
            ));
  if (!el) return null;
  const paneTop = scrollEl.getBoundingClientRect().top;
  const rect = el.getBoundingClientRect();
  return { top: rect.top - paneTop, bottom: rect.bottom - paneTop };
}

/**
 * The `restart` argument for `searchNav.next`/`prev` — docs/design.md §20
 * "検索" "起点": `undefined` ("いま" is confirmed still on screen right now,
 * there's no scroll pane to check at all, or a landing is still in flight
 * (see below) — step from it as usual) or a freshly measured
 * `measureOrigin` (including `null`, "nowhere in particular to restart
 * from" — "いま" doesn't exist, or has scrolled off screen). Called fresh
 * from `goNext`/`goPrev` on every Enter/Shift+Enter/nav-button press —
 * never cached — so it always reflects exactly where the reader is
 * looking THIS keypress, not wherever the bar happened to open or last
 * measure from.
 *
 * `selection.nonce !== landedNonce` (2026-09-25 review, #131): a landing
 * effect (`SplitDiff.tsx`/`RenderedDiff.tsx`) hasn't actually scrolled for
 * the CURRENT `selection` yet — still mid-flight (a hunk gap it needs to
 * open first, `alignUnderHeader`'s own multi-frame settle watch, or simply
 * not yet committed) — so "いま"'s own DOM position right now is
 * transient, not yet where it's actually landing: measuring it could read
 * a false "not on screen" (the row not mounted yet at all) or a false
 * "on screen" (mid-scroll, passing through the viewport on the way
 * somewhere else) equally meaninglessly. Gated on `selection.path !== null`
 * too — `store.ts`'s own initial state is `{ nonce: 0, path: null, ... }`
 * against a `landedNonce` that starts `null`, so `0 !== null` reads as
 * "pending" forever on a session that has never landed ANYTHING yet (no
 * search, no file/declaration click), which would wrongly skip the very
 * first search's own origin measurement — a real pending landing always
 * has a real `path` (nothing lands on "nothing selected"). Reading
 * `useAppStore.getState()` directly (not a reactive subscription) matches
 * `landedNonce`'s own "read/written imperatively" contract (`store.ts`) —
 * this needs the value at the exact moment of THIS keypress, not whatever
 * it was on the last render.
 */
function restartOriginIfCurrentOffscreen(
  current: MatchKey | null,
  orderedPaths: string[],
  scrollEl: HTMLDivElement | null,
): SearchRestartOrigin | undefined {
  if (!scrollEl) return undefined;
  const { selection, landedNonce } = useAppStore.getState();
  if (selection.path !== null && selection.nonce !== landedNonce) return undefined;
  if (current && isRowOnScreen(measureCurrentRowRect(current, scrollEl), scrollEl.clientHeight)) return undefined;
  return measureOrigin(orderedPaths, scrollEl);
}

/**
 * The bar's own anchor (`top`/`right`/`maxWidth`, all px) once it's open —
 * `null` before the first measurement (`SearchBar.module.css`'s CSS fallback
 * applies then) or whenever there's nothing to measure against.
 * docs/design.md §20 "検索" "見せ方" (#793): the bar's top-right corner sits
 * 14px inside `HeaderBar.tsx`'s `.headerBar` right edge, vertically centered
 * on it — see `lib/searchBarAnchor.ts`'s `computeSearchBarAnchor` for the
 * arithmetic, kept framework-free and unit-tested there; this hook is just
 * the DOM measuring around it. `maxWidth` is only a narrow-window ceiling on
 * the bar's content-sized width, never the width itself.
 *
 * Measures the bar's own parent (`barRef.current.parentElement`, i.e.
 * `.headerRoot`, the bar's `position: absolute` containing block —
 * `SessionList.tsx`'s own doc on why the bar has to be a DOM child of it) as
 * `root`, and `headerBarEl` as `headerBar`. When `headerBarEl` is
 * missing (null/undefined), nothing is measured and the CSS fallback
 * position applies.
 *
 * `headerBarEl` is an element (state), not a ref, and a dependency of the
 * effect: on a fresh `HeaderBar` mount with search already open, this
 * child's layout effect runs before the ancestor's ref callback, so the
 * element only arrives on the next render.
 *
 * Both elements are watched with a `ResizeObserver` (window resize, the
 * sidebar collapsing/expanding): `.headerBar` can move/resize without
 * `.headerRoot` doing so, and vice versa. Not chased: `.headerRoot` pinned
 * at its `min-width` floor moving without resizing fires no observer.
 *
 * `useLayoutEffect` (not `useEffect`): a synchronous DOM read/write, right
 * before paint, avoids a one-frame flash of the CSS fallback position every
 * time the bar opens.
 */
function useBarAnchor(
  open: boolean,
  headerBarEl: HTMLDivElement | null | undefined,
): {
  barRef: RefObject<HTMLDivElement | null>;
  anchorStyle: CSSProperties | null;
} {
  const barRef = useRef<HTMLDivElement>(null);
  const [anchorStyle, setAnchorStyle] = useState<CSSProperties | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const barEl = barRef.current;
    const rootEl = barEl?.parentElement;
    if (!barEl || !rootEl || !headerBarEl) return;
    const recompute = () => {
      const { top, right, maxWidth } = computeSearchBarAnchor(
        rootEl.getBoundingClientRect(),
        headerBarEl.getBoundingClientRect(),
      );
      // `marginTop: 0` explicitly overrides the CSS fallback's own
      // `margin-top: -18px` (`SearchBar.module.css`) — without it, an
      // inline `top` would combine with that leftover margin instead of
      // replacing it outright. `maxWidth`, not `width`: the bar's own width
      // stays content-sized (`.bar`'s `width: max-content`); this only caps
      // it in a narrow window.
      setAnchorStyle({ top: `${top}px`, right: `${right}px`, maxWidth: `${maxWidth}px`, marginTop: 0 });
    };
    recompute();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(recompute);
    observer.observe(rootEl);
    observer.observe(headerBarEl);
    return () => observer.disconnect();
  }, [open, headerBarEl]);

  return { barRef, anchorStyle };
}

export interface SearchBarProps {
  sessionId: number;
  /** The diff pane's own scroll container (`DiffView.tsx`'s `scrollRef`,
   * threaded through `SessionSwitcher`) — used both to measure a restart
   * origin and check "いま"'s own on-screen position at each next/prev
   * trigger (`restartOriginIfCurrentOffscreen`) and, on close, to return
   * focus to the diff pane (docs/design.md §20 "検索" "キー": "閉じる（Esc /
   * ×）とフォーカスを差分のペインへ戻す"). `DiffView.module.css`'s
   * `.scrollPane` carries `tabIndex={-1}` for exactly this — programmatically
   * focusable, never in the tab order. */
  scrollElRef: RefObject<HTMLDivElement | null>;
  /** `HeaderBar.tsx`'s own `.headerBar` element — docs/design.md §20 "検索" "見せ方"
   * (#793): `useBarAnchor` measures this to anchor the bar's top-right
   * corner 14px inside its right edge (and to cap `max-width` at its width
   * minus the margins) — see `lib/searchBarAnchor.ts`'s
   * `computeSearchBarAnchor`. Optional purely so `SessionList.tsx`'s own
   * `SessionSwitcherProps` can stay optional too (see its doc) — when it's
   * missing, nothing is measured and the CSS fallback position applies. */
  headerBarEl?: HTMLDivElement | null;
}

/** The match-case toggle's face (a glyph, not translated). */
const MATCH_CASE_GLYPH = 'Aa';

export function SearchBar({ sessionId, scrollElRef, headerBarEl }: SearchBarProps) {
  const t = useT();
  const search = useSearchContext();
  const searchNav = useSearchCurrentNav();
  const open = useAppStore((s) => s.searchOpen);
  const openSearchStore = useAppStore((s) => s.openSearch);
  const closeSearchStore = useAppStore((s) => s.closeSearch);
  const query = useAppStore((s) => s.searchQuery);
  const setSearchQuery = useAppStore((s) => s.setSearchQuery);
  const caseSensitive = useAppStore((s) => s.searchCaseSensitive);
  const setSearchCaseSensitive = useAppStore((s) => s.setSearchCaseSensitive);
  const regexOn = useAppStore((s) => s.searchRegex);
  const setSearchRegex = useAppStore((s) => s.setSearchRegex);
  // "いま" — read directly here (not just through `searchNav.currentNumber`)
  // so `restartOriginIfCurrentOffscreen` can check its own row's on-screen
  // position at the exact moment of a next/prev trigger; `searchNav.next`/
  // `prev` never read this themselves anymore (see their own doc,
  // `lib/useSearch.ts`) — they take whatever restart decision was already
  // made here as an explicit argument instead.
  const searchCurrent = useAppStore((s) => s.searchCurrent);
  const selectDecl = useAppStore((s) => s.selectDecl);
  // Ctrl+F/⌘+F and F3/Shift+F3 stand down while a truly modal dialog is open —
  // decided from the DOM in the listener below, so no per-dialog flag is read here.
  //
  // `ConversationDialog` (docs/design.md §16 "Conversation" "ポップアウト")
  // isn't a true modal (the sidebar stays usable — see that component's
  // own doc; it carries no `aria-modal`), but its backdrop still covers the
  // diff pane, so opening the search bar underneath it while it's open would
  // leave the bar's own input hidden behind the backdrop and unreachable, and
  // Esc would close the DIALOG instead of the bar. Same stand-down, via the
  // store flag, for that reason (`CheckRunDialog` likewise).
  const diffCovered = useAppStore(selectDiffCovered);

  const filesQuery = useFiles(sessionId);
  const orderedPaths = useMemo(
    () => flattenFiles(buildFileTree(filesQuery.data ?? [])).map((f) => f.path),
    [filesQuery.data],
  );
  // `enabled: false` — the ONLY thing that should actually trigger the
  // `/diffs` fetch is `useSearch`'s own internal `useAllDiffs` call, gated
  // on `open && debouncedQuery non-empty` (see that hook's own doc) — this
  // instance exists purely to READ the shared query cache (same key, so
  // `data`/`isError` all reflect whatever the OTHER instance fetched,
  // `enabled` here or not) for `landOn`'s covering-declaration lookup and
  // `formatMatchCount`'s `fetchFailed`.
  const allDiffs = useAllDiffs(sessionId, false);
  const { barRef, anchorStyle } = useBarAnchor(open, headerBarEl);

  const inputRef = useRef<HTMLInputElement>(null);
  // Bumped every time Ctrl+F/⌘+F fires WHILE the bar is already open — see
  // `openOrRefocus`'s own doc. Not used for anything but retriggering the
  // focus/select-all effect below (its own value is never read).
  const [focusNonce, setFocusNonce] = useState(0);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open, focusNonce]);

  /** Ctrl+F/⌘+F: opens the bar (or just refocuses/re-selects the input if
   * it's already open) and reseeds the query from any current single-line
   * text selection — docs/design.md §20 "検索" "キー", every press, not
   * just the first (browser find bars work the same way). Does NOT measure
   * or store anything about the scroll position anymore — see
   * `restartOriginIfCurrentOffscreen`/`goNext`/`goPrev` below: since a
   * 2026-09-25 review (#131) the "step from いま, or restart from the
   * screen's current top row" decision is made fresh at each actual
   * Enter/Shift+Enter/nav-button press instead, by checking whether
   * "いま" is really on screen AT THAT MOMENT — which also covers the case
   * this function used to special-case (Ctrl+F pressed again after
   * scrolling with the bar left open) without needing Ctrl+F to do
   * anything about it at all. */
  const openOrRefocus = useCallback(() => {
    const seed = seedQueryFromSelection(typeof window !== 'undefined' ? window.getSelection()?.toString() : null);
    if (seed !== null) setSearchQuery(seed);
    openSearchStore();
    setFocusNonce((n) => n + 1);
  }, [setSearchQuery, openSearchStore]);

  const handleClose = useCallback(() => {
    closeSearchStore();
    scrollElRef.current?.focus();
  }, [closeSearchStore, scrollElRef]);

  /**
   * Lands on `m` — docs/design.md §20 "検索" "着地". `m` is always a
   * NAVIGABLE match (`useSearch`'s own "飛ばす" filter already excludes a
   * collapsed file or a `hideViewed`-hidden declaration from ever being
   * "current"), so unlike an ordinary jump this never has to reveal
   * anything server-side (`hideViewed`/`collapsed`) — only the STILL-open
   * things a search landing is allowed to open in place: a folded
   * declaration (`declFolds`), an un-expanded hunk gap, a collapsed
   * rendered "run", a folded thread card, or a collapsed tail block (段階
   * 2a "b3") — each landing effect's own job (`SplitDiff.tsx`/
   * `RenderedDiff.tsx`/`FileDiffSection.tsx`).
   *
   * A `'line'` match lands the same way 段階 1 always did: find the
   * declaration covering `m.row` (so the CURSOR sits on it — a following
   * `n`/`p` continues from there, not from nowhere), then `selectDecl` with
   * a `'row'`/`'renderedRow'` anchor for the exact scroll position (not
   * just the declaration's own first line). The two modes differ in how the
   * covering declaration/row are looked up, and in which `ScrollAnchor`
   * KIND they build — `m.row` is a `FileDiff.rows` index for `raw`
   * (`lib/decls.ts`'s `unitAtRow`, `{kind: 'row', ...}`) but a
   * `RenderedDiffResponse.rows` index for `rendered`
   * (`lib/renderedComments.ts`'s `coveringDeclAtRenderedRow`, which itself
   * needs the raw `diffRows` too — `declAnchorRows`'s own doc —
   * `{kind: 'renderedRow', ...}`). Two DIFFERENT anchor kinds, not the same
   * `'row'` kind reused across two row-spaces, is what keeps a stale
   * `selection.anchor` safe across a raw/rendered display-mode toggle — see
   * `lib/history.ts`'s `ScrollAnchor` doc for the full reasoning;
   * `SplitDiff.tsx` only ever reads `'row'`/`'peek'`/`'thread'`,
   * `RenderedDiff.tsx` only ever reads `'renderedRow'`/`'thread'`, so
   * whichever of the two ISN'T currently mounted for `m.path` simply falls
   * back to the plain declaration-first-line landing instead of misreading
   * the other's row index.
   *
   * A `'fileName'` match (段階 2a "a4") lands like a plain file-tree click
   * with no declaration selected at all (`decl: null`, `unfold: false`,
   * `anchor: null`) — `DiffView.tsx`'s own file-level scroll effect (not
   * either declaration-scroll effect) is what actually brings the file's
   * header to the top of the pane; `unfold: false` is what keeps a collapsed
   * file collapsed (a4: "Don't expand a collapsed file").
   *
   * A `'comment'` match (段階 2a "b4") builds a `{kind: 'thread'}` anchor —
   * `threadId`/`commentId` name the exact comment; the covering declaration
   * is looked up the SAME way a `'line'` match's is, but only for an
   * `'inline'` comment (a `'tail'` one has no row to look one up against at
   * all, so `decl` stays `null` — `FileDiffSection.tsx`'s own tail-landing
   * effect doesn't need a cursor-bearing declaration to open its block).
   *
   * A `'peek'` match (段階 2b "着地") builds a `{kind: 'peekLine'}` anchor —
   * `m.row` is the chain's own ORIGIN row (never `m.depth`'s own
   * declaration's row-space), so the covering declaration is looked up the
   * SAME way a raw `'line'` match's is (`m.mode` doesn't exist on this kind
   * at all — a peek only ever lives in `SplitDiff`'s raw view). `SplitDiff.tsx`
   * resolves `'peekLine'` self-contained, the same way it resolves
   * `'thread'` — never falling back to the plain `'row'`/declaration-first-
   * line landing below it.
   *
   * `flash: false` on every kind — see `Selection.flash`'s own doc
   * (`store.ts`) for why: a search landing happens far too often (Enter
   * held, stepping through dozens of matches) for a "just navigated
   * here" flash on every one to be anything but noise.
   *
   * `unfold: false` on EVERY kind (2026-09-25 review, #131 — every kind used
   * to pass `true` except `'fileName'`): docs/design.md §20 "検索" "範囲"
   * now skips anything not currently displayed rather than opening it in
   * place, so a search landing never needs to reveal a folded declaration, an
   * un-expanded hunk gap/rendered run, a folded thread card, a collapsed tail
   * block, or a closed rendered popover — `useSearch`'s own `filterNavigable`
   * already keeps a match behind any of those from ever becoming "current" to
   * begin with (same as it already did for a collapsed file/`hideViewed`,
   * which never got `unfold: true` either). The landing effects
   * (`SplitDiff.tsx`/`RenderedDiff.tsx`/`FileDiffSection.tsx`) that used to
   * open those in place no longer do.
   */
  const landOn = useCallback(
    (m: SearchMatch) => {
      if (m.kind === 'fileName') {
        selectDecl(m.path, null, { unfold: false, anchor: null, flash: false });
        return;
      }
      const sfd = allDiffs.data?.files.find((f) => f.path === m.path);
      const decls = sfd?.diff.decls ?? null;
      if (m.kind === 'comment') {
        let coveringKey: string | null = null;
        if (m.location === 'inline') {
          if (m.mode === 'rendered') {
            coveringKey = coveringDeclAtRenderedRow(decls, sfd?.diff.rows ?? [], collapseMermaidRowsCached(sfd?.rendered?.rows ?? []), m.row)?.key ?? null;
          } else {
            coveringKey = (decls ? unitAtRow(decls, m.row) : null)?.key ?? null;
          }
        }
        selectDecl(m.path, coveringKey, {
          unfold: false,
          anchor: { kind: 'thread', threadId: m.threadId, commentId: m.commentId },
          flash: false,
        });
        return;
      }
      if (m.kind === 'peek') {
        // 段階 2b: `m.row` is the chain's own ORIGIN row in `m.path`'s raw
        // `FileDiff.rows` (never `m.depth`'s own declaration's row-space —
        // `PeekSearchMatch`'s own doc) — the covering declaration is looked
        // up the same way a raw `'line'` match's is, so the cursor lands on
        // whatever unit covers the row the peek is attached to, same as
        // every other raw landing here.
        const coveringKey = (decls ? unitAtRow(decls, m.row) : null)?.key ?? null;
        selectDecl(m.path, coveringKey, {
          unfold: false,
          anchor: { kind: 'peekLine', rowIndex: m.row, depth: m.depth, localIndex: m.localIndex, side: m.side },
          flash: false,
        });
        return;
      }
      if (m.mode === 'rendered') {
        const renderedRows = sfd?.rendered?.rows ?? [];
        const coveringKey = coveringDeclAtRenderedRow(decls, sfd?.diff.rows ?? [], collapseMermaidRowsCached(renderedRows), m.row)?.key ?? null;
        const row = renderedRows[m.row];
        selectDecl(m.path, coveringKey, {
          unfold: false,
          anchor: { kind: 'renderedRow', rowIndex: m.row, side: renderedMatchLandingSide(m.side, row ?? { head: null }), start: m.start },
          flash: false,
        });
        return;
      }
      const coveringKey = (decls ? unitAtRow(decls, m.row) : null)?.key ?? null;
      selectDecl(m.path, coveringKey, {
        unfold: false,
        // Issue #229: `side` lets a Unified landing pick the `-` line for a
        // LEFT match (Split ignores it).
        anchor: { kind: 'row', rowIndex: m.row, side: m.side === 'left' || m.side === 'right' || m.side === 'both' ? m.side : undefined },
        flash: false,
      });
    },
    [allDiffs.data, selectDecl],
  );

  // Every next/prev trigger (Enter/Shift+Enter, the ↑/↓ buttons)
  // goes through one of these two, which is exactly why
  // `restartOriginIfCurrentOffscreen` lives here rather than being
  // duplicated at each call site — docs/design.md §20 "検索" "起点":
  // measures fresh, right at THIS press, whether "いま" is still on screen,
  // and only passes a restart origin to `searchNav.next`/`prev` when it
  // isn't (or doesn't exist).
  const goNext = useCallback(() => {
    const restart = restartOriginIfCurrentOffscreen(searchCurrent, orderedPaths, scrollElRef.current);
    const m = searchNav.next(restart);
    if (m) landOn(m);
  }, [searchCurrent, orderedPaths, scrollElRef, searchNav, landOn]);
  const goPrev = useCallback(() => {
    const restart = restartOriginIfCurrentOffscreen(searchCurrent, orderedPaths, scrollElRef.current);
    const m = searchNav.prev(restart);
    if (m) landOn(m);
  }, [searchCurrent, orderedPaths, scrollElRef, searchNav, landOn]);

  // Always-on `window` listeners (Ctrl+F/⌘+F, F3/Shift+F3) — this
  // component is mounted for as long as a session is selected, regardless
  // of whether the bar itself is open, exactly so Ctrl+F/⌘+F work
  // "everywhere", including while typing in a comment editor (docs/design.md
  // §20 "検索" "キー": "Ctrl+F / ⌘+F は常に奪う（コメント入力中も）"). Unlike
  // `App.tsx`'s `GlobalShortcuts`/`KeyboardNav`, this deliberately does NOT
  // check `isTypingTarget` first.
  //
  // F3/Shift+F3 have no key assignment at all (user decision 2026-09-25,
  // #131: Enter/Shift+Enter in the search bar already cover next/previous) —
  // a plain F3/Shift+F3 still gets `preventDefault` (so a WebView/the
  // browser's own find UI never opens) but nothing else happens, open or
  // closed. This replaces what used to be here: F3/Shift+F3 acting as
  // next/prev only while the bar was open, and before that (removed by an
  // earlier 2026-09-25 review, #131) a closed bar's F3 queuing a landing
  // behind a manual `refetch()` of a possibly-invalidated `/diffs` cache.
  //
  // While a truly modal dialog (`aria-modal="true"`) is in the DOM, or
  // `diffCovered` — this returns WITHOUT `preventDefault`, i.e. does nothing at
  // all rather than fighting the dialog for the keystroke, which also means the
  // browser's OWN Ctrl+F still opens (a deliberate trade-off: the dialog keeps
  // the key). The modal check reads the DOM at keypress time rather than
  // counting store flags — see `isModalDialogOpen`.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (diffCovered || isModalDialogOpen()) return;
      // docs/design.md §27 (defence): xterm `preventDefault`s and
      // `stopPropagation`s every key it consumes, so Ctrl+F typed into the
      // terminal (readline's forward-char) never reaches this window
      // listener anyway; this keeps it that way if that ever changes. ⌘+F on
      // macOS is not consumed by xterm and is still ours.
      if (isOpenSearchShortcut(e, isMac) && (isMac || !isTerminalTarget(e.target))) {
        e.preventDefault();
        openOrRefocus();
        return;
      }
      // A plain F3/Shift+F3 is swallowed (so a WebView/the browser's own
      // find UI never opens) but does nothing else — see this effect's own
      // doc; `lib/searchBar.ts`'s own tests cover `isSwallowedFindKey`
      // directly.
      if (isSwallowedFindKey(e)) e.preventDefault();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [diffCovered, openOrRefocus]);

  const onInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // IME: React's synthetic `KeyboardEvent` type has no
    // `isComposing` field of its own (`e.isComposing` would silently be
    // `undefined`) — only `e.nativeEvent` (the real DOM event) carries it.
    // `keyCode` IS on the synthetic type, so it's passed straight through.
    const action = searchInputAction({ ...e, isComposing: e.nativeEvent.isComposing });
    if (!action) return;
    // Stops here — never reaches a document-level Escape handler
    // (`HelpOverlay`'s capture-phase one, `SessionSwitcher`'s own bubble-
    // phase one). The dropdown is disabled/covered while this bar is
    // open anyway (see `SessionSwitcher`'s own doc), so there is nothing
    // else listening for Escape at this moment in practice — this is just
    // the same belt-and-braces convention every other overlay in this app
    // already follows.
    e.preventDefault();
    e.stopPropagation();
    switch (action) {
      case 'next':
        goNext();
        break;
      case 'prev':
        goPrev();
        break;
      case 'close':
        handleClose();
        break;
      case 'toggleCase':
        setSearchCaseSensitive(!caseSensitive);
        break;
      case 'toggleRegex':
        setSearchRegex(!regexOn);
        break;
    }
  };

  if (!open) return null;

  // `fetchFailed` from `allDiffs.isError` — the diffs
  // fetch's OWN error, not `search.error` (which is only ever "the regex
  // didn't parse"). `allDiffs` here is `enabled: false` (see this
  // component's own doc above) but still reflects the SHARED query cache's
  // state regardless — the same cache `useSearch`'s own (enabled) instance
  // populates.
  const countState = {
    queryEmpty: query.length === 0,
    loading: search.loading,
    fetchFailed: allDiffs.isError,
    error: search.error,
    total: search.total,
    truncated: search.truncated,
    currentNumber: searchNav.currentNumber,
  };
  const countLabel = formatMatchCount(countState, t);
  const danger = isMatchCountDanger(countState);
  const hasMatches = query.length > 0 && search.total > 0;

  return (
    <div className={styles.bar} role="search" ref={barRef} style={anchorStyle ?? undefined}>
      <div className={danger ? `${styles.inputBox} ${styles.inputBoxDanger}` : styles.inputBox}>
        <SearchIcon size={12} className={styles.inputIcon} />
        <input
          ref={inputRef}
          type="text"
          className={styles.input}
          placeholder={t('search.placeholder')}
          value={query}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={onInputKeyDown}
          aria-label={t('search.placeholder')}
          autoCapitalize="off"
          autoCorrect="off"
        />
        <IconButton
          focusRing="inside"
          pressed={caseSensitive}
          onClick={() => setSearchCaseSensitive(!caseSensitive)}
          title={t('common.withKey', { label: t('search.matchCase'), key: 'Alt+C' })}
          label={t('search.matchCase')}
        >
          <span className={styles.glyph}>{MATCH_CASE_GLYPH}</span>
        </IconButton>
        <IconButton
          focusRing="inside"
          pressed={regexOn}
          onClick={() => setSearchRegex(!regexOn)}
          title={t('common.withKey', { label: t('search.regex'), key: 'Alt+R' })}
          label={t('search.regex')}
        >
          <span className={styles.glyph}>.*</span>
        </IconButton>
      </div>
      <span className={danger ? `${styles.count} ${styles.countDanger}` : styles.count}>{countLabel}</span>
      <IconButton
        size={24}
        tone="neutral"
        disabled={!hasMatches}
        onClick={goPrev}
        title={t('common.withKey', { label: t('search.prev'), key: 'Shift+Enter' })}
        label={t('search.prev')}
      >
        ↑
      </IconButton>
      <IconButton
        size={24}
        tone="neutral"
        disabled={!hasMatches}
        onClick={goNext}
        title={t('common.withKey', { label: t('search.next'), key: 'Enter' })}
        label={t('search.next')}
      >
        ↓
      </IconButton>
      <CloseButton size={24} tone="neutral" onClick={handleClose} title={t('common.withKey', { label: t('common.close'), key: 'Esc' })} label={t('search.close')} />
    </div>
  );
}
