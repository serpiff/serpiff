// @vitest-environment happy-dom
//
// `useCoveredFocusGuard` (docs/design.md §48「覆われた側に `inert` を使わない」): while a pop-out covers
// the diff, Tab skips the `[data-covered]` subtrees and a focus that lands in one is sent back.
// happy-dom does not move the focus on a Tab by itself, so the tests dispatch the keydown and look at
// what the hook did.

import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { coveredProps, nextTabbable, POPOUT_ATTR, useCoveredFocusGuard } from './useCoveredFocusGuard';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let reactFocusCount = 0;
let host: HTMLDivElement;
let root: Root;

/** header (covered) | dock | diff (covered) | pop-out, in DOM order, plus things Tab must not stop at. */
function Page({ covered }: { covered: boolean }) {
  useCoveredFocusGuard(covered);
  return h(
    'div',
    null,
    h('div', { id: 'header', ...coveredProps(covered) }, h('button', { id: 'headerBtn' })),
    h('div', { id: 'dock' }, h('button', { id: 'dockBtn' }), h('button', { id: 'off', disabled: true }), h('button', { id: 'minus', tabIndex: -1 })),
    h('div', { id: 'diff', ...coveredProps(covered) }, h('input', { id: 'diffInput', onFocus: () => reactFocusCount++ })),
    h(
      'section',
      { id: 'popout', tabIndex: -1, [POPOUT_ATTR]: '' },
      h('button', { id: 'p1' }),
      h('a', { id: 'link' }),
      h('a', { id: 'link2', href: '#x' }),
      h('input', { id: 'hid', type: 'hidden' }),
      h('div', { hidden: true }, h('button', { id: 'inHidden' })),
      h('div', { id: 'inertBox', inert: true } as never, h('button', { id: 'inInert' })),
      h('textarea', { id: 'p2' }),
    ),
  );
}

async function render(covered: boolean) {
  await act(async () => {
    root.render(h(Page, { covered }));
  });
}
const $ = (id: string) => document.getElementById(id) as HTMLElement;
function tab(shift = false, init: KeyboardEventInit = {}, target: EventTarget = document.body) {
  const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: shift, bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
}

beforeEach(() => {
  reactFocusCount = 0;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('coveredProps', () => {
  it('is empty when not covered, so the attributes are absent rather than "false"', () => {
    expect(coveredProps(false)).toEqual({});
    expect(coveredProps(true)).toEqual({ 'data-covered': '', 'aria-hidden': true });
  });
});

describe('Tab while covered', () => {
  it('skips the covered subtrees, `tabindex=-1`, disabled, hidden and inert ones, in DOM order', async () => {
    await render(true);
    $('dockBtn').focus();
    const e = tab();
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe($('p1'));
    tab();
    expect(document.activeElement).toBe($('link2')); // an <a> without href is not tabbable
    tab();
    expect(document.activeElement).toBe($('p2'));
  });

  it('wraps around at the end and goes back with Shift+Tab, wrapping at the start', async () => {
    await render(true);
    $('p2').focus();
    tab();
    expect(document.activeElement).toBe($('dockBtn'));
    tab(true);
    expect(document.activeElement).toBe($('p2'));
    tab(true);
    expect(document.activeElement).toBe($('link2'));
  });

  it('starts from the ends when nothing has the focus', async () => {
    await render(true);
    tab();
    expect(document.activeElement).toBe($('dockBtn'));
    (document.activeElement as HTMLElement).blur();
    tab(true);
    expect(document.activeElement).toBe($('p2'));
  });

  it('leaves a Tab that something already handled, a modified one and a composing one alone', async () => {
    await render(true);
    $('dockBtn').focus();
    $('dockBtn').addEventListener('keydown', (ev) => ev.preventDefault(), { once: true });
    tab(false, {}, $('dockBtn'));
    expect(document.activeElement).toBe($('dockBtn'));
    for (const init of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }, { isComposing: true }]) {
      const e = tab(false, init);
      expect(e.defaultPrevented).toBe(false);
    }
    expect(document.activeElement).toBe($('dockBtn'));
  });

  it('is not installed while nothing is covered, and is removed when the cover goes', async () => {
    await render(false);
    expect(tab().defaultPrevented).toBe(false);
    await render(true);
    expect(tab().defaultPrevented).toBe(true);
    await render(false);
    expect(tab().defaultPrevented).toBe(false);
  });

  it('walks into the covered side again once it is uncovered', async () => {
    await render(true);
    expect(nextTabbable($('dockBtn'), false)).toBe($('p1'));
    await render(false);
    expect(nextTabbable($('dockBtn'), false)).toBe($('diffInput'));
    expect(nextTabbable(null, false)).toBe($('headerBtn'));
  });
});

describe('Tab details', () => {
  it('goes from the pop-out root (tabindex -1) to the element before the pop-out with Shift+Tab', async () => {
    await render(true);
    $('popout').focus();
    expect(document.activeElement).toBe($('popout'));
    tab(true);
    expect(document.activeElement).toBe($('dockBtn'));
    $('popout').focus();
    tab();
    expect(document.activeElement).toBe($('p1'));
  });

  it('passes over a candidate that does not take the focus', async () => {
    await render(true);
    $('dockBtn').focus = () => {};
    const e = tab();
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe($('p1'));
  });

  it('leaves the Tab to the browser when no candidate takes the focus', async () => {
    await render(true);
    const proto = HTMLElement.prototype;
    const orig = proto.focus;
    proto.focus = () => {};
    try {
      expect(tab().defaultPrevented).toBe(false);
    } finally {
      proto.focus = orig;
    }
  });

  it('keeps the focus in place, and swallows the Tab, when it is the only tabbable element left', async () => {
    await render(true);
    for (const el of document.querySelectorAll('button, a, input, textarea')) if (el !== $('dockBtn')) el.setAttribute('tabindex', '-1');
    $('dockBtn').focus();
    for (const shift of [false, true]) {
      expect(tab(shift).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe($('dockBtn'));
    }
  });

  it('ignores a Tab during IME composition (keyCode 229)', async () => {
    await render(true);
    $('dockBtn').focus();
    const e = tab(false, { keyCode: 229 });
    expect(e.keyCode).toBe(229);
    expect(e.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe($('dockBtn'));
  });
});

describe('focus that lands in the covered side', () => {
  it('goes to the pop-out when the place to go back to does not take the focus (display: none)', async () => {
    await render(true);
    $('dockBtn').focus();
    $('dockBtn').focus = () => {};
    $('diffInput').focus();
    expect(document.activeElement).toBe($('popout'));
  });

  it('does not let the page\'s own focus handlers see the covered element take the focus', async () => {
    await render(true);
    $('dockBtn').focus();
    $('diffInput').focus();
    expect(reactFocusCount).toBe(0);
    await render(false);
    $('diffInput').focus();
    expect(reactFocusCount).toBe(1);
  });

  it('goes back to the previous place when it is outside the covered side', async () => {
    await render(true);
    $('dockBtn').focus();
    $('diffInput').focus();
    expect(document.activeElement).toBe($('dockBtn'));
  });

  it('goes to the pop-out when there is no place to go back to, or it is covered too', async () => {
    await render(true);
    $('diffInput').focus();
    expect(document.activeElement).toBe($('popout'));
    $('headerBtn').focus(); // came from the pop-out's root: outside the covered side, so it goes back there
    expect(document.activeElement).toBe($('popout'));
    (document.activeElement as HTMLElement).blur();
    $('headerBtn').focus();
    $('diffInput').focus(); // from a covered element (the guard moved the first focus to the pop-out)
    expect(document.activeElement).toBe($('popout'));
  });

  it('does nothing when there is no pop-out root', async () => {
    await render(true);
    $('popout').removeAttribute(POPOUT_ATTR);
    $('diffInput').focus();
    expect(document.activeElement).toBe($('diffInput'));
  });

  it('lets focus in once the cover is gone', async () => {
    await render(true);
    await render(false);
    $('diffInput').focus();
    expect(document.activeElement).toBe($('diffInput'));
  });
});
