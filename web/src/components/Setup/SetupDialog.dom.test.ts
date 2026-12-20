// @vitest-environment happy-dom
//
// `SetupDialog` on the shared Dialog (docs/design.md §48, §18 「手動」): it probes on every open, closes with
// Escape and the ✕ while front-most, and gives the focus back.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SETUP_OK } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import { SetupDialog } from './SetupDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let opener: HTMLButtonElement;

beforeEach(async () => {
  apiGet.mockReset();
  apiGet.mockResolvedValue(SETUP_OK);
  opener = document.createElement('button');
  document.body.appendChild(opener);
  opener.focus();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAppStore.setState({ setupOpen: true });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(SetupDialog)));
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  opener.remove();
  useAppStore.setState({ setupOpen: false });
});

const press = (init: KeyboardEventInit) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => void document.dispatchEvent(e));
  return e;
};

describe('SetupDialog', () => {
  it('probes the setup on every open, not only the first', async () => {
    expect(apiGet).toHaveBeenCalledWith('/api/setup');
    const calls = () => apiGet.mock.calls.filter(([path]) => path === '/api/setup').length;
    const before = calls();
    act(() => useAppStore.setState({ setupOpen: false }));
    await act(async () => useAppStore.setState({ setupOpen: true }));
    expect(calls()).toBe(before + 1);
  });

  it('closes on Escape and gives the focus back', () => {
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    press({ key: 'Escape' });
    expect(useAppStore.getState().setupOpen).toBe(false);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('leaves Escape to a dialog above it, and ignores it during IME composition', () => {
    press({ key: 'Escape', keyCode: 229 });
    expect(useAppStore.getState().setupOpen).toBe(true);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const above = createRoot(host);
    act(() => above.render(createElement(Dialog, { title: 'above', onClose: () => {} })));
    press({ key: 'Escape' });
    expect(useAppStore.getState().setupOpen).toBe(true);
    act(() => above.unmount());
    host.remove();
  });

  it('closes with the ✕', () => {
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    expect(useAppStore.getState().setupOpen).toBe(false);
  });
});
