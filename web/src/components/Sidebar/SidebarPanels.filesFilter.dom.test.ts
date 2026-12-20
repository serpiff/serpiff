// @vitest-environment happy-dom
//
// The Files filter through the real sidebar (Issue #1557, docs/design.md §13「ファイル名の絞り込み」): `/` brings another open panel to
// Files and focuses its box; while a filter is on, the heading's `viewed/total` and `j` still read the whole list (only the tree is cut).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KeyboardNav } from '../../App';
import type { FileEntry, SessionInfo } from '../../api/types';
import { SearchProvider } from '../Search/SearchContext';
import { useAppStore } from '../../store';
import { SidebarPanels } from './SidebarPanels';
import treeStyles from '../FileTree/FileTree.module.css';
import { giveFilesTreeASize } from '../../testing/filesTreeSize';

vi.mock('../CallsTree/CallsTree', () => ({ CallsTree: () => null }));
vi.mock('./ChecksPanel', () => ({ ChecksPanel: () => null }));
vi.mock('./ConversationPanel', () => ({ ConversationPanel: () => null }));
vi.mock('./ThreadsPanel', () => ({ ThreadsPanel: () => null }));
vi.mock('./DetailsPanel', () => ({ DetailsPanel: () => null }));

const entry = (path: string, viewed = false): FileEntry => ({
  path,
  kind: { type: 'modified' },
  added: 1,
  removed: 0,
  viewed,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
});
const FILES = [entry('docs/guide.md', true), entry('src/a.ts'), entry('src/b.ts')];
const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: 'a'.repeat(40), merge_base_sha: 'b'.repeat(40) } as SessionInfo;

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getThreads: () => Promise.reject(new Error('stub')),
  getReviewers: () => Promise.reject(new Error('stub')),
  getDetails: () => Promise.reject(new Error('stub')),
  getConversation: () => Promise.reject(new Error('stub')),
  getChecks: () => Promise.reject(new Error('stub')),
  getSuggestions: () => Promise.reject(new Error('stub')),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom has no layout: give the Files tree's scroll element a size so its virtualizer (§106) draws rows.
const restoreSize = giveFilesTreeASize();
afterAll(restoreSize);

let container: HTMLDivElement;
let railHost: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  apiGet.mockReset().mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/sessions/7/files') return FILES;
    throw new Error(`unexpected ${path}`);
  });
  useAppStore.setState({
    language: 'en',
    appMode: 'review',
    selectedSessionId: 7,
    windowWidth: 1600,
    sidebarPanel: 'calls',
    sidebarLastPanel: 'calls',
    hideViewed: false,
    filesFilter: '',
    filesFilterFocus: null,
    selection: useAppStore.getInitialState().selection,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  railHost = document.createElement('div');
  document.body.appendChild(railHost);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(KeyboardNav, { sessionId: 7 }),
        createElement(SearchProvider, { sessionId: 7 } as never, createElement(SidebarPanels, { sessionId: 7, railHost })),
      ),
    );
  });
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  railHost.remove();
});

const press = (init: KeyboardEventInit) =>
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  });
const input = () => container.querySelector<HTMLInputElement>('input')!;
const filesBody = () => container.querySelector<HTMLElement>('[data-sidebar-panel="files"]')!;
const names = () => [...container.querySelectorAll(`.${treeStyles.fileName}`)].map((e) => e.textContent);
function type(value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    set.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('the Files filter in the sidebar', () => {
  it('/ brings another open panel to Files (its heading too) and focuses the box', () => {
    expect(/pbodyHidden/.test(filesBody().className)).toBe(true);
    press({ key: '/' });
    expect(/pbodyHidden/.test(filesBody().className)).toBe(false);
    expect(container.querySelector('[data-sidebar-heading]')?.textContent).toContain('Files');
    expect(document.activeElement).toBe(input());
  });

  it('cuts only the tree: the heading keeps viewed/total, and j still walks the whole list', () => {
    act(() => useAppStore.setState({ sidebarPanel: 'files', sidebarLastPanel: 'files' }));
    expect(container.querySelector('[data-sidebar-heading]')?.textContent).toContain('1/3');
    type('b.ts');
    expect(names()).toEqual(['b.ts']);
    expect(container.querySelector('[data-sidebar-heading]')?.textContent).toContain('1/3');
    press({ key: 'j' });
    // `docs/guide.md` is the first file of the whole list, though the filter hides its row.
    expect(useAppStore.getState().selection.path).toBe('docs/guide.md');
    expect(names()).toEqual(['b.ts']);
  });
});
