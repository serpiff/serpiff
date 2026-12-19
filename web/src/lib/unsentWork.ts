// Input that lives only in a component's own state and would be lost with the page (docs/design.md §107 「ページとのやり取り」): a part says
// while it holds some, and `prepareHide` / `status` read the list. A plain module set: registering never renders anything.

import { useEffect, useId } from 'react';

const held = new Set<string>();

/** Whether any part holds unsent input right now. */
export function hasRegisteredWork(): boolean {
  return held.size > 0;
}

/** Registers `id` while `active` (and unregisters when it stops being, or on unmount). `active` is "has something typed that was not sent": an unchanged or empty box is not. */
export function useUnsentWork(active: boolean): void {
  const id = useId();
  useEffect(() => {
    if (!active) return;
    held.add(id);
    return () => {
      held.delete(id);
    };
  }, [id, active]);
}

/** Tests only. */
export function clearRegisteredWork(): void {
  held.clear();
}
