// Applies the resolved theme to `<html data-theme>` (docs/design.md §7
// "テーマ") — the whole mechanism `index.css`'s `:root[data-theme="dark"]`
// block, and every themed SVG `<img>` (`useThemedSvgSrc`), ultimately reads
// off of. Imported once, purely for this module's side effect, at the very
// top of `main.tsx` — before `captureTokenFromUrl()`, before
// `createRoot(...).render(...)`, before anything else runs.
//
// That ordering is load-bearing, not stylistic: zustand's `persist`
// middleware hydrates a `localStorage`-backed store SYNCHRONOUSLY at
// store-creation time (`localStorage`, unlike e.g. IndexedDB, has no async
// API to wait on), so `useAppStore.getState().themePreference` already
// reflects whatever the reader chose last session by the time THIS
// module's own top-level code below runs. Setting `data-theme` here, before
// React has rendered a single node, is what avoids a flash of the wrong
// theme on load — waiting for a `useEffect` inside some React component
// would only run AFTER the first paint, which is exactly the flash this is
// for.
import { useAppStore } from '../store';
import { getOsTheme, resolveTheme, subscribeOsTheme } from './theme';
import { prefetchThemedSvgs } from './themedSvg';

function apply(): void {
  const preference = useAppStore.getState().themePreference;
  const theme = resolveTheme(preference, getOsTheme());
  document.documentElement.dataset.theme = theme;
  syncThemeColor(theme);
}

// Docs/design.md §90 "manifest": `index.html` has two `<meta name="theme-color">` keyed by the OS scheme (`--bg` of each theme).
// While the reader pins the other theme, the browser's bar would not match the page, so the shown theme is written to every
// one of them (a `media` that does not match is ignored by the browser, so both carry the same value).
const THEME_COLORS = { light: '#ffffff', dark: '#0d1117' } as const;
function syncThemeColor(theme: 'light' | 'dark'): void {
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.content = THEME_COLORS[theme];
  }
}

// Issues #489 / #493 (docs/design.md §2 "色覚への配慮"): `data-diff-palette`
// is "pd" or "tritan" for those palettes, absent for Default — `index.css`
// swaps the `--diff-*` variables off of it. Synchronous at load for the same
// no-flash reason.
function applyDiffPalette(): void {
  const palette = useAppStore.getState().diffPalette;
  if (palette === 'pd' || palette === 'tritan') document.documentElement.dataset.diffPalette = palette;
  else delete document.documentElement.dataset.diffPalette;
}

apply();
applyDiffPalette();

// Warms the themed-SVG cache for both themes, once — see
// `prefetchThemedSvgs`'s own doc for why it can't wait for first mount.
prefetchThemedSvgs();

// Re-applies whenever `themePreference` itself changes — the settings
// popover's radio group (`components/SettingsPopover/`) calling
// `setThemePreference`.
useAppStore.subscribe((state, previous) => {
  if (state.themePreference !== previous.themePreference) apply();
  if (state.diffPalette !== previous.diffPalette) applyDiffPalette();
});

// ...and whenever the OS/webview's own scheme changes WHILE the
// preference is 'system' — piggybacked on `theme.ts`'s already-shared
// `MediaQueryList` (`subscribeOsTheme`) rather than a second
// `window.matchMedia` call of this module's own. `apply()` re-reads
// `themePreference` fresh every time, so a change while pinned to
// 'light'/'dark' is a harmless (if slightly wasteful) no-op re-application.
subscribeOsTheme(apply);
