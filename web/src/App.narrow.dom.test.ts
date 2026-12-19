// @vitest-environment happy-dom
//
// The narrow-screen Review mode in the real `App` (docs/design.md §92, Issue #1439): under 800px the sidebar, the rails, the right
// panel, the terminal and Commits are not drawn, the diff is Unified, the header is one row, the Files / Threads list is a
// full-screen sheet, Develop is a screen of its own (§98), and the home has no way to create anything. Back at 800px+ it is as it was.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMMITS_BRANCHES, FILES, REPO, SESSION_INFO, SESSIONS, THREADS_OFF_DIFF, THREADS_REVIEWED } from '../.storybook/fixtures';
import { keys } from './api/queries';
import { App } from './App';
import { resetReviewOnlyForTest } from './lib/reviewOnly';
import { selectIsNarrow, selectShownDiffLayout, useAppStore } from './store';
import { giveFilesTreeASize } from './testing/filesTreeSize';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

let app = false;
vi.mock('./lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/tauri')>()),
  isApp: () => app,
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom has no layout: give the Files tree's scroll element a size so its virtualizer (§106) draws rows.
const restoreSize = giveFilesTreeASize();
afterAll(restoreSize);

class FakeEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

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

const get = () => useAppStore.getState();
const $ = (sel: string) => container.querySelector<HTMLElement>(sel);
function setWidth(w: number) {
  window.innerWidth = w;
  act(() => {
    window.dispatchEvent(new Event('resize'));
  });
}
const list = () => $('[data-narrow-list]');
const listOpen = () => list()?.getAttribute('data-open') === 'true';
const listButton = () => $('[data-narrow-header] button[aria-label="Open the list"]') as HTMLButtonElement;
const text = () => container.textContent ?? '';

async function mount(over: Record<string, unknown> = {}, width = 390) {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    const path = url.split('?')[0];
    if (path === `/api/sessions/${SESSION_INFO.id}`) return SESSION_INFO;
    if (path === '/api/sessions') return SESSIONS;
    if (path === '/api/repos') return [REPO];
    if (url.endsWith('/commits')) return COMMITS_BRANCHES;
    if (url.endsWith('/files')) return FILES;
    return new Promise(() => {});
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useAppStore.setState({
    ...useAppStore.getInitialState(),
    selectedSessionId: SESSION_INFO.id,
    sidebarWidth: 320,
    windowWidth: width,
    ...over,
  });
  window.innerWidth = width;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(App)));
  });
  await settle();
}

afterEach(() => {
  app = false;
  act(() => root.unmount());
  container.remove();
});

describe('narrow screen: the layout', () => {
  beforeEach(async () => {
    await mount({ sidebarPanel: 'files', rightPanelTab: 'claude', diffLayout: 'split', terminalOpen: true });
  });

  it('is narrow under 800px and wide from 800px', () => {
    expect(selectIsNarrow(get())).toBe(true);
    setWidth(800);
    expect(selectIsNarrow(get())).toBe(false);
    setWidth(799);
    expect(selectIsNarrow(get())).toBe(true);
  });

  it('draws no rails, no sidebar, no right panel and no terminal, and leaves the saved state alone', () => {
    expect($('[data-sidebar-rail]')).toBeNull();
    expect($('[data-right-rail]')).toBeNull();
    expect($('[data-sidebar-card]')).toBeNull();
    expect($('[role="separator"][aria-label="Resize sidebar"]')).toBeNull();
    expect(container.querySelector('[data-right-panel]:not([data-closed])')).toBeNull();
    expect(get().terminalOpen).toBe(true); // saved, not drawn
    expect(container.querySelector('[aria-label="Resize terminal"]')).toBeNull();
    expect(get().sidebarPanel).toBe('files');
    expect(get().rightPanelTab).toBe('claude');
    setWidth(1600);
    expect($('[data-sidebar-rail]')).not.toBeNull();
    expect($('[data-right-rail]')).not.toBeNull();
    expect($('[data-narrow-list]')).toBeNull();
    expect(get().sidebarPanel).toBe('files');
  });

  it('trims the diff\'s outer margin and sets <html data-narrow>; both go with the width', async () => {
    await settle();
    expect(document.documentElement.hasAttribute('data-narrow')).toBe(true);
    expect($('[class*="scrollContentNarrow"]')).not.toBeNull();
    setWidth(1600);
    expect(document.documentElement.hasAttribute('data-narrow')).toBe(false);
    expect($('[class*="scrollContentNarrow"]')).toBeNull();
    expect($('[class*="scrollContent"]')).not.toBeNull();
  });

  it('marks the narrow Review-only page as used with a mouse (its "+" stays, §107), and no other page', async () => {
    await settle();
    const root = document.documentElement;
    expect(root.hasAttribute('data-narrow-mouse')).toBe(false);
    setWidth(1600);
    resetReviewOnlyForTest(true);
    try {
      setWidth(390);
      expect(root.hasAttribute('data-narrow')).toBe(true);
      expect(root.hasAttribute('data-narrow-mouse')).toBe(true);
      setWidth(1600);
      expect(root.hasAttribute('data-narrow-mouse')).toBe(false);
    } finally {
      resetReviewOnlyForTest();
    }
  });

  it('shows Unified without touching the saved layout, and the saved one again when wide', () => {
    expect(get().diffLayout).toBe('split');
    expect(selectShownDiffLayout(get())).toBe('unified');
    setWidth(1600);
    expect(selectShownDiffLayout(get())).toBe('split');
  });

  it('draws a one-row header with the list button, the name, Review and the menu, and no desktop controls', () => {
    const bar = $('[data-narrow-header]')!;
    expect(bar).not.toBeNull();
    expect(listButton()).not.toBeNull();
    expect(bar.querySelector('button[aria-label="More"]')).not.toBeNull();
    expect(bar.textContent).toContain('Review');
    for (const label of ['Settings', 'Unified view', 'Open in Develop', 'Viewed patterns', 'Merge', 'Develop']) {
      expect(bar.querySelector(`[aria-label="${label}"]`), label).toBeNull();
    }
    expect(bar.querySelector('[data-mode]')).toBeNull();
    setWidth(1600);
    expect($('[data-narrow-header]')).toBeNull();
    expect($('[data-mode]')).not.toBeNull(); // the desktop header has the mode toggle
  });

  it('puts Refresh and hide Viewed in the menu, and the title opens the sessions sheet, which has no New session', async () => {
    act(() => ($('[data-narrow-header] button[aria-label="More"]') as HTMLButtonElement).click());
    const rows = [...document.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent);
    expect(rows).toHaveLength(2); // switching is the title's, not a menu row
    expect(rows[0]).toContain('Refresh');
    expect(rows[1]).toContain('Hide viewed');
    const hide = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((e) => e.textContent?.includes('Hide viewed'))!;
    act(() => hide.click());
    expect(get().hideViewed).toBe(true);
    const title = $('[data-narrow-header] button[aria-haspopup="dialog"]') as HTMLButtonElement;
    expect(title.getAttribute('aria-label')).toMatch(/^Switch session \(.+\)$/);
    act(() => title.click());
    await settle();
    expect($('[role="dialog"][aria-label="Session"]')).not.toBeNull();
    expect(text()).not.toContain('New session');
  });

  it('does not fix the window to Review: the mode toggle is in the list (§98), and Develop can be entered', async () => {
    expect(get().fixedMode).toBeNull();
    act(() => get().setNarrowListOpen(true));
    const toggle = list()!.querySelector<HTMLElement>('button[aria-label="Develop mode"]');
    expect(toggle).not.toBeNull();
    act(() => toggle!.click());
    expect(get().appMode).toBe('develop');
    await settle();
    expect($('[data-narrow-develop]')).not.toBeNull();
    expect($('[data-narrow-header]')).toBeNull();
    setWidth(1600);
    expect(get().appMode).toBe('develop');
    expect($('[data-narrow-develop]')).toBeNull();
  });
});

describe('narrow screen: the list', () => {
  beforeEach(async () => {
    await mount();
    act(() => qc.setQueryData(keys.threads(SESSION_INFO.id), THREADS_REVIEWED));
    await settle();
  });

  it('is closed at first, opens with the header button and closes with its own button', () => {
    expect(listOpen()).toBe(false);
    act(() => listButton().click());
    expect(listOpen()).toBe(true);
    expect(list()!.querySelectorAll('[role="tab"]').length).toBeGreaterThan(0);
    act(() => (list()!.querySelector('button[aria-label="Close the list"]') as HTMLButtonElement).click());
    expect(listOpen()).toBe(false);
  });

  it('has the Files tab and, for a pull request session, the Threads tab; the tab is not saved', () => {
    act(() => listButton().click());
    const tabs = [...list()!.querySelectorAll('[role="tab"]')].map((e) => e.textContent);
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toMatch(/^Files\d+\/\d+$/); // the sidebar heading's viewed/total
    expect(tabs[1]).toMatch(/^Threads\d+$/); // New
    expect(Number(tabs[1]!.slice('Threads'.length))).toBeGreaterThan(0);
    act(() => ([...list()!.querySelectorAll<HTMLElement>('[role="tab"]')][1]!).click());
    expect(get().narrowListTab).toBe('threads');
    expect(get().sidebarPanel).toBe('files');
    expect(JSON.stringify(localStorage)).not.toContain('narrowList');
  });

  it('closes when a thread is chosen in the Threads tab', async () => {
    act(() => listButton().click());
    act(() => ([...list()!.querySelectorAll<HTMLElement>('[role="tab"]')][1]!).click());
    // r6 is the file-level thread on ToastStack.tsx, which the diff has: choosing it makes a selection.
    const item = list()!.querySelector<HTMLElement>('[data-thread-item="r6"]');
    expect(item).not.toBeNull();
    act(() => item!.click());
    await settle();
    expect(get().selection.path).toBe('web/src/components/Toast/ToastStack.tsx');
    expect(listOpen()).toBe(false);
  });

  it('goes to the list\'s Threads tab for a thread the diff does not have, and keeps the saved sidebar panel', async () => {
    const off = THREADS_OFF_DIFF.threads.filter((t) => t.path.includes('oldPanel'));
    act(() => {
      useAppStore.setState({ sidebarPanel: 'calls' });
      qc.setQueryData(keys.threads(SESSION_INFO.id), { ...THREADS_OFF_DIFF, threads: off });
    });
    await settle();
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }));
    });
    await settle();
    expect(listOpen()).toBe(true);
    expect(get().narrowListTab).toBe('threads');
    expect(get().sidebarPanel).toBe('calls');
  });

  it('focuses the shown tab when it opens, closes with Esc, and gives the focus to the diff', () => {
    act(() => listButton().click());
    expect(document.activeElement).toBe(list()!.querySelector('[role="tab"][aria-selected="true"]'));
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(listOpen()).toBe(false);
    expect(document.activeElement).toBe($('[data-diff-scroll]'));
  });

  it('ignores u, comma and g (no layout flip, no stranded settings, no Commits)', () => {
    const saved = get().diffLayout;
    for (const key of ['u', ',', 'g']) {
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      });
    }
    expect(get().diffLayout).toBe(saved);
    expect(get().settingsOpen).toBe(false);
    expect(get().view).toBe('changes');
  });

  it('closes when a file is chosen and jumps to it; stays open on a click that chooses nothing', () => {
    act(() => listButton().click());
    const row = [...list()!.querySelectorAll<HTMLElement>('span')].find((e) => e.textContent === 'HelpOverlay.tsx');
    expect(row).toBeDefined();
    // A folder row only opens or closes the folder: no selection, so the list stays.
    const nonce = get().selection.nonce;
    const folder = [...list()!.querySelectorAll<HTMLElement>('span')].find((e) => ['web', 'src', 'components', 'web/src/components'].includes(e.textContent ?? ''));
    expect(folder).toBeDefined();
    act(() => folder!.click());
    expect(get().selection.nonce).toBe(nonce);
    expect(listOpen()).toBe(true);
    act(() => folder!.click()); // back open, so the file row is there
    const fileRow = [...list()!.querySelectorAll<HTMLElement>('span')].find((e) => e.textContent === 'HelpOverlay.tsx')!;
    act(() => fileRow.click());
    expect(get().selection.path).toBe('web/src/components/HelpOverlay/HelpOverlay.tsx');
    expect(listOpen()).toBe(false);
  });

  it('closes the session sheet first on Esc, and the list on the next', async () => {
    act(() => listButton().click());
    act(() => ($('[data-narrow-header] button[aria-haspopup="dialog"]') as HTMLButtonElement).click());
    await settle();
    expect($('[role="dialog"][aria-label="Session"]')).not.toBeNull();
    const esc = () =>
      act(() => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
    esc();
    expect($('[role="dialog"][aria-label="Session"]')).toBeNull();
    expect(listOpen()).toBe(true);
    esc();
    expect(listOpen()).toBe(false);
  });

  it('closes when the window widens', () => {
    act(() => listButton().click());
    expect(listOpen()).toBe(true);
    setWidth(1600);
    expect(get().narrowListOpen).toBe(false);
  });

  it('shows Changes where Commits was being looked at, without a trace of the graph', async () => {
    act(() => get().setView('commits'));
    await settle();
    expect(get().view).toBe('changes');
    expect($('[data-commit-graph]')).toBeNull();
  });
});

describe('narrow screen: the home', () => {
  it('lists the sessions and has no way to create or manage anything', async () => {
    await mount({ selectedSessionId: null });
    await settle();
    expect($('[role="listbox"]')).not.toBeNull();
    expect(text()).not.toContain('New session');
    expect(container.querySelector('[aria-label^="New session in"]')).toBeNull();
    expect(container.querySelector('[aria-label="Repository settings"]')).toBeNull();
    expect(container.querySelector('[aria-label^="Delete repository"]')).toBeNull();
    expect($('[data-narrow-header]')).toBeNull();
  });

  it('has the Review | Develop toggle on the home, and it goes to the narrow Develop', async () => {
    await mount({ selectedSessionId: null });
    await settle();
    const toggle = $('button[aria-label="Develop mode"]');
    expect(toggle).not.toBeNull();
    act(() => toggle!.click());
    await settle();
    expect(get().appMode).toBe('develop');
    expect($('[data-narrow-develop]')).not.toBeNull();
  });

  it('keeps the New session row on a wide window', async () => {
    await mount({ selectedSessionId: null }, 1600);
    await settle();
    expect(text()).toContain('New session');
  });
});

describe('narrow screen: the mode round trip', () => {
  const storedMode = () => (JSON.parse(localStorage.getItem('serpiff-ui-state') ?? '{}') as { state?: { appMode?: string } }).state?.appMode;

  it('keeps the mode chosen on the narrow screen when it widens, and Develop when it narrows', async () => {
    await mount({ appMode: 'develop' }, 1600);
    setWidth(390);
    expect(get().appMode).toBe('develop');
    expect(get().fixedMode).toBeNull();
    setWidth(1600);
    expect(get().appMode).toBe('develop');
    expect(storedMode()).toBe('develop');
  });

  it('keeps Review as Review', async () => {
    await mount({ appMode: 'review' }, 1600);
    setWidth(390);
    setWidth(1600);
    expect(get().appMode).toBe('review');
    expect(get().fixedMode).toBeNull();
    expect(storedMode()).toBe('review');
  });

  it('leaves a window the app fixed alone', async () => {
    await mount({ appMode: 'develop', fixedMode: 'develop' }, 1600);
    setWidth(390);
    expect(get().fixedMode).toBe('develop');
    setWidth(1600);
    expect(get().fixedMode).toBe('develop');
  });
});

describe('the app (Tauri) is never narrow', () => {
  it('keeps the desktop layout at 640 CSS px (zoomed) and does not fix the window to a mode', async () => {
    app = true;
    await mount({ sidebarPanel: 'files' }, 640);
    expect(selectIsNarrow(get())).toBe(false);
    expect($('[data-sidebar-rail]')).not.toBeNull();
    expect($('[data-narrow-header]')).toBeNull();
    expect($('[data-narrow-list]')).toBeNull();
    expect(get().fixedMode).toBeNull();
  });
});
