// The soft keyboard of a phone (docs/design.md §92). On iOS Safari, and on Android Chrome 108 and later by default, it shrinks neither the layout
// viewport nor `dvh`: it covers the page, and only `window.visualViewport` knows what is left. So a field is brought into view by
// comparing its rectangle with the visual viewport and scrolling the DIFF PANE by the difference (not `scrollIntoView`, which counts what
// the keyboard hides as seen, and would move any `overflow: hidden` ancestor too), and a full-screen sheet takes its height from `--vvh`.

const FALLBACK_MS = 450;
/** Room kept between the field's bottom edge and the keyboard. */
const MARGIN_PX = 8;

/** Where the visible part of the page ends: the visual viewport's bottom edge (the window's where there is none). */
export function visibleBottom(): number {
  const vv = typeof window === 'undefined' ? null : window.visualViewport;
  return vv ? vv.offsetTop + vv.height : window.innerHeight;
}

/** The elements a field is revealed in: the diff pane, and the Threads list's own scroller (a reply's editor sits in it). */
const SCROLLERS = '[data-diff-scroll], [data-reveal-scroll]';

/** Scrolls the pane that holds `el` (`SCROLLERS`) by what the keyboard hides of it, and by what the pane's own top edge cuts off. The
 * pane's bottom edge counts too: under it sits the selection bar, which would hide the field. Nothing moves when `el` is in view. */
export function revealInPane(el: HTMLElement): void {
  const pane = el.closest<HTMLElement>(SCROLLERS);
  if (!pane) return;
  const r = el.getBoundingClientRect();
  const hiddenBelow = r.bottom + MARGIN_PX - Math.min(visibleBottom(), pane.getBoundingClientRect().bottom);
  if (hiddenBelow > 0) {
    pane.scrollTop += hiddenBelow;
    return;
  }
  const vv = window.visualViewport;
  const hiddenAbove = Math.max(pane.getBoundingClientRect().top, vv ? vv.offsetTop : 0) - r.top;
  if (hiddenAbove > 0) pane.scrollTop -= hiddenAbove;
}

/** Calls `revealInPane(el)` once the keyboard has resized the visual viewport, or after `FALLBACK_MS` where it does not. Returns a
 * function that cancels the wait. */
export function scrollIntoViewAfterKeyboard(el: HTMLElement): () => void {
  const vv = typeof window === 'undefined' ? null : window.visualViewport;
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    cleanup();
    if (el.isConnected) revealInPane(el);
  };
  const timer = setTimeout(run, FALLBACK_MS);
  function cleanup() {
    clearTimeout(timer);
    vv?.removeEventListener('resize', run);
  }
  vv?.addEventListener('resize', run);
  return () => {
    done = true;
    cleanup();
  };
}

/** Puts the visual viewport's height and top into `--vvh` and `--vv-top` on `<html>` while it changes (the keyboard, the browser's bars,
 * a pinch). Returns the stop function, which removes the listeners and the variables. Nothing is done where there is no `visualViewport`;
 * CSS falls back to `100dvh` and `0`. */
export function trackVisualViewport(): () => void {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  const root = document.documentElement;
  let height = '';
  let top = '';
  // Written only when a value changed: `scroll` fires at every pan of the visual viewport.
  const update = () => {
    const nextHeight = `${vv.height}px`;
    const nextTop = `${vv.offsetTop}px`;
    if (nextHeight !== height) root.style.setProperty('--vvh', (height = nextHeight));
    if (nextTop !== top) root.style.setProperty('--vv-top', (top = nextTop));
  };
  update();
  vv.addEventListener('resize', update);
  vv.addEventListener('scroll', update);
  return () => {
    vv.removeEventListener('resize', update);
    vv.removeEventListener('scroll', update);
    root.style.removeProperty('--vvh');
    root.style.removeProperty('--vv-top');
  };
}
