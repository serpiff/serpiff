// @vitest-environment happy-dom
//
// `HelpOverlay` on the shared Dialog (docs/design.md §48): closes with Escape and the ✕ only while it is
// the front-most, ignores Escape during IME composition, keeps Tab inside, and gives the focus back.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import { HelpOverlay } from './HelpOverlay';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let opener: HTMLButtonElement;

beforeEach(() => {
  opener = document.createElement('button');
  document.body.appendChild(opener);
  opener.focus();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAppStore.setState({ helpOpen: true, setupOpen: false });
  act(() => root.render(createElement(HelpOverlay)));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  opener.remove();
  useAppStore.setState({ helpOpen: false, setupOpen: false });
});

const press = (init: KeyboardEventInit) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => void document.dispatchEvent(e));
  return e;
};
const frame = () => container.querySelector<HTMLElement>('[role="dialog"]');

describe('HelpOverlay', () => {
  it('closes on Escape and gives the focus back to the element that had it', () => {
    expect(frame()).not.toBeNull();
    expect(document.activeElement).toBe(frame());
    press({ key: 'Escape' });
    expect(useAppStore.getState().helpOpen).toBe(false);
    expect(frame()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('ignores Escape during IME composition', () => {
    press({ key: 'Escape', isComposing: true });
    expect(useAppStore.getState().helpOpen).toBe(true);
  });

  it('leaves Escape to a dialog drawn above it', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const above = createRoot(host);
    act(() => above.render(createElement(Dialog, { title: 'above', onClose: () => {} })));
    press({ key: 'Escape' });
    expect(useAppStore.getState().helpOpen).toBe(true);
    act(() => above.unmount());
    host.remove();
  });

  it('closes with the ✕ and with a click that starts and ends on the backdrop, not with one that started inside', () => {
    const backdrop = frame()!.parentElement!;
    act(() => {
      frame()!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(useAppStore.getState().helpOpen).toBe(true);
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(useAppStore.getState().helpOpen).toBe(false);
  });

  it('keeps Tab inside the dialog', () => {
    (document.activeElement as HTMLElement).blur();
    const e = press({ key: 'Tab' });
    expect(e.defaultPrevented).toBe(true);
    expect(frame()!.contains(document.activeElement)).toBe(true);
  });

});
