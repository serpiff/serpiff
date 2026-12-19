import { useAppStore } from '../store';
import { isNarrowScreen } from './isNarrowScreen';
import { CAPABILITIES, offered, type CapabilityKey } from './capabilities';

/** {@link can} as a hook: subscribes to the width only (the host never changes within a page's life). A separate file from the table so that
 * the table (which the store asks) does not import the store. */
export function useCan(key: CapabilityKey): boolean {
  return offered(CAPABILITIES[key], useAppStore((s) => isNarrowScreen(s.windowWidth)));
}
