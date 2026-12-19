// @vitest-environment happy-dom
//
// The phone's pairing screen and its gate (docs/design.md §91 「認証」): the code from the fragment is prefilled, an iOS
// browser tab explains instead of pairing, the answers of `POST /api/remote/pair` are worded, and a dropped device token
// (a 401) brings the screen back.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { clearRemoteToken, getRemoteToken, setRemoteToken } from '../../api/token';
import { useAppStore } from '../../store';
import { RemoteGate } from '../RemoteGate/RemoteGate';
import { PairingScreen } from './PairingScreen';

const postPair = vi.fn<(code: string, name: string) => Promise<{ token: string }>>();
vi.mock('../../api/remote', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/remote')>()),
  postPair: (code: string, name: string) => postPair(code, name),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function render(node: Parameters<Root['render']>[0]) {
  await act(async () => {
    root.render(node);
  });
  await flush();
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const inputs = () => [...container.querySelectorAll<HTMLInputElement>('input')];
const submitButton = () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!;

async function submit() {
  await act(async () => {
    submitButton().click();
  });
  await flush();
}

beforeEach(() => {
  postPair.mockReset();
  localStorage.clear();
  clearRemoteToken();
  useAppStore.setState({ language: 'en' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('PairingScreen', () => {
  it('prefills the code, names the device, and sends the normalized code', async () => {
    postPair.mockResolvedValueOnce({ token: 'dev1' });
    const onPaired = vi.fn();
    await render(createElement(PairingScreen, { initialCode: 'ABCD2345', iosTab: false, defaultName: 'Pixel', onPaired }));
    const [code, name] = inputs();
    expect(code.value).toBe('ABCD2345');
    expect(name.value).toBe('Pixel');
    expect(submitButton().disabled).toBe(false);
    await submit();
    expect(postPair).toHaveBeenCalledWith('ABCD2345', 'Pixel');
    expect(onPaired).toHaveBeenCalledWith('dev1');
  });

  it('accepts lower case, spaces and dashes, and needs 8 characters', async () => {
    postPair.mockResolvedValueOnce({ token: 'dev1' });
    await render(createElement(PairingScreen, { iosTab: false, defaultName: 'Phone', onPaired: vi.fn() }));
    const [code] = inputs();
    type(code, 'abcd-23');
    expect(submitButton().disabled).toBe(true);
    type(code, 'abcd 2345');
    expect(submitButton().disabled).toBe(false);
    await submit();
    expect(postPair).toHaveBeenCalledWith('ABCD2345', 'Phone');
  });

  it('says the code is wrong or expired on 400 invalid_pairing_code, and keeps the form', async () => {
    postPair.mockRejectedValueOnce(new ApiError(400, 'wrong', undefined, undefined, undefined, undefined, 'invalid_pairing_code'));
    const onPaired = vi.fn();
    await render(createElement(PairingScreen, { initialCode: 'ABCD2345', iosTab: false, onPaired }));
    await submit();
    expect(container.querySelector('[role="alert"]')!.textContent).toContain('wrong or has expired');
    expect(onPaired).not.toHaveBeenCalled();
    expect(submitButton().disabled).toBe(false);
  });

  it('tells the Mac to agree first on 403 consent_required, and about tailscale serve on any other 403', async () => {
    postPair.mockRejectedValueOnce(new ApiError(403, 'x', undefined, undefined, undefined, undefined, 'consent_required'));
    await render(createElement(PairingScreen, { initialCode: 'ABCD2345', iosTab: false, onPaired: vi.fn() }));
    await submit();
    expect(container.querySelector('[role="alert"]')!.textContent).toContain('agree to the License Agreement');
    postPair.mockRejectedValueOnce(new ApiError(403, 'the request did not come through Tailscale'));
    await submit();
    expect(container.querySelector('[role="alert"]')!.textContent).toContain('tailscale serve');
  });

  it('on an iOS browser tab with a code, does not pair: explains, and shows the code big', async () => {
    await render(createElement(PairingScreen, { initialCode: 'ABCD2345', iosTab: true, onPaired: vi.fn() }));
    expect(container.textContent).toContain('Add serpiff to the Home Screen first');
    expect(container.querySelector('output')!.textContent).toBe('ABCD 2345');
    expect(container.querySelector('input')).toBeNull();
    expect(postPair).not.toHaveBeenCalled();
  });

  it('on an iOS tab without a code, or standalone, shows the form (with a tip on the tab)', async () => {
    await render(createElement(PairingScreen, { initialCode: null, iosTab: true, onPaired: vi.fn() }));
    expect(inputs()).toHaveLength(2);
    expect(container.textContent).toContain('add this page to the Home Screen');
    await render(createElement(PairingScreen, { initialCode: 'ABCD2345', iosTab: false, onPaired: vi.fn() }));
    expect(inputs()).toHaveLength(2);
  });
});

describe('PairingScreen language', () => {
  it('takes the language it is given, not the browser\'s', async () => {
    await render(createElement(PairingScreen, { iosTab: false, language: 'ja', onPaired: vi.fn() }));
    expect(container.textContent).toContain('serpiffにつなぐ');
  });
});

describe('RemoteGate', () => {
  const gate = () =>
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(RemoteGate, null, createElement('p', { id: 'app' }, 'the app')),
    );

  it('is a pass-through outside remote mode', async () => {
    vi.stubGlobal('location', { ...location, hostname: '127.0.0.1' });
    await render(gate());
    expect(container.querySelector('#app')).not.toBeNull();
  });

  it('shows the pairing screen in remote mode with no token, the app once paired, and the screen again after a 401 drops it', async () => {
    vi.stubGlobal('location', { ...location, hostname: 'mac.tail1.ts.net' });
    await render(gate());
    expect(container.querySelector('#app')).toBeNull();
    expect(container.querySelector('[data-testid="pairing-screen"]')).not.toBeNull();

    await act(async () => setRemoteToken('dev1'));
    expect(getRemoteToken()).toBe('dev1');
    expect(container.querySelector('#app')).not.toBeNull();

    await act(async () => clearRemoteToken());
    expect(container.querySelector('#app')).toBeNull();
    expect(container.querySelector('[data-testid="pairing-screen"]')).not.toBeNull();
  });
});
