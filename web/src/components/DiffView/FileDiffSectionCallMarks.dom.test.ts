// @vitest-environment happy-dom
//
// The call marks of a diff body (Issue #1266, docs/design.md §72): asked for only when the file is near
// the viewport or selected; a dot only on the head side of an added / modified row, in Split and in
// Unified; never on the left side, a `-` line or a context row.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { invalidateCallMarks, keys } from '../../api/queries';
import type { CallMarksResponse, FileDiff, FileEntry } from '../../api/types';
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

const streamTokens = vi.fn(() => () => {});
vi.mock('../../lib/highlighter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/highlighter')>()),
  streamTokens: (...args: unknown[]) => (streamTokens as (...a: unknown[]) => () => void)(...args),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

// A controllable IntersectionObserver that remembers its `rootMargin`: the fetch latch and the
// wake observer use 400px, the sleep observer a larger one.
type Live = { cb: IntersectionObserverCallback; target: Element; ob: IntersectionObserver; margin: string };
let live: Live[] = [];
class FakeIntersectionObserver {
  private cb: IntersectionObserverCallback;
  private margin: string;
  constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
    this.cb = cb;
    this.margin = opts?.rootMargin ?? '';
  }
  observe(target: Element) {
    live.push({ cb: this.cb, target, ob: this as unknown as IntersectionObserver, margin: this.margin });
  }
  disconnect() {
    live = live.filter((l) => l.ob !== (this as unknown as IntersectionObserver));
  }
  unobserve() {}
  takeRecords() {
    return [];
  }
}
async function report(isIntersecting: boolean, pick: (l: Live) => boolean) {
  await act(async () => {
    for (const l of [...live].filter(pick)) l.cb([{ isIntersecting, target: l.target } as IntersectionObserverEntry], l.ob);
  });
}
const isWakeMargin = (l: Live) => l.margin === '400px 0px';
const comesNear = () => report(true, isWakeMargin); // within 400px
const farAway = () => report(false, (l) => !isWakeMargin(l)); // beyond the sleep margin (§58)

const path = 'src/a.ts';
const entry: FileEntry = {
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
};
const diff: FileDiff = {
  rows: DIFF_ROWS,
  added: 2,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: 'h',
  decls: null,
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

async function mount(near = true, opts: { readOnly?: boolean; entry?: FileEntry } = {}) {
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
              { readOnly: opts.readOnly ?? false, commit: opts.readOnly ? 'c0ffee' : null } as never,
              createElement(
                'div',
                { ref: scrollElRef },
                createElement('div', { ref: contentRef }, createElement(FileDiffSection, {
                  sessionId: 1,
                  entry: opts.entry ?? entry,
                  scrollElRef,
                  contentRef,
                  isPullRequest: true,
                  commentsHeld: false,
                  sessionHeadSha: 'h',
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
  // The fetch latch sets only when the file is near: the sleep observer follows it.
  if (near) await comesNear();
}


const select = (p: string) =>
  act(() => {
    useAppStore.setState({
      selection: { path: p, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 2 },
    });
  });
const callMarkCalls = () => apiGet.mock.calls.filter(([u]) => u.includes('/call-marks')).length;
const dots = (selector = '') => container.querySelectorAll(`${selector} [data-call-mark]`.trim()).length;

const marks: CallMarksResponse = {
  state: 'ready',
  head_sha: 'h',
  marks: [
    // line 18 is a context row, 19 modified, 20 added, 21 context
    { line: 18, start: 9, end: 20, target: { path: 'x.ts', key: 'k1', name: 'keepInfoToastsUp' }, kind: 'changed', status: 'added', viewed: false, changed_since_viewed: false },
    { line: 19, start: 6, end: 13, target: { path: 'x.ts', key: 'k2', name: 'patched' }, kind: 'changed', status: 'modified', viewed: true, changed_since_viewed: false },
    { line: 20, start: 2, end: 9, target: { path: 'x.ts', key: 'k3', name: 'patched' }, kind: 'changed', status: 'added', viewed: false, changed_since_viewed: true },
    { line: 21, start: 17, end: 23, target: { path: 'x.ts', key: 'k4', name: 'window' }, kind: 'changed', status: 'added', viewed: false, changed_since_viewed: false },
  ],
};

beforeEach(() => {
  live = [];
  streamTokens.mockClear();
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.includes('/diff/')) return diff;
    if (url.includes('/call-marks')) return marks;
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.fileDiff(1, path), diff);
  useAppStore.setState({
    commentDraft: null,
    peekRequest: null,
    diffLayout: 'split',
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

describe('call marks of a diff file', () => {
  it('asks only when near the viewport or selected', async () => {
    await mount(false);
    expect(callMarkCalls()).toBe(0);
    await comesNear();
    await settle();
    expect(callMarkCalls()).toBe(1);
  });

  it('asks for the selected file without being near', async () => {
    await select(path);
    await mount(false);
    await settle();
    expect(callMarkCalls()).toBe(1);
  });

  it('stops asking while the file is dormant, and asks again when it is back (Issue #1691)', async () => {
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/diff/')) return diff;
      if (url.includes('/call-marks')) return { state: 'pending', head_sha: 'h', marks: [] };
      throw new Error(`unexpected ${url}`);
    });
    const sleep = (ms: number) =>
      act(async () => {
        await new Promise((r) => setTimeout(r, ms));
      });
    await mount();
    await settle();
    await farAway();
    const asked = callMarkCalls();
    await sleep(1800);
    expect(callMarkCalls()).toBe(asked);
    await comesNear();
    await sleep(1800);
    expect(callMarkCalls()).toBe(asked + 1);
  });

  it('keeps the dots through a sleep and reads an answer dropped meanwhile on the way back', async () => {
    await mount();
    await settle();
    await farAway();
    await act(async () => void (await invalidateCallMarks(qc, 1)));
    await settle();
    expect(callMarkCalls()).toBe(1);
    expect(qc.getQueryData(keys.callMarks(1, path))).toEqual(marks);
    await comesNear();
    await settle();
    expect(callMarkCalls()).toBe(2);
    expect(dots('[data-copy-side="right"]')).toBe(2);
  });

  it('Split: dots on the right side of the added and modified rows only', async () => {
    await mount();
    await settle();
    expect(dots('[data-copy-side="right"]')).toBe(2); // lines 19 and 20, not the context rows 18 / 21
    expect(dots('[data-copy-side="left"]')).toBe(0);
  });

  it('Unified: dots on the `+` lines only, not on the `-` line or the context rows', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mount();
    await settle();
    expect(container.querySelector('[data-copy-side="unified"]')).not.toBeNull();
    expect(dots()).toBe(2);
    // The modified row's `-` line (base text) has none.
    for (const cell of container.querySelectorAll('[data-copy-side="unified"]')) {
      if (cell.textContent === '  if (patched) return;') expect(cell.querySelector('[data-call-mark]')).toBeNull();
    }
  });

  it('no dots when the marks are of another head', async () => {
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/call-marks')) return { ...marks, head_sha: 'old' };
      if (url.includes('/diff/')) return diff;
      throw new Error(`unexpected ${url}`);
    });
    await mount();
    await settle();
    expect(dots()).toBe(0);
  });

  it('rings on a call to a declaration that is not changed (Issue #1367)', async () => {
    const ring = (line: number, kind: 'unchanged' | 'outside') => ({ line, start: 6, end: 13, target: { path: 'x.ts', key: 'k', name: 'f' }, kind, status: null, viewed: null, changed_since_viewed: null });
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/diff/')) return diff;
      if (url.includes('/call-marks')) return { ...marks, marks: [ring(19, 'outside'), ring(20, 'unchanged')] };
      throw new Error(`unexpected ${url}`);
    });
    await mount();
    await settle();
    expect(dots('[data-copy-side="right"]')).toBe(2);
    expect([...container.querySelectorAll('[data-call-mark]')].map((e) => e.getAttribute('data-kind'))).toEqual(['ring', 'ring']);
  });
});

describe('the header mark of a file\'s call marks (Issue #1367)', () => {
  const headerMark = () => container.querySelector<HTMLElement>('[data-call-marks-status]');
  const sleep = (ms: number) =>
    act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  const answer = (res: Partial<CallMarksResponse> | Error) =>
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/diff/')) return diff;
      if (url.includes('/call-marks')) {
        if (res instanceof Error) throw res;
        return { head_sha: 'h', marks: [], ...res };
      }
      throw new Error(`unexpected ${url}`);
    });

  it('shows the loading mark after 0.5s of pending, not before', async () => {
    answer({ state: 'pending' });
    await mount();
    await settle();
    expect(headerMark()).toBeNull();
    await sleep(600);
    expect(headerMark()?.getAttribute('data-call-marks-status')).toBe('loading');
  });

  it('shows no loading mark for a file that is not asked for (far from the viewport)', async () => {
    answer({ state: 'pending' });
    await mount(false);
    await sleep(600);
    expect(headerMark()).toBeNull();
  });

  it('shows nothing in a commit (readOnly), for a language with no way to pick calls, for a too large file and for a deletion-only file', async () => {
    answer({ state: 'pending' });
    const cases: [string, boolean, FileEntry][] = [
      ['commit', true, entry],
      ['txt', false, { ...entry, path: 'notes.txt' }],
      ['too_large', false, { ...entry, too_large: true }],
      ['deleted only', false, { ...entry, added: 0, removed: 4 }],
      ['indentation only', false, { ...entry, added: 3, removed: 3, whitespace: 3 }],
    ];
    for (const [name, readOnly, e] of cases) {
      apiGet.mockClear();
      await mount(true, { readOnly, entry: e });
      await sleep(600);
      expect(headerMark(), name).toBeNull();
      act(() => root.render(createElement('div')));
    }
  });

  it('keeps the loading mark through the 1.5s re-ask of a pending answer', async () => {
    answer({ state: 'pending' });
    await mount();
    await sleep(600);
    expect(headerMark()).not.toBeNull();
    await sleep(2000);
    expect(callMarkCalls()).toBeGreaterThan(1);
    expect(headerMark()?.getAttribute('data-call-marks-status')).toBe('loading');
  });

  it('shows how far a pending file is', async () => {
    answer({ state: 'pending', progress: { phase: 'running', done: 1, total: 4 } });
    await mount();
    await sleep(600);
    expect(headerMark()?.getAttribute('data-phase')).toBe('running');
    expect(headerMark()?.textContent).toBe('1/4');
  });

  it('names the language of the file from lsp/status while it waits for the server', async () => {
    qc.setQueryData(keys.lspStatus(1), {
      enabled: true,
      languages: { typescript: { enabled: true, state: 'starting', reason: null, extensions: ['ts'] } },
    });
    answer({ state: 'pending', progress: { phase: 'preparing' } });
    await mount();
    await sleep(600);
    expect(headerMark()?.getAttribute('title')).toBe('Waiting for TypeScript');
  });

  it('does not use the progress of another head than the diff\'s', async () => {
    answer({ state: 'pending', head_sha: 'old', progress: { phase: 'running', done: 1, total: 4 } });
    await mount();
    await sleep(600);
    expect(headerMark()?.getAttribute('data-call-marks-status')).toBe('loading');
    expect(headerMark()?.getAttribute('data-phase')).toBeNull();
    expect(headerMark()?.textContent).toBe('');
  });

  it('treats an answer of another head than the diff as loading', async () => {
    answer({ state: 'ready', head_sha: 'old' });
    await mount();
    await sleep(600);
    expect(headerMark()?.getAttribute('data-call-marks-status')).toBe('loading');
  });

  it('drops the loading mark when the next read fails', async () => {
    answer({ state: 'pending' });
    await mount();
    await sleep(600);
    expect(headerMark()).not.toBeNull();
    answer(new Error('500'));
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.callMarks(1, path) });
    });
    await settle();
    expect(headerMark()).toBeNull();
  });

  it('drops the loading mark when the file is folded', async () => {
    answer({ state: 'pending' });
    await mount();
    await sleep(600);
    expect(headerMark()).not.toBeNull();
    await mount(true, { entry: { ...entry, collapsed: true } });
    expect(headerMark()).toBeNull();
  });

  it('shows nothing for a ready answer', async () => {
    answer({ state: 'ready' });
    await mount();
    await sleep(600);
    expect(headerMark()).toBeNull();
  });

  it('shows the reason of an unavailable answer at once, and nothing for disabled', async () => {
    answer({ state: 'unavailable', reason: 'worktree_differs' });
    await mount();
    await settle();
    expect(headerMark()?.getAttribute('title')).toBe("Call marks unavailable (the worktree's file differs from head)");
    answer({ state: 'unavailable', reason: 'disabled' });
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.callMarks(1, path) });
    });
    await settle();
    expect(headerMark()).toBeNull();
  });

  it('shows nothing while a failed read waits to be asked again', async () => {
    answer(new Error('500'));
    await mount();
    await sleep(600);
    expect(headerMark()).toBeNull();
  });
});
