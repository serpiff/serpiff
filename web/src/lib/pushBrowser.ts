// The browser's side of Web Push (docs/design.md §97), behind a small interface so the sheet can be tested and shown in Storybook
// without a service worker.

import { isIosTab } from './pwa';
import type { PushCapabilities } from './webPush';
import { urlBase64ToUint8Array } from './webPush';

export interface BrowserSubscription {
  toJSON(): { endpoint?: string; expirationTime?: number | null; keys?: Record<string, string> };
  unsubscribe(): Promise<boolean>;
}

export interface PushBrowser {
  capabilities(): PushCapabilities;
  getSubscription(): Promise<BrowserSubscription | null>;
  /** `vapidPublicKey` is the server's base64url key. */
  subscribe(vapidPublicKey: string): Promise<BrowserSubscription>;
  requestPermission(): Promise<NotificationPermission>;
}

/** How long to wait for the service worker to be ready: there is none in the dev server, where `ready` would never settle. */
const READY_TIMEOUT_MS = 5000;

async function registration(): Promise<ServiceWorkerRegistration> {
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the service worker is not ready')), READY_TIMEOUT_MS));
  return Promise.race([navigator.serviceWorker.ready, timeout]);
}

export const realPushBrowser: PushBrowser = {
  capabilities: () => ({
    hasPushManager: 'PushManager' in window,
    hasNotification: 'Notification' in window,
    hasServiceWorker: 'serviceWorker' in navigator,
    iosTab: isIosTab(),
    permission: 'Notification' in window ? Notification.permission : undefined,
  }),
  getSubscription: async () => (await registration()).pushManager.getSubscription(),
  subscribe: async (vapidPublicKey) =>
    (await registration()).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) }),
  requestPermission: () => Notification.requestPermission(),
};
