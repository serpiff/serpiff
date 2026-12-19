// @vitest-environment happy-dom
//
// The header's expand / collapse-all toggle wired through FileDiffSection
// (Issue #137, docs/design.md §7 "ファイルの宣言の一括開閉"): open against a
// fetched diff at once, defer the open while the diff is still loading (and
// spend it once SplitDiff mounts), drop the deferred open when the fetch
// fails, and collapse everything locally.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fileDiffQueryOptions, keys } from '../../api/queries';
import type { DeclEntry, DeclSummary, FileDiff, FileEntry, Thread } from '../../api/types';
import { DIFF_ROWS, EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FileDiffSection } from './FileDiffSection';
import headerStyles from './FileHeader.module.css';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const HEAD = 'h1';
const path = 'src/a.go';
const summary = (key: string, over: Partial<DeclSummary> = {}): DeclSummary => ({
  key,
  kind: 'func',
  name: key,
  status: 'modified',
  viewed: false,
  changed_since_viewed: false,
  since_viewed: false,
  ...over,
});
const unit = (key: string, start: number, end: number, over: Partial<DeclEntry> = {}): DeclEntry => ({
  key,
  kind: 'func',
  name: key,
  status: 'modified',
  segments: [{ start, end }],
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  name_span: null,
  ...over,
});
const entry = (over: Partial<FileEntry> = {}): FileEntry => ({
  path,
  kind: { type: 'modified' },
  added: 2,
  removed: 1,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
  decls: [summary('a'), summary('b')],
  ...over,
});
/** `a` is Viewed-collapsed on the server, `b` is open. */
const DIFF: FileDiff = {
  rows: DIFF_ROWS,
  added: 2,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: HEAD,
  decls: [unit('a', 0, 2, { collapsed: true, viewed: true }), unit('b', 2, 5)],
  decls_unavailable: null,
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let diff: () => Promise<unknown>;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(e: FileEntry = entry(), source: { readOnly: boolean; commit: string | null } = { readOnly: false, commit: null }) {
  // `getThreads` calls `apiGet` inside `client.ts` itself (not through the mock), so the cache is seeded.
  qc.setQueryData(keys.threads(1), { head_sha: HEAD, threads: [] as Thread[] });
  const scrollElRef = createRef<HTMLDivElement>();
  const contentRef = createRef<HTMLDivElement>();
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(
            SearchCurrentNavContext.Provider,
            { value: EMPTY_SEARCH_NAV },
            createElement(
              DiffSourceProvider,
              source as never,
              createElement(
                'div',
                { ref: scrollElRef },
                createElement('div', { ref: contentRef }, createElement(FileDiffSection, {
                  sessionId: 1,
                  entry: e,
                  scrollElRef,
                  contentRef,
                  isPullRequest: true,
                  commentsHeld: false,
                  sessionHeadSha: HEAD,
                  repo: null,
                  baseSha: 'm',
                })),
              ),
            ),
          ),
        ),
      ),
    );
  });
  await settle();
}

const toggle = () => container.querySelector<HTMLButtonElement>('[aria-label="Expand changed declarations"], [aria-label="Collapse all"]');
const folds = () => useAppStore.getState().declFolds.get(path);

beforeEach(() => {
  diff = async () => DIFF;
  apiGet.mockReset();
  apiPut.mockReset();
  apiPut.mockResolvedValue({});
  apiGet.mockImplementation(async (url) => {
    if (url === `/api/sessions/1/diff/${path}`) return diff();
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  useAppStore.setState({
    hideViewed: false,
    declFolds: new Map(),
    pendingDeclExpand: new Set(),
    gapExpanded: new Map(),
    renderedExpandedRows: new Map(),
    commentDraft: null,
    rendered: false,
    selection: { path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('FileDiffSection fold-all toggle (#137)', () => {
  it('opens the changed declarations at once against the fetched diff, then collapses them all', async () => {
    await mount();
    expect(toggle()?.title).toBe('Expand changed declarations');
    await act(async () => toggle()?.click());
    expect(folds()?.get('a')).toEqual({ folded: false, against: true });
    expect(folds()?.get('b')).toEqual({ folded: false, against: false });
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
    expect(toggle()?.title).toBe('Collapse all');

    useAppStore.setState({ gapExpanded: new Map([[path, { version: 'v', ranges: [] }], ['other', { version: 'v', ranges: [] }]]) });
    await act(async () => toggle()?.click());
    expect(folds()?.get('a')).toEqual({ folded: true, against: true });
    expect(folds()?.get('b')).toEqual({ folded: true, against: false });
    expect(useAppStore.getState().gapExpanded.has(path)).toBe(false);
    expect(useAppStore.getState().gapExpanded.has('other')).toBe(true);
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('while the diff is loading it leaves a pending open that SplitDiff spends on arrival', async () => {
    let release: (v: FileDiff) => void = () => {};
    diff = () => new Promise<FileDiff>((r) => (release = r));
    // `a` is Viewed, so the loading file reads as "something is folded" (expand).
    await mount(entry({ decls: [summary('a', { viewed: true }), summary('b')] }));
    await act(async () => toggle()?.click());
    expect(useAppStore.getState().pendingDeclExpand.has(path)).toBe(true);
    expect(folds()).toBeUndefined();
    await act(async () => release(DIFF));
    await settle();
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
    expect(folds()?.get('a')).toEqual({ folded: false, against: true });
    expect(folds()?.get('b')).toEqual({ folded: false, against: false });
  });

  it('drops the pending open when the diff fetch fails', async () => {
    let fail: (e: Error) => void = () => {};
    diff = () => new Promise((_, rej) => (fail = rej));
    await mount(entry({ decls: [summary('a', { viewed: true }), summary('b')] }));
    await act(async () => toggle()?.click());
    expect(useAppStore.getState().pendingDeclExpand.has(path)).toBe(true);
    await act(async () => fail(new Error('boom')));
    await settle();
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
  });

  it('drops the pending open when the diff that arrives has no declarations', async () => {
    let release: (v: FileDiff) => void = () => {};
    diff = () => new Promise<FileDiff>((r) => (release = r));
    await mount(entry({ decls: [summary('a', { viewed: true }), summary('b')] }));
    await act(async () => toggle()?.click());
    expect(useAppStore.getState().pendingDeclExpand.has(path)).toBe(true);
    await act(async () => release({ ...DIFF, decls: null, decls_unavailable: 'parse_error' }));
    await settle();
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
  });

  it('on a collapsed file whose last fetch failed, a successful refetch after the press still opens', async () => {
    diff = async () => {
      throw new Error('boom');
    };
    await qc.prefetchQuery(fileDiffQueryOptions(1, path));
    expect(qc.getQueryState(keys.fileDiff(1, path))?.status).toBe('error');
    await mount(entry({ collapsed: true }));
    await act(async () => toggle()?.click());
    expect(useAppStore.getState().pendingDeclExpand.has(path)).toBe(true);
    diff = async () => DIFF;
    await mount(entry({ collapsed: false }));
    await settle();
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
    expect(folds()?.get('a')).toEqual({ folded: false, against: true });
    expect(folds()?.get('b')).toEqual({ folded: false, against: false });
  });

  it('on a collapsed file it un-collapses on the server, then opens once the file is open and its diff here', async () => {
    await mount(entry({ collapsed: true }));
    expect(toggle()?.title).toBe('Expand changed declarations');
    await act(async () => toggle()?.click());
    expect(apiPut).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(apiPut.mock.calls[0])).toContain('"collapsed":false');
    expect(useAppStore.getState().pendingDeclExpand.has(path)).toBe(true);
    // The mutation lands: the file is open, SplitDiff mounts and spends the intent.
    await mount(entry({ collapsed: false }));
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
    expect(folds()?.get('a')).toEqual({ folded: false, against: true });
    expect(folds()?.get('b')).toEqual({ folded: false, against: false });
  });

  it('pressed while a push is refetching the diff, the open waits for the new rows and survives their clear', async () => {
    qc.setQueryData(keys.fileDiff(1, path), DIFF);
    await mount();
    let release: (v: unknown) => void = () => {};
    diff = () => new Promise((r) => (release = r));
    await act(async () => {
      void qc.invalidateQueries({ queryKey: keys.session(1) });
    });
    await settle();
    // The stale diff is still shown, `a` Viewed-collapsed: the toggle reads "expand".
    expect(toggle()?.title).toBe('Expand changed declarations');
    await act(async () => toggle()?.click());
    expect(useAppStore.getState().pendingDeclExpand.has(path)).toBe(true);
    expect(folds()).toBeUndefined();
    // New rows (so the clear fires) and `b` now Viewed instead of `a`.
    await act(async () =>
      release({
        ...DIFF,
        rows: [...DIFF_ROWS, DIFF_ROWS[0]],
        decls: [unit('a', 0, 2), unit('b', 2, 6, { collapsed: true, viewed: true })],
      }),
    );
    await settle();
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
    expect(folds()?.get('a')).toEqual({ folded: false, against: false });
    expect(folds()?.get('b')).toEqual({ folded: false, against: true });
  });

  it('the file getting collapsed by anything else drops a pending open', async () => {
    diff = () => new Promise(() => {});
    await mount(entry({ decls: [summary('a', { viewed: true }), summary('b')] }));
    await act(async () => toggle()?.click());
    expect(useAppStore.getState().pendingDeclExpand.has(path)).toBe(true);
    await mount(entry({ collapsed: true, decls: [summary('a', { viewed: true }), summary('b')] }));
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
  });

  describe('a file with one changed and one unchanged declaration', () => {
    const ONE = [summary('a'), summary('u', { status: 'unchanged' })];
    const ONE_DIFF: FileDiff = { ...DIFF, decls: [unit('a', 0, 2), unit('u', 2, 5, { status: 'unchanged' })] };

    it('on a collapsed file, opens the file and then the changed declaration', async () => {
      diff = async () => ONE_DIFF;
      await mount(entry({ collapsed: true, decls: ONE }));
      expect(toggle()?.title).toBe('Expand changed declarations');
      await act(async () => toggle()?.click());
      expect(apiPut).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(apiPut.mock.calls[0])).toContain('"collapsed":false');
      await mount(entry({ collapsed: false, decls: ONE }));
      expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
      expect(folds()?.get('a')).toEqual({ folded: false, against: false });
      expect(folds()?.has('u')).toBe(false);
    });

    it('when open, collapse folds the changed declaration and drops the unchanged override and the opened gaps', async () => {
      diff = async () => ONE_DIFF;
      useAppStore.setState({
        declFolds: new Map([[path, new Map([['u', { folded: false, against: false }]])]]),
        gapExpanded: new Map([[path, { version: 'v', ranges: [] }]]),
      });
      await mount(entry({ decls: ONE }));
      expect(toggle()?.title).toBe('Collapse all');
      await act(async () => toggle()?.click());
      expect(folds()?.get('a')).toEqual({ folded: true, against: false });
      expect(folds()?.has('u')).toBe(false);
      expect(useAppStore.getState().gapExpanded.has(path)).toBe(false);
    });
  });
});

describe('opening a Viewed file with the header chevron (#933)', () => {
  const chevron = () => container.querySelector<HTMLButtonElement>(`.${headerStyles.expandButton}`);
  const VIEWED = [summary('a', { viewed: true }), summary('u', { status: 'unchanged' })];
  const VDIFF: FileDiff = {
    ...DIFF,
    decls: [unit('a', 0, 2, { collapsed: true, viewed: true }), unit('u', 2, 5, { status: 'unchanged' })],
  };
  const viewedEntry = (over: Partial<FileEntry> = {}) => entry({ viewed: true, collapsed: true, decls: VIEWED, ...over });

  it('drops the temporary opens, then opens the changed declarations (also the Viewed-folded one) but not gaps or unchanged', async () => {
    diff = async () => VDIFF;
    useAppStore.setState({
      declFolds: new Map([[path, new Map([['u', { folded: false, against: false }]])]]),
      gapExpanded: new Map([[path, { version: 'v', ranges: [] }], ['other', { version: 'v', ranges: [] }]]),
      renderedExpandedRows: new Map([[path, { version: 'v', rows: new Set([1]) }]]),
    });
    await mount(viewedEntry());
    await act(async () => chevron()?.click());
    // Only the reset and the pending intent so far: nothing is written for the decls on the server.
    expect(apiPut).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(apiPut.mock.calls[0])).toContain('"collapsed":false');
    expect(useAppStore.getState().gapExpanded.has(path)).toBe(false);
    expect(useAppStore.getState().gapExpanded.has('other')).toBe(true);
    expect(useAppStore.getState().renderedExpandedRows.has(path)).toBe(false);
    expect(folds()).toBeUndefined();
    await mount(viewedEntry({ collapsed: false }));
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
    expect(folds()?.get('a')).toEqual({ folded: false, against: true });
    expect(folds()?.has('u')).toBe(false);
  });

  it('leaves threadFolds alone', async () => {
    useAppStore.setState({ threadFolds: new Map([['t1', true]]) });
    const threadFolds = useAppStore.getState().threadFolds;
    diff = async () => VDIFF;
    await mount(viewedEntry());
    await act(async () => chevron()?.click());
    expect(useAppStore.getState().threadFolds).toBe(threadFolds);
    expect(useAppStore.getState().threadFolds.get('t1')).toBe(true);
  });

  it('opened gaps / unchanged are closed again after collapse and re-open', async () => {
    diff = async () => VDIFF;
    await mount(viewedEntry({ collapsed: false }));
    useAppStore.setState({
      declFolds: new Map([[path, new Map([['u', { folded: false, against: false }]])]]),
      gapExpanded: new Map([[path, { version: 'v', ranges: [] }]]),
    });
    await mount(viewedEntry({ collapsed: true }));
    await act(async () => chevron()?.click());
    await mount(viewedEntry({ collapsed: false }));
    expect(useAppStore.getState().gapExpanded.has(path)).toBe(false);
    expect(folds()?.has('u')).toBe(false);
    expect(folds()?.get('a')).toEqual({ folded: false, against: true });
  });

  it('a file that is not Viewed keeps a Viewed-folded declaration folded', async () => {
    diff = async () => VDIFF;
    const before = new Map([['a', { folded: true, against: false }]]);
    await mount(entry({ collapsed: false, decls: VIEWED }));
    // Seeded once SplitDiff has mounted (it clears the folds on its own mount).
    useAppStore.setState({
      declFolds: new Map([[path, before]]),
      gapExpanded: new Map([[path, { version: 'v', ranges: [] }]]),
    });
    await mount(entry({ collapsed: true, decls: VIEWED }));
    await act(async () => chevron()?.click());
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
    expect(folds()).toBe(before);
    expect(useAppStore.getState().gapExpanded.has(path)).toBe(true);
  });

  it('a cached diff is spent on mount, a file without declarations leaves nothing pending', async () => {
    qc.setQueryData(keys.fileDiff(1, path), VDIFF);
    await mount(viewedEntry());
    await act(async () => chevron()?.click());
    await mount(viewedEntry({ collapsed: false }));
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
    expect(folds()?.get('a')).toEqual({ folded: false, against: true });

    useAppStore.setState({ declFolds: new Map() });
    const noDecls: FileDiff = { ...DIFF, decls: null, decls_unavailable: 'parse_error' };
    qc.setQueryData(keys.fileDiff(1, path), noDecls);
    diff = async () => noDecls;
    await mount(viewedEntry({ decls: [] }));
    await act(async () => chevron()?.click());
    await mount(viewedEntry({ collapsed: false, decls: [] }));
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
  });

  it('a too-large file or one without declarations only resets: no pending open is left for a later forced diff', async () => {
    diff = async () => VDIFF;
    for (const over of [
      { too_large: true, decls: [] },
      { decls: [] },
      { too_large: true, decls: VIEWED },
    ]) {
      useAppStore.setState({ gapExpanded: new Map([[path, { version: 'v', ranges: [] }]]) });
      await mount(viewedEntry(over));
      await act(async () => chevron()?.click());
      expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
      expect(useAppStore.getState().gapExpanded.has(path)).toBe(false);
    }
  });

  it('closing with the chevron does not request an open', async () => {
    diff = async () => VDIFF;
    await mount(viewedEntry({ collapsed: false }));
    await act(async () => chevron()?.click());
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
  });
});
