// @vitest-environment happy-dom
//
// `useCallers` (Issue #55, docs/design.md §12 "呼び出し元"): the cache key
// under `['session', id, 'lsp', 'callers', …]` and the same 503 re-asking as
// `useCalls` — `starting` / `off` are asked again, `failed` is not. Same raw
// `createRoot` setup as `retryLanguageServer.dom.test.ts`; `apiGet` is mocked.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import { keys, useCallers, useUsages } from './queries';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RESPONSE = { target: {}, callers: [] };
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

type Kind = 'callers' | 'usages';
const CASES: { kind: Kind; hook: typeof useCallers | typeof useUsages; key: (id: number, path: string, line: number, character: number) => readonly unknown[] }[] = [
  { kind: 'callers', hook: useCallers, key: keys.lspCallers },
  { kind: 'usages', hook: useUsages, key: keys.lspUsages },
];
let current = CASES[0];

function Harness({ enabled = true }: { enabled?: boolean }) {
  current.hook(7, 'src/a b.ts', 12, 4, enabled);
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  apiGet.mockReset();
  qc = new QueryClient();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function mount(enabled = true) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness, { enabled })));
  });
}

describe.each(CASES)('$kind hook (useCallers / useUsages, Issue #917)', (c) => {
  beforeEach(() => {
    current = c;
  });

  it(`asks lsp/${c.kind} and caches under its key`, async () => {
    apiGet.mockResolvedValue(RESPONSE);
    await mount();
    expect(apiGet).toHaveBeenCalledWith(`/api/sessions/7/lsp/${c.kind}?path=src%2Fa+b.ts&line=12&character=4`);
    expect(qc.getQueryData(c.key(7, 'src/a b.ts', 12, 4))).toEqual(RESPONSE);
    expect(c.key(7, 'p', 1, 2)).toEqual(['session', 7, 'lsp', c.kind, 'p', 1, 2]);
  });

  it('does not ask while disabled', async () => {
    await mount(false);
    expect(apiGet).not.toHaveBeenCalled();
  });

  it.each(['starting', 'off'] as const)('asks again after a 503 %s', async (state) => {
    apiGet.mockRejectedValueOnce(new ApiError(503, 'x', undefined, undefined, state)).mockResolvedValue(RESPONSE);
    await mount();
    expect(apiGet).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(apiGet).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(c.key(7, 'src/a b.ts', 12, 4))).toEqual(RESPONSE);
  });

  it('does not ask again after a 503 failed', async () => {
    apiGet.mockRejectedValue(new ApiError(503, 'x', undefined, undefined, 'failed'));
    await mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(apiGet).toHaveBeenCalledTimes(1);
  });
});
