// @vitest-environment happy-dom
//
// The shared Popover and `usePopoverDismiss` (docs/design.md §49): the outside press, the anchor,
// Escape (defaultPrevented, IME), nesting, a dialog layer above, press attachments, the way back.

import { StrictMode, act, createElement, createRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ReactNode, RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerPressAttachment } from '../../lib/searchBar';
import { Popover } from './Popover';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let outside: HTMLButtonElement;

beforeEach(() => {
  outside = document.createElement('button');
  outside.id = 'outside';
  document.body.appendChild(outside);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  outside.remove();
});

const q = (sel: string) => document.querySelector<HTMLElement>(sel)!;

function render(node: ReactNode) {
  act(() => root.render(node));
}

function press(target: Element) {
  act(() => void target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true })));
}

function key(k: string, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  act(() => void document.dispatchEvent(e));
  return e;
}

/** The `close` the popover hands its children, held so a test can call it. */
const handed: { close: () => void } = { close: () => {} };
function Inner() {
  return createElement('button', { id: 'inner' }, 'inner');
}

/** An anchor button and a popover with one inner button. */
function single(onClose: () => void, anchorRef: RefObject<HTMLButtonElement | null> = createRef<HTMLButtonElement>(), extra?: ReactNode) {
  return createElement(
    'div',
    null,
    createElement('button', { id: 'anchor', ref: anchorRef }),
    createElement(Popover, { anchorRef, role: 'dialog', 'aria-label': 'P', onClose }, createElement(Inner)),
    extra,
  );
}

describe('outside press', () => {
  it('closes on a press outside, not on the anchor or inside the panel', () => {
    const onClose = vi.fn();
    render(single(onClose));
    press(q('#anchor'));
    press(q('#inner'));
    expect(onClose).not.toHaveBeenCalled();
    press(outside);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not close on a press on a dialog layer above (isPressOnLayerAbove)', () => {
    const onClose = vi.fn();
    const layer = document.createElement('div');
    layer.setAttribute('data-modal-layer', '');
    document.body.appendChild(layer);
    render(single(onClose));
    press(layer);
    layer.remove();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('reads a press on an attachment as a press on its owner', () => {
    const onClose = vi.fn();
    const attachment = document.createElement('div');
    document.body.appendChild(attachment);
    render(single(onClose));
    const unregister = registerPressAttachment(attachment, q('#inner'));
    press(attachment);
    expect(onClose).not.toHaveBeenCalled();
    unregister();
    press(attachment);
    expect(onClose).toHaveBeenCalledTimes(1);
    attachment.remove();
  });

  it('takes the latest onClose without re-attaching the listeners', () => {
    const first = vi.fn();
    const second = vi.fn();
    const add = vi.spyOn(document, 'addEventListener');
    const anchorRef = createRef<HTMLButtonElement>();
    render(single(first, anchorRef));
    const attached = add.mock.calls.length;
    render(single(second, anchorRef));
    expect(add.mock.calls.length).toBe(attached);
    add.mockRestore();
    press(outside);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe('Escape', () => {
  it('closes, and returns the focus to the anchor', () => {
    const onClose = vi.fn();
    render(single(onClose));
    q('#inner').focus();
    key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(q('#anchor'));
  });

  it('ignores a defaultPrevented Escape', () => {
    const onClose = vi.fn();
    render(single(onClose));
    const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    e.preventDefault();
    act(() => void document.dispatchEvent(e));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('ignores Escape during IME composition', () => {
    const onClose = vi.fn();
    render(single(onClose));
    key('Escape', { isComposing: true });
    key('Escape', { keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores other keys', () => {
    const onClose = vi.fn();
    render(single(onClose));
    key('Enter');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('close', () => {
  it('the close handed to a function child calls onClose and returns the focus to the anchor', () => {
    const onClose = vi.fn();
    const anchorRef = createRef<HTMLButtonElement>();
    // Children as a function (typed as a node for `createElement`'s children argument).
    const withClose = ((close: () => void) => {
      handed.close = close;
      return createElement(Inner);
    }) as unknown as ReactNode;
    render(
      createElement(
        'div',
        null,
        createElement('button', { id: 'anchor', ref: anchorRef }),
        createElement(Popover, { anchorRef, role: 'dialog', 'aria-label': 'P', onClose }, withClose),
      ),
    );
    q('#inner').focus();
    act(() => handed.close());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(q('#anchor'));
  });
});

describe('nesting', () => {
  /** An outer popover holding the inner one's anchor; `showInner` says whether the inner is drawn. */
  function nested(outer: () => void, inner: () => void, showInner = true) {
    const outerAnchor = createRef<HTMLButtonElement>();
    const innerAnchor = createRef<HTMLButtonElement>();
    const innerPopover = createElement(Popover, { key: 'in', anchorRef: innerAnchor, role: 'dialog', 'aria-label': 'in', onClose: inner });
    return createElement(
      'div',
      null,
      createElement('button', { id: 'outer-anchor', ref: outerAnchor }),
      createElement(
        Popover,
        { anchorRef: outerAnchor, role: 'dialog', 'aria-label': 'out', onClose: outer },
        createElement('button', { id: 'inner-anchor', ref: innerAnchor }),
        showInner ? innerPopover : null,
      ),
    );
  }

  it('Escape closes only the inner popover; a second one closes the outer', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    render(nested(outer, inner));
    key('Escape');
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
    render(nested(outer, inner, false));
    key('Escape');
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it('the same when the inner opens after the outer (the outer registered first)', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    render(nested(outer, inner, false));
    render(nested(outer, inner, true));
    key('Escape');
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  /** The inner closes with a commit of its own inside its listener, like a microtask between the
   * two listeners in a real browser: it leaves the registry before the outer listener runs. */
  function Racing({ outer, mountedTogether }: { outer: () => void; mountedTogether: boolean }) {
    const [outerAnchor] = useState(() => createRef<HTMLButtonElement>());
    const [innerAnchor] = useState(() => createRef<HTMLButtonElement>());
    const [inner, setInner] = useState(mountedTogether);
    return createElement(
      'div',
      null,
      createElement('button', { ref: outerAnchor }),
      createElement(
        Popover,
        { anchorRef: outerAnchor, role: 'dialog', 'aria-label': 'out', onClose: outer },
        createElement('button', { ref: innerAnchor, id: 'open-inner', onClick: () => setInner(true) }),
        inner
          ? createElement(Popover, {
              anchorRef: innerAnchor,
              role: 'dialog',
              'aria-label': 'in',
              onClose: () => flushSync(() => setInner(false)),
            })
          : null,
      ),
    );
  }

  it('the outer does not close when the inner left the registry between the two listeners (mounted together)', () => {
    const outer = vi.fn();
    render(createElement(Racing, { outer, mountedTogether: true }));
    key('Escape');
    expect(outer).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
  });

  it('the same when the inner opened after the outer', () => {
    const outer = vi.fn();
    render(createElement(Racing, { outer, mountedTogether: false }));
    act(() => q('#open-inner').click());
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(2);
    key('Escape');
    expect(outer).not.toHaveBeenCalled();
  });

  it('a press inside the outer panel but outside the inner closes only the inner, even when the inner unmounts at once', () => {
    const outer = vi.fn();
    render(createElement(Racing, { outer, mountedTogether: true }));
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(2);
    press(document.querySelector('[aria-label="out"]')!);
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it('a press inside the outer panel but outside the inner closes only the inner', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    render(nested(outer, inner));
    press(q('#inner-anchor'));
    // The inner's anchor is inside the outer panel and is the inner's own anchor: nothing closes.
    expect(inner).not.toHaveBeenCalled();
    expect(outer).not.toHaveBeenCalled();
    press(document.querySelector('[aria-label="out"]')!);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
    press(outside);
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it('with an outer, an inner and an unrelated popover open, Escape closes the inner and the unrelated one only', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    const other = vi.fn();
    const otherAnchor = createRef<HTMLButtonElement>();
    render(
      createElement(
        'div',
        null,
        nested(outer, inner),
        createElement('button', { ref: otherAnchor }),
        createElement(Popover, { anchorRef: otherAnchor, role: 'dialog', 'aria-label': 'other', onClose: other }),
      ),
    );
    key('Escape');
    expect(inner).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it('two popovers that are not nested both close on one Escape', () => {
    const a = vi.fn();
    const b = vi.fn();
    const aAnchor = createRef<HTMLButtonElement>();
    const bAnchor = createRef<HTMLButtonElement>();
    render(
      createElement(
        'div',
        null,
        createElement('button', { ref: aAnchor }),
        createElement('button', { ref: bAnchor }),
        createElement(Popover, { anchorRef: aAnchor, role: 'dialog', 'aria-label': 'a', onClose: a }),
        createElement(Popover, { anchorRef: bAnchor, role: 'dialog', 'aria-label': 'b', onClose: b }),
      ),
    );
    key('Escape');
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });
});

describe('the rest of Popover', () => {
  it('returns the focus to the anchor after an outside press', () => {
    const onClose = vi.fn();
    render(single(onClose));
    q('#inner').focus();
    press(outside);
    expect(document.activeElement).toBe(q('#anchor'));
  });

  it('works under StrictMode (the registry survives the double effects)', () => {
    const onClose = vi.fn();
    render(createElement(StrictMode, null, single(onClose)));
    press(q('#inner'));
    expect(onClose).not.toHaveBeenCalled();
    key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('puts the panel in ref, and the width and padding on it', () => {
    const anchorRef = createRef<HTMLButtonElement>();
    const ref = createRef<HTMLDivElement>();
    render(
      createElement(
        'div',
        null,
        createElement('button', { ref: anchorRef }),
        createElement(Popover, { anchorRef, ref, role: 'menu', 'aria-label': 'm', width: 'fit', padding: 'menu', onClose: () => {} }),
      ),
    );
    expect(ref.current).toBe(q('[role="menu"]'));
    expect(ref.current!.dataset.width).toBe('fit');
    expect(ref.current!.dataset.padding).toBe('menu');
  });

  it('places against positionRef, and align end lines up with its right edge', () => {
    const anchorRef = createRef<HTMLButtonElement>();
    const positionRef = createRef<HTMLDivElement>();
    const ref = createRef<HTMLDivElement>();
    const rect = (left: number, right: number) =>
      ({ left, right, top: 100, bottom: 120, width: right - left, height: 20, x: left, y: 100, toJSON: () => ({}) }) as DOMRect;
    const spyRect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return this.id === 'pos' ? rect(300, 500) : rect(0, 10);
    });
    render(
      createElement(
        'div',
        null,
        createElement('button', { ref: anchorRef }),
        createElement('div', { ref: positionRef, id: 'pos' }),
        createElement(Popover, { anchorRef, positionRef, ref, role: 'dialog', 'aria-label': 'p', align: 'end', onClose: () => {} }),
      ),
    );
    spyRect.mockRestore();
    // happy-dom lays nothing out, so the panel is 0px wide: its left edge is the positionRef's right edge.
    expect(ref.current!.style.left).toBe('500px');
  });
});
