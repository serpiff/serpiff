// @vitest-environment happy-dom
//
// `ReviewDialog`'s body draft (docs/design.md §24): it survives closing with
// Esc and is cleared by a successful submit (only while still what was sent).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionInfo, LineThread, Thread, ThreadsInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import { ReviewDialog } from './ReviewDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
// `getThreads` calls `apiGet` through its own module binding, so it is mocked by name too.
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getThreads: async (): Promise<ThreadsInfo> => {
    threadsReads++;
    if (threadsMode === 'fail') throw new Error('threads failed');
    if (threadsMode === 'hang') return new Promise<ThreadsInfo>(() => {});
    return { head_sha: threadsHead, last_review_at: null, threads, poll_interval_secs: 0 };
  },  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: 'a'.repeat(40), merge_base_sha: 'b'.repeat(40) } as SessionInfo;

let threads: Thread[] = [];
let threadsReads = 0;
let threadsMode: 'ok' | 'fail' | 'hang' = 'ok';
let threadsHead = 'a'.repeat(40);

function pendingThread(over: Partial<LineThread> = {}): LineThread {
  return {
    id: 'T1',
    path: 'a.go',
    subject: 'line',
    side: 'right',
    line: 2,
    start_line: null,
    original_line: 2,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [
      {
        id: 'C1',
        author: { login: 'v', avatar_url: '', bot: false },
        created_at: '2026-10-01T00:00:00Z',
        body: 'check this',
        body_rendered: { segments: [{ type: 'html', html: '<p>check this</p>' }] },
        pending: true,
        published_at: null,
        review_id: null,
        url: 'https://github.com/o/r/pull/1#discussion_r1',
        mine: true,
      },
    ],
    ...over,
  };
}

/** A real dialog drawn after (above) the one under test, in its own root. */
function openDialogAbove(): () => void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const above = createRoot(host);
  act(() => above.render(createElement(Dialog, { title: 'above', onClose: () => {} })));
  return () => {
    act(() => above.unmount());
    host.remove();
  };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function route() {
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/sessions/7/files') return [];
    if (path === '/api/sessions/7/diff/a.go') {
      const line = (n: number) => ({ number: n, text: `line ${n}` });
      return {
        rows: [1, 2, 3].map((n) => ({ left: line(n), right: line(n), kind: 'context' })),
        added: 0, removed: 0, binary: false, too_large: false, head_sha: PR.head_sha,
        decls: [{ key: 'fn', segments: [{ start: 0, end: 3 }] }], decls_unavailable: null,
      };
    }
    if (path === '/api/sessions/7/review') {
      return { head_sha: PR.head_sha, head_matches: true, author: 'a', viewer: 'v', own_pull_request: false, pending: null };
    }
    throw new Error(`unexpected ${path}`);
  });
  apiPost.mockResolvedValue({});
}

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  threads = [];
  threadsReads = 0;
  threadsMode = 'ok';
  threadsHead = PR.head_sha;
  useAppStore.setState({
    selectedSessionId: 7,
    reviewOpen: true,
    reviewDrafts: {},
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ reviewOpen: false });
});

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ReviewDialog)));
  });
  await settle();
}

describe('ReviewDialog body draft', () => {
  it('keeps the draft when closed with Escape', async () => {
    route();
    useAppStore.setState({ reviewDrafts: { 7: 'LGTM so far' } });
    await mount();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useAppStore.getState().reviewOpen).toBe(false);
    expect(useAppStore.getState().reviewDrafts[7]).toBe('LGTM so far');
  });

  it('clears the draft after a successful submit', async () => {
    route();
    useAppStore.setState({ reviewDrafts: { 7: 'LGTM' } });
    await mount();
    const submit = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Submit');
    await act(async () => {
      submit?.click();
    });
    await settle();
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/review', { event: 'comment', body: 'LGTM' });
    expect(useAppStore.getState().reviewDrafts[7]).toBe('');
    expect(useAppStore.getState().reviewOpen).toBe(false);
  });
});

describe('ReviewDialog unsaved line comment warning', () => {
  it('warns about an unsaved comment draft', async () => {
    route();
    useAppStore.getState().openCommentDraft('a.go', 'right', 2, { text: 'not sent yet', mode: 'comment' });
    await mount();
    expect(container.textContent).toContain('An unsaved line comment (a.go L2) will not be included');
    useAppStore.setState({ commentDraft: null });
  });

  it('does not warn about a Question draft: it is not a review comment (Issue #774)', async () => {
    route();
    useAppStore.getState().openCommentDraft('a.go', 'right', 2, { text: 'why this?', mode: 'question' });
    await mount();
    expect(container.textContent).not.toContain('unsaved line comment');
    useAppStore.setState({ commentDraft: null });
  });
});

describe('ReviewDialog reopening', () => {
  const press = async (key: string) => {
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
  };
  const reopen = async () => {
    await act(async () => {
      useAppStore.setState({ reviewOpen: true });
    });
    await settle();
  };
  const radio = (v: string) => container.querySelector<HTMLInputElement>(`input[value="${v}"]`)!;

  it('resets the kind to Comment', async () => {
    route();
    await mount();
    await act(async () => {
      radio('approve').click();
    });
    expect(radio('approve').checked).toBe(true);
    await press('Escape');
    await reopen();
    expect(radio('comment').checked).toBe(true);
  });

  it('shows a failed submit and forgets it on reopening', async () => {
    route();
    apiPost.mockRejectedValue(new Error('nope'));
    useAppStore.setState({ reviewDrafts: { 7: 'LGTM' } });
    await mount();
    const submit = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Submit');
    await act(async () => {
      submit?.click();
    });
    await settle();
    expect(container.textContent).toContain('GitHub refused the review');
    await press('Escape');
    await reopen();
    expect(container.textContent).not.toContain('GitHub refused the review');
  });

  it('focuses the textarea when opened', async () => {
    route();
    await mount();
    expect(document.activeElement).toBe(container.querySelector('textarea'));
  });

  it('keeps the draft if it was edited while the submit was in flight', async () => {
    route();
    let resolve!: (v: unknown) => void;
    apiPost.mockReturnValue(new Promise((r) => (resolve = r)));
    useAppStore.setState({ reviewDrafts: { 7: 'LGTM' } });
    await mount();
    const submit = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Submit');
    await act(async () => {
      submit?.click();
    });
    await act(async () => {
      useAppStore.getState().setReviewDraft(7, 'LGTM, and one more thing');
    });
    await act(async () => {
      resolve({});
    });
    await settle();
    expect(useAppStore.getState().reviewDrafts[7]).toBe('LGTM, and one more thing');
  });
});

describe('ReviewDialog under another dialog', () => {
  it('ignores Ctrl+Enter and Escape while another dialog is drawn above it', async () => {
    route();
    await mount();
    let clicks = 0;
    container.addEventListener('click', () => clicks++);
    const removeAbove = openDialogAbove();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    removeAbove();
    expect(clicks).toBe(0);
    expect(useAppStore.getState().reviewOpen).toBe(true);
  });
});

describe('ReviewDialog pending comments list', () => {
  const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-expanded]');
  const withPending = (count: number) => {
    route();
    apiGet.mockImplementation(((impl) => async (path: string) =>
      path === '/api/sessions/7/review'
        ? { head_sha: PR.head_sha, head_matches: true, author: 'a', viewer: 'v', own_pull_request: false, pending: { comment_count: count } }
        : impl(path))(apiGet.getMockImplementation()!));
  };

  it('shows nothing without pending comments', async () => {
    route();
    await mount();
    expect(toggle()).toBeNull();
  });

  it('shows a folded section, hides the count-only line, and opens on click', async () => {
    threads = [pendingThread()];
    withPending(1);
    await mount();
    const t = toggle()!;
    expect(t.textContent).toContain('Pending comments');
    expect(t.textContent).toContain('1');
    expect(t.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('check this');
    expect(container.textContent).not.toContain('You have a pending review');
    await act(async () => {
      t.click();
    });
    await settle();
    expect(t.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('check this');
    expect(container.textContent).toContain('a.go');
    expect(container.textContent).toContain('L2');
    expect(container.querySelectorAll('[data-testid="pending-excerpt"] > div')).toHaveLength(2);
  });

  it('folds again on reopening', async () => {
    threads = [pendingThread()];
    withPending(1);
    await mount();
    await act(async () => {
      toggle()!.click();
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await act(async () => {
      useAppStore.setState({ reviewOpen: true });
    });
    await settle();
    expect(toggle()!.getAttribute('aria-expanded')).toBe('false');
  });

  it('reads the threads again each time it opens', async () => {
    route();
    await mount();
    expect(threadsReads).toBe(1);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    threads = [pendingThread()];
    await act(async () => {
      useAppStore.setState({ reviewOpen: true });
    });
    await settle();
    expect(threadsReads).toBe(2);
    expect(toggle()).not.toBeNull();
  });

  it('closes the dialog and jumps to the file when a heading is clicked', async () => {
    threads = [pendingThread()];
    withPending(1);
    await mount();
    await act(async () => {
      toggle()!.click();
    });
    await settle();
    const head = container.querySelector<HTMLButtonElement>('button[title^="Go to"]')!;
    await act(async () => {
      head.click();
    });
    expect(useAppStore.getState().reviewOpen).toBe(false);
    expect(useAppStore.getState().selection?.path).toBe('a.go');
  });

  const openList = async () => {
    await act(async () => {
      toggle()!.click();
    });
    await settle();
  };

  it('lists a file comment (Issue #801) as "File", first in its file, with no excerpt, and Go to opens its file', async () => {
    const fileThread: Thread = {
      id: 'TF',
      path: 'a.go',
      subject: 'file',
      side: null,
      line: null,
      start_line: null,
      original_line: null,
      outdated: false,
      resolved: false,
      resolved_by: null,
      can_resolve: true,
      comments: [{ ...pendingThread().comments[0]!, id: 'CF', body: 'about the file', body_rendered: { segments: [{ type: 'html', html: '<p>about the file</p>' }] } }],
    };
    threads = [pendingThread(), fileThread];
    withPending(2);
    await mount();
    await openList();
    const cards = [...container.querySelectorAll<HTMLElement>('[class*="pcCard"]')];
    expect(cards).toHaveLength(2);
    expect(cards[0]!.textContent).toContain('File');
    expect(cards[0]!.textContent).toContain('about the file');
    expect(cards[0]!.querySelector('[data-testid="pending-excerpt"]')).toBeNull();
    expect(cards[1]!.textContent).toContain('L2');
    await act(async () => {
      cards[0]!.querySelector<HTMLButtonElement>('button[title="Go to this comment"]')!.click();
    });
    expect(useAppStore.getState().reviewOpen).toBe(false);
    expect(useAppStore.getState().selection).toMatchObject({ path: 'a.go', decl: null });
  });

  it('names the heading as "Pending comments 1" and points aria-controls at the list', async () => {
    threads = [pendingThread()];
    withPending(1);
    await mount();
    expect(toggle()!.textContent).toBe('Pending comments 1');
    const id = toggle()!.getAttribute('aria-controls')!;
    expect(container.querySelector(`#${id}`)).not.toBeNull();
  });

  it('jumps to the declaration holding the commented line', async () => {
    threads = [pendingThread()];
    withPending(1);
    await mount();
    await openList();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[title="Go to this comment"]')!.click();
    });
    expect(useAppStore.getState().selection).toMatchObject({ path: 'a.go', decl: 'fn' });
  });

  it('shows no excerpt, only the position and body, when GitHub\'s head is not the session\'s', async () => {
    threads = [pendingThread()];
    threadsHead = 'c'.repeat(40);
    withPending(1);
    await mount();
    await openList();
    expect(container.querySelector('[data-testid="pending-excerpt"]')).toBeNull();
    expect(container.textContent).toContain('L2 at the new head');
    expect(container.textContent).toContain('check this');
  });

  it('shows no section and keeps the count line when the threads read fails', async () => {
    threads = [pendingThread()];
    threadsMode = 'fail';
    withPending(1);
    await mount();
    expect(toggle()).toBeNull();
    expect(container.textContent).toContain('You have a pending review');
  });

  it('keeps the count line out of sight while the threads load, then swaps it for the section', async () => {
    threads = [pendingThread()];
    threadsMode = 'hang';
    withPending(1);
    await mount();
    expect(toggle()).toBeNull();
    expect(container.textContent).not.toContain('You have a pending review');
  });

  it('keeps the count line when the list holds a different number of comments', async () => {
    threads = [pendingThread()];
    withPending(2);
    await mount();
    expect(toggle()).not.toBeNull();
    expect(container.textContent).toContain('You have a pending review');
  });

  it('keeps the section open when the threads are read again while the dialog is open', async () => {
    threads = [pendingThread()];
    withPending(1);
    await mount();
    await openList();
    await act(async () => {
      await qc.refetchQueries({ queryKey: ['session', 7, 'review-threads'] });
    });
    await settle();
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('check this');
  });

  it('never writes the diff column\'s threads cache', async () => {
    const shared = { head_sha: PR.head_sha, threads: [], poll_interval_secs: 0 };
    qc.setQueryData(['session', 7, 'threads'], shared);
    threads = [pendingThread()];
    withPending(1);
    await mount();
    expect(threadsReads).toBe(1);
    expect(qc.getQueryData(['session', 7, 'threads'])).toBe(shared);
  });

  it('does not show the previous open\'s list while the next read is in flight', async () => {
    threads = [pendingThread()];
    withPending(1);
    await mount();
    expect(toggle()).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    threadsMode = 'hang';
    await act(async () => {
      useAppStore.setState({ reviewOpen: true });
    });
    await settle();
    expect(toggle()).toBeNull();
  });
});

describe('ReviewDialog on the shared Dialog (docs/design.md §48)', () => {
  const press = async (init: KeyboardEventInit) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    await act(async () => void document.dispatchEvent(e));
    return e;
  };

  it('closes only itself on Escape when it is the front-most, and not while a dialog is above', async () => {
    route();
    await mount();
    const removeAbove = openDialogAbove();
    await press({ key: 'Escape' });
    expect(useAppStore.getState().reviewOpen).toBe(true);
    removeAbove();
    await press({ key: 'Escape' });
    expect(useAppStore.getState().reviewOpen).toBe(false);
  });

  it('ignores Escape during IME composition', async () => {
    route();
    await mount();
    await press({ key: 'Escape', isComposing: true });
    expect(useAppStore.getState().reviewOpen).toBe(true);
  });

  it('keeps Tab inside the dialog', async () => {
    route();
    await mount();
    const frame = container.querySelector('[role="dialog"]')!;
    (document.activeElement as HTMLElement).blur();
    const e = await press({ key: 'Tab' });
    expect(e.defaultPrevented).toBe(true);
    expect(frame.contains(document.activeElement)).toBe(true);
  });

  it('does not close when a press started inside ends on the backdrop', async () => {
    route();
    await mount();
    const frame = container.querySelector('[role="dialog"]')!;
    const backdrop = frame.parentElement!;
    await act(async () => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(useAppStore.getState().reviewOpen).toBe(true);
  });

  it('puts the kind on the frame, which tints it, and follows a change of kind', async () => {
    route();
    await mount();
    const frame = () => container.querySelector('[role="dialog"]')!;
    expect(frame().getAttribute('data-kind')).toBe('comment');
    const approve = container.querySelector<HTMLInputElement>('input[value="approve"]')!;
    await act(async () => approve.click());
    expect(frame().getAttribute('data-kind')).toBe('approve');
  });
});
