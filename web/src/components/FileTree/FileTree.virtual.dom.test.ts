// @vitest-environment happy-dom
//
// The Files tree's virtualized rows (Issue #1558, docs/design.md §106): only the rows in view are drawn, scrolling draws the ones behind, and
// opening a file's declarations adds their rows.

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

// Counts how often a row's content is drawn (§106: a change of the selection draws only the rows it concerns). `chevron` counts the
// `Chevron`s, which are in the directory rows and in the declaration toggle of a file that has declarations: neither is drawn again.
const renders = vi.hoisted(() => ({ file: 0, chevron: 0 }));
vi.mock('../DiffView/AnnotationMark', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../DiffView/AnnotationMark')>();
  return {
    ...orig,
    AnnotationMark: (props: Parameters<typeof orig.AnnotationMark>[0]) => {
      renders.file++;
      return orig.AnnotationMark(props);
    },
  };
});
vi.mock('../Chevron/Chevron', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../Chevron/Chevron')>();
  return {
    ...orig,
    Chevron: (props: Parameters<typeof orig.Chevron>[0]) => {
      renders.chevron++;
      return orig.Chevron(props);
    },
  };
});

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

import type { DeclSummary } from '../../api/types';
import { giveFilesTreeASize } from '../../testing/filesTreeSize';

const N = 400;
// The files 1 to 10 are Viewed.
const FILES: FileEntry[] = Array.from({ length: N }, (_, i) => entry(`src/f${String(i).padStart(4, '0')}.ts`, { viewed: i >= 1 && i <= 10 }));
FILES[0] = { ...FILES[0], decls: ['a', 'b', 'c'].map((k): DeclSummary => ({ key: `func:${k}`, kind: 'func', name: k, status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false })) };

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url === '/api/sessions/1/files') return FILES;
    return [];
  });
  useAppStore.setState({ language: 'en', selectedSessionId: 1, hideViewed: false, filesFilter: '', filesFilterFocus: null, selection: useAppStore.getInitialState().selection });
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

async function renderTree() {
  qc.setQueryData(keys.files(1), FILES);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileTree, { sessionId: 1 }))));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const names = () => [...container.querySelectorAll(`.${styles.fileName}`)].map((e) => e.textContent ?? '');
const declNames = () => [...container.querySelectorAll(`.${styles.declName}`)].map((e) => e.textContent ?? '');
const list = () => container.querySelector<HTMLElement>(`.${styles.list}`)!;
const rowsBox = () => container.querySelector<HTMLElement>(`.${styles.rows}`)!;

describe('the Files tree rows are virtualized', () => {
  it('draws only the rows in view (and the overscan), in a box as tall as every row', async () => {
    await renderTree();
    // 1 directory + 400 files, 22px each.
    expect(rowsBox().style.height).toBe(`${(N + 1) * 22}px`);
    const n = names().length;
    expect(n).toBeGreaterThan(10);
    expect(n).toBeLessThan(80);
    expect(names()[0]).toBe('f0000.ts');
    expect(names()).not.toContain('f0399.ts');
  });

  it('draws the rows behind once the list is scrolled, and drops the ones left behind', async () => {
    await renderTree();
    await act(async () => {
      list().scrollTop = 300 * 22;
      list().dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(names()).toContain('f0300.ts');
    expect(names()).not.toContain('f0000.ts');
    expect(names().length).toBeLessThan(80);
  });

  it('adds the declaration rows when a file opens its children, and takes them away when it closes them', async () => {
    await renderTree();
    expect(declNames()).toEqual([]);
    const toggle = () => container.querySelector<HTMLButtonElement>(`.${styles.fileToggleButton}`)!;
    act(() => toggle().click());
    expect(declNames()).toEqual(['func a', 'func b', 'func c']);
    expect(rowsBox().style.height).toBe(`${(N + 1 + 3) * 22}px`);
    act(() => toggle().click());
    expect(declNames()).toEqual([]);
  });

  it('gets fewer rows when the top directory is folded, and when hideViewed hides Viewed files', async () => {
    await renderTree();
    act(() => container.querySelector<HTMLButtonElement>(`.${styles.dirRow}`)!.click());
    expect(rowsBox().style.height).toBe('22px');
    expect(names()).toEqual([]);
    act(() => container.querySelector<HTMLButtonElement>(`.${styles.dirRow}`)!.click());
    expect(rowsBox().style.height).toBe(`${(N + 1) * 22}px`);
    await act(async () => {
      useAppStore.setState({ hideViewed: true });
    });
    expect(rowsBox().style.height).toBe(`${(N - 10 + 1) * 22}px`);
    expect(names()).not.toContain('f0005.ts');
    expect(names()).toContain('f0000.ts');
  });

  it('flashes the row of a file chosen while it is drawn, but not one drawn again by scrolling back', async () => {
    await renderTree();
    const row = () => container.querySelector<HTMLButtonElement>(`.${styles.fileRow}`)!;
    expect(container.querySelector(`.${styles.fileRowActive}`)).toBeNull();
    await act(async () => {
      row().click();
    });
    expect(container.querySelector(`.${styles.fileRowActive}`)).not.toBeNull();
    const scrollTo = async (top: number) =>
      act(async () => {
        list().scrollTop = top;
        list().dispatchEvent(new Event('scroll'));
        await new Promise((r) => setTimeout(r, 0));
      });
    // Past the overscan and back (the selected row is unmounted, then mounted again), after the flash has faded.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1100));
    });
    await scrollTo(300 * 22);
    expect(names()).not.toContain('f0000.ts');
    await scrollTo(0);
    expect(names()).toContain('f0000.ts');
    expect(container.querySelector(`.${styles.fileRowActive}`)).toBeNull();
    expect(container.querySelector(`.${styles.fileRow}.${styles.current}`)).not.toBeNull();
  });

  it('draws again only the rows a change of the selection concerns', async () => {
    await renderTree();
    const rows = () => [...container.querySelectorAll<HTMLButtonElement>(`.${styles.fileRow}`)];
    expect(rows().length).toBeGreaterThan(20);
    await act(async () => {
      rows()[5].click();
    });
    const before = { ...renders };
    await act(async () => {
      rows()[9].click();
    });
    // The two files concerned (the one left and the one chosen), a few times each for the flash; not the ~30 rows drawn, nor the directory row or the declarations' toggle.
    expect(renders.file - before.file).toBeLessThanOrEqual(8);
    expect(renders.chevron - before.chevron).toBe(0);
  });
});
