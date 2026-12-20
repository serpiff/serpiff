// @vitest-environment happy-dom
//
// The "File comments" section under the file header (Issue #801, docs/design.md
// §16 "ファイル単位のコメント"): the file's own threads, an outdated one marked in
// place, the "Comment on this file" button, hidden by `c` and by a collapsed file.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileDiff, FileEntry, FileThread, LineThread } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FileDiffSection } from './FileDiffSection';

const stopAlign = vi.fn();
const alignUnderHeader = vi.fn<(...args: unknown[]) => () => void>(() => stopAlign);
vi.mock('../../lib/scrollAlign', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/scrollAlign')>()),
  alignUnderHeader: (...args: unknown[]) => alignUnderHeader(...args),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  // `getThreads` calls the module's own `apiGet`, which the override above doesn't reach.
  getThreads: () => apiGet('/threads'),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'a.go';
const HEAD = 'h1';
const ENTRY: FileEntry = {
  path: PATH,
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
  image: null,
};

const DIFF: FileDiff = {
  rows: [{ left: { number: 1, text: 'x' }, right: { number: 1, text: 'x' }, kind: 'context' }],
  added: 0,
  removed: 0,
  binary: false,
  too_large: false,
  head_sha: HEAD,
  decls: null,
  decls_unavailable: null,
  image: null,
};

function thread(id: string, overrides: Partial<LineThread> = {}): LineThread {
  return {
    id,
    path: PATH,
    subject: 'line',
    side: 'right',
    line: 1,
    start_line: null,
    original_line: 1,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [
      {
        id: `${id}-c`,
        author: { login: 'mika', avatar_url: '', bot: false },
        created_at: '2026-10-01T00:00:00Z',
        body: 'old remark',
        body_rendered: { segments: [{ type: 'html', html: '<p>old remark</p>' }] },
        pending: false,
        published_at: '2026-10-01T00:00:00Z',
        review_id: null,
        url: 'https://github.com/o/r/pull/1#discussion_r1',
        mine: false,
      },
    ],
    ...overrides,
  };
}

function fileThread(id: string, overrides: Partial<FileThread> = {}): FileThread {
  return {
    id,
    path: PATH,
    subject: 'file',
    side: null,
    line: null,
    start_line: null,
    original_line: null,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [
      {
        id: `${id}-c`,
        author: { login: 'mika', avatar_url: '', bot: false },
        created_at: '2026-10-01T00:00:00Z',
        body: 'about the whole file',
        body_rendered: { segments: [{ type: 'html', html: '<p>about the whole file</p>' }] },
        pending: false,
        published_at: '2026-10-01T00:00:00Z',
        review_id: null,
        url: 'https://github.com/o/r/pull/1#discussion_r1',
        mine: false,
      },
    ],
    ...overrides,
  };
}

let THREADS: (LineThread | FileThread)[] = [];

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

async function mount(entry: FileEntry = ENTRY) {
  const scrollElRef = createRef<HTMLDivElement>();
  (scrollElRef as { current: HTMLDivElement | null }).current = container; // the scroll pane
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
              createElement(FileDiffSection, {
                sessionId: 1,
                entry,
                scrollElRef,
                contentRef,
                isPullRequest: true,
                commentsHeld: false,
                sessionHeadSha: HEAD,
                repo: null,
                baseSha: 'm',
              }),
            ),
          ),
        ),
      ),
    );
  });
  await settle();
}

const block = () => container.querySelector('[data-file-comments]');
const commentButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Comment on this file"]');

beforeEach(() => {
  THREADS = [thread('live'), fileThread('f1')];
  apiGet.mockReset();
  alignUnderHeader.mockClear();
  stopAlign.mockClear();
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  apiGet.mockImplementation(async (url) => {
    if (url.includes('/diff/')) return DIFF;
    if (url === '/threads') return { head_sha: HEAD, threads: THREADS };
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useAppStore.setState({
    outdatedOpen: new Map(),
    threadFolds: new Map(),
    hideComments: false,
    rendered: false,
    commentDraft: null,
    selection: { path: PATH, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('FileDiffSection File comments (#801)', () => {
  it('lists the file threads right under the header, labelled File', async () => {
    await mount();
    expect(block()?.textContent).toContain('File comments · 1');
    expect(block()?.textContent).toContain('about the whole file');
    expect(block()?.textContent).toContain('File');
    // Right under the header (the section's first child), before anything of the diff.
    const section = container.firstElementChild!;
    expect(section.children[1]).toBe(block());
  });

  it('keeps an outdated file thread in the section, marked Outdated, out of the Outdated block', async () => {
    THREADS = [fileThread('f1', { outdated: true })];
    await mount();
    expect(block()?.textContent).toContain('Outdated');
    expect(block()?.textContent).toContain('about the whole file');
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('Outdated ·'))).toBe(false);
  });

  it('adds the file threads to the header count', async () => {
    await mount();
    const count = container.querySelector('[title*="in this file"]');
    expect(count?.getAttribute('title')).toContain('2 threads in this file');
  });

  it('is not shown for a collapsed file', async () => {
    await mount({ ...ENTRY, collapsed: true });
    expect(block()).toBeNull();
  });

  it('is hidden by `c`, except a thread with an open reply editor', async () => {
    useAppStore.setState({ hideComments: true });
    await mount();
    expect(block()).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(container);
    useAppStore.getState().openFileReplyDraft('f1', PATH);
    await mount();
    expect(block()).not.toBeNull();
    expect(container.querySelector('textarea')).not.toBeNull();
  });

  it('the "Comment on this file" button opens a file draft with an editor at the end, with no Question tab or suggest button', async () => {
    THREADS = [];
    await mount();
    expect(block()).toBeNull();
    await act(async () => commentButton()?.click());
    const draft = useAppStore.getState().commentDraft;
    expect(draft?.subject).toBe('file');
    expect(draft?.path).toBe(PATH);
    expect(block()?.querySelector('textarea')).not.toBeNull();
    expect(block()?.textContent).toContain('File');
    expect(container.querySelector('button[role="tab"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Suggest change"]')).toBeNull();
  });

  it('shows a new file draft after the file threads', async () => {
    await mount();
    await act(async () => commentButton()?.click());
    const b = block()!;
    expect(b.querySelector('[data-thread-id="f1"]')).not.toBeNull();
    const textarea = b.querySelector('textarea')!;
    expect(b.querySelector('[data-thread-id="f1"]')!.compareDocumentPosition(textarea) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });

  it('is shown for a too-large file whose diff is not shown', async () => {
    await mount({ ...ENTRY, too_large: true });
    expect(container.textContent).toContain('File too large to display');
    expect(block()?.textContent).toContain('about the whole file');
    expect(container.firstElementChild!.children[1]).toBe(block());
  });

  it('is shown in the rendered Markdown view', async () => {
    useAppStore.setState({ rendered: true });
    THREADS = [fileThread('f1', { path: 'a.md' })];
    await mount({ ...ENTRY, path: 'a.md' });
    expect(block()?.textContent).toContain('about the whole file');
  });

  it('opens a collapsed file when the button is pressed', async () => {
    await mount({ ...ENTRY, collapsed: true });
    expect(commentButton()).not.toBeNull();
    const patches: unknown[] = [];
    apiGet.mockImplementation(async (url) => {
      patches.push(url);
      throw new Error('stub');
    });
    const put = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', put);
    await act(async () => commentButton()?.click());
    expect(put).toHaveBeenCalled();
    // The draft's editor is drawn in the folded file at once (#1585) and may read first: look for the un-fold among the calls.
    expect(put.mock.calls.some((c) => JSON.stringify(c).includes('\\"collapsed\\":false'))).toBe(true);
    expect(useAppStore.getState().commentDraft?.subject).toBe('file');
  });

  it('keeps a NEW file draft\'s editor while `c` hides the comments, under a plain "File comments" head', async () => {
    useAppStore.setState({ hideComments: true });
    useAppStore.getState().openFileCommentDraft(PATH);
    await mount();
    expect(block()?.querySelector('textarea')).not.toBeNull();
    expect(block()?.querySelector('[data-thread-id]')).toBeNull();
    expect(block()?.textContent).toContain('File comments');
    expect(block()?.textContent).not.toContain('File comments ·');
  });

  it('counts only the shown cards in the head while `c` hides the others', async () => {
    THREADS = [fileThread('f1'), fileThread('f2')];
    useAppStore.setState({ hideComments: true });
    useAppStore.getState().openFileReplyDraft('f2', PATH);
    await mount();
    expect(block()?.textContent).toContain('File comments · 1');
  });

  it('scrolls the new editor under the header when the button is pressed, and not when it is already in view', async () => {
    THREADS = [];
    await mount();
    const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    let draftRect = rect(5000, 5100);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-file-draft') ? draftRect : rect(0, 800);
    });
    const scrollPane = () => {
      const call = alignUnderHeader.mock.calls.at(-1)!;
      return (call[1] as () => HTMLElement | null)();
    };
    await act(async () => commentButton()?.click());
    expect(alignUnderHeader).toHaveBeenCalledTimes(1);
    expect(scrollPane()?.hasAttribute('data-file-draft')).toBe(true);
    expect(stopAlign).not.toHaveBeenCalled();

    // Already in view: the getter yields nothing to align.
    useAppStore.setState({ commentDraft: null });
    draftRect = rect(100, 200);
    await act(async () => commentButton()?.click());
    expect(alignUnderHeader).toHaveBeenCalledTimes(2);
    stopAlign.mockClear(); // (the second request stopped the first watch)
    expect(scrollPane()).toBeNull();
    expect(stopAlign).toHaveBeenCalled(); // nothing to align: the watch is stopped
  });

  it('has no button where comments cannot be written', async () => {
    const entry = ENTRY;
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
                createElement(FileDiffSection, {
                  sessionId: 1,
                  entry,
                  scrollElRef,
                  contentRef,
                  isPullRequest: true,
                  commentsHeld: true,
                  sessionHeadSha: HEAD,
                  repo: null,
                  baseSha: 'm',
                }),
              ),
            ),
          ),
        ),
      );
    });
    await settle();
    expect(commentButton()).toBeNull();
  });
});
