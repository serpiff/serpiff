import { useState } from 'react';

import { useDeleteStandaloneChat } from '../../api/queries';
import type { StandaloneChat } from '../../api/types';
import { useT } from '../../i18n';
import { isStandaloneGone, standaloneDisplayTitle } from '../../lib/standaloneChats';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import styles from './BotDialog.module.css';

/**
 * The confirmation of `Delete` on a chat (docs/design.md §104): the conversation ends and the row, the files the chat made (its folder) and its
 * history (Claude Code's transcripts of the folder) go; it cannot be undone. What could not be removed (`notes`) is told in a toast from the hook:
 * the chat is deleted all the same.
 */
export function DeleteStandaloneDialog({ chat, onClose }: { chat: StandaloneChat; onClose: () => void }) {
  const t = useT();
  const remove = useDeleteStandaloneChat();
  const [error, setError] = useState<string | null>(null);
  const busy = remove.isPending;
  const name = standaloneDisplayTitle(chat, t);

  function run() {
    if (busy) return;
    setError(null);
    // `mutate`'s callbacks do not run once this dialog is gone: a late answer does not close the dialog of another chat.
    remove.mutate(
      { id: chat.id, name },
      {
        onSuccess: onClose,
        // Deleted elsewhere meanwhile: it is what was asked for.
        onError: (err) => (isStandaloneGone(err) ? onClose() : setError(t('chats.delete.failed', { message: err instanceof Error ? err.message : '' }))),
      },
    );
  }

  return (
    <Dialog title={t('chats.delete.title')} size="sm" role="alertdialog" busy={busy} onClose={onClose}>
      <div className={styles.body}>
        <p className={styles.text}>{t('chats.delete.body', { name })}</p>
        <p className={styles.warn}>{t('chats.delete.warn')}</p>
        {error !== null && (
          <p className={styles.warn} role="alert">
            {error}
          </p>
        )}
        <ButtonRow>
          <Button onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" tone="danger" busy={busy} disabled={busy} onClick={run}>
            {busy ? t('chats.delete.deleting') : t('chats.delete.confirm')}
          </Button>
        </ButtonRow>
      </div>
    </Dialog>
  );
}
