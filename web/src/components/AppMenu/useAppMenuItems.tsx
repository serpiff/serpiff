import { useT } from '../../i18n';
import { useAppStore } from '../../store';
import type { OverflowMenuItemContent } from '../DiffView/HeaderOverflowMenu';
import { BellIcon } from '../Icons/BellIcon';
import { KeyboardIcon } from '../Icons/KeyboardIcon';
import { PhoneIcon } from '../Icons/PhoneIcon';
import { WrenchIcon } from '../Icons/WrenchIcon';

/**
 * The rows of the "…" menus outside Review's session header (docs/design.md §7 「「…」メニュー」, §18 「手動」): the two every
 * menu has, Setup… and Keyboard shortcuts, `remoteAccess`, which only the home screen's menu shows (§91), and `notifications`, which only the phone's menus show (§97). One definition for Review's `HeaderBar` and for `AppMenuButton` (Develop and home headers), so
 * the two menus cannot drift apart.
 */
export function useAppMenuItems(): { setup: OverflowMenuItemContent; help: OverflowMenuItemContent; remoteAccess: OverflowMenuItemContent; notifications: OverflowMenuItemContent } {
  const t = useT();
  const setHelpOpen = useAppStore((s) => s.setHelpOpen);
  const setSetupOpen = useAppStore((s) => s.setSetupOpen);
  const setRemoteAccessOpen = useAppStore((s) => s.setRemoteAccessOpen);
  const setPushSheetOpen = useAppStore((s) => s.setPushSheetOpen);
  return {
    // 「スマホからの接続…」 (docs/design.md §91): only the menu that asks for it shows it (`AppMenuButton`'s `remoteAccess`).
    remoteAccess: {
      icon: <PhoneIcon size={14} />,
      label: t('settings.remote'),
      onSelect: () => setRemoteAccessOpen(true),
      closesMenu: true,
      returnFocusOnClose: true,
    },
    // 「通知…」 (docs/design.md §97): the phone's menus only (the caller shows it when `isRemoteMode()`).
    notifications: {
      icon: <BellIcon size={14} />,
      label: t('push.menu'),
      onSelect: () => setPushSheetOpen(true),
      closesMenu: true,
      returnFocusOnClose: true,
    },
    // Setup… opens the dependency-check dialog.
    setup: {
      icon: <WrenchIcon size={14} />,
      label: t('diff.header.setup'),
      onSelect: () => setSetupOpen(true),
      closesMenu: true,
      // The dialog gives the focus back to "…" when it closes (Issue #1054).
      returnFocusOnClose: true,
    },
    help: {
      icon: <KeyboardIcon size={14} />,
      label: t('diff.header.keyboardShortcuts'),
      shortcut: '?',
      onSelect: () => setHelpOpen(true),
      closesMenu: true,
      // So the dialog, mounting right after, takes the "…" button as the place to give the focus back to (Issue #1054).
      returnFocusOnClose: true,
    },
  };
}
