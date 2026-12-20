// @vitest-environment happy-dom
//
// The Files tree's file name filter (Issue #1557, docs/design.md §13「ファイル名の絞り込み」): what the text keeps and how the
// directories open, a renamed file's old path, `h` as an AND with the count, the two empty texts, Enter / Esc in the box, and
// the text going away with the session. The English side; the Japanese texts are in `FileTree.filter.ja.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { FileEntry } from '../../api/types';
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
    added: 5,
    removed: 3,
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

const FILES: FileEntry[] = [
  entry('docs/guide.md'),
  entry('src/app/main.ts'),
  entry('src/app/util.ts'),
  entry('large/doc/x.md'),
  entry('src/new.ts', { kind: { type: 'renamed', from: 'src/legacy/old.ts', similarity: 90 } }),
  entry('src/seen.ts', { viewed: true }),
];

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url === '/api/sessions/1/files') return FILES;
    return [];
  });
  useAppStore.setState({
    language: 'en',
    selectedSessionId: 1,
    hideViewed: false,
    filesFilter: '',
    filesFilterFocus: null,
    selection: useAppStore.getInitialState().selection,
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function renderTree(sessionId = 1) {
  qc.setQueryData(keys.files(sessionId), FILES);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: qc }, createElement(SearchProvider, { sessionId } as never, createElement(FileTree, { sessionId }))),
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const input = () => container.querySelector<HTMLInputElement>('input')!;
const names = () => [...container.querySelectorAll(`.${styles.fileName}`)].map((e) => e.textContent);
const dirs = () => [...container.querySelectorAll(`.${styles.dirName}`)].map((e) => e.textContent);
const count = () => container.querySelector('[data-files-filter-count]')?.textContent ?? null;
const emptyText = () => container.querySelector(`.${styles.empty}`)?.textContent ?? null;

function type(value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    set.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function key(k: string, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  act(() => {
    input().dispatchEvent(e);
  });
  return e;
}

describe('the Files tree filter', () => {
  it('draws the box with its placeholder and no count while it is empty, and the whole tree', async () => {
    await renderTree();
    expect(input().placeholder).toBe('Filter files');
    expect(count()).toBeNull();
    expect(names()).toHaveLength(FILES.length);
  });

  it('keeps the files whose path contains the text, ignoring case and surrounding spaces, and counts them', async () => {
    await renderTree();
    type('  MAIN ');
    expect(names()).toEqual(['main.ts']);
    expect(dirs()).toEqual(['src', 'app']);
    expect(count()).toBe('1');
    type('app');
    expect(names()).toEqual(['main.ts', 'util.ts']);
    expect(count()).toBe('2');
  });

  it('matches a directory name, so the files under it stay', async () => {
    await renderTree();
    type('large/doc');
    expect(names()).toEqual(['x.md']);
  });

  it('matches a renamed file by its old path, and shows it under its new one', async () => {
    await renderTree();
    type('legacy/old');
    expect(names()).toEqual(['new.ts']);
    expect(count()).toBe('1');
  });

  it('opens every directory while it filters, and gives back what the reader folded once it is cleared', async () => {
    await renderTree();
    const fold = (name: string) => act(() => [...container.querySelectorAll<HTMLButtonElement>(`.${styles.dirRow}`)].find((b) => b.textContent === name)!.click());
    fold('src');
    expect(names()).toEqual(['guide.md', 'x.md']);
    type('main');
    expect(names()).toEqual(['main.ts']);
    type('');
    expect(names()).toEqual(['guide.md', 'x.md']);
    expect(count()).toBeNull();
  });

  it('is an AND with `h`: what is hidden is neither shown nor counted', async () => {
    useAppStore.setState({ hideViewed: true });
    await renderTree();
    type('src');
    expect(names()).toEqual(['main.ts', 'util.ts', 'new.ts']);
    expect(count()).toBe('3');
  });

  it('does not fold a directory while it filters (the press does nothing), and folds again once cleared', async () => {
    await renderTree();
    type('app');
    const dir = [...container.querySelectorAll<HTMLButtonElement>(`.${styles.dirRow}`)].find((b) => b.textContent === 'app')!;
    act(() => dir.click());
    expect(names()).toEqual(['main.ts', 'util.ts']);
    type('');
    act(() => [...container.querySelectorAll<HTMLButtonElement>(`.${styles.dirRow}`)].find((b) => b.textContent === 'app')!.click());
    expect(names()).not.toContain('main.ts');
  });

  it('draws no box when the list loaded empty', async () => {
    apiGet.mockImplementation(async (url) => (url === '/api/sessions/1/files' ? [] : []));
    qc.setQueryData(keys.files(1), []);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileTree, { sessionId: 1 }))));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('input')).toBeNull();
    expect(container.textContent).toContain('This session has no changed files.');
    // A `/` with no box is consumed, not left to grab the focus later.
    act(() => useAppStore.getState().requestFilesFilterFocus());
    expect(useAppStore.getState().filesFilterFocus).toBeNull();
  });

  it('says there is no match when nothing matches', async () => {
    await renderTree();
    type('zzz');
    expect(emptyText()).toBe('No matching files.');
    expect(count()).toBe('0');
    expect(container.querySelector(`.${styles.fileRow}`)).toBeNull();
  });

  it('says to press h when what matches is all hidden by it', async () => {
    useAppStore.setState({ hideViewed: true });
    await renderTree();
    type('seen');
    expect(emptyText()).toBe('No matching files. Press h to show viewed files.');
    expect(count()).toBe('0');
  });

  it('leaves the empty states of a blank filter as they were (nothing left to show: the snake, not the text)', async () => {
    useAppStore.setState({ hideViewed: true });
    qc.setQueryData(keys.files(1), FILES.map((f) => ({ ...f, viewed: true })));
    apiGet.mockImplementation(async (url) => (url === '/api/sessions/1/files' ? FILES.map((f) => ({ ...f, viewed: true })) : []));
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: qc }, createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileTree, { sessionId: 1 }))),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.textContent).toContain('Nothing left to stare at.');
    expect(emptyText()).toBeNull();
  });
});

describe('Enter and Esc in the filter box', () => {
  it('Enter jumps to the first file shown (the tree\'s order) as a row press does, and leaves the box', async () => {
    await renderTree();
    act(() => input().focus());
    type('src/');
    // The directories come first, then the files: `src/app/main.ts` is the first row.
    expect(names()[0]).toBe('main.ts');
    const e = key('Enter');
    expect(e.defaultPrevented).toBe(true);
    expect(useAppStore.getState().selection.path).toBe('src/app/main.ts');
    expect(document.activeElement).not.toBe(input());
    // The text stays.
    expect(input().value).toBe('src/');
  });

  it('Enter skips a first match that `h` hides, and goes to the next one shown', async () => {
    // `src/app/…` sorts first; viewed ones are hidden, so the first shown is the next.
    const served = FILES.map((f) => (f.path === 'src/app/main.ts' ? { ...f, viewed: true } : f));
    apiGet.mockImplementation(async (url) => (url === '/api/sessions/1/files' ? served : []));
    qc.setQueryData(keys.files(1), served);
    useAppStore.setState({ hideViewed: true });
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileTree, { sessionId: 1 }))));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    act(() => input().focus());
    type('src/');
    expect(names()[0]).toBe('util.ts');
    key('Enter');
    expect(useAppStore.getState().selection.path).toBe('src/app/util.ts');
  });

  it('Enter with no match does nothing (the box keeps the focus)', async () => {
    await renderTree();
    act(() => input().focus());
    type('zzz');
    key('Enter');
    expect(useAppStore.getState().selection.path).toBeNull();
    expect(document.activeElement).toBe(input());
  });

  it('Enter does not act on a conversion in progress (IME)', async () => {
    await renderTree();
    act(() => input().focus());
    type('main');
    key('Enter', { isComposing: true });
    expect(useAppStore.getState().selection.path).toBeNull();
  });

  it('Esc clears the text and keeps the focus; on an empty box it leaves it', async () => {
    await renderTree();
    act(() => input().focus());
    type('main');
    key('Escape');
    expect(input().value).toBe('');
    expect(count()).toBeNull();
    expect(document.activeElement).toBe(input());
    key('Escape');
    expect(document.activeElement).not.toBe(input());
  });

  it('Esc does not reach the other Esc handlers (a dialog, the sidebar card)', async () => {
    await renderTree();
    const seen = vi.fn();
    window.addEventListener('keydown', seen);
    act(() => input().focus());
    type('x');
    const e = key('Escape');
    window.removeEventListener('keydown', seen);
    expect(e.defaultPrevented).toBe(true);
    expect(seen).not.toHaveBeenCalled();
  });

  it('ArrowDown is not taken (no candidate list)', async () => {
    await renderTree();
    act(() => input().focus());
    type('main');
    const e = key('ArrowDown');
    expect(e.defaultPrevented).toBe(false);
  });
});

describe('the filter text and the session', () => {
  it('is dropped when another session is selected', async () => {
    await renderTree();
    type('main');
    act(() => useAppStore.getState().setSelectedSessionId(2));
    expect(useAppStore.getState().filesFilter).toBe('');
    expect(input().value).toBe('');
  });

  it('is dropped when the Develop screen\'s worktree changes (many setters do it), not when only its chat does', async () => {
    useAppStore.setState({ appMode: 'develop', developSessionId: 1, developChatId: null });
    await renderTree();
    type('main');
    act(() => useAppStore.getState().setDevelopChat(1, 5));
    expect(useAppStore.getState().filesFilter).toBe('main');
    act(() => useAppStore.getState().setDevelopChat(2, 5));
    expect(useAppStore.getState().filesFilter).toBe('');
    expect(input().value).toBe('');
    type('main');
    act(() => useAppStore.getState().setDevelopBotId(3));
    expect(useAppStore.getState().filesFilter).toBe('');
    useAppStore.setState({ appMode: 'review', developSessionId: null, developBotId: null });
  });

  it('is kept when only the Develop worktree changes while Review is the mode', async () => {
    useAppStore.setState({ appMode: 'review', developSessionId: 1 });
    await renderTree();
    type('main');
    act(() => useAppStore.setState({ developSessionId: 2 }));
    expect(useAppStore.getState().filesFilter).toBe('main');
    useAppStore.setState({ developSessionId: null });
  });

  it('is dropped, with a pending `/` request, when the mode changes', async () => {
    await renderTree();
    type('main');
    act(() => useAppStore.setState({ appMode: 'develop' }));
    expect(useAppStore.getState().filesFilter).toBe('');
    act(() => useAppStore.setState({ appMode: 'review' }));
    act(() => root.render(createElement('div')));
    act(() => useAppStore.getState().requestFilesFilterFocus());
    expect(useAppStore.getState().filesFilterFocus).not.toBeNull();
    act(() => useAppStore.setState({ appMode: 'develop' }));
    expect(useAppStore.getState().filesFilterFocus).toBeNull();
    act(() => useAppStore.setState({ appMode: 'review' }));
  });

  it('survives a switch between Changes and Commits (the tree stays where it is)', async () => {
    await renderTree();
    type('main');
    act(() => useAppStore.getState().setView('commits'));
    act(() => useAppStore.getState().setView('changes'));
    expect(useAppStore.getState().filesFilter).toBe('main');
    expect(input().value).toBe('main');
  });

  it('is not saved', async () => {
    await renderTree();
    type('main');
    expect(JSON.stringify(localStorage)).not.toContain('main');
  });
});

describe('the focus request', () => {
  it('focuses the box, selects its text and is consumed', async () => {
    await renderTree();
    type('main');
    act(() => useAppStore.getState().requestFilesFilterFocus());
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe(0);
    expect(input().selectionEnd).toBe(4);
    expect(useAppStore.getState().filesFilterFocus).toBeNull();
  });
});
