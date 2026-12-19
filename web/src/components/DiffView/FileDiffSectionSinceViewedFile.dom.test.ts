// @vitest-environment happy-dom
//
// What `FileDiffSection` fetches for a file without declaration units flagged `since_viewed` (Issue #1510,
// docs/design.md §6 「宣言単位を持たないファイルの前回 Viewed 時点との差分」「取得」): the since-viewed read goes with
// the diff under the same conditions as a declaration's (not the forced diff, unfolded), the diff
// waits for it on the first load, and the body then shows the heading.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { FileDiff, FileEntry, SinceViewedResponse } from '../../api/types';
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

const HEAD = 'h1';
const path = 'cfg/app.yaml';
const entry = (over: Partial<FileEntry> = {}): FileEntry => ({
  path,
  kind: { type: 'modified' },
  added: 2,
  removed: 1,
  viewed: false,
  collapsed: false,
  changed_since_viewed: true,
  since_viewed: true,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
  decls: null,
  ...over,
});

const DIFF: FileDiff = {
  rows: DIFF_ROWS,
  added: 2,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: HEAD,
  decls: null,
  decls_unavailable: null,
};
const SINCE: SinceViewedResponse = {
  head_sha: HEAD,
  decls: [],
  file: { rows: DIFF_ROWS.map((r) => ({ ...r, kind: 'context' as const, left: r.right ?? r.left, right: r.right ?? r.left })), base_changed_lines: 0 },
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let sinceViewed: () => Promise<unknown>;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(e: FileEntry = entry()) {
  qc.setQueryData(keys.threads(1), { head_sha: HEAD, threads: [] });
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
                  questionsAllowed: false,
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

const sinceCalls = () => apiGet.mock.calls.map((c) => c[0]).filter((u) => u.includes('/since-viewed/'));
const heading = () => container.querySelector('[data-row-kind="since-viewed-header"]');
const pill = () => [...container.querySelectorAll('button')].find((b) => /^from (viewed|base)$/.test(b.textContent ?? ''));

beforeEach(() => {
  sinceViewed = async () => SINCE;
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.includes('/since-viewed/')) return sinceViewed();
    if (url.includes(`/diff/${path}`)) return DIFF;
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  useAppStore.setState({
    forceShown: {},
    commentDraft: null,
    sinceViewedVsBase: new Set(),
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

describe('FileDiffSection fetches the since-viewed diff of a file without declaration units (#1510)', () => {
  it('fetches it for a since_viewed file and shows the heading and the pill', async () => {
    await mount();
    expect(sinceCalls()).toEqual([`/api/sessions/1/since-viewed/${path}`]);
    expect(heading()).not.toBeNull();
    expect(pill()?.textContent).toBe('from viewed');
  });

  it('waits for it on the first load: no diff, not even the base one, until it lands', async () => {
    let release: (v: unknown) => void = () => {};
    sinceViewed = () => new Promise((r) => (release = r));
    await mount();
    expect(container.textContent).toContain('Loading diff');
    expect(container.querySelectorAll('[data-row]').length).toBe(0);
    await act(async () => release(SINCE));
    await settle();
    expect(heading()).not.toBeNull();
  });

  it('does not fetch it for a file that is not since_viewed', async () => {
    await mount(entry({ since_viewed: false }));
    expect(sinceCalls()).toEqual([]);
    expect(heading()).toBeNull();
    expect(pill()).toBeUndefined();
  });

  it('does not fetch it for the forced diff of a too large file', async () => {
    useAppStore.setState({ forceShown: { [path]: HEAD } });
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/since-viewed/')) return sinceViewed();
      if (url.includes('force=true')) return DIFF;
      throw new Error(`unexpected ${url}`);
    });
    await mount(entry({ too_large: true }));
    expect(sinceCalls()).toEqual([]);
    expect(heading()).toBeNull();
  });

  it('does not fetch it, and shows no pill, while the file is folded', async () => {
    useAppStore.setState({ selection: { path: 'other', decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 } });
    await mount(entry({ collapsed: true }));
    expect(sinceCalls()).toEqual([]);
    expect(pill()).toBeUndefined();
  });
});
