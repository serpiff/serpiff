import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { useAppStore } from '../../store';
import { PhoneIcon } from '../Icons/PhoneIcon';
import railStyles from '../Sidebar/SidebarRail.module.css';

/**
 * The left rail's bottom button that opens 「スマホからの接続」 (docs/design.md §13 「レールと 1 区画ずつの表示」,
 * §91 「設定のダイアログ」), above the Chrome extension's. Develop's worktree list column has it too, in the band at
 * the bottom left, to the right of the feedback button (Issue #1548, §59). Not a panel: no `aria-pressed`, no open mark, and the
 * panel state and `b` are not touched. It only sets the store's flag; `RemoteAccessHost` draws the dialog, and
 * the dialog gives the focus back to this button on close (§48). Offered where the other entrances are
 * (`useCan('remoteAccessSettings')`: not from outside, not on the narrow screen), so it shows in `serpiffd serve`
 * too, not only in the app. It carries no mark of whether the connection is on.
 */
export function RemoteAccessRailButton() {
  const t = useT();
  const setOpen = useAppStore((s) => s.setRemoteAccessOpen);
  if (!useCan('remoteAccessSettings')) return null;
  return (
    <button
      type="button"
      className={railStyles.railButton}
      aria-label={t('settings.remote')}
      title={t('settings.remote')}
      aria-haspopup="dialog"
      data-rail-action="remote-access"
      onClick={() => setOpen(true)}
    >
      <PhoneIcon size={16} />
    </button>
  );
}
