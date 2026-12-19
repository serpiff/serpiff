// @vitest-environment happy-dom
//
// The read that decides the mode of an entrance (`readOpenMode`, docs/design.md §59「Develop と Review のセッションを分ける」,
// Issue #1168) is a plain GET, not the session's opening: the first fetch after the session is selected still makes the
// `?open=1` request (once), and `?session=` drops the previous selection before it waits, so that one gets no `?open=1`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openRequestedSession, readOpenMode } from '../lib/sessionMode';
import { useAppStore } from '../store';
import { keys, useOpenSession, useSession } from './queries';
import type { SessionInfo } from './types';

const answer = vi.hoisted(() => ({ read: (_path: string): Promise<unknown> => Promise.resolve(null) }));
const paths: string[] = [];
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => {
    paths.push(path);
    return answer.read(path);
  },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info = (id: number, over: object = {}) =>
  ({ id, develop: false, kind: { type: 'pull_request', number: id }, head_sha: 'h', merge_base_sha: 'm', github_sync: { state: 'ok' }, setup: null, last_opened_at: 't', ...over }) as unknown as SessionInfo;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

// What `StaleSessionGuard` and `DiffView` do for the selected session.
function Harness() {
  const id = useAppStore((s) => s.selectedSessionId);
  useOpenSession(id);
  useSession(id ?? undefined);
  return null;
}
async function mountHarness() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  });
}
const opens = () => paths.filter((p) => p.endsWith('?open=1'));
const plain = (id: number) => paths.filter((p) => p === `/api/sessions/${id}`);

beforeEach(() => {
  paths.length = 0;
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  answer.read = (path) => Promise.resolve(info(Number(/\/api\/sessions\/(\d+)/.exec(path)![1])));
  useAppStore.setState({ selectedSessionId: null, appMode: 'review', developSessionId: null, openingModes: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('readOpenMode then selecting', () => {
  it('leaves the opening to the first fetch after the selection: one plain GET, one ?open=1, its answer in the cache', async () => {
    expect(await readOpenMode(qc, 5)).toBe('review');
    expect(plain(5)).toHaveLength(1);
    expect(opens()).toHaveLength(0);
    useAppStore.setState({ selectedSessionId: 5 });
    await mountHarness();
    await vi.waitFor(() => expect(opens()).toHaveLength(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(opens()).toHaveLength(1);
    expect(plain(5)).toHaveLength(1);
    expect(qc.getQueryData(keys.session(5))).toMatchObject({ id: 5 });
  });
});

describe('openRequestedSession (?session=)', () => {
  it('drops the previous selection at once, so no ?open=1 goes for it while the mode is read', async () => {
    let finish: (v: unknown) => void = () => {};
    answer.read = (path) =>
      path === '/api/sessions/9' ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(info(3));
    useAppStore.setState({ selectedSessionId: 3 });
    const opening = openRequestedSession(qc, 9);
    expect(useAppStore.getState().selectedSessionId).toBeNull();
    expect(useAppStore.getState().openingModes).toEqual(['review']);
    await mountHarness();
    expect(paths.some((p) => p.startsWith('/api/sessions/3'))).toBe(false);
    await act(async () => finish(info(9)));
    await opening;
    expect(useAppStore.getState().selectedSessionId).toBe(9);
    expect(useAppStore.getState().openingModes).toEqual([]);
    await vi.waitFor(() => expect(opens()).toEqual(['/api/sessions/9?open=1']));
  });

  it('raises only Review while the mode is read from Develop, then clears it and moves to Review', async () => {
    let finish: (v: unknown) => void = () => {};
    answer.read = () => new Promise((resolve) => (finish = resolve));
    useAppStore.setState({ appMode: 'develop' });
    const opening = openRequestedSession(qc, 9);
    expect(useAppStore.getState().openingModes).toEqual(['review']);
    await act(async () => finish(info(9)));
    await opening;
    const s = useAppStore.getState();
    expect(s.openingModes).toEqual([]);
    expect([s.appMode, s.selectedSessionId]).toEqual(['review', 9]);
  });

  it('opens a Develop branch session in Develop and leaves the Review selection empty', async () => {
    answer.read = () => Promise.resolve(info(9, { develop: true, kind: { type: 'local_branch', name: 'feat' } }));
    useAppStore.setState({ selectedSessionId: 3 });
    await openRequestedSession(qc, 9);
    const s = useAppStore.getState();
    expect([s.appMode, s.developSessionId, s.selectedSessionId]).toEqual(['develop', 9, null]);
  });
});
