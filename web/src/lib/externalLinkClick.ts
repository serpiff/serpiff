// The click-handling half of "follow an external link" (docs/design.md
// §17 "外部リンク"). `lib/externalLink.ts`'s `openExternal` is the actual
// app/browser navigation; this is what decides WHEN to call it and with
// what — shared by `Markdown.tsx`'s delegated link handler (a rendered
// Markdown link, arbitrary `href`) and any `<a>` this app renders itself
// (the PR-link icon, `SessionList.tsx` — M4 "PR へのリンク", #72), so
// neither re-derives the app-mode signal or the same-origin guard on its
// own.

import { getToken } from '../api/token';
import { openExternal } from './externalLink';

/**
 * Follows an external (http/https) `href` the same way everywhere in this
 * app: same-origin is inert (nothing here has an in-app route for it to
 * point at — see `Markdown.tsx`'s own `followLinkClick` doc for the fuller
 * rationale, review fix c2), otherwise `openExternal` with
 * `getToken() !== null` as the "are we running inside the Tauri app"
 * signal (`api/token.ts`, docs/design.md §17).
 */
export function followExternalLink(href: string) {
  let url: URL;
  try {
    url = new URL(href, window.location.href);
  } catch {
    return; // An unparsable href — nothing sensible to do with it.
  }
  if (url.origin === window.location.origin) return;
  openExternal(url.href, getToken() !== null);
}

/**
 * Click/middle-click handlers for a real `<a href>` this app renders
 * itself (not delegated over arbitrary rendered HTML the way
 * `Markdown.tsx`'s are) — same button guards Markdown's own
 * `handleClick`/`handleAuxClick` use (`button === 0` for `onClick`,
 * `=== 1` for `onAuxClick`; either already-handled event is left alone),
 * then `preventDefault` + `followExternalLink` so the app/browser split
 * above runs instead of the browser's own default same-window navigation.
 */
export function externalLinkClickHandlers(href: string) {
  return {
    onClick(e: React.MouseEvent) {
      if (e.defaultPrevented || e.button !== 0) return;
      e.preventDefault();
      followExternalLink(href);
    },
    onAuxClick(e: React.MouseEvent) {
      if (e.defaultPrevented || e.button !== 1) return;
      e.preventDefault();
      followExternalLink(href);
    },
  };
}
