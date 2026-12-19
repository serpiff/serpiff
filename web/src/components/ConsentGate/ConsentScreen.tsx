import { useEffect, useRef } from 'react';

import type { ConsentStatus } from '../../api/consent';
import { useT } from '../../i18n';
import { ConsentForm } from './ConsentForm';
import { useAgreementBoxes } from './useAgreementBoxes';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import styles from './ConsentScreen.module.css';

interface Props {
  status: ConsentStatus;
  /** `POST` in flight. */
  busy: boolean;
  /** The text of a failed `POST` (other than a stale version). */
  error: string | null;
  /** The last `POST` was refused as stale, so the screen was drawn again. */
  stale: boolean;
  /** `同意しない` was pressed in a browser (the app quits instead). */
  declined: boolean;
  /** The server's versions differ from the bundled texts' (an update in between): the texts on
   * screen are not what it would record, so the only way on is to load the page again. */
  outdated: boolean;
  onReload: () => void;
  onAccept: () => void;
  /** Gets the pressed button, which the quit question returns the focus to. */
  onDecline: (trigger: HTMLElement) => void;
}

/**
 * The consent screen (docs/design.md §22 「使用許諾契約書とプライバシーポリシーへの同意」
 * 「同意画面（2 段階目）」) shown alone when the versions moved up and the agreement is taken
 * again: covers the window and cannot be closed (no Esc, no backdrop click). A new user meets the
 * same form inside the first-run guide instead (`Onboarding`).
 */
export function ConsentScreen({ status, busy, error, stale, declined, outdated, onReload, onAccept, onDecline }: Props) {
  const t = useT();
  const boxes = useAgreementBoxes();
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <div className={styles.screen} role="dialog" aria-modal="true" aria-labelledby="consent-title">
      <div className={styles.inner}>
        <h1 id="consent-title" className={styles.title} tabIndex={-1} ref={headingRef}>
          {t('consent.heading')}
        </h1>
        <ConsentForm
          status={status}
          boxes={boxes}
          stale={stale}
          error={error}
          declined={declined}
          outdated={outdated}
          onReload={onReload}
        />
        <ButtonRow>
          <Button
            disabled={busy}
            onClick={(e) => {
              boxes.clear();
              onDecline(e.currentTarget);
            }}
          >
            {t('consent.decline')}
          </Button>
          <Button variant="primary" disabled={!boxes.both || busy || outdated} onClick={onAccept}>
            {t('consent.accept')}
          </Button>
        </ButtonRow>
      </div>
    </div>
  );
}
