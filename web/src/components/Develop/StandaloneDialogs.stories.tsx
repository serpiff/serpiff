import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import type { StandaloneChat } from '../../api/types';
import { DeleteStandaloneDialog } from './DeleteStandaloneDialog';
import { RenameStandaloneDialog } from './RenameStandaloneDialog';

// docs/design.md §104 「画面」. Storybook has no server: a request that is sent fails, so the dialogs' own checks are what the stories show.
const CHAT: StandaloneChat = { id: 1, title: 'Compare the weather APIs', claude: null, last_active_at: '2026-12-13T09:00:00Z', created_at: '2026-12-13T08:00:00Z' };

const meta = {
  title: 'Develop/StandaloneDialogs',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** `Rename…`: the reader's name for the chat (1 to 64 characters), starting from the current one. */
export const Rename: Story = {
  render: () => <RenameStandaloneDialog chat={CHAT} onClose={fn()} />,
};

/** Rename with nothing typed: the dialog says what is missing and sends nothing. */
export const RenameNameRequired: Story = {
  render: () => <RenameStandaloneDialog chat={CHAT} onClose={fn()} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.clear(dialog.getByLabelText('Name'));
    await userEvent.click(dialog.getByRole('button', { name: 'Rename' }));
    await expect(await dialog.findByRole('alert')).toHaveTextContent('Enter a name.');
  },
};

/** A chat with no name yet: the field is empty and `New chat` is its placeholder. */
export const RenameUntitled: Story = {
  render: () => <RenameStandaloneDialog chat={{ ...CHAT, title: '' }} onClose={fn()} />,
};

/** `Delete`: the conversation, the files the chat made and its history go, and it cannot be undone. */
export const Delete: Story = {
  render: () => <DeleteStandaloneDialog chat={CHAT} onClose={fn()} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('alertdialog'));
    await expect(dialog.getByText(/files the chat made and its history/)).toBeInTheDocument();
  },
};
