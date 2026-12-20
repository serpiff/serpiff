import { useCallback, useEffect, useRef } from 'react';

/** A stable `() => boolean` that says whether the component is still mounted, for an answer that
 * arrives after a wait (a state update after unmount is dropped by the caller). */
export function useIsMounted(): () => boolean {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return useCallback(() => mounted.current, []);
}
