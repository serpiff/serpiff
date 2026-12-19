// "A failure re-enables the button the reader pressed; hand focus to it" (Issues #278, #603).
// The pressed button vanished or disabled, so the caller moved focus to `from` (a stable element:
// the popover's x, a row's language name) before starting the work, calling the returned `arm()`
// right before it. The arm lives for one run: `arm()` -> 'armed'; the first change to a non-error
// status (running / posting) -> 'pending'; the next change to a non-error status (success /
// started...) spends it. A change into 'error' fires in either state when focus is still on
// `from` (so posting and error landing in one render still count), and spends it too. A failure
// nobody here started, or one after an earlier run ended in success, never takes focus. An error
// already showing at mount does not either (the ref starts at the initial status; not armed).

import { useCallback, useEffect, useRef } from 'react';
import type { RefObject } from 'react';

type Arm = 'idle' | 'armed' | 'pending';

export function useRefocusOnError(
  status: string | undefined,
  from: RefObject<HTMLElement | null>,
  to: RefObject<HTMLElement | null>,
): () => void {
  const prev = useRef(status);
  const arm = useRef<Arm>('idle');
  useEffect(() => {
    const before = prev.current;
    prev.current = status;
    if (status === 'error') {
      if (before === 'error') return;
      const fire = arm.current !== 'idle' && document.activeElement === from.current;
      arm.current = 'idle';
      if (fire) to.current?.focus();
    } else if (arm.current === 'armed') {
      arm.current = 'pending';
    } else {
      arm.current = 'idle';
    }
  }, [status, from, to]);
  return useCallback(() => {
    arm.current = 'armed';
  }, []);
}
