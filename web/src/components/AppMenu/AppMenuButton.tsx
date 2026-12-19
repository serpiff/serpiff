import { useRef, useState } from 'react';

import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { isRemoteMode } from '../../lib/remoteAccess';
import { useAppStore } from '../../store';
import { HeaderOverflowMenu } from '../DiffView/HeaderOverflowMenu';
import { IconButton } from '../IconButton/IconButton';
import { MoreIcon } from '../Icons/MoreIcon';
import { useAppMenuItems } from './useAppMenuItems';
import styles from './AppMenuButton.module.css';

/**
 * The "…" button at the right end of the Develop header and of the home screen's header (docs/design.md §18
 * 「手動」, §7 「「…」メニュー」, §59): the same button and panel as Review's `HeaderBar`, with only the two rows
 * every "…" menu has, Setup… and Keyboard shortcuts (and, on the home screen, 「スマホからの接続…」 above them, §91).
 * Nothing moves into it (no buttons to move out of these headers), so it is always shown. `className` lets the header place it (`margin-left: auto` when nothing
 * else pushes it to the right end).
 */
export function AppMenuButton({ className, remoteAccess = false }: { className?: string; remoteAccess?: boolean }) {
  const t = useT();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const helpOpen = useAppStore((s) => s.helpOpen);
  const setupOpen = useAppStore((s) => s.setupOpen);

  // `?` (`GlobalShortcuts`) and the dialogs can open while the menu is up, with no press of ours to close it
  // from: watch the flags, in the render-time adjustment `HeaderBar` uses for the same.
  const [prevHelpOpen, setPrevHelpOpen] = useState(helpOpen);
  if (helpOpen !== prevHelpOpen) {
    setPrevHelpOpen(helpOpen);
    if (helpOpen) setOpen(false);
  }
  const [prevSetupOpen, setPrevSetupOpen] = useState(setupOpen);
  if (setupOpen !== prevSetupOpen) {
    setPrevSetupOpen(setupOpen);
    if (setupOpen) setOpen(false);
  }

  // The settings popover (`,` or the Develop header's gear, §83) opening closes the menu: two popovers must not stack. The home
  // screen's header shares this button; nothing there sets `settingsOpen`, so nothing changes for it.
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const [prevSettingsOpen, setPrevSettingsOpen] = useState(settingsOpen);
  if (settingsOpen !== prevSettingsOpen) {
    setPrevSettingsOpen(settingsOpen);
    if (settingsOpen) setOpen(false);
  }

  const { setup, help, remoteAccess: remoteAccessItem, notifications } = useAppMenuItems();
  // 「スマホからの接続…」 (docs/design.md §91): in the home screen's menu only (`remoteAccess`), where no session is open to have a header with the
  // settings popover; never on a phone, whose listener does not serve its management API.
  const showRemoteAccess = useCan('remoteAccessSettings') && remoteAccess;
  const canSetup = useCan('setup');

  return (
    <div className={className === undefined ? styles.anchor : `${styles.anchor} ${className}`}>
      <IconButton
        ref={buttonRef}
        frame="outline"
        tone="neutral"
        className={open ? `${styles.icon} ${styles.active}` : styles.icon}
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        label={t('diff.header.moreActions')}
      >
        <MoreIcon size={14} />
      </IconButton>
      {open && <HeaderOverflowMenu anchorRef={buttonRef} keys={[]} extraItems={[...(showRemoteAccess ? [remoteAccessItem] : []), ...(isRemoteMode() ? [notifications] : []), ...(canSetup ? [setup] : []), help]} onClose={() => setOpen(false)} />}
    </div>
  );
}
