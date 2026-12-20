// @vitest-environment happy-dom
//
// The always-on Ctrl+F listener of `SearchBar` (Issue #147, docs/design.md §20 "キー"): it does not
// open the bar while a truly modal dialog (`aria-modal="true"`) is in the DOM, nor while
// `diffCovered` is set, and does when neither is. The dialogs themselves are not rendered — a bare
// `aria-modal` element in the document stands in for them (that is all the listener looks at for
// modal dialogs).
// The anchor (#793): the bar's inline `top`/`right`/`max-width` come from `.headerRoot`'s and
// `.headerBar`'s rects (rects are stubbed — happy-dom does no layout).
// Same raw `createRoot` setup as the other dom tests; the API is mocked, the search contexts are stubs.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SearchCurrentNav, SearchResults } from '../../lib/useSearch';
import { useAppStore } from '../../store';
import { SearchBar } from './SearchBar';
import { SearchCurrentNavContext, SearchResultsContext } from './searchContextValue';

vi.mock('../../lib/platform', () => ({ isMac: false }));
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: () => Promise.resolve([]),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const results = {
  matches: [],
  total: 0,
  truncated: false,
  error: null,
  currentKey: null,
  currentNumber: null,
} as unknown as SearchResults;
const nav = { next: () => null, prev: () => null } as unknown as SearchCurrentNav;

let container: HTMLDivElement;
let root: Root;
let dialog: HTMLElement | null = null;

function pressCtrlF(): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true });
  act(() => {
    window.dispatchEvent(e);
  });
  return e;
}

function pressF3(): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key: 'F3', code: 'F3', bubbles: true, cancelable: true });
  act(() => {
    window.dispatchEvent(e);
  });
  return e;
}

function addDialog(role: string, ariaModal: string | null) {
  dialog = document.createElement('div');
  dialog.setAttribute('role', role);
  if (ariaModal !== null) dialog.setAttribute('aria-modal', ariaModal);
  document.body.appendChild(dialog);
}

beforeEach(() => {
  useAppStore.setState({ searchOpen: false, conversationDialogOpen: false, checkDialogRunId: null, helpOpen: false });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: results },
          createElement(SearchCurrentNavContext.Provider, { value: nav }, createElement(SearchBar, { sessionId: 1, scrollElRef: { current: null } })),
        ),
      ),
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  dialog?.remove();
  dialog = null;
});

describe('SearchBar Ctrl+F', () => {
  it('opens the bar and takes the key when nothing is open', () => {
    const e = pressCtrlF();
    expect(useAppStore.getState().searchOpen).toBe(true);
    expect(e.defaultPrevented).toBe(true);
  });

  it('does not open while an aria-modal dialog is in the DOM (a picker with no store flag)', () => {
    addDialog('dialog', 'true');
    const e = pressCtrlF();
    expect(useAppStore.getState().searchOpen).toBe(false);
    expect(e.defaultPrevented).toBe(false);
  });

  it('does not open while an aria-modal alertdialog is in the DOM', () => {
    addDialog('alertdialog', 'true');
    pressCtrlF();
    expect(useAppStore.getState().searchOpen).toBe(false);
  });

  it('opens again once the modal dialog is gone', () => {
    addDialog('dialog', 'true');
    pressCtrlF();
    dialog?.remove();
    pressCtrlF();
    expect(useAppStore.getState().searchOpen).toBe(true);
  });

  it('still opens under a role="dialog" without aria-modal, or aria-modal="false"', () => {
    addDialog('dialog', null);
    pressCtrlF();
    expect(useAppStore.getState().searchOpen).toBe(true);
    act(() => useAppStore.setState({ searchOpen: false }));
    dialog?.setAttribute('aria-modal', 'false');
    pressCtrlF();
    expect(useAppStore.getState().searchOpen).toBe(true);
  });

  it('does not open while the diff is covered (conversation dialog)', () => {
    act(() => useAppStore.setState({ conversationDialogOpen: true }));
    pressCtrlF();
    expect(useAppStore.getState().searchOpen).toBe(false);
  });

  it('does not open while the diff is covered (check run dialog)', () => {
    act(() => useAppStore.setState({ checkDialogRunId: 7 }));
    pressCtrlF();
    expect(useAppStore.getState().searchOpen).toBe(false);
  });

  it('is decided by the DOM, not a store flag: helpOpen without an aria-modal element still opens', () => {
    act(() => useAppStore.setState({ helpOpen: true }));
    pressCtrlF();
    expect(useAppStore.getState().searchOpen).toBe(true);
  });

  it('swallows F3 when nothing is open', () => {
    expect(pressF3().defaultPrevented).toBe(true);
  });

  it('leaves F3 alone while an aria-modal dialog is in the DOM', () => {
    addDialog('dialog', 'true');
    expect(pressF3().defaultPrevented).toBe(false);
  });
});

function rect(r: { top: number; left: number; right: number; height: number }): DOMRect {
  return { ...r, bottom: r.top + r.height, width: r.right - r.left, x: r.left, y: r.top, toJSON: () => ({}) } as DOMRect;
}

describe('SearchBar anchor', () => {
  function mount() {
    const rootEl = document.createElement('div');
    rootEl.getBoundingClientRect = () => rect({ top: 10, left: 200, right: 700, height: 32 });
    document.body.appendChild(rootEl);
    const r = createRoot(rootEl);
    const render = (headerBarEl: HTMLDivElement | null) =>
      act(() => {
        r.render(
          createElement(
            QueryClientProvider,
            { client: new QueryClient() },
            createElement(
              SearchResultsContext.Provider,
              { value: results },
              createElement(
                SearchCurrentNavContext.Provider,
                { value: nav },
                createElement(SearchBar, { sessionId: 1, scrollElRef: { current: null }, headerBarEl }),
              ),
            ),
          ),
        );
      });
    return {
      rootEl,
      render,
      cleanup: () => {
        act(() => r.unmount());
        rootEl.remove();
      },
    };
  }

  function headerBar(r = { top: 0, left: 0, right: 1000, height: 52 }) {
    const el = document.createElement('div');
    el.getBoundingClientRect = () => rect(r);
    return el;
  }

  it('anchors the bar 14px inside the header bar’s right edge, centered on it', () => {
    const { rootEl, render, cleanup } = mount();
    try {
      render(headerBar());
      act(() => useAppStore.setState({ searchOpen: true }));
      const bar = rootEl.firstElementChild as HTMLElement;
      // bar right edge: 1000 - 14 = 986; root.right = 700 -> right = 700 - 986
      expect(bar.style.right).toBe('-286px');
      // header center 26, root.top 10 -> 16, minus half the bar's 36px height
      expect(bar.style.top).toBe('-2px');
      // 986 - (0 + 14)
      expect(bar.style.maxWidth).toBe('972px');
    } finally {
      cleanup();
    }
  });

  it('measures nothing without a header bar element (CSS fallback applies)', () => {
    const { rootEl, render, cleanup } = mount();
    try {
      render(null);
      act(() => useAppStore.setState({ searchOpen: true }));
      const bar = rootEl.firstElementChild as HTMLElement;
      expect(bar.style.right).toBe('');
      expect(bar.style.maxWidth).toBe('');
    } finally {
      cleanup();
    }
  });

  it('measures once the element arrives after search is already open (fresh HeaderBar mount)', () => {
    const { rootEl, render, cleanup } = mount();
    try {
      act(() => useAppStore.setState({ searchOpen: true }));
      render(null);
      const bar = rootEl.firstElementChild as HTMLElement;
      expect(bar.style.right).toBe('');
      render(headerBar());
      expect(bar.style.right).toBe('-286px');
      expect(bar.style.maxWidth).toBe('972px');
    } finally {
      cleanup();
    }
  });

  it('recomputes when a ResizeObserver fires', () => {
    const original = globalThis.ResizeObserver;
    let fire: (() => void) | null = null;
    globalThis.ResizeObserver = class {
      constructor(cb: () => void) {
        fire = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const { rootEl, render, cleanup } = mount();
    try {
      let right = 1000;
      const el = document.createElement('div');
      el.getBoundingClientRect = () => rect({ top: 0, left: 0, right, height: 52 });
      render(el);
      act(() => useAppStore.setState({ searchOpen: true }));
      const bar = rootEl.firstElementChild as HTMLElement;
      expect(bar.style.maxWidth).toBe('972px');
      right = 800;
      act(() => fire?.());
      expect(bar.style.maxWidth).toBe('772px');
      expect(bar.style.right).toBe('-86px');
    } finally {
      cleanup();
      globalThis.ResizeObserver = original;
    }
  });
});
