// @vitest-environment happy-dom
//
// `LoadingOverlay` (docs/design.md §7「セッションを開く間の表示」): the scenes it mirrors (the app's
// update included), the page under it going inert, the window's keys and the menu's accelerators
// stopping.

import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FILES, SESSION_INFO } from '../../../.storybook/fixtures';
import { GlobalShortcuts } from '../../App';
import { OFFLINE_TEST_DEFAULT_OPTIONS } from '../../api/queryDefaults';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { isInputBlocked } from '../../lib/inputBlock';
import { useAppStore } from '../../store';
import { OpenBridge } from '../OpenBridge/OpenBridge';
import { resetOpenSeqForTest } from '../OpenBridge/openSeq';
import { LoadingOverlay } from './LoadingOverlay';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = SESSION_INFO.id;
let container: HTMLDivElement;
let root: Root;
let sessionAnswer: () => Promise<unknown>;
let filesAnswer: () => Promise<unknown>;
let commitFilesAnswer: () => Promise<unknown>;
let openAnswer: () => Promise<unknown>;
const never = () => new Promise<never>(() => {});

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(readOnly = false, commit: string | null = null, withBridge = false) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: OFFLINE_TEST_DEFAULT_OPTIONS }) },
        createElement(
          DiffSourceProvider,
          { readOnly, commit } as never,
          createElement('div', null, createElement(GlobalShortcuts), createElement('button', { id: 'under' }, 'under'), createElement(LoadingOverlay), withBridge ? createElement(OpenBridge) : null),
        ),
      ),
    );
  });
  await settle();
}

const overlay = () => document.querySelector('[data-loading-overlay]');
const caption = () => overlay()?.textContent ?? null;

function press(key: string) {
  act(() => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  // The applied request number is remembered across tests (module value and `sessionStorage`).
  resetOpenSeqForTest();
  sessionStorage.clear();
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  sessionAnswer = () => Promise.resolve(SESSION_INFO);
  filesAnswer = () => Promise.resolve(FILES);
  commitFilesAnswer = () => Promise.resolve(FILES);
  openAnswer = () => Promise.resolve({ opening: false, session_id: null, seq: null });
  apiGet.mockReset().mockImplementation((path) => {
    if (path.split('?')[0] === `/api/sessions/${ID}`) return sessionAnswer();
    if (path === `/api/sessions/${ID}/files`) return filesAnswer();
    if (path === `/api/sessions/${ID}/commits/abc/files`) return commitFilesAnswer();
    if (path === '/api/open') return openAnswer();
    if (path === '/api/sessions') return Promise.resolve([]);
    return never();
  });
  // `windowWidth` wide enough to dock the sidebar (§13), so `b` flips the saved open/closed.
  useAppStore.setState({ ...useAppStore.getInitialState(), windowWidth: 1600, selectedSessionId: ID }, true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  // `finally`: a throwing unmount must not leave the next tests offline.
  try {
    act(() => root.unmount());
  } finally {
    onlineManager.setOnline(true);
    container.remove();
    for (const el of [...document.body.querySelectorAll('[data-test-extra]')]) el.remove();
  }
});

describe('LoadingOverlay scenes', () => {
  it('shows nothing when nothing is being waited for', async () => {
    await mount();
    expect(overlay()).toBeNull();
    expect(isInputBlocked()).toBe(false);
  });

  it('does not cover the window while the server processes a CLI request (the header shows it instead)', async () => {
    await mount();
    act(() => useAppStore.getState().setOpeningModes(['review']));
    expect(overlay()).toBeNull();
    expect(isInputBlocked()).toBe(false);
    expect(container.hasAttribute('inert')).toBe(false);
    expect(useAppStore.getState().openingModes).toEqual(['review']);
    // The page's own keys keep working.
    press('?');
    expect(useAppStore.getState().helpOpen).toBe(true);
    act(() => useAppStore.getState().setOpeningModes([]));
  });

  it('does not show Loading session… / Loading files… in Develop, nor stop the input, though the reads go on (§7)', async () => {
    useAppStore.setState({ appMode: 'develop' });
    sessionAnswer = never;
    await mount();
    expect(caption()).toBeNull();
    expect(isInputBlocked()).toBe(false);
    expect(container.hasAttribute('inert')).toBe(false);
    expect(apiGet.mock.calls.some(([p]) => p.split('?')[0] === `/api/sessions/${ID}`)).toBe(true);
    // Switching shows the wait at once, and switching back drops it.
    act(() => useAppStore.getState().setAppMode('review'));
    expect(caption()).toBe('Loading session…');
    expect(isInputBlocked()).toBe(true);
    act(() => useAppStore.getState().setAppMode('develop'));
    expect(caption()).toBeNull();
    expect(isInputBlocked()).toBe(false);
    expect(container.hasAttribute('inert')).toBe(false);
  });

  it('does not show Loading files… in Develop', async () => {
    useAppStore.setState({ appMode: 'develop' });
    filesAnswer = never;
    await mount();
    expect(caption()).toBeNull();
    expect(isInputBlocked()).toBe(false);
    act(() => useAppStore.getState().setAppMode('review'));
    expect(caption()).toBe('Loading files…');
  });

  it('shows the app update in Develop too', async () => {
    useAppStore.setState({ appMode: 'develop' });
    await mount();
    act(() => useAppStore.getState().setUpdaterState({ phase: 'installing' }));
    expect(caption()).toBe('Installing update…');
    expect(isInputBlocked()).toBe(true);
  });

  it('says each stage of the app update, and goes away on idle (§17)', async () => {
    await mount();
    const set = (u: Parameters<ReturnType<typeof useAppStore.getState>['setUpdaterState']>[0]) => act(() => useAppStore.getState().setUpdaterState(u));
    set({ phase: 'downloading', percent: 42 });
    expect(caption()).toBe('Downloading update… 42%');
    expect(isInputBlocked()).toBe(true);
    set({ phase: 'downloading' });
    expect(caption()).toBe('Downloading update…');
    set({ phase: 'installing' });
    expect(caption()).toBe('Installing update…');
    set({ phase: 'relaunching' });
    expect(caption()).toBe('Relaunching…');
    set(null);
    expect(overlay()).toBeNull();
    expect(isInputBlocked()).toBe(false);
  });

  it('puts the update ahead of Loading session…', async () => {
    sessionAnswer = never;
    await mount();
    expect(caption()).toBe('Loading session…');
    act(() => useAppStore.getState().setUpdaterState({ phase: 'installing' }));
    expect(caption()).toBe('Installing update…');
    act(() => useAppStore.getState().setUpdaterState(null));
    expect(caption()).toBe('Loading session…');
  });

  it('shows the update even while Setup replaces the session', async () => {
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: new QueryClient({ defaultOptions: OFFLINE_TEST_DEFAULT_OPTIONS }) },
          createElement(DiffSourceProvider, { readOnly: false, commit: null } as never, createElement(LoadingOverlay, { suppressFetching: true })),
        ),
      );
    });
    expect(overlay()).toBeNull();
    act(() => useAppStore.getState().setUpdaterState({ phase: 'relaunching' }));
    expect(caption()).toBe('Relaunching…');
  });

  it('says Loading session… while the session has no data and is being fetched', async () => {
    sessionAnswer = never;
    await mount();
    expect(caption()).toBe('Loading session…');
  });

  it('is gone when the session fetch failed, so the failure screen shows', async () => {
    sessionAnswer = () => Promise.reject(new Error('500'));
    await mount();
    expect(overlay()).toBeNull();
  });

  it('does not cover the failure screen with the files of a session that failed to load', async () => {
    sessionAnswer = () => Promise.reject(new Error('500'));
    filesAnswer = never;
    await mount();
    expect(overlay()).toBeNull();
  });

  it('says Loading files… while the session is known and the files are on their way', async () => {
    filesAnswer = never;
    await mount();
    expect(caption()).toBe('Loading files…');
  });

  it('does not show for files that are not being fetched (Commits with no commit)', async () => {
    filesAnswer = never;
    await mount(true);
    expect(overlay()).toBeNull();
  });

  it('does not cover the window for a commit\'s files in Commits (readOnly)', async () => {
    commitFilesAnswer = never;
    await mount(true, 'abc');
    expect(overlay()).toBeNull();
    expect(isInputBlocked()).toBe(false);
  });

  it('does not stay up when the window goes offline: the local server is still asked', async () => {
    onlineManager.setOnline(false);
    await mount();
    expect(overlay()).toBeNull();
    expect(apiGet).toHaveBeenCalledWith(`/api/sessions/${ID}/files`);
  });

  it('shows nothing for the Setup screen, but still for the app update', async () => {
    sessionAnswer = never;
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: new QueryClient() },
          createElement(DiffSourceProvider, { readOnly: false, commit: null } as never, createElement(LoadingOverlay, { suppressFetching: true })),
        ),
      );
    });
    await settle();
    expect(overlay()).toBeNull();
    act(() => useAppStore.getState().setUpdaterState({ phase: 'installing' }));
    expect(caption()).toBe('Installing update…');
  });
});

describe('LoadingOverlay blocks input', () => {
  it('makes the page inert and gives it back', async () => {
    await mount();
    act(() => useAppStore.getState().setUpdaterState({ phase: 'installing' }));
    expect(container.hasAttribute('inert')).toBe(true);
    expect(overlay()!.hasAttribute('inert')).toBe(false);
    act(() => useAppStore.getState().setUpdaterState(null));
    expect(container.hasAttribute('inert')).toBe(false);
  });

  it('stops the window key handlers, then lets them work again', async () => {
    await mount();
    press('b');
    expect(useAppStore.getState().sidebarPanel).toBeNull(); // control: the shortcut works
    press('b');
    expect(useAppStore.getState().sidebarPanel).not.toBeNull();

    act(() => useAppStore.getState().setUpdaterState({ phase: 'installing' }));
    press('b');
    press('?');
    expect(useAppStore.getState().sidebarPanel).not.toBeNull();
    expect(useAppStore.getState().helpOpen).toBe(false);

    act(() => useAppStore.getState().setUpdaterState(null));
    press('b');
    expect(useAppStore.getState().sidebarPanel).toBeNull();
  });

  it('flags the input as blocked for the app menu while it is up', async () => {
    await mount();
    expect(isInputBlocked()).toBe(false);
    act(() => useAppStore.getState().setUpdaterState({ phase: 'installing' }));
    expect(isInputBlocked()).toBe(true);
    act(() => useAppStore.getState().setUpdaterState(null));
    expect(isInputBlocked()).toBe(false);
  });

  it('also stops keyup', async () => {
    await mount();
    const seen = vi.fn();
    window.addEventListener('keyup', seen);
    const up = () => act(() => void document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'b', bubbles: true })));
    up();
    expect(seen).toHaveBeenCalledTimes(1);
    act(() => useAppStore.getState().setUpdaterState({ phase: 'installing' }));
    up();
    expect(seen).toHaveBeenCalledTimes(1);
    window.removeEventListener('keyup', seen);
  });

  it('leaves alone what was inert before, and does not make it usable afterwards', async () => {
    const other = document.createElement('div');
    other.setAttribute('data-test-extra', '');
    other.setAttribute('inert', '');
    document.body.appendChild(other);
    await mount();
    act(() => useAppStore.getState().setUpdaterState({ phase: 'installing' }));
    act(() => useAppStore.getState().setUpdaterState(null));
    expect(other.hasAttribute('inert')).toBe(true);
    expect(container.hasAttribute('inert')).toBe(false);
  });

  it('gives focus back to what had it (the in-app terminal) when it goes', async () => {
    await mount();
    const under = document.getElementById('under') as HTMLButtonElement;
    under.focus();
    act(() => useAppStore.getState().setUpdaterState({ phase: 'installing' }));
    under.blur(); // inert drops the focus
    expect(document.activeElement).not.toBe(under);
    act(() => useAppStore.getState().setUpdaterState(null));
    expect(document.activeElement).toBe(under);
  });

  it('renders at once (the fade-in is a CSS animation, not a timer)', async () => {
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
    await mount();
    setTimeoutSpy.mockClear();
    act(() => useAppStore.getState().setUpdaterState({ phase: 'installing' }));
    expect(overlay()!.querySelector('img')).not.toBeNull();
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    setTimeoutSpy.mockRestore();
  });

  it('does not cover the window while opening, and Loading files… comes once the new session is selected', async () => {
    useAppStore.setState({ selectedSessionId: null });
    openAnswer = () => Promise.resolve({ opening: true, session_id: null, seq: null });
    await mount(false, null, true);
    expect(overlay()).toBeNull();
    expect(isInputBlocked()).toBe(false);
    sessionAnswer = never;
    // The first read of session 7 is the open's own (which mode it belongs to, Issue #1168); the later ones never come.
    let reads = 0;
    apiGet.mockImplementation((path) =>
      path.split('?')[0] === '/api/sessions/7'
        ? ++reads === 1
          ? Promise.resolve({ ...SESSION_INFO, id: 7 })
          : never()
        : path === '/api/open'
          ? Promise.resolve({ opening: false, session_id: 7, seq: 1 })
          : path === '/api/sessions'
            ? Promise.resolve([])
            : never(),
    );
    await act(async () => {
      window.dispatchEvent(new Event('serpiff:open'));
    });
    await settle();
    expect(useAppStore.getState().selectedSessionId).toBe(7);
    // The open's own read of the session is cached by now: the overlay waits for the files.
    expect(caption()).toBe('Loading files…');
  });
});
