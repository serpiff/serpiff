import { useAppStore } from '../../store';
import { PushSheet } from './PushSheet';

/** Draws the notification sheet (docs/design.md §97) while the store says it is open: both "…" menus' 「通知…」 row sets the flag.
 * Mounted once, in `App`. */
export function PushSheetHost() {
  const open = useAppStore((s) => s.pushSheetOpen);
  const setOpen = useAppStore((s) => s.setPushSheetOpen);
  return open ? <PushSheet onClose={() => setOpen(false)} /> : null;
}
