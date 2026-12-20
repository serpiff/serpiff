import { useEffect, useRef, useState } from 'react';

import { useCreateBot, usePutBotAvatar } from '../../api/queries';
import type { BotCreated } from '../../api/types';
import { useT } from '../../i18n';
import {
  BOT_NAME_MAX,
  BOT_PURPOSE_COUNT_FROM,
  BOT_PURPOSE_MAX,
  botErrorFor,
  botNameProblem,
  botPurposeLength,
  botPurposeProblem,
} from '../../lib/bots';
import { useAppStore } from '../../store';
import { isConversationSubmitKeydown } from '../../lib/conversation';
import { modKeyName } from '../../lib/platform';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { TextArea } from '../Field/TextArea';
import { TextInput } from '../Field/TextInput';
import formStyles from '../NewSessionForm/NewSessionForm.module.css';
import { BotAvatarPicker } from './BotAvatarPicker';
import styles from './BotDialog.module.css';
import { escapeClosesPopover, useBotAvatarDraft } from './useBotAvatarDraft';

interface Props {
  /** The bot is made and the list has it: the screen chooses it. */
  onCreated: (bot: BotCreated) => void;
  onClose: () => void;
}

/**
 * `New bot` (docs/design.md §76): a Name (1 to 64 characters) and a Purpose (1 to 1000, a box of a few lines: Enter is a line break and
 * Cmd/Ctrl+Enter creates; it becomes the first paragraph of the bot's `SOUL.md`, blank lines squeezed). A 400 and the 409s (`name_taken`, `path_exists`) are worded under the fields and the dialog stays. An existing folder of
 * serpiff's that was taken over is told in a toast (`notes`): its `SOUL.md` and `MEMORY.md` were kept, so the Purpose was not used.
 * The avatar button left of the Name (docs/design.md §88) holds the preset, the colour and an image; the preset and colour go in the `POST`, the image is
 * a `PUT` after it (if that fails the bot stays and a toast says so).
 */
export function NewBotDialog({ onCreated, onClose }: Props) {
  const t = useT();
  const create = useCreateBot();
  const putAvatar = usePutBotAvatar();
  const avatar = useBotAvatarDraft();
  // `mutateAsync` is awaited below, so a dialog that is gone must not choose the bot over what the reader is on.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState('');
  // The refusal and the field it is about (`null`: none in particular, shown under both).
  const [error, setError] = useState<{ field: 'name' | 'purpose' | null; text: string } | null>(null);
  const [sending, setSending] = useState(false);
  const busy = sending;

  const purposeLength = botPurposeLength(purpose);
  const purposeOver = purposeLength > BOT_PURPOSE_MAX;
  const showCount = purposeLength > BOT_PURPOSE_COUNT_FROM;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const nameProblem = botNameProblem(name, t);
    const purposeProblem = botPurposeProblem(purpose, t);
    if (nameProblem !== null || purposeProblem !== null) {
      setError(nameProblem !== null ? { field: 'name', text: nameProblem } : { field: 'purpose', text: purposeProblem! });
      return;
    }
    setError(null);
    setSending(true);
    void send();
  }

  async function send() {
    let bot: BotCreated;
    try {
      bot = await create.mutateAsync({
        name: name.trim(),
        purpose: purpose.trim(),
        ...(avatar.icon !== null ? { icon: avatar.icon } : {}),
        ...(avatar.color !== null ? { color: avatar.color } : {}),
      });
    } catch (err) {
      if (alive.current) {
        setSending(false);
        setError(botErrorFor(err, t));
      }
      return;
    }
    // The bot is made: a failing image does not undo it, the toast says so (the image can be put from Edit).
    if (avatar.image !== null) {
      try {
        await putAvatar.mutateAsync({ id: bot.id, png: avatar.image.png });
      } catch (err) {
        useAppStore.getState().pushToast(t('bots.avatar.putFailed', { name: bot.name, message: err instanceof Error ? err.message : '' }), 'danger');
      }
    }
    if (alive.current) onCreated(bot);
  }

  return (
    <Dialog title={t('bots.new.title')} size="sm" busy={busy} onClose={onClose} onKeyDown={(e) => escapeClosesPopover(e, avatar)}>
      <form className={styles.body} onSubmit={submit} noValidate>
        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor="bot-name">
            {t('bots.new.name')}
          </label>
          <div className={styles.nameRow}>
            <BotAvatarPicker draft={avatar} disabled={busy} />
            <TextInput
              id="bot-name"
              value={name}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              maxLength={BOT_NAME_MAX * 2}
              invalid={error !== null && error.field !== 'purpose'}
              aria-describedby={error !== null && error.field !== 'purpose' ? 'bot-error' : undefined}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
            />
          </div>
        </div>
        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor="bot-purpose">
            {t('bots.new.purpose')}
          </label>
          <TextArea
            id="bot-purpose"
            className={styles.purpose}
            value={purpose}
            autoComplete="off"
            disabled={busy}
            invalid={purposeOver || (error !== null && error.field !== 'name')}
            aria-describedby={
              ['bot-purpose-hint', showCount ? 'bot-purpose-count' : null, error !== null && error.field !== 'name' ? 'bot-error' : null]
                .filter(Boolean)
                .join(' ')
            }
            onChange={(e) => {
              setPurpose(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              // Enter is a line break; Cmd/Ctrl+Enter creates. Not while an IME conversion is being confirmed.
              if (isConversationSubmitKeydown({ ...e, isComposing: e.nativeEvent.isComposing })) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <div className={styles.hintRow}>
            <span id="bot-purpose-hint" className={formStyles.hint}>
              {t('bots.new.purposeHint', { key: modKeyName })}
            </span>
            <span id="bot-purpose-count" className={purposeOver ? styles.countOver : styles.count}>
              {showCount ? `${purposeLength}/${BOT_PURPOSE_MAX}` : ''}
            </span>
          </div>
          {/* Said once, when the text crosses the limit (the words do not change while it stays over). */}
          <span role="status" aria-live="polite" className={styles.srOnly}>
            {purposeOver ? t('bots.new.purposeOver', { max: BOT_PURPOSE_MAX }) : ''}
          </span>
        </div>
        {avatar.problem !== null && (
          <div className={formStyles.error} role="alert">
            {avatar.problem}
          </div>
        )}
        {error !== null && (
          <div id="bot-error" className={formStyles.error} role="alert">
            {error.text}
          </div>
        )}
        <ButtonRow className={formStyles.actions}>
          <Button onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" busy={busy} disabled={busy}>
            {busy ? t('bots.new.creating') : t('bots.new.create')}
          </Button>
        </ButtonRow>
      </form>
    </Dialog>
  );
}
