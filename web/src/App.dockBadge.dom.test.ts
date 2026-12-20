// @vitest-environment happy-dom
//
// `DockBadgeBridge` (docs/design.md §34 「アプリのアイコンのバッジ」, §109): the badge is set only where the app says it has one.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DockBadgeBridge } from './App';
import { useAppStore } from './store';

const setDockBadge = vi.fn<(count: number) => void>();
vi.mock('./lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/tauri')>()),
  setDockBadge: (count: number) => setDockBadge(count),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const render = (count: number) => act(() => root.render(createElement(DockBadgeBridge, { count })));

beforeEach(() => {
  setDockBadge.mockReset();
  useAppStore.setState({ canSetDockBadge: false });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('DockBadgeBridge', () => {
  it('does not call the badge where the app has none (Windows, or before the app has answered)', () => {
    render(3);
    render(4);
    expect(setDockBadge).not.toHaveBeenCalled();
  });

  it('sets the badge once the app says it has one, and follows the count', () => {
    render(3);
    act(() => useAppStore.getState().setCanSetDockBadge(true));
    expect(setDockBadge).toHaveBeenLastCalledWith(3);
    render(0);
    expect(setDockBadge).toHaveBeenLastCalledWith(0);
    expect(setDockBadge).toHaveBeenCalledTimes(2);
  });
});
