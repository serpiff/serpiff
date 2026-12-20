// @vitest-environment happy-dom
//
// `RightPanelSplit` (docs/design.md §47): the panel is drawn only while it is open, a session is on
// screen and the row has been measured; the heading replaces the tab strip.

import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useAppStore } from '../../store';
import { RightPanelSplit } from './RightPanelSplit';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let rowWidth = 1400;
let originalResizeObserver: unknown;
let originalClientWidth: PropertyDescriptor | undefined;

class FakeResizeObserver {
  cb: () => void;
  constructor(cb: () => void) {
    this.cb = cb;
  }
  observe() {
    this.cb();
  }
  disconnect() {}
}

beforeEach(() => {
  rowWidth = 1400;
  originalResizeObserver = (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver;
  originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeResizeObserver;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => rowWidth });
  useAppStore.setState({ rightPanelTab: null, rightPanelWidth: 420, fullFile: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = originalResizeObserver;
  if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
  else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
  useAppStore.setState({ rightPanelTab: null, rightPanelWidth: 420 });
});

function render(available: boolean) {
  act(() => root.render(createElement(RightPanelSplit, { available } as ComponentProps<typeof RightPanelSplit>, createElement('div', { id: 'main' }))));
}
const panel = () => container.querySelector<HTMLElement>('[data-right-panel]:not([data-closed])');

describe('RightPanelSplit', () => {
  it('draws nothing while closed, and always draws its children', () => {
    render(true);
    expect(panel()).toBeNull();
    expect(container.querySelector('#main')).not.toBeNull();
  });

  it('draws the panel with its heading (no tab strip) once open', () => {
    useAppStore.setState({ rightPanelTab: 'claude' });
    render(true);
    expect(panel()?.style.width).toBe('420px');
    expect(container.querySelector('[role="tab"]')).toBeNull();
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    const heading = container.querySelector('[data-right-panel-heading]')!;
    expect(heading.textContent).toBe('Claude');
    expect(heading.querySelector('button[aria-label="Close panel"]')).not.toBeNull();
  });

  it('follows the open tab', () => {
    render(true);
    act(() => useAppStore.setState({ rightPanelTab: 'claude' }));
    expect(panel()).not.toBeNull();
    act(() => useAppStore.getState().closeRightPanel());
    expect(panel()).toBeNull();
  });

  it('draws nothing without a usable session', () => {
    useAppStore.setState({ rightPanelTab: 'claude' });
    render(false);
    expect(panel()).toBeNull();
  });

  it('draws nothing before the row is measured', () => {
    useAppStore.setState({ rightPanelTab: 'claude' });
    rowWidth = 0;
    render(true);
    expect(panel()).toBeNull();
  });

  it('cuts the panel so .main keeps its minimum', () => {
    useAppStore.setState({ rightPanelTab: 'claude', rightPanelWidth: 800 });
    rowWidth = 900;
    render(true);
    expect(panel()?.style.width).toBe('540px');
  });
});

describe('the drawn width Party Snake keeps clear of', () => {
  it('is the saved width on a wide row, 0 while closed', () => {
    useAppStore.setState({ rightPanelTab: 'claude' });
    render(true);
    expect(useAppStore.getState().rightPanelDrawnWidth).toBe(420);
    act(() => useAppStore.getState().closeRightPanel());
    expect(useAppStore.getState().rightPanelDrawnWidth).toBe(0);
  });

  it('is the width cut to a narrow row (saved 800, row 900: 540), and 0 once unmounted', () => {
    useAppStore.setState({ rightPanelTab: 'claude', rightPanelWidth: 800 });
    rowWidth = 900;
    render(true);
    expect(useAppStore.getState().rightPanelDrawnWidth).toBe(540);
    act(() => root.unmount());
    expect(useAppStore.getState().rightPanelDrawnWidth).toBe(0);
    root = createRoot(container);
  });
});

