import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import { OpenInNewWindowButton } from './OpenInNewWindowButton';

// docs/design.md §89 「画面の中の入口」.
const meta = {
  title: 'AppModeToggle/OpenInNewWindowButton',
  component: OpenInNewWindowButton,
  args: { mode: 'review', onOpen: fn() },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, background: 'var(--panel-bg)', color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof OpenInNewWindowButton>;

export default meta;
type Story = StoryObj<typeof meta>;

/** In Review the button opens Develop in a new window. */
export const InReview: Story = {
  play: async ({ canvasElement, args }) => {
    const button = within(canvasElement).getByRole('button', { name: 'Open Develop in New Window' });
    await userEvent.click(button);
    await expect(args.onOpen).toHaveBeenCalled();
  },
};

/** In Develop it opens Review. */
export const InDevelop: Story = {
  args: { mode: 'develop' },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('button', { name: 'Open Review in New Window' })).toBeVisible();
  },
};
