// @vitest-environment happy-dom
//
// Whether the setup script is running is compared where the session info is read, not between an
// SSE's before and after (docs/design.md §39「言語サーバーとの順序」, Issue #779): whichever path
// brought the new session info (SSE, reconnect, focus, a refetch), a change between running and not
// reads the Head scope's `lsp/status` again. The first sighting only records.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { onSessionUpdated } from './events';
import { keys, resetSeenSessionInfoForTest, useHeadReconcile, useSession } from './queries';
import type { SessionInfo } from './types';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let serverSetup: string | null = null;

const setupOf = (status: string | null) => (status === null ? null : { status, exit_code: null, reason: null, finished_at: null });
const info = (id: number, status: string | null) =>
  ({ id, kind: { type: 'pull_request', number: 1 }, head_sha: 'h', merge_base_sha: 'm', last_opened_at: null, github_sync: { state: 'ok' }, setup: setupOf(status) }) as unknown as SessionInfo;

function Harness({ id }: { id: number }) {
  const q = useSession(id);
  useHeadReconcile(q.data, () => {});
  return null;
}

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const lspInvalidated = (id: number) => qc.getQueryState(keys.lspStatus(id))?.isInvalidated === true;

const serverById = new Map<number, string | null>();
async function show(id: number) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness, { id })));
  });
  await settle();
}
async function mount(id: number) {
  serverById.set(id, serverSetup);
  apiGet.mockImplementation(async (path) => {
    const n = Number(path.split('?')[0].split('/').pop());
    return info(n, serverById.get(n) ?? null);
  });
  qc.setQueryData(keys.lspStatus(id), {});
  qc.setQueryData(keys.commitLspStatus(id, 'c'.repeat(40)), {});
  await show(id);
}
const commitLspInvalidated = (id: number) => qc.getQueryState(keys.commitLspStatus(id, 'c'.repeat(40)))?.isInvalidated === true;

/** The session info is replaced without any SSE. */
async function setSession(id: number, status: string | null) {
  await act(async () => {
    qc.setQueryData(keys.session(id), info(id, status));
  });
  await settle();
}

beforeEach(() => {
  apiGet.mockReset();
  resetSeenSessionInfoForTest();
  serverSetup = null;
  serverById.clear();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('setup running reconcile', () => {
  it('does not read lsp/status again on the first read, running or not', async () => {
    serverSetup = 'running';
    await mount(201);
    expect(lspInvalidated(201)).toBe(false);
  });

  it('reads lsp/status again when a run ends, without an SSE', async () => {
    serverSetup = 'running';
    await mount(202);
    await setSession(202, 'succeeded');
    expect(lspInvalidated(202)).toBe(true);
  });

  it('reads lsp/status again when a run starts, without an SSE', async () => {
    serverSetup = 'succeeded';
    await mount(203);
    await setSession(203, 'running');
    expect(lspInvalidated(203)).toBe(true);
  });

  it('reads it again for a first run (no setup before)', async () => {
    await mount(204);
    await setSession(204, 'running');
    expect(lspInvalidated(204)).toBe(true);
  });

  it('leaves it alone while the state stays not running', async () => {
    serverSetup = 'failed';
    await mount(205);
    await setSession(205, 'succeeded');
    expect(lspInvalidated(205)).toBe(false);
  });

  it('leaves it alone while the state stays running', async () => {
    serverSetup = 'running';
    await mount(208);
    await setSession(208, 'running');
    expect(lspInvalidated(208)).toBe(false);
  });

  it('reads only the Head scope, not a commit\'s lsp/status', async () => {
    serverSetup = 'running';
    await mount(209);
    await setSession(209, 'succeeded');
    expect(lspInvalidated(209)).toBe(true);
    expect(commitLspInvalidated(209)).toBe(false);
  });

  it('catches the change after an SSE session_updated too', async () => {
    serverSetup = 'running';
    await mount(210);
    serverById.set(210, 'succeeded');
    await act(async () => {
      onSessionUpdated(qc, 210);
    });
    await settle();
    expect(lspInvalidated(210)).toBe(true);
  });

  it('catches a change that happened while another session was on screen', async () => {
    serverSetup = 'running';
    await mount(211);
    serverById.set(212, null);
    await show(212);
    await act(async () => {
      qc.setQueryData(keys.session(211), info(211, 'succeeded'));
    });
    serverById.set(211, 'succeeded');
    await show(211);
    expect(lspInvalidated(211)).toBe(true);
  });

  it('does not touch another session', async () => {
    serverSetup = 'running';
    await mount(206);
    qc.setQueryData(keys.lspStatus(207), {});
    await setSession(206, 'failed');
    expect(lspInvalidated(206)).toBe(true);
    expect(lspInvalidated(207)).toBe(false);
  });
});
