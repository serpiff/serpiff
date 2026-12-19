import { useSyncExternalStore } from 'react';

import { useAppStore } from '../store';
import type { Theme } from './highlighter';

export type { Theme };

/** The three choices behind the gear button's popover (docs/design.md §7
 * "テーマ"): 'system' follows the OS/webview's own
 * `prefers-color-scheme`; 'light'/'dark' pin the app to one regardless of
 * it. Stored as `store.ts`'s `themePreference` — see that field's own doc
 * for why the persisted DEFAULT is 'system'. */
export type ThemePreference = 'system' | 'light' | 'dark';

/**
 * One shared `MediaQueryList`, created once at module load — not per
 * `useTheme()` caller (review fix c8, 2026-09-22: an earlier version of
 * this hook called `window.matchMedia(...)` inside every component's own
 * `useState`/`useEffect`, so N mounted `useTheme()` callers — e.g. several
 * `ThreadCard`s at once, M4 "Markdown" k1 — meant N separate
 * `MediaQueryList` objects all watching the same media query). `null`
 * outside a browser environment (SSR/test — this app has no SSR path, but
 * `matchMedia` itself doesn't exist there either).
 */
const darkModeQuery = typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)') : null;

/** `useSyncExternalStore`'s `subscribe` for the OS/webview's OWN scheme —
 * registers `onChange` on the ONE shared `darkModeQuery` above (cheap:
 * attaching a listener to an existing `MediaQueryList` is not the same
 * cost as creating a new one) and returns its own cleanup. A no-op
 * subscription when `darkModeQuery` is `null`. Exported (not just used
 * internally by `useOsTheme` below) so `lib/applyTheme.ts` can piggyback a
 * SECOND listener on this same `MediaQueryList` — for the resolved theme
 * to track a live OS change while `themePreference` is 'system' — rather
 * than calling `window.matchMedia` a second time itself; see that
 * module's own doc. */
export function subscribeOsTheme(onChange: () => void): () => void {
  if (!darkModeQuery) return () => {};
  darkModeQuery.addEventListener('change', onChange);
  return () => darkModeQuery.removeEventListener('change', onChange);
}

function getOsSnapshot(): Theme {
  return darkModeQuery?.matches ? 'dark' : 'light';
}

/** This app has no SSR path — `useSyncExternalStore` still requires a
 * server snapshot function, so this is a fixed default rather than
 * genuinely reachable. */
function getServerSnapshot(): Theme {
  return 'light';
}

/** A plain (non-hook, synchronous) read of the OS/webview's own current
 * `prefers-color-scheme` — for `resolveTheme`'s default below and for
 * `lib/applyTheme.ts`, which runs once at module load, before React (and
 * therefore before any hook) exists at all. */
export function getOsTheme(): Theme {
  return getOsSnapshot();
}

/** The OS/webview's own theme, tracked live — everything this hook did
 * before the settings popover added an in-app choice on top of it. Not exported: every
 * caller that used to reach for the OS theme directly now wants the
 * RESOLVED theme instead (`useTheme` below), which is this plus
 * `themePreference` folded in. */
function useOsTheme(): Theme {
  return useSyncExternalStore(subscribeOsTheme, getOsSnapshot, getServerSnapshot);
}

/**
 * Resolves a `ThemePreference` to the actual `Theme` to render: 'system'
 * defers to `osTheme` (by default a fresh synchronous read via
 * `getOsTheme()`, for a caller outside React — `useTheme` below passes its
 * own live-tracked value instead so it doesn't read `matchMedia` twice);
 * 'light'/'dark' are already resolved and ignore `osTheme` entirely.
 * Exported as a plain function, not a hook, specifically for
 * `lib/applyTheme.ts` and `lib/themedSvg.ts`, neither of which can call a
 * hook (the former runs before the first render; the latter needs the
 * value inside a plain cache function, not just its own hook). Also the
 * natural place to unit-test the three-way resolution without touching
 * React at all — see `lib/theme.test.ts`.
 */
export function resolveTheme(preference: ThemePreference, osTheme: Theme = getOsTheme()): Theme {
  return preference === 'system' ? osTheme : preference;
}

/**
 * The app's current, RESOLVED light/dark theme — 'system' tracks
 * `prefers-color-scheme` live (via the shared `darkModeQuery` above,
 * same one-`MediaQueryList`-for-everyone reasoning as before this hook
 * resolved a preference at all); pinned to 'light'/'dark' regardless of
 * the OS once the gear button's popover (`components/SettingsPopover/`)
 * sets `themePreference` away from 'system' (docs/design.md §7 "テーマ" —
 * this app now DOES have an in-app toggle, unlike what this doc comment
 * used to say). `useSyncExternalStore` (review fix c8) rather
 * than a plain `useState`/`useEffect` pair for the OS half: every
 * `useTheme()` caller reads the SAME external store (`darkModeQuery`),
 * rather than each maintaining its own redundant copy of the same
 * boolean.
 *
 * Most CSS should reach for `:root[data-theme="dark"]` (`index.css`,
 * kept in sync with this by `lib/applyTheme.ts`) rather than this hook —
 * this exists for the handful of places that need the resolved value in
 * JS itself: the syntax highlighter's theme (`SplitDiff`/`Markdown`, the
 * original reason this hook existed) and `lib/themedSvg.ts`'s
 * `useThemedSvgSrc`.
 */
export function useTheme(): Theme {
  const osTheme = useOsTheme();
  const preference = useAppStore((s) => s.themePreference);
  return resolveTheme(preference, osTheme);
}
