import type { DeclRef } from '../api/types';
import type { T } from '../i18n';
import { isMac } from './platform';

/**
 * The muted "how to open it" hint shown next to the location line — only
 * when peeking THAT location is actually possible: `target` resolved AND
 * `target.in_repo` (an "External" location — `HoverTooltip.tsx`'s `targetLocationText` — has nowhere for a peek
 * to open) — 2026-09-19, from the first real-app look at a hover: nothing
 * told the reader Ctrl/Cmd+click was even a thing. Platform-specific per
 * `lib/platform.ts`'s own `isMac` — the same modifier `isPeekModifier`
 * there actually checks for, so this never advertises a key combination
 * that wouldn't actually open the peek.
 *
 * The hint also says that Option (Alt) alone asks for the identifier's usages (the Usages root,
 * §12). That click works on any identifier, so it is not tied to this hint's condition: an
 * identifier with `in_repo: false` shows no hint but still takes the Option+click.
 *
 * The hint also says that adding Option (Alt) asks for implementations
 * (`isImplementationModifier`, docs/design.md §10 「実装へのピークとジャンプ」). Whether there
 * are any is not known here (no extra request per hover), so it is always said when a peek is.
 */
export function peekHintText(target: DeclRef | null, t: T, mac: boolean = isMac): string | null {
  if (target === null || !target.in_repo) return null;
  return t('diff.hover.peekHint', { key: mac ? '⌘' : 'Ctrl', alt: mac ? '⌥' : 'Alt' });
}
