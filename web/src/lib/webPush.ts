// Web Push on the phone (docs/design.md §97): the pure parts of the notification sheet — what the browser can do, how the browser's
// subscription and the server's are brought together, the key's format, the test notification's answer, and `?pr=`.

import { ApiError } from '../api/client';
import type { DevicePush, PushSubscriptionBody } from '../api/remote';
import type { T } from '../i18n';
import { relativeTime } from './relativeTime';
import { parsePrInput } from './prInput';

/** `applicationServerKey` from the server's base64url key. A fresh `ArrayBuffer`-backed array, which `subscribe` takes. */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(base64Url.length / 4) * 4, '=');
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** Why the switch is not offered (`null`: it is).
 * - `needsHomeScreen`: an iOS browser tab (iOS gives push to the home screen app only).
 * - `unsupported`: any other browser with no service worker, `PushManager` or `Notification`.
 * - `denied`: the user said no to the permission; only the OS settings can undo it. */
export type PushBlock = 'needsHomeScreen' | 'unsupported' | 'denied';

export interface PushCapabilities {
  hasPushManager: boolean;
  hasNotification: boolean;
  hasServiceWorker: boolean;
  iosTab: boolean;
  permission: NotificationPermission | undefined;
}

export function pushBlock(c: PushCapabilities): PushBlock | null {
  if (c.iosTab) return 'needsHomeScreen';
  if (!c.hasPushManager || !c.hasNotification || !c.hasServiceWorker) return 'unsupported';
  if (c.permission === 'denied') return 'denied';
  return null;
}

/** Whether a send error (`410 expired`, the device row's `error`) says the delivery service no longer knows the subscription. */
export function isGoneError(error: string | null): boolean {
  return error !== null && /^(404|410)\b/.test(error);
}

/** What to do when the sheet opens, the browser's subscription being the truth. `put`: the browser has one the server lacks;
 * `delete`: the server has one the browser lacks; `expired`: as `put`, but the server dropped it because the delivery service
 * answered 404 / 410 (iOS goes on returning such a subscription), so it is not put back (docs/design.md §97); `none`. */
export function reconcileAction(browserHasSubscription: boolean, serverSubscribed: boolean, serverError: string | null = null): 'none' | 'put' | 'delete' | 'expired' {
  if (browserHasSubscription === serverSubscribed) return 'none';
  if (!browserHasSubscription) return 'delete';
  return isGoneError(serverError) ? 'expired' : 'put';
}

/** The body for `PUT /api/remote/push` from a browser subscription (`toJSON()`); `null` when it has no keys (it cannot be used). */
export function subscriptionBody(json: { endpoint?: string; expirationTime?: number | null; keys?: Record<string, string> }): PushSubscriptionBody | null {
  const { endpoint, keys } = json;
  if (typeof endpoint !== 'string' || endpoint === '') return null;
  if (typeof keys?.p256dh !== 'string' || typeof keys.auth !== 'string') return null;
  return { endpoint, ...(json.expirationTime !== undefined ? { expirationTime: json.expirationTime } : {}), keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** Whether a failed `POST /api/remote/push/test` says the delivery service answered 404 / 410: the subscription is dead. */
export function isGoneTestError(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.code !== 'push_failed' || typeof error.data !== 'object' || error.data === null) return false;
  const { status } = error.data as { status?: unknown };
  return status === 404 || status === 410;
}

/** A short line for the sheet from a failed `POST /api/remote/push/test` (502 `{ error, code: "push_failed", status, body }`):
 * the status and the start of the delivery service's body. Any other failure is its message. */
export function testFailureText(error: unknown, t: T): string {
  if (error instanceof ApiError) {
    if (error.code === 'not_subscribed') return t('push.test.notSubscribed');
    if (error.code === 'push_failed' && typeof error.data === 'object' && error.data !== null) {
      const { status, body } = error.data as { status?: unknown; body?: unknown };
      const head = typeof body === 'string' ? body.trim().slice(0, 120) : '';
      if (typeof status === 'number') return head === '' ? t('push.test.failedStatus', { status }) : t('push.test.failedStatusBody', { status, body: head });
      return t('push.test.unreachable');
    }
    return t('push.test.failedMessage', { message: error.message });
  }
  return t('push.test.failedMessage', { message: error instanceof Error ? error.message : String(error) });
}

/** A device's "Notifications: …" in the Mac's device list (§97): on / off, or the error's leading status (`410 expired` gives `410`;
 * `error <text>` and anything else without a number gives `error`). `title` is the error's sentence with its time. */
export function devicePushLabel(push: DevicePush, t: T, now: Date = new Date()): { text: string; title: string | undefined } {
  if (push.error !== null) {
    const status = /^\d{3}\b/.exec(push.error)?.[0];
    const when = push.error_at === null ? '' : ` (${relativeTime(push.error_at, t, now)})`;
    return { text: t('push.device.error', { status: status ?? t('push.device.errorNoStatus') }), title: `${push.error}${when}` };
  }
  return { text: push.subscribed ? t('push.device.on') : t('push.device.off'), title: undefined };
}

/** The `?pr=<GitHub PR URL>` a notification opened the page with: the URL when it is a PR URL, `null` otherwise. */
export function parsePrParam(raw: string | null): string | null {
  if (raw === null) return null;
  return parsePrInput(raw).kind === 'url' ? raw.trim() : null;
}

/** Reads `pr` off the address, once at startup (`main.tsx`), and removes it, the way `captureSessionFromUrl` does for `session`
 * (docs/design.md §97 「押したとき」). The value is returned only when `enabled` (the phone's page); it is removed either way. */
export function capturePrFromUrl(enabled: boolean): string | null {
  const url = new URL(location.href);
  const raw = url.searchParams.get('pr');
  if (raw === null) return null;
  url.searchParams.delete('pr');
  history.replaceState(history.state, '', url.toString());
  return enabled ? parsePrParam(raw) : null;
}
