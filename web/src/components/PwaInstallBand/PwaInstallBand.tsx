import { useState } from 'react';

import { useT } from '../../i18n';
import { isIosTab, PWA_INSTALL_DISMISSED_KEY } from '../../lib/pwa';
import { CloseButton } from '../IconButton/CloseButton';
import styles from './PwaInstallBand.module.css';

function wasDismissed(): boolean {
  try {
    return localStorage.getItem(PWA_INSTALL_DISMISSED_KEY) !== null;
  } catch {
    return false;
  }
}

/** The band at the top of the screen that asks to add serpiff to the home screen (docs/design.md §90 「iOS でのホーム画面への
 * 追加の案内」): only in an iOS browser tab, not from the home screen, and not once it was closed. `shown` is for Storybook. */
export function PwaInstallBand({ shown }: { shown?: boolean }) {
  const t = useT();
  const [dismissed, setDismissed] = useState(wasDismissed);
  if (dismissed || !(shown ?? isIosTab())) return null;
  const close = () => {
    try {
      localStorage.setItem(PWA_INSTALL_DISMISSED_KEY, '1');
    } catch {
      // Not remembered; the band comes back at the next load.
    }
    setDismissed(true);
  };
  return (
    <div className={styles.band} role="note">
      <span className={styles.text}>{t('pwa.install')}</span>
      <CloseButton size={24} tone="muted" onClick={close} />
    </div>
  );
}
