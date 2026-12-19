import { useEffect, useRef, useState } from 'react';

import { useRenameStandaloneChat } from '../../api/queries';
import type { StandaloneChat } from '../../api/types';
import { useT } from '../../i18n';
import { isStandaloneGone, standaloneDisplayTitle, standaloneErrorText, STANDALONE_TITLE_MAX, standaloneTitleProblem } from '../../lib/standaloneChats';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { TextInput } from '../Field/TextInput';
import formStyles from '../NewSessionForm/NewSessionForm.module.css';
import styles from './BotDialog.module.css';

/**
 * `Rename` on a chat (docs/design.md §104): the reader's name for it, 1 to 64 characters. It is kept apart from the name made from the first message,
 * so the chat keeps it. The name is sent even when it equals the shown one (it may be the automatic name): sending it is how the reader fixes it.
 * An empty name is not sent.
 */
export function RenameStandaloneDialog({ chat, onClose }: { chat: StandaloneChat; onClose: () => void }) {
  const t = useT();
  const rename = useRenameStandaloneChat();
  const shown = standaloneDisplayTitle(chat, t);
  // Opened on a chat with no name yet, the field starts empty: the placeholder-like `New chat` is not a name.
  const [title, setTitle] = useState(chat.title);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const problem = standaloneTitleProblem(title, t);
    if (problem !== null) {
      setError(problem);
      return;
    }
    setError(null);
    setBusy(true);
    rename.mutateAsync({ id: chat.id, title: title.trim() }).then(
      () => {
        if (alive.current) onClose();
      },
      (err: unknown) => {
        if (!alive.current) return;
        // Deleted elsewhere meanwhile: nothing to rename (the list is read again by the hook).
        if (isStandaloneGone(err)) onClose();
        else {
          setBusy(false);
          setError(standaloneErrorText(err, t));
        }
      },
    );
  }

  return (
    <Dialog title={t('chats.rename.title')} size="sm" busy={busy} onClose={onClose}>
      <form className={styles.body} onSubmit={submit} noValidate>
        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor="chat-rename">
            {t('chats.rename.name')}
          </label>
          <TextInput
            id="chat-rename"
            value={title}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            placeholder={shown}
            maxLength={STANDALONE_TITLE_MAX * 2}
            invalid={error !== null}
            aria-describedby={error !== null ? 'chat-rename-error' : undefined}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => {
              setTitle(e.target.value);
              setError(null);
            }}
          />
        </div>
        {error !== null && (
          <div id="chat-rename-error" className={formStyles.error} role="alert">
            {error}
          </div>
        )}
        <ButtonRow className={formStyles.actions}>
          <Button onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" busy={busy} disabled={busy}>
            {t('chats.rename.confirm')}
          </Button>
        </ButtonRow>
      </form>
    </Dialog>
  );
}
