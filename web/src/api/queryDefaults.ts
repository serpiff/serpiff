import type { DefaultOptions } from '@tanstack/react-query';

import { shouldRetryQuery } from './retry';

// The app-wide defaults of the web's queries and mutations around the OS's online state (docs/design.md §108). The other end is
// serpiffd, normally on this machine, so a read and a write go out even while the OS says offline (`'always'`); with the default
// `'online'` they would stay `paused` (a read with no data would read "Loading…" for good, a write would stay sending).
// No query or mutation sets `networkMode` itself. Storybook's client (§26) does not use these: it stays offline on purpose, except for a story with
// `parameters.stubbedFetch`, which answers `fetch` itself (its mutations are `'always'`, and its queries too with `'all'`).
//
// `'always'` makes TanStack Query turn `refetchOnReconnect` off by default (`defaultQueryOptions`, query-core 5.102.8), so it is
// asked for here: stale, failed and invalidated queries are read again once the network is back, as with `'online'` (the phone
// PWA's server is across the network, §90, and what was asked for while disconnected failed).
export const OFFLINE_DEFAULT_OPTIONS = {
  queries: { networkMode: 'always', refetchOnReconnect: true },
  mutations: { networkMode: 'always' },
} as const satisfies DefaultOptions;

/** The app's `QueryClient` defaults (`main.tsx`). Tests use `OFFLINE_TEST_DEFAULT_OPTIONS`. */
export const APP_DEFAULT_OPTIONS = {
  queries: {
    ...OFFLINE_DEFAULT_OPTIONS.queries,
    // Once, but not for a missing clone or a forgotten worktree snapshot (`api/retry.ts`).
    retry: shouldRetryQuery,
    refetchOnWindowFocus: false,
  },
  mutations: OFFLINE_DEFAULT_OPTIONS.mutations,
} as const satisfies DefaultOptions;

/** What the offline tests build their `QueryClient` with: the same offline behaviour as the app, and no retry. */
export const OFFLINE_TEST_DEFAULT_OPTIONS = {
  queries: { ...OFFLINE_DEFAULT_OPTIONS.queries, retry: false },
  mutations: OFFLINE_DEFAULT_OPTIONS.mutations,
} as const satisfies DefaultOptions;
