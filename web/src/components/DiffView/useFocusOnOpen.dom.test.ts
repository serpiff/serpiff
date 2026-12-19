// @vitest-environment happy-dom
//
// The focus carried from an editor unmounted with the focus to the next one for the same draft, only while a kept draft's reveal waits
// for its editor (docs/design.md §16 "寄せる途中のフォーカスの持ち越し"). The order is built by hand here (a real browser flushes the
// effects after the wait ended; happy-dom flushes them before the observer's microtask).

import { act, createElement, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetFocusCarry, setRevealLanding, useFocusOnOpen } from './useFocusOnOpen';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Editor({ nonce }: { nonce: number }) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  // The textarea is found in the DOM instead of through a `ref` prop (the lint's refs rule flags that on a host element in a test).
  useLayoutEffect(() => {
    ref.current = document.querySelector('textarea');
  }, []);
  useFocusOnOpen(ref, nonce, undefined, true);
  return createElement('textarea');
}

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  resetFocusCarry();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetFocusCarry();
});

const textarea = () => container.querySelector('textarea');

async function carryOver(keepCarried: boolean) {
  await act(async () => {
    root.render(createElement(Editor, { nonce: 7 }));
  });
  textarea()!.focus();
  expect(document.activeElement).toBe(textarea());
  setRevealLanding(true);
  // The focused editor goes (it moved elsewhere) ...
  await act(async () => {
    root.render(null);
  });
  expect(textarea()).toBeNull();
  // ... the wait ends because the editor was drawn, and only then does the editor mount.
  setRevealLanding(false, keepCarried);
  await act(async () => {
    root.render(createElement(Editor, { nonce: 7 }));
  });
}

describe('useFocusOnOpen carry', () => {
  it('the wait ended with keepCarried: the editor that mounts next for the same nonce takes the focus', async () => {
    await carryOver(true);
    expect(document.activeElement).toBe(textarea());
  });

  it('the wait ended without keepCarried: the carry is forgotten, the editor does not take the focus', async () => {
    await carryOver(false);
    expect(document.activeElement).not.toBe(textarea());
  });
});
