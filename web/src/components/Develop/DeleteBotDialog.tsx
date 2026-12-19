import { useState } from 'react';

import { useDeleteBot } from '../../api/queries';
import type { BotRecord } from '../../api/types';
import { useT } from '../../i18n';
import { isBotGone } from '../../lib/bots';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { Checkbox } from '../Field/Checkbox';
import styles from './BotDialog.module.css';

/**
 * The confirmation of `Delete` on a bot (docs/design.md §76): the conversation ends and the row goes. `Delete the folder too` is off at
 * first (the folder stays with its `SOUL.md` and memory); turned on, the dialog says the memory goes too. A folder that could not be
 * removed (`notes`: missing, link, not_managed, in_use, failed) is told in a toast: the bot is deleted all the same.
 */
export function DeleteBotDialog({ bot, onClose }: { bot: BotRecord; onClose: () => void }) {
  const t = useT();
  const remove = useDeleteBot();
  const [removeFolder, setRemoveFolder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = remove.isPending;

  function run() {
    if (busy) return;
    setError(null);
    // `mutate`'s callbacks do not run once this dialog is gone: a late answer does not close the dialog of another bot. A folder that was
    // kept is a toast of the hook's.
    remove.mutate(
      { id: bot.id, removeFolder, name: bot.name },
      {
        onSuccess: onClose,
        // Deleted elsewhere meanwhile: it is what was asked for.
        onError: (err) => (isBotGone(err) ? onClose() : setError(t('bots.delete.failed', { message: err instanceof Error ? err.message : '' }))),
      },
    );
  }

  return (
    <Dialog title={t('bots.delete.title')} size="sm" role="alertdialog" busy={busy} onClose={onClose}>
      <div className={styles.body}>
        <p className={styles.text}>{t('bots.delete.body', { name: bot.name })}</p>
        <Checkbox label={t('bots.delete.removeFolder')} checked={removeFolder} disabled={busy} onChange={(e) => setRemoveFolder(e.target.checked)} />
        <p className={removeFolder ? styles.warn : styles.text} data-testid="bot-folder-note">
          {t(removeFolder ? 'bots.delete.removesFolder' : 'bots.delete.keepsFolder', { path: bot.display })}
        </p>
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
            {busy ? t('bots.delete.deleting') : t('bots.delete.confirm')}
          </Button>
        </ButtonRow>
      </div>
    </Dialog>
  );
}
