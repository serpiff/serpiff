// @vitest-environment happy-dom
//
// The indent-only counts (Issue #207, docs/design.md §2 "インデントだけの変更"
// "数"): `FileHeader` shows `· N indent-only` and `FileTree` shows `⇥N` only
// when the entry's `whitespace` is above 0 — not for 0, a missing value, or a
// raster image (whose counts are replaced by its size); an SVG keeps them,
// as it is still a text diff. The tree's `title`
// switches between `1 indent-only line` and `N indent-only lines`. The header
// is rendered directly from props; the tree is the real `FileTree` reading
// its files from a `QueryClient`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { FileEntry } from '../../api/types';
import { imageSizeSummary } from '../../lib/bytes';
import { useAppStore } from '../../store';
import { FileTree } from '../FileTree/FileTree';
import treeStyles from '../FileTree/FileTree.module.css';
import { SearchProvider } from '../Search/SearchContext';
import { FileHeader } from './FileHeader';
import headerStyles from './FileHeader.module.css';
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

const IMAGE = { base_bytes: 100, head_bytes: 200, too_large: false, lfs: false };

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
/** What `GET /files` answers (the tree refetches on mount, so the cache alone is not enough). */
let served: FileEntry[] = [];

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

beforeEach(() => {
  served = [];
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url === '/api/sessions/1/files') return served;
    return [];
  });
  useAppStore.setState({ selectedSessionId: 1, hideViewed: false });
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

async function renderHeader(e: FileEntry, isSvg = false) {
  const props = {
    entry: e,
    expanded: true,
    flash: false,
    current: false,
    stuck: false,
    atEnd: false,
    onToggleExpand: () => undefined,
    onSelectFile: () => undefined,
    onToggleViewed: () => undefined,
    parseError: false,
    stickyUnit: null,
    stickyUnitSinceViewedActive: false,
    onToggleStickyDeclViewed: () => undefined,
    onFoldSticky: () => undefined,
    isMarkdown: false,
    renderedMode: false,
    onSetRenderedMode: () => undefined,
    isSvg,
    svgRendered: false,
    onSetSvgRendered: () => undefined,
    hasStories: false,
    storiesOn: false,
    onToggleStories: () => undefined,
    threadCount: 0,
    pendingCount: 0,
    annotations: [],
    hideComments: false,
    matchCount: 0,
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileHeader, props as never)),
      ),
    );
  });
}

const headerBadge = () => container.querySelector(`.${headerStyles.indentOnly}`);

describe('FileHeader indent-only count', () => {
  it('shows `· N indent-only` after the +/- counts when whitespace > 0', async () => {
    await renderHeader(entry('src/a.ts', { whitespace: 300 }));
    expect(headerBadge()?.textContent).toBe('· 300 indent-only');
    expect(container.querySelector(`.${headerStyles.counts}`)?.textContent).toBe('+5-3· 300 indent-only');
  });

  it.each([
    ['0', { whitespace: 0 }],
    ['missing', {}],
  ] as const)('shows nothing when whitespace is %s (the +/- counts are drawn)', async (_label, extra) => {
    await renderHeader(entry('src/a.ts', extra));
    expect(container.querySelector(`.${headerStyles.counts}`)?.textContent).toBe('+5-3');
    expect(headerBadge()).toBeNull();
    expect(container.textContent).not.toContain('indent-only');
  });

  it('shows the size summary instead of any count for a raster image, even with a whitespace value', async () => {
    await renderHeader(entry('logo.png', { whitespace: 4, image: IMAGE }));
    expect(imageSizeSummary(IMAGE)).not.toBe('');
    expect(container.querySelector(`.${headerStyles.counts}`)?.textContent).toBe(imageSizeSummary(IMAGE));
    expect(headerBadge()).toBeNull();
    expect(container.textContent).not.toContain('indent-only');
  });

  it('keeps the count for an SVG, which is still a text diff', async () => {
    await renderHeader(entry('icon.svg', { whitespace: 4, image: IMAGE }), true);
    expect(headerBadge()?.textContent).toBe('· 4 indent-only');
    expect(container.querySelector(`.${headerStyles.counts}`)?.textContent).toBe('+5-3· 4 indent-only');
  });
});

async function renderTree(files: FileEntry[]) {
  served = files;
  qc.setQueryData(keys.files(1), files);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileTree, { sessionId: 1 })),
      ),
    );
  });
  await wait(0);
}

/** The `⇥N` badge of the tree row named `name`, or null. */
function treeBadge(name: string): HTMLElement | null {
  const rows = [...container.querySelectorAll(`.${treeStyles.fileRow}`)];
  const row = rows.find((r) => r.textContent?.includes(name));
  expect(row, `a tree row for ${name}`).toBeDefined();
  return row!.querySelector(`.${treeStyles.indentOnly}`);
}

const treeCounts = (name: string) =>
  [...container.querySelectorAll(`.${treeStyles.fileRow}`)].find((r) => r.textContent?.includes(name))?.querySelector(`.${treeStyles.counts}`)?.textContent;

describe('FileTree indent-only count', () => {
  it('keeps `⇥N` for an SVG, which is still a text diff', async () => {
    await renderTree([entry('icon.svg', { whitespace: 4, image: IMAGE })]);
    expect(treeBadge('icon.svg')?.textContent).toBe('⇥4');
  });

  it('shows `⇥N` with a plural title, even for 1', async () => {
    await renderTree([entry('many.ts', { whitespace: 12 }), entry('one.ts', { whitespace: 1 })]);
    const many = treeBadge('many.ts')!;
    expect(many.textContent).toBe('⇥12');
    expect(many.getAttribute('title')).toBe('12 indent-only lines');
    const one = treeBadge('one.ts')!;
    expect(one.textContent).toBe('⇥1');
    expect(one.getAttribute('title')).toBe('1 indent-only lines');
  });

  it('shows nothing for 0, a missing value, or a raster image (their counts / size are drawn)', async () => {
    await renderTree([
      entry('zero.ts', { whitespace: 0 }),
      entry('missing.ts'),
      entry('logo.png', { whitespace: 4, image: IMAGE }),
    ]);
    expect(treeCounts('zero.ts')).toBe('+5-3');
    expect(treeCounts('missing.ts')).toBe('+5-3');
    expect(treeCounts('logo.png')).toBe(imageSizeSummary(IMAGE));
    expect(treeBadge('zero.ts')).toBeNull();
    expect(treeBadge('missing.ts')).toBeNull();
    expect(treeBadge('logo.png')).toBeNull();
    expect(container.textContent).not.toContain('⇥');
  });
});
