import { afterEach, describe, expect, it, vi } from 'vitest';

// `token.ts` keeps a module-level fallback variable (`inMemoryToken`) — each
// test gets its own fresh module instance (`vi.resetModules` + a dynamic
// `import`) so that state, and the fake `sessionStorage`'s contents, never
// leak between cases.

/** A minimal `Storage`-shaped fake backed by a plain `Map`, standing in for
 * `sessionStorage`. `throwOnAccess` simulates a browser that throws on
 * every access (private-mode Safari, storage disabled by policy, …). */
function fakeStorage(opts: { throwOnAccess?: boolean } = {}): Storage {
  const data = new Map<string, string>();
  const maybeThrow = () => {
    if (opts.throwOnAccess) throw new DOMException('blocked', 'SecurityError');
  };
  return {
    getItem: (key: string) => {
      maybeThrow();
      return data.has(key) ? data.get(key)! : null;
    },
    setItem: (key: string, value: string) => {
      maybeThrow();
      data.set(key, value);
    },
    removeItem: (key: string) => {
      maybeThrow();
      data.delete(key);
    },
    clear: () => data.clear(),
    key: () => null,
    get length() {
      return data.size;
    },
  };
}

/** Stubs `location`/`history`/`sessionStorage` for one test: `location.href`
 * is fixed at `href`, `history.replaceState` is a spy recording every call
 * (so a test can assert what URL `captureTokenFromUrl` replaced it with)
 * without actually needing a DOM (`test.environment` is `node` — see
 * `vite.config.ts`). */
function stubBrowserGlobals(href: string, storage: Storage = fakeStorage()) {
  const replaceState = vi.fn();
  vi.stubGlobal('location', { href });
  vi.stubGlobal('history', { state: null, replaceState });
  vi.stubGlobal('sessionStorage', storage);
  return { replaceState, storage };
}

async function freshTokenModule() {
  vi.resetModules();
  return import('./token');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('captureTokenFromUrl', () => {
  it('captures the token and makes it available via getToken', async () => {
    stubBrowserGlobals('http://localhost/?token=abc123');
    const { captureTokenFromUrl, getToken } = await freshTokenModule();

    captureTokenFromUrl();

    expect(getToken()).toBe('abc123');
  });

  it('strips the token param from the URL via history.replaceState', async () => {
    const { replaceState } = stubBrowserGlobals('http://localhost/?token=abc123');
    const { captureTokenFromUrl } = await freshTokenModule();

    captureTokenFromUrl();

    expect(replaceState).toHaveBeenCalledTimes(1);
    const [, , newUrl] = replaceState.mock.calls[0] as [unknown, unknown, string];
    expect(new URL(newUrl).searchParams.has('token')).toBe(false);
  });

  it('preserves other query parameters and the hash', async () => {
    const { replaceState } = stubBrowserGlobals(
      'http://localhost/path?a=1&token=abc123&b=2#section',
    );
    const { captureTokenFromUrl } = await freshTokenModule();

    captureTokenFromUrl();

    const [, , newUrl] = replaceState.mock.calls[0] as [unknown, unknown, string];
    const parsed = new URL(newUrl);
    expect(parsed.searchParams.get('a')).toBe('1');
    expect(parsed.searchParams.get('b')).toBe('2');
    expect(parsed.searchParams.has('token')).toBe(false);
    expect(parsed.hash).toBe('#section');
    expect(parsed.pathname).toBe('/path');
  });

  it('saves the token to sessionStorage so it survives a reload', async () => {
    const storage = fakeStorage();
    stubBrowserGlobals('http://localhost/?token=abc123', storage);
    const { captureTokenFromUrl } = await freshTokenModule();

    captureTokenFromUrl();

    expect(storage.getItem('serpiff-token')).toBe('abc123');
  });

  it('is a no-op when the URL has no token param', async () => {
    const { replaceState } = stubBrowserGlobals('http://localhost/?a=1');
    const { captureTokenFromUrl, getToken } = await freshTokenModule();

    captureTokenFromUrl();

    expect(replaceState).not.toHaveBeenCalled();
    expect(getToken()).toBeNull();
  });

  it('still works via the in-memory fallback when sessionStorage throws', async () => {
    stubBrowserGlobals('http://localhost/?token=abc123', fakeStorage({ throwOnAccess: true }));
    const { captureTokenFromUrl, getToken } = await freshTokenModule();

    captureTokenFromUrl();

    expect(getToken()).toBe('abc123');
  });
});

describe('getToken', () => {
  it('returns null when nothing was ever captured', async () => {
    stubBrowserGlobals('http://localhost/');
    const { getToken } = await freshTokenModule();

    expect(getToken()).toBeNull();
  });

  it('reads a token that sessionStorage already had, without capturing first', async () => {
    const storage = fakeStorage();
    storage.setItem('serpiff-token', 'from-storage');
    stubBrowserGlobals('http://localhost/', storage);
    const { getToken } = await freshTokenModule();

    expect(getToken()).toBe('from-storage');
  });
});
