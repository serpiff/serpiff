// What the narrow screen (docs/design.md §92, Issue #1439; Develop §98) does to the store's state when the window becomes
// narrow, and undoes when it widens again. Mounted once by `App.tsx`. Only state that is not saved is changed here: the saved
// `sidebarPanel`, `rightPanelTab` and `diffLayout` are never touched, so a wide window comes back as it was.

import { useEffect, useLayoutEffect } from 'react';

import { selectIsNarrow, useAppStore } from '../store';
import { trackVisualViewport } from './narrowKeyboard';
import { narrowUsesMouse } from './isNarrowScreen';

export function useNarrowScreen(): boolean {
  const narrow = useAppStore(selectIsNarrow);
  const view = useAppStore((s) => s.view);
  const setView = useAppStore((s) => s.setView);
  const setNarrowListOpen = useAppStore((s) => s.setNarrowListOpen);
  // Commits is not shown on the narrow screen (the graph column and the view switch are not drawn): Changes is. `view` is not
  // saved, so nothing of the reader's is rewritten.
  useEffect(() => {
    if (narrow && view === 'commits') setView('changes');
  }, [narrow, view, setView]);
  // Develop has its own narrow screen (§98, `NarrowDevelop`): the window is not fixed to Review, `appMode` stands as it is, and a mode
  // chosen while narrow stays when the window widens. A window the app fixed (`fixedMode`, `lib/windowRole.ts`) is not touched here.
  // The list is the narrow screen's; widening closes it.
  useEffect(() => {
    if (!narrow) setNarrowListOpen(false);
  }, [narrow, setNarrowListOpen]);
  // `<html data-narrow>` lets CSS widen the Viewed checkboxes' tap area (`Field.module.css`) without a prop on every one.
  // `data-narrow-mouse` beside it on the Review-only page (§107): a narrow tab of a desktop browser (Orca's split), not a phone, so the "+" stays.
  useLayoutEffect(() => {
    if (!narrow) return;
    const root = document.documentElement;
    root.setAttribute('data-narrow', '');
    if (narrowUsesMouse()) root.setAttribute('data-narrow-mouse', '');
    return () => {
      root.removeAttribute('data-narrow');
      root.removeAttribute('data-narrow-mouse');
    };
  }, [narrow]);
  // The visible height for the full-screen sheets (`--vvh`, `--vv-top`): the soft keyboard does not shrink `dvh` (`lib/narrowKeyboard.ts`).
  useLayoutEffect(() => {
    if (!narrow) return;
    return trackVisualViewport();
  }, [narrow]);
  return narrow;
}
