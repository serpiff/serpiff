// How `Markdown.tsx` follows a link a viewer clicks inside rendered
// Markdown (a thread comment's body, a hover's doc — M4 "Markdown" k1,
// docs/design.md §19 "Markdown" and §17 "外部リンク"). Split out as a pure
// function (no DOM reads of its own — `href`/`isApp` are already decided by
// the caller, and the two DOM calls it makes are injectable) so the
// decision itself is unit-testable without a browser.

/** What [`openExternal`] actually did — returned so a caller/test can
 * assert on it without re-deriving it from `isApp`. */
export type ExternalLinkOutcome = 'app-navigation' | 'new-tab';

/** The two DOM calls [`openExternal`] can make, injectable so tests can
 * observe them without a real `window`/`location`. */
export interface ExternalLinkDeps {
  /** Navigates THIS window/webview to `href` — inside the Tauri app, the
   * window's own `on_navigation` (docs/design.md §17 "外部リンク") refuses
   * any cross-origin navigation and opens the system browser instead,
   * which is the whole reason this path works there: the app never
   * actually leaves its own window. */
  assign: (href: string) => void;
  /** Opens `href` in a new browser tab — the plain-browser (not-Tauri)
   * fallback, since there's no `on_navigation` to intercept anything. */
  openTab: (href: string) => void;
}

const defaultDeps: ExternalLinkDeps = {
  assign: (href) => {
    location.assign(href);
  },
  openTab: (href) => {
    window.open(href, '_blank', 'noopener,noreferrer');
  },
};

/**
 * Follows an external (http/https) `href` clicked inside rendered
 * Markdown. `isApp` is the caller's own "are we running inside the Tauri
 * app" signal — `getToken() !== null` (`api/token.ts`): a token is only
 * ever captured from the app's own launch URL, so its presence doubles as
 * the app-mode signal (docs/design.md §17 "外部リンク").
 *
 * - Inside the app (`isApp`): `deps.assign(href)` — same-window navigation,
 *   which the app's `on_navigation` redirects to the system browser and
 *   refuses inside the window itself (see [`ExternalLinkDeps.assign`]'s
 *   doc). `window.open` would ALSO work there in principle, but would pop
 *   a second (blank, immediately-closed-by-the-refused-navigation) Tauri
 *   window first — `assign` avoids that entirely.
 * - In a plain browser (not `isApp`): `deps.openTab(href)` — there is no
 *   `on_navigation` to catch a same-window navigation there, so leaving the
 *   app's own tab would just navigate it away.
 */
export function openExternal(
  href: string,
  isApp: boolean,
  deps: ExternalLinkDeps = defaultDeps,
): ExternalLinkOutcome {
  if (isApp) {
    deps.assign(href);
    return 'app-navigation';
  }
  deps.openTab(href);
  return 'new-tab';
}
