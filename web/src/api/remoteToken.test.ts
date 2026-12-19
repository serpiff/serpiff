import { afterEach, describe, expect, it, vi } from 'vitest';

// Remote mode (docs/design.md §91): the device token lives in `localStorage`, apart from the app's startup token.
// Each test gets a fresh module (its in-memory fallback is module state), like `token.test.ts`.

function fakeStorage(opts: { throwOnAccess?: boolean } = {}): Storage {
  const data = new Map<string, string>();
  const maybeThrow = () => {
    if (opts.throwOnAccess) throw new DOMException('blocked', 'SecurityError');
  };
  return {
    getItem: (k: string) => (maybeThrow(), data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => (maybeThrow(), void data.set(k, v)),
    removeItem: (k: string) => (maybeThrow(), void data.delete(k)),
    clear: () => data.clear(),
    key: () => null,
    get length() {
      return data.size;
    },
  };
}

function stub(hostname: string, local = fakeStorage(), session = fakeStorage()) {
  vi.stubGlobal('location', { hostname, href: `https://${hostname}/` });
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', session);
  return { local, session };
}

async function fresh() {
  vi.resetModules();
  return import('./token');
}

afterEach(() => vi.unstubAllGlobals());

describe('the device token', () => {
  it('is kept in localStorage, not sessionStorage', async () => {
    const { local, session } = stub('mac.tail1.ts.net');
    const { setRemoteToken, getRemoteToken } = await fresh();
    setRemoteToken('dev123');
    expect(getRemoteToken()).toBe('dev123');
    expect(local.getItem('serpiff-remote-token')).toBe('dev123');
    expect(session.getItem('serpiff-remote-token')).toBeNull();
  });

  it('is what a request carries in remote mode, and the startup token is left out of it', async () => {
    const { session } = stub('mac.tail1.ts.net');
    session.setItem('serpiff-token', 'startup');
    const { setRemoteToken, getRequestToken, getToken } = await fresh();
    expect(getRequestToken()).toBeNull();
    setRemoteToken('dev123');
    expect(getRequestToken()).toBe('dev123');
    // `getToken() !== null` is how the page tells it is inside the app: unchanged here.
    expect(getToken()).toBe('startup');
  });

  it('is not used outside remote mode: the app\'s startup token stays what a request carries', async () => {
    const { local, session } = stub('127.0.0.1');
    local.setItem('serpiff-remote-token', 'stale');
    session.setItem('serpiff-token', 'startup');
    const { getRequestToken } = await fresh();
    expect(getRequestToken()).toBe('startup');
  });

  it('is dropped by clearRemoteToken, and subscribers hear of both changes', async () => {
    const { local } = stub('mac.tail1.ts.net');
    const { setRemoteToken, clearRemoteToken, getRemoteToken, subscribeRemoteToken } = await fresh();
    const heard = vi.fn();
    const stop = subscribeRemoteToken(heard);
    setRemoteToken('dev123');
    clearRemoteToken();
    expect(getRemoteToken()).toBeNull();
    expect(local.getItem('serpiff-remote-token')).toBeNull();
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    setRemoteToken('again');
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('still works for this page when storage throws', async () => {
    stub('mac.tail1.ts.net', fakeStorage({ throwOnAccess: true }));
    const { setRemoteToken, getRemoteToken, clearRemoteToken } = await fresh();
    setRemoteToken('dev123');
    expect(getRemoteToken()).toBe('dev123');
    clearRemoteToken();
    expect(getRemoteToken()).toBeNull();
  });
});

describe('a 401 in remote mode', () => {
  it('drops the device token (which brings the pairing screen up)', async () => {
    const { local } = stub('mac.tail1.ts.net');
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }));
    const tokens = await fresh();
    tokens.setRemoteToken('dev123');
    const { apiGet } = await import('./client');
    await expect(apiGet('/api/sessions')).rejects.toMatchObject({ status: 401 });
    expect(tokens.getRemoteToken()).toBeNull();
    expect(local.getItem('serpiff-remote-token')).toBeNull();
  });

  it('sends the device token in the header and in the blob URL', async () => {
    stub('mac.tail1.ts.net');
    const seen: Array<Record<string, string>> = [];
    vi.stubGlobal('fetch', async (_p: string, init: RequestInit) => {
      seen.push(init.headers as Record<string, string>);
      return new Response('[]', { status: 200 });
    });
    const tokens = await fresh();
    tokens.setRemoteToken('dev123');
    const { apiGet, blobUrl } = await import('./client');
    await apiGet('/api/sessions');
    expect(seen[0]['X-Serpiff-Token']).toBe('dev123');
    expect(blobUrl(1, 'head', 'a b.png')).toContain('token=dev123');
  });

  it('does not drop a token that was paired while the request was in flight', async () => {
    stub('mac.tail1.ts.net');
    const tokens = await fresh();
    tokens.setRemoteToken('old');
    vi.stubGlobal('fetch', async () => {
      tokens.setRemoteToken('new');
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    });
    const { apiGet } = await import('./client');
    await expect(apiGet('/api/sessions')).rejects.toMatchObject({ status: 401 });
    expect(tokens.getRemoteToken()).toBe('new');
  });

  it('does not drop the token for the pairing request itself', async () => {
    stub('mac.tail1.ts.net');
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'no' }), { status: 401 }));
    const tokens = await fresh();
    tokens.setRemoteToken('dev123');
    const { postPair } = await import('./remote');
    await expect(postPair('ABCD2345', 'iPhone')).rejects.toMatchObject({ status: 401 });
    expect(tokens.getRemoteToken()).toBe('dev123');
  });

  it('is left alone outside remote mode', async () => {
    const { local } = stub('127.0.0.1');
    local.setItem('serpiff-remote-token', 'kept');
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 }));
    await fresh();
    const { apiGet } = await import('./client');
    await expect(apiGet('/api/sessions')).rejects.toMatchObject({ status: 401 });
    expect(local.getItem('serpiff-remote-token')).toBe('kept');
  });
});

describe('routes a phone is not served', () => {
  it('fail at once as remote_forbidden, with no request', async () => {
    stub('mac.tail1.ts.net');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { apiGet } = await import('./client');
    const err = await apiGet('/api/setup').catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 403, code: 'remote_forbidden' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
