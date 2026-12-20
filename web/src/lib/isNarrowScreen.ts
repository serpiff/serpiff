// Whether the narrow-screen layout is shown (docs/design.md §92): a browser (never the app, whose zoom takes the CSS width under 800px, §57)
// whose window is narrower than `NARROW_MAX_WIDTH`. Shared by the store's `selectIsNarrow` and the capability table, which must not import the store.

import { isNarrowWidth } from './sidebarLayout';
import { isReviewOnly } from './reviewOnly';
import { isApp } from './tauri';

export function isNarrowScreen(windowWidth: number): boolean {
  return isNarrowWidth(windowWidth) && !isApp();
}

/** The narrow screen used with a mouse: the Review-only page (docs/design.md §107 「狭い幅でもマウスの操作のまま」) is narrow next to a terminal in
 * a desktop browser (Orca's split), not a phone. Where the pointer can hover, its "+" and its line-number selection are the desktop's (drag,
 * Shift+click; no selection bar). The layout stays the narrow one. */
export function narrowUsesMouse(): boolean {
  if (!isReviewOnly()) return false;
  try {
    // One query for the page: the store's selectors ask on every change.
    hoverQuery ??= typeof matchMedia === 'function' ? matchMedia('(hover: hover)') : null;
    return hoverQuery?.matches === true;
  } catch {
    return false;
  }
}

let hoverQuery: MediaQueryList | null | undefined;

/** Tests only: forgets the media query, so the next call asks `matchMedia` again. */
export function resetNarrowUsesMouseForTest(): void {
  hoverQuery = undefined;
}
