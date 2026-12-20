// @vitest-environment happy-dom
//
// `GET /api/lsp/updates` is read again on the `lsp_updates_updated` SSE event and on every SSE `open`
// (Issue #1033, docs/design.md §8 「入っている言語サーバーの更新」); the check mutation puts its answer
// straight into the cache.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionEvents } from './events';
import { LSP_UPDATES_POLL_MS, keys, useCheckLspUpdates, useLspUpdates, useLspUpdatesPolling } from './queries';
import type { LspUpdates } from './types';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string) => apiPost(path),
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

const NONE: LspUpdates = { checked_at: null, checking: false, languages: {} };
const GO: LspUpdates = {
  checked_at: '2026-11-10T00:12:34Z',
  checking: false,
  languages: { go: { current: 'v0.23.0', latest: 'v0.24.0', update_command: 'go install golang.org/x/tools/gopls@latest' } },
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let answer: LspUpdates;

function Harness() {
  useSessionEvents(1);
  useLspUpdates();
  const check = useCheckLspUpdates();
  return createElement('button', { id: 'check', onClick: () => check.mutate() });
}

const gets = () => apiGet.mock.calls.filter(([p]) => p === '/api/lsp/updates').length;
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const source = () => FakeEventSource.instances[FakeEventSource.instances.length - 1];

beforeEach(async () => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  answer = NONE;
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/lsp/updates') return answer;
    return [];
  });
  apiPost.mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  });
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('lsp/updates refetch', () => {
  it('reads it on mount, and again on an SSE open (the first one and a reconnect)', async () => {
    expect(gets()).toBe(1);
    await act(async () => source().emit('open'));
    await settle();
    expect(gets()).toBe(2);
    await act(async () => source().emit('open'));
    await settle();
    expect(gets()).toBe(3);
  });

  it('reads it again on lsp_updates_updated and shows the new answer', async () => {
    answer = GO;
    await act(async () => source().emit('lsp_updates_updated', '{"type":"lsp_updates_updated"}'));
    await settle();
    expect(gets()).toBe(2);
    expect(qc.getQueryData(keys.lspUpdates())).toEqual(GO);
  });

  it('ignores a malformed lsp_updates_updated', async () => {
    await act(async () => source().emit('lsp_updates_updated', '{"type":"other"}'));
    await settle();
    expect(gets()).toBe(1);
  });
});

describe('useCheckLspUpdates', () => {
  it('posts to updates/check and puts the answer into the cache', async () => {
    apiPost.mockResolvedValue(GO);
    await act(async () => {
      (container.querySelector('#check') as HTMLButtonElement).click();
    });
    await settle();
    expect(apiPost).toHaveBeenCalledWith('/api/lsp/updates/check');
    expect(qc.getQueryData(keys.lspUpdates())).toEqual(GO);
  });
});

describe('with no SSE (the blocking Setup, the dialog with no session)', () => {
  it('asks again every second while the answer says checking, and stops once it does not', async () => {
    vi.useFakeTimers();
    try {
      let checking = true;
      apiGet.mockImplementation(async () => ({ ...NONE, checking }));
      const plain = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      function Plain() {
        useLspUpdates();
        return null;
      }
      const el = document.createElement('div');
      const r = createRoot(el);
      await act(async () => {
        r.render(createElement(QueryClientProvider, { client: plain }, createElement(Plain)));
      });
      const before = gets();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100);
      });
      expect(gets()).toBeGreaterThanOrEqual(before + 2);
      expect(plain.getQueryData<LspUpdates>(keys.lspUpdates())?.checking).toBe(true);
      checking = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });
      expect(plain.getQueryData<LspUpdates>(keys.lspUpdates())?.checking).toBe(false);
      const after = gets();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(gets()).toBe(after);
      act(() => r.unmount());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useLspUpdatesPolling (the blocking Setup screen)', () => {
  it('reads lsp/updates again every minute only while active', async () => {
    vi.useFakeTimers();
    try {
      const plain = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      function Screen({ active }: { active: boolean }) {
        useLspUpdates();
        useLspUpdatesPolling(active);
        return null;
      }
      const el = document.createElement('div');
      const r = createRoot(el);
      const render = (active: boolean) =>
        act(async () => {
          r.render(createElement(QueryClientProvider, { client: plain }, createElement(Screen, { active })));
        });
      await render(false);
      const base = gets();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(LSP_UPDATES_POLL_MS * 2);
      });
      expect(gets()).toBe(base);
      await render(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(LSP_UPDATES_POLL_MS * 2 + 100);
      });
      expect(gets()).toBe(base + 2);
      await render(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(LSP_UPDATES_POLL_MS * 2);
      });
      expect(gets()).toBe(base + 2);
      act(() => r.unmount());
    } finally {
      vi.useRealTimers();
    }
  });
});
