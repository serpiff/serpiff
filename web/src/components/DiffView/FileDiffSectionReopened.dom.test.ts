// @vitest-environment happy-dom
//
// A file reopened with a cached diff that a push has since invalidated is
// refetched once it comes near the viewport (Issue #876, docs/design.md §2
// "遅延取得"): the observed element wraps the whole body (the "Loading diff…"
// placeholder or the diff), because a cached diff never renders the placeholder.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { FileDiff, FileEntry } from '../../api/types';
import { DIFF_ROWS, EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FileDiffSection } from './FileDiffSection';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

// A controllable IntersectionObserver: `intersect()` reports every live observer's target as near.
type Live = { cb: IntersectionObserverCallback; target: Element; ob: IntersectionObserver };
let live: Live[] = [];
class FakeIntersectionObserver {
  private cb: IntersectionObserverCallback;
  private latch: boolean;
  constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
    this.cb = cb;
    // Only the fetch latch (400px): the dormancy observer (#1075) is not what this file is about.
    this.latch = opts?.rootMargin === '400px 0px';
  }
  observe(target: Element) {
    if (!this.latch) return;
    live.push({ cb: this.cb, target, ob: this as unknown as IntersectionObserver });
  }
  disconnect() {
    live = live.filter((l) => l.ob !== (this as unknown as IntersectionObserver));
  }
  unobserve() {}
  takeRecords() {
    return [];
  }
}
async function intersect() {
  await act(async () => {
    for (const l of [...live]) l.cb([{ isIntersecting: true, target: l.target } as IntersectionObserverEntry], l.ob);
  });
}

const path = 'src/a.ts';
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
  ...over,
});
const diff = (head: string): FileDiff => ({
  rows: DIFF_ROWS,
  added: 2,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: head,
  decls: null,
  decls_unavailable: null,
});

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

async function mount(e: FileEntry, head: string) {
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
                  sessionHeadSha: head,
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

const diffCalls = () => apiGet.mock.calls.map((c) => c[0]).filter((u) => u.includes('/diff/'));

beforeEach(() => {
  live = [];
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.includes('/diff/')) return diff('h2');
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.threads(1), { head_sha: 'h2', threads: [] });
  useAppStore.setState({
    commentDraft: null,
    // Not the file under test: only the viewport can enable its fetch.
    selection: { path: 'other.ts', decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('FileDiffSection reopened with a cached diff (#876)', () => {
  it('refetches an invalidated cache once near the viewport, not before', async () => {
    qc.setQueryData(keys.fileDiff(1, path), diff('h1'));
    await qc.invalidateQueries({ queryKey: keys.session(1) }); // what the head reconcile does
    // Collapsed by Viewed, then opened again by the push (changed).
    await mount(entry({ collapsed: true }), 'h2');
    await mount(entry({ collapsed: false }), 'h2');
    expect(diffCalls()).toEqual([]);
    // What is observed spans the whole body: here, the cached diff's rows.
    expect(live).toHaveLength(1);
    expect(live[0].target.querySelector('[data-row]')).not.toBeNull();
    await intersect();
    await settle();
    expect(diffCalls()).toEqual([`/api/sessions/1/diff/${path}`]);
    expect((qc.getQueryData(keys.fileDiff(1, path)) as FileDiff).head_sha).toBe('h2');
  });

  it('fetches nothing when the cache is still fresh', async () => {
    qc.setQueryData(keys.fileDiff(1, path), diff('h2'));
    await mount(entry({ collapsed: true }), 'h2');
    await mount(entry({ collapsed: false }), 'h2');
    await intersect();
    await settle();
    expect(diffCalls()).toEqual([]);
    expect(container.querySelectorAll('[data-row]').length).toBe(DIFF_ROWS.length);
  });

  it('still observes with no cache: the placeholder gives way to the diff once near', async () => {
    await mount(entry(), 'h2');
    expect(diffCalls()).toEqual([]);
    expect(container.textContent).toContain('Loading diff');
    // ...and here, the placeholder.
    expect(live).toHaveLength(1);
    expect(live[0].target.textContent).toContain('Loading diff');
    await intersect();
    await settle();
    expect(diffCalls()).toHaveLength(1);
    expect(container.querySelectorAll('[data-row]').length).toBe(DIFF_ROWS.length);
  });
});
