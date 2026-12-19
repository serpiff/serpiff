// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useAppStore } from '../store';
import { setInputBlocked } from './inputBlock';
import { isSelectionEscape, useClearLineSelectionOnEscape } from './lineSelectionEscape';
import { blurTypingFocus, isTypingTarget } from './typingTarget';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function key(target: Element, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
}

function Host() {
  useClearLineSelectionOnEscape();
  return null;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(createElement(Host)));
  useAppStore.setState({ lineSelection: { path: 'a.go', side: 'right', anchorLine: 2, endLine: 4 } });
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  useAppStore.setState({ lineSelection: null });
});

describe('with the loading overlay up (§7)', () => {
  afterEach(() => setInputBlocked(false));
  it('leaves the line selection alone, then clears it once the overlay is gone', () => {
    setInputBlocked(true);
    key(document.body);
    expect(useAppStore.getState().lineSelection).not.toBeNull();
    setInputBlocked(false);
    key(document.body);
    expect(useAppStore.getState().lineSelection).toBeNull();
  });
});

describe('isSelectionEscape', () => {
  // No selection, so the mounted hook leaves the events unclaimed.
  beforeEach(() => useAppStore.setState({ lineSelection: null }));
  const ev = (init: KeyboardEventInit = {}, target: Element = document.body) => {
    let seen!: KeyboardEvent;
    const on = (e: Event) => {
      seen = e as KeyboardEvent;
    };
    document.addEventListener('keydown', on, { once: true });
    key(target, init);
    return seen;
  };
  it('is an Escape on the page body', () => {
    expect(isSelectionEscape(ev(), false)).toBe(true);
  });
  it('is not when an overlay owned the Esc, another key, or an Esc already claimed', () => {
    expect(isSelectionEscape(ev(), true)).toBe(false);
    expect(isSelectionEscape(ev({ key: 'a' }), false)).toBe(false);
    const claimed = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    claimed.preventDefault();
    expect(isSelectionEscape(claimed, false)).toBe(false);
  });
  it('leaves a text field alone but not a checkbox', () => {
    document.body.insertAdjacentHTML('beforeend', '<textarea id="t"></textarea><input id="i"><input id="c" type="checkbox">');
    expect(isSelectionEscape(ev({}, document.getElementById('t')!), false)).toBe(false);
    expect(isSelectionEscape(ev({}, document.getElementById('i')!), false)).toBe(false);
    expect(isSelectionEscape(ev({}, document.getElementById('c')!), false)).toBe(true);
  });
});

describe('useClearLineSelectionOnEscape', () => {
  it('clears the selection and claims the Esc', () => {
    const e = key(document.body);
    expect(useAppStore.getState().lineSelection).toBeNull();
    expect(e.defaultPrevented).toBe(true);
  });
  it('does nothing without a selection', () => {
    useAppStore.setState({ lineSelection: null });
    expect(key(document.body).defaultPrevented).toBe(false);
  });
  it('leaves the selection when the Esc is typed in the editor', () => {
    document.body.insertAdjacentHTML('beforeend', '<textarea id="t"></textarea>');
    key(document.getElementById('t')!);
    expect(useAppStore.getState().lineSelection).not.toBeNull();
  });
  it('leaves the selection when a dialog was open at the start of the Esc, even if it closed itself', () => {
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog" id="d"></div>');
    // A popover closing on its own bubble-phase document listener.
    const close = () => document.getElementById('d')?.remove();
    document.addEventListener('keydown', close);
    const e = key(document.body);
    document.removeEventListener('keydown', close);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(useAppStore.getState().lineSelection).not.toBeNull();
    expect(e.defaultPrevented).toBe(false);
  });
  it('clears again on the next Esc once the dialog is gone', () => {
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog" id="d"></div>');
    key(document.body);
    document.getElementById('d')!.remove();
    key(document.body);
    expect(useAppStore.getState().lineSelection).toBeNull();
  });
});

describe('typingTarget', () => {
  it('tells text fields from checkboxes and buttons', () => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<textarea id="t"></textarea><input id="i"><input id="c" type="checkbox"><input id="b" type="button"><select id="s"></select>',
    );
    const el = (id: string) => document.getElementById(id);
    expect(isTypingTarget(el('t'))).toBe(true);
    expect(isTypingTarget(el('i'))).toBe(true);
    expect(isTypingTarget(el('s'))).toBe(true);
    expect(isTypingTarget(el('c'))).toBe(false);
    expect(isTypingTarget(el('b'))).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
  it('blurs a focused text field, not a checkbox', () => {
    document.body.insertAdjacentHTML('beforeend', '<textarea id="t"></textarea><input id="c" type="checkbox">');
    const t = document.getElementById('t') as HTMLTextAreaElement;
    t.focus();
    expect(blurTypingFocus()).toBe(true);
    expect(document.activeElement).not.toBe(t);
    const c = document.getElementById('c') as HTMLInputElement;
    c.focus();
    expect(blurTypingFocus()).toBe(false);
    expect(document.activeElement).toBe(c);
  });
});
