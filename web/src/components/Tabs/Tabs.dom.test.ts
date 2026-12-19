// @vitest-environment happy-dom
//
// The shared Tabs (docs/design.md §53): the roles / aria, roving tabindex, ←/→ with wrap-around,
// Home / End, skipping disabled tabs, selection following focus, and the lone-tab label.

import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Tabs, TabsLabel } from './Tabs';
import type { TabItem } from './Tabs';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
});

const ITEMS: TabItem<string>[] = [
  { id: 'a', label: 'A', tabId: 'tab-a', controls: 'panel' },
  { id: 'b', label: 'B', disabled: true },
  { id: 'c', label: 'C', suffix: '!' },
];

function Harness({ items = ITEMS, onChange }: { items?: TabItem<string>[]; onChange?: (id: string) => void }) {
  const [value, setValue] = useState('a');
  return createElement(Tabs<string>, {
    items,
    value,
    onChange: (id: string) => {
      onChange?.(id);
      setValue(id);
    },
    'aria-label': 'Sample',
  });
}

function mount(props: Parameters<typeof Harness>[0] = {}) {
  act(() => root.render(createElement(Harness, props)));
}
const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
function key(el: Element, k: string) {
  // A key press comes from the focused element, which is in the row.
  (el as HTMLElement).focus();
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });
}
const selected = () => tabs().map((t) => t.getAttribute('aria-selected'));

describe('Tabs', () => {
  it('has a tablist with tabs, aria-selected, aria-controls and an id', () => {
    mount();
    const list = container.querySelector('[role="tablist"]')!;
    expect(list.getAttribute('aria-label')).toBe('Sample');
    expect(selected()).toEqual(['true', 'false', 'false']);
    expect(tabs()[0]!.id).toBe('tab-a');
    expect(tabs()[0]!.getAttribute('aria-controls')).toBe('panel');
    expect(tabs()[1]!.getAttribute('aria-disabled')).toBe('true');
    expect(tabs()[2]!.textContent).toBe('C!');
  });

  it('puts only the selected tab in the Tab order', () => {
    mount();
    expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1, -1]);
  });

  it('moves with ← / → and wraps, selecting and focusing, and skips a disabled tab', () => {
    mount();
    key(tabs()[0]!, 'ArrowRight');
    expect(selected()).toEqual(['false', 'false', 'true']);
    expect(document.activeElement).toBe(tabs()[2]);
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, -1, 0]);
    key(tabs()[2]!, 'ArrowRight');
    expect(selected()).toEqual(['true', 'false', 'false']);
    expect(document.activeElement).toBe(tabs()[0]);
    key(tabs()[0]!, 'ArrowLeft');
    expect(selected()).toEqual(['false', 'false', 'true']);
  });

  it('keeps the focus on the selected tab when onChange refuses the move (#1024)', () => {
    function Refuse() {
      const [value] = useState('a');
      return createElement(Tabs<string>, { items: ITEMS, value, onChange: () => {}, 'aria-label': 'Sample' });
    }
    act(() => root.render(createElement(Refuse)));
    key(tabs()[0]!, 'ArrowRight');
    expect(selected()).toEqual(['true', 'false', 'false']);
    expect(document.activeElement).toBe(tabs()[0]);
    expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    key(tabs()[0]!, 'End');
    expect(document.activeElement).toBe(tabs()[0]);
  });

  it('does not pull the focus back when onChange has moved it out of the row', () => {
    const outside = document.createElement('textarea');
    document.body.appendChild(outside);
    try {
      mount({ onChange: () => outside.focus() });
      key(tabs()[0]!, 'ArrowRight');
      expect(selected()).toEqual(['false', 'false', 'true']);
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it('goes to the first / last with Home / End', () => {
    mount();
    key(tabs()[0]!, 'End');
    expect(selected()).toEqual(['false', 'false', 'true']);
    key(tabs()[2]!, 'Home');
    expect(selected()).toEqual(['true', 'false', 'false']);
  });

  it('ignores other keys, and does not call onChange for a disabled tab click or the same tab', () => {
    const onChange = vi.fn();
    mount({ onChange });
    key(tabs()[0]!, 'a');
    act(() => tabs()[1]!.click());
    expect(onChange).not.toHaveBeenCalled();
    act(() => tabs()[2]!.click());
    expect(onChange).toHaveBeenCalledWith('c');
  });

  it('does nothing on arrows with a single enabled tab', () => {
    const onChange = vi.fn();
    mount({ items: [{ id: 'a', label: 'A' }], onChange });
    key(tabs()[0]!, 'ArrowRight');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('skips a disabled first / last tab on Home / End', () => {
    mount({
      items: [
        { id: 'a', label: 'A', disabled: true },
        { id: 'b', label: 'B' },
        { id: 'c', label: 'C' },
        { id: 'd', label: 'D', disabled: true },
      ],
    });
    // The selected value 'a' is itself disabled; End goes to the last enabled one, Home back to the first enabled.
    key(tabs()[0]!, 'End');
    expect(selected()).toEqual(['false', 'false', 'true', 'false']);
    key(tabs()[2]!, 'Home');
    expect(selected()).toEqual(['false', 'true', 'false', 'false']);
  });

  it('moves on from a selected tab that is itself disabled', () => {
    mount({ items: [{ id: 'a', label: 'A', disabled: true }, { id: 'b', label: 'B' }] });
    expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1]);
    key(tabs()[0]!, 'ArrowRight');
    expect(selected()).toEqual(['false', 'true']);
  });

  it('with no selected tab, the first enabled one is the Tab stop and the arrows enter from the ends', () => {
    const items: TabItem<string>[] = [
      { id: 'x', label: 'X', disabled: true },
      { id: 'y', label: 'Y' },
      { id: 'z', label: 'Z' },
      { id: 'w', label: 'W', disabled: true },
    ];
    const onChange = vi.fn();
    act(() => root.render(createElement(Tabs<string>, { items, value: 'none', onChange })));
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, 0, -1, -1]);
    key(tabs()[1]!, 'ArrowLeft');
    expect(onChange).toHaveBeenLastCalledWith('z');
    key(tabs()[1]!, 'ArrowRight');
    expect(onChange).toHaveBeenLastCalledWith('y');
  });

  it('keepFocus stops the mouse press from taking the focus, and className is added to the tabs class', () => {
    act(() =>
      root.render(createElement(Tabs<string>, { items: ITEMS, value: 'a', onChange: () => {}, keepFocus: true, className: 'outer' })),
    );
    const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      tabs()[0]!.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(true);
    const list = container.querySelector('[role="tablist"]')!;
    expect(list.classList.contains('outer')).toBe(true);
    expect(list.className).toContain('tabs');
    act(() => root.render(createElement(Tabs<string>, { items: ITEMS, value: 'a', onChange: () => {} })));
    const ev2 = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      tabs()[0]!.dispatchEvent(ev2);
    });
    expect(ev2.defaultPrevented).toBe(false);
  });

  it('colours the label only for a marked tab, and TabsLabel is not a tab', () => {
    mount({ items: [{ id: 'a', label: 'A', mark: true }] });
    expect(tabs()[0]!.firstElementChild!.className).toContain('mark');
    act(() => root.render(createElement(TabsLabel, { mark: true } as { mark: true; children: string }, 'Q')));
    expect(container.querySelector('[role="tab"]')).toBeNull();
    expect(container.textContent).toBe('Q');
  });
});
