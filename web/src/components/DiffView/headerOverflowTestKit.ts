// A test tool for `HeaderBar`'s overflow levels: happy-dom has no layout, so this makes the bar's content reach
// past its right edge (every level overflows), and the bar steps to the last level, every movable button in the
// "…" menu. Call `forceHeaderOverflow()` before mounting, `fire()` after, and `restore()` at the end. A content change
// (a chip arriving) re-settles through the real `MutationObserver`; `set(false)` / `set(true)` switch the forcing off and on.

import { act } from 'react';
import { vi } from 'vitest';

export function forceHeaderOverflow() {
  // `set(false)` makes the bar fit again (the stubs answer with the real geometry) until `set(true)`.
  const state = { on: true };
  const rect = Element.prototype.getBoundingClientRect;
  // Relies on the CSS module's generated class name (`_headerBar_<hash>`); no existing test finds the bar another way.
  const isBar = (el: Element | null) => typeof el?.className === 'string' && /(^|\s)_?headerBar_/.test(el.className);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const r = rect.call(this);
    if (!state.on) return r;
    if (isBar(this)) return { ...r, right: 100 } as DOMRect;
    if (isBar(this.parentElement)) return { ...r, right: 5000 } as DOMRect;
    return r;
  });
  const observers: Array<() => void> = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) {
        observers.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  return {
    fire: () => act(async () => observers.forEach((cb) => cb())),
    set: (on: boolean) => {
      state.on = on;
    },
    restore: () => vi.restoreAllMocks(),
  };
}
