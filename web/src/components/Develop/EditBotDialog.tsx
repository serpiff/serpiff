import { useEffect, useRef, useState } from 'react';

import { useDeleteBotAvatar, usePutBotAvatar, useUpdateBot } from '../../api/queries';
import type { BotRecord } from '../../api/types';
import { useT } from '../../i18n';
import { botColorOf, botIconOf } from '../../lib/botAvatar';
import { BOT_NAME_MAX, botErrorText, botNameProblem, isBotGone } from '../../lib/bots';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { TextInput } from '../Field/TextInput';
import formStyles from '../NewSessionForm/NewSessionForm.module.css';
import { BotAvatarPicker } from './BotAvatarPicker';
import styles from './BotDialog.module.css';
import { escapeClosesPopover, useBotAvatarDraft } from './useBotAvatarDraft';

type Patch = { name?: string; icon?: string | null; color?: string | null };

/**
 * `Edit…` on a bot (docs/design.md §76, §88): the display name and the avatar (preset, colour, image); the folder keeps its name (the conversation is
 * found by the folder). Save sends only what changed: the name, preset and colour in one `PATCH`, the image as a `PUT` or a `DELETE`. Nothing changed
 * closes the dialog.
 */
export function EditBotDialog({ bot, onClose }: { bot: BotRecord; onClose: () => void }) {
  const t = useT();
  const update = useUpdateBot();
  const putAvatar = usePutBotAvatar();
  const deleteAvatar = useDeleteBotAvatar();
  const avatar = useBotAvatarDraft(bot);
  const [name, setName] = useState(bot.name);
  // What the server has: the row as opened, then what a PATCH that got through changed.
  const baseRef = useRef({ name: bot.name, icon: bot.icon, color: bot.color });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // `mutateAsync` is awaited below: a dialog that is gone does not close what the reader moved on to.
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
    const problem = botNameProblem(name, t);
    if (problem !== null) {
      setError(problem);
      return;
    }
    // Against what the server has now (an earlier try may have got the PATCH through). The preset and colour are compared as drawn: an
    // unknown value in the row and the default are the same, and the default is sent as `null` ("back to the default").
    const base = baseRef.current;
    const patch: Patch = {};
    if (name.trim() !== base.name) patch.name = name.trim();
    if (botIconOf(avatar.icon) !== botIconOf(base.icon)) patch.icon = avatar.icon;
    if (botColorOf(avatar.color) !== botColorOf(base.color)) patch.color = avatar.color;
    const imageChange = avatar.image !== null || (avatar.removed && bot.avatar !== null);
    if (Object.keys(patch).length === 0 && !imageChange) {
      onClose();
      return;
    }
    setError(null);
    setBusy(true);
    void send(patch);
  }

  async function send(patch: Patch) {
    try {
      if (Object.keys(patch).length > 0) {
        await update.mutateAsync({ id: bot.id, ...patch });
        // Done: a retry after the image failed does not send it again.
        baseRef.current = { name: patch.name ?? baseRef.current.name, icon: 'icon' in patch ? (patch.icon ?? null) : baseRef.current.icon, color: 'color' in patch ? (patch.color ?? null) : baseRef.current.color };
      }
      if (avatar.image !== null) await putAvatar.mutateAsync({ id: bot.id, png: avatar.image.png });
      else if (avatar.removed && bot.avatar !== null) await deleteAvatar.mutateAsync(bot.id);
    } catch (err) {
      if (!alive.current) return;
      // Deleted elsewhere meanwhile: nothing to edit (the list is read again by the hooks).
      if (isBotGone(err)) onClose();
      else {
        setBusy(false);
        setError(botErrorText(err, t));
      }
      return;
    }
    if (alive.current) onClose();
  }

  return (
    <Dialog title={t('bots.edit.title')} size="sm" busy={busy} onClose={onClose} onKeyDown={(e) => escapeClosesPopover(e, avatar)}>
      <form className={styles.body} onSubmit={submit} noValidate>
        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor="bot-edit">
            {t('bots.new.name')}
          </label>
          <div className={styles.nameRow}>
            <BotAvatarPicker draft={avatar} disabled={busy} />
            <TextInput
              id="bot-edit"
              value={name}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              maxLength={BOT_NAME_MAX * 2}
              invalid={error !== null}
              aria-describedby={error !== null ? 'bot-edit-hint bot-edit-error' : 'bot-edit-hint'}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
            />
          </div>
          <span id="bot-edit-hint" className={formStyles.hint}>
            {t('bots.edit.hint')}
          </span>
        </div>
        {avatar.problem !== null && (
          <div className={formStyles.error} role="alert">
            {avatar.problem}
          </div>
        )}
        {error !== null && (
          <div id="bot-edit-error" className={formStyles.error} role="alert">
            {error}
          </div>
        )}
        <ButtonRow className={formStyles.actions}>
          <Button onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" busy={busy} disabled={busy}>
            {t('bots.edit.confirm')}
          </Button>
        </ButtonRow>
      </form>
    </Dialog>
  );
}
