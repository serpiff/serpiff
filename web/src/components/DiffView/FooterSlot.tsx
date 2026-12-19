import { useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { FooterSlotContext } from './footerSlotContext';

/** Draws `children` (a footer) into the slot `App.tsx` provides, or in place where there is none
 * (see `footerSlotContext.ts`). */
export function InFooterSlot({ children }: { children: ReactNode }) {
  const slot = useContext(FooterSlotContext);
  if (slot === undefined) return <>{children}</>;
  if (slot === null) return null;
  return createPortal(children, slot);
}
