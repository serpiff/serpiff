// @vitest-environment happy-dom
//
// `moveTabFocus` (docs/design.md §7 「ダイアログの Tab の閉じ込め」). happy-dom's `getClientRects()` always
// answers one rect, so "undrawn" is made by stubbing it per element.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { moveTabFocus } from './tabTrap';

const SELECTOR = 'a[href], button, [tabindex="0"], [tabindex="-1"]';

let outside: HTMLButtonElement;
let dialog: HTMLDivElement;

function el(id: string): HTMLElement {
  return document.getElementById(id)!;
}

/** Presses Tab on the document and returns the event and the id of the focused element. */
function press(shiftKey = false, key = 'Tab', init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', { key, shiftKey, ...init, bubbles: true, cancelable: true });
  const handled = moveTabFocus(e, dialog, SELECTOR);
  return { e, handled, id: document.activeElement?.id ?? '' };
}

beforeEach(() => {
  document.body.innerHTML = `
    <button id="outside">o</button>
    <div id="dialog" tabindex="-1">
      <span id="pre" tabindex="-1">p</span>
      <a id="a" href="#">a</a>
      <div id="body" tabindex="0"><span id="text" tabindex="-1">t</span><a id="inner" href="#">i</a></div>
      <button id="skip" tabindex="-1">s</button>
      <button id="off" disabled>d</button>
      <button id="c">c</button>
    </div>`;
  outside = el('outside') as HTMLButtonElement;
  dialog = el('dialog') as HTMLDivElement;
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('moveTabFocus', () => {
  it('moves forward and back in DOM order, cancelling the default each time', () => {
    el('a').focus();
    for (const id of ['body', 'inner', 'c']) {
      const r = press();
      expect(r.id).toBe(id);
      expect(r.e.defaultPrevented).toBe(true);
    }
    for (const id of ['inner', 'body', 'a']) expect(press(true).id).toBe(id);
  });

  it('wraps at both ends', () => {
    el('c').focus();
    expect(press().id).toBe('a');
    expect(press(true).id).toBe('c');
  });

  it('goes to the first from outside (Tab) and to the last (Shift+Tab), body included', () => {
    outside.focus();
    expect(press().id).toBe('a');
    outside.focus();
    expect(press(true).id).toBe('c');
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    expect(press().id).toBe('a');
    (document.activeElement as HTMLElement).blur();
    expect(press(true).id).toBe('c');
  });

  it('goes by DOM position from an element not in the list', () => {
    el('skip').focus();
    expect(press().id).toBe('c');
    el('skip').focus();
    expect(press(true).id).toBe('inner');
    // The dialog itself: Tab goes to the first, Shift+Tab wraps to the last.
    dialog.focus();
    expect(press().id).toBe('a');
    dialog.focus();
    expect(press(true).id).toBe('c');
  });

  it('wraps Shift+Tab from a non-listed element before the first one to the last', () => {
    el('pre').focus();
    expect(press(true).id).toBe('c');
    el('pre').focus();
    expect(press().id).toBe('a');
  });

  it('goes around from a non-listed descendant of a listed element', () => {
    el('text').focus();
    expect(press(true).id).toBe('body');
    el('text').focus();
    expect(press().id).toBe('inner');
  });

  it('leaves Tab during IME composition alone', () => {
    el('a').focus();
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      const r = press(false, 'Tab', init);
      expect(r.handled).toBe(false);
      expect(r.e.defaultPrevented).toBe(false);
      expect(r.id).toBe('a');
    }
  });

  it('wraps from a non-listed element at the ends', () => {
    const tail = document.createElement('button');
    tail.id = 'tail';
    tail.tabIndex = -1;
    dialog.append(tail);
    tail.focus();
    expect(press().id).toBe('a');
  });

  it('leaves out undrawn elements', () => {
    (el('body') as HTMLElement).getClientRects = () => [] as unknown as DOMRectList;
    el('a').focus();
    expect(press().id).toBe('inner');
  });

  it('only cancels the default for an empty list', () => {
    dialog.innerHTML = '<button id="x" disabled>x</button>';
    outside.focus();
    const r = press();
    expect(r.e.defaultPrevented).toBe(true);
    expect(r.id).toBe('outside');
  });

  it('collects the list again on each press', () => {
    el('c').focus();
    const added = document.createElement('button');
    added.id = 'added';
    dialog.append(added);
    expect(press().id).toBe('added');
  });

  it('ignores other keys', () => {
    el('a').focus();
    const r = press(false, 'Enter');
    expect(r.handled).toBe(false);
    expect(r.e.defaultPrevented).toBe(false);
    expect(r.id).toBe('a');
  });
});
