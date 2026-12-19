import type { Meta, StoryObj } from '@storybook/react-vite';

import { BOT_COLORS, BOT_ICONS } from '../../lib/botAvatar';
import { BotAvatar } from './BotAvatar';

// docs/design.md §88: the avatar of a bot, in the sizes it is shown (16, 20, 28, 36) and every preset in every colour.
const meta = {
  title: 'Develop/BotAvatar',
  component: BotAvatar,
  parameters: { layout: 'padded' },
  args: { bot: { id: 1, icon: 'robot', color: 'gray', avatar: null }, size: 28 },
} satisfies Meta<typeof BotAvatar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

/** The sizes where it is shown: the bell list (16), the chat header (20), a row of Bots (28), the dialogs' button (36). */
export const Sizes: Story = {
  render: (args) => (
    <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
      {[16, 20, 28, 36, 40].map((size) => (
        <BotAvatar key={size} bot={{ ...args.bot, icon: 'cat', color: 'pink' }} size={size} />
      ))}
    </div>
  ),
};

/** The 10 presets (columns) in the 8 colours (rows); the tile's line is white in both themes. */
export const AllPresetsAllColors: Story = {
  render: () => (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(10, 40px)', gap: 8 }}>
      {BOT_COLORS.flatMap((color) => BOT_ICONS.map((icon) => <BotAvatar key={`${color}-${icon}`} bot={{ id: 1, icon, color, avatar: null }} size={40} />))}
    </div>
  ),
};

/** A value this build does not know is drawn as the default (robot, gray). */
export const UnknownValues: Story = {
  args: { bot: { id: 1, icon: 'dragon', color: 'chartreuse', avatar: null } },
};

/** The bot's own image that cannot be read falls back to the tile (Storybook has no server, so it fails at once). */
export const ImageFailsToLoad: Story = {
  args: { bot: { id: 1, icon: 'librarian', color: 'teal', avatar: '2026-11-30T09:00:00Z' } },
};
