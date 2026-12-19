// Service worker (docs/design.md §90). Built by `vite-plugin-pwa.ts`, which puts
// `offlineDecision.ts` in place of the marker below, and a hash of this file and the offline page in the cache name, so the
// worker changes only when one of them does.
// It keeps no app shell: only the page shown when serpiffd cannot be reached.
const CACHE = 'serpiff-offline-__OFFLINE_HASH__';
const OFFLINE_URL = '/offline.html';

// __DECISION__

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE).then((cache) => cache.add(new Request(OFFLINE_URL, { cache: 'reload' }))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  const { pathname } = new URL(event.request.url);
  event.respondWith(
    fetch(event.request).then(
      (response) => {
        // A fault in the decision must not keep the page from opening: the network's answer goes through.
        try {
          return decideAnswer(event.request.mode, pathname, response.status) === 'offline' ? offline() : response;
        } catch {
          return response;
        }
      },
      () => offline(),
    ),
  );
});

async function offline() {
  const cached = await caches.match(OFFLINE_URL, { cacheName: CACHE });
  return cached ?? Response.error();
}

// Web Push (docs/design.md §97). iOS wants every push shown as a notification (a subscription that does not is dropped), so one
// is shown even while the app is open. The payload is `{ title, body, url, tag }`; one that cannot be read still shows "serpiff".
self.addEventListener('push', (event) => {
  let payload = {};
  try {
    const parsed = event.data ? event.data.json() : {};
    if (parsed !== null && typeof parsed === 'object') payload = parsed;
  } catch {
    // An unreadable body: the plain notification below.
  }
  const str = (value) => (typeof value === 'string' && value !== '' ? value : undefined);
  const title = str(payload.title) ?? 'serpiff';
  const options = { icon: '/pwa-192.png', data: { url: str(payload.url) ?? '/' } };
  if (str(payload.body) !== undefined) options.body = payload.body;
  if (str(payload.tag) !== undefined) options.tag = payload.tag;
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Only a page of this origin is opened: a `url` that points elsewhere opens the app's own start page.
  const origin = self.location.origin;
  let target = new URL('/', origin);
  try {
    const wanted = new URL(event.notification.data?.url ?? '/', origin);
    if (wanted.origin === origin) target = wanted;
  } catch {
    // An unreadable url: the start page.
  }
  const url = target.href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const mine = windows.filter((client) => new URL(client.url).origin === origin);
      // The window the reader is looking at first.
      const win = mine.find((client) => client.focused) ?? mine[0];
      if (win && typeof win.navigate === 'function') {
        try {
          const navigated = await win.navigate(url);
          // `navigate` answers null for a window it is not allowed to take over: a new one is opened then.
          if (navigated) {
            await navigated.focus();
            return;
          }
        } catch {
          // A window that cannot be navigated or focused: open a new one.
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});
