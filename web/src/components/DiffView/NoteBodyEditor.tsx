import { useEffect, useRef, useState } from 'react';

import { useT } from '../../i18n';
import { isMac } from '../../lib/platform';
import { noteBodyBytes, noteBodyOk, NOTE_BODY_MAX_BYTES } from '../../lib/worktreeNotes';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { TextArea } from '../Field/TextArea';
import styles from './Comment.module.css';

/**
 * The text box of a saved note being edited (docs/design.md §103 「メモ」): on its card and in the list. The change is kept with `Save` (⌘↵);
 * Esc and `Cancel` leave the note as it was.
 */
export function NoteBodyEditor({ initial, onSave, onCancel }: { initial: string; onSave: (body: string) => void; onCancel: () => void }) {
  const t = useT();
  const [text, setText] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const ok = noteBodyOk(text);
  const tooLong = noteBodyBytes(text) > NOTE_BODY_MAX_BYTES;
  return (
    <div>
      <TextArea
        ref={ref}
        className={styles.textarea}
        value={text}
        placeholder={t('develop.notes.placeholder')}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onCancel();
          } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            if (ok) onSave(text);
          }
        }}
      />
      {tooLong && <div className={`${styles.eline} ${styles.elineWarn}`}>{t('develop.notes.tooLong')}</div>}
      <ButtonRow className={styles.ebar} start={<span className={styles.ebarHint}>{t('common.hintSubmit', { key: isMac ? '⌘+Enter' : 'Ctrl+Enter' })}</span>}>
        <Button size="sm" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" size="sm" disabled={!ok} onClick={() => onSave(text)}>
          {t('common.save')}
        </Button>
      </ButtonRow>
    </div>
  );
}
