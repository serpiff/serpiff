// Platform detection for the peek-open modifier key (docs/design.md §10:
// "Ctrl / Cmd + クリック"). One place, checked once,
// rather than re-deriving it at every click-handler call site.

/** Best-effort "is this macOS (or iOS/iPadOS)" — prefers the modern
 * `navigator.userAgentData.platform` (Chromium), falls back to the
 * long-deprecated but still-populated `navigator.platform`/`userAgent`
 * everywhere else. Computed once at module load: the platform obviously
 * never changes mid-session, so there's no reason to re-check it per
 * click. `false` (never mac) when `navigator` doesn't exist at all (SSR/
 * test environments without `jsdom`'s own `navigator` stub) — this app
 * has no SSR path, so that's purely a defensive fallback. */
function detectMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  const uaData = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  if (uaData?.platform) return /mac/i.test(uaData.platform);
  return /Mac|iPod|iPhone|iPad/.test(navigator.platform ?? navigator.userAgent ?? '');
}

export const isMac = detectMac();

/** The modifier key's name as the user sees it in a hint: `⌘` on macOS, `Ctrl` elsewhere (`{key}+Enter`, `{key}+Click`). */
export const modKeyName = isMac ? '⌘' : 'Ctrl';

/**
 * Whether a click/mouse event's modifier matches this platform's own
 * "open a peek" convention: Cmd (`metaKey`) on macOS, Ctrl (`ctrlKey`)
 * everywhere else. Plain `e.ctrlKey || e.metaKey` (an earlier version of
 * this check) is wrong on macOS specifically: Ctrl+click there is the
 * native "open context menu" gesture, so treating it as a peek trigger
 * fires BOTH — the OS context menu opens on top of a peek that also just
 * expanded underneath it. `e.metaKey` alone is accepted on every
 * platform (not just non-mac) — holding the Windows/Super key for this
 * is harmless and not worth special-casing away.
 */
export function isPeekModifier(e: { ctrlKey: boolean; metaKey: boolean }): boolean {
  return e.metaKey || (e.ctrlKey && !isMac);
}

/**
 * Whether the click is the "usages of this identifier" gesture: Option (Alt) alone — without the
 * peek modifier (Cmd+Option is the implementation peek, `isImplementationModifier`), without Shift,
 * and on macOS without Ctrl (Ctrl+click there is the context menu; docs/design.md §12
 * 「Option+クリックで根を指定する」).
 */
export function isUsagesModifier(e: { ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
  return e.altKey && !e.shiftKey && !isPeekModifier(e) && !(isMac && e.ctrlKey);
}

/**
 * Whether the click is the "go to implementation" gesture: the peek modifier plus Option (Alt)
 * — Cmd+Option on macOS, Ctrl+Alt elsewhere (docs/design.md §10 「実装へのピークとジャンプ」;
 * JetBrains' Go to Implementation is Cmd+Option+click too). Shift on top still means "jump".
 */
export function isImplementationModifier(e: { ctrlKey: boolean; metaKey: boolean; altKey: boolean }): boolean {
  return isPeekModifier(e) && e.altKey;
}
