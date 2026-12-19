import { useId, useState } from 'react';

import type { ChatResume } from '../../api/chatResumes';
import { useT } from '../../i18n';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { Checkbox } from '../Field/Checkbox';
import styles from './QuitResumeDialog.module.css';

interface Props {
  chats: ChatResume[];
  /** The answer is being sent: both buttons and the boxes are disabled. */
  busy: boolean;
  /** A failed answer's message; the dialog stays open for another try. */
  error: string | null;
  /** The chat ids that stay checked: `[]` is `再開しない`. */
  onAnswer: (resume: number[]) => void;
}

/**
 * The question after a Quit (docs/design.md §67 「Quit のあとの再開」): the chats the app's quit interrupted, each
 * checked at first, and `再開しない` / `選んだ会話を再開` (disabled while none is checked). Esc and the backdrop do
 * nothing (no `onClose`, no ✕): the marks go with the answer, and an accidental dismissal must not drop the chats.
 * Modal, so nothing is said in these chats before the answer.
 */
export function QuitResumeDialog({ chats, busy, error, onAnswer }: Props) {
  const t = useT();
  const lang = useAppStore((s) => s.language);
  const bodyId = useId();
  const idPrefix = useId();
  const [unchecked, setUnchecked] = useState<ReadonlySet<number>>(new Set());
  const chosen = chats.filter((c) => !unchecked.has(c.chat_id)).map((c) => c.chat_id);

  const toggle = (id: number, on: boolean) =>
    setUnchecked((prev) => {
      const next = new Set(prev);
      if (on) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <Dialog
      title={t('quitResume.heading')}
      size="md"
      role="alertdialog"
      describedBy={bodyId}
      layer="gate"
      isolateKeys
      busy={busy}
    >
      <p id={bodyId} className={styles.body}>
        {t('quitResume.body')}
      </p>
      <ul className={styles.list}>
        {chats.map((c) => (
          <li key={c.chat_id} className={styles.row}>
            <Checkbox
              checked={!unchecked.has(c.chat_id)}
              disabled={busy}
              aria-describedby={`${idPrefix}-${c.chat_id}`}
              onChange={(e) => toggle(c.chat_id, e.target.checked)}
              label={
                <>
                  <span className={styles.name}>{c.session_name}</span>{' '}
                  {c.title === null ? (
                    <span className={styles.untitled}>{t('quitResume.untitled')}</span>
                  ) : (
                    <span className={styles.title}>{c.title}</span>
                  )}
                </>
              }
            />
            <span id={`${idPrefix}-${c.chat_id}`} className={styles.meta}>
              <span>{t(`quitResume.state.${c.state}`)}</span>
              <span>{formatStopped(c.created_at, lang)}</span>
            </span>
          </li>
        ))}
      </ul>
      {error !== null && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      <ButtonRow className={styles.actions}>
        <Button onClick={() => onAnswer([])} disabled={busy}>
          {t('quitResume.skip')}
        </Button>
        <Button variant="primary" onClick={() => onAnswer(chosen)} disabled={busy || chosen.length === 0}>
          {t('quitResume.resume')}
        </Button>
      </ButtonRow>
    </Dialog>
  );
}

/** The local time the chat was stopped (`11/20 18:03` in Japanese). */
function formatStopped(iso: string, lang: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(lang, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}
