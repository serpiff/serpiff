// @vitest-environment happy-dom
//
// `CloseSessionMenuBridge` (docs/design.md §17 「メニュー」): Close Session is enabled only while
// a session is selected and the Setup screen isn't covering it; the menu event closes the session.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CloseSessionMenuBridge } from './App';
import { useAppStore } from './store';

const setup = vi.hoisted(() => ({ ready: true, sessionFails: false }));
vi.mock('./api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api/client')>()),
  apiGet: (path: string) =>
    path.startsWith('/api/sessions/') && setup.sessionFails
      ? Promise.reject(new Error('down'))
      : Promise.resolve({ ready: setup.ready, kind: { type: 'local_branch', name: 'b' } }),
}));

const setMenuItemEnabled = vi.fn<(item: string, enabled: boolean) => void>();
const listenMenuEvent = vi.fn<(item: string, handler: () => void) => () => void>();
vi.mock('./lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/tauri')>()),
  setMenuItemEnabled: (item: string, enabled: boolean) => setMenuItemEnabled(item, enabled),
  listenMenuEvent: (item: string, handler: () => void) => listenMenuEvent(item, handler),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function mount(bridge: () => ReturnType<typeof createElement> = () => createElement(CloseSessionMenuBridge)) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, bridge()));
  });
}

beforeEach(() => {
  setMenuItemEnabled.mockReset();
  listenMenuEvent.mockReset();
  listenMenuEvent.mockReturnValue(() => {});
  setup.ready = true;
  setup.sessionFails = false;
  useAppStore.setState({ selectedSessionId: null, reviewOpen: false });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('CloseSessionMenuBridge', () => {
  it('starts disabled and follows the selected session', async () => {
    await mount();
    expect(setMenuItemEnabled).toHaveBeenLastCalledWith('close-session', false);
    await act(async () => useAppStore.getState().setSelectedSessionId(3));
    expect(setMenuItemEnabled).toHaveBeenLastCalledWith('close-session', true);
    await act(async () => useAppStore.getState().setSelectedSessionId(null));
    expect(setMenuItemEnabled).toHaveBeenLastCalledWith('close-session', false);
  });

  // Until the probe answers the app renders as if nothing were wrong (see `App`), so the item is
  // enabled for that moment and disabled once `ready: false` arrives.
  it('is disabled once the probe says Setup is showing', async () => {
    setup.ready = false;
    useAppStore.setState({ selectedSessionId: 3 });
    await mount();
    await vi.waitFor(() => expect(setMenuItemEnabled).toHaveBeenLastCalledWith('close-session', false));
  });

  it('closes the session (and the review dialog) when the menu event fires', async () => {
    useAppStore.setState({ selectedSessionId: 3, reviewOpen: true });
    await mount();
    const handler = listenMenuEvent.mock.calls[0][1];
    act(() => handler());
    expect(useAppStore.getState().selectedSessionId).toBeNull();
    expect(useAppStore.getState().reviewOpen).toBe(false);
  });
});
