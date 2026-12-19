// @vitest-environment happy-dom
//
// The shared Dialog and `useModalDialog` (docs/design.md §48): only the front-most dialog takes the
// keys, IME and busy, the backdrop's press-start, the Tab trap, the first focus and the way back.

import { StrictMode, act, createElement, createRef, useEffect, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setInputBlocked } from '../../lib/inputBlock';
import { useAppStore } from '../../store';
import { Dialog } from './Dialog';
import type { DialogProps } from './Dialog';
import { useDialogCovered } from './useModalDialog';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let opener: HTMLButtonElement;

beforeEach(() => {
  opener = document.createElement('button');
  opener.id = 'opener';
  document.body.appendChild(opener);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  opener.remove();
  setInputBlocked(false);
  useAppStore.setState({ helpOpen: false });
});

function render(node: ReactNode) {
  act(() => root.render(node));
}
const button = (id: string, children = id) => createElement('button', { id, key: id }, children);
const frames = () => [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')];
const q = (sel: string) => document.querySelector<HTMLElement>(sel)!;

function key(k: string, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  act(() => void document.dispatchEvent(e));
  return e;
}

/** Dialogs drawn side by side in the order given: the first mounts, and registers its listener, first. */
const siblings = (...ds: ReactNode[]) => createElement('div', null, ...ds.map((d, i) => createElement('div', { key: i }, d)));

function dialog(props: Partial<DialogProps> & { children?: ReactNode } = {}) {
  const { children, ...rest } = props;
  return createElement(Dialog, { title: 'T', onClose: () => {}, ...rest }, children ?? button('b1'));
}

describe('keys', () => {
  it('only the front-most dialog takes Escape, even when the lower one registered first', () => {
    const lower = vi.fn();
    const upper = vi.fn();
    render(siblings(dialog({ title: 'lower', onClose: lower }), dialog({ title: 'upper', onClose: upper })));
    const e = key('Escape');
    expect(upper).toHaveBeenCalledTimes(1);
    expect(lower).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);
  });

  it('keeps an Escape during IME composition from the document bubble listeners (what the dialog sits in)', () => {
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    const onClose = vi.fn();
    render(dialog({ onClose, children: createElement('input', { id: 'i' }) }));
    act(() => void q('#i').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })));
    document.removeEventListener('keydown', outer);
    expect(onClose).not.toHaveBeenCalled();
    expect(outer).not.toHaveBeenCalled();
  });

  it('ignores Escape during IME composition', () => {
    const onClose = vi.fn();
    render(dialog({ onClose }));
    key('Escape', { isComposing: true });
    key('Escape', { keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does nothing for Escape without onClose (and leaves the event alone)', () => {
    render(dialog({ onClose: undefined }));
    const e = key('Escape');
    expect(e.defaultPrevented).toBe(false);
  });

  it('busy: Escape, the backdrop and the X do not close, and Escape does not reach the one below', () => {
    const onClose = vi.fn();
    const below = vi.fn();
    render(siblings(dialog({ title: 'below', onClose: below }), dialog({ title: 'busy', busy: true, onClose })));
    // Registered after the dialogs', so it is called next unless the key was stopped.
    const after = vi.fn();
    document.addEventListener('keydown', after, true);
    const e = key('Escape');
    document.removeEventListener('keydown', after, true);
    expect(e.defaultPrevented).toBe(true);
    expect(after).not.toHaveBeenCalled();
    const backdrop = frames()[1].parentElement!;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    const x = frames()[1].querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    expect(x.disabled).toBe(true);
    act(() => x.click());
    expect(onClose).not.toHaveBeenCalled();
    expect(below).not.toHaveBeenCalled();
  });

  it('closes on the backdrop only when the press also started on it', () => {
    const onClose = vi.fn();
    render(dialog({ onClose }));
    const frame = frames()[0];
    const backdrop = frame.parentElement!;
    // Pressed inside, released over the backdrop: the click lands on the common ancestor.
    act(() => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(onClose).not.toHaveBeenCalled();
    // A click inside never closes.
    act(() => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      frame.click();
    });
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes with the X, and has no X without onClose', () => {
    const onClose = vi.fn();
    render(dialog({ onClose }));
    act(() => q('button[aria-label="Close"]').click());
    expect(onClose).toHaveBeenCalledTimes(1);
    render(dialog({ onClose: undefined }));
    expect(document.querySelector('button[aria-label="Close"]')).toBeNull();
  });

  it('goes round Tab inside the dialog', () => {
    render(dialog({ children: [button('a'), button('b'), button('c')] }));
    q('#c').focus();
    const e = key('Tab');
    expect(e.defaultPrevented).toBe(true);
    // The X comes first in DOM order.
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Close');
    key('Tab', { shiftKey: true });
    expect(document.activeElement?.id).toBe('c');
    key('Tab');
    key('Tab');
    expect(document.activeElement?.id).toBe('a');
  });

  it('a Tab goes only to the front-most dialog', () => {
    render(
      siblings(
        dialog({ title: 'lower', children: [button('l1'), button('l2')] }),
        dialog({ title: 'upper', children: button('u1') }),
      ),
    );
    q('#u1').focus();
    // The lower dialog, if it acted, would move the focus into itself at least for a moment.
    const entered: Element[] = [];
    const watch = (e: Event) => {
      if (e.target !== document.body) entered.push(e.target as Element);
    };
    document.addEventListener('focusin', watch);
    document.body.focus();
    (document.activeElement as HTMLElement | null)?.blur();
    key('Tab');
    key('Tab');
    document.removeEventListener('focusin', watch);
    expect(entered.length).toBeGreaterThan(0);
    expect(entered.every((el) => frames()[1].contains(el))).toBe(true);
  });

  it('Tab from outside (<body>) enters the front dialog at its first element', () => {
    render(siblings(dialog({ title: 'lower', children: button('l1') }), dialog({ title: 'upper', children: button('u1') })));
    (document.activeElement as HTMLElement | null)?.blur();
    key('Tab');
    expect(document.activeElement).toBe(frames()[1].querySelector('button[aria-label="Close"]'));
  });

  it('leaves a Tab during IME composition alone', () => {
    render(dialog({ children: button('a') }));
    q('#a').focus();
    const before = document.activeElement;
    const e = key('Tab', { isComposing: true });
    expect(e.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(before);
  });

  it('onKeyDown goes first and a true answer leaves the key alone', () => {
    const onClose = vi.fn();
    const onKeyDown = vi.fn((e: KeyboardEvent) => e.key === 'Escape');
    render(dialog({ onClose, onKeyDown }));
    const e = key('Escape');
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
    onKeyDown.mockReturnValue(false);
    key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('onKeyDown is not called when another dialog is in front', () => {
    const onKeyDown = vi.fn(() => false);
    render(dialog({ title: 'lower', onKeyDown, children: dialog({ title: 'upper' }) }));
    key('a');
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it('yieldWhile: leaves the keys alone while it is true', () => {
    const onClose = vi.fn();
    render(dialog({ onClose, yieldWhile: (s) => s.helpOpen }));
    act(() => useAppStore.setState({ helpOpen: true }));
    const e = key('Escape');
    expect(onClose).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
    act(() => useAppStore.setState({ helpOpen: false }));
    key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('reads the latest onClose', () => {
    const first = vi.fn();
    const second = vi.fn();
    render(dialog({ onClose: first }));
    render(dialog({ onClose: second }));
    key('Escape');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe('focus', () => {
  it('takes the initialFocus element, or the frame when there is none or it cannot take it', () => {
    const ref = createRef<HTMLInputElement>();
    render(dialog({ initialFocus: ref as RefObject<HTMLElement | null>, children: createElement('input', { ref, id: 'in' }) }));
    expect(document.activeElement?.id).toBe('in');
    render(null);
    const none = createRef<HTMLElement>();
    render(dialog({ initialFocus: none }));
    expect(document.activeElement).toBe(frames()[0]);
    render(null);
    const off = createRef<HTMLButtonElement>();
    render(dialog({ initialFocus: off as RefObject<HTMLElement | null>, children: createElement('button', { ref: off, disabled: true }, 'x') }));
    expect(document.activeElement).toBe(frames()[0]);
  });

  it('puts it back on the element focused before opening', () => {
    opener.focus();
    render(dialog());
    expect(frames()[0].contains(document.activeElement)).toBe(true);
    render(null);
    expect(document.activeElement).toBe(opener);
  });

  it('a covered dialog does not take the focus, and takes it again when the upper one closes', () => {
    const ref = createRef<HTMLInputElement>();
    function App() {
      const [upper, setUpper] = useState(false);
      return createElement(
        Dialog,
        { title: 'lower', initialFocus: ref as RefObject<HTMLElement | null>, onClose: () => {} },
        createElement('input', { ref, id: 'low' }),
        createElement('button', { id: 'open', onClick: () => setUpper(true) }, 'open'),
        upper && createElement(Dialog, { title: 'upper', onClose: () => setUpper(false) }, createElement('input', { id: 'up' })),
      );
    }
    render(createElement(App));
    expect(document.activeElement?.id).toBe('low');
    act(() => q('#open').click());
    // The upper one took the focus; the lower one opening or closing does not take it from the front.
    expect(frames()[1].contains(document.activeElement)).toBe(true);
    q('#up').focus();
    key('Escape');
    expect(document.activeElement?.id).toBe('low');
  });

  it('opened under a dialog already there, it waits and takes the focus when that one closes', () => {
    const lowRef = createRef<HTMLInputElement>();
    function App({ upper }: { upper: boolean }) {
      return createElement(
        'div',
        null,
        createElement(Dialog, { title: 'lower', initialFocus: lowRef as RefObject<HTMLElement | null>, onClose: () => {} }, createElement('input', { ref: lowRef, id: 'low' })),
        upper && createElement(Dialog, { title: 'upper', onClose: () => {} }, createElement('input', { id: 'up' })),
      );
    }
    opener.focus();
    render(createElement(App, { upper: true }));
    // Both mount in one commit: the upper (later in the DOM) has the focus, not the lower.
    expect(frames()[1].contains(document.activeElement)).toBe(true);
    render(createElement(App, { upper: false }));
    expect(document.activeElement?.id).toBe('low');
  });

  it('a dialog opening or closing below does not move the focus inside the front one', () => {
    function App({ lower }: { lower: boolean }) {
      return createElement(
        'div',
        null,
        lower && createElement(Dialog, { title: 'lower', onClose: () => {} }, button('l')),
        createElement(Dialog, { title: 'upper', onClose: () => {} }, createElement('input', { id: 'up' })),
      );
    }
    render(createElement(App, { lower: false }));
    q('#up').focus();
    render(createElement(App, { lower: true }));
    expect(document.activeElement?.id).toBe('up');
    render(createElement(App, { lower: false }));
    expect(document.activeElement?.id).toBe('up');
  });

  it('waits while the input is blocked and takes the focus when it is released', () => {
    setInputBlocked(true);
    render(dialog());
    expect(frames()[0].contains(document.activeElement)).toBe(false);
    act(() => setInputBlocked(false));
    expect(document.activeElement).toBe(frames()[0]);
  });

  it('yieldWhile: no focus while true, taken when it turns false', () => {
    useAppStore.setState({ helpOpen: true });
    render(dialog({ yieldWhile: (s) => s.helpOpen }));
    expect(frames()[0].contains(document.activeElement)).toBe(false);
    act(() => useAppStore.setState({ helpOpen: false }));
    expect(frames()[0].contains(document.activeElement)).toBe(true);
  });

  it('does not hold back the focus once it is inside, when the one above hands it to a button here', () => {
    const lowRef = createRef<HTMLInputElement>();
    function App({ upper }: { upper: boolean }) {
      return siblings(
        createElement(
          Dialog,
          { title: 'lower', initialFocus: lowRef as RefObject<HTMLElement | null>, onClose: () => {} },
          createElement('input', { ref: lowRef, id: 'low' }),
          button('lb'),
        ),
        upper && createElement(Dialog, { title: 'upper', onClose: () => {} }, button('u')),
      );
    }
    render(createElement(App, { upper: false }));
    q('#lb').focus();
    render(createElement(App, { upper: true }));
    expect(frames()[1].contains(document.activeElement)).toBe(true);
    render(createElement(App, { upper: false }));
    // Back on the button it was on, not pulled to the initialFocus input.
    expect(document.activeElement?.id).toBe('lb');
  });

  it('does not pull the focus back to initialFocus when input is released with it already inside', () => {
    const ref = createRef<HTMLInputElement>();
    render(
      dialog({
        initialFocus: ref as RefObject<HTMLElement | null>,
        children: [createElement('input', { ref, id: 'in', key: 'in' }), button('other')],
      }),
    );
    q('#other').focus();
    act(() => setInputBlocked(true));
    act(() => setInputBlocked(false));
    expect(document.activeElement?.id).toBe('other');
  });

  it('fallbackFocus when the focus was on <body> before opening', () => {
    const fb = document.createElement('button');
    document.body.appendChild(fb);
    try {
      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.activeElement).toBe(document.body);
      render(dialog({ fallbackFocus: () => fb }));
      render(null);
      expect(document.activeElement).toBe(fb);
    } finally {
      fb.remove();
    }
  });

  it('under StrictMode: the way back survives, and covering is still judged right', () => {
    opener.focus();
    render(createElement(StrictMode, null, dialog({ title: 'lower' })));
    expect(frames()[0].contains(document.activeElement)).toBe(true);
    render(createElement(StrictMode, null, siblings(dialog({ title: 'lower' }), dialog({ title: 'upper', children: button('u') }))));
    expect(frames()[1].contains(document.activeElement)).toBe(true);
    const onClose = vi.fn();
    render(createElement(StrictMode, null, siblings(dialog({ title: 'lower', onClose }), dialog({ title: 'upper', onClose: () => {} }))));
    key('Escape');
    expect(onClose).not.toHaveBeenCalled();
    render(null);
    expect(document.activeElement).toBe(opener);
  });

  it('fallbackFocus: used when the opener is gone and the focus fell to body', () => {
    const fb = document.createElement('button');
    fb.id = 'fb';
    document.body.appendChild(fb);
    try {
      opener.focus();
      render(dialog({ fallbackFocus: () => fb }));
      opener.remove();
      render(null);
      expect(document.activeElement).toBe(fb);
    } finally {
      fb.remove();
    }
  });

  it('fallbackFocus as a ref', () => {
    const fb = document.createElement('button');
    document.body.appendChild(fb);
    try {
      const ref = { current: fb };
      opener.focus();
      render(dialog({ fallbackFocus: ref }));
      opener.remove();
      render(null);
      expect(document.activeElement).toBe(fb);
    } finally {
      fb.remove();
    }
  });
});

describe('markup', () => {
  it('frameData adds data attributes but cannot override the size', () => {
    render(dialog({ size: 'sm', frameData: { kind: 'x', size: 'lg', none: undefined } }));
    const frame = frames()[0];
    expect(frame.dataset.kind).toBe('x');
    expect(frame.dataset.size).toBe('sm');
    expect(frame.hasAttribute('data-none')).toBe(false);
  });

  it('layer=gate adds the gate class to the backdrop, and app does not', () => {
    render(dialog({ layer: 'gate' }));
    expect(frames()[0].parentElement!.className).toMatch(/gate/);
    render(dialog({ layer: 'app' }));
    expect(frames()[0].parentElement!.className).not.toMatch(/gate/);
  });

  it('hands the frame to ref, and a click on the backdrop does not propagate', () => {
    const ref = createRef<HTMLDivElement>();
    const outer = vi.fn();
    document.body.addEventListener('click', outer);
    render(dialog({ ref }));
    expect(ref.current).toBe(frames()[0]);
    act(() => frames()[0].parentElement!.click());
    expect(outer).not.toHaveBeenCalled();
    document.body.removeEventListener('click', outer);
  });

  it('isolateKeys keeps keys from leaving the dialog through React', () => {
    const seen = vi.fn();
    const wrap = (isolateKeys: boolean) =>
      createElement('div', { onKeyDown: seen }, dialog({ isolateKeys, children: createElement('input', { id: 'i' }) }));
    render(wrap(true));
    act(() => void q('#i').dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true })));
    expect(seen).not.toHaveBeenCalled();
    render(wrap(false));
    act(() => void q('#i').dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true })));
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('useDialogCovered follows the registry', () => {
    const seen: boolean[] = [];
    const holder: { current: HTMLDivElement | null } = { current: null };
    const setHolder = (node: HTMLDivElement | null) => void (holder.current = node);
    function Probed() {
      const covered = useDialogCovered(holder);
      useEffect(() => void seen.push(covered));
      return createElement(Dialog, { ref: setHolder, title: 'probed' });
    }
    const App = ({ upper }: { upper: boolean }) =>
      siblings(createElement(Probed), upper && createElement(Dialog, { title: 'upper' }));
    render(createElement(App, { upper: false }));
    expect(seen.at(-1)).toBe(false);
    render(createElement(App, { upper: true }));
    expect(seen.at(-1)).toBe(true);
    render(createElement(App, { upper: false }));
    expect(seen.at(-1)).toBe(false);
  });

  it('labels the frame with the heading and passes role / describedBy / size / layer', () => {
    render(dialog({ title: 'Heading', role: 'alertdialog', describedBy: 'd', size: 'sm', layer: 'gate', className: 'x' }));
    const frame = frames()[0];
    expect(frame.getAttribute('role')).toBe('alertdialog');
    expect(frame.getAttribute('aria-describedby')).toBe('d');
    expect(frame.getAttribute('tabindex')).toBe('-1');
    expect(frame.dataset.size).toBe('sm');
    expect(frame.classList.contains('x')).toBe(true);
    const h = frame.querySelector('h2')!;
    expect(h.textContent).toBe('Heading');
    expect(frame.getAttribute('aria-labelledby')).toBe(h.id);
  });

  it('uses labelledBy when there is no title, and draws no header', () => {
    render(createElement(Dialog, { labelledBy: 'mine' }, createElement('h3', { id: 'mine' }, 'x')));
    const frame = frames()[0];
    expect(frame.getAttribute('aria-labelledby')).toBe('mine');
    expect(frame.querySelector('h2')).toBeNull();
  });
});

describe('the layer mark (Issue #978, §48)', () => {
  it('puts data-modal-layer on every backdrop, the gate layer included', () => {
    render(siblings(dialog(), dialog({ layer: 'gate' })));
    const layers = [...document.querySelectorAll('[data-modal-layer]')];
    expect(layers).toHaveLength(2);
    expect(layers.every((l, i) => l.children[0] === frames()[i])).toBe(true);
  });
});
