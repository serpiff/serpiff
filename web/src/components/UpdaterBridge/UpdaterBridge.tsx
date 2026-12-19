import { useEffect } from 'react';

import { listenUpdaterState } from '../../lib/tauri';
import { useAppStore } from '../../store';

/**
 * Mirrors the app's own update (docs/design.md §17 「更新の間の表示」): each `updater://state` goes
 * to the store, `idle` clears it. Mounted in `main.tsx` outside `ConsentGate`, so no stage is missed
 * while `App` is not mounted (the consent screen, the first-run guide). Renders nothing; does
 * nothing in a browser.
 */
export function UpdaterBridge() {
  useEffect(
    () =>
      listenUpdaterState((state) => {
        useAppStore.getState().setUpdaterState(state.phase === 'idle' ? null : state);
      }),
    [],
  );
  return null;
}
