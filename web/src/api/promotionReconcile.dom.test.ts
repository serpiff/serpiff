// @vitest-environment happy-dom
//
// A branch session the server promoted to its PR on its own (Issue #1168, docs/design.md §1
// 「自動の昇格の知らせ方（web）」): the kind is compared where the session info is read, so the open
// session reads everything stale again and says so; a manual Switch is announced by its own UI.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../store';
import { invalidateAfterPromotion, keys, markManualPromotion, resetSeenSessionInfoForTest, useHeadReconcile, useSession } from './queries';
import type { SessionInfo } from './types';

// What the server answers per session; a refetch must agree with what the test set.
const server = new Map<number, SessionInfo>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: async (path: string) => server.get(Number(path.split('?')[0].split('/').pop())),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const branch = (id: number) =>
  ({ id, kind: { type: 'local_branch', name: 'feat' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { state: 'ok' }, setup: null }) as unknown as SessionInfo;
const pr = (id: number, number: number) => ({ ...branch(id), kind: { type: 'pull_request', number } }) as SessionInfo;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function Harness({ id }: { id: number }) {
  const q = useSession(id);
  useHeadReconcile(q.data, () => {});
  return null;
}
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
async function mount(id: number, info: SessionInfo = branch(id)) {
  server.set(id, info);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness, { id })));
  });
  await settle();
}
async function setSession(id: number, info: SessionInfo) {
  server.set(id, info);
  await act(async () => {
    qc.setQueryData(keys.session(id), info);
  });
  await settle();
}
const stale = (key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated === true;
const toasts = () => useAppStore.getState().toasts.map((t) => t.text);

beforeEach(() => {
  resetSeenSessionInfoForTest();
  server.clear();
  useAppStore.setState({ toasts: [] });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.sessions(), []);
  qc.setQueryData(['pullRequestPicker'], {});
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('automatic promotion', () => {
  it('toasts and reads the list and the PR picker again when the open session turns into a PR', async () => {
    await mount(301);
    expect(toasts()).toEqual([]);
    await setSession(301, pr(301, 12));
    expect(toasts()).toEqual(['Switched to PR #12. Viewed marks and suggestions are kept.']);
    expect(stale(keys.sessions())).toBe(true);
    expect(stale(['pullRequestPicker'])).toBe(true);
  });

  it('does nothing while the kind stays the same', async () => {
    await mount(302);
    await setSession(302, branch(302));
    await setSession(302, pr(302, 3));
    expect(toasts()).toHaveLength(1);
    await setSession(302, pr(302, 3));
    expect(toasts()).toHaveLength(1);
  });

  it('does not toast for a session first seen as a PR', async () => {
    await mount(303, pr(303, 5));
    expect(toasts()).toEqual([]);
  });

  it('toasts on coming back to a session that was promoted while another was on screen', async () => {
    await mount(306);
    await mount(307);
    server.set(306, pr(306, 8));
    qc.setQueryData(keys.session(306), pr(306, 8));
    expect(toasts()).toEqual([]);
    await mount(306);
    expect(toasts()).toEqual(['Switched to PR #8. Viewed marks and suggestions are kept.']);
  });

  it('does not record a PR going back to a branch', async () => {
    await mount(308, pr(308, 4));
    await setSession(308, branch(308));
    await setSession(308, pr(308, 4));
    expect(toasts()).toEqual([]);
  });

  it('reads things again but does not toast for a manual Switch, even when the refetch ends first', async () => {
    await mount(305);
    markManualPromotion(305);
    server.set(305, pr(305, 9));
    await invalidateAfterPromotion(qc, 305);
    await settle();
    expect(toasts()).toEqual([]);
    expect(stale(keys.sessions())).toBe(true);
  });

  it('toasts the held-back number when the Switch then fails (the server had promoted already)', async () => {
    await mount(309);
    const unmark = markManualPromotion(309);
    server.set(309, pr(309, 6));
    await invalidateAfterPromotion(qc, 309);
    await settle();
    expect(toasts()).toEqual([]);
    unmark();
    expect(toasts()).toEqual(['Switched to PR #6. Viewed marks and suggestions are kept.']);
  });
});
