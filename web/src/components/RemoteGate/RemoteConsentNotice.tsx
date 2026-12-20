import { useT } from '../../i18n';
import { Button } from '../Button/Button';
import styles from '../PairingScreen/PairingScreen.module.css';

/** What a phone shows in place of the consent screen (docs/design.md §91): the agreement is made on the Mac (the phone is not
 * served `POST /api/consent`), so it only says so, and reads the state again once the Mac has agreed. */
export function RemoteConsentNotice({ onReload }: { onReload: () => void }) {
  const t = useT();
  return (
    <main className={styles.screen} data-testid="remote-consent-notice">
      <div className={styles.column}>
        <h1 className={styles.title}>{t('remote.consent.title')}</h1>
        <p className={styles.text}>{t('remote.consent.body')}</p>
        <Button variant="primary" size="lg" className={styles.submit} onClick={onReload}>
          {t('consent.reload')}
        </Button>
      </div>
    </main>
  );
}
