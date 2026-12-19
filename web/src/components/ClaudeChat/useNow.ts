import { useEffect, useState } from 'react';

/** The clock for a running sub-agent (docs/design.md §71): `Date.now()`, renewed every second while `active`
 * (a stopped clock keeps its last reading; only a running sub-agent's line reads it). */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    // Right away (the reading may be old if it was stopped), then every second.
    const first = setTimeout(() => setNow(Date.now()), 0);
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [active]);
  return now;
}
