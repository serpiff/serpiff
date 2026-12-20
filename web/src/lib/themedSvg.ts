// The logo SVGs under `web/public/` (`favicon.svg`, `all-viewed.svg`,
// `sleeping.svg`, `sonar.svg`, `reactions/*.svg`) are loaded as plain
// `<img src>` (docs/logo/generator's own doc: this is deliberate, not an
// oversight — an `<object>`/inline `<svg>` would let CSS variables reach
// in, but this app wants the SVG's own SMIL animations, which need a real
// `<img>`). Each one carries its own `@media (prefers-color-scheme: dark)`
// rule with the app's exact colours baked in, so left alone it would read
// the OS/webview's scheme through its OWN `matchMedia` — a second read of
// the same setting the page itself already resolves for `<html
// data-theme>` (`lib/applyTheme.ts`), and the two could disagree in
// practice (#155, macOS). This module rewrites a fetched SVG's own media
// query so it always resolves to the page's own RESOLVED theme
// (`lib/theme.ts`'s `useTheme()`) instead, for every `themePreference`
// including 'system' — one source of truth for both.
//
// `<link rel="icon">` in `index.html` is deliberately NOT touched by any of
// this — the browser/OS tab chrome follows the OS's own scheme, which is
// correct there regardless of what the page itself resolves to.

import { useEffect, useState } from 'react';

import type { Theme } from './theme';
import { useTheme } from './theme';

/** Every themed SVG this app ships — kept in one list so `prefetchThemedSvgs`
 * (called once by `lib/applyTheme.ts` at module load) can warm both themes
 * for all of them together, rather than each `useThemedSvgSrc` caller only
 * ever fetching its own (whichever theme is resolved at the time) on first
 * mount — see that function's own doc for why the timing matters for
 * `PartySnake` specifically. */
export const THEMED_SVG_PATHS = [
  '/favicon.svg',
  '/all-viewed.svg',
  '/sleeping.svg',
  '/sonar.svg',
  '/reactions/approve-confetti.svg',
  '/reactions/change-request.svg',
  '/reactions/comment.svg',
  '/reactions/approve-confetti-still.svg',
  '/reactions/change-request-still.svg',
  '/reactions/comment-still.svg',
] as const;

const DARK_MEDIA_QUERY = /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/g;

/**
 * Pure string transform (unit-tested directly — `lib/themedSvg.test.ts` —
 * with no fetch/DOM involved): rewrites every `@media (prefers-color-scheme:
 * dark)` in `svgText` so it always matches (`@media all`, for `theme ===
 * 'dark'`) or never does (`@media not all`, for `'light'`), pinning the
 * SVG's own dark-mode rule to `theme` regardless of what the OS/webview
 * itself currently prefers. A no-op — returns `svgText` completely
 * unchanged — for an SVG with no such rule at all; every SVG in
 * `THEMED_SVG_PATHS` today has one, but this stays safe for one that
 * doesn't (or a future one that's theme-independent).
 */
export function rewriteSvgTheme(svgText: string, theme: Theme): string {
  const replacement = theme === 'dark' ? '@media all' : '@media not all';
  return svgText.replace(DARK_MEDIA_QUERY, replacement);
}

function cacheKey(src: string, theme: Theme): string {
  return `${theme}\u0000${src}`;
}

/** `cacheKey` -> object URL. Module-level and NEVER revoked
 * (`URL.revokeObjectURL` is deliberately never called anywhere in this
 * file): the whole set of entries is tiny (`THEMED_SVG_PATHS.length` × 2
 * themes at most — a handful of small SVGs), so what it costs to keep
 * them all alive for the tab's lifetime is negligible next to the
 * alternative of revoking one out from under an `<img>` that's still
 * displaying it (e.g. `PartySnake`'s SMIL mid-play) the moment a THIRD
 * theme change lands. */
const objectUrlCache = new Map<string, string>();
/** In-flight fetch+rewrite promises, keyed the same as `objectUrlCache` —
 * so two `useThemedSvgSrc` callers (or a prefetch racing a mount) asking
 * for the same `(src, theme)` at once share one `fetch` instead of two. */
const inflight = new Map<string, Promise<string>>();

function loadThemedSvg(src: string, theme: Theme): Promise<string> {
  const key = cacheKey(src, theme);
  const cached = objectUrlCache.get(key);
  if (cached) return Promise.resolve(cached);
  const existing = inflight.get(key);
  if (existing) return existing;

  const promise = (async () => {
    let url: string;
    try {
      const response = await fetch(src);
      if (!response.ok) throw new Error(`${src}: HTTP ${response.status}`);
      const rewritten = rewriteSvgTheme(await response.text(), theme);
      url = URL.createObjectURL(new Blob([rewritten], { type: 'image/svg+xml' }));
    } catch {
      // Fall back to the original file (colours following the OS rather
      // than the app) instead of leaving every caller's `<img>` hidden
      // forever; cached like a success so it isn't refetched on each mount.
      url = src;
    }
    objectUrlCache.set(key, url);
    inflight.delete(key);
    return url;
  })();
  inflight.set(key, promise);
  return promise;
}

/**
 * Warms every SVG in `THEMED_SVG_PATHS` for BOTH themes — called once by
 * `lib/applyTheme.ts` at module load, rather than leaving each one to be
 * fetched lazily the first time its own `useThemedSvgSrc` caller asks for
 * that theme. That laziness would be fine for `favicon.svg`/
 * `all-viewed.svg`/`sleeping.svg`/`sonar.svg` (all mounted well before a
 * reader could notice a brief hidden state), but `PartySnake`'s
 * `reactions/*.svg` mounts the INSTANT a review is submitted and plays a
 * one-shot SMIL animation with no second chance — a fetch still in flight
 * at that moment would mean either showing the wrong-themed original for a
 * frame or swapping `src` mid-loop, both visible. Warming both themes up
 * front, not just whichever one is resolved at load, means the OS
 * flipping under 'system' (or the reader flipping the setting itself)
 * never leaves that fetch to run for the first time right as a
 * `PartySnake` mounts — and since the cache is never discarded (see
 * `objectUrlCache` above), calling this once at startup is enough for the
 * rest of the session.
 */
export function prefetchThemedSvgs(): void {
  for (const path of THEMED_SVG_PATHS) {
    void loadThemedSvg(path, 'light');
    void loadThemedSvg(path, 'dark');
  }
}

/**
 * The `<img src>` to use for a themed SVG (see this module's own doc) that
 * always follows the RESOLVED theme (`lib/theme.ts`'s `useTheme()`), the
 * same value `<html data-theme>` is set to — never the OS's scheme
 * directly, 'system' included. Returns the
 * rewritten, cached object URL for the CURRENT theme once it's ready, or
 * `null` while it isn't (a cache miss still in flight). Every call site
 * MUST treat `null` as "don't show `src` either" (e.g. `visibility:
 * hidden`, keeping the element's box for layout) — showing the original
 * while waiting is exactly the wrong-coloured flash this hook exists to
 * avoid. In practice this is only ever momentarily true right after the
 * resolved theme itself changes; on ordinary mount it's already warm,
 * thanks to `prefetchThemedSvgs` above.
 *
 * Reads the module-level cache directly on every render (a `Map.get` is
 * cheap) rather than holding a copy in `useState`, so there is exactly one
 * source of truth for "is the rewritten URL ready" — the effect below only
 * ever exists to trigger a re-render once a fetch this render already
 * found missing resolves.
 *
 * `themeOverride` pins the theme instead of following the resolved one, for a mark drawn on a
 * surface whose colour does not change with it (`LoadingOverlay`'s dark scrim always wants the
 * dark variant).
 */
export function useThemedSvgSrc(src: string, themeOverride?: Theme): string | null {
  const resolved = useTheme();
  // `themeOverride`: a mark drawn on a surface of its own colour (`LoadingOverlay`'s dark scrim).
  const theme = themeOverride ?? resolved;
  const [, bumpTick] = useState(0);
  const cached = objectUrlCache.get(cacheKey(src, theme)) ?? null;

  useEffect(() => {
    if (cached) return; // Nothing to wait for.
    let cancelled = false;
    void loadThemedSvg(src, theme).then(() => {
      if (!cancelled) bumpTick((n) => n + 1); // Re-render so the `objectUrlCache.get` above now hits.
    });
    return () => {
      cancelled = true;
    };
  }, [src, theme, cached]);

  return cached;
}
