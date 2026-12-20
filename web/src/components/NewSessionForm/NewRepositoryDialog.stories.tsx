import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';

import { NewRepositoryDialog } from './NewRepositoryDialog';

const meta = {
  title: 'NewSessionForm/NewRepositoryDialog',
  component: NewRepositoryDialog,
  args: { onClose: fn(), onAdded: fn() },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof NewRepositoryDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
/** Add with no path typed. */
export const EmptyPath: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Add' }));
  },
};
/** The registration request is in flight: Add reads "Adding…" and Cancel / close are disabled. */
export const Adding: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByPlaceholderText('/path/to/repo'));
    await userEvent.paste('/Users/me/dev/repo/serpiff');
    await userEvent.click(canvas.getByRole('button', { name: 'Add' }));
  },
};

/** `Clone from URL` (docs/design.md §78): the destination under Clone into follows the URL. */
export const CloneFromUrl: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('radio', { name: 'Clone from URL' }));
    await userEvent.type(canvas.getByLabelText('URL'), 'noi/sibot');
    await userEvent.type(canvas.getByLabelText('Clone into'), '/Users/me/dev/repo');
  },
};
