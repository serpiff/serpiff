// @vitest-environment happy-dom
//
// The Suggestions hooks (Issue #347, docs/design.md §24): the cache key under
// `['session', id, 'suggestions']`, `useSuggestions` reading for a
// `local_branch` session too, and which caches a successful Accept / Accept all
// (threads AND suggestions), a Deny (suggestions only) or a failed Accept
// (suggestions, to re-read) drop. Same raw `createRoot` setup as
// `useCallers.dom.test.ts`; the fetch wrappers are mocked.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import {
  keys,
  useAcceptAllSuggestions,
  useAcceptSuggestion,
  usePutSuggestionState,
  useSuggestionBusy,
  useSuggestions,
  useSuggestionsMutating,
  useThreads,
} from './queries';
import type { SuggestionsResponse } from './types';

const getThreads = vi.fn<(id: number) => Promise<unknown>>();
const getSuggestions = vi.fn<(id: number) => Promise<SuggestionsResponse>>();
const acceptSuggestion = vi.fn<(id: number, suggestionId: number, body?: string) => Promise<unknown>>();
const acceptAllSuggestions = vi.fn<(id: number) => Promise<unknown>>();
const putSuggestionState = vi.fn<(id: number, suggestionId: number, state: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  getSuggestions: (id: number) => getSuggestions(id),
  getThreads: (id: number) => getThreads(id),
  acceptSuggestion: (id: number, suggestionId: number, body?: string) => acceptSuggestion(id, suggestionId, body),
  acceptAllSuggestions: (id: number) => acceptAllSuggestions(id),
  putSuggestionState: (id: number, suggestionId: number, state: string) => putSuggestionState(id, suggestionId, state),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EMPTY: SuggestionsResponse = { running: null, latest: null, summary: null, suggestions: [] };
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

interface Api {
  accept: ReturnType<typeof useAcceptSuggestion>;
  acceptAll: ReturnType<typeof useAcceptAllSuggestions>;
  put: ReturnType<typeof usePutSuggestionState>;
  busy: boolean;
  mutating: boolean;
}
let api: Api;

function Harness() {
  useSuggestions(7);
  useThreads(7, true);
  const accept = useAcceptSuggestion(7, 3);
  const acceptAll = useAcceptAllSuggestions(7);
  const put = usePutSuggestionState(7, 3);
  const busy = useSuggestionBusy(7, 3);
  const mutating = useSuggestionsMutating(7);
  useEffect(() => {
    api = { accept, acceptAll, put, busy, mutating };
  });
  return null;
}

beforeEach(() => {
  getSuggestions.mockReset().mockResolvedValue(EMPTY);
  getThreads.mockReset().mockResolvedValue({ head_sha: 'h', threads: [] });
  acceptSuggestion.mockReset();
  acceptAllSuggestions.mockReset();
  putSuggestionState.mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  });
}

/** Lets TanStack's batched notifications (`useIsMutating`) reach React. */
async function tick() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

/** The keys `invalidateQueries` was asked to drop, as `JSON`. */
function spyInvalidations() {
  const spy = vi.spyOn(qc, 'invalidateQueries');
  return () => spy.mock.calls.map(([filters]) => JSON.stringify((filters as { queryKey: unknown }).queryKey));
}

describe('useSuggestions', () => {
  it('reads the suggestions and caches them under the suggestions key', async () => {
    await mount();
    expect(getSuggestions).toHaveBeenCalledWith(7);
    expect(qc.getQueryData(keys.suggestions(7))).toEqual(EMPTY);
    expect(keys.suggestions(7)).toEqual(['session', 7, 'suggestions']);
  });
});

describe('Accept', () => {
  it('drops threads and suggestions on success (the suggestion becomes a Pending thread)', async () => {
    acceptSuggestion.mockResolvedValue({});
    await mount();
    const dropped = spyInvalidations();
    await act(async () => {
      await api.accept.mutateAsync({ body: 'edited' });
    });
    expect(acceptSuggestion).toHaveBeenCalledWith(7, 3, 'edited');
    expect(dropped()).toContain(JSON.stringify(keys.threads(7)));
    expect(dropped()).toContain(JSON.stringify(keys.suggestions(7)));
  });

  it('re-reads the suggestions (only) after a failure such as already_accepted', async () => {
    acceptSuggestion.mockRejectedValue(new ApiError(409, 'already', undefined, undefined, undefined, undefined, 'already_accepted'));
    await mount();
    const dropped = spyInvalidations();
    await act(async () => {
      await api.accept.mutateAsync({}).catch(() => undefined);
    });
    expect(dropped()).toEqual([JSON.stringify(keys.suggestions(7))]);
  });
});

describe('Accept all', () => {
  it('drops threads and suggestions', async () => {
    acceptAllSuggestions.mockResolvedValue({ accepted: [], failed: [] });
    await mount();
    const dropped = spyInvalidations();
    await act(async () => {
      await api.acceptAll.mutateAsync();
    });
    expect(dropped()).toContain(JSON.stringify(keys.threads(7)));
    expect(dropped()).toContain(JSON.stringify(keys.suggestions(7)));
  });
});

describe('Deny / Restore', () => {
  it('folds the response into the cache and re-reads suggestions, not threads', async () => {
    const s = { id: 3, state: 'open' } as SuggestionsResponse['suggestions'][number];
    getSuggestions.mockResolvedValue({ ...EMPTY, suggestions: [s] });
    putSuggestionState.mockResolvedValue({ ...s, state: 'denied' });
    await mount();
    const dropped = spyInvalidations();
    await act(async () => {
      await api.put.mutateAsync({ state: 'denied' });
    });
    expect(putSuggestionState).toHaveBeenCalledWith(7, 3, 'denied');
    expect(dropped()).toEqual([JSON.stringify(keys.suggestions(7))]);
  });
});

describe('useSuggestionBusy (the card, the sidebar row and Accept all stop each other)', () => {
  it('is true while this suggestion\'s Accept runs, until the re-read has landed', async () => {
    let release: (v: unknown) => void = () => undefined;
    acceptSuggestion.mockReturnValue(new Promise((r) => (release = r)));
    await mount();
    expect(api.busy).toBe(false);
    let done: Promise<unknown> = Promise.resolve();
    await act(async () => {
      done = api.accept.mutateAsync({});
    });
    await tick();
    expect(api.busy).toBe(true);
    await act(async () => {
      release({});
      await done;
    });
    await tick();
    expect(api.busy).toBe(false);
  });

  it('is true while Accept all runs, false for a different suggestion\'s Accept', async () => {
    let release: (v: unknown) => void = () => undefined;
    acceptAllSuggestions.mockReturnValue(new Promise((r) => (release = r)));
    await mount();
    let done: Promise<unknown> = Promise.resolve();
    await act(async () => {
      done = api.acceptAll.mutateAsync();
    });
    await tick();
    expect(api.busy).toBe(true);
    await act(async () => {
      release({ accepted: [], failed: [] });
      await done;
    });
    await tick();
    expect(api.busy).toBe(false);
  });

  it('a mutation stays pending until the suggestions re-read is in (onSettled returns it)', async () => {
    acceptSuggestion.mockResolvedValue({});
    let releaseRead: (v: SuggestionsResponse) => void = () => undefined;
    await mount();
    getSuggestions.mockReturnValue(new Promise((r) => (releaseRead = r)));
    let done: Promise<unknown> = Promise.resolve();
    await act(async () => {
      done = api.accept.mutateAsync({});
      await Promise.resolve();
    });
    await tick();
    expect(api.busy).toBe(true);
    await act(async () => {
      releaseRead(EMPTY);
      await done;
    });
    await tick();
    expect(api.busy).toBe(false);
  });
});

describe('useSuggestionsMutating (what RenderedDiff waits for before judging a popover empty)', () => {
  it('is true from the Accept until both re-reads (suggestions and threads) are in', async () => {
    acceptSuggestion.mockResolvedValue({});
    await mount();
    expect(api.mutating).toBe(false);
    let releaseSuggestions: (v: SuggestionsResponse) => void = () => undefined;
    let releaseThreads: (v: unknown) => void = () => undefined;
    getSuggestions.mockReturnValue(new Promise((r) => (releaseSuggestions = r)));
    getThreads.mockReturnValue(new Promise((r) => (releaseThreads = r)));
    let done: Promise<unknown> = Promise.resolve();
    await act(async () => {
      done = api.accept.mutateAsync({});
      await Promise.resolve();
    });
    await tick();
    expect(api.mutating).toBe(true);
    // The suggestions re-read lands first: still not settled (the threads one is out).
    await act(async () => {
      releaseSuggestions(EMPTY);
    });
    await tick();
    expect(api.mutating).toBe(true);
    await act(async () => {
      releaseThreads({ head_sha: 'h', threads: [] });
      await done;
    });
    await tick();
    expect(api.mutating).toBe(false);
  });
});
