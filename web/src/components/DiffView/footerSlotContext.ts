import { createContext } from 'react';

/**
 * Where the footer is drawn (docs/design.md §38「置き場所と作り」): a slot at the bottom of the
 * window, full width, below the sidebar / graph column / diff row / terminal panel — `App.tsx`
 * provides it (`FooterSlotContext`) and `DiffView` / `SessionUnavailable` put their footer into it
 * with a portal, the same shape as `headerSlotContext.ts`. The footer is still a part of
 * `DiffView`'s React tree; only its DOM sits elsewhere.
 *
 * The context value is `undefined` where nothing provides a slot (Storybook, most tests): the
 * footer is then drawn in place. It is `null` while the provider's slot element has not mounted
 * yet: nothing is drawn for that one render. The home screen and the Setup screen draw nothing
 * into the slot, so its `:empty` rule (`App.module.css`) leaves no frame there.
 */
export const FooterSlotContext = createContext<HTMLElement | null | undefined>(undefined);
