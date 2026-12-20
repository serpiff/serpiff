// @vitest-environment happy-dom
//
// docs/design.md §105: a file that has never been near the viewport and is not selected is a light shell, not a
// `FileDiffSection`; it turns real when it comes near (one IntersectionObserver for all shells) or is selected, and then
// stays real. The swap replaces the element, so the pane's height compensation follows it.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow, FileDiff, FileEntry } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { fileDomId } from '../../lib/domId';
import { estimateDisplayedRows } from '../../lib/estimateRows';
import { selectShownDiffLayout, useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FooterSlotContext } from './footerSlotContext';
import { HeaderSlotContext } from './headerSlotContext';
import { DiffView } from './DiffView';
import { ROW_HEIGHT } from './SplitDiff';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

// Counts every render of a file section (one `FileHeader` per section render), by path.
const headerRenders = new Map<string, number>();
vi.mock('./FileHeader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileHeader')>();
  const { createElement: h } = await import('react');
  return {
    ...actual,
    FileHeader: (props: { entry: { path: string } }) => {
      headerRenders.set(props.entry.path, (headerRenders.get(props.entry.path) ?? 0) + 1);
      return h(actual.FileHeader as never, props as never);
    },
  };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
class FakeEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

// An IntersectionObserver the test drives by hand.
type LiveIo = { cb: IntersectionObserverCallback; ob: IntersectionObserver; target: Element; margin: string };
let liveIo: LiveIo[] = [];
class FakeIntersectionObserver {
  private cb: IntersectionObserverCallback;
  private margin: string;
  constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
    this.cb = cb;
    this.margin = opts?.rootMargin ?? '';
  }
  observe(target: Element) {
    liveIo.push({ cb: this.cb, ob: this as unknown as IntersectionObserver, target, margin: this.margin });
  }
  unobserve(target: Element) {
    liveIo = liveIo.filter((l) => !(l.ob === (this as unknown as IntersectionObserver) && l.target === target));
  }
  disconnect() {
    liveIo = liveIo.filter((l) => l.ob !== (this as unknown as IntersectionObserver));
  }
  takeRecords() {
    return [];
  }
}
/** DiffView's shared shell observer's entries, for the given paths (a shell is the observed element). */
const isShellObserved = (l: LiveIo) => l.target.hasAttribute('data-shell-path');
async function reportShell(paths: string[], isIntersecting: boolean) {
  await act(async () => {
    for (const l of [...liveIo].filter(isShellObserved)) {
      if (!paths.includes((l.target as HTMLElement).dataset.shellPath!)) continue;
      l.cb([{ isIntersecting, target: l.target } as IntersectionObserverEntry], l.ob);
    }
  });
}

// A ResizeObserver the test drives by hand.
type LiveRo = { cb: ResizeObserverCallback; targets: Set<Element> };
let liveRo: LiveRo[] = [];
class FakeResizeObserver {
  private rec: LiveRo;
  constructor(cb: ResizeObserverCallback) {
    this.rec = { cb, targets: new Set() };
    liveRo.push(this.rec);
  }
  observe(target: Element) {
    this.rec.targets.add(target);
  }
  unobserve(target: Element) {
    this.rec.targets.delete(target);
  }
  disconnect() {
    this.rec.targets.clear();
    liveRo = liveRo.filter((r) => r !== this.rec);
  }
}
async function resize(target: Element, height: number) {
  await act(async () => {
    for (const r of [...liveRo].filter((x) => x.targets.has(target))) {
      r.cb([{ target, borderBoxSize: [{ blockSize: height, inlineSize: 800 }], contentRect: { height } } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    }
  });
}

/** One callback with several targets (one ResizeObserver batch); each target goes to the observers that watch it. */
async function resizeBatch(batch: Array<[Element, number]>) {
  await act(async () => {
    for (const r of liveRo) {
      const mine = batch.filter(([target]) => r.targets.has(target));
      if (mine.length === 0) continue;
      r.cb(
        mine.map(([target, height]) => ({ target, borderBoxSize: [{ blockSize: height, inlineSize: 800 }], contentRect: { height } }) as unknown as ResizeObserverEntry),
        {} as ResizeObserver,
      );
    }
  });
}

// happy-dom has no layout: the pane is scrolled to 1000px (writable), the sections sit at the top.
let paneScrollTop = 1000;
Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
  configurable: true,
  get(this: HTMLElement) {
    return this.hasAttribute('data-diff-scroll') ? paneScrollTop : 0;
  },
  set(this: HTMLElement, v: number) {
    if (this.hasAttribute('data-diff-scroll')) paneScrollTop = v;
  },
});
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 });
let headerPx = 0;
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
  configurable: true,
  get(this: HTMLElement) {
    return this.hasAttribute('data-file-header') ? headerPx : 0;
  },
});
let sectionTop = 0;
Object.defineProperty(HTMLElement.prototype, 'offsetTop', { configurable: true, get: () => sectionTop });
Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });

const fileEntry = (path: string): FileEntry => ({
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
});
const PATHS = ['a.ts', 'b.ts', 'c.ts'];
let files: FileEntry[] = [];
const rows: DiffRow[] = [{ left: { number: 1, text: 'old' }, right: { number: 1, text: 'new' }, kind: 'modified' }];
const diff: FileDiff = { rows, added: 1, removed: 1, binary: false, too_large: false, head_sha: 'h', decls: null, decls_unavailable: null };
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

async function mount(resetKey?: string) {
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
                createElement(DiffSourceProvider, { readOnly: false, commit: null, snapshot: null } as never, createElement(DiffView, { sessionId: 1, resetKey })),
              ),
            ),
          ),
        ),
      ),
    );
  });
  await settle();
}

const sectionOf = (p: string) => container.querySelector<HTMLElement>(`#${CSS.escape(fileDomId(p))}`)!;
const isShell = (p: string) => sectionOf(p).hasAttribute('data-shell-path');
const isReal = (p: string) => sectionOf(p).querySelector('[data-file-header]') !== null;
const select = (path: string) =>
  act(async () => {
    useAppStore.setState({ selection: { path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: useAppStore.getState().selection.nonce + 1 } });
  });
const diffRequests = () => apiGet.mock.calls.map(([u]) => u).filter((u) => u.includes('/diff/'));

beforeEach(() => {
  liveIo = [];
  liveRo = [];
  paneScrollTop = 1000;
  headerPx = 0;
  sectionTop = 0;
  headerRenders.clear();
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return session;
    if (url === '/api/sessions/1/files') return files;
    if (url.includes('/diff/')) return diff;
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), session);
  files = PATHS.map(fileEntry);
  qc.setQueryData(keys.files(1), files);
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  useAppStore.setState({
    selectedSessionId: 1,
    peekRequest: null,
    hideViewed: false,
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

describe('lazy file sections (§105)', () => {
  it('draws a far file as a shell (same id, no diff request) and a real section once it comes near', async () => {
    await mount();
    for (const p of PATHS) {
      expect(isShell(p)).toBe(true);
      expect(isReal(p)).toBe(false);
    }
    expect(diffRequests()).toEqual([]);
    // The one shared observer, with the same margin as the fetch latch.
    expect(liveIo.filter(isShellObserved).map((l) => l.margin)).toEqual(['400px 0px', '400px 0px', '400px 0px']);
    expect(new Set(liveIo.filter(isShellObserved).map((l) => l.ob)).size).toBe(1);

    await reportShell(['b.ts'], true);
    expect(isReal('b.ts')).toBe(true);
    expect(isShell('b.ts')).toBe(false);
    expect(isShell('a.ts')).toBe(true);
    expect(isShell('c.ts')).toBe(true);
    // The shell observer already said "near": the diff is asked for without waiting for the section's own observer.
    expect(diffRequests()).toEqual(['/api/sessions/1/diff/b.ts']);
  });

  it('takes a shell out of the observer when it turns real or goes away', async () => {
    await mount();
    const observedShells = () => liveIo.filter(isShellObserved).map((l) => (l.target as HTMLElement).dataset.shellPath);
    expect(observedShells().sort()).toEqual(PATHS);
    await select('c.ts'); // made real by the selection
    expect(observedShells().sort()).toEqual(['a.ts', 'b.ts']);
    // `h` hides a viewed file: its shell leaves too.
    files = files.map((f) => (f.path === 'a.ts' ? { ...f, viewed: true } : f));
    await act(async () => {
      useAppStore.setState({ hideViewed: true });
      qc.setQueryData(keys.files(1), files);
    });
    expect(observedShells()).toEqual(['b.ts']);
  });

  it('does not skip the wait for a file that was real without a body (collapsed) when it is opened later', async () => {
    files = [{ ...fileEntry('a.ts'), collapsed: true }, fileEntry('b.ts'), fileEntry('c.ts')];
    qc.setQueryData(keys.files(1), files);
    await mount();
    await reportShell(['a.ts'], true);
    expect(isReal('a.ts')).toBe(true);
    files = files.map((f) => (f.path === 'a.ts' ? { ...f, collapsed: false } : f));
    await act(async () => {
      qc.setQueryData(keys.files(1), files);
    });
    await settle();
    expect(diffRequests()).toEqual([]); // its own observer has not said "near"
  });

  it('asks for the diff of a section made real by the observer only on its first mount', async () => {
    await mount();
    await reportShell(['a.ts'], true);
    await settle();
    expect(diffRequests()).toEqual(['/api/sessions/1/diff/a.ts']);
    // Hidden and shown again: a remount waits for its own observer (no request, the diff is cached anyway).
    files = files.map((f) => (f.path === 'a.ts' ? { ...f, viewed: true } : f));
    await act(async () => {
      useAppStore.setState({ hideViewed: true });
      qc.setQueryData(keys.files(1), files);
    });
    apiGet.mockClear();
    qc.removeQueries({ queryKey: keys.fileDiff(1, 'a.ts') });
    await act(async () => {
      useAppStore.setState({ hideViewed: false });
    });
    await settle();
    expect(isReal('a.ts')).toBe(true);
    expect(diffRequests()).toEqual([]);
  });

  it('draws the selected file as a real section without waiting for the observer', async () => {
    await mount();
    expect(isShell('c.ts')).toBe(true);
    await select('c.ts');
    expect(isReal('c.ts')).toBe(true);
    expect(isShell('a.ts')).toBe(true);
    expect(isShell('b.ts')).toBe(true);
    expect(diffRequests()).toEqual(['/api/sessions/1/diff/c.ts']);
  });

  it('keeps a file real once it was, however far it gets', async () => {
    await mount();
    await reportShell(['a.ts'], true);
    await select('c.ts');
    await select('b.ts');
    expect(PATHS.every(isReal)).toBe(true);
    // Nothing of them is observed as a shell any more, so no report can bring one back.
    expect(liveIo.filter(isShellObserved)).toEqual([]);
    await reportShell(PATHS, false);
    expect(PATHS.every(isReal)).toBe(true);
  });

  it('drops the real files and draws shells again when the sections key changes (resetKey)', async () => {
    await mount('one');
    await reportShell(['a.ts', 'b.ts'], true);
    expect(isReal('a.ts') && isReal('b.ts')).toBe(true);
    await mount('two');
    expect(PATHS.every(isShell)).toBe(true);
  });

  it('draws a peek landing file as a real section at once', async () => {
    await mount();
    await act(async () => {
      useAppStore.setState({ peekRequest: { anchor: { path: 'b.ts' } } as never });
    });
    expect(isReal('b.ts')).toBe(true);
    expect(isShell('a.ts')).toBe(true);
  });

  it('gives a shell the height of its header plus the placeholder estimate (the header alone when collapsed)', async () => {
    files = [fileEntry('a.ts'), { ...fileEntry('b.ts'), collapsed: true }, fileEntry('c.ts')];
    qc.setQueryData(keys.files(1), files);
    await mount();
    const layout = selectShownDiffLayout(useAppStore.getState());
    const body = estimateDisplayedRows(fileEntry('a.ts'), layout) * ROW_HEIGHT;
    expect(sectionOf('a.ts').style.height).toBe(`calc(2px + var(--shell-header-height, 40px) + ${body}px)`);
    expect(sectionOf('b.ts').style.height).toBe('calc(2px + var(--shell-header-height, 40px) + 0px)');
  });

  it('compensates scrollTop for the height change when a shell above the viewport turns real', async () => {
    await mount();
    const shell = sectionOf('a.ts');
    await resize(shell, 300); // the baseline the shell has
    await reportShell(['a.ts'], true);
    const section = sectionOf('a.ts');
    expect(section).not.toBe(shell);
    await resize(section, 500); // the real section is 200px taller, entirely above the 1000px scroll offset
    expect(paneScrollTop).toBe(1200);
  });

  it('does not compensate for a swap below the viewport top', async () => {
    paneScrollTop = 100;
    sectionTop = 700; // below the 100 + 600 viewport
    await mount();
    const shell = sectionOf('b.ts');
    await resize(shell, 300);
    await reportShell(['b.ts'], true);
    await resize(sectionOf('b.ts'), 500);
    expect(paneScrollTop).toBe(100);
  });

  it('does not compensate a straddling section that grows after its placeholder was replaced at the same height (#1561)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return session;
      if (url === '/api/sessions/1/files') return files;
      if (url.includes('/diff/')) {
        await gate;
        return diff;
      }
      throw new Error(`unexpected ${url}`);
    });
    paneScrollTop = 100;
    await mount();
    await resize(sectionOf('b.ts'), 300);
    await select('b.ts'); // real section, its diff still loading: the placeholder is on show
    const section = sectionOf('b.ts');
    await resize(section, 300); // the shell's height again: no change, records the placeholder's mark
    const marker = section.querySelector('[data-estimated-height]')!;
    expect(marker).not.toBeNull();
    release();
    await settle();
    expect(marker.isConnected).toBe(false);
    await resize(marker, 0); // the placeholder left; the real content has the same height, so the section itself is not reported
    await resize(section, 500); // later, a gap opens while the section straddles the viewport top
    expect(paneScrollTop).toBe(100);
  });

  it.each([['section first', false], ['marker first', true]])('compensates by the previous mark when the section and the left placeholder are reported in one batch, in either order (#1561) — %s', async (_name, markerFirst) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return session;
      if (url === '/api/sessions/1/files') return files;
      if (url.includes('/diff/')) {
        await gate;
        return diff;
      }
      throw new Error(`unexpected ${url}`);
    });
    paneScrollTop = 100;
    await mount();
    await resize(sectionOf('b.ts'), 300);
    await select('b.ts'); // real section, its diff still loading: the placeholder is on show
    const section = sectionOf('b.ts');
    await resize(section, 300); // the shell's height again: no change, records the placeholder's mark
    const marker = section.querySelector('[data-estimated-height]')!;
    expect(marker).not.toBeNull();
    release();
    await settle();
    expect(marker.isConnected).toBe(false);
    const entries: Array<[Element, number]> = [[section, 500], [marker, 0]];
    await resizeBatch(markerFirst ? entries.reverse() : entries);
    expect(paneScrollTop).toBe(300); // the old height 300 was an estimate: bottom pinned, +200
    await resize(section, 700); // the mark is now false: a later growth is not compensated
    expect(paneScrollTop).toBe(300);
  });

  it('pins the bottom edge when a shell straddling the viewport top ends inside the viewport and turns real (#1561)', async () => {
    paneScrollTop = 100;
    await mount(); // sections at top 0: the 300px shell's bottom (300) is inside 100 + 600
    const shell = sectionOf('b.ts');
    await resize(shell, 300);
    await reportShell(['b.ts'], true);
    await resize(sectionOf('b.ts'), 500);
    expect(paneScrollTop).toBe(300);
  });

  it('does not compensate for a file that left the list (h) and came back', async () => {
    await mount();
    await resize(sectionOf('a.ts'), 300);
    files = files.map((f) => (f.path === 'a.ts' ? { ...f, viewed: true } : f));
    await act(async () => {
      useAppStore.setState({ hideViewed: true });
      qc.setQueryData(keys.files(1), files);
    });
    await act(async () => {
      useAppStore.setState({ hideViewed: false });
    });
    await resize(sectionOf('a.ts'), 400); // a new baseline, not 100px more than the old one
    expect(paneScrollTop).toBe(1000);
  });

  describe('the shells\' header height variable', () => {
    const headerVar = () => container.querySelector<HTMLElement>('[data-diff-scroll] > div')!.style.getPropertyValue('--shell-header-height');

    it('is not written while there is no real header, then follows the measured header, and stays when none is left', async () => {
      headerPx = 52;
      await mount();
      expect(headerVar()).toBe('');
      await reportShell(['a.ts'], true);
      expect(headerVar()).toBe('52px');
      // The header changes: the value is written again on the next change of the real sections.
      headerPx = 60;
      await reportShell(['b.ts'], true);
      expect(headerVar()).toBe('60px');
      // Every file hidden: no real header, the last value stays.
      files = files.map((f) => ({ ...f, viewed: true }));
      await act(async () => {
        useAppStore.setState({ hideViewed: true });
        qc.setQueryData(keys.files(1), files);
      });
      expect(container.querySelector('[data-file-header]')).toBeNull();
      expect(headerVar()).toBe('60px');
    });

    it('is written again to a content element that does not have it', async () => {
      headerPx = 52;
      await mount();
      await reportShell(['a.ts'], true);
      const content = container.querySelector<HTMLElement>('[data-diff-scroll] > div')!;
      content.style.removeProperty('--shell-header-height'); // as if the pane had been attached anew
      await reportShell(['b.ts'], true);
      expect(headerVar()).toBe('52px');
    });
  });

  it('does not render a real file section again when DiffView renders for another file', async () => {
    await mount();
    await reportShell(['a.ts', 'b.ts'], true);
    await settle();
    const before = new Map(headerRenders);
    await select('c.ts'); // DiffView renders (selection), the other two are not concerned
    await settle();
    expect(headerRenders.get('a.ts')).toBe(before.get('a.ts'));
    expect(headerRenders.get('b.ts')).toBe(before.get('b.ts'));
    expect(headerRenders.get('c.ts')).toBeGreaterThan(0);
  });
});
