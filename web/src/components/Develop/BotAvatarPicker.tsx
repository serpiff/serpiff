import { useEffect, useRef } from 'react';

import { getToken } from '../../api/token';
import { useT } from '../../i18n';
import { BOT_COLORS, BOT_ICONS, botColorOf, botIconOf } from '../../lib/botAvatar';
import { Button } from '../Button/Button';
import { Popover } from '../Popover/Popover';
import { BotAvatar } from './BotAvatar';
import styles from './BotAvatarPicker.module.css';
import type { BotAvatarDraft } from './useBotAvatarDraft';

interface Props {
  draft: BotAvatarDraft;
  disabled?: boolean;
}

/**
 * The avatar button of New bot / Edit bot (docs/design.md §88): 36px, left of the Name. It opens a popover with the 10 presets (2 rows of 5), the 8
 * colours, `Choose image…` and, while there is an image, `Remove image`. A choice shows on the button at once; what is sent is the dialog's Create / Save.
 * (The image wins over the preset, so a preset or colour chosen while an image is on is kept for when the image is removed.)
 */
export function BotAvatarPicker({ draft, disabled = false }: Props) {
  const t = useT();
  const open = draft.popoverOpen;
  const setOpen = draft.setPopoverOpen;
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Whichever way the popover closed (Escape, a press on the button), the focus is on the button again.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) buttonRef.current?.focus();
    wasOpen.current = open;
  }, [open]);
  const fileRef = useRef<HTMLInputElement>(null);
  const icon = botIconOf(draft.icon);
  const color = botColorOf(draft.color);
  const preview = { id: 0, icon: draft.icon, color: draft.color, avatar: null };
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={styles.button}
        aria-label={t('bots.avatar.button')}
        title={t('bots.avatar.button')}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <BotAvatar bot={preview} size={36} src={draft.src} />
      </button>
      {open && (
        <Popover anchorRef={buttonRef} role="dialog" aria-label={t('bots.avatar.popover')} width="fit" onClose={() => setOpen(false)}>
          <div className={styles.panel}>
            <div className={styles.presets} role="group" aria-label={t('bots.avatar.icons')}>
              {BOT_ICONS.map((name) => (
                <button key={name} type="button" className={styles.preset} aria-label={t(`bots.avatar.icon.${name}`)} title={t(`bots.avatar.icon.${name}`)} aria-pressed={icon === name} autoFocus={icon === name} onClick={() => draft.setIcon(name)}>
                  <BotAvatar bot={{ id: 0, icon: name, color, avatar: null }} size={30} src={null} />
                </button>
              ))}
            </div>
            <div className={styles.colors} role="group" aria-label={t('bots.avatar.colors')}>
              {BOT_COLORS.map((name) => (
                <button
                  key={name}
                  type="button"
                  className={styles.swatch}
                  style={{ background: `var(--bot-tile-${name})` }}
                  aria-label={t(`bots.avatar.color.${name}`)}
                  title={t(`bots.avatar.color.${name}`)}
                  aria-pressed={color === name}
                  onClick={() => draft.setColor(name)}
                />
              ))}
            </div>
            <div className={styles.actions}>
              {/* The avatar routes need the launch token: without one (a plain `serpiffd serve`) they answer 403. */}
              {getToken() !== null && <Button onClick={() => fileRef.current?.click()}>{t('bots.avatar.chooseImage')}</Button>}
              {/* A chosen image not sent yet can always be taken off; the bot's own (on the server) needs the token for its DELETE. */}
              {(draft.image !== null || (draft.src !== null && getToken() !== null)) && <Button onClick={draft.removeImage}>{t('bots.avatar.removeImage')}</Button>}
            </div>
          </div>
        </Popover>
      )}
      {/* Outside the popover, so choosing a file (the panel losing focus) does not drop the input before it answers. */}
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className={styles.file}
        tabIndex={-1}
        aria-label={t('bots.avatar.chooseImage')}
        data-testid="bot-avatar-file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file !== undefined) void draft.chooseFile(file);
        }}
      />
    </>
  );
}
