// @vitest-environment happy-dom
//
// The row that says a trusted language is ready goes away 4s later (docs/design.md §8 「信頼」), also
// while `lsp/status` is read every 2s and changes each time (Issue #1691).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import { LSP_INSTALL_SUCCESS_FADE_MS } from '../../lib/lspInstall';
import { useAppStore } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffView } from './DiffView';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const INFO = {
  id: 1,
  kind: { type: 'local_branch', name: 'b' },
  branch_pr: null,
  base_ref: 'origin/main',
  head_sha: 'h',
  merge_base_sha: 'm',
  github_sync: { enabled: false, state: 'clean', error: null },
  worktree_status: null,
};

/** Rust is ready; Go keeps changing its warning, so every read is a new object. */
const status = (n: number) => ({
  enabled: true,
  languages: {
    rust: { enabled: true, state: 'ready', reason: null, extensions: ['rs'] },
    go: { enabled: true, state: 'starting', reason: `try ${n}`, extensions: ['go'] },
  },
});

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  let reads = 0;
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return INFO;
    if (url === '/api/sessions/1/commits') return { merge_base: 'm', commits: [] };
    if (url.endsWith('/files')) return [];
    if (url.endsWith('/lsp/status')) return status(++reads);
    return new Promise(() => {});
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useAppStore.setState({ selectedSessionId: 1, view: 'changes', sidebarPanel: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.getState().setLspTrustState(1, undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the fade of a finished trust', () => {
  it('is not started over by each new lsp/status', async () => {
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            SearchResultsContext.Provider,
            { value: EMPTY_SEARCH },
            createElement(
              SearchCurrentNavContext.Provider,
              { value: EMPTY_SEARCH_NAV },
              createElement(DiffSourceProvider, { readOnly: false, commit: null } as never, createElement(DiffView, { sessionId: 1 })),
            ),
          ),
        ),
      );
    });
    await tick(0);
    await act(async () => useAppStore.getState().setLspTrustState(1, { status: 'started', languageIds: ['rust'] }));
    const reads = () => apiGet.mock.calls.filter(([u]) => u.endsWith('/lsp/status')).length;
    const before = reads();
    await tick(LSP_INSTALL_SUCCESS_FADE_MS - 1);
    expect(reads()).toBeGreaterThan(before);
    expect(qc.getQueryData<{ languages: { go: { reason: string } } }>(keys.lspStatus(1))?.languages.go.reason).not.toBe(`try ${before}`);
    expect(useAppStore.getState().lspTrust[1]?.status).toBe('started');
    await tick(1);
    expect(useAppStore.getState().lspTrust[1]).toBeUndefined();
  });
});
