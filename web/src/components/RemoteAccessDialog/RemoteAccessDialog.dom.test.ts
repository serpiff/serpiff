// @vitest-environment happy-dom
//
// 「スマホからの接続」 (docs/design.md §91 「設定のダイアログ」): the settings, the `tailscale serve` command, a QR
// code and code for a new device, the device list and Revoke.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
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
const TS: TailscaleStatus = { state: 'off', cli: '/usr/local/bin/tailscale', host: 'my-mac.tail1.ts.net', url: 'https://my-mac.tail1.ts.net', target: null, message: null };

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mount() {
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(RemoteAccessDialog, { onClose: vi.fn() })),
    );
  });
  await flush();
}

const tsCode = () => container.querySelector('[data-testid="tailscale-row"] code');
const button = (name: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === name || b.getAttribute('aria-label') === name)!;

beforeEach(() => {
  settings = SETTINGS;
  ts = TS;
  apiGet.mockReset().mockImplementation(async (p) => (p === '/api/remote/settings' ? settings : p === '/api/remote/tailscale' ? ts : { devices: DEVICES }));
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
        return p === '/api/remote/settings' ? settings : { devices: DEVICES };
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

    it('a URL saved by running serve drops a code that has no QR', async () => {
      settings = { ...SETTINGS, url: null };
      apiPost.mockImplementation(async (p) => {
        if (p === '/api/remote/pairing-code') return { code: 'ABCD2345', expires_at: new Date(Date.now() + 60_000).toISOString(), pair_url: null };
        settings = { ...settings, url: TS.url };
        return (ts = { ...TS, state: 'serving' });
      });
      await mount();
      await act(async () => button('Add a device').click());
      await flush();
      expect(container.querySelector('output')).not.toBeNull();
      await act(async () => button('Run tailscale serve').click());
      await flush();
      expect(container.querySelector('output')).toBeNull();
    });
  });
});
