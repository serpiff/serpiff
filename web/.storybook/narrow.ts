import { useAppStore } from '../src/store';

/** `beforeEach` for the stories of the narrow screen (docs/design.md §92): a phone-sized window, and `<html data-narrow>` (what
 * `useNarrowScreen` sets in the app) for the CSS that keys on it. Returns the cleanup that restores both. */
export function narrowScreen(width = 390): () => void {
  const before = useAppStore.getState().windowWidth;
  useAppStore.setState({ windowWidth: width });
  document.documentElement.setAttribute('data-narrow', '');
  return () => {
    useAppStore.setState({ windowWidth: before });
    document.documentElement.removeAttribute('data-narrow');
  };
}
