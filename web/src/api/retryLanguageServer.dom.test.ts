// @vitest-environment happy-dom
//
// `useRetryLanguageServer` (the "⚠ N" list's Retry on a failed language
// server, Issue #262, #291): POSTs the session's retry (with `?commit=` in a
// commit's diff), returns the answer, toasts a failed POST, and refetches
// `lsp/status` either way. Same raw `createRoot` setup as
// `components/Markdown/Markdown.dom.test.ts`; `apiPost` is mocked.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiffSourceContext } from '../lib/diffSource';
import { ApiError } from './client';
import { useAppStore } from '../store';
import { useRetryLanguageServer } from './queries';
import type { LspRetryStartResponse } from './types';

const apiPost = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiPost: (path: string) => apiPost(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let qc: QueryClient;
// Filled by `Harness` from an effect (not during render), so the test can
// call the hook's function directly.
const hook: { retry: ((lang: string) => Promise<LspRetryStartResponse | null>) | null } = { retry: null };

function Harness() {
  const retry = useRetryLanguageServer(7);
  useEffect(() => {
    hook.retry = retry;
  });
  return null;
}

function mount(commit: string | null) {
  root = createRoot(container!);
  act(() =>
    root!.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(DiffSourceContext.Provider, { value: { readOnly: commit !== null, commit, snapshot: null } }, createElement(Harness)),
      ),
    ),
  );
}

beforeEach(() => {
  apiPost.mockReset();
  useAppStore.setState({ toasts: [] });
  qc = new QueryClient();
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
  hook.retry = null;
});

describe('useRetryLanguageServer', () => {
  it("POSTs the session's retry for that language (no ?commit= on head), returns the answer and refetches lsp/status, without a toast", async () => {
    mount(null);
    const answer = { state: 'failed', reason: 'rust-analyzer exited' };
    apiPost.mockResolvedValue(answer);
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    let result: LspRetryStartResponse | null = null;
    await act(async () => {
      result = await hook.retry!('rust');
    });
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/lsp/rust/retry');
    expect(result).toEqual(answer);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('adds ?commit=<sha> in a commit scope', async () => {
    mount('a1b2c3');
    apiPost.mockResolvedValue({ state: 'ready', reason: null });
    await act(async () => hook.retry!('go'));
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/lsp/go/retry?commit=a1b2c3');
  });

  it('toasts a failed POST as danger, resolves to null, and still refetches lsp/status', async () => {
    mount(null);
    apiPost.mockRejectedValue(new Error('network down'));
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    let result: LspRetryStartResponse | null | undefined;
    await act(async () => {
      result = await hook.retry!('go');
    });
    expect(result).toBeNull();
    expect(useAppStore.getState().toasts.map((t) => [t.text, t.tone])).toEqual([['Retry failed: network down', 'danger']]);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('says the language server starts after the setup script, as info, for a 503 preparing "setup" (docs/design.md §39)', async () => {
    mount(null);
    apiPost.mockRejectedValue(new ApiError(503, 'running the setup script', undefined, undefined, 'starting', undefined, undefined, 'setup'));
    let result: LspRetryStartResponse | null | undefined;
    await act(async () => {
      result = await hook.retry!('go');
    });
    expect(result).toBeNull();
    expect(useAppStore.getState().toasts.map((t) => [t.text, t.tone])).toEqual([
      ['Setup script is running — the language server starts after it', 'info'],
    ]);
  });
});
