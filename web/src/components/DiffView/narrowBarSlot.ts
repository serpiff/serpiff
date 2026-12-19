import { createContext } from 'react';

/**
 * Where the narrow screen's selection bar is drawn (docs/design.md §92): an element at the bottom of `DiffView`'s root, under the
 * diff pane, which `DiffView` provides. The `SplitDiff` that holds the selection draws the bar into it with a portal, so the bar
 * takes its height from the pane (the last line is never hidden under it). `null` where nothing provides it (Storybook, most tests).
 */
export const NarrowBarSlotContext = createContext<HTMLElement | null>(null);
