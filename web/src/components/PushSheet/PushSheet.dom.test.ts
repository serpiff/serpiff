// @vitest-environment happy-dom
//
// The phone's notification sheet (docs/design.md §97 「画面」): turning on and off, the four triggers, the browser as the truth when
// it opens, the messages for what cannot be done, and the test notification.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { PushKinds, PushState } from '../../api/remote';
import type { BrowserSubscription, PushBrowser } from '../../lib/pushBrowser';
import type { PushCapabilities } from '../../lib/webPush';
import { useAppStore } from '../../store';
import { PushSheet } from './PushSheet';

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

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DEFAULT_KINDS: PushKinds = { review_requested: true, ci_failed: true, ci_passed: false, comment: true };
const JSON_SUB = { endpoint: 'https://web.push.apple.com/abc', expirationTime: null, keys: { p256dh: 'P', auth: 'A' } };

let container: HTMLDivElement;
let root: Root;
let server: PushState;
let sub: (BrowserSubscription & { unsubscribe: ReturnType<typeof vi.fn> }) | null;
let caps: PushCapabilities;
let permissionAnswer: NotificationPermission;
let browser: PushBrowser;

function makeSub() {
  return { toJSON: () => JSON_SUB, unsubscribe: vi.fn(async () => true) };
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(PushSheet, { onClose: vi.fn(), browser })));
  });
  await flush();
}

const switchEl = () => container.ownerDocument.querySelector<HTMLInputElement>('input[role="switch"]');
const checks = () => [...container.ownerDocument.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:not([role="switch"])')];
const testButton = () => [...container.ownerDocument.querySelectorAll('button')].find((b) => b.textContent === 'Send a test notification')!;

async function click(el: Element) {
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

beforeEach(() => {
  server = { vapid_public_key: 'AQID', subscribed: false, kinds: DEFAULT_KINDS, error: null };
  sub = null;
  caps = { hasPushManager: true, hasNotification: true, hasServiceWorker: true, iosTab: false, permission: 'default' };
  permissionAnswer = 'granted';
  browser = {
    capabilities: () => caps,
    getSubscription: async () => sub,
    subscribe: vi.fn(async () => (sub = makeSub())),
    requestPermission: vi.fn(async () => permissionAnswer),
  };
  apiGet.mockReset().mockImplementation(async () => server);
  apiPut.mockReset().mockImplementation(async (_p, b) => {
    const body = b as { subscription: unknown; kinds?: PushKinds };
    server = { ...server, subscribed: body.subscription !== null || server.subscribed, kinds: body.kinds ?? server.kinds, error: body.subscription !== null ? null : server.error };
    return server;
  });
  apiPost.mockReset();
  apiDelete.mockReset().mockResolvedValue(undefined);
  useAppStore.setState({ language: 'en' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

describe('PushSheet', () => {
  it('starts off, with the triggers disabled', async () => {
    await mount();
    expect(switchEl()!.checked).toBe(false);
    expect(checks().map((c) => c.disabled)).toEqual([true, true, true, true]);
    expect(testButton().disabled).toBe(true);
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('turns on: permission, subscribe, then PUT the subscription', async () => {
    await mount();
    await click(switchEl()!);
    expect(browser.requestPermission).toHaveBeenCalled();
    expect(browser.subscribe).toHaveBeenCalledWith('AQID');
    expect(apiPut).toHaveBeenCalledWith('/api/remote/push', { subscription: JSON_SUB });
    expect(switchEl()!.checked).toBe(true);
    expect(checks().map((c) => c.checked)).toEqual([true, true, false, true]);
    expect(checks().every((c) => !c.disabled)).toBe(true);
  });

  it('does not subscribe when the permission is not given, and says so when it was denied', async () => {
    permissionAnswer = 'denied';
    await mount();
    await click(switchEl()!);
    expect(browser.subscribe).not.toHaveBeenCalled();
    expect(apiPut).not.toHaveBeenCalled();
    expect(container.ownerDocument.body.textContent).toContain('Notifications are not allowed.');
  });

  it('drops the browser subscription when the PUT fails', async () => {
    apiPut.mockRejectedValue(new ApiError(400, 'invalid_endpoint'));
    await mount();
    await click(switchEl()!);
    expect(sub!.unsubscribe).toHaveBeenCalled();
    expect(switchEl()!.checked).toBe(false);
    expect(container.ownerDocument.body.textContent).toContain('Could not turn notifications on (invalid_endpoint)');
  });

  it('turns off: unsubscribe, then DELETE', async () => {
    sub = makeSub();
    server = { ...server, subscribed: true };
    await mount();
    expect(switchEl()!.checked).toBe(true);
    await click(switchEl()!);
    expect(sub.unsubscribe).toHaveBeenCalled();
    expect(apiDelete).toHaveBeenCalledWith('/api/remote/push');
    expect(switchEl()!.checked).toBe(false);
    expect(checks().every((c) => c.disabled)).toBe(true);
  });

  it('PUTs the kinds alone when a check changes, and puts it back if that fails', async () => {
    sub = makeSub();
    server = { ...server, subscribed: true };
    await mount();
    await click(checks()[2]!);
    expect(apiPut).toHaveBeenLastCalledWith('/api/remote/push', { subscription: null, kinds: { ...DEFAULT_KINDS, ci_passed: true } });
    expect(checks()[2]!.checked).toBe(true);
    // A failure reads the server again, and shows what it says (not what this sheet remembered).
    apiPut.mockRejectedValueOnce(new ApiError(500, 'nope'));
    apiGet.mockClear();
    await click(checks()[0]!);
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(checks()[0]!.checked).toBe(true);
    expect(container.ownerDocument.body.textContent).toContain('Could not save (nope)');
  });

  it('holds the switch and the triggers while a trigger is being saved', async () => {
    sub = makeSub();
    server = { ...server, subscribed: true };
    await mount();
    let release!: () => void;
    apiPut.mockImplementationOnce(() => new Promise((r) => (release = () => r({ ...server, kinds: { ...DEFAULT_KINDS, ci_passed: true } }))));
    await click(checks()[2]!);
    expect(switchEl()!.disabled).toBe(true);
    expect(checks().every((c) => c.disabled)).toBe(true);
    await act(async () => release());
    await flush();
    expect(switchEl()!.disabled).toBe(false);
    expect(checks()[2]!.checked).toBe(true);
  });

  it('says so, and shows the server\'s state, when the server answers not_subscribed to a trigger', async () => {
    sub = makeSub();
    server = { ...server, subscribed: true };
    await mount();
    apiPut.mockRejectedValueOnce(new ApiError(409, 'not subscribed', undefined, undefined, undefined, undefined, 'not_subscribed'));
    server = { ...server, subscribed: false };
    await click(checks()[0]!);
    expect(container.ownerDocument.body.textContent).toContain('This device is no longer subscribed. Turn notifications on again.');
    expect(switchEl()!.checked).toBe(false);
  });

  it('still opens with the server\'s state when putting the subscription again fails', async () => {
    sub = makeSub();
    apiPut.mockRejectedValueOnce(new ApiError(500, 'boom'));
    await mount();
    expect(switchEl()).not.toBeNull();
    expect(switchEl()!.checked).toBe(false);
    expect(container.ownerDocument.body.textContent).toContain('Could not save (boom)');
  });

  it('does not put a subscription back that the delivery service dropped (404 / 410): it unsubscribes and shows the switch off', async () => {
    sub = makeSub();
    server = { ...server, subscribed: false, error: '410 expired' };
    await mount();
    expect(apiPut).not.toHaveBeenCalled();
    expect(sub.unsubscribe).toHaveBeenCalled();
    expect(switchEl()!.checked).toBe(false);
    expect(container.ownerDocument.body.textContent).toContain('The subscription has expired. Turn notifications on again.');
    // Turning it on again is a fresh subscription.
    sub = null;
    await click(switchEl()!);
    expect(apiPut).toHaveBeenCalledTimes(1);
    expect(container.ownerDocument.body.textContent).not.toContain('has expired');
  });

  it('turns on after dropping an old browser subscription first', async () => {
    const old = makeSub();
    sub = old;
    server = { ...server, subscribed: true };
    await mount();
    await click(switchEl()!); // off: unsubscribes `old`
    old.unsubscribe.mockClear();
    sub = old;
    await click(switchEl()!);
    expect(old.unsubscribe).toHaveBeenCalled();
    expect(browser.subscribe).toHaveBeenCalled();
  });

  it('drops the browser\'s dead subscription when a trigger finds the server has lost it to a 410 meanwhile', async () => {
    sub = makeSub();
    const live = sub;
    server = { ...server, subscribed: true };
    await mount();
    apiPut.mockRejectedValueOnce(new ApiError(409, 'not subscribed', undefined, undefined, undefined, undefined, 'not_subscribed'));
    server = { ...server, subscribed: false, error: '410 expired' };
    await click(checks()[0]!);
    expect(live.unsubscribe).toHaveBeenCalled();
    expect(switchEl()!.checked).toBe(false);
    expect(container.ownerDocument.body.textContent).toContain('The subscription has expired.');
  });

  it('does the same when the test notification meets a subscription the server dropped meanwhile', async () => {
    sub = makeSub();
    const live = sub;
    server = { ...server, subscribed: true };
    await mount();
    apiPost.mockRejectedValueOnce(new ApiError(409, 'not subscribed', undefined, undefined, undefined, undefined, 'not_subscribed'));
    server = { ...server, subscribed: false, error: '410 expired' };
    await click(testButton());
    expect(live.unsubscribe).toHaveBeenCalled();
    expect(switchEl()!.checked).toBe(false);
    expect(container.ownerDocument.body.textContent).toContain('The subscription has expired.');
  });

  it('shows the default triggers after the server\'s subscription was deleted on open', async () => {
    server = { ...server, subscribed: true, kinds: { review_requested: false, ci_failed: false, ci_passed: true, comment: false } };
    await mount();
    // The sheet is off: the triggers show what a never-subscribed device has.
    expect(switchEl()!.checked).toBe(false);
    expect(checks().map((c) => c.checked)).toEqual([true, true, false, true]);
  });

  it('puts it back for any other error', async () => {
    sub = makeSub();
    server = { ...server, subscribed: false, error: '503 busy' };
    await mount();
    expect(apiPut).toHaveBeenCalled();
    expect(switchEl()!.checked).toBe(true);
  });

  it('turns off and says expired when the test notification answers 410', async () => {
    sub = makeSub();
    const live = sub;
    server = { ...server, subscribed: true };
    apiPost.mockRejectedValueOnce(new ApiError(502, 'x', undefined, undefined, undefined, undefined, 'push_failed', undefined, undefined, undefined, undefined, { status: 410, body: 'gone' }));
    await mount();
    await click(testButton());
    expect(live.unsubscribe).toHaveBeenCalled();
    expect(switchEl()!.checked).toBe(false);
    expect(container.ownerDocument.body.textContent).toContain('The subscription has expired.');
  });

  it('removes what the server kept when the permission was refused', async () => {
    caps = { ...caps, permission: 'denied' };
    server = { ...server, subscribed: true };
    await mount();
    expect(apiDelete).toHaveBeenCalledWith('/api/remote/push');
  });

  it('says the browser cannot, when it lacks the pieces outside an iOS tab', async () => {
    caps = { ...caps, hasPushManager: false };
    await mount();
    expect(switchEl()).toBeNull();
    expect(container.ownerDocument.body.textContent).toContain('This browser cannot receive notifications.');
  });

  it('puts the browser\'s subscription again when the server lacks it', async () => {
    sub = makeSub();
    await mount();
    expect(apiPut).toHaveBeenCalledWith('/api/remote/push', { subscription: JSON_SUB });
    expect(switchEl()!.checked).toBe(true);
  });

  it('deletes the server\'s subscription when the browser has none', async () => {
    server = { ...server, subscribed: true };
    await mount();
    expect(apiDelete).toHaveBeenCalledWith('/api/remote/push');
    expect(switchEl()!.checked).toBe(false);
  });

  it('shows the home-screen note instead of the switch in an iOS tab', async () => {
    caps = { ...caps, iosTab: true };
    await mount();
    expect(switchEl()).toBeNull();
    expect(container.ownerDocument.body.textContent).toContain('Notifications can only be received in the app added to the Home Screen (iOS 16.4 or later).');
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it('shows the denied note when the permission was already refused', async () => {
    caps = { ...caps, permission: 'denied' };
    await mount();
    expect(switchEl()).toBeNull();
    expect(container.ownerDocument.body.textContent).toContain('Settings > Notifications > serpiff');
  });

  it('sends a test notification and shows the answer', async () => {
    sub = makeSub();
    server = { ...server, subscribed: true };
    apiPost.mockResolvedValueOnce({ ok: true, status: 201 });
    await mount();
    await click(testButton());
    expect(apiPost).toHaveBeenCalledWith('/api/remote/push/test', undefined);
    expect(container.ownerDocument.body.textContent).toContain('Sent (the delivery service answered 201).');
    apiPost.mockRejectedValueOnce(new ApiError(502, 'x', undefined, undefined, undefined, undefined, 'push_failed', undefined, undefined, undefined, undefined, { status: 503, body: 'busy' }));
    await click(testButton());
    expect(container.ownerDocument.body.textContent).toContain('Failed: the delivery service answered 503: busy');
  });
});
