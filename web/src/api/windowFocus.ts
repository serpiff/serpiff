import type { focusManager } from '@tanstack/react-query';

type FocusSetup = Parameters<typeof focusManager.setEventListener>[0];

/**
 * The event listener for TanStack Query's `focusManager` (docs/design.md §7「ウィンドウのフォーカスでの
 * 取り直し」). TanStack's own only listens to `visibilitychange`, which never fires when the browser
 * sits next to a terminal and stays visible the whole time — exactly the flow where
 * `refetchOnWindowFocus` is wanted (check out a commit in the terminal, click back into the browser).
 * So a plain window `focus` counts too.
 *
 * `focus` is reported without a value (`handleFocus()`): `setFocused(true)` only notifies when the
 * value changes, and no blur is ever reported, so only the first focus would refetch. Without a value
 * it notifies every time, and what the queries see is the "is it visible" that `visibilitychange`
 * last set, so a `focus` while hidden refetches nothing. Blur is deliberately not reported: it would
 * turn "focused" false while the page is visible but unfocused, and polls on the default
 * `refetchIntervalInBackground` would stop.
 */
export const windowFocusListener: FocusSetup = (handleFocus) => {
  const onVisibility = () => handleFocus(document.visibilityState === 'visible');
  const onFocus = () => handleFocus();
  window.addEventListener('visibilitychange', onVisibility, false);
  window.addEventListener('focus', onFocus, false);
  return () => {
    window.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('focus', onFocus);
  };
};
