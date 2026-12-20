import { useAppStore } from '../../store';
import { RemoteAccessDialog } from './RemoteAccessDialog';

/** Draws 「スマホからの接続」 (docs/design.md §91) while the store says it is open. Mounted once, in `App`: the settings popover's row,
 * the home screen's "…" menu row and the left rail's phone button all set the same flag, so the dialog cannot be up twice. */
export function RemoteAccessHost() {
  const open = useAppStore((s) => s.remoteAccessOpen);
  const setOpen = useAppStore((s) => s.setRemoteAccessOpen);
  return open ? <RemoteAccessDialog onClose={() => setOpen(false)} /> : null;
}
