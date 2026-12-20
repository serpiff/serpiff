import { useId, useLayoutEffect, useRef } from 'react';

import { useT } from '../../i18n';
import { answerConfirm, registerConfirmHost, useFrontConfirm } from '../../lib/confirmQueue';
import type { ConfirmRequest } from '../../lib/confirmQueue';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import styles from './ConfirmDialog.module.css';

/**
 * The page's one confirmation dialog (docs/design.md §48 「アプリ内の確認と知らせ」): shows the questions
 * `confirmAction` (`lib/tauri.ts`) queues, one at a time. Mounted once, last in the page's root after the consent
 * gate: the front dialog is the last `aria-modal` in the DOM (§48), so this must come after every other dialog;
 * layer `gate` puts it above the consent screen and the onboarding too.
 */
export function ConfirmDialog() {
  const front = useFrontConfirm();
  // A layout effect: the host must be registered before any passive effect (the page's) can ask.
  useLayoutEffect(() => registerConfirmHost(), []);
  if (front === null) return null;
  return <ConfirmBody key={front.id} request={front} />;
}

function ConfirmBody({ request }: { request: ConfirmRequest }) {
  const t = useT();
  const okRef = useRef<HTMLButtonElement>(null);
  const bodyId = useId();
  const answer = (value: boolean) => answerConfirm(request.id, value);
  return (
    <Dialog
      size="sm"
      layer="gate"
      role="alertdialog"
      labelledBy={bodyId}
      // Enter is OK (§48): the one place the first focus is not on the safe side, as the OS dialog it replaces was.
      initialFocus={okRef}
      // Where the click that led here was, when the focus falls to `<body>` after the answer (WebKit, §48).
      fallbackFocus={() => (request.returnTo?.isConnected ? request.returnTo : null)}
      onClose={() => answer(false)}
    >
      <p id={bodyId} className={styles.body}>
        {request.message}
      </p>
      <ButtonRow>
        <Button tone="muted" onClick={() => answer(false)}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" tone="danger" ref={okRef} onClick={() => answer(true)}>
          {t('common.ok')}
        </Button>
      </ButtonRow>
    </Dialog>
  );
}
