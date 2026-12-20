// @vitest-environment happy-dom
//
// A file-level selection (no decl, no anchor) whose section is not drawn yet waits 50ms and then lands and follows; the reader's
// input (wheel / touchstart / pointerdown / keydown on the pane) during that wait cancels both (docs/design.md §11 「ファイル単位の着地の追従」).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { FileDiff, FileEntry } from '../../api/types';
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
/** A ResizeObserver the test can fire: the following of a landing is an observer on the content. */
const resizeObservers: { cb: (entries: unknown[]) => void; live: boolean }[] = [];
class FakeResizeObserver {
  private entry: { cb: (entries: unknown[]) => void; live: boolean };
  constructor(cb: (entries: unknown[]) => void) {
    this.entry = { cb, live: false };
    resizeObservers.push(this.entry);
  }
  observe() {
    this.entry.live = true;
  }
  unobserve() {}
  disconnect() {
    this.entry.live = false;
  }
}
const resizeAll = () => resizeObservers.filter((o) => o.live).forEach((o) => o.cb([]));

const scrollIntoView = vi.fn();
Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });

const entryOf = (path: string): FileEntry => ({
  path,
  kind: { type: 'modified' },
  added: 1,
  removed: 1,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
});
const diff: FileDiff = {
  rows: [{ left: { number: 1, text: 'old' }, right: { number: 1, text: 'new' }, kind: 'modified' }],
  added: 1,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: 'h',
  decls: null,
  decls_unavailable: null,
};
const session = {
  id: 1,
  kind: { type: 'local_branch', name: 'b1' },
  branch_pr: null,
  base_ref: 'origin/main',
  auto_update: true,
  polled_at: null,
  head_sha: 'h',
  merge_base_sha: 'm',
  github_sync: { enabled: false, state: 'clean', error: null },
  worktree_status: null,
};
const SHOWN = entryOf('src/shown.ts');
const LATE = entryOf('src/late.ts'); // Selected, but its section is not drawn until `appear()`.
const sleep = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

let container: HTMLDivElement;
let headerSlot: HTMLDivElement;
let footerSlot: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function seed(files: FileEntry[]) {
  qc.setQueryData(keys.session(1), session);
  qc.setQueryData(keys.files(1), files);
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  for (const f of files) qc.setQueryData(keys.fileDiff(1, f.path), diff);
}

async function render() {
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
                createElement(DiffSourceProvider, { readOnly: false, commit: null, snapshot: null } as never, createElement(DiffView, { sessionId: 1 })),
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

/** Selects the file while its section is not drawn, then draws it a moment later (inside the 50ms wait). */
async function selectWhileNotDrawn() {
  seed([SHOWN]);
  await render();
  scrollIntoView.mockClear();
  await act(async () => {
    useAppStore.setState({ selection: { path: LATE.path, decl: null, scroll: true, unfold: false, anchor: null, flash: false, nonce: 5 } });
  });
  expect(document.getElementById(`file-${LATE.path}`)).toBeNull();
}
async function appear() {
  await act(async () => {
    seed([SHOWN, LATE]);
  });
}
const pane = () => container.querySelector<HTMLElement>('[data-diff-scroll]')!;
const input = (type: string, init: KeyboardEventInit = {}) =>
  act(async () => {
    pane().dispatchEvent(type === 'keydown' ? new KeyboardEvent(type, { bubbles: true, ...init }) : new Event(type, { bubbles: true }));
  });

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'],
  });
  vi.stubGlobal('IntersectionObserver', NearIntersectionObserver);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  resizeObservers.length = 0;
  scrollIntoView.mockClear();
  apiGet.mockReset();
  apiGet.mockImplementation(async () => {
    throw new Error('unexpected');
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

describe('a file-level landing whose section is not drawn yet waits 50ms', () => {
  it('control: no input: it lands after 50ms and follows the content resizing', async () => {
    await selectWhileNotDrawn();
    await appear();
    await sleep(20);
    expect(scrollIntoView).not.toHaveBeenCalled();
    await sleep(40);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    act(() => resizeAll());
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  for (const [type, init] of [
    ['wheel', {}],
    ['touchstart', {}],
    ['pointerdown', {}],
    ['keydown', { key: 'j' }],
  ] as const) {
    it(`${type}${'key' in init ? ` (${init.key})` : ''} during the wait: neither lands nor follows`, async () => {
      await selectWhileNotDrawn();
      await appear();
      await sleep(20);
      await input(type, init);
      await sleep(100);
      expect(scrollIntoView).not.toHaveBeenCalled();
      act(() => resizeAll());
      expect(scrollIntoView).not.toHaveBeenCalled();
    });
  }

  it('a modifier key alone does not cancel the wait: it lands after 50ms (like §16)', async () => {
    await selectWhileNotDrawn();
    await appear();
    await sleep(20);
    await input('keydown', { key: 'Shift' });
    await sleep(40);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('a modifier key alone is only ignored: a wheel after it still cancels the wait', async () => {
    await selectWhileNotDrawn();
    await appear();
    await sleep(20);
    await input('keydown', { key: 'Shift' });
    await input('wheel');
    await sleep(100);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  describe('a kept draft\'s editor (what the §16 landing ignores)', () => {
    /** An editor in the pane, as the draft's would be (`data-draft-root` around `data-comment-editor`). */
    const addEditor = () => {
      const root = document.createElement('div');
      root.setAttribute('data-draft-root', '');
      const editor = document.createElement('div');
      editor.setAttribute('data-comment-editor', '');
      const field = document.createElement('textarea');
      editor.append(field);
      root.append(editor);
      pane().append(root);
      return field;
    };
    const inField = (field: HTMLElement, type: string, init: KeyboardEventInit = {}) =>
      act(async () => {
        field.dispatchEvent(type === 'keydown' ? new KeyboardEvent(type, { bubbles: true, ...init }) : new Event(type, { bubbles: true }));
      });

    it('a key or a click inside it does not cancel the wait', async () => {
      await selectWhileNotDrawn();
      const field = addEditor();
      await appear();
      expect(pane().contains(field)).toBe(true);
      await sleep(20);
      await inField(field, 'keydown', { key: 'a' });
      await inField(field, 'pointerdown');
      await sleep(40);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
    });

    for (const key of ['Tab', 'PageDown', 'PageUp']) {
      it(`${key} inside it cancels the wait`, async () => {
        await selectWhileNotDrawn();
        const field = addEditor();
        await appear();
        await sleep(20);
        await inField(field, 'keydown', { key });
        await sleep(100);
        expect(scrollIntoView).not.toHaveBeenCalled();
      });
    }

    it('a wheel over it cancels the wait', async () => {
      await selectWhileNotDrawn();
      const field = addEditor();
      await appear();
      await sleep(20);
      await inField(field, 'wheel');
      await sleep(100);
      expect(scrollIntoView).not.toHaveBeenCalled();
    });

    it('a key outside it still cancels the wait', async () => {
      await selectWhileNotDrawn();
      addEditor();
      await appear();
      await sleep(20);
      await input('keydown', { key: 'j' });
      await sleep(100);
      expect(scrollIntoView).not.toHaveBeenCalled();
    });
  });

  it('input after the landing started still stops the following (as before)', async () => {
    await selectWhileNotDrawn();
    await appear();
    await sleep(60);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    await input('wheel');
    act(() => resizeAll());
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
});
