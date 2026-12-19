// @vitest-environment happy-dom
//
// The mode toggle (docs/design.md §59 「モードのトグル」): one button that swaps Review and Develop,
// its icon drawing the current mode.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppMode } from '../../lib/appMode';
import { AppModeToggle } from './AppModeToggle';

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

function render(mode: AppMode, onChange: (mode: AppMode) => void) {
  act(() => root.render(createElement(AppModeToggle, { mode, onChange })));
  const buttons = container.querySelectorAll('button');
  expect(buttons).toHaveLength(1);
  return buttons[0]!;
}

describe('AppModeToggle', () => {
  it('is one button that asks for Develop from Review', () => {
    const onChange = vi.fn();
    const button = render('review', onChange);
    expect(button.getAttribute('aria-label')).toBe('Develop mode');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.getAttribute('data-mode')).toBe('review');
    expect(button.getAttribute('title')).toBe('Review mode (switch to the Develop mode)');
    act(() => button.click());
    expect(onChange).toHaveBeenCalledWith('develop');
  });

  it('asks for Review from Develop', () => {
    const onChange = vi.fn();
    const button = render('develop', onChange);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.getAttribute('data-mode')).toBe('develop');
    expect(button.getAttribute('title')).toBe('Develop mode (switch to the Review mode)');
    act(() => button.click());
    expect(onChange).toHaveBeenCalledWith('review');
  });
});
