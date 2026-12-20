// @vitest-environment happy-dom
//
// What an SSE `open` reads again (Issue #852, docs/design.md §23 「設定の保存」, §44 「言語の決め方」):
// the settings and the language; and when the settings read drops the caches
// that depend on `auto_view_generated`. Also the language following the window focus.

import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionEvents } from './events';
import { keys, useLanguage } from './queries';
import type { Settings } from './types';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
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

const settings = (auto_view_generated: boolean): Settings => ({
  auto_view_generated,
  suggestion_ai_heading: true,
  lsp_update_check: true,
  ui_language: 'auto',
  voice_language: 'auto',
  language: 'en',
});

let autoViewGenerated = false;
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function Harness({ sessionId = 1 }: { sessionId?: number }) {
  useSessionEvents(sessionId);
  useLanguage();
  return null;
}

const gets = (path: string) => apiGet.mock.calls.filter(([p]) => p === path).length;
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const filesInvalidated = () => qc.getQueryState(['session', 1, 'files'])?.isInvalidated === true;
const seedFiles = () => qc.setQueryData(['session', 1, 'files'], []);
const open = async () => {
  await act(async () => FakeEventSource.instances[FakeEventSource.instances.length - 1].emit('open'));
  await settle();
};

beforeEach(async () => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  autoViewGenerated = false;
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/settings') return settings(autoViewGenerated);
    if (path === '/api/language') return { language: 'en' };
    throw new Error(`unexpected GET ${path}`);
  });
  // `refetchOnWindowFocus: false` as in main.tsx: only a query that asks for it follows the focus.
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
  focusManager.setFocused(undefined);
});

describe('settings read on an SSE open', () => {
  it('reads the settings and language again on a reconnect', async () => {
    await open();
    const before = ['/api/settings', '/api/language'].map(gets);
    await open();
    expect(['/api/settings', '/api/language'].map(gets)).toEqual(before.map((n) => n + 1));
  });

  it('drops the viewed-dependent caches on a reconnect only when auto_view_generated changed', async () => {
    seedFiles();
    await open();
    expect(filesInvalidated()).toBe(false);
    await open();
    expect(filesInvalidated()).toBe(false);
    autoViewGenerated = true;
    await open();
    expect(filesInvalidated()).toBe(true);
  });

  it('does not drop them on the first open even with no previous settings', async () => {
    seedFiles();
    expect(qc.getQueryData(keys.settings())).toBeUndefined();
    await open();
    expect(gets('/api/settings')).toBe(1);
    expect(qc.getQueryData(keys.settings())).toEqual(settings(false));
    expect(filesInvalidated()).toBe(false);
  });

  it('drops them on a reconnect with no previous settings', async () => {
    seedFiles();
    await open();
    qc.removeQueries({ queryKey: keys.settings() });
    await open();
    expect(filesInvalidated()).toBe(true);
  });

  it('drops them when the settings could not be read', async () => {
    seedFiles();
    await open();
    apiGet.mockImplementation(async (path) => {
      throw new Error(`GET ${path} failed`);
    });
    await open();
    expect(filesInvalidated()).toBe(true);
  });
});

describe('first open of a new subscription', () => {
  it('reads the language too', async () => {
    const before = ['/api/language'].map(gets);
    await open();
    expect(['/api/language'].map(gets)).toEqual(before.map((n) => n + 1));
  });

  it('drops the caches when the previous settings differ', async () => {
    seedFiles();
    qc.setQueryData(keys.settings(), settings(false));
    autoViewGenerated = true;
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness, { sessionId: 2 })));
    });
    await open();
    expect(filesInvalidated()).toBe(true);
  });
});

describe('first open flag', () => {
  it('is per subscription: a new subscription starts as a first open again', async () => {
    seedFiles();
    await open();
    qc.removeQueries({ queryKey: keys.settings() });
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness, { sessionId: 2 })));
    });
    await open();
    expect(filesInvalidated()).toBe(false);
  });
});

describe('settings query', () => {
  it('is never garbage-collected', async () => {
    await open();
    expect(qc.getQueryCache().find({ queryKey: keys.settings() })?.options.gcTime).toBe(Infinity);
  });
});

describe('language refetch', () => {
  it('reads the language again when the window gets focus', async () => {
    const n = gets('/api/language');
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    expect(gets('/api/language')).toBe(n + 1);
  });
});
