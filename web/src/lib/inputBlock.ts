// Whether the whole window is covered by `LoadingOverlay` (the app's update, a session or its files
// being loaded; docs/design.md §7「セッションを開く間の表示」). A CLI open request does not cover it.
// A plain module flag rather than store state: the one reader outside React is
// `lib/tauri.ts`'s `listenMenuEvent`, which drops the app menu's accelerators while it is set
// (the window's own keydown listeners are stopped by the overlay itself). `useInputBlocked` lets a
// component that wants focus (`CliErrorsDialog`) wait until the page is usable again.

import { useSyncExternalStore } from 'react';

let blocked = false;
const listeners = new Set<() => void>();

export function setInputBlocked(on: boolean): void {
  if (blocked === on) return;
  blocked = on;
  for (const l of [...listeners]) l();
}

export function isInputBlocked(): boolean {
  return blocked;
}

export function useInputBlocked(): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => blocked,
  );
}
