// @vitest-environment happy-dom
//
// The shared SegmentedControl (docs/design.md §53): radiogroup / radio / aria-checked, roving
// tabindex, arrows with wrap-around, Home / End, and selection following focus.

import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SegmentedControl } from './SegmentedControl';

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

const OPTIONS = [
  { value: 'x', label: 'X' },
  { value: 'y', label: 'Y' },
  { value: 'z', label: 'Z' },
];

function Harness({ initial = 'x' }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return createElement(SegmentedControl<string>, {
    options: OPTIONS,
    value,
    onChange: setValue,
    'aria-label': 'Pick',
  });
}
function mount(initial?: string) {
  act(() => root.render(createElement(Harness, { initial })));
}
const radios = () => [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
const checked = () => radios().map((r) => r.getAttribute('aria-checked'));
function key(el: Element, k: string) {
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });
}

describe('SegmentedControl', () => {
  it('is a radiogroup of radios with aria-checked, and no aria-pressed', () => {
    mount();
    expect(container.querySelector('[role="radiogroup"]')!.getAttribute('aria-label')).toBe('Pick');
    expect(checked()).toEqual(['true', 'false', 'false']);
    expect(radios().some((r) => r.hasAttribute('aria-pressed'))).toBe(false);
  });

  it('puts only the checked radio in the Tab order (the first when none is checked)', () => {
    mount('y');
    expect(radios().map((r) => r.tabIndex)).toEqual([-1, 0, -1]);
    act(() => root.unmount());
    root = createRoot(container);
    mount('none');
    expect(radios().map((r) => r.tabIndex)).toEqual([0, -1, -1]);
  });

  it('moves the selection with the arrows and wraps, focusing the new one', () => {
    mount();
    key(radios()[0]!, 'ArrowRight');
    expect(checked()).toEqual(['false', 'true', 'false']);
    expect(document.activeElement).toBe(radios()[1]);
    key(radios()[1]!, 'ArrowDown');
    key(radios()[2]!, 'ArrowRight');
    expect(checked()).toEqual(['true', 'false', 'false']);
    key(radios()[0]!, 'ArrowLeft');
    expect(checked()).toEqual(['false', 'false', 'true']);
    key(radios()[2]!, 'ArrowUp');
    expect(checked()).toEqual(['false', 'true', 'false']);
  });

  it('goes to the first / last with Home / End, and a click selects', () => {
    mount('y');
    key(radios()[1]!, 'End');
    expect(checked()).toEqual(['false', 'false', 'true']);
    key(radios()[2]!, 'Home');
    expect(checked()).toEqual(['true', 'false', 'false']);
    act(() => radios()[2]!.click());
    expect(checked()).toEqual(['false', 'false', 'true']);
  });

  it('with nothing selected, ← goes to the last and → to the first', () => {
    mount('none');
    key(radios()[0]!, 'ArrowLeft');
    expect(checked()).toEqual(['false', 'false', 'true']);
    act(() => root.unmount());
    root = createRoot(container);
    mount('none');
    key(radios()[0]!, 'ArrowRight');
    expect(checked()).toEqual(['true', 'false', 'false']);
  });

  describe('a disabled segment', () => {
    function WithDisabled({ options }: { options: { value: string; label: string; disabled?: boolean; title?: string }[] }) {
      const [value, setValue] = useState('x');
      return createElement(SegmentedControl<string>, { options, value, onChange: setValue, 'aria-label': 'Pick' });
    }
    const mountWith = (options: { value: string; label: string; disabled?: boolean; title?: string }[]) =>
      act(() => root.render(createElement(WithDisabled, { options })));

    it('is disabled with its title, cannot be clicked, and the arrows step over it', () => {
      mountWith([OPTIONS[0]!, { ...OPTIONS[1]!, disabled: true, title: 'not now' }, OPTIONS[2]!]);
      expect(radios()[1]!.disabled).toBe(true);
      expect(radios()[1]!.title).toBe('not now');
      act(() => radios()[1]!.click());
      expect(checked()).toEqual(['true', 'false', 'false']);
      key(radios()[0]!, 'ArrowRight');
      expect(checked()).toEqual(['false', 'false', 'true']);
      key(radios()[2]!, 'ArrowLeft');
      expect(checked()).toEqual(['true', 'false', 'false']);
    });

    it('with the only other segment disabled, the arrows leave the selection where it is', () => {
      mountWith([OPTIONS[0]!, { ...OPTIONS[1]!, disabled: true }]);
      key(radios()[0]!, 'ArrowRight');
      key(radios()[0]!, 'End');
      expect(checked()).toEqual(['true', 'false']);
    });
  });
});
