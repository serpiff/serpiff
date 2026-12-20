import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import type { LookAroundForm } from '../../lib/botLookAround';
import { LookAroundDialogView, type LookAroundDialogViewProps } from './LookAroundDialog';

// docs/design.md §84. Storybook has no server: the dialog's view takes what it shows as props, and the stories hold the form themselves.
const NOW = new Date(2026, 10, 28, 21, 0);
const LAST_AT = new Date(2026, 10, 28, 13, 0).toISOString();
const FOCUS = 'Anything waiting on your owner: reviews asked of them, failing checks on their work, questions put to them, follow-ups they promised.';
const OFF: LookAroundForm = { enabled: false, every: 'weekdays_9_13', focus: FOCUS };

const base: Omit<LookAroundDialogViewProps, 'form' | 'onForm'> = {
  botName: 'triage-bot',
  loadError: null,
  edited: true,
  last: { last_at: LAST_AT, last_outcome: 'ok', last_suggestions: 2, error: null },
  saveError: null,
  runLine: null,
  running: false,
  busy: false,
  now: NOW,
  onRunNow: fn(),
  onSave: fn(),
  onClose: fn(),
};

/** The dialog with a form of its own, as the owner edits it. */
function Edited(props: Partial<LookAroundDialogViewProps> & { start: LookAroundForm | undefined }) {
  const { start, ...rest } = props;
  const [form, setForm] = useState(start);
  return <LookAroundDialogView {...base} {...rest} form={form} onForm={setForm} />;
}

const meta = {
  title: 'Develop/LookAroundDialog',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** Off, as it starts: nothing runs until the owner turns it on. */
export const Off: Story = {
  render: () => <Edited start={OFF} edited={false} last={{ last_at: null, last_outcome: null, last_suggestions: null, error: null }} />,
};

/** On at the default frequency, with the last look's suggestions. */
export const On: Story = {
  render: () => <Edited start={{ ...OFF, enabled: true }} edited={false} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await expect(dialog.getByText('Last: 11/28 13:00, 2 suggestions')).toBeInTheDocument();
    await userEvent.click(dialog.getByLabelText('Weekdays every 2 hours, 9:00 to 19:00'));
    await expect(dialog.getByLabelText('Weekdays every 2 hours, 9:00 to 19:00')).toBeChecked();
  },
};

/** What to watch for is empty: Save is off, with the reason. */
export const FocusEmpty: Story = {
  render: () => <Edited start={{ ...OFF, enabled: true, focus: '' }} />,
};

/** The last look failed. */
export const LastFailed: Story = {
  render: () => <Edited start={{ ...OFF, enabled: true }} edited={false} last={{ last_at: LAST_AT, last_outcome: 'failed', last_suggestions: null, error: 'timeout' }} />,
};

/** "Look around now" was refused: the bot is busy. */
export const RunBusy: Story = {
  render: () => <Edited start={{ ...OFF, enabled: true }} edited={false} runLine={{ text: 'The bot is busy (answering, waiting for a permission, rewinding, or open in another Claude). Try again in a moment.', error: true }} />,
};

/** A look around is starting. */
export const Running: Story = {
  render: () => <Edited start={{ ...OFF, enabled: true }} edited={false} running />,
};

/** The setting is being read. */
export const Loading: Story = {
  render: () => <Edited start={undefined} last={undefined} />,
};

/** Reading the setting failed. */
export const LoadFailed: Story = {
  render: () => <Edited start={undefined} last={undefined} loadError="Couldn't read the setting (HTTP 500)" />,
};
