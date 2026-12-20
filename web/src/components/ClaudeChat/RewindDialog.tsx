import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useChatT } from './ChatKind';
import {
  canRewindCode,
  defaultRewindChoice,
  type RewindChoice,
  type RewindDialogState,
  rewindErrorMessage,
} from '../../lib/claudeChat';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import styles from './RewindDialog.module.css';

interface Props {
  rewind: RewindDialogState;
  /** The message box holds text (a conversation rewind replaces it). */
  boxFilled: boolean;
  onCancel: () => void;
  onConfirm: (choice: RewindChoice) => void;
  /** Where the focus goes on close when the button that opened the dialog is gone. */
  fallbackFocus?: () => HTMLElement | null;
  /** The choice picked when it opens (Storybook shows one already sent). */
  initialChoice?: RewindChoice;
}

const CHOICES = [
  { value: 'both', label: 'claudeChat.rewind.choice.both' },
  { value: 'conversation', label: 'claudeChat.rewind.choice.conversation' },
  { value: 'code', label: 'claudeChat.rewind.choice.code' },
] as const satisfies readonly { value: RewindChoice; label: string }[];

/**
 * The rewind dialog (docs/design.md §61 "画面", §48): what to restore (the conversation, the code,
 * or both), the files the code restore would touch, and what is lost by it. The preview comes from
 * the server a moment after it opens; until then the files are a loading line.
 */
export function RewindDialog({ rewind, boxFilled, onCancel, onConfirm, fallbackFocus, initialChoice }: Props) {
  const t = useChatT();
  const frameRef = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<RewindChoice | null>(initialChoice ?? null);
  const { preview, busy, error } = rewind;
  const codeOk = canRewindCode(preview);
  // A picked code choice stays only while the code can still be restored.
  const choice: RewindChoice = codeOk || preview === null ? (picked ?? defaultRewindChoice(preview)) : 'conversation';
  const withCode = choice !== 'conversation';
  const withConversation = choice !== 'code';
  // The code choices went off under the focus: it moves to the one left.
  useEffect(() => {
    if (preview === null || codeOk) return;
    const frame = frameRef.current;
    const active = document.activeElement;
    // Only when the focus fell out (a radio that went off lets go of it).
    if (frame === null || !(active === null || active === document.body)) return;
    frame.querySelector<HTMLElement>('input:checked')?.focus();
  }, [preview, codeOk]);
  const waiting = preview === null && error === null;

  let files: ReactNode;
  if (preview === null) {
    files = error === null ? (
      <div className={styles.loading}>
        <RunSpinner />
        <span>{t('claudeChat.rewind.loading')}</span>
      </div>
    ) : null;
  } else if (!preview.can_rewind) {
    files = (
      <p className={styles.reason}>
        {rewind.previewError !== null ? rewindErrorMessage(rewind.previewError, t) : t('claudeChat.rewind.notRecorded')}
      </p>
    );
  } else if (preview.changed.length === 0) {
    files = <p className={styles.reason}>{t('claudeChat.rewind.noFiles')}</p>;
  } else {
    files = (
      <>
        <div className={styles.filesHead}>
          {t('claudeChat.rewind.files', { n: preview.changed.length, insertions: preview.insertions, deletions: preview.deletions })}
        </div>
        <ul className={styles.files}>
          {preview.changed.map((path) => (
            <li key={path}>{path}</li>
          ))}
        </ul>
      </>
    );
  }

  return (
    <Dialog
      title={t('claudeChat.rewind.title')}
      size="md"
      ref={frameRef}
      busy={busy}
      initialFocus={() => frameRef.current?.querySelector<HTMLElement>('input:checked') ?? null}
      onClose={onCancel}
      fallbackFocus={fallbackFocus}
      frameData={{ rewind: '' }}
    >
      <div className={styles.lead}>{t('claudeChat.rewind.lead')}</div>
      <blockquote className={styles.quote}>{rewind.text}</blockquote>
      <div role="radiogroup" aria-label={t('claudeChat.rewind.what')} className={styles.choices}>
        {CHOICES.map(({ value, label }) => {
          const disabled = busy || (value !== 'conversation' && !codeOk && preview !== null);
          return (
            <label key={value} className={styles.choice} data-disabled={disabled ? 'true' : undefined}>
              <input
                type="radio"
                name="rewind-choice"
                value={value}
                checked={choice === value}
                disabled={disabled}
                onChange={() => setPicked(value)}
              />
              <span>{t(label)}</span>
            </label>
          );
        })}
      </div>
      {files}
      {withCode && codeOk && <p className={styles.warning}>{t('claudeChat.rewind.warning')}</p>}
      {withConversation && boxFilled && <p className={styles.note}>{t('claudeChat.rewind.replaces')}</p>}
      {error !== null && (
        <p className={styles.error} role="alert">
          {rewindErrorMessage(error, t, rewind.sent !== null)}
        </p>
      )}
      <ButtonRow className={styles.actions}>
        <Button tone="muted" disabled={busy} onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" busy={busy} disabled={waiting || (preview === null && error !== null) || error?.code === 'rewind_start_failed'} onClick={() => onConfirm(choice)}>
          {busy ? t('claudeChat.rewind.rewinding') : t('claudeChat.rewind.confirm')}
        </Button>
      </ButtonRow>
    </Dialog>
  );
}
