// The values a bot's avatar can take (docs/design.md §88). Pure, so the avatar, its picker and their tests share them.

/** The presets, in the picker's order (2 rows of 5); the first is the default. */
export const BOT_ICONS = ['robot', 'watcher', 'clock', 'reviewer', 'cat', 'writer', 'researcher', 'messenger', 'librarian', 'github'] as const;
export type BotIcon = (typeof BOT_ICONS)[number];

/** The tile colours, in the picker's order; the last is the default. */
export const BOT_COLORS = ['blue', 'green', 'orange', 'purple', 'pink', 'teal', 'red', 'gray'] as const;
export type BotColor = (typeof BOT_COLORS)[number];

export const DEFAULT_BOT_ICON: BotIcon = 'robot';
export const DEFAULT_BOT_COLOR: BotColor = 'gray';

/** The preset to draw: a value this build does not know (an older or newer server) is the default. */
export function botIconOf(icon: string | null | undefined): BotIcon {
  return (BOT_ICONS as readonly string[]).includes(icon ?? '') ? (icon as BotIcon) : DEFAULT_BOT_ICON;
}

/** The tile colour to draw, likewise. */
export function botColorOf(color: string | null | undefined): BotColor {
  return (BOT_COLORS as readonly string[]).includes(color ?? '') ? (color as BotColor) : DEFAULT_BOT_COLOR;
}
