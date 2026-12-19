// @vitest-environment happy-dom
//
// What the diff pane says in Commits when there is nothing to show
// (docs/design.md §28): the commit list failed, the session has no commits,
// and the chosen commit has no changed files.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { DiffView } from './DiffView';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The pane subscribes to the session's event stream; nothing here needs it.
class FakeEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const SHA = 'c'.repeat(40);
let container: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(commit: string | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(DiffSourceProvider, { readOnly: true, commit } as never, createElement(DiffView, { sessionId: 1 })),
      ),
    );
  });
  await settle();
}

function route(commits: () => unknown) {
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, branch_pr: null, base_ref: 'origin/main', auto_update: true, polled_at: null, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url === '/api/sessions/1/commits') return commits();
    if (url.endsWith('/files')) return [];
    throw new Error(`unexpected ${url}`);
  });
}

beforeEach(() => {
  apiGet.mockReset();
  useAppStore.setState({ selectedSessionId: 1, view: 'commits' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ view: 'changes' });
});

describe('the diff pane in Commits with nothing to show', () => {
  it('says the commit list failed to load', async () => {
    route(() => {
      throw new Error('boom');
    });
    await mount(null);
    expect(container.textContent).toContain('Failed to load commits: boom');
  });

  it('says the session has no commits', async () => {
    route(() => ({ merge_base: 'm'.repeat(40), commits: [] }));
    await mount(null);
    expect(container.textContent).toContain('No commits in this session.');
  });

  it('words the failure in Japanese', async () => {
    useAppStore.setState({ language: 'ja' });
    try {
      route(() => {
        throw new Error('boom');
      });
      await mount(null);
      expect(container.textContent).toContain('コミットを読み込めませんでした（boom）');
    } finally {
      useAppStore.setState({ language: 'en' });
    }
  });

  it('words the empty session in Japanese', async () => {
    useAppStore.setState({ language: 'ja' });
    try {
      route(() => ({ merge_base: 'm'.repeat(40), commits: [] }));
      await mount(null);
      expect(container.textContent).toContain('このセッションにコミットはありません');
    } finally {
      useAppStore.setState({ language: 'en' });
    }
  });

  it('says the chosen commit has no changed files', async () => {
    route(() => ({ merge_base: 'm'.repeat(40), commits: [{ sha: SHA, parents: [], subject: 's', author_name: 'a', author_email: 'a@x', authored_at: '2026-10-03T00:00:00+00:00' }] }));
    await mount(SHA);
    expect(container.textContent).toContain('This commit has no changed files.');
  });
});
