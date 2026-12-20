import { useEffect, useRef, useState } from 'react';

import { botAvatarUrl } from '../../api/client';
import type { BotRecord } from '../../api/types';
import { useT } from '../../i18n';
import { DEFAULT_BOT_COLOR, DEFAULT_BOT_ICON } from '../../lib/botAvatar';
import { makeBotAvatarImage } from '../../lib/botAvatarImage';

/** What a bot dialog's avatar button holds before Create / Save (docs/design.md §88): the preset, the colour and the image (chosen, kept, or removed). */
export interface BotAvatarDraft {
  icon: string | null;
  color: string | null;
  /** The image chosen in this dialog, with the object URL its button shows. */
  image: { png: Blob; url: string } | null;
  /** The bot's own image was taken off (only an edit has one to take off). */
  removed: boolean;
  /** What the button draws as the image: the chosen one, else the bot's own unless taken off; `null` is the tile. */
  src: string | null;
  /** Why the file chosen last could not be used (shown in the dialog); `null` when none. */
  problem: string | null;
  setIcon: (icon: string) => void;
  setColor: (color: string) => void;
  /** A file was chosen: cropped and made a PNG, or refused with `problem`. */
  chooseFile: (file: File) => Promise<void>;
  removeImage: () => void;
  /** Whether the popover is open (held here so the dialog's Escape can close the popover first). */
  popoverOpen: boolean;
  setPopoverOpen: (open: boolean) => void;
  /** Closes the popover (the picker hands the focus back to the avatar button). */
  closePopover: () => void;
}

/** The state behind the avatar button of New bot and Edit bot; `bot` is the one being edited (none for New). */
export function useBotAvatarDraft(bot?: BotRecord): BotAvatarDraft {
  const t = useT();
  const [icon, setIcon] = useState<string | null>(bot?.icon ?? null);
  const [color, setColor] = useState<string | null>(bot?.color ?? null);
  const [image, setImage] = useState<{ png: Blob; url: string } | null>(null);
  const [removed, setRemoved] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  // Each choice or removal takes a number; an answer of the image work that is no longer the latest, or that comes after the dialog is gone, is dropped.
  const seq = useRef(0);
  const alive = useRef(true);

  // The object URL goes when the image is replaced or the dialog is gone.
  const urlRef = useRef<string | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (urlRef.current !== null) URL.revokeObjectURL(urlRef.current);
    };
  }, []);

  async function chooseFile(file: File) {
    const mine = ++seq.current;
    const made = await makeBotAvatarImage(file);
    if (!alive.current || mine !== seq.current) return;
    if (!made.ok) {
      setProblem(t(made.reason === 'too_big' ? 'bots.avatar.tooBig' : 'bots.avatar.decodeFailed'));
      return;
    }
    if (urlRef.current !== null) URL.revokeObjectURL(urlRef.current);
    const url = URL.createObjectURL(made.png);
    urlRef.current = url;
    setProblem(null);
    setImage({ png: made.png, url });
    setRemoved(false);
  }

  function removeImage() {
    seq.current += 1;
    if (urlRef.current !== null) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
    setImage(null);
    setProblem(null);
    setRemoved(true);
  }

  const own = bot !== undefined && bot.avatar !== null && !removed ? botAvatarUrl(bot.id, bot.avatar) : null;
  return {
    icon,
    color,
    image,
    removed,
    src: image?.url ?? own,
    problem,
    // The default is `null` (what is sent: "back to the default").
    setIcon: (v) => setIcon(v === DEFAULT_BOT_ICON ? null : v),
    setColor: (v) => setColor(v === DEFAULT_BOT_COLOR ? null : v),
    chooseFile,
    removeImage,
    popoverOpen,
    setPopoverOpen,
    closePopover: () => setPopoverOpen(false),
  };
}

/** The dialog's own Escape key (`Dialog`'s `onKeyDown`): with the popover open it closes the popover (the focus returns to the button), not the dialog and what was typed in it. */
export function escapeClosesPopover(e: KeyboardEvent, draft: Pick<BotAvatarDraft, 'popoverOpen' | 'closePopover'>): boolean {
  if (e.key !== 'Escape' || !draft.popoverOpen) return false;
  // IME composition: Escape cancels the conversion, not the popover (§48).
  if (e.isComposing || e.keyCode === 229) return false;
  e.preventDefault();
  draft.closePopover();
  return true;
}
