import { useEffect, useState } from 'react';

import { isApp } from './tauri';
import { windowRoleReady } from './windowRole';

/** Whether this window knows its place among the app's windows (docs/design.md §89 「web が自分の立場を知る」): true at once in
 * a browser, and in the app once `window_role` is answered (or failed, or 3 seconds passed). */
export function useWindowRoleKnown(): boolean {
  const [known, setKnown] = useState(() => !isApp());
  useEffect(() => {
    if (known) return;
    let cancelled = false;
    void windowRoleReady().then(() => {
      if (!cancelled) setKnown(true);
    });
    return () => {
      cancelled = true;
    };
  }, [known]);
  return known;
}
