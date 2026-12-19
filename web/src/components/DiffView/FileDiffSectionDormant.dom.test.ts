// @vitest-environment happy-dom
//
// A loaded file far from the viewport goes dormant (Issue #1075, docs/design.md §58): it stays
// mounted (peeks and highlight tokens survive) but draws no rows, keeps its last height as an
// empty spacer and listens to no window resize. Near the viewport, or selected, it is awake.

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
const sleepObservers = () => live.filter((l) => l.margin !== '400px 0px');
const isWakeMargin = (l: Live) => l.margin === '400px 0px';
const farAway = () => report(false, (l) => !isWakeMargin(l)); // beyond the sleep margin
const comesNear = () => report(true, isWakeMargin); // within 400px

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

const originalClearPeekRequest = useAppStore.getState().clearPeekRequest;
const originalClearPeeksForPath = useAppStore.getState().clearPeeksForPath;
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
              createElement(
                'div',
                { ref: scrollElRef },
                createElement('div', { ref: contentRef }, createElement(FileDiffSection, {
                  sessionId: 1,
                  entry,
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
  await comesNear();
}

const select = (p: string) =>
  act(() => {
    useAppStore.setState({
      selection: { path: p, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 2 },
    });
  });
const rowCount = () => container.querySelectorAll('[data-row]').length;
const grid = () => container.querySelector<HTMLElement>('[data-diff-grid]')!;

beforeEach(() => {
  live = [];
  streamTokens.mockClear();
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.includes('/diff/')) return diff;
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
    clearPeekRequest: originalClearPeekRequest,
    clearPeeksForPath: originalClearPeeksForPath,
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

describe('dormant diffs (#1075)', () => {
  it('drops its rows when far away but keeps the height as a spacer, and draws them again when near', async () => {
    await mount();
    expect(rowCount()).toBe(DIFF_ROWS.length);
    // The rows measure 600px each here (the stubbed `offsetHeight`), far from the 20px estimate.
    const height = grid().style.height;
    expect(parseFloat(height)).toBeGreaterThan(DIFF_ROWS.length * 20);

    await farAway();
    expect(rowCount()).toBe(0);
    expect(grid().style.height).toBe(height);

    await comesNear();
    expect(rowCount()).toBe(DIFF_ROWS.length);
    // The measured sizes came back with it (not re-estimated).
    expect(grid().style.height).toBe(height);
  });

  it('never sleeps while selected, and selecting a dormant file wakes it in the same render', async () => {
    await select(path);
    await mount();
    await farAway();
    expect(rowCount()).toBe(DIFF_ROWS.length);

    await select('other.ts');
    await farAway();
    expect(rowCount()).toBe(0);

    // No observer callback: the store change alone wakes it.
    await select(path);
    expect(rowCount()).toBe(DIFF_ROWS.length);
  });

  it('does not re-measure on a window resize while dormant', async () => {
    await mount();
    const rect = vi.fn(() => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }) as DOMRect);
    grid().getBoundingClientRect = rect;

    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(rect).toHaveBeenCalled(); // awake: listening

    await farAway();
    expect(rowCount()).toBe(0);
    rect.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(rect).not.toHaveBeenCalled();

    await comesNear();
    expect(rect).toHaveBeenCalled(); // waking measures again at once
  });

  it('keeps peeks and highlight tokens across a sleep and wake', async () => {
    const clearPeeks = vi.fn();
    useAppStore.setState({ clearPeeksForPath: clearPeeks });
    await mount();
    const asked = streamTokens.mock.calls.length;
    expect(asked).toBeGreaterThan(0);

    await farAway();
    await comesNear();
    await farAway();
    await comesNear();

    expect(clearPeeks).not.toHaveBeenCalled(); // never unmounted
    expect(streamTokens.mock.calls.length).toBe(asked); // the highlighter is not asked again
    expect(rowCount()).toBe(DIFF_ROWS.length);
  });

  it('stays asleep until it is within the wake margin: the sleep margin is wider and the wake observer alone decides', async () => {
    await mount();
    expect(sleepObservers().length).toBe(1);
    expect(parseFloat(sleepObservers()[0].margin)).toBeGreaterThan(400);

    await farAway();
    expect(rowCount()).toBe(0);
    // Not within 400px yet (but possibly within the sleep margin): still asleep.
    await report(false, isWakeMargin);
    expect(rowCount()).toBe(0);
    await comesNear();
    expect(rowCount()).toBe(DIFF_ROWS.length);
  });

  it('does not sleep while a peek request for it is pending', async () => {
    useAppStore.setState({
      clearPeekRequest: vi.fn(), // keep the request pending
      peekRequest: { anchor: { path, key: 'k', line: 1 }, chain: [] as never, nonce: 1 },
    });
    await mount();
    await farAway();
    expect(rowCount()).toBe(DIFF_ROWS.length);
  });

  it('re-measures its scroll margin in the waking render, before the landing effects of that commit', async () => {
    await mount();
    let top = 0;
    const calls: { rows: number; top: number }[] = [];
    grid().getBoundingClientRect = () => {
      calls.push({ rows: rowCount(), top });
      return { top, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 } as DOMRect;
    };
    await farAway();
    expect(rowCount()).toBe(0);
    // Something above changed height while asleep; nothing re-measured (no resize listener).
    top = 500;
    calls.length = 0;
    await select(path);
    expect(rowCount()).toBe(DIFF_ROWS.length);
    // The first read happens in the render, when no row of this commit is in the DOM yet
    // (the recompute effect and the landing effects run after it), and sees the new position.
    expect(calls[0]).toEqual({ rows: 0, top: 500 });
  });

  it('mounts asleep when its data arrives after it has moved far away, and draws rows once near', async () => {
    qc.removeQueries({ queryKey: keys.fileDiff(1, path) });
    let resolve!: (d: FileDiff) => void;
    apiGet.mockImplementation(
      (url) => (url.includes('/diff/') ? new Promise<FileDiff>((r) => (resolve = r)) : Promise.reject(new Error(url))),
    );
    await mount(); // placeholder; the latch is set (near), then it moves far away
    await farAway();
    await act(async () => resolve(diff));
    await settle();
    expect(rowCount()).toBe(0); // no rows drawn
    expect(streamTokens).toHaveBeenCalled(); // but it is mounted (keeps its state)
    // The spacer is the sum of the estimates (nothing was measured), never 0.
    const asleep = parseFloat(grid().style.height);
    expect(asleep).toBeGreaterThan(0);
    expect(asleep).toBeLessThan(DIFF_ROWS.length * 100);

    await comesNear();
    expect(rowCount()).toBe(DIFF_ROWS.length);
  });
});
