// @vitest-environment happy-dom
//
// What the Commits graph column shows when there is nothing to draw
// (docs/design.md §28): a failed list, an empty one, and the loading line.

import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OFFLINE_TEST_DEFAULT_OPTIONS } from '../../api/queryDefaults';
import { useAppStore } from '../../store';
import { CommitGraph } from './CommitGraph';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(config: ConstructorParameters<typeof QueryClient>[0] = { defaultOptions: { queries: { retry: false } } }) {
  const qc = new QueryClient(config);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(CommitGraph, { sessionId: 1 })));
  });
  await settle();
}

beforeEach(() => {
  apiGet.mockReset();
  useAppStore.setState({ selectedCommits: {} });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('CommitGraph without commits to draw', () => {
  it('says so when the session has no commits', async () => {
    apiGet.mockImplementation(async (url) => {
      if (url === '/api/sessions/1/commits') return { merge_base: 'm'.repeat(40), commits: [] };
      throw new Error(`unexpected ${url}`);
    });
    await mount();
    expect(container.textContent).toContain('No commits in this session.');
  });

  it('shows the failure when the list cannot be read', async () => {
    apiGet.mockImplementation(async (url) => {
      if (url === '/api/sessions/1/commits') throw new Error('boom');
      throw new Error(`unexpected ${url}`);
    });
    await mount();
    expect(container.textContent).toContain('Failed to load commits: boom');
  });

  it('shows a loading line until the list arrives', async () => {
    apiGet.mockImplementation(() => new Promise(() => undefined));
    await mount();
    expect(container.textContent).toContain('Loading commits');
  });
});

// The list is read from serpiffd, which is on this machine, while the OS says offline too (the app-wide `networkMode: 'always'`,
// docs/design.md §108); with `'online'` it would stay `paused` on "Loading commits…".
describe('CommitGraph while the OS says offline', () => {
  afterEach(() => {
    // Unmount first: going back online with the tree mounted would refetch outside the test.
    // `finally`: a throwing unmount must not leave the next tests offline.
    try {
      act(() => root.unmount());
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('draws the list that was read', async () => {
    onlineManager.setOnline(false);
    apiGet.mockImplementation(async (url) => {
      if (url === '/api/sessions/1/commits') return { merge_base: 'm'.repeat(40), commits: [] };
      throw new Error(`unexpected ${url}`);
    });
    await mount({ defaultOptions: OFFLINE_TEST_DEFAULT_OPTIONS });
    expect(container.textContent).toContain('No commits in this session.');
    expect(container.textContent).not.toContain('Loading commits');
  });
});
