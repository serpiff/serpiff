// @vitest-environment happy-dom
//
// Ways a missed SSE `suggestions_updated` is made up for (Issue #347): a manual
// Refresh that finds nothing new (`Unchanged`) re-reads the suggestions, and so
// does every `EventSource` `open` (the first one too, Issue #379: nothing is
// subscribed while another session is viewed, so a run that ended meanwhile
// would stay "Running…" from the cache).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionEvents } from './events';
import { keys, settingsQueryOptions, useRefresh, useSuggestions } from './queries';
import type { SuggestionRun, SuggestionsResponse } from './types';

const apiPost = vi.fn<(path: string) => Promise<unknown>>();
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getSuggestions = vi.fn<(id: number) => Promise<SuggestionsResponse>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiPost: (path: string) => apiPost(path),
  apiGet: (path: string) => apiGet(path),
  // `getSuggestions` calls `apiGet` inside `client.ts`, out of the mock's reach;
  // it has its own fn so `useSuggestions` doesn't take `apiGet`'s queued answers.
  getSuggestions: (id: number) => getSuggestions(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static CLOSED = 2;
  readyState = 0;
  listeners = new Map<string, (e: unknown) => void>();
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, fn);
  }
  close() {}
  emit(type: string, data?: string) {
    this.listeners.get(type)?.({ data });
  }
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let refresh: ReturnType<typeof useRefresh>;

let sessionId = 7;

function Harness() {
  useSessionEvents(sessionId);
  useSuggestions(sessionId);
  const r = useRefresh(sessionId);
  useEffect(() => {
    refresh = r;
  });
  return null;
}

function droppedKeys(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.map(([f]) => JSON.stringify((f as { queryKey?: unknown }).queryKey));
}

beforeEach(() => {
  sessionId = 7;
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  apiPost.mockReset();
  apiGet.mockReset();
  getSuggestions.mockReset();
  getSuggestions.mockResolvedValue({ running: null, latest: null, summary: null, suggestions: [] });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  });
}

const RUN: SuggestionRun = {
  id: 1,
  preset: 'review_en',
  custom_prompt: null,
  model: 'opus',
  status: 'running',
  error: null,
  dropped: 0,
  files_not_sent: [],
  started_at: '2026-09-30T10:00:00Z',
  finished_at: null,
  head_sha: 'a'.repeat(40),
};

describe('sessions list (Issue #380)', () => {
  it('is re-read on every open, and on suggestion_run_updated whatever the session id', async () => {
    await mount();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const source = FakeEventSource.instances[0]!;
    const sessionsKey = JSON.stringify(keys.sessions());
    await act(async () => source.emit('open'));
    expect(droppedKeys(spy).filter((k) => k === sessionsKey)).toHaveLength(1);
    // Session 99 is not the viewed one (7).
    await act(async () => source.emit('suggestion_run_updated', JSON.stringify({ type: 'suggestion_run_updated', session_id: 99 })));
    expect(droppedKeys(spy).filter((k) => k === sessionsKey)).toHaveLength(2);
    await act(async () => source.emit('suggestion_run_updated', '{nope'));
    expect(droppedKeys(spy).filter((k) => k === sessionsKey)).toHaveLength(2);
  });
});

describe('EventSource open', () => {
  it('re-reads the suggestions on every open, the first one included', async () => {
    await mount();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const source = FakeEventSource.instances[0]!;
    await act(async () => source.emit('open'));
    expect(droppedKeys(spy).filter((k) => k === JSON.stringify(keys.suggestions(7)))).toHaveLength(1);
    await act(async () => source.emit('open'));
    expect(droppedKeys(spy).filter((k) => k === JSON.stringify(keys.suggestions(7)))).toHaveLength(2);
  });

  it('re-reads the questions on every open too, and on questions_updated (Issue #774)', async () => {
    await mount();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const source = FakeEventSource.instances[0]!;
    const questionsKey = JSON.stringify(keys.questions(7));
    await act(async () => source.emit('open'));
    expect(droppedKeys(spy).filter((k) => k === questionsKey)).toHaveLength(1);
    await act(async () => source.emit('open'));
    expect(droppedKeys(spy).filter((k) => k === questionsKey)).toHaveLength(2);
    await act(async () => source.emit('questions_updated', JSON.stringify({ type: 'questions_updated', session_id: 7 })));
    expect(droppedKeys(spy).filter((k) => k === questionsKey)).toHaveLength(3);
    await act(async () => source.emit('questions_updated', '{nope'));
    expect(droppedKeys(spy).filter((k) => k === questionsKey)).toHaveLength(3);
  });

  it('replaces a stale running response when coming back to a session', async () => {
    const stale: SuggestionsResponse = { running: RUN, latest: RUN, summary: null, suggestions: [] };
    const done: SuggestionsResponse = {
      running: null,
      latest: { ...RUN, status: 'done', finished_at: '2026-09-30T10:00:26Z' },
      summary: null,
      suggestions: [],
    };
    qc.setQueryData(keys.suggestions(7), stale);
    getSuggestions.mockResolvedValue(done);
    await mount();
    // Viewing another session: the session 7 query has no observer, and its
    // SSE is not subscribed.
    sessionId = 8;
    await mount();
    expect(FakeEventSource.instances).toHaveLength(2);
    sessionId = 7;
    await mount();
    expect(FakeEventSource.instances).toHaveLength(3);
    expect(qc.getQueryData(keys.suggestions(7))).toEqual(stale);
    await act(async () => FakeEventSource.instances[2]!.emit('open'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(getSuggestions).toHaveBeenLastCalledWith(7);
    expect(qc.getQueryData(keys.suggestions(7))).toEqual(done);
  });
});

describe('useRefresh', () => {
  it('re-reads the suggestions when nothing changed (Unchanged)', async () => {
    apiPost.mockResolvedValue({ type: 'unchanged' });
    await mount();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    await act(async () => {
      await refresh.mutateAsync();
    });
    expect(droppedKeys(spy)).toContain(JSON.stringify(keys.suggestions(7)));
    expect(droppedKeys(spy)).toContain(JSON.stringify(keys.threads(7)));
  });
});

describe('settings_updated', () => {
  const event = '{"type":"settings_updated"}';
  // `invalidateViewedDependentQueries` is the only caller that passes a predicate.
  const viewedDrops = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter(([f]) => typeof (f as { predicate?: unknown }).predicate === 'function').length;

  it('drops the file and diff caches when auto_view_generated moved', async () => {
    qc.setQueryData(keys.settings(), { auto_view_generated: false, suggestion_ai_heading: false });
    apiGet.mockResolvedValue({ auto_view_generated: true, suggestion_ai_heading: false });
    await mount();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    await act(async () => FakeEventSource.instances[0]!.emit('settings_updated', event));
    expect(viewedDrops(spy)).toBe(1);
    expect(qc.getQueryData(keys.settings())).toEqual({ auto_view_generated: true, suggestion_ai_heading: false });
  });

  it('leaves them alone when only suggestion_ai_heading moved', async () => {
    qc.setQueryData(keys.settings(), { auto_view_generated: false, suggestion_ai_heading: false });
    apiGet.mockResolvedValue({ auto_view_generated: false, suggestion_ai_heading: true });
    await mount();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    await act(async () => FakeEventSource.instances[0]!.emit('settings_updated', event));
    expect(viewedDrops(spy)).toBe(0);
    expect(qc.getQueryData(keys.settings())).toEqual({ auto_view_generated: false, suggestion_ai_heading: true });
  });

  it('drops them to be safe when the settings cannot be read', async () => {
    qc.setQueryData(keys.settings(), { auto_view_generated: false, suggestion_ai_heading: false });
    apiGet.mockRejectedValue(new Error('down'));
    await mount();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    await act(async () => FakeEventSource.instances[0]!.emit('settings_updated', event));
    expect(viewedDrops(spy)).toBe(1);
  });

  it('decides on a fresh read even when a read sent before the change is still in flight', async () => {
    qc.setQueryData(keys.settings(), { auto_view_generated: false, suggestion_ai_heading: false });
    // The read already in flight will answer with the old value.
    let answerOld: (v: unknown) => void = () => {};
    apiGet.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerOld = resolve;
        }),
    );
    apiGet.mockResolvedValue({ auto_view_generated: true, suggestion_ai_heading: false });
    await mount();
    void qc.fetchQuery({ ...settingsQueryOptions(), staleTime: 0 }).catch(() => {});
    const spy = vi.spyOn(qc, 'invalidateQueries');
    await act(async () => FakeEventSource.instances[0]!.emit('settings_updated', event));
    answerOld({ auto_view_generated: false, suggestion_ai_heading: false });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(viewedDrops(spy)).toBe(1);
    expect(qc.getQueryData(keys.settings())).toEqual({ auto_view_generated: true, suggestion_ai_heading: false });
  });
});
