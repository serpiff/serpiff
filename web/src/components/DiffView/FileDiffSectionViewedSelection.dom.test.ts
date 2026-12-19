// @vitest-environment happy-dom
//
// Marking Viewed with the mouse never scrolls (Issue #759, docs/design.md §7
// "Viewed と折りたたみの連動"): a toggle that also flips the FILE's Viewed
// moves the selection to the file header with `scroll: false` (via
// `focusUnit`), so DiffView's scroll-to-file effect stays idle. A toggle that
// leaves the file open keeps the declaration as the cursor, also unscrolled.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclEntry, DeclSummary, FileDiff, FileEntry, Thread } from '../../api/types';
import { DIFF_ROWS, EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FileDiffSection } from './FileDiffSection';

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
  decls: [summary('a'), summary('b', { viewed: true })],
  ...over,
});
const DIFF: FileDiff = {
  rows: DIFF_ROWS,
  added: 2,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: HEAD,
  decls: [unit('a', 0, 2), unit('b', 2, 5, { viewed: true, collapsed: true })],
  decls_unavailable: null,
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(e: FileEntry) {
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
              { readOnly: false, commit: null } as never,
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

const sel = () => useAppStore.getState().selection;
// happy-dom lays nothing out, yet the declaration strip is shown (the first row's
// unit is the sticky one), so its checkbox must be told apart from the anchor row's.
const inStrip = (c: HTMLElement) => c.closest('[class*="strip"]') !== null;
const unviewedRowBox = () =>
  checkboxes().find((c) => c.getAttribute('aria-label') === 'Viewed' && !c.checked && !inStrip(c));
const unviewedStripBox = () =>
  checkboxes().find((c) => c.getAttribute('aria-label') === 'Viewed' && !c.checked && inStrip(c));
const checkboxes = () => Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));

beforeEach(() => {
  apiGet.mockReset();
  apiPut.mockReset();
  apiPut.mockResolvedValue({});
  apiGet.mockImplementation(async (url) => {
    if (url === `/api/sessions/1/diff/${path}`) return DIFF;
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
    // The file is the selected one (decl `b`), which also makes it fetch its diff at once.
    selection: { path, decl: 'b', scroll: true, unfold: false, anchor: null, flash: false, nonce: 1 },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('FileDiffSection Viewed toggles do not scroll (Issue #759)', () => {
  it('the last unviewed declaration: the cursor goes to the file header, unscrolled', async () => {
    await mount(entry());
    // The only unchecked declaration checkbox is `a`'s (`b` is already Viewed).
    const box = unviewedRowBox();
    expect(box).toBeDefined();
    await act(async () => box?.click());
    expect(apiPut).toHaveBeenCalled();
    expect(sel()).toMatchObject({ path, decl: null, scroll: false });
  });

  // A guard: the old code (`focusUnit(path, key)` here too) passes this as well.
  it('a declaration that leaves the file open stays the cursor, unscrolled', async () => {
    await mount(entry({ decls: [summary('a'), summary('b')] }));
    const box = unviewedRowBox();
    await act(async () => box?.click());
    expect(sel().path).toBe(path);
    expect(sel().decl).toBe('a');
    expect(sel().scroll).toBe(false);
  });

  it('the file header checkbox: Viewed selects the header, unscrolled', async () => {
    await mount(entry({ decls: [summary('a'), summary('b')] }));
    const box = container.querySelector<HTMLInputElement>('label input[type="checkbox"]');
    expect(box).not.toBeNull();
    await act(async () => box?.click());
    expect(apiPut).toHaveBeenCalled();
    expect(sel()).toMatchObject({ path, decl: null, scroll: false });
  });

  it('the file header checkbox: un-Viewing selects the header, unscrolled', async () => {
    await mount(entry({ viewed: true, collapsed: true }));
    const box = container.querySelector<HTMLInputElement>('label input[type="checkbox"]');
    expect(box?.checked).toBe(true);
    await act(async () => box?.click());
    expect(apiPut).toHaveBeenCalled();
    expect(sel()).toMatchObject({ path, decl: null, scroll: false });
  });
});

// Setting Viewed from a STICKY control scrolls back to the folded row (Issue
// #1027, docs/design.md §7): the stuck file header, or the declaration strip.
describe('FileDiffSection Viewed from a sticky control scrolls back (Issue #1027)', () => {
  let rectSpy: ReturnType<typeof vi.spyOn> | null = null;
  afterEach(() => {
    rectSpy?.mockRestore();
    rectSpy = null;
  });
  // happy-dom has no layout: fake "this section's top is above the pane's top
  // with plenty left below" so the section's stuck check reports `stuck`.
  function stubStuck() {
    const paneEl = () => container.firstElementChild;
    rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const isPane = this === paneEl();
      return { x: 0, y: 0, left: 0, right: 800, width: 800, height: 600, top: isPane ? 0 : -100, bottom: isPane ? 600 : 5000, toJSON: () => ({}) };
    });
  }

  it('a stuck file header: Viewed selects the file, scrolled', async () => {
    stubStuck();
    await mount(entry({ decls: [summary('a'), summary('b')] }));
    expect(container.querySelector('[class*="stuck"]')).not.toBeNull();
    const box = container.querySelector<HTMLInputElement>('label input[type="checkbox"]');
    await act(async () => box?.click());
    expect(apiPut).toHaveBeenCalled();
    expect(sel()).toMatchObject({ path, decl: null, scroll: true });
  });

  it('the strip: a declaration that leaves the file open selects that declaration, scrolled', async () => {
    await mount(entry({ decls: [summary('a'), summary('b')] }));
    const box = unviewedStripBox();
    expect(box).toBeDefined();
    await act(async () => box?.click());
    expect(apiPut).toHaveBeenCalled();
    expect(sel()).toMatchObject({ path, decl: 'a', scroll: true });
  });

  it('the strip: the last changed declaration folds the file, selects the file, scrolled', async () => {
    await mount(entry());
    const box = unviewedStripBox();
    expect(box).toBeDefined();
    await act(async () => box?.click());
    expect(apiPut).toHaveBeenCalled();
    expect(sel()).toMatchObject({ path, decl: null, scroll: true });
  });

  it('the strip: un-Viewing stays unscrolled', async () => {
    // The strip's unit comes from the fetched diff: make `a` Viewed (but open) there.
    apiGet.mockImplementation(async (url) => {
      if (url === `/api/sessions/1/diff/${path}`) return { ...DIFF, decls: [unit('a', 0, 2, { viewed: true }), DIFF.decls![1]] };
      throw new Error(`unexpected ${url}`);
    });
    await mount(entry({ decls: [summary('a', { viewed: true }), summary('b')] }));
    const box = checkboxes().find((c) => c.checked && inStrip(c));
    expect(box).toBeDefined();
    await act(async () => box?.click());
    expect(apiPut).toHaveBeenCalled();
    expect(sel().scroll).toBe(false);
  });

  it('a stuck file header: un-Viewing stays unscrolled', async () => {
    stubStuck();
    await mount(entry({ viewed: true, collapsed: false }));
    expect(container.querySelector('[class*="stuck"]')).not.toBeNull();
    const box = container.querySelector<HTMLInputElement>('label input[type="checkbox"]');
    expect(box?.checked).toBe(true);
    await act(async () => box?.click());
    expect(apiPut).toHaveBeenCalled();
    expect(sel()).toMatchObject({ path, decl: null, scroll: false });
  });
});
