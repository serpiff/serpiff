// @vitest-environment happy-dom
//
// `UpdaterBridge` (docs/design.md §17 「更新の間の表示」): the app's `updater://state` goes to the
// store, and `idle` (which can arrive twice) clears it.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UpdaterState } from '../../lib/tauri';
import { useAppStore } from '../../store';
import { UpdaterBridge } from './UpdaterBridge';

let emit: (state: UpdaterState) => void = () => {};
const stop = vi.fn();
const listenUpdaterState = vi.fn<(handler: (state: UpdaterState) => void) => () => void>();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  listenUpdaterState: (handler: (state: UpdaterState) => void) => listenUpdaterState(handler),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  stop.mockReset();
  listenUpdaterState.mockReset().mockImplementation((handler) => {
    emit = handler;
    return stop;
  });
  useAppStore.setState({ updaterState: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  container.remove();
});

describe('UpdaterBridge', () => {
  it('mirrors the stages into the store, and idle (twice) clears it', () => {
    act(() => root.render(createElement(UpdaterBridge)));
    act(() => emit({ phase: 'downloading', percent: 3 }));
    expect(useAppStore.getState().updaterState).toEqual({ phase: 'downloading', percent: 3 });
    act(() => emit({ phase: 'installing' }));
    expect(useAppStore.getState().updaterState).toEqual({ phase: 'installing' });
    act(() => emit({ phase: 'idle' }));
    expect(useAppStore.getState().updaterState).toBeNull();
    act(() => emit({ phase: 'idle' }));
    expect(useAppStore.getState().updaterState).toBeNull();
  });

  it('stops listening when it unmounts', () => {
    act(() => root.render(createElement(UpdaterBridge)));
    act(() => root.unmount());
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
