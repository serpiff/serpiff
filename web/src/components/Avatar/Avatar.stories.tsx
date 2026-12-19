import type { Meta, StoryObj } from '@storybook/react-vite';

import { Avatar } from './Avatar';

// An inline SVG instead of a github.com URL, so the story renders offline.
const SAMPLE_AVATAR =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20" fill="#8250df"/><circle cx="10" cy="8" r="4" fill="#fff"/><rect x="4" y="13" width="12" height="7" rx="3" fill="#fff"/></svg>',
  );

const meta = {
  title: 'Components/Avatar',
  component: Avatar,
  args: { author: { login: 'octocat', avatar_url: SAMPLE_AVATAR, bot: false } },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Avatar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const User: Story = {};
export const Bot: Story = { args: { author: { login: 'dependabot', avatar_url: SAMPLE_AVATAR, bot: true } } };
/** A deleted GitHub account: login "ghost" and an empty `avatar_url`. */
export const Ghost: Story = { args: { author: { login: 'ghost', avatar_url: '', bot: false } } };
export const GhostBot: Story = { args: { author: { login: 'ghost', avatar_url: '', bot: true } } };
