// @vitest-environment happy-dom
//
// `LanguageBridge` (docs/design.md §44 「言語の決め方」): the store's language follows `GET /api/language`,
// which answers before the agreement; the app's `serpiff:language-updated` window event reads it again.

import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import { keys } from '../api/queries';
import { useAppStore } from '../store';
import { LANGUAGE_UPDATED_EVENT, LanguageBridge } from './LanguageBridge';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let served: 'en' | 'ja';
let fails: boolean;

/**
 * One timer tick. TanStack Query tells observers on a timer too, so a single tick can end before a
 * read's result arrives: use `vi.waitFor` for what should change, and `failed()` before this for
 * what should not.
 */
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

/**
 * Waits until the last read of the language has failed, for the checks that something stayed as it
 * was (that nothing changed can't be waited for). Call `settle()` after it so the timer queued by
 * then has run.
 */
const failed = () =>
  vi.waitFor(() => {
    const state = qc.getQueryState(keys.language());
    expect(state?.fetchStatus).toBe('idle');
    expect(state?.status).toBe('error');
  });

async function mount() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(LanguageBridge)));
  });
  await settle();
}

beforeEach(() => {
  // Run TanStack's observer notifications inside act, so the updates `vi.waitFor` polls for don't warn.
  notifyManager.setNotifyFunction((fn) => act(fn));
  useAppStore.setState({ language: 'en' });
  served = 'ja';
  fails = false;
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    // Before the agreement everything else is refused.
    if (path === '/api/language') {
      if (fails) throw new Error('down');
      return { language: served };
    }
    throw new ApiError(403, 'agree first', undefined, undefined, undefined, undefined, 'consent_required');
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  notifyManager.setNotifyFunction((fn) => fn());
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
  document.documentElement.lang = 'en';
});

describe('LanguageBridge', () => {
  it('puts the language of GET /api/language in the store, without asking /api/settings', async () => {
    await mount();
    await vi.waitFor(() => expect(useAppStore.getState().language).toBe('ja'));
    expect(apiGet.mock.calls.map((c) => c[0])).toEqual(['/api/language']);
  });

  it('keeps <html lang> in step with the language shown', async () => {
    await mount();
    await vi.waitFor(() => expect(document.documentElement.lang).toBe('ja'));
    served = 'en';
    act(() => void window.dispatchEvent(new Event(LANGUAGE_UPDATED_EVENT)));
    await vi.waitFor(() => expect(document.documentElement.lang).toBe('en'));
  });

  it('reads it again on serpiff:language-updated', async () => {
    await mount();
    await vi.waitFor(() => expect(useAppStore.getState().language).toBe('ja'));
    served = 'en';
    act(() => void window.dispatchEvent(new Event(LANGUAGE_UPDATED_EVENT)));
    await vi.waitFor(() => expect(useAppStore.getState().language).toBe('en'));
    expect(apiGet).toHaveBeenCalledTimes(2);
  });

  it('reads it again when the query is invalidated (the SSE settings_updated does that)', async () => {
    await mount();
    await vi.waitFor(() => expect(useAppStore.getState().language).toBe('ja'));
    served = 'en';
    await act(async () => void qc.invalidateQueries({ queryKey: keys.language() }));
    await vi.waitFor(() => expect(useAppStore.getState().language).toBe('en'));
  });

  it('stays en while there is no answer, and keeps the last language when a read fails', async () => {
    fails = true;
    await mount();
    await failed();
    await settle();
    expect(useAppStore.getState().language).toBe('en');
    fails = false;
    act(() => void window.dispatchEvent(new Event(LANGUAGE_UPDATED_EVENT)));
    await vi.waitFor(() => expect(useAppStore.getState().language).toBe('ja'));
    fails = true;
    act(() => void window.dispatchEvent(new Event(LANGUAGE_UPDATED_EVENT)));
    await failed();
    await settle();
    expect(useAppStore.getState().language).toBe('ja');
  });

  it('stops listening when it unmounts', async () => {
    await mount();
    // After the unmount the query has no observer, so a refetch would not tell a leftover listener: watch the call.
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    act(() => root.unmount());
    root = createRoot(container);
    act(() => void window.dispatchEvent(new Event(LANGUAGE_UPDATED_EVENT)));
    await settle();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
