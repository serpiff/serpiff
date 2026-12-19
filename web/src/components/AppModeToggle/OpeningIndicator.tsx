import { useT } from '../../i18n';
import { useAppStore } from '../../store';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import styles from './OpeningIndicator.module.css';

/** A spinning ring and "Opening…", right of the header's mode toggle, while the server processes a CLI
 * open request of the current mode (docs/design.md §7「セッションを開く間の表示」). The window stays usable meanwhile, so this
 * is only a status line. The `role="status"` region is always mounted and only its content comes and goes:
 * a live region inserted already holding text is not announced by every screen reader (WKWebView's). */
export function OpeningIndicator() {
  const t = useT();
  // Only a request of the current mode (§7; with two windows that is the window's, §89): the mode switch changes it at once.
  const opening = useAppStore((s) => s.openingModes.includes(s.appMode));
  return (
    <span className={styles.region} role="status" aria-live="polite">
      {opening && (
        <>
          <RunSpinner />
          <span>{t('loading.opening')}</span>
        </>
      )}
    </span>
  );
}
