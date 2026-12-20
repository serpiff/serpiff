// The store's mode-changing actions in a window fixed to a mode (docs/design.md §89): an action to the other mode is handed to
// the other window and changes nothing here; one to its own mode, and every action of an unfixed window, work as before.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const forwardToOtherWindow = vi.fn();
vi.mock('./lib/otherWindow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/otherWindow')>()),
  forwardToOtherWindow: (action: string, args: unknown[], onFailure: (stillFixed: boolean) => void) => forwardToOtherWindow(action, args, onFailure),
}));

import { useAppStore } from './store';

beforeEach(() => {
  forwardToOtherWindow.mockReset();
  useAppStore.setState({ ...useAppStore.getInitialState() }, true);
});

describe('fixedMode', () => {
  it('is null at first, and fixing a window to a mode it is not in takes it there', () => {
    expect(useAppStore.getState().fixedMode).toBeNull();
    useAppStore.getState().setFixedMode('develop');
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().fixedMode).toBe('develop');
  });

  it('lets the window switch again once the fixing is lifted, in the mode it was in', () => {
    useAppStore.getState().setFixedMode('develop');
    useAppStore.getState().setFixedMode(null);
    expect(useAppStore.getState().appMode).toBe('develop');
    useAppStore.getState().setAppMode('review');
    expect(useAppStore.getState().appMode).toBe('review');
    expect(forwardToOtherWindow).not.toHaveBeenCalled();
  });

  it('hands every action to the other mode over and leaves this window as it was (Review window)', () => {
    const s = useAppStore.getState();
    s.setFixedMode('review');
    useAppStore.setState({ selectedSessionId: 4 });
    const before = useAppStore.getState();
    s.setAppMode('develop');
    s.openSessionInDevelop(5);
    s.openChatInDevelop(5, 6);
    s.openBotInDevelop(7);
    s.openStandaloneInDevelop(10);
    s.requestDevelopFromPr(8, 9);
    expect(forwardToOtherWindow.mock.calls.map((c) => c.slice(0, 2))).toEqual([
      ['setAppMode', ['develop']],
      ['openSessionInDevelop', [5]],
      ['openChatInDevelop', [5, 6]],
      ['openBotInDevelop', [7]],
      ['openStandaloneInDevelop', [10]],
      ['requestDevelopFromPr', [8, 9]],
    ]);
    const after = useAppStore.getState();
    expect(after.appMode).toBe('review');
    expect(after.selectedSessionId).toBe(4);
    expect(after.developSessionId).toBe(before.developSessionId);
    expect(after.developOpenNonce).toBe(before.developOpenNonce);
    expect(after.developPrRequest).toBeNull();
  });

  it('hands openSessionInReview and setAppMode over from the Develop window', () => {
    useAppStore.getState().setFixedMode('develop');
    useAppStore.getState().openSessionInReview(3);
    useAppStore.getState().setAppMode('review');
    expect(forwardToOtherWindow.mock.calls.map((c) => c.slice(0, 2))).toEqual([
      ['openSessionInReview', [3]],
      ['setAppMode', ['review']],
    ]);
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().selectedSessionId).not.toBe(3);
  });

  it('runs the actions of its own mode here', () => {
    useAppStore.getState().setFixedMode('develop');
    useAppStore.getState().openSessionInDevelop(5);
    useAppStore.getState().openChatInDevelop(5, 6);
    expect(useAppStore.getState().developSessionId).toBe(5);
    expect(useAppStore.getState().developChatId).toBe(6);
    expect(forwardToOtherWindow).not.toHaveBeenCalled();
  });

  it('does the action itself, no longer fixed, when the app has no other window to hand it to', () => {
    useAppStore.getState().setFixedMode('review');
    useAppStore.getState().openSessionInDevelop(5);
    expect(useAppStore.getState().appMode).toBe('review');
    forwardToOtherWindow.mock.calls[0]![2](false);
    expect(useAppStore.getState().fixedMode).toBeNull();
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().developSessionId).toBe(5);
  });

  it('drops the action when the refusal was not the other window going away', () => {
    useAppStore.getState().setFixedMode('review');
    useAppStore.getState().openSessionInDevelop(5);
    forwardToOtherWindow.mock.calls[0]![2](true);
    expect(useAppStore.getState().fixedMode).toBe('review');
    expect(useAppStore.getState().appMode).toBe('review');
  });
});
