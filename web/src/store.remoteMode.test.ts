// A paired phone has Develop (docs/design.md §91, §98): the store's ways into it reach it from outside, and only the ways that need what the outward listener lacks
// (a bot, a worktree made from a pull request) stay out.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mergeAppState, useAppStore } from './store';

beforeEach(() => {
  useAppStore.setState({ ...useAppStore.getInitialState() }, true);
  vi.stubGlobal('location', { hostname: 'mac.tail1.ts.net' });
});

afterEach(() => vi.unstubAllGlobals());

describe('in remote mode', () => {
  it('switching the mode, opening a session or a chat in Develop reaches Develop', () => {
    const s = useAppStore.getState();
    s.setAppMode('develop');
    expect(useAppStore.getState().appMode).toBe('develop');
    s.setAppMode('review');
    s.openSessionInDevelop(9);
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().developSessionId).toBe(9);
    s.setAppMode('review');
    s.openChatInDevelop(4, 1);
    expect(useAppStore.getState()).toMatchObject({ appMode: 'develop', developSessionId: 4, developChatId: 1 });
  });

  it('a bot and a pull request to make a worktree from stay out', () => {
    const s = useAppStore.getState();
    s.openBotInDevelop(2);
    expect(useAppStore.getState()).toMatchObject({ appMode: 'review', developBotId: null });
    s.requestDevelopFromPr(1, 7);
    expect(useAppStore.getState()).toMatchObject({ appMode: 'review', developPrRequest: null });
  });

  it('the narrow screen has its own Develop (§98)', () => {
    useAppStore.setState({ windowWidth: 390 });
    vi.stubGlobal('window', {});
    useAppStore.getState().setAppMode('develop');
    expect(useAppStore.getState().appMode).toBe('develop');
  });

  it('a saved Develop mode is kept, from outside as on the Mac\'s own page', () => {
    const current = useAppStore.getState();
    expect(mergeAppState({ appMode: 'develop' }, current).appMode).toBe('develop');
    vi.stubGlobal('location', { hostname: '127.0.0.1' });
    expect(mergeAppState({ appMode: 'develop' }, current).appMode).toBe('develop');
    expect(mergeAppState({ appMode: 'other' }, current).appMode).toBe('review');
  });
});
