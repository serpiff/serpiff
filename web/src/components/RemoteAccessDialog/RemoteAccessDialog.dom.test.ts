// @vitest-environment happy-dom
//
// 「スマホからの接続」 (docs/design.md §91 「設定のダイアログ」): the settings, the `tailscale serve` command, a QR
// code and code for a new device, the device list and Revoke.

import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { APP_DEFAULT_OPTIONS } from '../../api/queryDefaults';
import { remoteKeys } from '../../api/remote';
import type { RemoteDevice, RemoteSettings, TailscaleStatus } from '../../api/remote';
import { useAppStore } from '../../store';
import { RemoteAccessDialog } from './RemoteAccessDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (p: string) => apiGet(p),
  apiPut: (p: string, b?: unknown) => apiPut(p, b),
  apiPost: (p: string, b?: unknown) => apiPost(p, b),
  apiDelete: (p: string) => apiDelete(p),
}));
const confirmAction = vi.fn<(message: string) => Promise<boolean>>();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  confirmAction: (m: string) => confirmAction(m),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SETTINGS: RemoteSettings = {
  enabled: true,
  port: 3940,
  default_port: 3940,
  url: 'https://my-mac.tail1.ts.net',
  listening: true,
  listener_error: null,
};
const DEVICES: RemoteDevice[] = [
  { id: 7, name: 'iPhone', created_at: '2026-12-01T00:00:00Z', last_used_at: null, push: { subscribed: true, error: null, error_at: null } },
];

let container: HTMLDivElement;
let root: Root;
let settings: RemoteSettings;
let ts: TailscaleStatus;
/** What `GET /api/remote/pairing-code` answers. */
let pairingAnswer: () => unknown;
const ACTIVE = { code: 'ABCD2345', state: 'active', device: null };
const NONE = { code: null, state: 'none', device: null };
const PIXEL = { id: 9, name: 'Pixel 9', created_at: '2026-12-21T00:00:00Z', last_used_at: null, push: { subscribed: false, error: null, error_at: null } };
const pairingReads = () => apiGet.mock.calls.filter(([p]) => p === '/api/remote/pairing-code').length;
const TS: TailscaleStatus = { state: 'off', cli: '/usr/local/bin/tailscale', host: 'my-mac.tail1.ts.net', url: 'https://my-mac.tail1.ts.net', target: null, message: null };

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

let client: QueryClient;

/** The app's own defaults (offline mode, no refetch on focus), with only retry off. */
async function mount() {
  client = new QueryClient({ defaultOptions: { queries: { ...APP_DEFAULT_OPTIONS.queries, retry: false }, mutations: APP_DEFAULT_OPTIONS.mutations } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(RemoteAccessDialog, { onClose: vi.fn() })));
  });
  await flush();
}

/** The window loses the focus and gets it back (what makes the queries with `refetchOnWindowFocus` read again). */
async function refocus() {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await flush();
}

const serving = (extra: Partial<TailscaleStatus> = {}): TailscaleStatus => ({ ...TS, state: 'serving', ...extra });
const code = (pair_url: string | null = 'https://my-mac.tail1.ts.net/pair#code=ABCD2345', expiresInMs = 60_000) => ({ code: 'ABCD2345', expires_at: new Date(Date.now() + expiresInMs).toISOString(), pair_url });
const canAdd = () => !button('Add a device').disabled;
const urlQr = () => container.querySelector('[aria-label="QR code for the Tailscale URL"]');
const pairQr = () => container.querySelector('[aria-label="QR code for pairing a phone"]');
const hasCode = () => container.querySelector('output') !== null;
const NEEDS_SERVE = 'Run tailscale serve first.';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tsCode = () => container.querySelector('[data-testid="tailscale-row"] code');
const button = (name: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === name || b.getAttribute('aria-label') === name)!;

beforeEach(() => {
  settings = SETTINGS;
  ts = TS;
  pairingAnswer = () => ACTIVE;
  apiGet.mockReset().mockImplementation(async (p) => (p === '/api/remote/settings' ? settings : p === '/api/remote/tailscale' ? ts : p === '/api/remote/pairing-code' ? pairingAnswer() : { devices: DEVICES }));
  apiPut.mockReset().mockImplementation(async (_p, b) => (settings = { ...settings, ...(b as object) }));
  apiPost.mockReset();
  apiDelete.mockReset().mockResolvedValue(undefined);
  confirmAction.mockReset();
  useAppStore.setState({ language: 'en' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  focusManager.setFocused(undefined);
  act(() => root.unmount());
  container.remove();
});

describe('RemoteAccessDialog', () => {
  it('shows the state and the devices', async () => {
    await mount();
    expect(container.textContent).toContain('Listening on 127.0.0.1:3940');
    expect((container.querySelector('#remote-access-url') as HTMLInputElement).value).toBe('https://my-mac.tail1.ts.net');
    expect(container.textContent).toContain('iPhone');
    expect(container.textContent).toContain('not used yet');
  });

  it('shows each device\'s notification state, and an error with its sentence in the title (docs/design.md §97)', async () => {
    DEVICES.push({ id: 8, name: 'Pixel', created_at: '2026-12-01T00:00:00Z', last_used_at: null, push: { subscribed: false, error: '410 expired', error_at: '2026-12-02T00:00:00Z' } });
    try {
      await mount();
      expect(container.textContent).toContain('Notifications: on');
      const error = [...container.querySelectorAll('span')].find((e) => e.textContent === 'Notifications: error 410')!;
      expect(error.title).toContain('410 expired');
    } finally {
      DEVICES.pop();
    }
  });

  it('shows the listener error', async () => {
    settings = { ...SETTINGS, listening: false, listener_error: 'Address already in use' };
    await mount();
    expect(container.textContent).toContain('Could not listen: Address already in use');
  });

  it('turns it on and off at once', async () => {
    settings = { ...SETTINGS, enabled: false, listening: false };
    await mount();
    const box = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => box.click());
    await flush();
    expect(apiPut).toHaveBeenCalledWith('/api/remote/settings', { enabled: true });
  });

  it('has no separate setting for Develop, and says on the enable hint that a paired phone can ask Claude to change code', async () => {
    await mount();
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    expect(container.textContent).not.toContain('Develop');
    expect(container.textContent).toContain('ask Claude on this computer to change code and run commands');
  });

  it('shows the server\'s message when the URL is refused, and sends only what changed', async () => {
    await mount();
    const url = container.querySelector<HTMLInputElement>('#remote-access-url')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(url, 'http://example.com');
      url.dispatchEvent(new Event('input', { bubbles: true }));
    });
    apiPut.mockRejectedValueOnce(new ApiError(400, 'url must be an https:// URL of a *.ts.net host'));
    await act(async () => button('Apply').click());
    await flush();
    expect(apiPut).toHaveBeenCalledWith('/api/remote/settings', { url: 'http://example.com' });
    expect(container.querySelector('[role="alert"]')!.textContent).toContain('url must be an https://');
  });

  it('adds a device: a QR code of pair_url, the code, and the time left', async () => {
    ts = serving();
    apiPost.mockResolvedValueOnce({
      code: 'ABCD2345',
      expires_at: new Date(Date.now() + 9 * 60_000 + 30_000).toISOString(),
      pair_url: 'https://my-mac.tail1.ts.net/pair#code=ABCD2345',
    });
    await mount();
    await act(async () => button('Add a device').click());
    await flush();
    expect(apiPost).toHaveBeenCalledWith('/api/remote/pairing-code', undefined);
    expect(container.querySelector('svg[role="img"] path')).not.toBeNull();
    expect(container.querySelector('output')!.textContent).toBe('ABCD 2345');
    expect(container.textContent).toMatch(/Valid for 9m(in)?/);
  });

  it('drops the code when it is turned off', async () => {
    ts = serving();
    apiPost.mockResolvedValueOnce({ code: 'ABCD2345', expires_at: new Date(Date.now() + 60_000).toISOString(), pair_url: null });
    await mount();
    await act(async () => button('Add a device').click());
    await flush();
    expect(container.querySelector('output')).not.toBeNull();
    await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await flush();
    expect(apiPut).toHaveBeenCalledWith('/api/remote/settings', { enabled: false });
    expect(container.querySelector('output')).toBeNull();
  });

  it('with no URL set, shows the code and a note, and no QR code', async () => {
    settings = { ...SETTINGS, url: null };
    // Forwarding, but the URL is not known (no QR of its own either).
    ts = serving({ url: null });
    apiPost.mockResolvedValueOnce({ code: 'ABCD2345', expires_at: new Date(Date.now() + 60_000).toISOString(), pair_url: null });
    await mount();
    await act(async () => button('Add a device').click());
    await flush();
    expect(container.querySelector('svg[role="img"]')).toBeNull();
    expect(container.querySelector('output')!.textContent).toBe('ABCD 2345');
    expect(container.textContent).toContain('Set the Tailscale URL');
  });

  it('cannot add a device while it is off', async () => {
    settings = { ...SETTINGS, enabled: false };
    await mount();
    expect(button('Add a device').disabled).toBe(true);
  });

  it('revokes a device only after the question is answered yes', async () => {
    await mount();
    confirmAction.mockResolvedValueOnce(false);
    await act(async () => button('Revoke iPhone').click());
    await flush();
    expect(apiDelete).not.toHaveBeenCalled();
    confirmAction.mockResolvedValueOnce(true);
    await act(async () => button('Revoke iPhone').click());
    await flush();
    expect(confirmAction).toHaveBeenLastCalledWith('Revoke "iPhone"? To use it again, it has to be paired again.');
    expect(apiDelete).toHaveBeenCalledWith('/api/remote/devices/7');
  });

  describe('Tailscale row', () => {
    it('off: runs tailscale serve and shows the result, and the saved URL follows', async () => {
      settings = { ...SETTINGS, url: null };
      apiPost.mockImplementationOnce(async () => {
        settings = { ...settings, url: TS.url };
        return (ts = { ...TS, state: 'serving' });
      });
      await mount();
      expect(container.textContent).toContain('Stopped');
      expect(container.querySelector('[aria-label="QR code for the Tailscale URL"]')).toBeNull();
      expect(container.querySelector('[data-testid="tailscale-row"] [role="alert"]')).toBeNull();
      await act(async () => button('Run tailscale serve').click());
      await flush();
      expect(apiPost).toHaveBeenCalledWith('/api/remote/tailscale/serve', undefined);
      expect(container.textContent).toContain('Forwarding https://my-mac.tail1.ts.net → 127.0.0.1:3940');
      expect(container.querySelector('svg[aria-label="QR code for the Tailscale URL"] path')).not.toBeNull();
      expect((container.querySelector('#remote-access-url') as HTMLInputElement).value).toBe('https://my-mac.tail1.ts.net');
      expect(container.textContent).not.toContain('Use this URL');
    });

    it('serving: stops the forwarding', async () => {
      ts = { ...TS, state: 'serving' };
      apiDelete.mockImplementationOnce(async () => (ts = { ...TS, state: 'off' }));
      await mount();
      expect(container.querySelector('[aria-label="QR code for the Tailscale URL"]')).not.toBeNull();
      await act(async () => button('Stop forwarding').click());
      await flush();
      expect(apiDelete).toHaveBeenCalledWith('/api/remote/tailscale/serve');
      expect(container.querySelector('[aria-label="QR code for the Tailscale URL"]')).toBeNull();
      expect(container.textContent).toContain('Stopped');
    });

    it('serving without a url: no QR code', async () => {
      ts = { ...TS, state: 'serving', url: null };
      await mount();
      expect(container.textContent).toContain('Forwarding');
      expect(container.querySelector('[aria-label="QR code for the Tailscale URL"]')).toBeNull();
    });

    it('conflict: no run button, the target and the command to remove it', async () => {
      ts = { ...TS, state: 'conflict', target: 'http://127.0.0.1:3000' };
      await mount();
      expect(container.textContent).toContain('already forwards to http://127.0.0.1:3000');
      expect(tsCode()!.textContent).toBe('tailscale serve --https=443 --set-path=/ off');
      expect(button('Run tailscale serve')).toBeUndefined();
    });

    it('conflict: says what a foreground serve, plain HTTP and TCP mean', async () => {
      ts = { ...TS, state: 'conflict', target: 'foreground:443' };
      await mount();
      expect(container.textContent).toContain('foreground tailscale serve in another terminal');
      act(() => root.unmount());
      root = createRoot(container);
      ts = { ...TS, state: 'conflict', target: 'tcp:127.0.0.1:22' };
      await mount();
      expect(container.textContent).toContain('forwarded as TCP to 127.0.0.1:22');
    });

    it('not found: shows the command to run by hand', async () => {
      ts = { ...TS, state: 'not_found', cli: null, host: null, url: null };
      await mount();
      expect(container.textContent).toContain('tailscale was not found');
      expect(tsCode()!.textContent).toBe('tailscale serve --bg 3940');
    });

    it('not running shows the backend state', async () => {
      ts = { ...TS, state: 'not_running', message: 'NeedsLogin' };
      await mount();
      expect(container.textContent).toContain('not logged in (NeedsLogin)');
    });

    it('not running without a backend state has no empty parentheses', async () => {
      ts = { ...TS, state: 'not_running', message: null };
      await mount();
      expect(container.textContent).toContain('Tailscale is not running, or you are not logged in.');
      expect(container.textContent).not.toContain('()');
    });

    it('serving another URL: Use this URL saves it', async () => {
      settings = { ...SETTINGS, url: 'https://old.tail1.ts.net' };
      ts = { ...TS, state: 'serving' };
      await mount();
      expect(container.textContent).toContain('Detected URL: https://my-mac.tail1.ts.net');
      await act(async () => button('Use this URL').click());
      await flush();
      expect(apiPut).toHaveBeenCalledWith('/api/remote/settings', { url: 'https://my-mac.tail1.ts.net' });
      expect(container.textContent).not.toContain('Detected URL');
    });

    it('serving with no saved URL: Use this URL is offered', async () => {
      settings = { ...SETTINGS, url: null };
      ts = { ...TS, state: 'serving' };
      await mount();
      expect(button('Use this URL')).toBeDefined();
    });

    it("shows the CLI's words when running fails (409 and 502)", async () => {
      await mount();
      apiPost.mockRejectedValueOnce(new ApiError(502, 'Access denied: serve config denied'));
      await act(async () => button('Run tailscale serve').click());
      await flush();
      expect(container.querySelector('[role="alert"]')!.textContent).toContain('Could not run it (Access denied: serve config denied)');
      // A 409 `tailscale_not_ready` is no error: the re-read state is shown.
      apiPost.mockRejectedValueOnce(new ApiError(409, 'tailscale serve is not ready', undefined, undefined, undefined, undefined, 'tailscale_not_ready'));
      await act(async () => button('Run tailscale serve').click());
      await flush();
      expect(container.textContent).not.toContain('Could not run it');
    });

    it('shows a failed read', async () => {
      apiGet.mockImplementation(async (p) => {
        if (p === '/api/remote/tailscale') throw new ApiError(500, 'boom');
        return p === '/api/remote/settings' ? settings : p === '/api/remote/pairing-code' ? pairingAnswer() : { devices: DEVICES };
      });
      await mount();
      expect(container.textContent).toContain('Could not read the Tailscale state (boom)');
    });

    it('a later success clears the error of the other button', async () => {
      await mount();
      apiPost.mockImplementationOnce(async () => {
        ts = { ...TS, state: 'serving' };
        throw new ApiError(502, 'boom');
      });
      await act(async () => button('Run tailscale serve').click());
      await flush();
      expect(container.textContent).toContain('Could not run it (boom)');
      apiDelete.mockImplementationOnce(async () => (ts = { ...TS, state: 'off' }));
      await act(async () => button('Stop forwarding').click());
      await flush();
      expect(container.textContent).not.toContain('Could not run it');
    });

    it('conflict: only a background handler gets the command to remove it', async () => {
      for (const [target, hasCommand] of [['path:/tmp/x', true], ['redirect:https://x', true], ['text', true], ['unknown', true], ['tcp:127.0.0.1:22', false], ['http:443', false], ['foreground:443', false]] as const) {
        ts = { ...TS, state: 'conflict', target };
        await mount();
        expect(tsCode() !== null, target).toBe(hasCommand);
        act(() => root.unmount());
        root = createRoot(container);
      }
    });

    it('conflict: names a path and a redirect in words', async () => {
      ts = { ...TS, state: 'conflict', target: 'path:/tmp/x' };
      await mount();
      expect(container.textContent).toContain('already in use (serving /tmp/x)');
    });

    it('shows funnel, no HTTPS and error', async () => {
      ts = { ...TS, state: 'funnel' };
      await mount();
      expect(container.textContent).toContain('exposed to the internet through Tailscale Funnel');
      act(() => root.unmount());
      root = createRoot(container);
      ts = { ...TS, state: 'no_https' };
      await mount();
      expect(container.textContent).toContain('HTTPS Certificates is not enabled');
      act(() => root.unmount());
      root = createRoot(container);
      ts = { ...TS, state: 'error', host: null, url: null, message: 'failed to connect' };
      await mount();
      expect(container.querySelector('[role="alert"]')!.textContent).toContain('failed to connect');
    });

    it('compares URLs without case or a trailing slash', async () => {
      ts = { ...TS, state: 'serving', url: 'https://My-Mac.tail1.ts.net/' };
      await mount();
      expect(container.textContent).not.toContain('Detected URL');
    });

    it('shows why Use this URL could not save', async () => {
      settings = { ...SETTINGS, url: 'https://old.tail1.ts.net' };
      ts = { ...TS, state: 'serving' };
      await mount();
      apiPut.mockRejectedValueOnce(new ApiError(400, 'bad url'));
      await act(async () => button('Use this URL').click());
      await flush();
      expect(container.querySelector('[role="alert"]')!.textContent).toContain('bad url');
    });

    it('saving a new port reads the Tailscale state again', async () => {
      await mount();
      const n = () => apiGet.mock.calls.filter(([p]) => p === '/api/remote/tailscale').length;
      const before = n();
      const port = container.querySelector<HTMLInputElement>('#remote-access-port')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      act(() => {
        setter.call(port, '4000');
        port.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => button('Apply').click());
      await flush();
      expect(n()).toBeGreaterThan(before);
    });

    it('saving only the URL does not read the Tailscale state again', async () => {
      await mount();
      const n = () => apiGet.mock.calls.filter(([p]) => p === '/api/remote/tailscale').length;
      const before = n();
      const url = container.querySelector<HTMLInputElement>('#remote-access-url')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      act(() => {
        setter.call(url, 'https://other.tail1.ts.net');
        url.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => button('Apply').click());
      await flush();
      expect(n()).toBe(before);
    });

    it('a URL saved by Use this URL drops a code that has no QR', async () => {
      // Forwarding already, the URL not saved yet: the code is made without a QR.
      settings = { ...SETTINGS, url: null };
      ts = serving();
      apiPost.mockResolvedValueOnce(code(null));
      await mount();
      await act(async () => button('Add a device').click());
      await flush();
      expect(hasCode()).toBe(true);
      await act(async () => button('Use this URL').click());
      await flush();
      expect(apiPut).toHaveBeenCalledWith('/api/remote/settings', { url: TS.url });
      expect(hasCode()).toBe(false);
    });
  });

  // docs/design.md §91 「「端末を追加」と tailscale serve」 (Issue #1678)
  describe('Add a device needs the forwarding', () => {
    const PORT_URL = 'https://my-mac.tail1.ts.net:8443';
    const setUrlDraft = (value: string) => {
      const url = container.querySelector<HTMLInputElement>('#remote-access-url')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      act(() => {
        setter.call(url, value);
        url.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    it('follows the state: pressable for serving, not_found and error; not for the others', async () => {
      const table = [
        ['serving', true],
        ['not_found', true],
        ['error', true],
        ['off', false],
        ['not_running', false],
        ['no_https', false],
        ['funnel', false],
        ['conflict', false],
      ] as const;
      for (const [state, allowed] of table) {
        ts = { ...TS, state };
        await mount();
        expect(canAdd(), state).toBe(allowed);
        act(() => root.unmount());
        root = createRoot(container);
      }
    });

    it('a port other than 443 in the saved URL lets off and conflict through, and only those', async () => {
      settings = { ...SETTINGS, url: PORT_URL };
      for (const [state, allowed] of [['off', true], ['conflict', true], ['not_running', false], ['no_https', false], ['funnel', false]] as const) {
        ts = { ...TS, state };
        await mount();
        expect(canAdd(), state).toBe(allowed);
        act(() => root.unmount());
        root = createRoot(container);
      }
    });

    it(':443 in the URL is no exception', async () => {
      settings = { ...SETTINGS, url: 'https://my-mac.tail1.ts.net:443' };
      await mount();
      expect(canAdd()).toBe(false);
    });

    it('looks at the saved URL, not at a draft in the field', async () => {
      await mount();
      setUrlDraft(PORT_URL);
      expect(canAdd()).toBe(false);
      act(() => root.unmount());
      root = createRoot(container);
      settings = { ...SETTINGS, url: PORT_URL };
      await mount();
      setUrlDraft('https://my-mac.tail1.ts.net');
      expect(canAdd()).toBe(true);
    });

    it('a URL that does not parse has no port', async () => {
      settings = { ...SETTINGS, url: 'not a url' };
      await mount();
      expect(canAdd()).toBe(false);
    });

    it('a state that could never be read is no reason to hold back', async () => {
      apiGet.mockImplementation(async (p) => {
        if (p === '/api/remote/tailscale') throw new ApiError(500, 'boom');
        return p === '/api/remote/settings' ? settings : p === '/api/remote/pairing-code' ? pairingAnswer() : { devices: DEVICES };
      });
      await mount();
      expect(canAdd()).toBe(true);
      expect(container.textContent).not.toContain(NEEDS_SERVE);
    });

    it('while the state is first read it is not pressable, and says nothing', async () => {
      const first = deferred<TailscaleStatus>();
      apiGet.mockImplementation(async (p) => (p === '/api/remote/settings' ? settings : p === '/api/remote/tailscale' ? first.promise : { devices: DEVICES }));
      await mount();
      expect(canAdd()).toBe(false);
      expect(container.textContent).not.toContain(NEEDS_SERVE);
      first.resolve(serving());
      await flush();
      expect(canAdd()).toBe(true);
    });

    it('a first read that failed stays pressable while the next read is on its way', async () => {
      const failing = async (p: string) => {
        if (p === '/api/remote/tailscale') throw new ApiError(500, 'boom');
        return p === '/api/remote/settings' ? settings : p === '/api/remote/pairing-code' ? pairingAnswer() : { devices: DEVICES };
      };
      apiGet.mockImplementation(failing);
      await mount();
      expect(canAdd()).toBe(true);
      const next = deferred<TailscaleStatus>();
      apiGet.mockImplementation(async (p) => (p === '/api/remote/tailscale' ? next.promise : failing(p)));
      await refocus();
      expect(canAdd()).toBe(true);
      next.resolve({ ...TS, state: 'off' });
      await flush();
      expect(canAdd()).toBe(false);
    });

    it('keeps the last state while it is read again, and after a read that failed', async () => {
      ts = serving();
      await mount();
      const again = deferred<TailscaleStatus>();
      apiGet.mockImplementation(async (p) => (p === '/api/remote/settings' ? settings : p === '/api/remote/tailscale' ? again.promise : { devices: DEVICES }));
      await refocus();
      expect(canAdd()).toBe(true);
      again.resolve(serving());
      await flush();
      apiGet.mockImplementation(async (p) => {
        if (p === '/api/remote/tailscale') throw new ApiError(500, 'boom');
        return p === '/api/remote/settings' ? settings : p === '/api/remote/pairing-code' ? pairingAnswer() : { devices: DEVICES };
      });
      await refocus();
      expect(canAdd()).toBe(true);
      // Also for a blocked state: a failed read does not let it through.
      act(() => root.unmount());
      root = createRoot(container);
      apiGet.mockImplementation(async (p) => (p === '/api/remote/settings' ? settings : p === '/api/remote/tailscale' ? ts : { devices: DEVICES }));
      ts = { ...TS, state: 'off' };
      await mount();
      apiGet.mockImplementation(async (p) => {
        if (p === '/api/remote/tailscale') throw new ApiError(500, 'boom');
        return p === '/api/remote/settings' ? settings : p === '/api/remote/pairing-code' ? pairingAnswer() : { devices: DEVICES };
      });
      await refocus();
      expect(canAdd()).toBe(false);
    });

    it('off says to run serve first; the other blocked states leave it to the Tailscale row', async () => {
      await mount();
      expect(container.textContent).toContain(NEEDS_SERVE);
      for (const state of ['not_running', 'no_https', 'funnel', 'conflict', 'serving'] as const) {
        act(() => root.unmount());
        root = createRoot(container);
        ts = { ...TS, state };
        await mount();
        expect(container.textContent, state).not.toContain(NEEDS_SERVE);
      }
    });

    it('with it turned off, only the note about turning it on is shown', async () => {
      settings = { ...SETTINGS, enabled: false };
      await mount();
      expect(container.textContent).toContain('Turn on "Accept connections from phones" first.');
      expect(container.textContent).not.toContain(NEEDS_SERVE);
    });

    it('running serve makes it pressable', async () => {
      apiPost.mockImplementationOnce(async () => (ts = serving()));
      await mount();
      expect(canAdd()).toBe(false);
      await act(async () => button('Run tailscale serve').click());
      await flush();
      expect(canAdd()).toBe(true);
      expect(container.textContent).not.toContain(NEEDS_SERVE);
    });

    it('a serve started in a terminal is picked up when the window is back', async () => {
      await mount();
      expect(canAdd()).toBe(false);
      ts = serving();
      await refocus();
      expect(canAdd()).toBe(true);
    });
  });

  describe('the code on show is closed when the forwarding is gone', () => {
    async function showCode() {
      ts = serving();
      apiPost.mockResolvedValueOnce(code());
      await mount();
      await act(async () => button('Add a device').click());
      await flush();
      expect(hasCode()).toBe(true);
    }

    it('Stop forwarding closes the code and the QR, and the button is not pressable', async () => {
      await showCode();
      apiDelete.mockImplementationOnce(async () => (ts = { ...TS, state: 'off' }));
      await act(async () => button('Stop forwarding').click());
      await flush();
      expect(hasCode()).toBe(false);
      expect(pairQr()).toBeNull();
      expect(canAdd()).toBe(false);
    });

    it('a serve stopped in a terminal closes it when the window is back', async () => {
      await showCode();
      ts = { ...TS, state: 'off' };
      await refocus();
      expect(hasCode()).toBe(false);
      expect(canAdd()).toBe(false);
    });

    it('a serve stopped in a terminal also reads the device list again', async () => {
      await showCode();
      const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/remote/devices').length;
      const before = reads();
      ts = { ...TS, state: 'off' };
      await refocus();
      expect(hasCode()).toBe(false);
      expect(reads()).toBeGreaterThan(before);
    });

    it('a state that is read again with the same answer keeps it', async () => {
      await showCode();
      await refocus();
      expect(hasCode()).toBe(true);
    });

    it('a failed read keeps it', async () => {
      await showCode();
      apiGet.mockImplementation(async (p) => {
        if (p === '/api/remote/tailscale') throw new ApiError(500, 'boom');
        return p === '/api/remote/settings' ? settings : p === '/api/remote/pairing-code' ? pairingAnswer() : { devices: DEVICES };
      });
      await refocus();
      expect(hasCode()).toBe(true);
    });

    it('Stop forwarding closes it even for a URL with a port, and when the state read after it is an error', async () => {
      settings = { ...SETTINGS, url: 'https://my-mac.tail1.ts.net:8443' };
      await showCode();
      apiDelete.mockImplementationOnce(async () => (ts = { ...TS, state: 'off' }));
      await act(async () => button('Stop forwarding').click());
      await flush();
      // `off` with a port is still pressable, but the code was for the forwarding that is gone.
      expect(hasCode()).toBe(false);
      expect(canAdd()).toBe(true);
      act(() => root.unmount());
      root = createRoot(container);
      settings = SETTINGS;
      await showCode();
      apiDelete.mockImplementationOnce(async () => (ts = { ...TS, state: 'error', message: 'boom' }));
      await act(async () => button('Stop forwarding').click());
      await flush();
      expect(hasCode()).toBe(false);
    });

    it('a code asked for before the stop and answered after it is not shown, a later one is', async () => {
      settings = { ...SETTINGS, url: 'https://my-mac.tail1.ts.net:8443' };
      ts = serving();
      const late = deferred<unknown>();
      apiPost.mockReturnValueOnce(late.promise);
      await mount();
      await act(async () => button('Add a device').click());
      apiDelete.mockImplementationOnce(async () => (ts = { ...TS, state: 'off' }));
      await act(async () => button('Stop forwarding').click());
      await flush();
      late.resolve(code());
      await flush();
      expect(hasCode()).toBe(false);
      apiPost.mockResolvedValueOnce(code());
      await act(async () => button('Add a device').click());
      await flush();
      expect(hasCode()).toBe(true);
    });

    it('a code answered after the state turned blocked is not shown', async () => {
      ts = serving();
      const late = deferred<unknown>();
      apiPost.mockReturnValueOnce(late.promise);
      await mount();
      await act(async () => button('Add a device').click());
      ts = { ...TS, state: 'off' };
      await refocus();
      late.resolve(code());
      await flush();
      expect(hasCode()).toBe(false);
    });

    it('a failed stop (502) and a 409 that left it forwarding keep it', async () => {
      await showCode();
      apiDelete.mockRejectedValueOnce(new ApiError(502, 'boom'));
      await act(async () => button('Stop forwarding').click());
      await flush();
      expect(hasCode()).toBe(true);
      apiDelete.mockRejectedValueOnce(new ApiError(409, 'not ready', undefined, undefined, undefined, undefined, 'tailscale_not_ready'));
      await act(async () => button('Stop forwarding').click());
      await flush();
      expect(hasCode()).toBe(true);
    });
  });

  describe('one QR at a time', () => {
    it('the pairing QR hides the QR of the URL and its note, and keeps the line and the stop button', async () => {
      ts = serving();
      apiPost.mockResolvedValueOnce(code());
      await mount();
      expect(urlQr()).not.toBeNull();
      expect(container.textContent).toContain('Scan with a phone camera to open the Tailscale URL.');
      await act(async () => button('Add a device').click());
      await flush();
      expect(pairQr()).not.toBeNull();
      expect(urlQr()).toBeNull();
      expect(container.textContent).not.toContain('Scan with a phone camera to open the Tailscale URL.');
      expect(container.textContent).toContain('Forwarding https://my-mac.tail1.ts.net');
      expect(button('Stop forwarding')).toBeDefined();
    });

    it('a code with no QR does not hide it', async () => {
      settings = { ...SETTINGS, url: null };
      ts = serving({ url: 'https://my-mac.tail1.ts.net' });
      apiPost.mockResolvedValueOnce(code(null));
      await mount();
      await act(async () => button('Add a device').click());
      await flush();
      expect(hasCode()).toBe(true);
      expect(urlQr()).not.toBeNull();
    });

    it('an expired code gives it back', async () => {
      // Only the clock is faked (the dialog ticks every second); promises and timeouts stay real.
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      try {
        ts = serving();
        apiPost.mockResolvedValueOnce(code(undefined, 60_000));
        await mount();
        await act(async () => button('Add a device').click());
        await flush();
        expect(urlQr()).toBeNull();
        await act(async () => {
          vi.advanceTimersByTime(61_000);
        });
        expect(urlQr()).not.toBeNull();
        expect(container.textContent).toContain('The code has expired');
      } finally {
        vi.useRealTimers();
      }
    });

    describe('Cancel', () => {
      it('cancels the code on the server, then closes it and gives the URL QR back without an "Added" line', async () => {
        ts = serving();
        apiPost.mockResolvedValueOnce(code());
        await mount();
        await act(async () => button('Add a device').click());
        await flush();
        expect(urlQr()).toBeNull();
        await act(async () => button('Cancel').click());
        await flush();
        expect(apiDelete).toHaveBeenCalledWith('/api/remote/pairing-code');
        expect(hasCode()).toBe(false);
        expect(urlQr()).not.toBeNull();
        expect(container.textContent).not.toContain('Added "');
      });

      it('a failure keeps the code and says so', async () => {
        ts = serving();
        apiPost.mockResolvedValueOnce(code());
        apiDelete.mockRejectedValueOnce(new Error('boom'));
        await mount();
        await act(async () => button('Add a device').click());
        await flush();
        await act(async () => button('Cancel').click());
        await flush();
        expect(hasCode()).toBe(true);
        expect(urlQr()).toBeNull();
        expect(container.querySelector('[role="alert"]')?.textContent).toBe('Could not cancel (boom)');
      });

      it('holds Add a device while the request is on its way', async () => {
        ts = serving();
        apiPost.mockResolvedValueOnce(code());
        const d = deferred<undefined>();
        apiDelete.mockReturnValueOnce(d.promise);
        await mount();
        await act(async () => button('Add a device').click());
        await flush();
        await act(async () => button('Cancel').click());
        expect(canAdd()).toBe(false);
        expect(hasCode()).toBe(true);
        await act(async () => d.resolve(undefined));
        await flush();
        expect(hasCode()).toBe(false);
        expect(canAdd()).toBe(true);
      });

      it('an answer that finds the box closed by a device added keeps the Added line', async () => {
        ts = serving();
        apiPost.mockResolvedValueOnce(code());
        const d = deferred<undefined>();
        apiDelete.mockReturnValueOnce(d.promise);
        await mount();
        await act(async () => button('Add a device').click());
        await flush();
        await act(async () => button('Cancel').click());
        pairingAnswer = () => ({ code: 'ABCD2345', state: 'used', device: { id: 9, name: 'Pixel 9' } });
        await refocus();
        expect(container.textContent).toContain('Added "Pixel 9".');
        await act(async () => d.resolve(undefined));
        await flush();
        expect(container.textContent).toContain('Added "Pixel 9".');
      });

      it('cannot be pressed while the code is still being made', async () => {
        ts = serving();
        apiPost.mockResolvedValueOnce(code());
        await mount();
        await act(async () => button('Add a device').click());
        await flush();
        const next = deferred<ReturnType<typeof code>>();
        apiPost.mockReturnValueOnce(next.promise);
        await act(async () => button('Add a device').click());
        expect(button('Cancel').disabled).toBe(true);
        await act(async () => next.resolve(code()));
        await flush();
        expect(button('Cancel').disabled).toBe(false);
      });

      it('gives the focus back to Add a device', async () => {
        ts = serving();
        apiPost.mockResolvedValueOnce(code());
        await mount();
        await act(async () => button('Add a device').click());
        await flush();
        await act(async () => button('Cancel').click());
        await flush();
        expect(document.activeElement).toBe(button('Add a device'));
      });

      it('Close after the expiry only hides the box', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
        try {
          ts = serving();
          apiPost.mockResolvedValueOnce(code(undefined, 60_000));
          await mount();
          await act(async () => button('Add a device').click());
          await flush();
          await act(async () => {
            vi.advanceTimersByTime(61_000);
          });
          expect(container.textContent).toContain('The code has expired');
          expect(container.textContent).not.toContain('Cancel');
          // The first one is the box's; the dialog's own comes last.
          const closes = [...container.querySelectorAll('button')].filter((b) => b.textContent === 'Close');
          expect(closes).toHaveLength(2);
          await act(async () => closes[0].click());
          expect(document.activeElement).toBe(button('Add a device'));
          expect(container.textContent).not.toContain('The code has expired');
          expect(apiDelete).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it('a device added gives it back', async () => {
      ts = serving();
      apiPost.mockResolvedValueOnce(code());
      await mount();
      await act(async () => button('Add a device').click());
      await flush();
      expect(urlQr()).toBeNull();
      pairingAnswer = () => ({ code: 'ABCD2345', state: 'used', device: { id: 9, name: 'Pixel 9' } });
      await refocus();
      expect(container.textContent).toContain('Added "Pixel 9".');
      expect(hasCode()).toBe(false);
      expect(urlQr()).not.toBeNull();
    });

    it('a code the server no longer takes gives it back, with a note', async () => {
      ts = serving();
      apiPost.mockResolvedValueOnce(code());
      await mount();
      await act(async () => button('Add a device').click());
      await flush();
      pairingAnswer = () => NONE;
      await refocus();
      expect(hasCode()).toBe(false);
      expect(urlQr()).not.toBeNull();
      expect(container.querySelector('[role="status"]:not([data-state])')?.textContent).toContain('This code can no longer be used');
    });

    it('closing the code (turning it off) gives it back', async () => {
      ts = serving();
      apiPost.mockResolvedValueOnce(code());
      await mount();
      await act(async () => button('Add a device').click());
      await flush();
      await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
      await flush();
      expect(urlQr()).not.toBeNull();
    });
  });

  describe('the state of the code (docs/design.md §91 「ペアリングのコードの状態」)', () => {
    const NOTE = 'This code can no longer be used';
    async function addDevice() {
      ts = serving();
      apiPost.mockResolvedValueOnce(code());
      await mount();
      await act(async () => button('Add a device').click());
      await flush();
    }

    it('asks the server for it, not the device list, while the code is on show', async () => {
      await addDevice();
      expect(pairingReads()).toBe(1);
      expect(hasCode()).toBe(true);
      expect(container.textContent).not.toContain(NOTE);
    });

    it('asks every 3 seconds', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      try {
        await addDevice();
        const before = pairingReads();
        const devicesBefore = apiGet.mock.calls.filter(([p]) => p === '/api/remote/devices').length;
        await act(async () => {
          vi.advanceTimersByTime(3100);
        });
        await flush();
        expect(pairingReads()).toBeGreaterThan(before);
        expect(apiGet.mock.calls.filter(([p]) => p === '/api/remote/devices').length).toBe(devicesBefore);
      } finally {
        vi.useRealTimers();
      }
    });

    it('asks when the window is back', async () => {
      await addDevice();
      const before = pairingReads();
      await refocus();
      expect(pairingReads()).toBe(before + 1);
    });

    it('does not ask once the code has run out, and does not close it', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      try {
        ts = serving();
        apiPost.mockResolvedValueOnce(code(undefined, 20_000));
        await mount();
        await act(async () => button('Add a device').click());
        await flush();
        await act(async () => {
          vi.advanceTimersByTime(21_000);
        });
        await flush();
        const before = pairingReads();
        pairingAnswer = () => NONE;
        await act(async () => {
          vi.advanceTimersByTime(10_000);
        });
        await refocus();
        expect(pairingReads()).toBe(before);
        expect(container.textContent).toContain('The code has expired');
        expect(container.textContent).not.toContain(NOTE);
      } finally {
        vi.useRealTimers();
      }
    });

    it('active, and used while the device is being saved, keep it', async () => {
      await addDevice();
      pairingAnswer = () => ({ code: 'ABCD2345', state: 'used', device: null });
      await refocus();
      expect(hasCode()).toBe(true);
      pairingAnswer = () => ACTIVE;
      await refocus();
      expect(hasCode()).toBe(true);
    });

    it('used with a device closes it with the name and reads the device list again', async () => {
      await addDevice();
      const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/remote/devices').length;
      const before = reads();
      pairingAnswer = () => ({ code: 'ABCD2345', state: 'used', device: { id: 9, name: 'Pixel 9' } });
      apiGet.mockImplementation(async (p) =>
        p === '/api/remote/settings' ? settings : p === '/api/remote/tailscale' ? ts : p === '/api/remote/pairing-code' ? pairingAnswer() : { devices: [...DEVICES, PIXEL] },
      );
      await refocus();
      expect(container.textContent).toContain('Added "Pixel 9".');
      expect(hasCode()).toBe(false);
      expect(reads()).toBeGreaterThan(before);
      expect(container.textContent).toContain('Pixel 9');
    });

    it('none (a code the server dropped: five wrong tries, stopped in another window) closes it with the note, and a new code removes the note', async () => {
      await addDevice();
      pairingAnswer = () => NONE;
      await refocus();
      expect(hasCode()).toBe(false);
      expect(container.textContent).toContain(NOTE);
      expect(container.textContent).not.toContain('Added "');
      expect(urlQr()).not.toBeNull();
      pairingAnswer = () => ({ code: 'NEXT2345', state: 'active', device: null });
      apiPost.mockResolvedValueOnce({ ...code(), code: 'NEXT2345' });
      await act(async () => button('Add a device').click());
      await flush();
      expect(hasCode()).toBe(true);
      expect(container.textContent).not.toContain(NOTE);
    });

    it('another code (made in another window) closes it with the note', async () => {
      await addDevice();
      pairingAnswer = () => ({ code: 'WXYZ6789', state: 'active', device: null });
      await refocus();
      expect(hasCode()).toBe(false);
      expect(container.textContent).toContain(NOTE);
    });

    it('a failed read keeps it', async () => {
      await addDevice();
      pairingAnswer = () => {
        throw new ApiError(500, 'boom');
      };
      await refocus();
      expect(hasCode()).toBe(true);
      expect(container.textContent).not.toContain(NOTE);
    });

    // The phone paired, and the code was closed before the read of the state saw `used`. The first design compared the device list with the
    // one read when the code was made: the list was not read again at the closing, so the next code was made with the old list as its
    // "known", and the next read of the list held the new phone -> a false "Added" on a fresh code.
    // Now nothing is compared: the next code is judged by the answers for itself only.
    for (const way of ['Stop forwarding', 'Cancel'] as const) {
      it(`a phone paired just before ${way} closed the code does not make the next code "Added" or unusable`, async () => {
        await addDevice();
        // The phone paired: the server has `used` for ABCD2345 and the list holds it, but the dialog has read neither yet.
        const all = [...DEVICES, PIXEL];
        const devicesNow = () => all;
        apiGet.mockImplementation(async (p) =>
          p === '/api/remote/settings' ? settings : p === '/api/remote/tailscale' ? ts : p === '/api/remote/pairing-code' ? pairingAnswer() : { devices: devicesNow() },
        );
        pairingAnswer = () => ({ code: 'ABCD2345', state: 'used', device: { id: 9, name: 'Pixel 9' } });
        const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/remote/devices').length;
        const before = reads();
        if (way === 'Stop forwarding') {
          apiDelete.mockImplementationOnce(async () => (ts = { ...TS, state: 'off' }));
          await act(async () => button('Stop forwarding').click());
          await flush();
          ts = serving();
          await refocus();
        } else {
          await act(async () => button('Cancel').click());
          await flush();
        }
        expect(hasCode()).toBe(false);
        expect(container.textContent).not.toContain('Added "');
        // Closing read the list again: the phone is in it.
        expect(reads()).toBeGreaterThan(before);
        expect(container.textContent).toContain('Pixel 9');
        pairingAnswer = () => ({ code: 'NEXT2345', state: 'active', device: null });
        apiPost.mockResolvedValueOnce({ ...code(), code: 'NEXT2345' });
        await act(async () => button('Add a device').click());
        await flush();
        // The list is read once more (the dialog does not poll it) and the state of the new code is asked (the window is back).
        await act(async () => {
          await client.invalidateQueries({ queryKey: remoteKeys.devices() });
        });
        await refocus();
        expect(hasCode()).toBe(true);
        expect(container.textContent).not.toContain('Added "');
        expect(container.textContent).not.toContain(NOTE);
      });
    }

    it('Add a device pressed again reads the device list again (a phone that paired with the earlier code)', async () => {
      await addDevice();
      const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/remote/devices').length;
      const before = reads();
      pairingAnswer = () => ({ code: 'NEXT2345', state: 'active', device: null });
      apiPost.mockResolvedValueOnce({ ...code(), code: 'NEXT2345' });
      await act(async () => button('Add a device').click());
      await flush();
      expect(hasCode()).toBe(true);
      expect(reads()).toBeGreaterThan(before);
    });

    it('a none read in the second after the expiry is left to the expiry note, not "unusable"', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      try {
        ts = serving();
        apiPost.mockResolvedValueOnce(code(undefined, 20_000));
        await mount();
        await act(async () => button('Add a device').click());
        await flush();
        // Past the expiry on the real clock, but the dialog's own clock has not ticked yet: the server says `none` for it.
        vi.setSystemTime(Date.now() + 21_000);
        pairingAnswer = () => NONE;
        await refocus();
        expect(container.textContent).not.toContain(NOTE);
        await act(async () => {
          vi.advanceTimersByTime(1_000);
        });
        expect(container.textContent).toContain('The code has expired');
        expect(container.textContent).not.toContain(NOTE);
      } finally {
        vi.useRealTimers();
      }
    });

    it('the forwarding gone closes an "unusable" note too', async () => {
      await addDevice();
      pairingAnswer = () => NONE;
      await refocus();
      expect(container.textContent).toContain(NOTE);
      ts = { ...TS, state: 'off' };
      await refocus();
      expect(canAdd()).toBe(false);
      expect(container.textContent).not.toContain(NOTE);
    });

    it('a none read dropped while a code is made, and the make fails: the next read closes the old one with the note', async () => {
      await addDevice();
      const next = deferred<ReturnType<typeof code>>();
      apiPost.mockReturnValueOnce(next.promise);
      await act(async () => button('Add a device').click());
      pairingAnswer = () => NONE;
      await refocus();
      expect(hasCode()).toBe(true);
      await act(async () => next.reject(new Error('boom')));
      await flush();
      expect(hasCode()).toBe(true);
      await refocus();
      expect(hasCode()).toBe(false);
      expect(container.textContent).toContain(NOTE);
    });

    it('a none read dropped while Cancel is on its way, and the cancel fails: the next read closes it with the note', async () => {
      await addDevice();
      const d = deferred<undefined>();
      apiDelete.mockReturnValueOnce(d.promise);
      await act(async () => button('Cancel').click());
      pairingAnswer = () => NONE;
      await refocus();
      expect(hasCode()).toBe(true);
      await act(async () => d.reject(new Error('boom')));
      await flush();
      expect(hasCode()).toBe(true);
      await refocus();
      expect(hasCode()).toBe(false);
      expect(container.textContent).toContain(NOTE);
    });

    it('closing it before the read saw a device reads the device list again', async () => {
      await addDevice();
      const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/remote/devices').length;
      const before = reads();
      await act(async () => button('Cancel').click());
      await flush();
      expect(reads()).toBeGreaterThan(before);
    });

    it('a none read while Cancel is on its way is not "unusable"; the focus comes back to Add a device after it', async () => {
      await addDevice();
      const d = deferred<undefined>();
      apiDelete.mockReturnValueOnce(d.promise);
      await act(async () => button('Cancel').click());
      pairingAnswer = () => NONE;
      await refocus();
      expect(container.textContent).not.toContain(NOTE);
      expect(hasCode()).toBe(true);
      await act(async () => d.resolve(undefined));
      await flush();
      expect(hasCode()).toBe(false);
      expect(container.textContent).not.toContain(NOTE);
      expect(document.activeElement).toBe(button('Add a device'));
    });

    it('a none read while a code is being made is not "unusable"', async () => {
      await addDevice();
      const next = deferred<ReturnType<typeof code>>();
      apiPost.mockReturnValueOnce(next.promise);
      await act(async () => button('Add a device').click());
      pairingAnswer = () => NONE;
      await refocus();
      expect(container.textContent).not.toContain(NOTE);
      expect(hasCode()).toBe(true);
      pairingAnswer = () => ({ code: 'NEXT2345', state: 'active', device: null });
      await act(async () => next.resolve({ ...code(), code: 'NEXT2345' }));
      await flush();
      expect(hasCode()).toBe(true);
      expect(container.textContent).not.toContain(NOTE);
    });

    it('Add a device clears the note at once, so a failed make does not show it beside its own error', async () => {
      await addDevice();
      pairingAnswer = () => NONE;
      await refocus();
      expect(container.textContent).toContain(NOTE);
      const next = deferred<ReturnType<typeof code>>();
      apiPost.mockReturnValueOnce(next.promise);
      await act(async () => button('Add a device').click());
      expect(container.textContent).not.toContain(NOTE);
      await act(async () => next.reject(new Error('boom')));
      await flush();
      expect(container.textContent).toContain('Could not make a code (boom)');
      expect(container.textContent).not.toContain(NOTE);
    });

    it('an answer for the earlier code is not taken for the new one', async () => {
      await addDevice();
      const late = deferred<unknown>();
      pairingAnswer = () => {
        pairingAnswer = () => ({ code: 'NEXT2345', state: 'active', device: null });
        return late.promise;
      };
      await refocus();
      // The earlier code is closed (Cancel) and a new one is made while that read is on its way.
      apiPost.mockResolvedValueOnce({ ...code(), code: 'NEXT2345' });
      await act(async () => button('Cancel').click());
      await flush();
      await act(async () => button('Add a device').click());
      await flush();
      late.resolve({ code: 'ABCD2345', state: 'used', device: { id: 9, name: 'Pixel 9' } });
      await flush();
      expect(hasCode()).toBe(true);
      expect(container.textContent).not.toContain('Added "');
      expect(container.textContent).not.toContain(NOTE);
    });
  });

  describe('a read on its way does not overwrite the result of a run or a stop', () => {
    it('stop', async () => {
      ts = serving();
      await mount();
      const old = deferred<TailscaleStatus>();
      apiGet.mockImplementation(async (p) => (p === '/api/remote/settings' ? settings : p === '/api/remote/tailscale' ? old.promise : p === '/api/remote/pairing-code' ? pairingAnswer() : { devices: DEVICES }));
      await refocus();
      apiDelete.mockImplementationOnce(async () => (ts = { ...TS, state: 'off' }));
      await act(async () => button('Stop forwarding').click());
      await flush();
      old.resolve(serving());
      await flush();
      expect(container.textContent).toContain('Stopped');
      expect(canAdd()).toBe(false);
    });

    it('run', async () => {
      await mount();
      const old = deferred<TailscaleStatus>();
      apiGet.mockImplementation(async (p) => (p === '/api/remote/settings' ? settings : p === '/api/remote/tailscale' ? old.promise : p === '/api/remote/pairing-code' ? pairingAnswer() : { devices: DEVICES }));
      await refocus();
      apiPost.mockImplementationOnce(async () => (ts = serving()));
      await act(async () => button('Run tailscale serve').click());
      await flush();
      old.resolve({ ...TS, state: 'off' });
      await flush();
      expect(container.textContent).toContain('Forwarding');
      expect(canAdd()).toBe(true);
    });
  });
});
