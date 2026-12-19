// @vitest-environment happy-dom
//
// The diff pane remembers the item under the sticky header and puts it back after a remount or a switch back to the
// session (docs/design.md §70 「位置を覚えて戻す」).
//
// happy-dom has no layout, so the geometry is a small model: the pane is at the top of the viewport, scrolled by
// `scrollTopValue`; the files' sections follow each other from `FILE_TOP` (12px apart), each with a 40px sticky header and
// then a grid of 20px items (`ITEMS` of them for the geometry; the virtual item at DOM `data-index` 50 is the Unified `-`
// line of row 50, key `uline:50:left`, whatever the 400 modified rows produce further down). `scrollTo` and `scrollTop` writes move `scrollTopValue`
// (`scrollTo` dispatches its scroll event asynchronously, like a browser's).
//
// Time is advanced with fake timers: the follow after a restore is bounded by wall-clock time (`ALIGN_WATCH_MS`,
// `RESTORE_FOLLOW_MS`), so on a busy machine real sleeps let it end before the growth lands (docs/design.md §70).
// `queueMicrotask` and `setImmediate` stay real: the scroll events from `scrollTo` and the `NearIntersectionObserver` notifications go out through `queueMicrotask`, and React's scheduler runs on `setImmediate` in Node, so faking them would stall both (`advanceTimersByTimeAsync` drains them between timers).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { DiffRow, FileDiff, FileEntry } from '../../api/types';
import { clearDiffPositions, recallDiffPosition, rememberDiffPosition } from '../../lib/diffPosition';
import { resetReviewOnlyForTest } from '../../lib/reviewOnly';
import { REVIEW_POSITIONS_KEY, saveReviewPosition } from '../../lib/reviewPositions';
import { useAppStore } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { FooterSlotContext } from './footerSlotContext';
import { HeaderSlotContext } from './headerSlotContext';
import { DiffView } from './DiffView';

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
class NearIntersectionObserver {
  private cb: IntersectionObserverCallback;
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb;
  }
  observe(target: Element) {
    queueMicrotask(() => this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
  }
  disconnect() {}
  unobserve() {}
  takeRecords() {
    return [];
  }
}

const PANE_HEIGHT = 600;
const HEADER = 40;
const ITEM = 20;
const FILE_TOP = 300;
const ROW_COUNT = 400;
const ITEMS = ROW_COUNT * 2;
let scrollTopValue = 0;

const rectOf = (top: number, height: number) =>
  ({ top, bottom: top + height, left: 0, right: 800, width: 800, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
/** Extra height of the first file's section (a lazily fetched diff above settling to its real height). */
let growFirst = 0;
const SECTION_GAP = 12;
const sectionHeight = (position: number) => HEADER + ITEMS * ITEM + (position === 0 ? growFirst : 0);
/** Where a section starts in the content, by its place among the drawn sections. */
function sectionTopInContent(section: Element): number {
  const all = Array.from(document.querySelectorAll('[id^="file-"]'));
  let top = FILE_TOP;
  for (let i = 0; i < all.indexOf(section); i++) top += sectionHeight(i) + SECTION_GAP;
  return top;
}
Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
  configurable: true,
  value(this: HTMLElement) {
    if (this.hasAttribute('data-diff-scroll')) return rectOf(0, PANE_HEIGHT);
    const section = this.id.startsWith('file-') ? this : this.closest('[id^="file-"]');
    if (!section) return rectOf(0, 20);
    const sectionTop = sectionTopInContent(section) - scrollTopValue;
    const position = Array.from(document.querySelectorAll('[id^="file-"]')).indexOf(section);
    if (this === section) return rectOf(sectionTop, sectionHeight(position));
    if (this.hasAttribute('data-file-header')) return rectOf(sectionTop, HEADER);
    if (this.hasAttribute('data-diff-grid')) return rectOf(sectionTop + HEADER, ITEMS * ITEM);
    if (this.hasAttribute('data-index')) return rectOf(sectionTop + HEADER + Number(this.dataset.index) * ITEM, ITEM);
    return rectOf(sectionTop, 20);
  },
});
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
  configurable: true,
  get(this: HTMLElement) {
    if (this.hasAttribute('data-index')) return ITEM;
    if (this.hasAttribute('data-file-header')) return HEADER;
    return PANE_HEIGHT;
  },
});
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 100_000 });
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => PANE_HEIGHT });
Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
  configurable: true,
  get(this: HTMLElement) {
    return this.hasAttribute('data-diff-scroll') ? scrollTopValue : 0;
  },
  set(this: HTMLElement, value: number) {
    if (this.hasAttribute('data-diff-scroll')) scrollTopValue = value;
  },
});
const scrollTo = vi.fn<(options: ScrollToOptions) => void>();
const scrollIntoView = vi.fn();
Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
  configurable: true,
  value(this: HTMLElement, options: ScrollToOptions) {
    scrollTo(options);
    if (this.hasAttribute('data-diff-scroll')) {
      scrollTopValue = options.top ?? 0;
      // Asynchronous like a browser's: dispatching inside a layout effect would make react-virtual flushSync mid-render.
      queueMicrotask(() => this.dispatchEvent(new Event('scroll')));
    }
  },
});

const PATH = 'src/a.ts';
const entryOf = (path: string, collapsed = false): FileEntry => ({
  path,
  kind: { type: 'modified' },
  added: ROW_COUNT,
  removed: ROW_COUNT,
  viewed: false,
  collapsed,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
});
const rows: DiffRow[] = Array.from({ length: ROW_COUNT }, (_, i) => ({
  left: { number: i + 1, text: `old ${i + 1}` },
  right: { number: i + 1, text: `new ${i + 1}` },
  kind: 'modified',
}));
const diff: FileDiff = { rows, added: ROW_COUNT, removed: ROW_COUNT, binary: false, too_large: false, head_sha: 'h', decls: null, decls_unavailable: null };
const sessionOf = (id: number) => ({
  id,
  kind: { type: 'local_branch', name: `b${id}` },
  branch_pr: null,
  base_ref: 'origin/main',
  auto_update: true,
  polled_at: null,
  head_sha: 'h',
  merge_base_sha: 'm',
  github_sync: { enabled: false, state: 'clean', error: null },
  worktree_status: null,
});
const BASE = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const SNAP = { base: BASE, tree: TREE };
const sleep = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

let container: HTMLDivElement;
let headerSlot: HTMLDivElement;
let footerSlot: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const filesOfSession: Record<number, FileEntry[]> = {};

function seed(id: number, files: FileEntry[]) {
  filesOfSession[id] = files;
  qc.setQueryData(keys.session(id), sessionOf(id));
  qc.setQueryData(keys.files(id), files);
  qc.setQueryData(keys.lspStatus(id), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(id), { suggestions: [] });
  qc.setQueryData(keys.threads(id), { head_sha: 'h', threads: [] });
  for (const f of files) qc.setQueryData(keys.fileDiff(id, f.path), diff);
}

type Mode = 'changes' | 'develop' | 'commits';
/** `commits` is a read-only diff of a snapshot used here for a read-only source: `readOnly` flips on the same DiffView. */
async function render(sessionId: number, mode: Mode = 'changes') {
  const develop = mode === 'develop';
  const readOnly = mode !== 'changes';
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
                  { readOnly, commit: null, snapshot: readOnly ? SNAP : null } as never,
                  createElement(DiffView, { sessionId, ...(develop ? { variant: 'develop' as const } : {}) }),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  });
  await sleep(0);
  await sleep(0);
}

const paneEl = () => container.querySelector<HTMLElement>('[data-diff-scroll]')!;
/** Scrolls the pane as a reader would, and lets the rAF-throttled capture run. */
async function readerScrollsTo(top: number) {
  scrollTopValue = top;
  await act(async () => {
    paneEl().dispatchEvent(new Event('scroll'));
  });
  await sleep(60);
}
async function remount(sessionId: number, mode: Mode = 'changes') {
  act(() => root.unmount());
  root = createRoot(container);
  scrollTopValue = 0; // A new pane starts at the top
  scrollTo.mockClear();
  scrollIntoView.mockClear();
  await render(sessionId, mode);
  await sleep(400); // The follow window
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'],
  });
  vi.stubGlobal('IntersectionObserver', NearIntersectionObserver);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  scrollTopValue = 0;
  scrollTo.mockClear();
  clearDiffPositions();
  growFirst = 0;
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    const m = /^\/api\/sessions\/(\d+)(\/files)?$/.exec(url.split('?')[0]);
    if (m) return m[2] ? (filesOfSession[Number(m[1])] ?? []) : sessionOf(Number(m[1]));
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useAppStore.setState({
    selectedSessionId: 1,
    selection: { path: null, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
    landedNonce: null,
  });
  container = document.createElement('div');
  headerSlot = document.createElement('div');
  footerSlot = document.createElement('div');
  document.body.append(container, headerSlot, footerSlot);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  headerSlot.remove();
  footerSlot.remove();
  vi.useRealTimers();
});

// A scrollTop that puts the line under the header (40px below the pane's top) `into` px into a grid whose section starts at
// `sectionTop` in the content: the grid starts `sectionTop + HEADER`, and the line is at `scrollTop + HEADER`.
const scrollTopForGridPoint = (sectionTop: number, into: number) => sectionTop + into;
const READING_A = scrollTopForGridPoint(FILE_TOP, 1015); // item 50 (1000..1020) starts 15px above the line
const ITEM_50 = 'uline:50:left';
/** What `SplitDiff` fingerprints item 50 with: row 50's line numbers and texts. */
const PRINT_50 = '51:old 51|51:new 51';
const PATH_B = 'src/b.ts';
const SECTION_B_TOP = FILE_TOP + HEADER + ITEMS * ITEM + SECTION_GAP;
const READING_B = scrollTopForGridPoint(SECTION_B_TOP, 1015);
const CARD_GAP = 12;
/** The scrollTop that puts item 50 of the section starting at `sectionTop` 15px above the line under the header. */
const restoredScrollTop = (sectionTop: number) => sectionTop + HEADER + 1000 - HEADER + 15;
const near = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);

describe('remembering the position', () => {
  it('Review: remembers the item under the header (path, key, offset, content), not a scrollTop', async () => {
    seed(1, [entryOf(PATH)]);
    await render(1);
    await readerScrollsTo(READING_A);
    expect(recallDiffPosition(1)).toEqual({ path: PATH, key: ITEM_50, offset: -15, print: PRINT_50 });
  });

  it('remembers an item of the second file, skipping the first which ends above the line', async () => {
    seed(1, [entryOf(PATH), entryOf(PATH_B)]);
    await render(1);
    await readerScrollsTo(READING_B);
    expect(recallDiffPosition(1)).toMatchObject({ path: PATH_B, key: ITEM_50, offset: -15 });
  });

  it('on a file\'s header (outside its grid) the key is null and the offset is from the section', async () => {
    seed(1, [entryOf(PATH), entryOf(PATH_B)]);
    await render(1);
    await readerScrollsTo(SECTION_B_TOP - 30); // the second section starts 30px below the pane's top, under the line
    expect(recallDiffPosition(1)).toMatchObject({ path: PATH_B, key: null, offset: -10 });
  });

  it('Develop\'s Changes neither remembers nor restores', async () => {
    qc.setQueryData(keys.snapshotFiles(1, SNAP), [entryOf(PATH)]);
    qc.setQueryData(keys.snapshotDiff(1, SNAP, PATH), diff);
    qc.setQueryData(keys.session(1), sessionOf(1));
    await render(1, 'develop');
    await readerScrollsTo(READING_A);
    expect(recallDiffPosition(1)).toBeUndefined();
    rememberDiffPosition(1, { path: PATH, key: ITEM_50, offset: 0 });
    await remount(1, 'develop');
    expect(scrollTo.mock.calls.filter(([o]) => (o.top ?? 0) > 0)).toEqual([]);
    expect(scrollTopValue).toBe(0);
  });

  it('does not restore after a restart (nothing remembered): the pane stays at the top', async () => {
    seed(1, [entryOf(PATH)]);
    await remount(1);
    expect(scrollTo.mock.calls.filter(([o]) => (o.top ?? 0) > 0)).toEqual([]);
    expect(scrollTopValue).toBe(0);
  });
});

describe('a position saved when the Review-only tab was hidden (§107 「位置の保存」)', () => {
  afterEach(() => {
    resetReviewOnlyForTest();
    localStorage.clear();
  });

  it('is put back in the next Review-only tab, once, with no position remembered in memory', async () => {
    resetReviewOnlyForTest(true);
    saveReviewPosition(1, { path: PATH, key: ITEM_50, offset: -15, print: PRINT_50 });
    seed(1, [entryOf(PATH)]);
    await render(1);
    await sleep(400);
    near(scrollTopValue, restoredScrollTop(FILE_TOP));
    expect(localStorage.getItem(REVIEW_POSITIONS_KEY)).toBeNull(); // used once
    await remount(1);
    near(scrollTopValue, restoredScrollTop(FILE_TOP)); // the in-memory one (§70) now, as for any remount
  });

  it('is not used in an ordinary tab, which starts at the top', async () => {
    resetReviewOnlyForTest(true);
    saveReviewPosition(1, { path: PATH, key: ITEM_50, offset: -15, print: PRINT_50 });
    resetReviewOnlyForTest(false);
    seed(1, [entryOf(PATH)]);
    await render(1);
    await sleep(400);
    expect(scrollTo.mock.calls.filter(([o]) => (o.top ?? 0) > 0)).toEqual([]);
    expect(scrollTopValue).toBe(0);
  });
});

describe('putting the position back', () => {
  it('Review -> Develop -> Review: the remembered item is under the header at the same offset, and the selection is untouched', async () => {
    seed(1, [entryOf(PATH)]);
    const selection = { path: PATH, decl: null, scroll: true, unfold: false, anchor: { kind: 'row' as const, rowIndex: 300 }, flash: false, nonce: 5 };
    useAppStore.setState({ selection });
    await render(1);
    await sleep(400); // The first mount lands on the selection's row, and follows it for a while
    await readerScrollsTo(READING_A);
    await remount(1);
    near(scrollTopValue, restoredScrollTop(FILE_TOP));
    expect(recallDiffPosition(1)).toMatchObject({ path: PATH, key: ITEM_50, offset: -15 });
    expect(useAppStore.getState().selection).toEqual(selection);
  });

  it('keeps the item under the header when the file above grows while it follows (a lazily fetched diff settling)', async () => {
    seed(1, [entryOf(PATH), entryOf(PATH_B)]);
    await render(1);
    await readerScrollsTo(READING_B);
    act(() => root.unmount());
    root = createRoot(container);
    scrollTopValue = 0;
    await render(1);
    await sleep(30);
    growFirst = 200;
    await sleep(400);
    near(scrollTopValue, restoredScrollTop(SECTION_B_TOP + 200));
  });

  it('puts a position between rows (a file\'s header) back', async () => {
    seed(1, [entryOf(PATH), entryOf(PATH_B)]);
    await render(1);
    await readerScrollsTo(SECTION_B_TOP - 30);
    await remount(1);
    near(scrollTopValue, SECTION_B_TOP - 30);
  });

  it('the selection already on screen is not landed on again over the restored position; a new one is', async () => {
    seed(1, [entryOf(PATH)]);
    useAppStore.setState({ selection: { path: PATH, decl: null, scroll: true, unfold: false, anchor: null, flash: false, nonce: 5 } });
    await render(1);
    expect(scrollIntoView).toHaveBeenCalled(); // Nothing remembered yet: the file is landed on as before
    await sleep(400);
    await readerScrollsTo(READING_A);
    await remount(1);
    expect(scrollIntoView).not.toHaveBeenCalled();
    near(scrollTopValue, restoredScrollTop(FILE_TOP));
    await act(async () => {
      useAppStore.setState({ selection: { path: PATH, decl: null, scroll: true, unfold: false, anchor: null, flash: false, nonce: 6 } });
    });
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('a selection made while the restore waits for the diff ends it: the restore does not pull the pane back later', async () => {
    seed(1, [entryOf(PATH)]);
    qc.removeQueries({ queryKey: keys.fileDiff(1, PATH) }); // not fetched yet: the file's SplitDiff cannot take the request
    let resolveDiff: (d: FileDiff) => void = () => {};
    apiGet.mockImplementation(async (url) => {
      const m = /^\/api\/sessions\/(\d+)(\/files)?$/.exec(url.split('?')[0]);
      if (m) return m[2] ? (filesOfSession[Number(m[1])] ?? []) : sessionOf(Number(m[1]));
      if (url.includes('/diff/')) return new Promise<FileDiff>((r) => (resolveDiff = r));
      throw new Error(`unexpected ${url}`);
    });
    rememberDiffPosition(1, { path: PATH, key: ITEM_50, offset: -15, print: PRINT_50 });
    await render(1);
    await sleep(50);
    // The reader picks a file in the tree (a new selection) before the diff arrives.
    await act(async () => {
      useAppStore.setState({ selection: { path: PATH, decl: null, scroll: true, unfold: false, anchor: null, flash: false, nonce: 9 } });
    });
    const before = scrollTopValue;
    await act(async () => resolveDiff(diff));
    await sleep(400);
    expect(scrollTopValue).toBe(before);
  });

  it('a selection made during the follow stops it: a file above growing later does not move the pane', async () => {
    seed(1, [entryOf(PATH), entryOf(PATH_B)]);
    await render(1);
    await readerScrollsTo(READING_B);
    act(() => root.unmount());
    root = createRoot(container);
    scrollTopValue = 0;
    await render(1);
    await sleep(30);
    await act(async () => {
      useAppStore.setState({ selection: { path: null, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 9 } });
    });
    growFirst = 200;
    await sleep(400);
    near(scrollTopValue, restoredScrollTop(SECTION_B_TOP));
  });

  it('coming back through the store\'s Develop-changes path: the remembered position wins over the selection\'s landing', async () => {
    seed(1, [entryOf(PATH)]);
    useAppStore.setState({ selection: { path: PATH, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 5 } });
    await render(1);
    await readerScrollsTo(READING_A);
    useAppStore.getState().setDevelopDiffOpen(true);
    act(() => root.unmount());
    root = createRoot(container);
    scrollTopValue = 0;
    scrollIntoView.mockClear();
    useAppStore.getState().setDevelopDiffOpen(false);
    // What the store puts back lands on the selection (scroll: true)...
    expect(useAppStore.getState().selection).toMatchObject({ path: PATH, scroll: true });
    await render(1);
    await sleep(400);
    // ...which the remembered position suppresses.
    expect(scrollIntoView).not.toHaveBeenCalled();
    near(scrollTopValue, restoredScrollTop(FILE_TOP));
  });

  it('with nothing remembered, the store\'s Develop-changes path lands on the selection as before', async () => {
    seed(1, [entryOf(PATH)]);
    useAppStore.setState({ selection: { path: PATH, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 5 } });
    useAppStore.getState().setDevelopDiffOpen(true);
    useAppStore.getState().setDevelopDiffOpen(false);
    await render(1);
    await sleep(100);
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('Session A -> B -> A in one DiffView: each comes back to what was really recorded for it', async () => {
    seed(1, [entryOf(PATH)]);
    seed(2, [entryOf(PATH_B)]);
    await render(1);
    await readerScrollsTo(READING_A);
    await render(2);
    await readerScrollsTo(scrollTopForGridPoint(FILE_TOP, 2015)); // B: item 100, 15px above the line
    expect(recallDiffPosition(2)).toMatchObject({ path: PATH_B, key: 'uline:100:left', offset: -15 });
    expect(recallDiffPosition(1)).toMatchObject({ path: PATH, key: ITEM_50, offset: -15 });
    await render(1);
    await sleep(400);
    near(scrollTopValue, restoredScrollTop(FILE_TOP));
    await render(2);
    await sleep(400);
    near(scrollTopValue, restoredScrollTop(FILE_TOP) + 1000);
  });

  it('the remembered file has left the diff: the top', async () => {
    seed(1, [entryOf(PATH)]);
    rememberDiffPosition(1, { path: 'src/gone.ts', key: 5, offset: 0 });
    scrollTopValue = 700;
    await render(1);
    await sleep(400);
    expect(scrollTopValue).toBe(0);
  });

  it('the remembered file is folded: its header, under the gap a file selection leaves', async () => {
    seed(1, [entryOf(PATH, true)]);
    rememberDiffPosition(1, { path: PATH, key: ITEM_50, offset: 0, print: PRINT_50 });
    scrollTopValue = 700;
    await render(1);
    await sleep(400);
    near(scrollTopValue, FILE_TOP - CARD_GAP);
  });

  it('the remembered item is gone (rows replaced): the file\'s header under the same gap', async () => {
    seed(1, [entryOf(PATH)]);
    rememberDiffPosition(1, { path: PATH, key: 'no-such-item', offset: 0, print: null });
    await render(1);
    await sleep(400);
    near(scrollTopValue, FILE_TOP - CARD_GAP);
  });

  it('the same key now holds other content (a push replaced the rows): the file\'s header, not another row', async () => {
    seed(1, [entryOf(PATH)]);
    rememberDiffPosition(1, { path: PATH, key: ITEM_50, offset: -15, print: '51:something else|51:entirely' });
    await render(1);
    await sleep(400);
    near(scrollTopValue, FILE_TOP - CARD_GAP);
  });

  it('a Split key (a row number) remembered, now drawn in Unified: the item with the same content', async () => {
    seed(1, [entryOf(PATH)]);
    rememberDiffPosition(1, { path: PATH, key: 50, offset: -15, print: PRINT_50 });
    await render(1);
    await sleep(400);
    near(scrollTopValue, restoredScrollTop(FILE_TOP));
  });

  it('the key is gone or holds other content but the same content is elsewhere: it is found there', async () => {
    seed(1, [entryOf(PATH)]);
    rememberDiffPosition(1, { path: PATH, key: 'uline:10:left', offset: -15, print: PRINT_50 });
    await render(1);
    await sleep(400);
    near(scrollTopValue, restoredScrollTop(FILE_TOP));
  });

  it('a file drawn as rendered Markdown (no grid) goes straight to its header', async () => {
    const md = 'docs/a.md';
    seed(1, [entryOf(md)]);
    useAppStore.setState({ rendered: true });
    rememberDiffPosition(1, { path: md, key: ITEM_50, offset: -15, print: PRINT_50 });
    scrollTopValue = 700;
    await render(1);
    await sleep(400);
    near(scrollTopValue, FILE_TOP - CARD_GAP);
    // No request is left waiting for a grid that never comes: the reader's next scroll is remembered at once.
    await readerScrollsTo(FILE_TOP + 100);
    expect(recallDiffPosition(1)).toMatchObject({ path: md, key: null });
    useAppStore.setState({ rendered: false });
  });

  it('only another file changed (the session\'s head moved): the item comes back', async () => {
    seed(1, [entryOf(PATH)]);
    qc.setQueryData(keys.session(1), { ...sessionOf(1), head_sha: 'pushed' });
    rememberDiffPosition(1, { path: PATH, key: ITEM_50, offset: -15, print: PRINT_50 });
    await render(1);
    await sleep(400);
    near(scrollTopValue, restoredScrollTop(FILE_TOP));
  });

  it('moving to Commits before the files arrived does not restore into the commit\'s diff', async () => {
    seed(1, [entryOf(PATH)]);
    qc.removeQueries({ queryKey: keys.files(1) });
    apiGet.mockImplementation(async (url) => {
      const m = /^\/api\/sessions\/(\d+)$/.exec(url.split('?')[0]);
      if (m) return sessionOf(Number(m[1]));
      return new Promise(() => {}); // the session's files never arrive
    });
    qc.setQueryData(keys.snapshotFiles(1, SNAP), [entryOf(PATH)]);
    qc.setQueryData(keys.snapshotDiff(1, SNAP, PATH), diff);
    rememberDiffPosition(1, { path: PATH, key: ITEM_50, offset: -15, print: PRINT_50 });
    scrollTopValue = 700;
    await render(1);
    await render(1, 'commits');
    await sleep(400);
    expect(scrollTopValue).toBe(700);
  });

  it('Changes -> Commits -> Changes lands on the selection as before (a remembered position is not decided again)', async () => {
    seed(1, [entryOf(PATH)]);
    qc.setQueryData(keys.snapshotFiles(1, SNAP), [entryOf(PATH)]);
    qc.setQueryData(keys.snapshotDiff(1, SNAP, PATH), diff);
    await render(1);
    await readerScrollsTo(READING_A);
    expect(recallDiffPosition(1)).toBeDefined();
    await render(1, 'commits');
    // `setView('changes')` restores the Changes selection with a new nonce and scroll: true.
    // (In one update with the mode flipping back, as `setView` does.)
    useAppStore.setState({ selection: { path: PATH, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 7 } });
    scrollIntoView.mockClear();
    useAppStore.setState({ selection: { path: PATH, decl: null, scroll: true, unfold: false, anchor: null, flash: false, nonce: 8 } });
    await render(1, 'changes');
    await sleep(100);
    expect(scrollIntoView).toHaveBeenCalled();
  });
});
