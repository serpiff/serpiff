// @vitest-environment happy-dom
//
// docs/design.md §28 "push への追従": the Commits graph is read again on
// `head_updated` (it sits under `['session', id]`); when the selected commit is
// gone from the new list (a force-push) the newest one is chosen, silently.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { invalidateSession, keys } from '../api/queries';
import type { CommitList } from '../api/types';
import { useAppStore } from '../store';
import { useSelectedCommit } from './useSelectedCommit';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (sha: string) => ({ sha, parents: [], subject: sha, author_name: 'a', author_email: 'a@x', authored_at: '2026-10-03T00:00:00+00:00' });
const list = (...shas: string[]): CommitList => ({ merge_base: 'base', commits: shas.map(entry) });

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const seen: { shown: string | null } = { shown: null };

function Harness({ active }: { active: boolean }) {
  const value = useSelectedCommit(3, active);
  useEffect(() => {
    seen.shown = value;
  });
  return null;
}

async function mount(active = true) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness, { active })));
  });
  await settle();
}
async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}


beforeEach(() => {
  apiGet.mockReset();
  qc = new QueryClient();
  seen.shown = null;
  useAppStore.setState({ selectedCommits: {}, toasts: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useSelectedCommit', () => {
  it('chooses the newest commit when nothing was chosen', async () => {
    apiGet.mockResolvedValue(list('c3', 'c2', 'c1'));
    await mount();
    expect(seen.shown).toBe('c3');
    expect(useAppStore.getState().selectedCommits[3]).toBe('c3');
  });

  it('keeps a remembered commit that is still listed', async () => {
    useAppStore.setState({ selectedCommits: { 3: 'c2' } });
    apiGet.mockResolvedValue(list('c3', 'c2', 'c1'));
    await mount();
    expect(seen.shown).toBe('c2');
    expect(useAppStore.getState().selectedCommits[3]).toBe('c2');
  });

  it('chooses the newest, without a toast, when a force-push removed the selected commit', async () => {
    useAppStore.setState({ selectedCommits: { 3: 'c2' } });
    apiGet.mockResolvedValueOnce(list('c3', 'c2', 'c1'));
    await mount();
    expect(seen.shown).toBe('c2');
    useAppStore.getState().selectPath('a.ts');

    // The push: `head_updated` invalidates the session, the list is read again.
    apiGet.mockResolvedValueOnce(list('n2', 'n1'));
    await act(async () => {
      await invalidateSession(qc, 3);
    });
    await settle();
    expect(apiGet).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(keys.commits(3))).toEqual(list('n2', 'n1'));
    expect(seen.shown).toBe('n2');
    expect(useAppStore.getState().selectedCommits[3]).toBe('n2');
    // The file selection goes with the commit (the first file is picked again).
    expect(useAppStore.getState().selection.path).toBeNull();
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('keeps the selection when the commit survives a push', async () => {
    useAppStore.setState({ selectedCommits: { 3: 'c2' } });
    apiGet.mockResolvedValueOnce(list('c3', 'c2', 'c1'));
    await mount();
    useAppStore.getState().selectPath('a.ts');
    apiGet.mockResolvedValueOnce(list('c4', 'c3', 'c2', 'c1'));
    await act(async () => {
      await invalidateSession(qc, 3);
    });
    await settle();
    expect(seen.shown).toBe('c2');
    expect(useAppStore.getState().selection.path).toBe('a.ts');
  });

  it('does nothing in Changes', async () => {
    await mount(false);
    expect(seen.shown).toBeNull();
    expect(apiGet).not.toHaveBeenCalled();
    expect(useAppStore.getState().selectedCommits).toEqual({});
  });
});
