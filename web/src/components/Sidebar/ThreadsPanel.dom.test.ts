// @vitest-environment happy-dom
//
// The sidebar's Threads panel (Issue #807, docs/design.md §16 "Threads 区画と New の印"): the
// New / Unresolved / All filter and its counts and default, the diff's file then line order, an
// item's label, marks and preview, the empty notes, and a click that jumps. Same raw `createRoot`
// setup as `QuestionsPanel.dom.test.ts`; the jump itself has its own test (`useJumpToThread`).

import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { OFFLINE_TEST_DEFAULT_OPTIONS } from '../../api/queryDefaults';
import { keys } from '../../api/queries';
import type { FileThread, LineThread, Thread, ThreadComment, ThreadsInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { useThreadsPanelCards } from '../../lib/threadsPanelCards';
import { ThreadsPanel } from './ThreadsPanel';

const jumpToThread = vi.fn<(t: Thread, boundary: string | null) => Promise<void>>();
vi.mock('../../lib/useJumpToThread', () => ({ useJumpToThread: () => jumpToThread }));
vi.mock('../Search/searchContextValue', () => ({
  useSearchContext: () => ({ open: false, commentMatchesFor: () => [] }),
}));
vi.mock('../Avatar/Avatar', () => ({ Avatar: () => null }));
vi.mock('../DiffView/CommentEditor', () => ({ CommentEditor: () => createElement('div', { 'data-editor': '' }) }));
vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getThreads = vi.fn<(id: number) => Promise<ThreadsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getThreads: (id: number) => getThreads(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);
const BOUNDARY = '2026-10-10T12:00:00Z';
const NEW_AT = '2026-10-10T13:00:00Z';
const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: HEAD, merge_base_sha: 'b'.repeat(40) };
// The server lists paths in byte order; the diff shows the tree's order: src/deep/c.go, src/b.go, z.go.
const FILES = [{ path: 'src/b.go' }, { path: 'src/deep/c.go' }, { path: 'z.go' }];

function comment(id: string, over: Partial<ThreadComment> = {}): ThreadComment {
  return {
    id,
    author: { login: 'mika', avatar_url: '', bot: false },
    created_at: '2026-10-10T11:00:00Z',
    body: `Comment ${id}\nsecond line`,
    body_rendered: { segments: [] },
    pending: false,
    published_at: '2026-10-10T11:00:01Z',
    review_id: null,
    url: 'https://github.com/o/r/pull/1#discussion_r1',
    mine: false,
    ...over,
  };
}

let nextId = 1;
function thread(over: Partial<LineThread> = {}): LineThread {
  const id = `T${nextId++}`;
  return {
    id,
    path: 'src/b.go',
    subject: 'line',
    side: 'right',
    line: 12,
    start_line: null,
    original_line: 12,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [comment(`${id}-1`)],
    ...over,
  };
}
function fileThread(id: string, over: Partial<FileThread> = {}): FileThread {
  return {
    id,
    path: 'src/b.go',
    subject: 'file',
    side: null,
    line: null,
    start_line: null,
    original_line: null,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [comment(`${id}-1`)],
    ...over,
  };
}
const newComment = (id: string) => comment(id, { created_at: NEW_AT, published_at: NEW_AT });

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function routeApi(threads: Thread[], lastReviewAt: string | null = BOUNDARY) {
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/sessions/7/files') return FILES;
    throw new Error(`unexpected ${path}`);
  });
  getThreads.mockResolvedValue({ head_sha: HEAD, last_review_at: lastReviewAt, threads, poll_interval_secs: 0 });
}

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ThreadsPanel, { sessionId: 7 })));
  });
  await settle();
}

const items = () => [...container.querySelectorAll<HTMLButtonElement>('li > button')];
const filters = () => [...container.querySelectorAll<HTMLButtonElement>('[role="group"] button')];
const pressed = () => filters().find((b) => b.getAttribute('aria-pressed') === 'true')?.textContent;

beforeEach(() => {
  nextId = 1;
  jumpToThread.mockReset();
  jumpToThread.mockResolvedValue(undefined);
  apiGet.mockReset();
  getThreads.mockReset();
  useAppStore.setState({ threadsFilter: null, lastThreadId: null, threadsPanelOpen: new Set(), threadItemFocus: null, threadFolds: new Map(), commentDraft: null });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
});

describe('ThreadsPanel', () => {
  it('keeps the list and adds one line when a re-read fails after the list was read', async () => {
    routeApi([thread(), thread({ resolved: true })], null);
    await mount();
    expect(items()).toHaveLength(1);
    getThreads.mockRejectedValue(new ApiError(500, 'GitHub is unreachable'));
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.threads(7) });
    });
    await settle();
    expect(items()).toHaveLength(1);
    expect(filters().map((b) => b.textContent)).toEqual(['New 0', 'Unresolved 1', 'All 2']);
    expect(container.textContent).toContain('Failed to refresh threads: GitHub is unreachable');
  });

  it('counts the three filters and defaults to New when a review was submitted', async () => {
    routeApi([thread({ comments: [comment('a'), newComment('b')] }), thread(), thread({ resolved: true })]);
    await mount();
    expect(filters().map((b) => b.textContent)).toEqual(['New 1', 'Unresolved 2', 'All 3']);
    expect(pressed()).toBe('New 1');
    expect(items()).toHaveLength(1);
  });

  it('defaults to Unresolved without a boundary, and shows no New', async () => {
    routeApi([thread({ comments: [newComment('b')] }), thread({ resolved: true })], null);
    await mount();
    expect(filters().map((b) => b.textContent)).toEqual(['New 0', 'Unresolved 1', 'All 2']);
    expect(pressed()).toBe('Unresolved 1');
    expect(container.textContent).not.toContain('New 1');
  });

  it('keeps the chosen filter in the store', async () => {
    routeApi([thread({ comments: [newComment('b')] }), thread({ resolved: true })]);
    await mount();
    await act(async () => {
      filters()[2]!.click();
    });
    expect(pressed()).toBe('All 2');
    expect(items()).toHaveLength(2);
    expect(useAppStore.getState().threadsFilter).toBe('all');
  });

  it('lists in the diff file order then line, with label, marks and the last comment', async () => {
    routeApi([
      thread({ path: 'z.go', line: 30, comments: [newComment('z')] }),
      thread({ path: 'src/deep/c.go', side: 'left', line: 5, resolved: true, comments: [comment('c1'), newComment('c2'), newComment('c3')] }),
      thread({ path: 'src/b.go', line: 8, comments: [comment('b2'), newComment('b8')] }),
      thread({ path: 'src/b.go', line: null, original_line: 4, outdated: true, comments: [newComment('b4'), comment('p', { pending: true, mine: true, published_at: null })] }),
    ]);
    await mount();
    const text = items().map((b) => b.textContent);
    expect(text[0]).toMatch(/^c\.go:L5New 2Resolvedmika: "Comment c3"/);
    expect(text[1]).toMatch(/^b\.go:4New 1OutdatedPendingmika: "Comment p"/);
    expect(text[2]).toMatch(/^b\.go:8New 1mika: "Comment b8"/);
    expect(text[3]).toMatch(/^z\.go:30New 1mika: "Comment z"/);
    expect(items()[2]!.title).toBe('Go to src/b.go:8');
    expect(items()[1]!.title).toBe('Go to src/b.go:4');
    // The marks are outline Badges: New is accent, Outdated faint, Pending changed.
    const tones = [...items()[1]!.querySelectorAll<HTMLElement>('[data-tone]')].map((e) => [e.textContent, e.dataset.tone]);
    expect(tones).toEqual([['New 1', 'accent'], ['Outdated', 'faint'], ['Pending', 'changed']]);
  });

  it('lists a file-level thread first in its file, as the file name with a File mark', async () => {
    routeApi([
      thread({ path: 'src/b.go', line: 8, comments: [newComment('b8')] }),
      fileThread('F1', { path: 'src/b.go', outdated: true, comments: [newComment('f1')] }),
    ]);
    await mount();
    const text = items().map((b) => b.textContent);
    expect(text[0]).toMatch(/^b\.goFileNew 1Outdatedmika: "Comment f1"/);
    expect(text[1]).toMatch(/^b\.go:8New 1/);
    expect(items()[0]!.title).toBe('Go to src/b.go');
    expect(filters().map((b) => b.textContent)).toEqual(['New 2', 'Unresolved 2', 'All 2']);
    await act(async () => {
      items()[0]!.click();
    });
    expect(jumpToThread.mock.calls[0]![0].id).toBe('F1');
  });

  it('jumps with the boundary when an item is chosen', async () => {
    routeApi([thread({ comments: [newComment('b')] })]);
    await mount();
    await act(async () => {
      items()[0]!.click();
    });
    expect(jumpToThread).toHaveBeenCalledTimes(1);
    expect(jumpToThread.mock.calls[0]![0].id).toBe('T1');
    expect(jumpToThread.mock.calls[0]![1]).toBe(BOUNDARY);
  });

  it('says why a filter is empty', async () => {
    routeApi([thread()]);
    await mount();
    expect(container.textContent).toMatch(/No new replies since your last review \(.+\)/);
    await act(async () => {
      filters()[1]!.click();
    });
    expect(items()).toHaveLength(1);
  });

  it('says so with no review submitted, and for empty Unresolved and All', async () => {
    routeApi([thread({ resolved: true })], null);
    await mount();
    expect(container.textContent).toContain('No unresolved threads');
    await act(async () => {
      filters()[0]!.click();
    });
    expect(container.textContent).toContain('No review submitted yet');
    routeApi([]);
    useAppStore.setState({ threadsFilter: 'all' });
    await act(async () => {
      await qc.invalidateQueries();
    });
    await settle();
    expect(container.textContent).toContain('No threads');
  });

  describe('a thread on a path missing from the diff (Issue #818)', () => {
    const gone = (over: Partial<LineThread> = {}) =>
      thread({ path: 'gone/old.go', outdated: true, line: null, original_line: 9, comments: [newComment('g')], ...over });
    const card = () => container.querySelector('li > div');

    it('reads Not in diff before Outdated, with its own title, and a diff thread does not', async () => {
      routeApi([gone(), thread({ comments: [newComment('b')] })]);
      await mount();
      const off = items().find((b) => b.title.startsWith('Not in'));
      const on = items().find((b) => b.title.startsWith('Go to'));
      expect(off!.textContent).toMatch(/^old\.go:9New 1Not in diffOutdated/);
      expect(off!.title).toBe('Not in the diff. Open the thread here');
      expect(on!.textContent).not.toContain('Not in diff');
      expect(on!.title).toBe('Go to src/b.go:12');
    });

    it('puts Not in diff after File and Resolved for a file-level thread', async () => {
      routeApi([fileThread('F1', { path: 'gone/old.go', outdated: true, resolved: true, comments: [newComment('f')] })]);
      await mount();
      expect(items()[0]!.textContent).toMatch(/^old\.goFileNew 1ResolvedNot in diffOutdated/);
    });

    it('opens its card under the item instead of jumping, and closes on the next choice', async () => {
      routeApi([gone()]);
      await mount();
      expect(card()).toBeNull();
      await act(async () => {
        items()[0]!.click();
      });
      expect(card()).not.toBeNull();
      expect(card()!.textContent).toContain('Reply');
      expect(useAppStore.getState().threadsPanelOpen.has('T1')).toBe(true);
      expect(useAppStore.getState().lastThreadId).toBe('T1');
      expect(jumpToThread).not.toHaveBeenCalled();
      await act(async () => {
        items()[0]!.click();
      });
      expect(card()).toBeNull();
      expect(useAppStore.getState().threadsPanelOpen.size).toBe(0);
    });

    it('sets aria-expanded and points aria-controls at the open card', async () => {
      routeApi([gone()]);
      await mount();
      expect(items()[0]!.getAttribute('aria-expanded')).toBe('false');
      expect(items()[0]!.hasAttribute('aria-controls')).toBe(false);
      await act(async () => {
        items()[0]!.click();
      });
      expect(items()[0]!.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector(`#${items()[0]!.getAttribute('aria-controls')}`)).toBe(card());
    });

    it('shows no Not in diff while the files have not loaded', async () => {
      apiGet.mockImplementation(async (path) => {
        if (path.split('?')[0] === '/api/sessions/7') return PR;
        return new Promise(() => {});
      });
      getThreads.mockResolvedValue({ head_sha: HEAD, last_review_at: BOUNDARY, threads: [gone()], poll_interval_secs: 0 });
      await mount();
      expect(items()[0]!.textContent).not.toContain('Not in diff');
      expect(items()[0]!.title).toBe('Go to gone/old.go:9');
    });

    it('keeps an open card with an editor listed when the filter would drop it', async () => {
      routeApi([gone({ resolved: true, comments: [newComment('g')] }), gone({ resolved: true, comments: [newComment('h')] })]);
      await mount();
      await act(async () => {
        items()[0]!.click();
        items()[1]!.click();
      });
      useAppStore.getState().openReplyDraft('T1', 'gone/old.go', 'right', 9);
      await act(async () => {
        filters()[1]!.click(); // Unresolved: both are resolved
      });
      expect(items().map((b) => b.getAttribute('aria-expanded'))).toEqual(['true']);
      expect(container.querySelector('[data-editor]')).not.toBeNull();
    });

    it('does not keep a card open or listed for a reply started in the Conversation panel (#1019)', async () => {
      routeApi([gone({ resolved: true, comments: [newComment('g')] }), gone({ resolved: true, comments: [newComment('h')] })]);
      await mount();
      await act(async () => {
        items()[0]!.click();
        items()[1]!.click();
      });
      useAppStore.getState().openReplyDraft('T1', 'gone/old.go', 'right', 9, 'conversation');
      await act(async () => {
        filters()[1]!.click(); // Unresolved: both are resolved, and no diff-side editor keeps one
      });
      expect(items()).toHaveLength(0);
      expect(container.querySelector('[data-editor]')).toBeNull();
      // Choosing it closes it too: the draft is not this panel's.
      await act(async () => {
        filters()[2]!.click();
      });
      await act(async () => {
        items()[0]!.click();
      });
      expect(useAppStore.getState().threadsPanelOpen.has('T1')).toBe(false);
    });

    it('scrolls to the row and focuses the item when asked after render, once', async () => {
      routeApi([gone()]);
      const scrollIntoView = vi.fn();
      vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(scrollIntoView);
      await mount();
      await act(async () => {
        useAppStore.getState().requestThreadItemFocus('T1');
      });
      expect(document.activeElement).toBe(items()[0]);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toBe(items()[0]!.closest('li'));
      (document.activeElement as HTMLElement).blur();
      await act(async () => {
        items()[0]!.click();
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
    });

    it('consumes the focus request, so a panel mounted again does not redo it', async () => {
      routeApi([gone()]);
      const scrollIntoView = vi.fn();
      vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(scrollIntoView);
      await mount();
      await act(async () => {
        useAppStore.getState().requestThreadItemFocus('T1');
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().threadItemFocus).toBeNull();
      (document.activeElement as HTMLElement).blur();
      await act(async () => root.render(null));
      await mount();
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(document.activeElement).not.toBe(items()[0]);
    });

    it('drops a request whose item is not listed once the data is in', async () => {
      routeApi([gone()]);
      await mount();
      await act(async () => {
        useAppStore.getState().requestThreadItemFocus('nope');
      });
      expect(useAppStore.getState().threadItemFocus).toBeNull();
    });

    it('opens a resolved (folded) thread unfolded', async () => {
      routeApi([gone({ resolved: true })]);
      useAppStore.setState({ threadsFilter: 'all' });
      await mount();
      await act(async () => {
        items()[0]!.click();
      });
      expect(useAppStore.getState().threadFolds.get('T1')).toBe(false);
    });

    describe('the cards it draws (#1580: the end of the diff leaves a draft to them)', () => {
      it('is on screen while the card is open and the panel is shown, gone when the card closes, the panel is hidden or unmounted', async () => {
        const seen: string[][] = [];
        function Probe() {
          const set = useThreadsPanelCards();
          seen.push([...set]);
          return null;
        }
        routeApi([gone()]);
        await act(async () => {
          root.render(
            createElement(QueryClientProvider, { client: qc }, createElement(Probe), createElement(ThreadsPanel, { sessionId: 7 })),
          );
        });
        await settle();
        const last = () => seen[seen.length - 1];
        expect(last()).toEqual([]);
        await act(async () => {
          items()[0]!.click();
        });
        expect(last()).toEqual(['T1']);
        // Another panel is shown: the card is mounted but hidden, so it does not hold the editor.
        await act(async () => {
          root.render(
            createElement(QueryClientProvider, { client: qc }, createElement(Probe), createElement(ThreadsPanel, { sessionId: 7, active: false })),
          );
        });
        expect(last()).toEqual([]);
        await act(async () => {
          root.render(
            createElement(QueryClientProvider, { client: qc }, createElement(Probe), createElement(ThreadsPanel, { sessionId: 7, active: true })),
          );
        });
        expect(last()).toEqual(['T1']);
        // Closed with the next choice.
        await act(async () => {
          items()[0]!.click();
        });
        expect(last()).toEqual([]);
        await act(async () => {
          items()[0]!.click();
        });
        expect(last()).toEqual(['T1']);
        await act(async () => root.render(createElement(QueryClientProvider, { client: qc }, createElement(Probe))));
        expect(last()).toEqual([]);
      });
    });

    it('stays open while a reply or edit editor is open on it', async () => {
      routeApi([gone(), gone({ comments: [newComment('h')] })]);
      await mount();
      await act(async () => {
        items()[0]!.click();
        items()[1]!.click();
      });
      useAppStore.getState().openReplyDraft('T1', 'gone/old.go', 'right', 9);
      await act(async () => {
        items()[0]!.click();
      });
      expect(useAppStore.getState().threadsPanelOpen.has('T1')).toBe(true);
      // The other card has no editor and closes.
      await act(async () => {
        items()[1]!.click();
      });
      expect(useAppStore.getState().threadsPanelOpen.has('T2')).toBe(false);
      useAppStore.getState().closeCommentDraft();
      await act(async () => {
        items()[0]!.click();
      });
      expect(useAppStore.getState().threadsPanelOpen.has('T1')).toBe(false);
    });
  });
});

// GitHub is reached through serpiffd, which answers 500 while the machine is offline: that failure reaches the panel while the OS
// says offline too (the app-wide `networkMode: 'always'`, docs/design.md §108), not "Loading…" for good (`'online'` would pause it).
describe('ThreadsPanel while the OS says offline', () => {
  afterEach(() => {
    // Unmount first: going back online with the tree mounted would refetch outside the test.
    // `finally`: a throwing unmount must not leave the next tests offline.
    try {
      act(() => root.unmount());
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('shows the server\'s failure instead of staying on the loading line', async () => {
    onlineManager.setOnline(false);
    qc = new QueryClient({ defaultOptions: OFFLINE_TEST_DEFAULT_OPTIONS });
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return PR;
      if (path === '/api/sessions/7/files') return FILES;
      throw new Error(`unexpected ${path}`);
    });
    getThreads.mockRejectedValue(new ApiError(500, 'GitHub is unreachable'));
    await mount();
    expect(container.textContent).toContain('GitHub is unreachable');
    expect(container.textContent).not.toContain('Loading…');
  });
});
