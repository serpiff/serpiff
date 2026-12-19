import { useAppStore } from '../../store';
import { NarrowNewSessionSheet } from './NarrowNewSessionSheet';

/** Draws the §93 PR sheet with the PR URL a notification opened the page with (`?pr=`, docs/design.md §97), until it is closed or a
 * session is opened from it. Mounted once, in `App`. */
export function PrParamSheetHost() {
  const url = useAppStore((s) => s.requestedPrUrl);
  const setUrl = useAppStore((s) => s.setRequestedPrUrl);
  if (url === null) return null;
  return (
    <NarrowNewSessionSheet
      initialInput={url}
      onOpened={(id) => {
        setUrl(null);
        // What the phone's own entrance (`SessionList`'s `handleSelect`) closes on a selection: the Files / Threads list. (The
        // session-switching sheet is the narrow header's own state, closed at startup, when this opens.)
        useAppStore.getState().setNarrowListOpen(false);
        useAppStore.getState().openSessionInReview(id);
      }}
      onClose={() => setUrl(null)}
    />
  );
}
