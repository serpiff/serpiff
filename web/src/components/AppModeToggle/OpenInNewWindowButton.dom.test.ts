// @vitest-environment happy-dom
//
// The header's `Open … in New Window` button (docs/design.md §89 「画面の中の入口」): only in the app and only while the window is alone.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../../store';
import { HeaderModeToggle } from './HeaderModeToggle';

let app = true;
const openNewWindow = vi.fn();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  isApp: () => app,
  openNewWindow: (mode: string) => openNewWindow(mode),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const render = () => act(() => root.render(createElement(HeaderModeToggle)));
const button = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);

beforeEach(() => {
  app = true;
  openNewWindow.mockReset();
  // The app says it can (macOS); Windows says it cannot, below.
  useAppStore.setState({ ...useAppStore.getInitialState(), canOpenNewWindow: true }, true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('Open in New Window button', () => {
  it('is right of the toggle in the app, and names the other mode', () => {
    render();
    const b = button('Open Develop in New Window')!;
    expect(b).not.toBeNull();
    expect(b.title).toBe('Open Develop in New Window');
    expect(button('Develop mode')!.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => useAppStore.getState().setAppMode('develop'));
    expect(button('Open Review in New Window')).not.toBeNull();
    expect(button('Open Develop in New Window')).toBeNull();
  });

  it('asks the app to open the other mode, handing over the mode the window shows', () => {
    render();
    act(() => button('Open Develop in New Window')!.click());
    expect(openNewWindow).toHaveBeenCalledWith('review');
  });

  it('is not drawn with two windows (fixed), and comes back when the fixing is lifted', () => {
    useAppStore.getState().setFixedMode('review');
    render();
    expect(button('Open Develop in New Window')).toBeNull();
    act(() => useAppStore.getState().setFixedMode(null));
    expect(button('Open Develop in New Window')).not.toBeNull();
  });

  it('is not drawn where the app cannot open a second window (Windows, docs/design.md §109)', () => {
    useAppStore.getState().setCanOpenNewWindow(false);
    render();
    expect(button('Open Develop in New Window')).toBeNull();
    expect(button('Develop mode')).not.toBeNull();
    act(() => useAppStore.getState().setCanOpenNewWindow(true));
    expect(button('Open Develop in New Window')).not.toBeNull();
  });

  it('is not drawn in a browser', () => {
    app = false;
    render();
    expect(button('Open Develop in New Window')).toBeNull();
    expect(button('Develop mode')).not.toBeNull();
  });
});
