import { useEffect } from 'react';

/**
 * The attributes of a side that a pop-out covers (docs/design.md §48「覆われた側に `inert` を使わない」):
 * `data-covered` (the CSS dims it and `useCoveredFocusGuard` skips it) and `aria-hidden`. Both are
 * absent, not `"false"`, when it is not covered. Spread onto the element.
 */
export function coveredProps(covered: boolean): { 'data-covered'?: ''; 'aria-hidden'?: true } {
  return covered ? { 'data-covered': '', 'aria-hidden': true } : {};
}

/** The root of a pop-out (`ConversationDialog` / `CheckRunDialog`): where focus goes when it has no better place. */
export const POPOUT_ATTR = 'data-popout';

const COVERED = '[data-covered]';
const SKIPPED = '[data-covered], [inert]';
const FOCUSABLE = 'a[href], area[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable]';

function isTabbableCandidate(el: Element): boolean {
  const tabindex = el.getAttribute('tabindex');
  if (tabindex !== null) {
    const n = Number.parseInt(tabindex, 10);
    if (Number.isNaN(n) || n < 0) return false;
  }
  if (el.matches('[contenteditable="false"]')) return false;
  if (el instanceof HTMLInputElement && el.type === 'hidden') return false;
  if (el.matches(':disabled')) return false;
  if (el.closest('[hidden]')) return false;
  return true;
}

function isRendered(el: HTMLElement): boolean {
  // Asked only of the elements the walk reaches, not of every node (`display: none`, `visibility: hidden`).
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true } as CheckVisibilityOptions);
  }
  return el.getClientRects().length > 0;
}

/**
 * The tabbable elements after `from` in DOM order (`backwards`: before it, nearest first), wrapping
 * around at the ends, with the `[data-covered]` and `[inert]` subtrees left out (rejected whole by the tree walker,
 * so the covered side's thousands of nodes are not visited). Positive tabindex order is not
 * handled (nothing here uses one).
 */
export function tabbableOrder(from: Element | null, backwards: boolean): HTMLElement[] {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
    acceptNode: (node) => ((node as Element).matches(SKIPPED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  // Every other element is accepted (and its children visited); the candidates are picked here.
  const candidates: HTMLElement[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node as HTMLElement;
    if (el.matches(FOCUSABLE) && isTabbableCandidate(el)) candidates.push(el);
  }
  const n = candidates.length;
  // Where `from` sits among the candidates: the first one after it (or, backwards, the last one before it).
  let start = n;
  if (from === null || from === document.body) {
    start = backwards ? n : 0;
  } else {
    const idx = candidates.indexOf(from as HTMLElement);
    if (idx >= 0) {
      start = backwards ? idx : idx + 1;
    } else {
      start = candidates.findIndex((c) => (from.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
      if (start < 0) start = n;
    }
  }
  const out: HTMLElement[] = [];
  for (let i = 0; i < n; i++) {
    const c = candidates[backwards ? (((start - 1 - i) % n) + n) % n : (start + i) % n];
    if (c) out.push(c);
  }
  return out;
}

/** The first of `tabbableOrder` that is drawn (not asked of every candidate, only until one is). */
export function nextTabbable(from: Element | null, backwards: boolean): HTMLElement | null {
  return tabbableOrder(from, backwards).find(isRendered) ?? null;
}

/**
 * While a pop-out covers the diff (`active`), keeps focus out of the covered side, which no longer
 * carries `inert` (docs/design.md §48「覆われた側に `inert` を使わない」):
 *  - Tab / Shift+Tab (document, bubble phase, so a key the focused element handled and
 *    `preventDefault`ed — the terminal's completion — is left alone) moves to the next tabbable
 *    element that takes the focus, skipping `[data-covered]` subtrees;
 *  - focusin into a `[data-covered]` subtree (a click, a script's `focus()`) goes back to where focus was
 *    (`relatedTarget`) if that is still outside it and takes the focus, else to the pop-out's root,
 *    stopping the event first so the page's focus handlers never see the covered element.
 * Both judge by the DOM at the time of the event: when the pop-out closes, the element that gets
 * focus back may be inside a card that was covered a moment ago, and the covered marks are
 * already gone then.
 */
export function useCoveredFocusGuard(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey) return;
      // Candidates are tried in order: one that does not take the focus (a script's `focus()` that is
      // refused) is passed over, and when none does, the Tab is left to the browser.
      for (const c of tabbableOrder(document.activeElement, e.shiftKey)) {
        if (!isRendered(c)) continue;
        // Came around to where the focus already is: nothing else to move to, so it stays (the
        // browser's own Tab would walk into the covered side).
        if (c === document.activeElement) {
          e.preventDefault();
          return;
        }
        c.focus();
        if (document.activeElement === c) {
          e.preventDefault();
          return;
        }
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target;
      if (!(target instanceof Element) || !target.closest(COVERED)) return;
      const popoutRoot = document.querySelector<HTMLElement>(`[${POPOUT_ATTR}]`);
      const prev = e.relatedTarget;
      const canGoBack = prev instanceof HTMLElement && prev.isConnected && !prev.closest(COVERED);
      if (!canGoBack && !popoutRoot) return;
      // Stop here, before the page's own focus handlers (React's `onFocus`, the sidebar's and the right
      // rail's "focus is in the panel" marks) see the covered element take the focus.
      e.stopImmediatePropagation();
      if (canGoBack) {
        prev.focus();
        // Nothing happens in `display: none` (the closed sidebar): then the pop-out takes it.
        if (document.activeElement === prev) return;
      }
      popoutRoot?.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, [active]);
}
