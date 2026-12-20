// docs/design.md §20 "検索": the CSS Custom
// Highlight API (`CSS.highlights` + `::highlight()`) path for a rendered
// Markdown `html` block's own search-match highlighting — used INSTEAD OF
// the translucent DOM-overlay approach (`RenderedDiff.tsx`'s own
// `SearchHighlightBox`) wherever the runtime supports it, since painting a
// highlight this way composites CORRECTLY with whatever background the
// matched text's own element already has (an added/removed unit's own
// `.unitTintAdded`/`.unitTintRemoved`, e.g.) with no DOM-stacking tricks at
// all — the browser paints a registered highlight as an intrinsic part of
// its own text-rendering pipeline (the same layer `::selection` occupies),
// strictly behind the glyphs themselves, regardless of which element they
// happen to sit inside. Where the runtime DOESN'T support it (some WKWebView
// versions — the reason docs/design.md §20 says not to rely on it
// unconditionally), `RenderedDiff.tsx` falls back to the overlay approach
// instead — see that component's own `measure()`.
//
// `Highlight` objects (and `CSS.highlights` itself) are DOCUMENT-GLOBAL, not
// scoped to any one component instance — several Markdown files' own
// `RenderedDiff` can be mounted at once (a session's whole diff pane is one
// continuous scroll of every changed file), so this module holds exactly
// ONE shared `Highlight` per class (match/current), registered once, that
// every mounted row adds its own ranges into/removes them from — it never
// creates a fresh `Highlight` and overwrites the registration, which would
// silently drop every OTHER row's/file's own ranges.

export const SEARCH_MATCH_HIGHLIGHT_NAME = 'serpiff-search-match';
export const SEARCH_CURRENT_HIGHLIGHT_NAME = 'serpiff-search-current';
// docs/design.md §19 "語単位の差分" (#88): the changed words of a compared
// pair of rendered units, painted under the search highlights (`priority`).
export const INLINE_REMOVED_HIGHLIGHT_NAME = 'serpiff-inline-removed';
export const INLINE_ADDED_HIGHLIGHT_NAME = 'serpiff-inline-added';

/** `true` when `CSS.highlights`/the global `Highlight` constructor both
 * exist — checked once (module load, so every caller shares the same
 * answer), not per call: support doesn't change mid-session. */
export const HIGHLIGHT_API_SUPPORTED =
  typeof CSS !== 'undefined' && typeof CSS.highlights === 'object' && CSS.highlights !== null && typeof Highlight !== 'undefined';

let matchHighlight: Highlight | null = null;
let currentHighlight: Highlight | null = null;
let inlineRemovedHighlight: Highlight | null = null;
let inlineAddedHighlight: Highlight | null = null;

/** The shared match/current `Highlight` objects, creating and registering
 * them (`CSS.highlights.set`) on the very first call — `null` when
 * {@link HIGHLIGHT_API_SUPPORTED} is `false`. Idempotent: a later call
 * returns the SAME two objects, never re-registers (which would replace —
 * and so momentarily blank — whatever every other mounted row already
 * added). */
function sharedHighlights(): { match: Highlight; current: Highlight; inlineRemoved: Highlight; inlineAdded: Highlight } | null {
  if (!HIGHLIGHT_API_SUPPORTED) return null;
  if (!inlineRemovedHighlight || !inlineAddedHighlight) {
    // Priority 0 (the default); the search ones are above it.
    inlineRemovedHighlight = new Highlight();
    inlineAddedHighlight = new Highlight();
    CSS.highlights.set(INLINE_REMOVED_HIGHLIGHT_NAME, inlineRemovedHighlight);
    CSS.highlights.set(INLINE_ADDED_HIGHLIGHT_NAME, inlineAddedHighlight);
  }
  if (!matchHighlight) {
    matchHighlight = new Highlight();
    matchHighlight.priority = 1;
    CSS.highlights.set(SEARCH_MATCH_HIGHLIGHT_NAME, matchHighlight);
  }
  if (!currentHighlight) {
    currentHighlight = new Highlight();
    currentHighlight.priority = 2;
    CSS.highlights.set(SEARCH_CURRENT_HIGHLIGHT_NAME, currentHighlight);
  }
  return { match: matchHighlight, current: currentHighlight, inlineRemoved: inlineRemovedHighlight, inlineAdded: inlineAddedHighlight };
}

/** One row's own currently-registered ranges — {@link syncRowHighlights}'s
 * own bookkeeping, so it can remove exactly what IT added before adding a
 * fresh set (a `Highlight` is a `Set`-like collection of `Range` OBJECTS,
 * not values — nothing removes a stale range on its own just because the
 * text it pointed at changed). */
export interface RowHighlightRanges {
  match: Range[];
  current: Range[];
  inlineRemoved: Range[];
  inlineAdded: Range[];
}

export function emptyRowHighlightRanges(): RowHighlightRanges {
  return { match: [], current: [], inlineRemoved: [], inlineAdded: [] };
}

/**
 * Replaces `prev` (this row's own previously-registered ranges) with `next`
 * in the shared highlights — removes every range `prev` added, adds every
 * range in `next`. A no-op (besides forgetting `prev`) when
 * {@link HIGHLIGHT_API_SUPPORTED} is `false`. Returns `next` so a caller can
 * store it as the new `prev` for next time (`RenderedDiff.tsx`'s `RowItem`,
 * in a plain `useRef` — this never needs to be React state, since nothing
 * here affects what React itself renders; it's a side effect on a
 * browser-global registry, the same category of work `measure()` already
 * does imperatively via `el.classList.toggle(...)` for unit tints).
 */
export function syncRowHighlights(prev: RowHighlightRanges, next: RowHighlightRanges): RowHighlightRanges {
  const shared = sharedHighlights();
  if (!shared) return next;
  for (const r of prev.match) shared.match.delete(r);
  for (const r of prev.current) shared.current.delete(r);
  for (const r of prev.inlineRemoved) shared.inlineRemoved.delete(r);
  for (const r of prev.inlineAdded) shared.inlineAdded.delete(r);
  for (const r of next.match) shared.match.add(r);
  for (const r of next.current) shared.current.add(r);
  for (const r of next.inlineRemoved) shared.inlineRemoved.add(r);
  for (const r of next.inlineAdded) shared.inlineAdded.add(r);
  return next;
}

/** Clears every range a row registered — called from that row's own
 * `RowItem` unmount cleanup, so a closed/collapsed/re-folded row's ranges
 * don't keep highlighting text that's no longer even on screen (or, worse,
 * DOM nodes that have since been detached or reused for something else). */
export function clearRowHighlights(prev: RowHighlightRanges): void {
  syncRowHighlights(prev, emptyRowHighlightRanges());
}
