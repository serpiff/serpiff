import { useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { HeaderSlotContext } from './headerSlotContext';

/** Draws `children` (a header bar) into the slot `App.tsx` provides, or in place where there is none
 * (see `headerSlotContext.ts`). */
export function InHeaderSlot({ children }: { children: ReactNode }) {
  const slot = useContext(HeaderSlotContext);
  if (slot === undefined) return <>{children}</>;
  if (slot === null) return null;
  return createPortal(children, slot);
}
