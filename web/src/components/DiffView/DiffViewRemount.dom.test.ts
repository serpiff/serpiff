// @vitest-environment happy-dom
//
// Remounting the diff pane with the diff already in the query cache (docs/design.md §70): the pane and every
// `SplitDiff` used to mount in one commit, so each file's `scrollMargin` was measured before the pane's ref was
// attached, stayed 0, and the virtualizer drew rows for the wrong offset (an empty-looking diff).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow, FileDiff, FileEntry } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { fileDomId } from '../../lib/domId';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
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

// Every file counts as near the viewport (the diff is fetched / awake at once).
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

// happy-dom has no layout. The pane starts at the top of the viewport and is 600px tall and scrolled down 800px;
// every other element (the file's grid) starts 500px into the content, so the right `scrollMargin` is 500 + 800.
const PANE_HEIGHT = 600;
const SCROLL_TOP = 800;
const GRID_TOP_IN_VIEWPORT = 500;
const ROW_COUNT = 400;
const rectOf = (top: number, height: number) =>
  ({ top, bottom: top + height, left: 0, right: 800, width: 800, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
  configurable: true,
  value(this: HTMLElement) {
    return this.hasAttribute('data-diff-scroll') ? rectOf(0, PANE_HEIGHT) : rectOf(GRID_TOP_IN_VIEWPORT, 20);
  },
});
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
  configurable: true,
  get(this: HTMLElement) {
    return this.hasAttribute('data-index') ? 20 : PANE_HEIGHT;
  },
});
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
// The virtualizer clamps a landing to `scrollHeight - height`.
Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 100_000 });
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => PANE_HEIGHT });
Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
  configurable: true,
  get(this: HTMLElement) {
    return this.hasAttribute('data-diff-scroll') ? SCROLL_TOP : 0;
  },
  set() {},
});

// Every `ResizeObserver.observe` target, to see which elements the pane-wide watchers end up observing.
let observed: Element[] = [];
class RecordingResizeObserver {
  observe(target: Element) {
    observed.push(target);
  }
  unobserve() {}
  disconnect() {}
}
const scrollTo = vi.fn<(options: ScrollToOptions) => void>();

const path = 'src/a.ts';
const entry: FileEntry = {
  path,
  kind: { type: 'modified' },
  added: ROW_COUNT,
  removed: 0,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
};
const rows: DiffRow[] = Array.from({ length: ROW_COUNT }, (_, i) => ({
  left: { number: i + 1, text: `old ${i + 1}` },
  right: { number: i + 1, text: `new ${i + 1}` },
  kind: 'modified',
}));
const diff: FileDiff = { rows, added: ROW_COUNT, removed: ROW_COUNT, binary: false, too_large: false, head_sha: 'h', decls: null, decls_unavailable: null };
const session = {
  id: 1,
  kind: { type: 'local_branch', name: 'b' },
  branch_pr: null,
  base_ref: 'origin/main',
  auto_update: true,
  polled_at: null,
  head_sha: 'h',
  merge_base_sha: 'm',
  github_sync: { enabled: false, state: 'clean', error: null },
  worktree_status: null,
};
const BASE = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const SNAP = { base: BASE, tree: TREE };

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

async function mount(develop: boolean) {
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
                  { readOnly: develop, commit: null, snapshot: develop ? SNAP : null } as never,
                  createElement(DiffView, { sessionId: 1, ...(develop ? { variant: 'develop' as const } : {}) }),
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

/** The virtual indexes of the rows drawn into the file's grid (every row is 20px tall here). */
const drawnIndexes = () => [...container.querySelectorAll<HTMLElement>('[data-diff-grid] [data-index]')].map((el) => Number(el.dataset.index));

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', NearIntersectionObserver);
  vi.stubGlobal('ResizeObserver', RecordingResizeObserver);
  observed = [];
  scrollTo.mockClear();
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: scrollTo });
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return session;
    if (url === '/api/sessions/1/files') return [entry];
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), session);
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  useAppStore.setState({
    selectedSessionId: 1,
    selection: { path: 'other.ts', decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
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
});

/** With the real margin (500 + 800) the window at `SCROLL_TOP` is still above the file, so row 0 is drawn; with a margin
 * stuck at 0 the window is 800px into the file and row 0 is not (the first drawn row is 28). */
async function expectWindowAtFileTop() {
  // The virtualizer reads the pane's `scrollTop` at creation (`initialOffset`) and on scroll events; with no pane attached
  // at creation it only learns the offset from a scroll. A `scrollMargin` stuck at 0 then puts the window 800px into the file.
  await act(async () => {
    container.querySelector('[data-diff-scroll]')!.dispatchEvent(new Event('scroll'));
  });
  await settle();
  const indexes = drawnIndexes();
  expect(indexes.length).toBeGreaterThan(0);
  expect(Math.min(...indexes)).toBe(0);
}

describe('remounting the diff pane with the diff cached (§70)', () => {
  it('Review: draws the file from its top, measuring scrollMargin against the attached pane', async () => {
    qc.setQueryData(keys.files(1), [entry]);
    qc.setQueryData(keys.fileDiff(1, path), diff);
    await mount(false);
    await expectWindowAtFileTop();
  });

  it('Develop Changes: the same', async () => {
    qc.setQueryData(keys.snapshotFiles(1, SNAP), [entry]);
    qc.setQueryData(keys.snapshotDiff(1, SNAP, path), diff);
    await mount(true);
    await expectWindowAtFileTop();
  });

  it('Review: the mount-time landing on a row scrolls the attached pane', async () => {
    qc.setQueryData(keys.files(1), [entry]);
    qc.setQueryData(keys.fileDiff(1, path), diff);
    useAppStore.setState({
      selection: { path, decl: null, scroll: true, unfold: false, anchor: { kind: 'row', rowIndex: 300 }, flash: false, nonce: 5 },
    });
    await mount(false);
    // Row 300 is 6000px into the file, below the 1300px margin: a landing that reached the pane scrolls past 6000.
    const tops = scrollTo.mock.calls.map(([o]) => o.top ?? 0);
    expect(Math.max(0, ...tops)).toBeGreaterThan(6000);
  });

  // Passes on the code before §70 too; what it catches is the gate added without `scrollElAttached` in the deps of the
  // scroll-compensation effect, which then ran once with no sections and never again.
  it('observes every file section for scroll compensation once they are drawn', async () => {
    qc.setQueryData(keys.files(1), [entry]);
    qc.setQueryData(keys.fileDiff(1, path), diff);
    await mount(false);
    const section = container.querySelector(`#${CSS.escape(fileDomId(path))}`);
    expect(section).not.toBeNull();
    expect(observed).toContain(section);
  });
});
