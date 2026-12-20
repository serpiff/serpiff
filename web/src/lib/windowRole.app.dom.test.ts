// @vitest-environment happy-dom
//
// `startWindowRole` and `runForwarded` (docs/design.md §89 「web が自分の立場を知る」), with the app's commands and events mocked.

import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../store';

const calls: Array<[string, unknown]> = [];
let roleAnswer: () => Promise<unknown>;
const listeners = new Map<string, (e: { payload: unknown }) => void>();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args: unknown) => {
    calls.push([cmd, args]);
    return cmd === 'window_role' ? roleAnswer() : Promise.resolve();
  },
}));
vi.mock('./tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tauri')>()),
  isApp: () => true,
  listenOwnEvent: (event: string, handler: (e: { payload: unknown }) => void) => {
    listeners.set(event, handler);
    return Promise.resolve(() => listeners.delete(event));
  },
}));

import { resetFreshForTest, runForwarded, startingWindowMode, startWindowRole, takeFreshWindow, WINDOW_MODE_KEY } from './windowRole';

let qc: QueryClient;
let stop: () => void;
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const names = () => calls.map((c) => c[0]);

beforeEach(() => {
  calls.length = 0;
  resetFreshForTest();
  listeners.clear();
  sessionStorage.clear();
  qc = new QueryClient();
  useAppStore.setState({ ...useAppStore.getInitialState() }, true);
  roleAnswer = () => Promise.resolve({ label: 'main', fixed_mode: null, fresh: false });
});
afterEach(() => {
  stop?.();
  takeFreshWindow();
});

describe('startWindowRole', () => {
  it('reports the mode only after the app has answered the role question', async () => {
    useAppStore.setState({ appMode: 'develop' });
    stop = startWindowRole(qc);
    await flush();
    expect(names().filter((n) => n === 'window_role' || n === 'report_mode')).toEqual(['window_role', 'report_mode']);
    expect(calls.find((c) => c[0] === 'report_mode')![1]).toEqual({ mode: 'develop' });
  });

  it('does not report while fixed, and the fixed mode wins over the stored one', async () => {
    useAppStore.setState({ appMode: 'review' });
    roleAnswer = () => Promise.resolve({ label: 'second', fixed_mode: 'develop', fresh: false });
    stop = startWindowRole(qc);
    await flush();
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(names()).not.toContain('report_mode');
  });

  it('takes whether the app can open a second window from its answer and its events (docs/design.md §109)', async () => {
    expect(useAppStore.getState().canOpenNewWindow).toBe(false);
    roleAnswer = () => Promise.resolve({ label: 'main', fixed_mode: null, fresh: false, can_open_new_window: true, can_set_dock_badge: true });
    stop = startWindowRole(qc);
    await flush();
    expect(useAppStore.getState().canOpenNewWindow).toBe(true);
    expect(useAppStore.getState().canSetDockBadge).toBe(true);
    listeners.get('serpiff:windows-changed')!({ payload: { label: 'main', fixed_mode: null, fresh: false, can_open_new_window: false } });
    expect(useAppStore.getState().canOpenNewWindow).toBe(false);
    expect(useAppStore.getState().canSetDockBadge).toBe(false);
  });

  it('does not offer a second window when the answer does not say (an older app, Windows)', async () => {
    stop = startWindowRole(qc);
    await flush();
    expect(useAppStore.getState().canOpenNewWindow).toBe(false);
  });

  it('reports a change of mode of an unfixed window, and keeps the mode for a reload', async () => {
    stop = startWindowRole(qc);
    await flush();
    useAppStore.getState().setAppMode('develop');
    await flush();
    expect(calls.filter((c) => c[0] === 'report_mode').map((c) => c[1])).toEqual([{ mode: 'review' }, { mode: 'develop' }]);
    expect(sessionStorage.getItem(WINDOW_MODE_KEY)).toBe('develop');
  });

  it('drops the answer when a windows-changed was heard before it', async () => {
    let resolve!: (v: unknown) => void;
    roleAnswer = () => new Promise((r) => (resolve = r));
    stop = startWindowRole(qc);
    await flush();
    listeners.get('serpiff:windows-changed')!({ payload: { label: 'main', fixed_mode: null, fresh: false } });
    resolve({ label: 'main', fixed_mode: 'develop', fresh: true });
    await flush();
    expect(useAppStore.getState().fixedMode).toBeNull();
    // `fresh` is told once by the app: it is taken though the event came first.
    expect(takeFreshWindow()).toBe(true);
  });

  it('ignores a fresh that comes after the first read has taken it', async () => {
    let resolve!: (v: unknown) => void;
    roleAnswer = () => new Promise((r) => (resolve = r));
    stop = startWindowRole(qc);
    await flush();
    expect(takeFreshWindow()).toBe(false); // the first read, before the answer
    resolve({ label: 'main', fixed_mode: null, fresh: true });
    await flush();
    expect(takeFreshWindow()).toBe(false);
  });

  it('asks for the role even when listening fails, and remembers fresh once', async () => {
    roleAnswer = () => Promise.resolve({ label: 'second', fixed_mode: 'review', fresh: true });
    stop = startWindowRole(qc);
    await flush();
    expect(useAppStore.getState().fixedMode).toBe('review');
    expect(takeFreshWindow()).toBe(true);
    expect(takeFreshWindow()).toBe(false);
  });

  it('tells the app the mode it starts in, and runs what the other window handed over before it listened', async () => {
    useAppStore.setState({ appMode: 'develop' });
    roleAnswer = () => Promise.resolve({ label: 'main', fixed_mode: 'develop', fresh: false, pending: { action: 'openSessionInDevelop', args: [9] } });
    stop = startWindowRole(qc);
    await flush();
    expect(calls.find((c) => c[0] === 'window_role')![1]).toEqual({ mode: 'develop' });
    expect(useAppStore.getState().developSessionId).toBe(9);
  });

  it('is released when windows-changed says the other window is gone', async () => {
    roleAnswer = () => Promise.resolve({ label: 'main', fixed_mode: 'review', fresh: false });
    stop = startWindowRole(qc);
    await flush();
    listeners.get('serpiff:windows-changed')!({ payload: { label: 'main', fixed_mode: null, fresh: false } });
    expect(useAppStore.getState().fixedMode).toBeNull();
    useAppStore.getState().setAppMode('develop');
    expect(useAppStore.getState().appMode).toBe('develop');
  });
});

describe('runForwarded', () => {
  it('runs a known action for its own mode', () => {
    useAppStore.getState().setFixedMode('develop');
    runForwarded(qc, { action: 'openSessionInDevelop', args: [5] });
    expect(useAppStore.getState().developSessionId).toBe(5);
  });

  it('closes the PR action confirmation on a forwarded action, but not on setAppMode (Issue #1619)', () => {
    useAppStore.getState().setFixedMode('review');
    useAppStore.setState({ prActionRequest: { sessionId: 5, action: 'close' } });
    runForwarded(qc, { action: 'setAppMode', args: ['review'] });
    expect(useAppStore.getState().prActionRequest).not.toBeNull();
    runForwarded(qc, { action: 'openSessionInReview', args: [7] });
    expect(useAppStore.getState().prActionRequest).toBeNull();
  });

  it('does not run an action for the other mode, and does not hand it on', () => {
    useAppStore.getState().setFixedMode('develop');
    runForwarded(qc, { action: 'openSessionInReview', args: [5] });
    runForwarded(qc, { action: 'setAppMode', args: ['review'] });
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().selectedSessionId).not.toBe(5);
    expect(names()).not.toContain('open_in_other_window');
  });

  it('drops an unknown name', () => {
    runForwarded(qc, { action: 'setSelectedSessionId', args: [5] });
    expect(useAppStore.getState().selectedSessionId).not.toBe(5);
  });
});

describe('startingWindowMode', () => {
  it('is the address first, then the window storage, and either wins over the shared appMode', () => {
    useAppStore.setState({ appMode: 'develop' });
    expect(startingWindowMode()).toBeNull();
    sessionStorage.setItem(WINDOW_MODE_KEY, 'review');
    const mode = startingWindowMode();
    expect(mode).toBe('review');
    useAppStore.getState().setAppMode(mode!);
    expect(useAppStore.getState().appMode).toBe('review');
    history.replaceState(null, '', '/?mode=develop');
    expect(startingWindowMode()).toBe('develop');
    history.replaceState(null, '', '/');
  });
});
