// The `React.Context` objects + reader hooks behind `SearchContext.tsx`'s
// `SearchProvider` — split into their own plain `.ts` module (no JSX)
// specifically so `SearchContext.tsx` only exports COMPONENTS: oxlint's
// `react(only-export-components)` flags a `.tsx` file that also exports a
// plain function/constant (it breaks Fast Refresh for that file) — the same
// reason `lib/scrollAlign.ts` was split out of `SplitDiff.tsx`.
//
// TWO contexts, not one (docs/design.md §20 "検索" — perf): `SearchResults`
// changes only when the MATCHES THEMSELVES do; `SearchCurrentNav` changes on
// every next/prev step. `SplitDiff`/`RenderedDiff`/`FileDiffSection`/
// `FileTree` consume only `SearchResults` — subscribing them to a context
// that also changed on every step would re-render their entire body just
// because Enter/Shift+Enter moved "current" somewhere else, even though (with the
// split) a `Row`/`RowItem` already gets its own current-ness from the store
// directly (`lib/search.ts`'s `currentInRow`), not from either context.
// `SearchBar.tsx` is the only consumer of `SearchCurrentNav`.

import { createContext, useContext } from 'react';

import type { SearchCurrentNav, SearchResults } from '../../lib/useSearch';

export const SearchResultsContext = createContext<SearchResults | null>(null);
export const SearchCurrentNavContext = createContext<SearchCurrentNav | null>(null);

/**
 * Reads the app's shared `SearchResults` — every consumer that needs match
 * counts/highlighting (`SearchBar`, `SplitDiff`, `RenderedDiff`,
 * `FileDiffSection`, `FileTree`) calls this instead of `useSearch` directly.
 * `SearchProvider` is always mounted (`App.tsx`, regardless of whether a
 * session is selected: `useSearch(undefined)` is safe and simply reports no
 * matches), so this never actually returns `null` in practice; throwing
 * instead of silently returning some `open: false` stand-in catches a
 * consumer accidentally rendered outside `SearchProvider`.
 */
export function useSearchContext(): SearchResults {
  const ctx = useContext(SearchResultsContext);
  if (!ctx) throw new Error('useSearchContext must be used within a SearchProvider');
  return ctx;
}

/** Reads `currentNumber`/`next`/`prev` — see this module's own doc for why
 * these live in a SEPARATE context from `useSearchContext`'s. `SearchBar.tsx`
 * is the one caller. */
export function useSearchCurrentNav(): SearchCurrentNav {
  const ctx = useContext(SearchCurrentNavContext);
  if (!ctx) throw new Error('useSearchCurrentNav must be used within a SearchProvider');
  return ctx;
}
