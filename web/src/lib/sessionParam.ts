// `?session=<id>` on the page URL selects that session at startup — what
// `serp session add --open` / `serp session open` land on (docs/design.md
// §30 "`--open`"): `serpiffd serve`'s browser tab is opened on it. (The app does not
// navigate to it any more: it switches in place on `serpiff:open`, `OpenBridge`,
// §7.) Read once, then removed from the visible URL the same way `api/token.ts`
// removes `?token=`. `&mode=develop` (`serp worktree open` under `serpiffd serve`, docs/design.md
// §62) opens it in the Develop mode instead; `&chat=<id>` (§98) opens that chat of it.

import { isReviewOnly } from './reviewOnly';

/** What `captureSessionFromUrl` found: the session and the mode to open it in. */
export interface RequestedSession {
  id: number;
  mode: 'review' | 'develop';
  /** `chat=<id>` next to `mode=develop` (docs/design.md §98): the Develop chat to open. `null` without it, with a malformed one, or in the review mode. */
  chatId: number | null;
}

/**
 * Reads `session` from `location.search`, if present: removes it from the
 * visible URL via `history.replaceState` (other query parameters and the
 * hash stay) and returns the id with the mode. `mode=develop` (docs/design.md §62) asks for the
 * Develop mode; any other value is `review`. `chat` (a positive integer) only means something with `mode=develop`. `mode` and `chat` only mean something next to a valid
 * `session`: they are removed from the URL whenever it is present, but ignored without one. Returns
 * `null` when `session` is absent or not a positive integer (a malformed value is still removed).
 *
 * Call once, at startup (`main.tsx`). An id with no such session is the
 * caller's to handle like any other stale selection (`App`'s
 * `StaleSessionGuard`).
 */
export function captureSessionFromUrl(): RequestedSession | null {
  const url = new URL(location.href);
  const raw = url.searchParams.get('session');
  const rawMode = url.searchParams.get('mode');
  const rawChat = url.searchParams.get('chat');
  if (raw === null && rawMode === null && rawChat === null) return null;

  url.searchParams.delete('session');
  url.searchParams.delete('mode');
  url.searchParams.delete('chat');
  history.replaceState(history.state, '', url.toString());

  if (raw === null || !/^[1-9][0-9]{0,14}$/.test(raw)) return null;
  // The Review-only page (docs/design.md §107) has no Develop: `mode=develop` (and with it `chat=`) is ignored and the session takes the Review entrance
  // (which says so when it is a Develop branch session).
  const mode = rawMode === 'develop' && !isReviewOnly() ? 'develop' : 'review';
  const chatId = mode === 'develop' && rawChat !== null && /^[1-9][0-9]{0,14}$/.test(rawChat) ? Number(rawChat) : null;
  return { id: Number(raw), mode, chatId };
}
