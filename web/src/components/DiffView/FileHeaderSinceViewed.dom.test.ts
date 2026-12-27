// @vitest-environment happy-dom
//
// The `from viewed` / `from base` pill after the thread count for a file without declaration units (Issue #1510, docs/design.md
// §6 「宣言単位を持たないファイルの前回 Viewed 時点との差分」): shown only while the file is unfolded and the
// since-viewed diff is confirmed; a press flips the store's `from base` entry for path + "".

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { FileEntry } from '../../api/types';
import { DiffSourceContext } from '../../lib/diffSource';
import { sinceViewedUnitKey, useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { FileHeader } from './FileHeader';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: async () => ({}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
/** What `GET /files` answers (the tree refetches on mount, so the cache alone is not enough). */
let served: FileEntry[] = [];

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


async function renderHeader(e: FileEntry, { active = true, expanded = true, threadCount = 0 } = {}) {
  const props = {
    entry: e,
    expanded,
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
    fileSinceViewedActive: active,
    onToggleStickyDeclViewed: () => undefined,
    foldAllMode: 'collapse',
    onFoldAll: () => undefined,
    onFoldSticky: () => undefined,
    isMarkdown: false,
    renderedMode: false,
    onSetRenderedMode: () => undefined,
    isSvg: false,
    svgRendered: false,
    onSetSvgRendered: () => undefined,
    hasStories: false,
    storiesOn: false,
    onToggleStories: () => undefined,
    threadCount,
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
        createElement(
          DiffSourceContext.Provider,
          { value: { readOnly: false, commit: null } as never },
          createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileHeader, props as never)),
        ),
      ),
    );
  });
}

const pill = () => [...container.querySelectorAll('button')].find((b) => /^from (viewed|base)$/.test(b.textContent ?? ''));
const FILE = entry('cfg/app.yaml', { changed_since_viewed: true, since_viewed: true, decls: null });

describe('FileHeader since-viewed pill for a file without declaration units (#1510)', () => {
  beforeEach(() => useAppStore.setState({ sinceViewedVsBase: new Set() }));

  it('shows `from viewed` right of the thread count, outside the boxes that hide', async () => {
    await renderHeader(FILE, { threadCount: 2 });
    expect(pill()?.textContent).toBe('from viewed');
    const count = container.querySelector('[class*="commentCount"]')!;
    expect(count.compareDocumentPosition(pill()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pill()!.closest('[class*="fold"]')).toBeNull();
  });

  it('is absent when the since-viewed diff is not confirmed, and while the file is folded', async () => {
    await renderHeader(FILE, { active: false });
    expect(pill()).toBeUndefined();
    await renderHeader(FILE, { expanded: false });
    expect(pill()).toBeUndefined();
  });

  it('a press switches to `from base` (path + "" in the store) and back', async () => {
    await renderHeader(FILE);
    await act(async () => pill()!.click());
    expect(useAppStore.getState().sinceViewedVsBase.has(sinceViewedUnitKey('cfg/app.yaml', ''))).toBe(true);
    expect(pill()?.textContent).toBe('from base');
    await act(async () => pill()!.click());
    expect(useAppStore.getState().sinceViewedVsBase.has(sinceViewedUnitKey('cfg/app.yaml', ''))).toBe(false);
    expect(pill()?.textContent).toBe('from viewed');
  });
});
