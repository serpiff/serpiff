// Pure data/logic for the toast stack (`components/Toast/ToastStack.tsx`,
// `store.ts`) — kept separate from both so the "cap the stack" rule is
// unit-testable without a store or a mounted component.

import type { Key } from '../i18n/en';

export type ToastTone = 'info' | 'danger';

export interface Toast {
  id: number;
  text: string;
  tone: ToastTone;
  /** A dictionary key: shown translated into the language at the time of drawing (`text` is the one at the time of the push, for a reader that has no
   * `t`). For a toast raised before the language is known (`GET /api/language` answers after the first reads). */
  textKey?: Key;
}

/** How many toasts are ever shown at once — a burst of pushes (e.g. several
 * failed refreshes in a row) shouldn't grow the stack without bound. */
export const MAX_TOASTS = 3;

/**
 * Appends `toast` to `toasts`, dropping entries if that would exceed `max`.
 * The just-pushed toast (always the newest) is never the one dropped to
 * make room for itself. Among the rest, the OLDEST `info` toast is dropped
 * first — `danger` toasts (failures the user should actually notice, and
 * which no longer auto-dismiss) are only dropped once no `info` toast is
 * left to make room instead, and then it's the oldest `danger` toast.
 */
export function addToast(toasts: Toast[], toast: Toast, max: number = MAX_TOASTS): Toast[] {
  let next = [...toasts, toast];
  while (next.length > max) {
    // Candidates exclude the last element (the just-pushed toast), which
    // must survive. Prefer the oldest `info` among the rest; if none,
    // fall back to the oldest entry overall (necessarily a `danger` toast
    // at that point).
    const infoIdx = next.findIndex((t, i) => i < next.length - 1 && t.tone === 'info');
    const dropIdx = infoIdx === -1 ? 0 : infoIdx;
    next = [...next.slice(0, dropIdx), ...next.slice(dropIdx + 1)];
  }
  return next;
}

/** How long a toast stays up before auto-dismissing, per tone, or `null` to
 * never auto-dismiss. `info` (routine, safe to miss) times out on its own;
 * `danger` (a failure the user should actually notice) stays up until the
 * user dismisses it with the close button. */
export const AUTO_DISMISS_MS: Record<ToastTone, number | null> = {
  info: 6000,
  danger: null,
};
