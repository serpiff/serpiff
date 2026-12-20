// @vitest-environment happy-dom
//
// The sidebar's three shapes in the real `App` (docs/design.md §13「並べる・重ねる」, Issue #195):
// docked beside the diff, closed, and the floating card — and the ways between them. The pieces
// (the dismissal, the focus return) are in `lib/sidebarCard.dom.test.ts`; this is the whole wiring.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMMITS_BRANCHES, FILES, SESSION_INFO, SETUP_OK } from '../.storybook/fixtures';
import { keys } from './api/queries';
import { App } from './App';
import { selectShownDiffLayout, selectSidebarForm, useAppStore } from './store';
import { giveFilesTreeASize } from './testing/filesTreeSize';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api/client')>()),
  apiGet: (path: string) => apiGet(path),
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
const form = () => selectSidebarForm(get());
const $ = (sel: string) => container.querySelector<HTMLElement>(sel);
const card = () => $('[data-sidebar-card]');
function setWidth(w: number) {
  window.innerWidth = w; // `App` reads it again on mount; `resize` is how the app learns of a change
  act(() => {
    window.dispatchEvent(new Event('resize'));
  });
}
/** A window where even Unified cannot dock the sidebar. The window is never narrower than 800px (§13, §92 below it is the
 * narrow screen), so it takes a wide saved sidebar: 80 (rails) + 600 + 400 (Unified's minimum) > 800. */
function setCardWidth() {
  act(() => useAppStore.setState({ sidebarWidth: 600 }));
  setWidth(800);
}
function press(key: string, target: EventTarget = document.body) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

beforeEach(async () => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === `/api/sessions/${SESSION_INFO.id}`) return SESSION_INFO;
    if (url.endsWith('/commits')) return COMMITS_BRANCHES;
    if (url.endsWith('/files')) return FILES;
    return new Promise(() => {});
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useAppStore.setState({
    ...useAppStore.getInitialState(),
    selectedSessionId: SESSION_INFO.id,
    sidebarWidth: 320,
    commitGraphWidth: 360,
    windowWidth: 1600,
  });
  window.innerWidth = 1600;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(App)));
  });
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('App sidebar', () => {
  it('is docked and open in a wide window, with a resizer', () => {
    expect(form()).toBe('docked');
    expect($('[role="separator"][aria-label="Resize sidebar"]')).not.toBeNull();
    expect(card()).toBeNull();
  });

  it('stays open as a card when the window narrows, in the same place; b closes and saves', () => {
    setCardWidth();
    expect(form()).toBe('card');
    expect(get().sidebarPanel).not.toBeNull();
    expect(card()).not.toBeNull();
    expect(card()!.getAttribute('style')).toBeNull(); // placed by CSS alone, like the docked one: no measured rectangle
    expect($('[role="separator"][aria-label="Resize sidebar"]')).not.toBeNull();
    press('b');
    expect(form()).toBe('closed');
    expect(get().sidebarPanel).toBeNull();
  });

  it('opens the card on start when it is saved open and the window is narrow, and stays closed when saved closed', () => {
    setCardWidth();
    expect(form()).toBe('card');
    act(() => get().closeSidebar());
    setWidth(1600);
    expect(form()).toBe('closed');
    setCardWidth();
    expect(form()).toBe('closed');
  });

  it('keeps the file tree mounted across the shapes: the same rows, and its own state', () => {
    const file = (name: string) => [...container.querySelectorAll<HTMLElement>('span')].find((e) => e.textContent === name);
    const row = file('HelpOverlay.tsx')!;
    const dir = [...container.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent === 'docs')!;
    expect(file('design.md')).toBeDefined();
    act(() => dir.click()); // the tree's own state: `docs` folded
    expect(file('design.md')).toBeUndefined();

    setCardWidth();
    expect(form()).toBe('card');
    expect(file('HelpOverlay.tsx')).toBe(row); // not remounted
    expect(card()!.contains(row)).toBe(true);
    expect(file('design.md')).toBeUndefined(); // the fold survived
  });

  it('closes the card with b and Esc, saving each time', () => {
    setCardWidth();
    for (const close of [
      () => press('b'),
      () => press('Escape'),
    ]) {
      act(() => get().openSidebarPanel('files'));
      expect(form()).toBe('card');
      close();
      expect(form()).toBe('closed');
      expect(get().sidebarPanel).toBeNull();
    }
  });

  // Issue #1167 (docs/design.md §68): the Review sidebar is not on screen in the Develop mode, so its Esc does not
  // close it (and does not stop the Develop screen's own Esc).
  it('does not close the Review card with Esc in the Develop mode', async () => {
    setCardWidth();
    act(() => get().openSidebarPanel('files'));
    expect(form()).toBe('card');
    await act(async () => get().setAppMode('develop'));
    press('Escape');
    expect(get().sidebarPanel).toBe('files');
    await act(async () => get().setAppMode('review'));
    press('Escape');
    expect(get().sidebarPanel).toBeNull();
  });

  it('Esc closes the serp errors dialog opened over the card, not the card (Issue #944)', () => {
    setCardWidth();
    act(() => get().openSidebarPanel('files'));
    expect(form()).toBe('card');
    act(() => get().addCliErrors([{ target: '/a', message: 'boom' }]));
    press('Escape');
    expect(get().cliErrors).toHaveLength(0);
    expect(form()).toBe('card');
  });

  it('opens with the rail icon and b in any width', () => {
    for (const w of [800, 1600]) {
      act(() => useAppStore.setState({ sidebarWidth: w === 800 ? 600 : 320 }));
      setWidth(w);
      act(() => get().closeSidebar());
      act(() => $('[data-sidebar-rail] button[data-rail-panel="files"]')!.click());
      expect(form()).toBe(w === 800 ? 'card' : 'docked');
      press('b');
      expect(form()).toBe('closed');
      press('b');
      expect(form()).toBe(w === 800 ? 'card' : 'docked');
    }
  });

  it('does not close the card when a file is chosen in the tree', () => {
    setCardWidth();
    const row = [...card()!.querySelectorAll<HTMLElement>('span')].find((e) => e.textContent === 'HelpOverlay.tsx');
    expect(row).toBeDefined();
    act(() => row!.click());
    expect(get().selection.path).toBe('web/src/components/HelpOverlay/HelpOverlay.tsx'); // the choice happened
    expect(form()).toBe('card');
  });

  it('counts the graph column on the Commits screen (1560 with the defaults, the two rails included)', () => {
    // Saved Unified (the temporary Unified of a Split has its own tests): 80 + 320 + 400 = 800
    // on Changes, plus the 360 graph column on Commits.
    act(() => useAppStore.setState({ diffLayout: 'unified' }));
    setWidth(1159);
    expect(form()).toBe('docked');
    act(() => get().setView('commits'));
    expect(form()).toBe('card');
    setWidth(1160);
    expect(form()).toBe('docked');
  });

  it('covers the card, the rail, the diff, the header and the footer under a pop-out, without inert, and uncovers them after', () => {
    setCardWidth();
    const covered = () => [card(), $('[data-sidebar-rail]'), $('[class*="headerSlot"]'), $('[class*="footerSlot"]'), $('[class*="diffArea"] [class*="split"] > [class*="root"]')];
    for (const el of covered()) expect(el, 'element present').not.toBeNull();
    act(() => get().setConversationDialogOpen(true));
    for (const el of covered()) {
      expect(el!.getAttribute('data-covered')).toBe('');
      expect(el!.getAttribute('aria-hidden')).toBe('true');
      expect(el!.hasAttribute('inert')).toBe(false);
    }
    expect(container.querySelector('[data-popout]')).not.toBeNull();
    act(() => get().setConversationDialogOpen(false));
    for (const el of covered()) {
      expect(el!.hasAttribute('data-covered')).toBe(false);
      expect(el!.hasAttribute('aria-hidden')).toBe(false);
    }
  });

  it('keeps the pop-out host mounted: opening and closing a dialog adds no direct child to .diffArea (docs/design.md §48「ポップアウトを閉じる速さ」)', () => {
    const children = () => [...$('[class*="diffArea"]')!.children];
    const before = children();
    expect(before.some((c) => c.className.includes('popoutHost'))).toBe(true);
    act(() => get().setConversationDialogOpen(true));
    expect(container.querySelector('[data-popout]')).not.toBeNull();
    const same = () => {
      const now = children();
      expect(now).toHaveLength(before.length);
      now.forEach((c, i) => expect(c).toBe(before[i]));
    };
    same();
    act(() => get().setConversationDialogOpen(false));
    expect(container.querySelector('[data-popout]')).toBeNull();
    same();
  });

  it('keeps the card open when a dialog covers the diff', () => {
    setCardWidth();
    act(() => get().setConversationDialogOpen(true));
    expect(form()).toBe('card');
    act(() => get().setConversationDialogOpen(false));
    expect(form()).toBe('card');
  });

  const popoutButton = () => $('button[aria-label="Open conversation in a dialog"]') as HTMLButtonElement;

  it.each([
    ['docked', 1600],
    ['card', 800],
  ])('returns focus to the pop-out button after a click opens the dialog and Esc closes it, %s (Issue #1052)', (shape, width) => {
    act(() => useAppStore.setState({ sidebarWidth: width === 800 ? 600 : 320 }));
    setWidth(width);
    expect(form()).toBe(shape);
    act(() => get().openSidebarPanel('conversation'));
    const btn = popoutButton();
    expect(btn).not.toBeNull();
    expect(document.activeElement).not.toBe(btn); // a synthetic click() does not focus, the same as a real click in WebKit
    act(() => btn.click());
    const popout = container.querySelector('[data-popout]');
    expect(popout).not.toBeNull();
    expect(document.activeElement).toBe(popout);
    press('Escape');
    expect(container.querySelector('[data-popout]')).toBeNull();
    expect(document.activeElement).toBe(btn);
  });

  it('does not move focus to the Reviewers + when the sidebar switched to Reviewers while the pop-out was open (Issue #1052)', async () => {
    qc.setQueryData(keys.reviewers(SESSION_INFO.id), { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 });
    act(() => get().openSidebarPanel('conversation'));
    act(() => popoutButton().click());
    act(() => get().openSidebarPanel('reviewers'));
    await settle();
    const plus = $('button[aria-label="Request reviewers"]');
    expect(plus).not.toBeNull();
    act(() => get().setConversationDialogOpen(false));
    expect(container.querySelector('[data-popout]')).toBeNull();
    expect(document.activeElement).not.toBe(plus);
  });

  it('leaves focus that moved outside the pop-out where it is when the dialog closes (Issue #1052)', () => {
    act(() => get().openSidebarPanel('conversation'));
    const input = document.createElement('input');
    document.body.appendChild(input);
    try {
      act(() => popoutButton().click());
      expect(container.querySelector('[data-popout]')).not.toBeNull();
      act(() => input.focus());
      expect(document.activeElement).toBe(input);
      act(() => get().setConversationDialogOpen(false));
      expect(container.querySelector('[data-popout]')).toBeNull();
      expect(document.activeElement).toBe(input);
    } finally {
      input.remove();
    }
  });

  it('returns focus to the Reviewers + after a click opens the request dialog and Esc closes it (Issue #1054)', async () => {
    qc.setQueryData(keys.reviewers(SESSION_INFO.id), { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 });
    act(() => get().openSidebarPanel('reviewers'));
    await settle();
    const plus = $('button[aria-label="Request reviewers"]') as HTMLButtonElement;
    expect(plus).not.toBeNull();
    expect(document.activeElement).not.toBe(plus); // a synthetic click() does not focus, the same as WebKit
    await act(async () => plus.click());
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).not.toBe(plus);
    press('Escape');
    await settle();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(plus);
  });

  it('returns focus to the header "…" button after its Keyboard shortcuts row opens the dialog and Esc closes it (Issue #1054)', async () => {
    const more = $('button[aria-label="More actions"]') as HTMLButtonElement;
    expect(more).not.toBeNull();
    await act(async () => more.click());
    const help = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.includes('Keyboard shortcuts'))!;
    expect(help).toBeTruthy();
    await act(async () => help.click());
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    press('Escape');
    await settle();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it('returns focus to the header "…" button after its Setup… row opens the dialog and Esc closes it (Issue #1054)', async () => {
    const more = $('button[aria-label="More actions"]') as HTMLButtonElement;
    expect(more).not.toBeNull();
    await act(async () => more.click());
    const row = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.includes('Setup…'))!;
    expect(row).toBeTruthy();
    await act(async () => row.click());
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    press('Escape');
    await settle();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it('puts the header bar on top, full width, above the sidebar row; the card sits in that row', () => {
    const slot = $('[class*="headerSlot"]')!;
    const header = $('button[aria-label="Refresh"]')!;
    expect(slot.contains(header)).toBe(true);
    const body = slot.nextElementSibling!;
    expect(body.contains(header)).toBe(false);
    expect(body.querySelector('[aria-label="Resize sidebar"]')).not.toBeNull();
    setCardWidth();
    expect(card()!.parentElement).toBe(body); // the docked sidebar's parent too: same place
    expect(card()!.nextElementSibling!.contains($('[data-diff-scroll]'))).toBe(true);
  });

  it('does not close the card on a click in the header bar (Split / Unified), the diff or the terminal', () => {
    setCardWidth(); // a card in Unified too (800 - 600 - 80 < 400)
    expect(form()).toBe('card');
    act(() => $('button[aria-label="Unified view"]')!.click());
    expect(form()).toBe('card');
    act(() => $('[data-diff-scroll]')!.click());
    expect(form()).toBe('card');
    expect(get().sidebarPanel).not.toBeNull();
  });

  it('docks at half the width in Unified (800 with the defaults, the rails included) and follows the switch', () => {
    act(() => useAppStore.setState({ diffLayout: 'unified' }));
    setWidth(799);
    expect(form()).toBe('card');
    setWidth(800);
    expect(form()).toBe('docked');
    expect(get().sidebarPanel).not.toBeNull(); // the switch kept the open state
  });

  // docs/design.md §13「幅が足りない Split は一時的に Unified にする」 (Issue #988)
  describe('a Split that does not fit is shown as Unified', () => {
    const shown = () => selectShownDiffLayout(get());
    it('keeps the sidebar docked while Unified fits, and goes back to Split when Split fits; the saved value is untouched', () => {
      act(() => get().closeRightPanel());
      setWidth(1200); // 80 + 320 + 800
      expect(shown()).toBe('split');
      setWidth(1199);
      expect(shown()).toBe('unified');
      expect(form()).toBe('docked');
      expect(get().diffLayout).toBe('split');
      setWidth(799);
      expect(shown()).toBe('unified');
      expect(form()).toBe('card'); // Unified does not fit either: the card, still Unified
      setWidth(1200);
      expect(shown()).toBe('split');
    });

    it('is Split when the panel is closed, whatever the width', () => {
      setWidth(900);
      expect(shown()).toBe('unified');
      act(() => get().closeSidebar());
      expect(shown()).toBe('split');
    });

    it('keeps the view state across the temporary switch and sends no reset', () => {
      const gap = new Map([['a.ts', { version: null, ranges: [] }]]) as unknown as ReturnType<typeof get>['gapExpanded'];
      act(() => useAppStore.setState({ gapExpanded: gap }));
      setWidth(900);
      expect(shown()).toBe('unified');
      expect(get().gapExpanded).toBe(gap);
      setWidth(1600);
      expect(shown()).toBe('split');
      expect(get().gapExpanded).toBe(gap);
    });

    it('titles the toggle "Keep unified view" and pressing it saves Unified while the display stays', () => {
      setWidth(900);
      const btn = () => $('button[aria-label="Unified view"]')!;
      expect(btn().getAttribute('aria-pressed')).toBe('true');
      expect(btn().title).toBe('Keep unified view (u)');
      const gap = new Map([['a.ts', { version: null, ranges: [] }]]) as unknown as ReturnType<typeof get>['gapExpanded'];
      act(() => useAppStore.setState({ gapExpanded: gap }));
      act(() => btn().click());
      expect(get().diffLayout).toBe('unified');
      expect(shown()).toBe('unified');
      expect(get().gapExpanded).toBe(gap); // nothing on screen changed, so nothing reset
      expect(btn().title).toBe('Split view (u)');
      setWidth(1600);
      expect(shown()).toBe('unified');
    });

    it('holds the shown layout for a column drag, then judges afresh', () => {
      const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
      proto.setPointerCapture = () => {};
      proto.releasePointerCapture = () => {};
      proto.hasPointerCapture = () => false;
      setWidth(1450);
      act(() => get().setView('commits')); // 80 + 320 + 360 + 400 = 1160 <= 1450 < 1560: docked, Unified
      expect(shown()).toBe('unified');
      const graph = $('[role="separator"][aria-label="Resize commit graph"]')!;
      const fire = (type: string, x: number) =>
        act(() => {
          graph.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x }));
        });
      fire('pointerdown', 500);
      fire('pointermove', 380); // the graph 360 -> 240: 1450 - 80 - 320 - 240 >= 800, Split would fit
      expect(get().commitGraphWidth).toBe(240);
      expect(shown()).toBe('unified'); // held
      fire('pointerup', 380);
      expect(shown()).toBe('split');
    });
  });

  const pairEl = () => $('[class*="sidebarPair"]')!;

  it('shows no sidebar on the home screen, leaves the saved state alone and ignores b there', () => {
    setCardWidth();
    expect(card()).not.toBeNull();
    act(() => get().setSelectedSessionId(null));
    expect(card()).toBeNull();
    expect(pairEl().className).toContain('hidden');
    press('b');
    expect(get().sidebarPanel).not.toBeNull();
    setWidth(1600);
    act(() => get().setSelectedSessionId(SESSION_INFO.id));
    expect(pairEl().className).not.toContain('hidden');
    expect($('[aria-label="Resize sidebar"]')).not.toBeNull(); // docked again
  });

  it('shows no sidebar on the Setup screen either', async () => {
    act(() => {
      qc.setQueryData(keys.setup(), { ...SETUP_OK, ready: false });
    });
    await settle(); // react-query tells its observers on a timer
    expect(pairEl().className).toContain('hidden');
    expect(get().sidebarPanel).not.toBeNull();
  });

  it('draws the loading-session header in the header slot too', () => {
    act(() => get().setSelectedSessionId(2)); // its session query never answers
    const slot = $('[class*="headerSlot"]')!;
    expect(container.textContent).toContain('Loading session…');
    expect(slot.children.length).toBeGreaterThan(0);
    expect(slot.querySelector('button[aria-label="Refresh"]')).toBeNull(); // not HeaderBar's
    expect($('[class*="body"]')!.contains(slot)).toBe(false);
  });

  it('covers the header slot while a dialog covers the diff (it is dimmed by CSS), without `inert`', () => {
    const slot = $('[class*="headerSlot"]')!;
    expect(slot.hasAttribute('data-covered')).toBe(false);
    expect(slot.hasAttribute('aria-hidden')).toBe(false);
    act(() => get().setConversationDialogOpen(true));
    expect(slot.hasAttribute('inert')).toBe(false);
    expect(slot.getAttribute('data-covered')).toBe('');
    expect(slot.getAttribute('aria-hidden')).toBe('true');
    act(() => get().setConversationDialogOpen(false));
    expect(slot.hasAttribute('data-covered')).toBe(false);
    expect(slot.hasAttribute('aria-hidden')).toBe(false);
  });

  // Issue #743 (docs/design.md §38): the footer slot under `.body`, drawn into by DiffView / SessionUnavailable.
  const footerSlot = () => $('[class*="footerSlot"]')!;

  it('draws the footer in the slot below the body, and not on the home screen or the Setup screen', async () => {
    const slot = footerSlot();
    expect(slot.previousElementSibling).toBe($('[class*="body"]'));
    expect(slot.querySelector('[role="contentinfo"]')).not.toBeNull();
    act(() => get().setSelectedSessionId(null));
    expect(slot.childElementCount).toBe(0); // `:empty` hides the slot
    act(() => get().setSelectedSessionId(SESSION_INFO.id));
    expect(slot.childElementCount).toBe(1);
    act(() => {
      qc.setQueryData(keys.setup(), { ...SETUP_OK, ready: false });
    });
    await settle();
    expect(slot.childElementCount).toBe(0);
  });

  it('draws the footer for a session that is still loading too', () => {
    act(() => get().setSelectedSessionId(2)); // its session query never answers
    expect(footerSlot().querySelector('[role="contentinfo"]')).not.toBeNull();
  });

  it('covers the footer slot while a dialog covers the diff, without `inert`', () => {
    const slot = footerSlot();
    expect(slot.hasAttribute('data-covered')).toBe(false);
    expect(slot.hasAttribute('aria-hidden')).toBe(false);
    act(() => get().setConversationDialogOpen(true));
    expect(slot.hasAttribute('inert')).toBe(false);
    expect(slot.getAttribute('data-covered')).toBe('');
    expect(slot.getAttribute('aria-hidden')).toBe('true');
    act(() => get().setConversationDialogOpen(false));
    expect(slot.hasAttribute('data-covered')).toBe(false);
    expect(slot.hasAttribute('aria-hidden')).toBe(false);
  });

  it('holds the sidebar shape for a column drag and judges afresh on release', () => {
    // happy-dom has no pointer capture.
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    proto.setPointerCapture = () => {};
    proto.releasePointerCapture = () => {};
    proto.hasPointerCapture = () => false;
    act(() => useAppStore.setState({ diffLayout: 'unified' }));
    setWidth(1100);
    act(() => get().setView('commits')); // 1100 - 80 - 320 - 360 < 400: a card
    const graph = $('[role="separator"][aria-label="Resize commit graph"]')!;
    const fire = (type: string, x: number) =>
      act(() => {
        graph.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x }));
      });
    expect(form()).toBe('card');
    fire('pointerdown', 500);
    fire('pointermove', 380); // the graph column 360 -> 240: 1100 - 80 - 320 - 240 could dock
    expect(get().commitGraphWidth).toBe(240);
    expect(form()).toBe('card'); // held: the column does not jump under the pointer
    fire('pointerup', 380);
    expect(form()).toBe('docked');
    expect(get().sidebarPanel).not.toBeNull();
  });

  // docs/design.md §13「レールと 1 区画ずつの表示」 (Issue #988)
  describe('the rail', () => {
    const rail = () => $('[data-sidebar-rail]');
    const railButtons = () => [...container.querySelectorAll<HTMLButtonElement>('[data-sidebar-rail] button[data-rail-panel]')];

    it('is a column left of the panel with one icon per panel, in every shape and also with no panel open', () => {
      expect(rail()).not.toBeNull();
      expect(railButtons().map((b) => b.dataset.railPanel)).toEqual(['files', 'calls', 'callers', 'reviewers', 'conversation', 'threads', 'checks']);
      setCardWidth();
      expect(form()).toBe('card');
      expect(rail()).not.toBeNull();
      expect(rail()!.compareDocumentPosition(card()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // the card is after the rail, not in it
      expect(rail()!.contains(card())).toBe(false);
      act(() => get().closeSidebar());
      expect(form()).toBe('closed');
      expect(rail()).not.toBeNull();
      expect(railButtons().length).toBeGreaterThan(0);
    });

    it('is in the Tab order between the header and the panel (and before the diff)', () => {
      const header = $('[class*="headerSlot"]')!;
      const panel = $('[class*="sidebarPair"]')!;
      const follows = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      expect(follows(header, rail()!)).toBe(true);
      expect(follows(rail()!, panel)).toBe(true);
      expect(follows(rail()!, $('[data-diff-scroll]')!)).toBe(true);
      for (const b of railButtons()) expect(b.tabIndex).toBe(0);
    });

    it('opens, switches and closes with its icons; the open icon is marked', () => {
      const btn = (id: string) => container.querySelector<HTMLButtonElement>(`[data-sidebar-rail] button[data-rail-panel="${id}"]`)!;
      expect(btn('files').getAttribute('aria-pressed')).toBe('true');
      act(() => btn('calls').click());
      expect(get().sidebarPanel).toBe('calls');
      expect(btn('calls').getAttribute('aria-pressed')).toBe('true');
      expect(btn('files').getAttribute('aria-pressed')).toBe('false');
      act(() => btn('calls').click());
      expect(get().sidebarPanel).toBeNull();
      expect(form()).toBe('closed');
      act(() => btn('callers').click());
      expect(form()).toBe('docked');
    });

    it('b closes the open panel and brings back the last one', () => {
      act(() => get().openSidebarPanel('calls'));
      press('b');
      expect(get().sidebarPanel).toBeNull();
      press('b');
      expect(get().sidebarPanel).toBe('calls');
    });

    it('pressing the open icon with the keyboard closes the panel and the focus stays on that rail button', () => {
      const btn = container.querySelector<HTMLButtonElement>('[data-sidebar-rail] button[data-rail-panel="files"]')!;
      act(() => btn.focus());
      expect(document.activeElement).toBe(btn);
      act(() => {
        btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        btn.click(); // what Enter does on a button
      });
      expect(get().sidebarPanel).toBeNull();
      expect(document.activeElement).toBe(btn);
    });

    it('does not take the focus when a panel is opened, and the open icon keeps its place', () => {
      act(() => get().closeSidebar());
      const diff = $('[data-diff-scroll]')!;
      act(() => diff.focus());
      act(() => get().openSidebarPanel('calls'));
      expect(document.activeElement).toBe(diff);
    });

    it('is not there on the home screen or on the Setup screen', async () => {
      act(() => get().setSelectedSessionId(null));
      expect(rail()).toBeNull();
      act(() => get().setSelectedSessionId(SESSION_INFO.id));
      expect(rail()).not.toBeNull();
      act(() => {
        qc.setQueryData(keys.setup(), { ...SETUP_OK, ready: false });
      });
      await settle();
      expect(rail()).toBeNull();
    });
  });

  // docs/design.md §13「レールと 1 区画ずつの表示」 (Issue #988), the right side
  describe('the right rail', () => {
    const rightRail = () => $('[data-right-rail]');
    const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('[data-right-rail] button')];
    const follows = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

    it('is a column in .body at the right edge with Claude, Suggestions and Questions, also with the panel closed', () => {
      expect(rightRail()).not.toBeNull();
      expect($('[class*="body"]')!.contains(rightRail())).toBe(true);
      expect(rightRail()!.nextElementSibling).toBeNull(); // the last column of the row
      expect(buttons().map((b) => b.dataset.railPanel)).toEqual(['claude', 'suggestions', 'questions']);
      expect(get().rightPanelTab).toBeNull();
    });

    it('is not there on the home screen or on the Setup screen', async () => {
      act(() => get().setSelectedSessionId(null));
      expect(rightRail()).toBeNull();
      act(() => get().setSelectedSessionId(SESSION_INFO.id));
      expect(rightRail()).not.toBeNull();
      act(() => {
        qc.setQueryData(keys.setup(), { ...SETUP_OK, ready: false });
      });
      await settle();
      expect(rightRail()).toBeNull();
    });

    it('opens the panel with an icon, which then sits between the diff and the rail in the Tab order', async () => {
      // happy-dom measures nothing: the panel is drawn once its row has a width.
      const ro = (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver;
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
        cb: (entries: unknown[]) => void;
        constructor(cb: (entries: unknown[]) => void) {
          this.cb = cb;
        }
        observe() {
          this.cb([]);
        }
        unobserve() {}
        disconnect() {}
      };
      const cw = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1400 });
      try {
        // Mounted afresh, so the split's observer is the stub.
        act(() => root.unmount());
        root = createRoot(container);
        await act(async () => {
          root.render(createElement(QueryClientProvider, { client: qc }, createElement(App)));
        });
        await settle();
        await openAndCheck();
      } finally {
        (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ro;
        if (cw) Object.defineProperty(HTMLElement.prototype, 'clientWidth', cw);
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
      }
    });

    async function openAndCheck() {
      await act(async () => buttons().find((b) => b.dataset.railPanel === 'questions')!.click());
      expect(get().rightPanelTab).toBe('questions');
      const panel = $('[data-right-panel]')!;
      expect(panel).not.toBeNull();
      expect(follows($('[data-diff-scroll]')!, panel)).toBe(true);
      expect(follows(panel, rightRail()!)).toBe(true);
      for (const b of buttons()) expect(b.tabIndex).toBe(0);
    }

    it('the header has no right-panel toggle any more', () => {
      const header = $('[class*="headerSlot"]')!;
      expect(header.querySelector('button[aria-label="Claude"]')).toBeNull();
      expect(header.querySelector('button[title="Open Claude"], button[title="Close Claude"]')).toBeNull();
    });

    it('counts its 40px in the dock rule: the sidebar is docked at exactly 1200 and a card at 1199, panel closed', () => {
      act(() => useAppStore.setState({ diffLayout: 'unified' }));
      setWidth(800);
      expect(form()).toBe('docked');
      setWidth(799);
      expect(form()).toBe('card');
    });
  });
});
