import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import type { BotRecord } from '../../api/types';
import { DeleteBotDialog } from './DeleteBotDialog';
import { NewBotDialog } from './NewBotDialog';
import { EditBotDialog } from './EditBotDialog';

// docs/design.md §76 「画面」. Storybook has no server: a request that is sent fails, so the dialogs' own checks are what the stories show.
const BOT: BotRecord = {
  id: 1,
  name: 'pr-watch',
  folder: 'pr-watch',
  display: '~/serpiff/bots/pr-watch',
  created_at: '2026-11-25T09:00:00Z',
  chat_id: 10,
  title: '',
  claude: null,
  schedule_alert: false,
  schedules: 0,
  icon: 'robot',
  color: 'blue',
  avatar: null,
};

const meta = {
  title: 'Develop/BotDialogs',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** `New bot`: Name (1 to 64 characters) and Purpose (1 to 1000, a box of a few lines). */
export const New: Story = {
  render: () => <NewBotDialog onCreated={fn()} onClose={fn()} />,
};

/** Create with nothing typed: the dialog says what is missing and sends nothing. */
export const NewNameRequired: Story = {
  render: () => <NewBotDialog onCreated={fn()} onClose={fn()} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.click(dialog.getByRole('button', { name: 'Create' }));
    await expect(await dialog.findByRole('alert')).toHaveTextContent('Enter a name.');
  },
};

/** A purpose over 1000 characters: the count and the warning say how many. */
export const NewPurposeTooLong: Story = {
  render: () => <NewBotDialog onCreated={fn()} onClose={fn()} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.type(dialog.getByLabelText('Name'), 'triage');
    await userEvent.click(dialog.getByLabelText('Purpose'));
    await userEvent.paste('p'.repeat(1001));
    await userEvent.click(dialog.getByRole('button', { name: 'Create' }));
    await expect(await dialog.findByRole('alert')).toHaveTextContent('The purpose can be up to 1000 characters (now 1001).');
  },
};

/** A purpose of several lines, past 8 tenths of the limit: the count shows under the box. */
export const NewPurposeMultiline: Story = {
  render: () => <NewBotDialog onCreated={fn()} onClose={fn()} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.click(dialog.getByLabelText('Purpose'));
    await userEvent.paste(`Sort the new issues.\nLabel them and ping the owner.\n${'More detail. '.repeat(65)}`);
    await expect(dialog.getByText(/^\d+\/1000$/)).toBeInTheDocument();
  },
};

/** `Edit…`: the display name and the avatar; the folder keeps its name. */
export const Edit: Story = {
  render: () => <EditBotDialog bot={BOT} onClose={fn()} />,
};

/** The avatar button opens the popover: 10 presets in 2 rows, 8 colours, `Choose image…`; a choice shows on the button at once. */
export const NewAvatarPopover: Story = {
  render: () => <NewBotDialog onCreated={fn()} onClose={fn()} />,
  play: async () => {
    const body = within(document.body);
    await userEvent.click(await body.findByRole('button', { name: 'Choose avatar' }));
    const popover = within(await body.findByRole('dialog', { name: 'Avatar' }));
    await userEvent.click(popover.getByRole('button', { name: 'Cat' }));
    await userEvent.click(popover.getByRole('button', { name: 'Pink' }));
    await expect(popover.getByRole('button', { name: 'Cat' })).toHaveAttribute('aria-pressed', 'true');
    await expect(popover.getByRole('button', { name: 'Pink' })).toHaveAttribute('aria-pressed', 'true');
    await expect(popover.queryByRole('button', { name: 'Remove image' })).toBeNull();
  },
};

/** A bot that has its own image: the popover offers `Remove image`. */
export const EditWithImage: Story = {
  render: () => <EditBotDialog bot={{ ...BOT, icon: 'cat', color: 'pink', avatar: '2026-11-30T09:00:00Z' }} onClose={fn()} />,
  play: async () => {
    const body = within(document.body);
    await userEvent.click(await body.findByRole('button', { name: 'Choose avatar' }));
    await expect(await body.findByRole('button', { name: 'Remove image' })).toBeInTheDocument();
  },
};

/** `Delete`: the folder stays by default. */
export const Delete: Story = {
  render: () => <DeleteBotDialog bot={BOT} onClose={fn()} />,
};

/** `Delete the folder too` turned on: the dialog says the memory goes with it. */
export const DeleteWithFolder: Story = {
  render: () => <DeleteBotDialog bot={BOT} onClose={fn()} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('alertdialog'));
    await userEvent.click(dialog.getByRole('checkbox', { name: 'Delete the folder too' }));
    await expect(dialog.getByTestId('bot-folder-note')).toHaveTextContent("deleted with the bot's memory");
  },
};
