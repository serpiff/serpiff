// The zoom-in keys the Windows menu's accelerator cannot match (docs/design.md §57 「操作」, §109). Windows matches an accelerator against
// the virtual key, so `Zoom In`'s `Ctrl+=` is the `=` key of a US keyboard only (on a JIS keyboard it is `Ctrl+;`), and `Ctrl++`
// (with Shift) matches nothing. The page sees those keys instead: `+` (Ctrl+Shift+= on a US keyboard, Ctrl+Shift+; on a JIS one) and `=`
// (the JIS `Shift+-`, which is where the menu's label puts it). Inside the app on Windows / Linux only: macOS has its own key handling
// (`zoom_key.rs`), and a browser's own zoom keys are the browser's.

import { isApp } from './tauri';
import { isMac } from './platform';
import { isInputBlocked } from './inputBlock';

/**
 * Whether the key event is a zoom-in key for the page to hand over: Ctrl with `+` or `=`, and no Alt or Meta. Not the `=` key itself
 * without Shift (`code` `Equal`): that is the virtual key the menu's `Ctrl+=` accelerator matches, so handing it over too would zoom twice.
 */
export function isZoomInKey(e: {
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}): boolean {
  if (!e.ctrlKey || e.altKey || e.metaKey) return false;
  if (e.code === 'Equal' && !e.shiftKey) return false;
  return e.key === '+' || e.key === '=';
}

/** Starts listening; returns the cleanup. Does nothing outside the app and on macOS. */
export function startZoomKeys(): () => void {
  if (!isApp() || isMac) return () => {};
  const onKeyDown = (e: KeyboardEvent) => {
    // The loading overlay covers the window (§7): no key reaches the page under it.
    if (e.defaultPrevented || !isZoomInKey(e) || isInputBlocked()) return;
    e.preventDefault();
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('zoom_in'))
      .catch((err: unknown) => console.error('zooming in failed', err));
  };
  window.addEventListener('keydown', onKeyDown);
  return () => window.removeEventListener('keydown', onKeyDown);
}
