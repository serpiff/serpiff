import { QueryClient, hashKey, onlineManager } from '@tanstack/react-query';
import type { DefaultedQueryObserverOptions, QueryKey, QueryObserverOptions } from '@tanstack/react-query';

// docs/design.md §26 "react-query に依存する部品". A story lists the cached
// responses it needs as `parameters.queryData`: `[queryKey, response]` pairs
// (keys from `api/queries.ts`'s `keys`). A pair whose second item is an
// `Error` (an `ApiError`, say) makes that query fail with it. A query with no
// pair stays pending (`isPending`, but nothing is in flight: `isFetching` and
// `isLoading` are false). `LOADING` as the response makes a request that never
// answers instead (`isFetching` / `isLoading` true: "Looking up PR…"), and a
// third item `'fetching'` seeds the response and makes the request a component
// starts by itself for that key never finish (`isFetching` true with the data on
// screen: "Checking…"). The client starts no fetch of its own for seeded data,
// so this only shows when the component refetches / invalidates it (the Setup
// dialog does on open).
export const LOADING = Symbol('loading');
export type QuerySeed = readonly [QueryKey, unknown] | readonly [QueryKey, unknown, 'fetching'];

declare module 'storybook/internal/csf' {
  interface Parameters {
    queryData?: readonly QuerySeed[];
    /** The story answers `fetch` itself (it replaces `window.fetch` or spies on `globalThis.fetch`): the client's mutations run offline (`networkMode: 'always'`), so the writes reach that stub; queries stay paused. `'all'` lets the queries reach it too (a story that reads through the stub: the stub makes a new `Response` per call and answers by method and URL, a 404 for the rest). */
    stubbedFetch?: boolean | 'all';
  }
}

// There is no API server behind Storybook, so nothing may ever fetch. Going
// offline makes TanStack Query pause every fetch instead of running it
// (`fetchStatus: 'paused'`, `isFetching: false`), including the ones a
// `refetchInterval` or a mount / invalidate would trigger, so a seeded
// response is never replaced by a failure and a pending query stays pending.
// Mutations pause the same way: pressing Send / Save leaves the button in its
// "in flight" state for good instead of failing, and a mutation a component
// starts by itself (marking a summary as used) cannot surface a spurious error.
// By default the manager listens to the window's `online` / `offline` events
// and goes back online on `online` (waking from sleep, Wi-Fi coming back),
// which would resume every paused query and mutation; with no listener it
// stays where it is put. A story with `parameters.stubbedFetch` answers `fetch`
// itself (`window.fetch` replaced, or `spyOn(globalThis, 'fetch')`), so its client's
// mutations are `networkMode: 'always'` (the manager stays offline) and the writes
// reach that `fetch`; the queries stay paused, as in any story. `stubbedFetch: 'all'`
// makes the queries `'always'` too: then a query with no seeded response (the
// language bridge's `/api/language`, always) reaches the `fetch` as well, so that
// stub makes a new `Response` per call and answers by method and URL. Seeded data is
// not polled or refetched on mount (see below), though an invalidation still reads it again.
onlineManager.setEventListener(() => undefined);
onlineManager.setOnline(false);

// Some queries ask to be re-read: `refetchInterval` (the session list every
// 30 s, `lsp/status`, Calls while a server is starting, the Storybook build
// status), a `staleTime` of 0 with `refetchOnMount` (the review info), or a
// key that changes while mounted (the PR number being typed). Offline pauses
// such a refetch, but the start of one turns a seeded *error* with no data back
// into `pending`, so a seeded failure would read as "Loading…". Every observer
// builds its options through `defaultQueryOptions`, so the story client
// overrides them there:
// - seeded data is never replaced: no polling, no refetch on mount / reconnect,
//   `staleTime: Infinity`;
// - a query marked `LOADING` / `'fetching'` gets a `queryFn` that never settles
//   (with `networkMode: 'always'`): the request that is made (the first one for
//   `LOADING`, a component's own refetch for `'fetching'`) stays in flight;
// - a query seeded with an `Error` gets a `queryFn` that rejects with it (and
//   `networkMode: 'always'`, `retry: false`, so it runs despite being offline),
//   which is exactly what a failed request does, however the query is reached.
class StoryQueryClient extends QueryClient {
  readonly failures = new Map<string, Error>();
  readonly hanging = new Set<string>();

  override defaultQueryOptions<
    TQueryFnData = unknown,
    TError = Error,
    TData = TQueryFnData,
    TQueryData = TQueryFnData,
    TQueryKey extends QueryKey = QueryKey,
    TPageParam = never,
  >(
    options:
      | QueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey, TPageParam>
      | DefaultedQueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey>,
  ): DefaultedQueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey> {
    const base = super.defaultQueryOptions(options);
    const failure = this.failures.get(base.queryHash);
    const hangs = this.hanging.has(base.queryHash);
    return {
      ...base,
      refetchInterval: false as const,
      refetchOnMount: false as const,
      refetchOnReconnect: false as const,
      staleTime: Infinity,
      ...(hangs ? { queryFn: () => new Promise<never>(() => {}), networkMode: 'always' as const } : {}),
      ...(failure ? { queryFn: () => Promise.reject(failure), networkMode: 'always' as const, retry: false as const } : {}),
    } as typeof base;
  }
}

export function createStoryQueryClient(seeds: readonly QuerySeed[], stubbedFetch: boolean | 'all' = false): QueryClient {
  const client = new StoryQueryClient({
    defaultOptions: {
      queries: { gcTime: Infinity, retry: false, refetchOnWindowFocus: false, ...(stubbedFetch === 'all' ? { networkMode: 'always' as const } : {}) },
      ...(stubbedFetch ? { mutations: { networkMode: 'always' as const } } : {}),
    },
  });
  for (const [key, value, fetching] of seeds) {
    if (value instanceof Error) client.failures.set(hashKey(key), value);
    else if (value === LOADING) client.hanging.add(hashKey(key));
    else {
      client.setQueryData(key, value);
      if (fetching) client.hanging.add(hashKey(key));
    }
  }
  return client;
}
