// The app (crates/app, docs/design.md §17 "起動トークン") points its
// window's first load at `http://127.0.0.1:<port>/?token=<hex>` — a random
// token generated per launch that every `/api/*` request must then carry
// (see `client.ts`'s header and `events.ts`'s query param). This module is
// the one place that reads that token off the URL, stashes it somewhere it
// survives the rest of the page's lifetime, and hands it back out.
//
// A plain `serpiffd serve` (no `--token`) never puts a `token` param on the
// URL at all, so `getToken()` returns `null` and nothing here ever does
// anything — today's CLI behavior is unchanged.

import { isRemoteMode } from '../lib/remoteAccess';

const STORAGE_KEY = 'serpiff-token';

/** Fallback for when `sessionStorage` throws (private browsing in some
 * browsers, storage disabled by enterprise policy, …) — keeps the token
 * usable for the rest of this page's lifetime even then, just not across a
 * reload (a plain in-memory value can't survive one either way). */
let inMemoryToken: string | null = null;

/**
 * Reads `token` from `location.search`, if present: saves it (to
 * `sessionStorage`, and always to the in-memory fallback too) and removes
 * it from the visible URL via `history.replaceState` — preserving any
 * OTHER query parameters and the hash — so it doesn't linger in the
 * address bar or browser history. A no-op if there's no `token` param.
 *
 * Call once, at startup (`main.tsx`), before anything reads `getToken()`.
 */
export function captureTokenFromUrl(): void {
  const url = new URL(location.href);
  const token = url.searchParams.get('token');
  if (token === null) return;

  inMemoryToken = token;
  try {
    sessionStorage.setItem(STORAGE_KEY, token);
  } catch {
    // Swallowed — `inMemoryToken` above already makes `getToken()` work
    // for the rest of this page's lifetime.
  }

  url.searchParams.delete('token');
  history.replaceState(history.state, '', url.toString());
}

/**
 * The captured token, or `null` if none was ever captured (a plain
 * `serpiffd serve`, or a page loaded before `captureTokenFromUrl` ran).
 * Prefers `sessionStorage` (survives a reload within the tab) and falls
 * back to the in-memory value `captureTokenFromUrl` also set, in case
 * storage access itself throws.
 */
export function getToken(): string | null {
  try {
    const stored = sessionStorage.getItem(STORAGE_KEY);
    if (stored !== null) return stored;
  } catch {
    // Fall through to the in-memory fallback below.
  }
  return inMemoryToken;
}

// -- the device token of remote access (docs/design.md §91 「認証」) ------------------------------------
// A phone has no startup token: it pairs once and keeps the device token the server gave it. Unlike the
// startup token (one `sessionStorage` per tab, new at every launch) it must survive closing the page, so it
// lives in `localStorage`. It is a separate value from `getToken()`: `getToken() !== null` is how the rest of
// the code tells "inside the serpiff app" (`lib/tauri.ts`), and a phone is not that.

const REMOTE_STORAGE_KEY = 'serpiff-remote-token';

let inMemoryRemoteToken: string | null = null;
const remoteListeners = new Set<() => void>();

function notifyRemoteToken(): void {
  for (const l of remoteListeners) l();
}

/** The device token, or `null` before pairing (or after the server answered 401 and it was dropped). */
export function getRemoteToken(): string | null {
  try {
    const stored = localStorage.getItem(REMOTE_STORAGE_KEY);
    if (stored !== null) return stored;
  } catch {
    // Storage blocked: the in-memory value below keeps this page working until it is reloaded.
  }
  return inMemoryRemoteToken;
}

export function setRemoteToken(token: string): void {
  inMemoryRemoteToken = token;
  try {
    localStorage.setItem(REMOTE_STORAGE_KEY, token);
  } catch {
    // See `getRemoteToken`.
  }
  notifyRemoteToken();
}

/** Forgets the device token (a 401: it was revoked on the Mac, or never was valid). */
export function clearRemoteToken(): void {
  inMemoryRemoteToken = null;
  try {
    localStorage.removeItem(REMOTE_STORAGE_KEY);
  } catch {
    // See `getRemoteToken`.
  }
  notifyRemoteToken();
}

/** `useSyncExternalStore`'s subscribe for {@link getRemoteToken}. */
export function subscribeRemoteToken(listener: () => void): () => void {
  remoteListeners.add(listener);
  return () => {
    remoteListeners.delete(listener);
  };
}

/** The token a request carries (header `X-Serpiff-Token`, or `?token=` for SSE and `<img>`): the device token on a phone
 * (remote mode), the startup token otherwise. `client.ts` and `events.ts` read this, not `getToken()`. */
export function getRequestToken(): string | null {
  return isRemoteMode() ? getRemoteToken() : getToken();
}
