import { createContext } from 'react';

/**
 * Where the header bar is drawn (docs/design.md §13「並べる・重ねる」, §7「ヘッダーバーの幅」): a slot
 * at the top of the window, full width, above the sidebar / graph column / diff row — `App.tsx`
 * provides it (`HeaderSlotContext`) and `DiffView` / `SessionUnavailable` put their header into it
 * with a portal. The header is still a part of `DiffView`'s React tree (its props and state stay
 * where they were); only its DOM sits elsewhere.
 *
 * The context value is `undefined` where nothing provides a slot (Storybook, most tests): the
 * header is then drawn in place, at the top of the component, as it always was. It is `null` while
 * the provider's slot element has not mounted yet: nothing is drawn for that one render, so the
 * header never mounts in place and then again in the slot.
 */
export const HeaderSlotContext = createContext<HTMLElement | null | undefined>(undefined);
