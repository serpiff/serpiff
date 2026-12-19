// @vitest-environment happy-dom
//
// `isModalDialogOpen` (Issue #147) reads the DOM, so it needs one; the rest of `searchBar.test.ts`
// is pure logic and stays in the `node` environment.

import { afterEach, describe, expect, it } from 'vitest';

import { isFrontModal, isModalDialogOpen, isPressOnLayerAbove, pressOrigin, registerPressAttachment } from './searchBar';

afterEach(() => {
  document.body.innerHTML = '';
});

function add(html: string) {
  document.body.insertAdjacentHTML('beforeend', html);
}

describe('isModalDialogOpen', () => {
  it('is true when an aria-modal="true" dialog or alertdialog is in the document', () => {
    add('<div role="dialog" aria-modal="true"></div>');
    expect(isModalDialogOpen()).toBe(true);
    document.body.innerHTML = '';
    add('<div role="alertdialog" aria-modal="true"></div>');
    expect(isModalDialogOpen()).toBe(true);
  });

  it('is true for a nested one, and false once it is removed', () => {
    add('<main><div><div id="d" role="dialog" aria-modal="true"></div></div></main>');
    expect(isModalDialogOpen()).toBe(true);
    document.getElementById('d')?.remove();
    expect(isModalDialogOpen()).toBe(false);
  });

  it('is false with no dialog', () => {
    add('<main><button>x</button></main>');
    expect(isModalDialogOpen()).toBe(false);
  });

  it('ignores aria-modal="false" and a role="dialog" without aria-modal', () => {
    add('<div role="dialog" aria-modal="false"></div><div role="dialog"></div>');
    expect(isModalDialogOpen()).toBe(false);
  });

  it('looks only under the given root', () => {
    add('<div id="a"><div aria-modal="true"></div></div><div id="b"></div>');
    expect(isModalDialogOpen(document.getElementById('a')!)).toBe(true);
    expect(isModalDialogOpen(document.getElementById('b')!)).toBe(false);
  });
});

describe('isFrontModal', () => {
  const modals = () => [...document.querySelectorAll('[aria-modal="true"]')];

  it('is false for null, even with a modal in the document', () => {
    expect(isFrontModal(null)).toBe(false);
    add('<div aria-modal="true"></div>');
    expect(isFrontModal(null)).toBe(false);
  });

  it('is true for the only modal', () => {
    add('<div aria-modal="true"></div>');
    expect(isFrontModal(modals()[0]!)).toBe(true);
  });

  it('is true only for the last modal in DOM order', () => {
    add('<div aria-modal="true"></div><section><div aria-modal="true"></div></section><div aria-modal="true"></div>');
    const [a, b, c] = modals();
    expect(isFrontModal(a!)).toBe(false);
    expect(isFrontModal(b!)).toBe(false);
    expect(isFrontModal(c!)).toBe(true);
  });

  it('does not count aria-modal="false" or a dialog without aria-modal after it', () => {
    add('<div id="a" aria-modal="true"></div><div aria-modal="false"></div><div role="dialog"></div>');
    expect(isFrontModal(document.getElementById('a'))).toBe(true);
  });

  it('is false for an element that is not a modal, or not in the document', () => {
    add('<div aria-modal="true"></div><button id="b"></button>');
    expect(isFrontModal(document.getElementById('b'))).toBe(false);
    expect(isFrontModal(document.createElement('div'))).toBe(false);
  });

  it('looks only under the given root', () => {
    add('<div id="r"><div id="in" aria-modal="true"></div></div><div aria-modal="true"></div>');
    expect(isFrontModal(document.getElementById('in'))).toBe(false);
    expect(isFrontModal(document.getElementById('in'), document.getElementById('r')!)).toBe(true);
  });
});

describe('isPressOnLayerAbove (Issue #978, docs/design.md §48)', () => {
  const el = (id: string) => document.getElementById(id)!;

  it('is false for a press outside every layer, and for a null or non-Node target', () => {
    add('<div id="panel"></div><div id="other"></div>');
    expect(isPressOnLayerAbove(el('other'), el('panel'))).toBe(false);
    expect(isPressOnLayerAbove(null, el('panel'))).toBe(false);
    expect(isPressOnLayerAbove(window, el('panel'))).toBe(false);
  });

  it('is true on a layer that does not contain self: the backdrop itself, its frame and a text node', () => {
    add('<div id="panel"></div><div id="layer" data-modal-layer><div id="frame">text</div></div>');
    expect(isPressOnLayerAbove(el('layer'), el('panel'))).toBe(true);
    expect(isPressOnLayerAbove(el('frame'), el('panel'))).toBe(true);
    expect(isPressOnLayerAbove(el('frame').firstChild, el('panel'))).toBe(true);
    expect(isPressOnLayerAbove(el('frame'), null)).toBe(true);
  });

  it('is false on a layer that contains self (a menu inside its own dialog)', () => {
    add('<div id="layer" data-modal-layer><div id="frame"><div id="menu"></div><div id="rest"></div></div></div>');
    expect(isPressOnLayerAbove(el('rest'), el('menu'))).toBe(false);
    expect(isPressOnLayerAbove(el('layer'), el('menu'))).toBe(false);
  });

  it('is true on a layer drawn inside self, which receivers leave to their contains check anyway', () => {
    // Either way the receiver does not close: its `contains` early return gives the same result.
    add('<div id="panel"><div data-modal-layer><div id="in"></div></div></div>');
    expect(isPressOnLayerAbove(el('in'), el('panel'))).toBe(true);
  });

  it('is false for a press in something drawn inside self, even when self sits in no layer', () => {
    add('<div id="panel"><div id="inner"></div></div>');
    expect(isPressOnLayerAbove(el('inner'), el('panel'))).toBe(false);
  });
});

describe('pressOrigin (Issue #985, docs/design.md §48)', () => {
  const el = (id: string) => document.getElementById(id)!;

  it('maps a press inside a registered attachment (itself, a descendant, a text node) to its owner', () => {
    add('<textarea id="owner"></textarea><div id="att"><span id="child">text</span></div>');
    registerPressAttachment(el('att'), el('owner'));
    expect(pressOrigin(el('att'))).toBe(el('owner'));
    expect(pressOrigin(el('child'))).toBe(el('owner'));
    expect(pressOrigin(el('child').firstChild)).toBe(el('owner'));
  });

  it('returns the target itself outside any attachment, and for null or a non-Node target', () => {
    add('<textarea id="owner"></textarea><div id="att"></div><div id="other"></div>');
    registerPressAttachment(el('att'), el('owner'));
    expect(pressOrigin(el('other'))).toBe(el('other'));
    expect(pressOrigin(el('owner'))).toBe(el('owner'));
    expect(pressOrigin(null)).toBeNull();
    expect(pressOrigin(window)).toBe(window);
  });

  it('returns the target again once the attachment is unregistered', () => {
    add('<textarea id="owner"></textarea><div id="att"><span id="child"></span></div>');
    const unregister = registerPressAttachment(el('att'), el('owner'));
    unregister();
    expect(pressOrigin(el('child'))).toBe(el('child'));
  });
});
