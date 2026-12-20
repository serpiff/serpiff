import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';

import { REPO } from '../../../.storybook/fixtures';
import { RelocateCloneDialog } from './RelocateCloneDialog';

const meta = {
  title: 'RelocateCloneDialog/RelocateCloneDialog',
  component: RelocateCloneDialog,
  args: { repo: REPO, onClose: fn() },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof RelocateCloneDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
/** Locate with no path typed: the error line (a server failure shows the same way, with the server's message). */
export const EmptyPath: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Locate' }));
  },
};
/** The request is in flight: Locate, Cancel and close are disabled. */
export const Locating: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByPlaceholderText('/path/to/repo'));
    await userEvent.paste('/Users/me/dev/repo/serpiff-moved');
    await userEvent.click(canvas.getByRole('button', { name: 'Locate' }));
  },
};
