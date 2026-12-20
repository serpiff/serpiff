import { useState } from 'react';
import type { ReactNode } from 'react';

import { botAvatarUrl } from '../../api/client';
import type { BotRecord } from '../../api/types';
import { botColorOf, botIconOf } from '../../lib/botAvatar';
import type { BotIcon } from '../../lib/botAvatar';
import { CatIcon } from '../Icons/CatIcon';
import { ClockIcon } from '../Icons/ClockIcon';
import { EditIcon } from '../Icons/EditIcon';
import { EyeIcon } from '../Icons/EyeIcon';
import { LibrarianIcon } from '../Icons/LibrarianIcon';
import { MessengerIcon } from '../Icons/MessengerIcon';
import { PrOpenIcon } from '../Icons/PrOpenIcon';
import { ReviewIcon } from '../Icons/ReviewIcon';
import { RobotIcon } from '../Icons/RobotIcon';
import { SearchIcon } from '../Icons/SearchIcon';
import styles from './BotAvatar.module.css';

const GLYPHS: Record<BotIcon, ReactNode> = {
  robot: <RobotIcon size={16} />,
  watcher: <EyeIcon size={16} />,
  clock: <ClockIcon size={16} />,
  reviewer: <ReviewIcon size={16} />,
  cat: <CatIcon size={16} />,
  writer: <EditIcon size={16} />,
  researcher: <SearchIcon size={16} />,
  messenger: <MessengerIcon size={16} />,
  librarian: <LibrarianIcon size={16} />,
  github: <PrOpenIcon size={16} />,
};

export type BotAvatarSource = Pick<BotRecord, 'id' | 'icon' | 'color' | 'avatar'>;

interface Props {
  bot: BotAvatarSource;
  /** The side in px. */
  size: number;
  /**
   * The image to show instead of the bot's own (a dialog's choice not sent yet); `null` forces the tile. Left out, the image is the bot's
   * (`/api/bots/{id}/avatar`, read again when `avatar` changes) if it has one.
   */
  src?: string | null;
}

/**
 * A bot's avatar (docs/design.md §88): its own image if it has one, else a colour tile with a preset's line drawing (white, in the middle
 * 60%). An image that fails to load falls back to the tile; an unknown preset or colour is the default (robot, gray). Its `alt` is empty:
 * the name is beside it. Not `loading="lazy"`: the list is short, and a late image would make the row jump.
 */
export function BotAvatar({ bot, size, src }: Props) {
  const url = src !== undefined ? src : bot.avatar !== null ? botAvatarUrl(bot.id, bot.avatar) : null;
  // The URL that failed, so a new image (another URL) is tried again.
  const [failed, setFailed] = useState<string | null>(null);
  if (url !== null && failed !== url) {
    return <img className={styles.img} src={url} alt="" width={size} height={size} data-bot-avatar="image" onError={() => setFailed(url)} />;
  }
  const icon = botIconOf(bot.icon);
  const color = botColorOf(bot.color);
  return (
    <svg className={styles.tile} viewBox="0 0 40 40" width={size} height={size} aria-hidden="true" focusable="false" data-bot-avatar="tile" data-icon={icon} data-color={color}>
      <rect width="40" height="40" rx="8.8" style={{ fill: `var(--bot-tile-${color})` }} />
      <g transform="translate(8 8) scale(1.5)" style={{ color: 'var(--bot-avatar-fg)' }}>
        {GLYPHS[icon]}
      </g>
    </svg>
  );
}
