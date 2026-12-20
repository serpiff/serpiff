import { useCallback, useEffect, useRef } from 'react';
import type { RefObject } from 'react';

interface Held {
  dialog: HTMLElement | null;
  chain: HTMLElement[];
}

// Open dialogs that took the focus, so a dialog opening above one can inherit its chain.
const held: Held[] = [];

// The button the current click landed on. macOS's WKWebView does not focus a button on a click, so a
// dialog opened by the mouse sees `<body>` as the focus; this is where it goes back to instead
// (docs/design.md §48). Noted in the capture phase and dropped when the click's task ends. This relies on
// React: an update made inside a click runs on SyncLane, and React flushes that commit's passive effects
// synchronously, so `remember` runs within the same task. If React stops doing that, this stops working
// (it never picks a wrong target; the focus just falls back to `<body>` as before).
let clickedButton: HTMLButtonElement | null = null;
// The last clicked button and when, kept past the click's task for `recentClickedButton`. Held weakly: a button
// whose panel has gone away must not keep its subtree alive until the next click.
let lastClicked: { button: WeakRef<HTMLButtonElement>; at: number } | null = null;

if (typeof document !== 'undefined') {
  document.addEventListener(
    'click',
    (e) => {
      const b = e.target instanceof Element ? e.target.closest('button') : null;
      clickedButton = b;
      if (b) {
        lastClicked = { button: new WeakRef(b), at: Date.now() };
        setTimeout(() => {
          if (clickedButton === b) clickedButton = null;
        }, 0);
      }
    },
    true,
  );
}

/**
 * The button clicked within the last `maxAgeMs`, if it is still in the DOM, even after the click's task has ended.
 * For a question asked after an `await` that the click started (`confirmAction`, docs/design.md §48), where
 * `clickedButton` is already gone and WebKit has not focused the button either.
 */
export function recentClickedButton(maxAgeMs: number): HTMLButtonElement | null {
  const l = lastClicked;
  if (l === null || Date.now() - l.at > maxAgeMs) return null;
  const button = l.button.deref();
  return button?.isConnected ? button : null;
}

/**
 * Where a stacked dialog's focus goes back to (docs/design.md §7「重なったダイアログのキーとフォーカス」).
 * Call the returned `remember` right before the dialog first takes the focus: it notes the focused
 * element once (when the dialog opened covered, that is the moment the dialog above closed and this one
 * takes over, so it never notes the dialog above). If that element is inside another open dialog, that
 * dialog's own chain follows it, so closing out of order still reaches the first element that remains.
 * `open` going false (or unmounting) hands the focus back, and only if it fell to `<body>` (this dialog's
 * own element went away): to the first element of the chain still in the DOM, or nowhere if none is.
 * Focus that is in another dialog is left alone. StrictMode runs mount, a stand-in cleanup, then mount
 * again with the DOM still in place: a cleanup with the dialog still connected is that, and keeps the note.
 * The focus goes back with `preventScroll` (a jump the dialog's action made must not be scrolled back).
 * If the focus is on `<body>` when the dialog opens but the same click pressed a button (WebKit does not
 * focus a clicked button), that button is the one noted, with the chain as for a focused element; the
 * focus is not moved to it, and the note is only for that click (docs/design.md §48).
 * `fallbackFocus` (a ref, or a function returning the element) is where the focus goes when it fell to
 * `<body>` and no element of the chain is left (docs/design.md §48); it is read when the dialog closes.
 */
export function useFocusReturn(
  open: boolean,
  dialogRef: RefObject<HTMLElement | null>,
  fallbackFocus?: RefObject<HTMLElement | null> | (() => HTMLElement | null),
): () => void {
  const entry = useRef<Held | null>(null);
  const fallbackLatest = useRef(fallbackFocus);
  useEffect(() => {
    fallbackLatest.current = fallbackFocus;
  });

  useEffect(() => {
    if (!open) return;
    return () => {
      if (entry.current?.dialog?.isConnected) return; // StrictMode's stand-in cleanup
      const h = entry.current;
      if (h) {
        const i = held.indexOf(h);
        if (i >= 0) held.splice(i, 1);
        const active = document.activeElement;
        if (active === null || active === document.body) {
          const back = h.chain.find((el) => el.isConnected);
          if (back) back.focus({ preventScroll: true });
          else {
            const fb = fallbackLatest.current;
            (typeof fb === 'function' ? fb() : fb?.current)?.focus({ preventScroll: true });
          }
        }
      }
      entry.current = null;
    };
  }, [open]);

  return useCallback(() => {
    if (entry.current) return;
    const dialog = dialogRef.current;
    let active: Element | null = document.activeElement;
    if ((active === null || active === document.body) && clickedButton?.isConnected) active = clickedButton;
    const chain: HTMLElement[] = [];
    if (active instanceof HTMLElement && active !== document.body) {
      chain.push(active);
      const below = held.find((h) => h.dialog?.contains(active));
      if (below) chain.push(...below.chain);
    }
    entry.current = { dialog, chain };
    if (dialog) held.push(entry.current);
  }, [dialogRef]);
}
