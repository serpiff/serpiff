// @vitest-environment happy-dom

// The card's dismissal and focus return (docs/design.md §13「並べる・重ねる」), with a small stand-in
// for `App`'s layout: the card, the diff column with a header bar, and the Commits graph column.

import { createElement as h } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { selectSidebarForm, useAppStore } from '../store';
import { SIDEBAR_CARD_ATTR, useReturnFocusWhenSidebarCloses, useSidebarCardEscape } from './sidebarCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let headerClicks = 0;

// A plain object with a callback ref (a `useRef` passed on trips the lint's refs-in-render rule).
const pair: { current: HTMLElement | null } = { current: null };
const setPair = (el: HTMLElement | null) => void (pair.current = el);

function Layout() {
  const form = useAppStore(selectSidebarForm);
  const collapsed = form === 'closed';
  useSidebarCardEscape(form === 'card');
  useReturnFocusWhenSidebarCloses(form, pair);
  return h(
    'div',
    null,
    h(
      'div',
      { ref: setPair, ...(form === 'card' ? { [SIDEBAR_CARD_ATTR]: '' } : {}), style: collapsed ? { display: 'none' } : undefined },
      h('button', { id: 'tree' }, 'file'),
    ),
    h('div', { id: 'graph', role: 'listbox', 'data-commit-graph': '', tabIndex: 0 }),
    h(
      'div',
      null,
      h(
        'div',
        { id: 'header' },
        collapsed ? h('button', { id: 'open' }, 'open') : null,
        h('button', { id: 'viewSwitch', onClick: () => headerClicks++ }, 'Commits'),
      ),
      h('div', { 'data-diff-scroll': '', tabIndex: -1, id: 'scroll' }),
    ),
  );
}

let container: HTMLDivElement;
let root: Root;
const $ = (id: string) => document.getElementById(id)!;
/** The session switcher's open panel: a listbox inside the header bar. */
function openSwitcher(): HTMLElement {
  const el = document.createElement('div');
  el.id = 'switcherPanel';
  el.setAttribute('role', 'listbox');
  $('header').append(el);
  return el;
}

beforeEach(() => {
  headerClicks = 0;
  useAppStore.setState({ windowWidth: 700, sidebarPanel: null, view: 'changes', selectedSessionId: 1 });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(h(Layout)));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function openCard() {
  act(() => useAppStore.getState().toggleSidebar());
  expect(selectSidebarForm(useAppStore.getState())).toBe('card');
}
const card = () => selectSidebarForm(useAppStore.getState()) === 'card';
function press(key: string, target: Element = document.body) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

describe('clicks outside the card', () => {
  it('do not close it: not in the header, the diff, the graph column, a popover or the card', () => {
    openCard();
    openSwitcher();
    act(() => $('viewSwitch').dispatchEvent(new Event('pointerdown', { bubbles: true })));
    act(() => $('viewSwitch').click());
    expect(headerClicks).toBe(1); // the button took its click
    act(() => $('scroll').click());
    act(() => $('graph').click());
    act(() => $('switcherPanel').click());
    act(() => $('tree').click());
    expect(card()).toBe(true);
    expect(useAppStore.getState().sidebarPanel).not.toBeNull();
  });
});

describe('Esc', () => {
  it('closes with focus in the card, in the graph listbox, or nowhere', () => {
    for (const el of [$('tree'), $('graph'), document.body]) {
      openCard();
      press('Escape', el);
      expect(card()).toBe(false);
    }
  });

  it('leaves the key to the what\'s-new dialog and to a front dialog, which close themselves', () => {
    for (const patch of [{ whatsNewOpen: true }, { cliErrors: [{ target: '/a', message: 'x' }] }]) {
      openCard();
      act(() => useAppStore.setState(patch));
      press('Escape', $('tree'));
      expect(card()).toBe(true);
      act(() => useAppStore.setState({ whatsNewOpen: false, cliErrors: [] }));
      press('Escape', $('tree'));
      expect(card()).toBe(false);
    }
  });

  it('leaves the key to a popover listbox that is open, and to IME composition', () => {
    openCard();
    openSwitcher();
    press('Escape', $('switcherPanel'));
    expect(card()).toBe(true);
    $('switcherPanel').remove();
    act(() => {
      const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      Object.defineProperty(e, 'keyCode', { value: 229 });
      document.body.dispatchEvent(e);
    });
    expect(card()).toBe(true);
  });
});

describe('Esc while a header button\'s confirmation is open (Issue #1167)', () => {
  it('leaves the card alone, like the merge dialog', () => {
    openCard();
    act(() => useAppStore.setState({ prActionRequest: { sessionId: 1, action: 'close' } }));
    press('Escape', $('tree'));
    press('Escape');
    expect(card()).toBe(true);
    act(() => useAppStore.setState({ prActionRequest: null }));
    press('Escape', $('tree'));
    expect(card()).toBe(false);
  });
});

describe('Esc while Party Snake plays', () => {
  it('leaves the card alone (the snake takes the key to close itself)', () => {
    openCard();
    act(() => useAppStore.setState({ partySnakePlaying: true }));
    press('Escape', $('tree'));
    press('Escape');
    expect(card()).toBe(true);
    act(() => useAppStore.setState({ partySnakePlaying: false }));
    press('Escape', $('tree'));
    expect(card()).toBe(false);
  });
});

describe('focus', () => {
  it('goes back to the diff when the card with the focus closes', () => {
    openCard();
    $('tree').focus();
    press('Escape', $('tree'));
    expect(document.activeElement).toBe($('scroll'));
  });

  it('goes back when a docked sidebar with the focus is closed (b, the close button)', () => {
    act(() => useAppStore.setState({ windowWidth: 1600, sidebarPanel: 'files' }));
    $('tree').focus();
    act(() => useAppStore.getState().toggleSidebar());
    expect(document.activeElement).toBe($('scroll'));
  });

  it('leaves the focus alone when it is elsewhere', () => {
    openCard();
    $('viewSwitch').focus();
    act(() => useAppStore.getState().toggleSidebar());
    expect(document.activeElement).toBe($('viewSwitch'));
  });
});

describe('shapes', () => {
  it('stays open, as the docked sidebar, when the window widens under the card; the saved state is the one', () => {
    openCard();
    act(() => useAppStore.getState().setWindowWidth(1600));
    expect(selectSidebarForm(useAppStore.getState())).toBe('docked');
    expect(useAppStore.getState().sidebarPanel).not.toBeNull();
  });

  it('writes the saved state when the card is closed (Esc)', () => {
    openCard();
    press('Escape');
    expect(useAppStore.getState().sidebarPanel).toBeNull();
  });
});
