// The Review-only page (docs/design.md §107 「Review だけの表示」): `?only=review` on the page URL (what `serp session url --review-only`
// prints, which the Orca plugin opens in Orca's browser tab) hides every way into Develop in that tab. Read once, kept in `sessionStorage`
// (per tab, survives a reload) and taken off the visible URL, the same shape as `api/token.ts`'s `?token=`. The app is never Review-only.
//
// Lazy: the store restores itself from localStorage when its module loads, before `main.tsx`'s body runs, so the first `isReviewOnly()` (asked
// by `mergeAppState`) is what reads the URL. Without `window` / `location` (the node test environment) it is simply false.

import { getToken } from '../api/token';

const STORAGE_KEY = 'serpiff-review-only';
const SELECTION_KEY = 'serpiff-review-only-selection';

/** Fallback for when `sessionStorage` throws: kept for this page's life, not across a reload. */
let inMemory = false;
/** `null` until the first call has read the URL. */
let decided: boolean | null = null;

function read(): boolean {
  if (typeof window === 'undefined' || typeof location === 'undefined') return false;
  // The app's window never is (checked on the bridge alone: this can run before `main.tsx` has captured the token `isApp()` also asks for).
  if ('__TAURI_INTERNALS__' in window) return false;

  let only: string | null = null;
  try {
    const url = new URL(location.href);
    only = url.searchParams.get('only');
    if (only !== null) {
      url.searchParams.delete('only');
      history.replaceState(history.state, '', url.toString());
    }
  } catch {
    // No usable address: only what was remembered counts.
  }
  if (only === 'review') {
    inMemory = true;
    try {
      sessionStorage.setItem(STORAGE_KEY, '1');
    } catch {
      // The in-memory value above keeps this page working.
    }
  }
  try {
    if (sessionStorage.getItem(STORAGE_KEY) === '1') return true;
  } catch {
    // Fall through to the in-memory value.
  }
  return inMemory;
}

/** Whether this tab is the Review-only page. Decided at the first call; every later call answers the same. */
export function isReviewOnly(): boolean {
  decided ??= read();
  return decided;
}

/** Tests only: forgets what was decided and remembered in memory, so the next `isReviewOnly()` reads the URL and `sessionStorage` again (a test sets its own
 * `location` / `sessionStorage` after this). With `value`, the answer is that, and nothing is read. */
export function resetReviewOnlyForTest(value?: boolean): void {
  decided = value ?? null;
  inMemory = false;
}

// -- the session this tab has selected (docs/design.md §107 「選んでいるセッションはタブごとに覚える」) --------------------
// `selectedSessionId` is in the localStorage the tabs of one origin share: with a tab for each workspace, a reload would otherwise pick up another
// workspace's session. The Review-only tab keeps its own in `sessionStorage`, with the launch token it was chosen under (the server at the same port may be
// another serpiff with another database, whose ids mean other sessions: a different launch is not trusted).

/** The token of this launch. The store restores itself before `main.tsx` has captured `?token=` off the address, so a token still in the address is
 * the one that counts (a tab sent to a new address keeps the old one in its `sessionStorage` until then). */
export function launchToken(): string | null {
  try {
    const fromUrl = new URL(location.href).searchParams.get('token');
    if (fromUrl !== null) return fromUrl;
  } catch {
    // No usable address.
  }
  return getToken();
}

/** The session this Review-only tab had selected before a reload, or `null` (none, another launch, no `sessionStorage`). */
export function readTabSelection(): number | null {
  try {
    const raw = sessionStorage.getItem(SELECTION_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { token, id } = parsed as { token?: unknown; id?: unknown };
    if (token !== launchToken() || typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null;
    return id;
  } catch {
    return null;
  }
}

/** Remembers the selection for this tab (`null` forgets it). Nothing happens where `sessionStorage` throws. */
export function writeTabSelection(id: number | null): void {
  try {
    if (id === null) sessionStorage.removeItem(SELECTION_KEY);
    else sessionStorage.setItem(SELECTION_KEY, JSON.stringify({ token: launchToken(), id }));
  } catch {
    // Not remembered across a reload.
  }
}
