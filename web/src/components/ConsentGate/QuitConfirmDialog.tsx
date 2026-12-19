import { useEffect, useRef } from 'react';

import { useT } from '../../i18n';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import styles from './QuitConfirmDialog.module.css';

const BODY_ID = 'quit-confirm-body';

interface Props {
  /** The `同意しない` button that opened this: the focus goes back to it (not to `document.activeElement`, which a click does not set in the app's WKWebView). */
  returnFocusTo: HTMLElement;
  /** The quit is under way: the ✕ and both buttons are disabled and nothing closes the dialog. */
  busy: boolean;
  onCancel: () => void;
  onQuit: () => void;
}

/**
 * The app's confirmation before `同意しない` quits (docs/design.md §22 「使用許諾契約書とプライバシーポリシーへの同意」),
 * drawn over the consent screen or the first-run guide's ②. `キャンセル` has the focus on open; Esc
 * (the backdrop and the ✕) is `キャンセル`; closing returns the focus to the `同意しない` button that opened it
 * (`returnFocusTo`, not wherever `document.activeElement` was).
 * Above the consent screen (`layer="gate"`, §48); Tab goes round the ✕ and the two buttons.
 */
export function QuitConfirmDialog({ returnFocusTo, busy, onCancel, onQuit }: Props) {
  const t = useT();
  const cancelRef = useRef<HTMLButtonElement>(null);

  // Always back to the `同意しない` button, wherever `Dialog` noted the focus to be (the screen may have had it
  // on its heading); `Dialog` only moves the focus when it fell to <body>, so it does not undo this.
  useEffect(() => () => returnFocusTo.focus(), [returnFocusTo]);

  return (
    <Dialog
      title={t('consent.quit.heading')}
      size="sm"
      role="alertdialog"
      describedBy={BODY_ID}
      layer="gate"
      busy={busy}
      initialFocus={cancelRef}
      onClose={onCancel}
    >
      <p id={BODY_ID} className={styles.body}>
        {t('consent.quit.body')}
      </p>
      <ButtonRow className={styles.actions}>
        <Button onClick={onCancel} disabled={busy} ref={cancelRef}>
          {t('consent.quit.cancel')}
        </Button>
        <Button variant="primary" onClick={onQuit} disabled={busy}>
          {t('consent.quit.quit')}
        </Button>
      </ButtonRow>
    </Dialog>
  );
}
