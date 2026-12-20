// @vitest-environment happy-dom
//
// An LSP request for a language the cached `lsp/status` says is `off` shows
// that language as `starting` right away (docs/design.md §38「言語サーバー」):
// the servers start lazily, so the 30s poll would skip `starting`. The
// existing 2s poll (while a language is `starting`) then brings the real state.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Query } from '@tanstack/react-query';
import { act, createElement } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiffSourceProvider } from '../components/DiffSourceProvider/DiffSourceProvider';
import { keys, useHover, useLspStatus } from './queries';
import type { LspStatusResponse } from './types';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHA = 'b'.repeat(40);
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

type State = 'off' | 'starting' | 'ready' | 'failed';
function status(ts: State, go: State = 'off', over: Partial<LspStatusResponse> = {}): LspStatusResponse {
  return {
    enabled: true,
    languages: {
      typescript: { enabled: true, state: ts, reason: null, extensions: ['ts'] },
      go: { enabled: true, state: go, reason: null, extensions: ['go'] },
    },
    ...over,
  };
}
const stateOf = (key: readonly unknown[], lang: string) => qc.getQueryData<LspStatusResponse>(key)?.languages[lang]?.state;

function Probe({ path }: { path: string }) {
  useHover(7, path, 1, 2, true);
  return null;
}

function ProbeWithStatus({ path }: { path: string }) {
  useLspStatus(7);
  useHover(7, path, 1, 2, true);
  return null;
}

async function mount(commit: string | null, path = 'a.ts', withStatus = false) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly: commit !== null, commit } as ComponentProps<typeof DiffSourceProvider>,
          createElement(withStatus ? ProbeWithStatus : Probe, { path }),
        ),
      ),
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(() => new Promise(() => {})); // pending
  qc = new QueryClient();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('a request for an off language', () => {
  it('head: shows that language as starting, others unchanged', async () => {
    qc.setQueryData(keys.lspStatus(7), status('off', 'off'));
    await mount(null);
    expect(stateOf(keys.lspStatus(7), 'typescript')).toBe('starting');
    expect(stateOf(keys.lspStatus(7), 'go')).toBe('off');
  });

  it.each(['ready', 'failed'] as const)('leaves a %s language alone', async (state) => {
    qc.setQueryData(keys.lspStatus(7), status(state));
    await mount(null);
    expect(stateOf(keys.lspStatus(7), 'typescript')).toBe(state);
  });

  it('leaves a path whose language is not in the status, and a missing cache, alone', async () => {
    qc.setQueryData(keys.lspStatus(7), status('off'));
    await mount(null, 'a.unknown');
    expect(stateOf(keys.lspStatus(7), 'typescript')).toBe('off');
    qc.clear();
    await mount(null);
    expect(qc.getQueryData(keys.lspStatus(7))).toBeUndefined();
  });

  it('commit: rewrites only the commit\'s key', async () => {
    qc.setQueryData(keys.commitLspStatus(7, SHA), status('off'));
    qc.setQueryData(keys.lspStatus(7), status('off'));
    await mount(SHA);
    expect(stateOf(keys.commitLspStatus(7, SHA), 'typescript')).toBe('starting');
    expect(stateOf(keys.lspStatus(7), 'typescript')).toBe('off');
  });

  it('commit: leaves a preparing worktree alone', async () => {
    qc.setQueryData(keys.commitLspStatus(7, SHA), status('off', 'off', { preparing: true }));
    await mount(SHA);
    expect(stateOf(keys.commitLspStatus(7, SHA), 'typescript')).toBe('off');
  });

  it('head: leaves it off while the setup script runs (docs/design.md §39), but not a commit\'s', async () => {
    const info = { setup: { status: 'running', exit_code: null, reason: null, finished_at: null } };
    qc.setQueryData(keys.session(7), info);
    qc.setQueryData(keys.lspStatus(7), status('off'));
    await mount(null);
    expect(stateOf(keys.lspStatus(7), 'typescript')).toBe('off');
    qc.setQueryData(keys.commitLspStatus(7, SHA), status('off'));
    await mount(SHA);
    expect(stateOf(keys.commitLspStatus(7, SHA), 'typescript')).toBe('starting');
  });

  it('makes the status poll every 2s', async () => {
    qc.setQueryData(keys.lspStatus(7), status('off'));
    await mount(null, 'a.ts', true);
    const query = qc.getQueryCache().find({ queryKey: keys.lspStatus(7) });
    expect(stateOf(keys.lspStatus(7), 'typescript')).toBe('starting');
    const interval = query?.observers[0]?.options.refetchInterval as (q: Query) => unknown;
    expect(interval(query as unknown as Query)).toBe(2_000);
  });
});
