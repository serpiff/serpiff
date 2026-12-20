// @vitest-environment happy-dom
//
// `ThreadCard`'s delete of one of the viewer's own PUBLISHED comments: it
// asks first (`confirmAction`) and sends nothing when declined. Raw
// `createRoot` like `SuggestionCard.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import type { ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { LineThread, ThreadComment } from '../../api/types';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { ThreadCard } from './ThreadCard';

const deleteThreadComment = vi.fn<(id: number, threadId: string, commentId: string) => Promise<unknown>>();
// `confirmAction` asks in the page's own dialog (docs/design.md §48), which these tests do not mount: it is
// answered by the `window.confirm` stub each test sets.
vi.mock('../../lib/tauri', async (importOriginal) =>
  (await import('../../testing/confirmViaWindow')).confirmViaWindow(await importOriginal<typeof import('../../lib/tauri')>()),
);
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  // The search provider's own reads never settle; nothing here needs them.
  apiGet: () => new Promise(() => {}),
  deleteThreadComment: (id: number, threadId: string, commentId: string) =>
    deleteThreadComment(id, threadId, commentId),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const THREAD: LineThread = {
  id: 'T1',
  path: 'a.go',
  subject: 'line',
  side: 'right',
  line: 3,
  start_line: null,
  original_line: 3,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments: [
    {
      id: 'C1',
      author: { login: 'me', avatar_url: '', bot: false },
      created_at: '2024-01-01T00:00:00Z',
      body: 'hello',
      body_rendered: { segments: [] },
      pending: false,
      published_at: null,
      review_id: null,
      url: 'https://github.com/o/r/pull/1#discussion_r1',
      mine: true,
    },
  ],
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  deleteThreadComment.mockReset().mockResolvedValue(undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  useAppStore.setState({ commentDraft: null });
});

// `SearchProvider` types `children` as a required prop, which `createElement`'s
// third argument can't satisfy.
const SearchProviderOf = SearchProvider as unknown as ComponentType<{ sessionId: number | undefined }>;

let qc: QueryClient;
async function mount(over: Partial<Parameters<typeof ThreadCard>[0]> = {}, boundary: string | null = null) {
  // The New boundary is read from the `useThreads` cache.
  qc = new QueryClient();
  qc.setQueryData(keys.threads(1), { head_sha: 'h', last_review_at: boundary, threads: [], poll_interval_secs: 0 });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchProviderOf,
          { sessionId: undefined },
          createElement(ThreadCard, {
            sessionId: 1,
            thread: THREAD,
            headMatches: true,
            folded: false,
            onToggleFold: () => {},
            rows: [],
            ...over,
          }),
        ),
      ),
    );
  });
}

async function mountAndDelete() {
  await mount();
  const button = container.querySelector('button[title="Delete (published)"]') as HTMLButtonElement;
  await act(async () => {
    button.click();
  });
}

describe('deleting a published comment', () => {
  it('confirms first and sends nothing when declined', async () => {
    const confirmSpy = vi.fn(() => false);
    vi.stubGlobal('confirm', confirmSpy);
    await mountAndDelete();
    expect(confirmSpy).toHaveBeenCalledWith('Delete this comment on GitHub? It is already visible to others.');
    expect(deleteThreadComment).not.toHaveBeenCalled();
  });

  it('DELETEs the comment once confirmed', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    await mountAndDelete();
    await vi.waitFor(() => expect(deleteThreadComment).toHaveBeenCalledWith(1, 'T1', 'C1'));
  });

  it('a tail card (Outside the diff / Outdated block) offers the same actions as an inline one', async () => {
    await mount({ thread: { ...THREAD, outdated: true, line: null } });
    const titles = [...container.querySelectorAll('[class*="cact"] button')].map((b) => b.getAttribute('title'));
    expect(titles).toEqual(['Edit', 'Delete (published)']);
    const foot = [...container.querySelectorAll('[class*="tfoot"] button')].map((b) => b.textContent);
    expect(foot).toEqual(['Resolve', 'Reply']);
  });

  it('a folded resolved tail card offers Unresolve', async () => {
    await mount({
      thread: { ...THREAD, outdated: true, line: null, resolved: true, resolved_by: 'mika-dev', can_resolve: true },
      folded: true,
    });
    const unresolve = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Unresolve');
    expect(unresolve).toBeDefined();
  });

  it('a pending comment on an outdated card gets Edit and Delete, once each', async () => {
    const pending: ThreadComment = { ...THREAD.comments[0]!, id: 'P1', pending: true, mine: true };
    await mount({ thread: { ...THREAD, outdated: true, line: null, comments: [pending] } });
    const titles = [...container.querySelectorAll('[class*="cact"] button')].map((b) => b.getAttribute('title'));
    expect(titles).toEqual(['Edit', 'Delete']);
  });
});

describe('editing a published comment', () => {
  const editButton = () => container.querySelector('button[title="Edit"]') as HTMLButtonElement | null;
  const other = (): LineThread => ({ ...THREAD, comments: [{ ...THREAD.comments[0]!, mine: false }] });

  it('shows Edit on your own published comment and opens a draft aimed at its thread', async () => {
    await mount();
    const button = editButton();
    expect(button).not.toBeNull();
    await act(async () => {
      button!.click();
    });
    expect(useAppStore.getState().commentDraft).toMatchObject({
      commentId: 'C1',
      editThreadId: 'T1',
      text: 'hello',
      replyToThreadId: null,
    });
  });

  it('puts Edit before Delete in the comment actions', async () => {
    await mount();
    const titles = [...container.querySelectorAll('[class*="cact"] button')].map((b) => b.getAttribute('title'));
    expect(titles).toEqual(['Edit', 'Delete (published)']);
  });

  it("is absent on someone else's comment", async () => {
    await mount({ thread: other() });
    expect(editButton()).toBeNull();
  });
});

describe('New chip (Issue #807)', () => {
  const BOUNDARY = '2026-10-10T12:00:00Z';
  const reply = (id: string, over: Partial<ThreadComment>): ThreadComment => ({
    ...THREAD.comments[0]!,
    id,
    author: { login: 'mika', avatar_url: '', bot: false },
    mine: false,
    published_at: '2026-10-10T15:00:00Z',
    ...over,
  });
  const chips = (text: string) => [...container.querySelectorAll('span')].filter((e) => e.textContent === text);
  const withReply = (over: Partial<ThreadComment>): LineThread => ({ ...THREAD, comments: [THREAD.comments[0]!, reply('C2', over)] });

  it("marks another person's comment published after the boundary", async () => {
    await mount({ thread: withReply({}) }, BOUNDARY);
    expect(chips('New')).toHaveLength(1);
    expect((chips('New')[0] as HTMLElement).dataset.tone).toBe('accent');
  });

  it('marks nothing without a boundary', async () => {
    await mount({ thread: withReply({}) });
    expect(chips('New')).toHaveLength(0);
  });

  it('does not mark my own comment, a pending one, or one published before the boundary', async () => {
    await mount({ thread: withReply({ mine: true }) }, BOUNDARY);
    expect(chips('New')).toHaveLength(0);
    await mount({ thread: withReply({ pending: true, published_at: null }) }, BOUNDARY);
    expect(chips('New')).toHaveLength(0);
    expect(chips('Pending')).toHaveLength(1);
    expect((chips('Pending')[0] as HTMLElement).dataset.tone).toBe('changed');
    await mount({ thread: withReply({ published_at: '2026-10-10T09:00:00Z' }) }, BOUNDARY);
    expect(chips('New')).toHaveLength(0);
  });

  it('shows New in the folded summary when any comment is New', async () => {
    await mount({ thread: withReply({}), folded: true }, BOUNDARY);
    expect(chips('New')).toHaveLength(1);
    await mount({ thread: withReply({ mine: true }), folded: true }, BOUNDARY);
    expect(chips('New')).toHaveLength(0);
  });

  it('follows the boundary in the cache as it moves', async () => {
    const set = async (b: string | null) => {
      await act(async () => {
        qc.setQueryData(keys.threads(1), { head_sha: 'h', last_review_at: b, threads: [], poll_interval_secs: 0 });
        // The query client delivers the change on a timer.
        await new Promise((r) => setTimeout(r, 0));
      });
    };
    await mount({ thread: withReply({}) });
    expect(chips('New')).toHaveLength(0);
    await set(BOUNDARY);
    expect(chips('New')).toHaveLength(1);
    await set('2026-10-10T16:00:00Z');
    expect(chips('New')).toHaveLength(0);
  });
});
