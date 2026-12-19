// @vitest-environment happy-dom
//
// `lib/tauri.ts` (docs/design.md §17 「IPC」): where the folder chooser is
// offered, and what `pickDirectory` hands the plugin.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { answerAppDialog, canPickDirectory, confirmAction, fetchAppDialogs, listenAppDialogsChanged, listenMenuEvent, listenUpdaterState, pickDirectory, quitApp, setDockBadge, setMenuItemEnabled } from './tauri';
import { setInputBlocked } from './inputBlock';

const getToken = vi.fn<() => string | null>();
vi.mock('../api/token', () => ({ getToken: () => getToken() }));

const open = vi.fn<(options: Record<string, unknown>) => Promise<string | null>>();
vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: (options: Record<string, unknown>) => open(options),
}));

const listen = vi.fn<(event: string, handler: () => void) => Promise<() => void>>();
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: (event: string, handler: () => void) => listen(event, handler) }),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: (event: string, handler: () => void) => listen(event, handler),
}));

const invoke = vi.fn<(cmd: string, args: Record<string, unknown>) => Promise<unknown>>();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args: Record<string, unknown>) => invoke(cmd, args),
}));

const setBadgeCount = vi.fn<(count?: number) => Promise<void>>();
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ setBadgeCount: (count?: number) => setBadgeCount(count) }),
}));

const win = window as unknown as { __TAURI_INTERNALS__?: unknown };

beforeEach(() => {
  getToken.mockReset();
  getToken.mockReturnValue(null);
  delete win.__TAURI_INTERNALS__;
  open.mockReset();
  listen.mockReset();
  invoke.mockReset();
  invoke.mockResolvedValue(undefined);
  setBadgeCount.mockReset();
  setBadgeCount.mockResolvedValue(undefined);
});

afterEach(() => {
  delete win.__TAURI_INTERNALS__;
});

describe('canPickDirectory', () => {
  it('is false in a plain browser (no token, no Tauri)', () => {
    expect(canPickDirectory()).toBe(false);
  });

  it('is false for `serve --token` opened in a browser (token, no Tauri)', () => {
    getToken.mockReturnValue('abc');
    expect(canPickDirectory()).toBe(false);
  });

  it('is false for a Tauri window without the startup token', () => {
    win.__TAURI_INTERNALS__ = {};
    expect(canPickDirectory()).toBe(false);
  });

  it('is true in the app (token and Tauri)', () => {
    getToken.mockReturnValue('abc');
    win.__TAURI_INTERNALS__ = {};
    expect(canPickDirectory()).toBe(true);
  });
});

describe('pickDirectory', () => {
  it('returns null when the dialog is cancelled', async () => {
    open.mockResolvedValue(null);
    expect(await pickDirectory()).toBeNull();
  });

  it('returns the chosen path and opens a single-directory chooser', async () => {
    open.mockResolvedValue('/Users/me/repo');
    expect(await pickDirectory('/Users/me')).toBe('/Users/me/repo');
    expect(open).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      defaultPath: '/Users/me',
    });
  });
});

describe('confirmAction', () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    error.mockRestore();
    vi.unstubAllGlobals();
  });

  // The dialog itself and the queue are tested with `ConfirmDialog` (docs/design.md §48).
  it('is false (and logged) when no ConfirmDialog is mounted, never window.confirm or the plugin', async () => {
    const winConfirm = vi.fn(() => true);
    vi.stubGlobal('confirm', winConfirm);
    getToken.mockReturnValue('abc');
    win.__TAURI_INTERNALS__ = {};
    expect(await confirmAction('Sure?')).toBe(false);
    expect(error).toHaveBeenCalled();
    expect(winConfirm).not.toHaveBeenCalled();
  });
});

describe('menu bridge (docs/design.md §17 「メニュー」)', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('does nothing outside the app', async () => {
    const handler = vi.fn();
    const stop = listenMenuEvent('close-session', handler);
    setMenuItemEnabled('close-session', true);
    await flush();
    stop();
    expect(listen).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  describe('in the app', () => {
    beforeEach(() => {
      getToken.mockReturnValue('abc');
      win.__TAURI_INTERNALS__ = {};
    });

    it('calls the handler when the app emits the item\'s event', async () => {
      const unlisten = vi.fn();
      listen.mockResolvedValue(unlisten);
      const handler = vi.fn();
      const stop = listenMenuEvent('close-session', handler);
      await flush();
      expect(listen).toHaveBeenCalledWith('menu://close-session', expect.any(Function));
      const emit = listen.mock.calls[0][1] as () => void;
      emit();
      expect(handler).toHaveBeenCalledTimes(1);
      stop();
      expect(unlisten).toHaveBeenCalledTimes(1);
    });

    it('drops the app menu\'s events while the loading overlay blocks input (§7)', async () => {
      listen.mockResolvedValue(vi.fn());
      const handler = vi.fn();
      const stop = listenMenuEvent('close-session', handler);
      await flush();
      const emit = listen.mock.calls[0][1] as () => void;
      setInputBlocked(true);
      emit();
      expect(handler).not.toHaveBeenCalled();
      setInputBlocked(false);
      emit();
      expect(handler).toHaveBeenCalledTimes(1);
      stop();
    });

    it('unlistens once registered when the cleanup ran first', async () => {
      const unlisten = vi.fn();
      listen.mockResolvedValue(unlisten);
      const stop = listenMenuEvent('close-session', vi.fn());
      stop();
      await flush();
      expect(unlisten).toHaveBeenCalledTimes(1);
    });

    it('enables/disables the item through the app command', async () => {
      setMenuItemEnabled('close-session', true);
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
      setMenuItemEnabled('close-session', false);
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
      expect(invoke.mock.calls).toEqual([
        ['set_close_session_enabled', { enabled: true }],
        ['set_close_session_enabled', { enabled: false }],
      ]);
    });

    it('logs and carries on when the command fails', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      invoke.mockRejectedValue(new Error('not allowed'));
      setMenuItemEnabled('close-session', true);
      await flush();
      expect(error).toHaveBeenCalled();
      error.mockRestore();
    });
  });
});

describe('setDockBadge (docs/design.md §34)', () => {
  it('does nothing outside the app', async () => {
    setDockBadge(3);
    await new Promise((r) => setTimeout(r, 0));
    expect(setBadgeCount).not.toHaveBeenCalled();
  });

  describe('in the app', () => {
    beforeEach(() => {
      getToken.mockReturnValue('abc');
      win.__TAURI_INTERNALS__ = {};
    });

    it('sets the count', async () => {
      setDockBadge(3);
      await vi.waitFor(() => expect(setBadgeCount).toHaveBeenCalledWith(3));
    });

    it('clears the badge with undefined at 0', async () => {
      setDockBadge(0);
      await vi.waitFor(() => expect(setBadgeCount).toHaveBeenCalledWith(undefined));
    });

    it('ignores a failure (Windows has no badge)', async () => {
      setBadgeCount.mockRejectedValue(new Error('not supported'));
      setDockBadge(2);
      await vi.waitFor(() => expect(setBadgeCount).toHaveBeenCalled());
    });
  });
});

describe('quitApp (docs/design.md §22)', () => {
  it('does nothing in a browser', async () => {
    expect(await quitApp()).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('calls the quit_app command in the app', async () => {
    getToken.mockReturnValue('abc');
    win.__TAURI_INTERNALS__ = {};
    invoke.mockResolvedValue(undefined);
    expect(await quitApp()).toBe(true);
    expect(invoke).toHaveBeenCalledWith('quit_app', undefined);
  });

  it('reports a failed quit', async () => {
    getToken.mockReturnValue('abc');
    win.__TAURI_INTERNALS__ = {};
    invoke.mockRejectedValue(new Error('denied'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await quitApp()).toBe(false);
    error.mockRestore();
  });
});

describe('updater state bridge (docs/design.md §17 「更新の間の表示」)', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('does nothing outside the app', async () => {
    const stop = listenUpdaterState(vi.fn());
    await flush();
    stop();
    expect(listen).not.toHaveBeenCalled();
  });

  describe('the stage of an update that began before this window opened (§89)', () => {
    const setup = () => {
      getToken.mockReturnValue('abc');
      win.__TAURI_INTERNALS__ = {};
      listen.mockResolvedValue(vi.fn());
    };

    it('asks the app once after listening and passes a running stage on', async () => {
      setup();
      invoke.mockResolvedValue({ phase: 'downloading', percent: 40 });
      const handler = vi.fn();
      listenUpdaterState(handler);
      await flush();
      expect(invoke).toHaveBeenCalledWith('updater_phase', undefined);
      expect(handler.mock.calls).toEqual([[{ phase: 'downloading', percent: 40 }]]);
    });

    it('passes nothing on when no update runs', async () => {
      setup();
      invoke.mockResolvedValue(null);
      const handler = vi.fn();
      listenUpdaterState(handler);
      await flush();
      expect(handler).not.toHaveBeenCalled();
    });

    it('drops the answer when an event came first', async () => {
      setup();
      let answer: (v: unknown) => void = () => {};
      invoke.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const handler = vi.fn();
      listenUpdaterState(handler);
      await flush();
      const emit = listen.mock.calls[0][1] as unknown as (e: { payload: unknown }) => void;
      emit({ payload: { phase: 'installing' } });
      answer({ phase: 'downloading', percent: 1 });
      await flush();
      expect(handler.mock.calls).toEqual([[{ phase: 'installing' }]]);
    });

    it('drops the answer after the cleanup', async () => {
      setup();
      let answer: (v: unknown) => void = () => {};
      invoke.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const handler = vi.fn();
      const stop = listenUpdaterState(handler);
      await flush();
      stop();
      answer({ phase: 'installing' });
      await flush();
      expect(handler).not.toHaveBeenCalled();
    });
  });

  it('passes the payloads of updater://state to the handler and unlistens', async () => {
    getToken.mockReturnValue('abc');
    win.__TAURI_INTERNALS__ = {};
    const unlisten = vi.fn();
    listen.mockResolvedValue(unlisten);
    const handler = vi.fn();
    const stop = listenUpdaterState(handler);
    await flush();
    expect(listen).toHaveBeenCalledWith('updater://state', expect.any(Function));
    const emit = listen.mock.calls[0][1] as unknown as (e: { payload: unknown }) => void;
    emit({ payload: { phase: 'downloading', percent: 7 } });
    emit({ payload: null });
    expect(handler.mock.calls).toEqual([[{ phase: 'downloading', percent: 7 }]]);
    stop();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  describe('in the app', () => {
    beforeEach(() => {
      getToken.mockReturnValue('abc');
      win.__TAURI_INTERNALS__ = {};
    });

    it('drops payloads outside the contract', async () => {
      listen.mockResolvedValue(vi.fn());
      const handler = vi.fn();
      const stop = listenUpdaterState(handler);
      await flush();
      const emit = listen.mock.calls[0][1] as unknown as (e: { payload: unknown }) => void;
      for (const payload of [
        { phase: 'unknown' },
        { phase: 'downloading', percent: -1 },
        { phase: 'downloading', percent: 101 },
        { phase: 'downloading', percent: 4.5 },
        { phase: 'downloading', percent: '5' },
        'installing',
        undefined,
      ]) {
        emit({ payload });
      }
      expect(handler).not.toHaveBeenCalled();
      for (const payload of [{ phase: 'downloading', percent: 0 }, { phase: 'downloading', percent: 100 }, { phase: 'downloading' }, { phase: 'installing' }, { phase: 'relaunching' }, { phase: 'idle' }]) {
        emit({ payload });
      }
      expect(handler).toHaveBeenCalledTimes(6);
      stop();
    });

    it('still delivers while the loading overlay blocks input (it is what raises the overlay)', async () => {
      listen.mockResolvedValue(vi.fn());
      const handler = vi.fn();
      const stop = listenUpdaterState(handler);
      await flush();
      const emit = listen.mock.calls[0][1] as unknown as (e: { payload: unknown }) => void;
      setInputBlocked(true);
      emit({ payload: { phase: 'installing' } });
      setInputBlocked(false);
      expect(handler).toHaveBeenCalledWith({ phase: 'installing' });
      stop();
    });

    it('unlistens once registered when the cleanup ran first', async () => {
      const unlisten = vi.fn();
      listen.mockResolvedValue(unlisten);
      const stop = listenUpdaterState(vi.fn());
      stop();
      await flush();
      expect(unlisten).toHaveBeenCalledTimes(1);
    });
  });
});

describe('the app dialogs bridge (docs/design.md §48 「アプリ内の確認と知らせ」)', () => {
  const inApp = () => {
    getToken.mockReturnValue('abc');
    win.__TAURI_INTERNALS__ = {};
  };

  it('reads nothing, answers nothing and listens to nothing outside the app', async () => {
    expect(await fetchAppDialogs()).toEqual([]);
    expect(await answerAppDialog(1, 'ok')).toBe(true);
    const stop = await listenAppDialogsChanged(vi.fn());
    stop();
    expect(invoke).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it('reads the queue with get_app_dialogs', async () => {
    inApp();
    const queue = [{ id: 3, kind: 'updateNotABundle' }];
    invoke.mockResolvedValue(queue as never);
    expect(await fetchAppDialogs()).toEqual(queue);
    expect(invoke).toHaveBeenCalledWith('get_app_dialogs', undefined);
  });

  it('answers with answer_app_dialog { id, button } and passes on whether the app took it', async () => {
    inApp();
    invoke.mockResolvedValueOnce(true as never).mockResolvedValueOnce(false as never);
    expect(await answerAppDialog(4, 'later')).toBe(true);
    expect(invoke).toHaveBeenCalledWith('answer_app_dialog', { id: 4, button: 'later' });
    expect(await answerAppDialog(4, 'later')).toBe(false);
  });

  it('listens to app-dialogs://changed, resolving once registered, and calls the handler without a payload', async () => {
    inApp();
    const unlisten = vi.fn();
    listen.mockResolvedValue(unlisten);
    const handler = vi.fn();
    const stop = await listenAppDialogsChanged(handler);
    expect(listen).toHaveBeenCalledWith('app-dialogs://changed', expect.any(Function));
    (listen.mock.calls[0][1] as unknown as (e: unknown) => void)({ payload: null });
    expect(handler).toHaveBeenCalledTimes(1);
    stop();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('resolves to a no-op when listening fails', async () => {
    inApp();
    listen.mockRejectedValue(new Error('no'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stop = await listenAppDialogsChanged(vi.fn());
    expect(() => stop()).not.toThrow();
    error.mockRestore();
  });
});
