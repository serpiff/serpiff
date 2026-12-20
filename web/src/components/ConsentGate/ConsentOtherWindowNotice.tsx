import { useT } from '../../i18n';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import styles from './ConsentOtherWindowNotice.module.css';

/** What the Develop window shows in place of the consent screen and the first-run guide while the app has both windows
 * (docs/design.md §89 「1 つのウィンドウにだけ出すもの」): they are in the Review window only. The button brings it forward
 * (`setAppMode('review')` is handed to the other window). */
export function ConsentOtherWindowNotice({ kind, onShow }: { kind: 'consent' | 'onboarding'; onShow?: () => void }) {
  const t = useT();
  const setAppMode = useAppStore((s) => s.setAppMode);
  return (
    <main className={styles.screen} data-testid="consent-other-window-notice">
      <p className={styles.text}>{t(kind === 'consent' ? 'consent.otherWindow.consent' : 'consent.otherWindow.onboarding')}</p>
      <Button variant="primary" autoFocus onClick={onShow ?? (() => setAppMode('review'))}>
        {t('consent.otherWindow.show')}
      </Button>
    </main>
  );
}
