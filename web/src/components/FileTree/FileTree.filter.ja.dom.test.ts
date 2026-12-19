// @vitest-environment happy-dom
//
// The Files tree's file name filter in Japanese (Issue #1557, docs/design.md §13「ファイル名の絞り込み」): the placeholder and the two
// empty texts read the dictionary's `ja` side. The English side is in `FileTree.filter.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { FileEntry } from '../../api/types';
import { ja } from '../../i18n/ja';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { FileTree } from './FileTree';
import styles from './FileTree.module.css';
import { giveFilesTreeASize } from '../../testing/filesTreeSize';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: async () => ({}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom has no layout: give the Files tree's scroll element a size so its virtualizer (§106) draws rows.
const restoreSize = giveFilesTreeASize();
afterAll(restoreSize);

function entry(path: string, extra: Partial<FileEntry> = {}): FileEntry {
  return {
    path,
    kind: { type: 'modified' },
    added: 1,
    removed: 0,
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    generated: false,
    viewed_pattern: false,
    auto_viewed: false,
    too_large: false,
    ...extra,
  };
}

const FILES = [entry('src/a.ts'), entry('src/seen.ts', { viewed: true })];

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => (url === '/api/sessions/1/files' ? FILES : []));
  useAppStore.setState({ language: 'ja', selectedSessionId: 1, hideViewed: false, filesFilter: '', filesFilterFocus: null });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.files(1), FILES);
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileTree, { sessionId: 1 }))));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

function type(value: string) {
  const input = container.querySelector('input')!;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const emptyText = () => container.querySelector(`.${styles.empty}`)?.textContent;

describe('the Files tree filter in Japanese', () => {
  it('words the placeholder', () => {
    expect(container.querySelector('input')!.placeholder).toBe(ja['files.filter']);
    expect(ja['files.filter']).toBe('ファイルを絞り込む');
  });

  it('words the empty text for no match, and for a match all hidden by h', () => {
    type('zzz');
    expect(emptyText()).toBe(ja['files.filterNoMatch']);
    expect(emptyText()).toBe('一致するファイルはありません。');
    act(() => useAppStore.getState().setHideViewed(true));
    type('seen');
    expect(emptyText()).toBe(ja['files.filterAllHidden']);
    expect(emptyText()).toBe('一致するファイルはありません。h を押すと Viewed のファイルも表示します。');
  });
});
