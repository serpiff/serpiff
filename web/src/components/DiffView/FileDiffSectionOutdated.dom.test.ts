// @vitest-environment happy-dom
//
// The file's trailing "Outdated" block (Issue #42, docs/design.md §16
// "outdated の公開済みスレッド"): closed by default, opens on demand, hidden
// with its header by `c`, and its threads aren't in the header's count.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileDiff, FileEntry, LineThread } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FileDiffSection } from './FileDiffSection';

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
        published_at: null,
        review_id: null,
        url: 'https://github.com/o/r/pull/1#discussion_r1',
        mine: false,
      },
    ],
    ...overrides,
  };
}

let THREADS: LineThread[] = [];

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

async function mount() {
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
                entry: ENTRY,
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

const head = () => container.querySelector('button[title="Show these threads"], button[title="Hide these threads"]');
const outdatedHead = () =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Outdated ·')) ?? null;

beforeEach(() => {
  THREADS = [thread('live'), thread('old', { outdated: true, line: null, original_line: 9 })];
  apiGet.mockReset();
  // Reads this test doesn't mock (suggestions, ...) just never settle.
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
});

describe('FileDiffSection Outdated block (#42)', () => {
  it('is closed by default: the header shows, the card does not', async () => {
    await mount();
    expect(head()).not.toBeNull();
    expect(outdatedHead()?.textContent).toContain('Outdated · 1');
    expect(outdatedHead()?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('was L9');
  });

  it('shows the card (with its "was L9" position) once opened', async () => {
    await mount();
    await act(async () => outdatedHead()?.click());
    expect(useAppStore.getState().outdatedOpen.get(PATH)).toBe(true);
    expect(container.textContent).toContain('was L9');
    expect(container.textContent).toContain('old remark');
  });

  it('is hidden with its header by `c` (hideComments)', async () => {
    useAppStore.setState({ hideComments: true, outdatedOpen: new Map([[PATH, true]]) });
    await mount();
    expect(outdatedHead()).toBeNull();
    expect(container.textContent).not.toContain('was L9');
  });

  it('keeps a thread with an open reply editor visible while the block is closed and `c` is on', async () => {
    useAppStore.setState({ hideComments: true });
    useAppStore.getState().openReplyDraft('old', PATH, 'right', 1);
    await mount();
    expect(container.querySelector('textarea')).not.toBeNull();
  });

  it('does not keep a thread visible for a reply started in the Conversation panel (#1019)', async () => {
    useAppStore.setState({ hideComments: true });
    useAppStore.getState().openReplyDraft('old', PATH, 'right', 1, 'conversation');
    await mount();
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('[data-thread-id="old"]')).toBeNull();
  });

  it('with the block closed, shows only the forced card, under the full-count header', async () => {
    THREADS.push(thread('older', { outdated: true, line: null, original_line: 7 }));
    useAppStore.getState().openReplyDraft('old', PATH, 'right', 1);
    await mount();
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(container.textContent).toContain('was L9');
    expect(container.textContent).not.toContain('was L7');
    expect(outdatedHead()?.textContent).toContain('Outdated · 2');
    expect(outdatedHead()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('does not count a published outdated thread in the header', async () => {
    await mount();
    const count = container.querySelector('[title$="in this file"], [title*="in this file"]');
    expect(count?.getAttribute('title')).toContain('1 threads in this file');
  });
});

describe('full actions on tail cards (#823)', () => {
  const buttonLabels = (card: Element) => [...card.querySelectorAll('button')].map((b) => b.textContent || b.getAttribute('title'));
  const card = (id: string) => container.querySelector(`[data-thread-id="${id}"]`) as HTMLElement | null;
  const replyButton = (c: Element) => [...c.querySelectorAll('button')].find((b) => b.textContent === 'Reply');
  const editButton = (c: Element) => c.querySelector('button[title="Edit"]') as HTMLButtonElement | null;
  /** The block a header label opens: header button's parent. */
  const block = (label: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(label))?.parentElement ?? null;
  const mine = (over: object = {}) => ({ ...thread('x').comments[0]!, mine: true, ...over });

  it('an Outdated block card offers Reply, Resolve and Edit/Delete on your own comment', async () => {
    THREADS = [thread('old', { outdated: true, line: null, original_line: 9, comments: [{ ...thread('x').comments[0]!, mine: true }] })];
    useAppStore.setState({ outdatedOpen: new Map([[PATH, true]]) });
    await mount();
    const labels = buttonLabels(card('old')!);
    expect(labels).toContain('Reply');
    expect(labels).toContain('Resolve');
    expect(labels).toContain('Edit');
    expect(labels).toContain('Delete (published)');
  });

  it('Reply on an Outdated block card opens the editor inside that card', async () => {
    useAppStore.setState({ outdatedOpen: new Map([[PATH, true]]) });
    await mount();
    await act(async () => replyButton(card('old')!)?.click());
    expect(card('old')!.querySelector('textarea')).not.toBeNull();
  });

  it('an Outside the diff card (outdated, with your pending reply) offers Reply, Resolve and Edit on the pending reply', async () => {
    const base = thread('x').comments[0]!;
    THREADS = [
      thread('mixed', {
        outdated: true,
        line: null,
        original_line: 9,
        comments: [base, { ...base, id: 'p1', pending: true, mine: true, body: 'my reply' }],
      }),
    ];
    await mount();
    const c = card('mixed')!;
    expect(c).not.toBeNull();
    expect(block('Outside the diff')?.contains(c)).toBe(true);
    expect(block('Outdated ·')).toBeNull();
    const labels = buttonLabels(c);
    expect(labels).toContain('Reply');
    expect(labels).toContain('Resolve');
    expect(labels).toContain('Edit');
    await act(async () => replyButton(c)?.click());
    expect(card('mixed')!.querySelector('textarea')).not.toBeNull();
  });

  it('Edit on your published comment in an Outdated card opens the editor inside that card', async () => {
    THREADS = [thread('old', { outdated: true, line: null, original_line: 9, comments: [mine()] })];
    useAppStore.setState({ outdatedOpen: new Map([[PATH, true]]) });
    await mount();
    await act(async () => editButton(card('old')!)?.click());
    expect(card('old')!.querySelector('textarea')).not.toBeNull();
  });

  it('Edit on your pending reply in an Outside the diff card opens the editor inside that card', async () => {
    THREADS = [
      thread('mixed', {
        outdated: true,
        line: null,
        original_line: 9,
        comments: [thread('x').comments[0]!, mine({ id: 'p1', pending: true, body: 'my reply' })],
      }),
    ];
    await mount();
    await act(async () => editButton(card('mixed')!)?.click());
    expect(block('Outside the diff')?.contains(card('mixed')!.querySelector('textarea'))).toBe(true);
  });

  it('keeps an Outdated card being edited visible after the block is closed', async () => {
    THREADS = [thread('old', { outdated: true, line: null, original_line: 9, comments: [mine()] })];
    useAppStore.setState({ outdatedOpen: new Map([[PATH, true]]) });
    await mount();
    await act(async () => editButton(card('old')!)?.click());
    await act(async () => outdatedHead()?.click());
    expect(outdatedHead()?.getAttribute('aria-expanded')).toBe('false');
    expect(card('old')!.querySelector('textarea')).not.toBeNull();
  });
});
