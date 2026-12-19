// docs/design.md §20 "検索": the one place `useSearch` is actually called
// (its own doc: "meant to be called from exactly ONE place in the component
// tree... with its result handed down via context"). `SearchProvider` wraps
// the whole app (`App.tsx`) — above BOTH `SidebarPanels` (the file tree, for
// its match-count badges) and `DiffView` (the diff pane and the search bar
// itself), which are siblings, not ancestor/descendant, so a context is the
// only way to share one `useSearch` result between them without either
// re-calling the hook (`useSearch`'s own doc says not to: it would rebuild
// the whole search column, and `useAllDiffs`, twice) or threading it through
// prop drilling across `App.tsx`'s two unrelated subtrees.
//
// Provides TWO contexts, not one — see `searchContextValue.ts`'s own doc for
// why the split matters (a perf fix: most consumers only need the
// rarely-changing `SearchResults` half and must never re-render just because
// "current" stepped to a different match).

import type { ReactNode } from 'react';

import { useSearch } from '../../lib/useSearch';
import { SearchCurrentNavContext, SearchResultsContext } from './searchContextValue';

export function SearchProvider({ sessionId, children }: { sessionId: number | undefined; children: ReactNode }) {
  const { results, currentNav } = useSearch(sessionId);
  return (
    <SearchResultsContext.Provider value={results}>
      <SearchCurrentNavContext.Provider value={currentNav}>{children}</SearchCurrentNavContext.Provider>
    </SearchResultsContext.Provider>
  );
}
