import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetReviewOnlyForTest } from './reviewOnly';
import { captureSessionFromUrl } from './sessionParam';

/** Stubs `location`/`history` (the test environment is `node`, see
 * `vite.config.ts`); `replaceState` is a spy recording the URL it was given. */
function stubBrowserGlobals(href: string) {
  const replaceState = vi.fn();
  vi.stubGlobal('location', { href });
  vi.stubGlobal('history', { state: null, replaceState });
  return { replaceState };
}

afterEach(() => {
  resetReviewOnlyForTest();
  vi.unstubAllGlobals();
});

describe('captureSessionFromUrl', () => {
  it('returns the session id and removes the param, keeping other params and the hash', () => {
    const { replaceState } = stubBrowserGlobals('http://localhost/p?a=1&session=12&b=2#section');

    expect(captureSessionFromUrl()).toEqual({ id: 12, mode: 'review', chatId: null });

    expect(replaceState).toHaveBeenCalledTimes(1);
    const [, , newUrl] = replaceState.mock.calls[0] as [unknown, unknown, string];
    const parsed = new URL(newUrl);
    expect(parsed.searchParams.has('session')).toBe(false);
    expect(parsed.searchParams.get('a')).toBe('1');
    expect(parsed.searchParams.get('b')).toBe('2');
    expect(parsed.hash).toBe('#section');
    expect(parsed.pathname).toBe('/p');
  });

  it('is a no-op without the param', () => {
    const { replaceState } = stubBrowserGlobals('http://localhost/?a=1');

    expect(captureSessionFromUrl()).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
  });

  it.each(['abc', '', '0', '-3', '1.5', '12abc', '1e3', '99999999999999999999'])(
    'ignores %j but still removes it from the URL',
    (value) => {
      const { replaceState } = stubBrowserGlobals(
        `http://localhost/?session=${encodeURIComponent(value)}`,
      );

      expect(captureSessionFromUrl()).toBeNull();

      const [, , newUrl] = replaceState.mock.calls[0] as [unknown, unknown, string];
      expect(new URL(newUrl).searchParams.has('session')).toBe(false);
    },
  );

  it('works alongside a token param', () => {
    stubBrowserGlobals('http://localhost/?token=abc&session=7');
    expect(captureSessionFromUrl()).toEqual({ id: 7, mode: 'review', chatId: null });
  });

  it('returns the develop mode for mode=develop and removes both params', () => {
    const { replaceState } = stubBrowserGlobals('http://localhost/?a=1&session=5&mode=develop#h');
    expect(captureSessionFromUrl()).toEqual({ id: 5, mode: 'develop', chatId: null });
    const [, , newUrl] = replaceState.mock.calls[0] as [unknown, unknown, string];
    const parsed = new URL(newUrl);
    expect([parsed.searchParams.has('session'), parsed.searchParams.has('mode')]).toEqual([false, false]);
    expect(parsed.searchParams.get('a')).toBe('1');
    expect(parsed.hash).toBe('#h');
  });

  it('reads chat next to mode=develop and removes it', () => {
    const { replaceState } = stubBrowserGlobals('http://localhost/?a=1&session=5&mode=develop&chat=9#h');
    expect(captureSessionFromUrl()).toEqual({ id: 5, mode: 'develop', chatId: 9 });
    const [, , newUrl] = replaceState.mock.calls[0] as [unknown, unknown, string];
    const parsed = new URL(newUrl);
    expect([parsed.searchParams.has('session'), parsed.searchParams.has('mode'), parsed.searchParams.has('chat')]).toEqual([false, false, false]);
    expect(parsed.searchParams.get('a')).toBe('1');
  });

  it('ignores chat in the review mode, but removes it', () => {
    const { replaceState } = stubBrowserGlobals('http://localhost/?session=5&chat=9');
    expect(captureSessionFromUrl()).toEqual({ id: 5, mode: 'review', chatId: null });
    const [, , newUrl] = replaceState.mock.calls[0] as [unknown, unknown, string];
    expect(new URL(newUrl).searchParams.has('chat')).toBe(false);
  });

  it.each(['0', '-1', 'x', '', '1.5'])('drops chat=%j and opens the session', (c) => {
    const { replaceState } = stubBrowserGlobals(`http://localhost/?session=5&mode=develop&chat=${c}`);
    expect(captureSessionFromUrl()).toEqual({ id: 5, mode: 'develop', chatId: null });
    const [, , newUrl] = replaceState.mock.calls[0] as [unknown, unknown, string];
    expect(new URL(newUrl).searchParams.has('chat')).toBe(false);
  });

  it.each(['review', 'x', ''])('treats mode=%j as review', (m) => {
    stubBrowserGlobals(`http://localhost/?session=5&mode=${m}`);
    expect(captureSessionFromUrl()).toEqual({ id: 5, mode: 'review', chatId: null });
  });

  it('ignores mode without a valid session, but still removes it', () => {
    const { replaceState } = stubBrowserGlobals('http://localhost/?mode=develop');
    expect(captureSessionFromUrl()).toBeNull();
    const [, , newUrl] = replaceState.mock.calls[0] as [unknown, unknown, string];
    expect(new URL(newUrl).searchParams.has('mode')).toBe(false);
    stubBrowserGlobals('http://localhost/?session=abc&mode=develop');
    expect(captureSessionFromUrl()).toBeNull();
  });
});

describe('captureSessionFromUrl on the Review-only page (docs/design.md §107)', () => {
  it('ignores mode=develop and chat=: the session takes the Review entrance', () => {
    resetReviewOnlyForTest(true);
    const { replaceState } = stubBrowserGlobals('http://localhost/?session=12&mode=develop&chat=4');
    expect(captureSessionFromUrl()).toEqual({ id: 12, mode: 'review', chatId: null });
    expect(new URL((replaceState.mock.calls[0] as [unknown, unknown, string])[2]).search).toBe('');
  });

  it('still honours mode=develop on a normal page', () => {
    resetReviewOnlyForTest(false);
    stubBrowserGlobals('http://localhost/?session=12&mode=develop&chat=4');
    expect(captureSessionFromUrl()).toEqual({ id: 12, mode: 'develop', chatId: 4 });
  });
});
