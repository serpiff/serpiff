// @vitest-environment happy-dom
//
// While the OS says offline the file diff and the rendered diff are still fetched (the app-wide `networkMode: 'always'`, §108), and fetched again once it
// says online (`refetchOnReconnect`), so a selected file's body leaves "Loading diff…" and a draft keeps exactly one editor
// (docs/design.md §2 "遅延取得", §16 "下書き", Issue #1616).

import { QueryClient, QueryClientProvider, QueryObserver, onlineManager } from '@tanstack/react-query';
import { Profiler, act, createElement } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fileDiffQueryOptions, keys, renderedDiffQueryOptions, sinceViewedQueryOptions } from '../../api/queries';
import { OFFLINE_TEST_DEFAULT_OPTIONS } from '../../api/queryDefaults';
import type { DiffRow, FileDiff, FileEntry, RenderedBlock, RenderedRow } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { fileDomId } from '../../lib/domId';
import { useAppStore } from '../../store';
import type { LineCommentDraft } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FooterSlotContext } from './footerSlotContext';
import { HeaderSlotContext } from './headerSlotContext';
import { DiffView } from './DiffView';
import { resetFocusCarry } from './useFocusOnOpen';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
class FakeEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

// No file is ever near the viewport: only a selected (or forced) one is real.
class FarIntersectionObserver {
  observe() {}
  disconnect() {}
  unobserve() {}
  takeRecords() {
    return [];
  }
}
class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const entryOf = (path: string, over: Partial<FileEntry> = {}): FileEntry => ({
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
  ...over,
});
const OTHER = entryOf('src/other.ts');
const rows: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
  { kind: 'added', left: null, right: { number: 2, text: 'b' } },
];
const diff: FileDiff = { rows, added: 1, removed: 0, binary: false, too_large: false, head_sha: 'h', decls: null, decls_unavailable: null };
const session = {
  id: 1,
  kind: { type: 'pull_request', number: 12 },
  repo_id: 1,
  head_label: 'o:b',
  pr_state: 'open',
  branch_pr: null,
  base_ref: 'origin/main',
  auto_update: true,
  polled_at: null,
  head_sha: 'h',
  merge_base_sha: 'm',
  github_sync: { enabled: true, state: 'clean', error: null },
  worktree_status: null,
};

let container: HTMLDivElement;
let headerSlot: HTMLDivElement;
let footerSlot: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          HeaderSlotContext.Provider,
          { value: headerSlot },
          createElement(
            FooterSlotContext.Provider,
            { value: footerSlot },
            createElement(
              SearchResultsContext.Provider,
              { value: EMPTY_SEARCH },
              createElement(
                SearchCurrentNavContext.Provider,
                { value: EMPTY_SEARCH_NAV },
                createElement(
                  DiffSourceProvider,
                  SOURCE,
                  createElement(Profiler, { id: 'diff', onRender: () => commitTextareas.push(textareas().length) }, createElement(DiffView, { sessionId: 1 })),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  });
  await settle();
}

// The positional child is the provider's children.
const SOURCE = { readOnly: false, commit: null, snapshot: null } as ComponentProps<typeof DiffSourceProvider>;
const draftOf = (over: Partial<LineCommentDraft>): LineCommentDraft => ({
  origin: 'diff',
  sessionId: 1,
  subject: 'line',
  path: OTHER.path,
  side: 'right',
  line: 2,
  text: 'typed',
  commentId: null,
  editThreadId: null,
  startLine: null,
  replyToThreadId: null,
  refreshedSinceOpened: false,
  mode: 'comment',
  openedNonce: 1,
  ...over,
});
const sectionOf = (path: string) => container.querySelector(`#${CSS.escape(fileDomId(path))}`);

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', FarIntersectionObserver);
  vi.stubGlobal('ResizeObserver', QuietResizeObserver);
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return session;
    if (url === '/api/sessions/1/files') return [OTHER];
    if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: OFFLINE_TEST_DEFAULT_OPTIONS });
  qc.setQueryData(keys.session(1), session);
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.files(1), [OTHER]);
  qc.setQueryData(keys.fileDiff(1, OTHER.path), diff);
  useAppStore.setState({
    selectedSessionId: 1,
    hideViewed: false,
    hideComments: false,
    commentDraft: null,
    cardTabs: {},
    landedNonce: null,
    selection: { path: OTHER.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
  });
  container = document.createElement('div');
  headerSlot = document.createElement('div');
  footerSlot = document.createElement('div');
  document.body.append(container, headerSlot, footerSlot);
  root = createRoot(container);
});

afterEach(() => {
  resetFocusCarry();
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  headerSlot.remove();
  footerSlot.remove();
  useAppStore.setState({ hideViewed: false, commentDraft: null });
});

const CAND = entryOf('src/cand.ts');
const MD = entryOf('doc.md');

// Every file-diff / rendered request waits until the test answers it.
// The number of editors in the DOM at each React commit (`Profiler.onRender` runs after the commit's DOM changes, before its passive
// effects), so a step that draws none or two for one commit is seen even if the next commit fixes it.
let commitTextareas: number[] = [];
let diffCalls: { url: string; resolve: (r: unknown) => void }[] = [];
const renderedBlock = (html: string): RenderedBlock => ({
  type: 'html',
  html: `<p data-sourcepos="1:1-1:9">${html}</p>`,
  start_line: 1,
  end_line: 1,
  units: [{ start_line: 1, end_line: 1 }],
});
const renderedResponse = { rows: [{ base: renderedBlock('old words'), head: renderedBlock('new words'), status: 'modified', added: 1, removed: 1 }] satisfies RenderedRow[] };
const answerOf = (url: string): unknown => (url.includes('/rendered/') ? renderedResponse : diffWithText);
const diffWithText: FileDiff = { ...diff, rows: [rows[0]!, { kind: 'added', left: null, right: { number: 2, text: 'body-line-text' } }] };
const release = async () => {
  await act(async () => {
    for (const c of diffCalls.splice(0)) c.resolve(answerOf(c.url));
  });
  await settle();
};
const setFiles = (files: FileEntry[]) => {
  qc.setQueryData(keys.files(1), files);
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return session;
    if (url === '/api/sessions/1/files') return files;
    if (url.includes('/diff/') || url.includes('/rendered/')) return new Promise((resolve) => diffCalls.push({ url, resolve }));
    if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
    throw new Error(`unexpected ${url}`);
  });
};
const textareas = () => [...container.querySelectorAll('textarea')] as HTMLTextAreaElement[];
const select = (path: string) =>
  useAppStore.setState({ selection: { path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 } });

beforeEach(() => {
  diffCalls = [];
  commitTextareas = [];
  setFiles([CAND, MD, OTHER]);
});
afterEach(() => {
  useAppStore.setState({ diffLayout: 'split', rendered: false });
  diffCalls = [];
});

describe('while the OS says offline', () => {
  afterEach(() => {
    // Unmount first: going back online with the tree mounted would refetch outside the test.
    // `finally`: a throwing unmount must not leave the next tests offline.
    try {
      act(() => root.unmount());
    } finally {
      onlineManager.setOnline(true);
    }
  });

  for (const layout of ['split', 'unified'] as const) {
    it(`${layout}: a file with no cached diff is fetched, "Loading diff" until the answer, then its rows`, async () => {
      onlineManager.setOnline(false);
      select(CAND.path);
      useAppStore.setState({ diffLayout: layout });
      await mount();
      expect(diffCalls.some((c) => c.url.includes('/diff/src/cand.ts'))).toBe(true);
      expect(container.textContent).toContain('Loading diff');
      expect(container.textContent).not.toContain('body-line-text');
      await release();
      expect(container.textContent).not.toContain('Loading diff');
      expect(container.textContent).toContain('body-line-text');
    });

    it(`${layout}: a line draft on that file has exactly one editor at every step, in its row after the answer`, async () => {
      onlineManager.setOnline(false);
      select(CAND.path);
      useAppStore.setState({ diffLayout: layout, commentDraft: draftOf({ path: CAND.path, line: 2 }) });
      await mount();
      expect(container.textContent).toContain('Loading diff');
      expect(textareas()).toHaveLength(1);
      expect(container.textContent).toContain('This line is folded');
      // Every commit while waiting drew the one editor, except the first: it is before the file list is read, so there is no editor yet.
      const waiting = commitTextareas.slice(1);
      expect(waiting.length).toBeGreaterThan(0);
      expect(waiting.every((n) => n === 1)).toBe(true);
      textareas()[0]!.focus();
      textareas()[0]!.setSelectionRange(2, 2);
      await release();
      expect(textareas()).toHaveLength(1);
      // No commit after the answer drew two. One commit between the diff's arrival and SplitDiff's first rows draws none (the same
      // gap exists online); the next commit follows in the same synchronous flow, so the focus and the caret are kept.
      expect(document.activeElement).toBe(textareas()[0]);
      expect(textareas()[0]!.selectionStart).toBe(2);
      expect(commitTextareas.every((n) => n <= 1)).toBe(true);
      expect(container.textContent).toContain('body-line-text');
      expect(sectionOf(CAND.path)?.contains(textareas()[0]!)).toBe(true);
      // In the row, not the folded form drawn while the rows are not read.
      expect(container.textContent).not.toContain('This line is folded');
    });
  }

  it('a rendered Markdown file fetches its rendered diff and shows the blocks', async () => {
    onlineManager.setOnline(false);
    select(MD.path);
    useAppStore.setState({ rendered: true });
    await mount();
    expect(diffCalls.some((c) => c.url.includes('/rendered/doc.md'))).toBe(true);
    expect(container.textContent).toContain('Loading diff');
    await release();
    expect(container.textContent).not.toContain('Loading diff');
    expect(container.textContent).toContain('new words');
  });
});

describe('going back online refetches what failed offline', () => {
  const observe = async (options: ReturnType<typeof fileDiffQueryOptions> | ReturnType<typeof renderedDiffQueryOptions> | ReturnType<typeof sinceViewedQueryOptions>) => {
    const client = new QueryClient({ defaultOptions: OFFLINE_TEST_DEFAULT_OPTIONS });
    client.mount(); // wires onlineManager to the cache (QueryClientProvider does it in the app)
    let calls = 0;
    const observer = new QueryObserver(client, {
      ...options,
      queryFn: async () => {
        calls += 1;
        if (calls === 1) throw new Error('boom');
        return diffWithText as never;
      },
    });
    const unsubscribe = observer.subscribe(() => {});
    return { client, observer, unsubscribe, calls: () => calls };
  };
  const cases = [
    ['file diff of the session', () => fileDiffQueryOptions(1, 'a.ts')],
    ['file diff of a commit', () => fileDiffQueryOptions(1, 'a.ts', 'c1')],
    ['rendered diff', () => renderedDiffQueryOptions(1, 'a.md', null, false)],
    ['since-viewed diff', () => sinceViewedQueryOptions(1, 'a.ts')],
  ] as const;
  for (const [name, make] of cases) {
    it(`${name}: a failure while offline is fetched again on reconnect`, async () => {
      let h: Awaited<ReturnType<typeof observe>> | undefined;
      try {
        onlineManager.setOnline(false);
        h = await observe(make());
        const { observer, calls } = h;
        await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
        expect(calls()).toBe(1);
        onlineManager.setOnline(true);
        await vi.waitFor(() => expect(calls()).toBe(2));
        await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
      } finally {
        h?.unsubscribe();
        h?.client.unmount();
        onlineManager.setOnline(true);
      }
    });
  }
});
