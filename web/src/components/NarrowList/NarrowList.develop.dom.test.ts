// @vitest-environment happy-dom
//
// The narrow Develop's Files sheet (docs/design.md §98): `NarrowList develop` with the real `SidebarPanels` lists the files of the worktree's snapshot (read from the
// worktree-changes route, not the Review session's `/files`), has no Threads tab and no Review mode toggle, and choosing a file closes it.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FILES } from '../../../.storybook/fixtures';
import { DiffSourceContext } from '../../lib/diffSource';
import { SearchProvider } from '../Search/SearchContext';
import { useAppStore } from '../../store';
import { NarrowList } from './NarrowList';
import { giveFilesTreeASize } from '../../testing/filesTreeSize';

const BASE = 'b'.repeat(40);
const TREE = 't'.repeat(40);
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom has no layout: give the Files tree's scroll element a size so its virtualizer (§106) draws rows.
const restoreSize = giveFilesTreeASize();
afterAll(restoreSize);

let container: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

beforeEach(async () => {
  apiGet.mockReset().mockImplementation(async (path) => {
    if (path.split('?')[0] === `/api/sessions/7/worktree-changes/${BASE}/${TREE}/files`) return FILES.slice(0, 3).map((f) => ({ ...f, viewed: false }));
    return new Promise(() => {});
  });
  useAppStore.setState({ windowWidth: 390, narrowListOpen: true });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(
          DiffSourceContext.Provider,
          { value: { readOnly: true, commit: null, snapshot: { base: BASE, tree: TREE } } },
          createElement(SearchProvider, { sessionId: 7 } as never, createElement(NarrowList, { sessionId: 7, develop: true })),
        ),
      ),
    );
  });
  await settle();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ windowWidth: 1280, narrowListOpen: false });
});

describe('NarrowList in the narrow Develop', () => {
  it('lists the snapshot\'s files with only a Files tab and no mode toggle', () => {
    expect(apiGet).toHaveBeenCalledWith(`/api/sessions/7/worktree-changes/${BASE}/${TREE}/files`);
    expect(apiGet.mock.calls.some(([p]) => p === '/api/sessions/7/files')).toBe(false);
    const tabs = [...container.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
    expect(tabs).toEqual(['Files']);
    expect(container.querySelector('button[aria-label="Develop mode"]')).toBeNull();
    expect(container.textContent).toContain('main.ts');
    expect(container.textContent).toContain('preview.tsx');
  });

  it('closes when a file is chosen', async () => {
    const row = [...container.querySelectorAll<HTMLElement>('[data-sidebar-panel="files"] [role="treeitem"], [data-sidebar-panel="files"] button')].find((b) => b.textContent?.includes('preview.tsx'));
    expect(row).toBeDefined();
    act(() => row!.click());
    await settle();
    expect(useAppStore.getState().narrowListOpen).toBe(false);
  });
});
