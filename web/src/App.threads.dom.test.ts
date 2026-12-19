// @vitest-environment happy-dom
//
// `t` / `Shift+T` (Issue #807, docs/design.md §16 "Threads 区画と New の印" "キー"): the next /
// previous thread with New replies, wrapping at the ends, a toast when there is none, and nothing
// in Commits or in a `local_branch` session. Same raw `createRoot` setup as `App.keys.dom.test.ts`;
// the API is mocked by URL (the diff read fails, so a jump lands without a placed diff).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GlobalShortcuts, KeyboardNav } from './App';
import { DiffSourceProvider } from './components/DiffSourceProvider/DiffSourceProvider';
import type { LineThread, ThreadComment, ThreadsInfo } from './api/types';
import { keys } from './api/queries';
import { useAppStore } from './store';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api/client')>()),
  apiGet: (path: string) => apiGet(path),
  // `getThreads` calls the module's own `apiGet`, which this mock does not reach.
  getThreads: (id: number) => apiGet(`/api/sessions/${id}/threads`),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOUNDARY = '2026-10-10T12:00:00Z';
const BEFORE = '2026-10-10T09:00:00Z';
const AFTER = '2026-10-10T15:00:00Z';

const file = (path: string) => ({
  path,
  kind: { type: 'modified' },
  added: 1,
  removed: 0,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  auto_viewed: false,
  generated: false,
  viewed_pattern: false,
  too_large: false,
  decls: [],
});

function comment(id: string, at: string, mine = false): ThreadComment {
  return {
    id,
    author: { login: mine ? 'me' : 'mika', avatar_url: '', bot: false },
    created_at: at,
    body: 'x',
    body_rendered: { segments: [] },
    pending: false,
    published_at: at,
    review_id: null,
    url: 'https://github.com/o/r/pull/1#discussion_r1',
    mine,
  };
}

function thread(id: string, path: string, line: number, at: string): LineThread {
  return {
    id,
    path,
    subject: 'line',
    side: 'right',
    line,
    start_line: null,
    original_line: line,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [comment(`${id}-c`, at)],
  };
}

let threadsInfo: ThreadsInfo;
let kind: unknown;
let container: HTMLDivElement;
let root: Root;

function Screen({ readOnly }: { readOnly: boolean }) {
  return createElement(
    DiffSourceProvider,
    { readOnly, commit: null } as never,
    createElement(GlobalShortcuts),
    createElement(KeyboardNav, { sessionId: 1 }),
  );
}

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function press(key: string, shiftKey = false, init: KeyboardEventInit = {}, target: EventTarget = document.body) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, ...init }));
  });
  await settle();
}

async function mount(opts: { readOnly?: boolean } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), { id: 1, kind, head_sha: 'h', merge_base_sha: 'm' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Screen, { readOnly: opts.readOnly ?? false })));
  });
  await settle();
  await settle();
}

const toastTexts = () => useAppStore.getState().toasts.map((t) => t.text);
const selected = () => useAppStore.getState().selection;

beforeEach(() => {
  kind = { type: 'pull_request', number: 5 };
  threadsInfo = {
    head_sha: 'h',
    last_review_at: BOUNDARY,
    poll_interval_secs: 0,
    threads: [thread('T1', 'a.ts', 1, AFTER), thread('T2', 'a.ts', 9, BEFORE), thread('T3', 'b.ts', 2, AFTER)],
  };
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind, head_sha: 'h', merge_base_sha: 'm' };
    if (url.endsWith('/files')) return [file('a.ts'), file('b.ts')];
    if (url === '/api/sessions/1/threads') return threadsInfo;
    throw new Error(`unexpected ${url}`);
  });
  useAppStore.setState({
    selectedSessionId: 1,
    view: 'changes',
    hideComments: false,
    reviewOpen: false,
    helpOpen: false,
    lastThreadId: null,
    toasts: [],
    threadFolds: new Map(),
    selection: { path: null, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 0 },
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('t / Shift+T', () => {
  it('t goes to the next New thread from the last one, wrapping at the end', async () => {
    await mount();
    await press('t');
    expect(useAppStore.getState().lastThreadId).toBe('T1');
    expect(selected().path).toBe('a.ts');
    expect(selected().anchor).toMatchObject({ kind: 'thread', threadId: 'T1' });
    await press('t');
    expect(useAppStore.getState().lastThreadId).toBe('T3');
    expect(selected().path).toBe('b.ts');
    await press('t');
    expect(useAppStore.getState().lastThreadId).toBe('T1');
  });

  it('Shift+T starts at the last New thread and goes back, wrapping at the start', async () => {
    await mount();
    await press('T', true);
    expect(useAppStore.getState().lastThreadId).toBe('T3');
    await press('T', true);
    expect(useAppStore.getState().lastThreadId).toBe('T1');
    await press('T', true);
    expect(useAppStore.getState().lastThreadId).toBe('T3');
  });

  it('opens a folded thread and shows hidden comments, like a click in the panel', async () => {
    await mount();
    useAppStore.setState({ hideComments: true, threadFolds: new Map([['T1', true]]) });
    await press('t');
    expect(useAppStore.getState().hideComments).toBe(false);
    expect(useAppStore.getState().threadFolds.get('T1')).toBe(false);
  });

  it('toasts when no thread is New', async () => {
    threadsInfo.threads = [thread('T2', 'a.ts', 9, BEFORE)];
    await mount();
    await press('t');
    expect(toastTexts()).toEqual(['No new replies since your last review']);
    expect(useAppStore.getState().lastThreadId).toBeNull();
  });

  it('toasts that no review has been submitted when there is no boundary', async () => {
    threadsInfo.last_review_at = null;
    await mount();
    await press('T', true);
    expect(toastTexts()).toEqual(['No review submitted yet']);
  });

  it('does nothing in Commits', async () => {
    await mount({ readOnly: true });
    await press('t');
    expect(useAppStore.getState().lastThreadId).toBeNull();
    expect(toastTexts()).toEqual([]);
  });

  it('does nothing in a local_branch session', async () => {
    kind = { type: 'local_branch', name: 'b' };
    await mount();
    await press('t');
    expect(useAppStore.getState().lastThreadId).toBeNull();
    expect(toastTexts()).toEqual([]);
  });

  it('does nothing before the threads are read, and shows no toast', async () => {
    apiGet.mockImplementation(async (url) => {
      if (url === '/api/sessions/1/threads') return new Promise(() => {});
      if (url.endsWith('/files')) return [file('a.ts'), file('b.ts')];
      throw new Error(`unexpected ${url}`);
    });
    await mount();
    await press('t');
    expect(useAppStore.getState().lastThreadId).toBeNull();
    expect(toastTexts()).toEqual([]);
  });

  it('does nothing while an input has focus, or with Cmd / Ctrl held', async () => {
    await mount();
    const input = document.createElement('input');
    document.body.appendChild(input);
    await press('t', false, {}, input);
    input.remove();
    await press('t', false, { metaKey: true });
    await press('t', false, { ctrlKey: true });
    expect(useAppStore.getState().lastThreadId).toBeNull();
  });

  it('ignores a held key (auto-repeat)', async () => {
    await mount();
    await press('t', false, { repeat: true });
    expect(useAppStore.getState().lastThreadId).toBeNull();
  });

  it('does nothing while help, the review dialog or Setup is open', async () => {
    await mount();
    for (const flag of ['helpOpen', 'reviewOpen', 'setupOpen'] as const) {
      await act(async () => {
        useAppStore.setState({ [flag]: true });
      });
      await press('t');
      expect(useAppStore.getState().lastThreadId).toBeNull();
      expect(toastTexts()).toEqual([]);
      await act(async () => {
        useAppStore.setState({ [flag]: false });
      });
    }
  });
});
