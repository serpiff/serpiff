// A small timer hook — holds React state and a timeout, no query/network of its own, so it is a
// `use*.ts` hook (docs/design.md §1 "共通ルール（web）").

import { useEffect, useRef, useState } from 'react';

/** How long "Checking…" stays up at least (Issue #274): `GET /api/setup` takes ~0.3 s, which
 * would flash by unseen. Shared by the popover's Check again and the Setup panel's Re-check. */
export const CHECKING_MIN_MS = 500;

/**
 * `flag`, except that once it has turned `true` it stays `true` for at least `ms` milliseconds
 * from that moment. Used for the "Checking…" of a Check again / Re-check (docs/design.md §8
 * "Check again の表示", Issue #274): `GET /api/setup` answers in ~0.3 s, so the label would
 * flash and vanish — and on the second press look no different from before the press.
 *
 * `held` is switched on during render (the "adjust state while rendering" pattern, so no
 * effect has to set state for it) and off by a timeout, which is armed once `flag` has fallen.
 * The start time lives in a ref written only inside effects.
 */
export function useMinDuration(flag: boolean, ms: number): boolean {
  const [held, setHeld] = useState(false);
  const startedAt = useRef(0);
  if (flag && !held) setHeld(true);

  // A rise restarts the clock (a press right after the previous one finished is a new one).
  useEffect(() => {
    if (flag) startedAt.current = Date.now();
  }, [flag]);

  useEffect(() => {
    if (flag || !held) return;
    const timer = setTimeout(() => setHeld(false), Math.max(0, ms - (Date.now() - startedAt.current)));
    return () => clearTimeout(timer);
  }, [flag, held, ms]);

  return flag || held;
}
