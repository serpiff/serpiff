// @vitest-environment happy-dom
//
// `HeaderOverflowMenu`'s own rows (docs/design.md §7 「「…」メニュー」): they follow the moved
// buttons behind a separator, and stand alone (no separator) when nothing has moved.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HEADER_BUTTON_ORDER } from '../../lib/headerOverflow';
import type { HeaderButtonKey } from '../../lib/headerOverflow';
import { HeaderOverflowMenu } from './HeaderOverflowMenu';
import type { OverflowMenuItemContent } from './HeaderOverflowMenu';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ITEMS = Object.fromEntries(
  HEADER_BUTTON_ORDER.map((k) => [k, { icon: null, label: k, onSelect: vi.fn(), closesMenu: false }]),
) as unknown as Record<HeaderButtonKey, OverflowMenuItemContent>;
const EXTRA: OverflowMenuItemContent[] = [
  { icon: null, label: 'Keyboard shortcuts', onSelect: vi.fn(), closesMenu: true },
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.querySelectorAll('body > button').forEach((b) => b.remove());
});

async function mount(
  keys: HeaderButtonKey[],
  { items = ITEMS, extraItems = EXTRA, onClose = vi.fn() }: { items?: typeof ITEMS; extraItems?: OverflowMenuItemContent[]; onClose?: () => void } = {},
) {
  const anchor = document.createElement('button');
  document.body.appendChild(anchor);
  const anchorRef = { current: anchor };
  await act(async () => {
    root.render(createElement(HeaderOverflowMenu, { anchorRef, keys, items, extraItems, onClose }));
  });
  return { anchor, onClose };
}

const labels = () => [...container.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
const separators = () => container.querySelectorAll('[role="separator"]').length;

describe('HeaderOverflowMenu extraItems', () => {
  it('shows only its own row, with no separator, when nothing has moved', async () => {
    await mount([]);
    expect(labels()).toEqual(['Keyboard shortcuts']);
    expect(separators()).toBe(0);
  });

  it('puts one separator before its row when buttons have moved', async () => {
    await mount(['settings']);
    expect(labels()).toEqual(['settings', 'Keyboard shortcuts']);
    expect(separators()).toBe(1);
  });

  it('keeps the toggle/other separator too when both groups moved', async () => {
    await mount(['settings', 'eye']);
    expect(separators()).toBe(2);
  });
});

const rows = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
const menu = () => container.querySelector<HTMLElement>('[role="menu"]')!;

function press(key: string) {
  act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
}

/** A focusout from the first row to `related`, as the browser reports it. */
function focusOut(related: Element | null) {
  act(() => {
    rows()[0].dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: related }));
  });
}

describe('HeaderOverflowMenu focus and keys', () => {
  it('focuses the first enabled row when it opens', async () => {
    const items = { ...ITEMS, eye: { ...ITEMS.eye, disabled: true } } as typeof ITEMS;
    await mount(['eye', 'settings'], { items });
    expect(rows()[0].disabled).toBe(true);
    expect(document.activeElement).toBe(rows()[1]);
  });

  it('moves between rows with ArrowDown / ArrowUp (wrapping), skipping disabled ones, and Home / End', async () => {
    const items = { ...ITEMS, settings: { ...ITEMS.settings, disabled: true } } as typeof ITEMS;
    await mount(['eye', 'settings', 'comments'], { items, extraItems: [] });
    const r = rows();
    const names = r.map((b) => b.textContent);
    expect(names.length).toBe(3);
    const enabled = r.filter((b) => !b.disabled);
    expect(document.activeElement).toBe(enabled[0]);
    press('ArrowDown');
    expect(document.activeElement).toBe(enabled[1]);
    press('ArrowDown');
    expect(document.activeElement).toBe(enabled[0]);
    press('ArrowUp');
    expect(document.activeElement).toBe(enabled[1]);
    press('Home');
    expect(document.activeElement).toBe(enabled[0]);
    press('End');
    expect(document.activeElement).toBe(enabled[enabled.length - 1]);
  });

  it('closes on a focusout to somewhere outside the panel and the anchor', async () => {
    const { onClose } = await mount(['eye']);
    const other = document.createElement('button');
    document.body.appendChild(other);
    focusOut(other);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not close on a focusout to null, into the panel, or onto the anchor', async () => {
    const { anchor, onClose } = await mount(['eye', 'settings']);
    focusOut(null);
    focusOut(rows()[1]);
    focusOut(anchor);
    expect(menu()).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on Escape and on an outside press, returning the focus to the anchor', async () => {
    const { anchor, onClose } = await mount(['eye']);
    act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(anchor);
    rows()[0].focus();
    act(() => void document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true })));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(anchor);
  });

  it('a row with closesMenu and returnFocusOnClose closes and returns the focus to the anchor', async () => {
    const onSelect = vi.fn();
    const { anchor, onClose } = await mount([], {
      extraItems: [{ icon: null, label: 'Settings', onSelect, closesMenu: true, returnFocusOnClose: true }],
    });
    act(() => rows()[0].click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(anchor);
  });
});
