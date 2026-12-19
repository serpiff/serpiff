// @vitest-environment happy-dom
//
// The header's expand / collapse-all toggle (Issue #137, docs/design.md §7
// "ファイルの宣言の一括開閉"): shown only for a file with at least one changed
// declaration (also in Commits, which is read-only), its `title` /
// `aria-label` name what a press does, and a press calls `onFoldAll`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclEntry, DeclSummary, FileEntry } from '../../api/types';
import { DiffSourceContext } from '../../lib/diffSource';
import { useAppStore } from '../../store';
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

const decl = (key: string, status: DeclSummary['status']): DeclSummary => ({
  key,
  kind: 'func',
  name: key,
  status,
  viewed: false,
  changed_since_viewed: false,
  since_viewed: false,
});
const TWO = [decl('a', 'modified'), decl('b', 'added')];

async function renderHeader(
  e: FileEntry,
  { mode = 'collapse', onFoldAll = () => undefined, readOnly = false, stickyUnit = null } = {} as {
    mode?: 'expand' | 'collapse';
    onFoldAll?: () => void;
    readOnly?: boolean;
    stickyUnit?: DeclEntry | null;
  },
) {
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
    stickyUnit,
    stickyUnitSinceViewedActive: false,
    onToggleStickyDeclViewed: () => undefined,
    foldAllMode: mode,
    onFoldAll,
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
        createElement(
          DiffSourceContext.Provider,
          { value: { readOnly, commit: null } as never },
          createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileHeader, props as never)),
        ),
      ),
    );
  });
}

const toggle = () => container.querySelector<HTMLButtonElement>('[aria-label="Expand changed declarations"], [aria-label="Collapse all"]');

describe('FileHeader fold-all toggle', () => {
  it.each([
    ['two changed declarations', TWO],
    ['one changed declaration', [decl('a', 'modified')]],
    ['one changed and one unchanged declaration', [decl('a', 'modified'), decl('u', 'unchanged')]],
  ] as const)('shows for %s', async (_label, decls) => {
    await renderHeader(entry('a.go', { decls: decls as DeclSummary[] }));
    expect(toggle()).not.toBeNull();
  });

  it.each([
    ['only unchanged declarations', [decl('u', 'unchanged'), decl('v', 'unchanged')]],
    ['no declarations', []],
    ['null decls', null],
  ] as const)('is absent for %s', async (_label, decls) => {
    await renderHeader(entry('a.go', { decls: decls as DeclSummary[] | null }));
    expect(toggle()).toBeNull();
  });

  it('also shows in a read-only view (Commits)', async () => {
    await renderHeader(entry('a.go', { decls: TWO }), { readOnly: true });
    expect(toggle()).not.toBeNull();
  });

  it.each([
    ['expand', 'Expand changed declarations'],
    ['collapse', 'Collapse all'],
  ] as const)('names the press in title and aria-label when the mode is %s', async (mode, label) => {
    await renderHeader(entry('a.go', { decls: TWO }), { mode });
    expect(toggle()?.title).toBe(label);
    expect(toggle()?.getAttribute('aria-label')).toBe(label);
  });

  it('calls onFoldAll on press', async () => {
    const onFoldAll = vi.fn();
    await renderHeader(entry('a.go', { decls: TWO }), { onFoldAll });
    await act(async () => toggle()?.click());
    expect(onFoldAll).toHaveBeenCalledTimes(1);
  });

  it('labels the sticky strip of a Go method with its receiver (Issue #1036)', async () => {
    const stickyUnit: DeclEntry = {
      key: 'method:Server.Handle',
      kind: 'method',
      name: 'Server.Handle',
      receiver: '*Server',
      status: 'modified',
      segments: [],
      viewed: false,
      collapsed: false,
      changed_since_viewed: false,
      since_viewed: false,
      name_span: null,
    };
    await renderHeader(entry('server.go', { decls: TWO }), { stickyUnit });
    expect(container.textContent).toContain('func (*Server).Handle');
  });
});
