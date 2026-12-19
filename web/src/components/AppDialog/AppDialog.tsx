import { useId, useRef } from 'react';

import { useT } from '../../i18n';
import type { AppDialogButton, AppDialogItem } from '../../lib/tauri';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import styles from './AppDialog.module.css';
import { appDialogText } from './appDialogText';

/**
 * One of the dialogs the app raises (docs/design.md §48 「アプリ内の確認と知らせ」): an update question
 * (`Later` / `Update Now`) or a notice (`OK`). Every way of closing it (✕, Escape, the backdrop) is the
 * first button's answer: `OK`, or `Later` for the question, so there is no way out without an answer.
 * `size="sm"`: the bodies are a few sentences, and a long path or error message wraps. Layer `gate`: it may
 * come up over the consent screen and the onboarding too.
 */
export function AppDialog({ item, onAnswer }: { item: AppDialogItem; onAnswer: (button: AppDialogButton) => void }) {
  const t = useT();
  const lang = useAppStore((s) => s.language);
  const firstRef = useRef<HTMLButtonElement>(null);
  const bodyId = useId();
  const { title, body } = appDialogText(item, t, lang);
  const isQuestion = item.kind === 'updateAvailable';
  return (
    <Dialog
      title={title}
      size="sm"
      layer="gate"
      role="alertdialog"
      describedBy={bodyId}
      // Enter answers the button that has the focus: `Update Now`, or the one `OK` (§48).
      initialFocus={firstRef}
      onClose={() => onAnswer(isQuestion ? 'later' : 'ok')}
    >
      <p id={bodyId} className={styles.body}>
        {body}
      </p>
      <ButtonRow>
        {isQuestion ? (
          <>
            <Button tone="muted" onClick={() => onAnswer('later')}>
              {t('appDialog.later')}
            </Button>
            <Button variant="primary" ref={firstRef} onClick={() => onAnswer('update')}>
              {t('appDialog.updateNow')}
            </Button>
          </>
        ) : (
          <Button ref={firstRef} onClick={() => onAnswer('ok')}>
            {t('common.ok')}
          </Button>
        )}
      </ButtonRow>
    </Dialog>
  );
}
