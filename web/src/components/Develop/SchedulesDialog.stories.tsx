import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import type { BotSchedule, ScheduleRun } from '../../api/types';
import { SchedulesDialogView, type SchedulesDialogViewProps } from './SchedulesDialog';

// docs/design.md §77. Storybook has no server: the dialog's view takes what it shows as props.
const NOW = new Date(2026, 10, 28, 8, 0);

const run = (id: number, patch: Partial<ScheduleRun> = {}): ScheduleRun => ({
  id,
  outcome: 'ok',
  due: '2026-11-28 09:00',
  manual: false,
  started_at: '2026-11-28T00:00:00Z',
  ended_at: '2026-11-28T00:01:00Z',
  reason: null,
  denials: [],
  ...patch,
});

const schedule = (id: number, patch: Partial<BotSchedule> = {}): BotSchedule => ({
  id,
  kind: 'weekdays',
  minute: 0,
  hour: 9,
  weekday: null,
  once_at: null,
  prompt: 'Look at the open PRs that wait for review and tell me which ones are stuck',
  enabled: true,
  consecutive_failures: 0,
  next_due: '2026-11-29 09:00',
  running: false,
  last_run: run(id, { outcome: 'no_reply' }),
  ...patch,
});

const SEVERAL: BotSchedule[] = [
  schedule(1),
  schedule(2, { kind: 'hourly', minute: 15, hour: null, prompt: 'Look for failing CI runs', enabled: false, next_due: null, consecutive_failures: 5, last_run: run(2, { outcome: 'failed', reason: 'timeout', due: '2026-11-27 18:15' }) }),
  schedule(3, { kind: 'weekly', weekday: 1, prompt: 'Write the weekly summary into memory', running: true, last_run: run(3, { outcome: null, ended_at: null, due: '2026-11-28 08:00' }) }),
  schedule(4, { kind: 'once', hour: null, once_at: '2026-11-30T09:00', minute: 0, prompt: 'Remind me about the release', next_due: '2026-11-30 09:00', last_run: null }),
  schedule(5, { kind: 'daily', hour: 18, prompt: 'Tidy SOUL.md', last_run: run(5, { outcome: 'denied', due: '2026-11-27 18:00' }) }),
];

const base: SchedulesDialogViewProps = {
  botName: 'pr-watch',
  view: { kind: 'list' },
  schedules: [],
  loadError: null,
  runs: undefined,
  runsError: null,
  note: null,
  busyId: null,
  formBusy: false,
  formError: null,
  now: NOW,
  onClose: fn(),
  onAdd: fn(),
  onEdit: fn(),
  onHistory: fn(),
  onBack: fn(),
  onToggle: fn(),
  onRunNow: fn(),
  onDelete: fn(),
  onSubmit: fn(),
};

const meta = {
  title: 'Develop/SchedulesDialog',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** No schedule yet. */
export const Empty: Story = {
  render: () => <SchedulesDialogView {...base} />,
};

/** The list is being read. */
export const Loading: Story = {
  render: () => <SchedulesDialogView {...base} schedules={undefined} />,
};

/** Five schedules: a weekday one that had nothing to report, an hourly one that is off after 5 failures, a weekly one that is running, a `once`, and one that was refused something. */
export const Several: Story = {
  render: () => <SchedulesDialogView {...base} schedules={SEVERAL} />,
};

/** Run now was refused because the bot is busy. */
export const RunNowBusy: Story = {
  render: () => <SchedulesDialogView {...base} schedules={SEVERAL} note={{ text: 'The bot is busy (answering, waiting for a permission, rewinding, or open in another Claude). Try again in a moment.', tone: 'warn' }} />,
};

/** The 10th schedule is in: Add is off, with the reason. */
export const Full: Story = {
  render: () => <SchedulesDialogView {...base} schedules={Array.from({ length: 10 }, (_, i) => schedule(i + 1, { prompt: `Schedule number ${i + 1}` }))} />,
};

/** Delete asks inline first. */
export const DeleteConfirm: Story = {
  render: () => <SchedulesDialogView {...base} schedules={SEVERAL.slice(0, 2)} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.click(dialog.getByRole('button', { name: 'Actions for Weekdays 9:00' }));
    await userEvent.click(await within(document.body).findByRole('menuitem', { name: 'Delete' }));
    await expect(await dialog.findByText('Delete this schedule?')).toBeInTheDocument();
  },
};

/** Add: the kind picks the fields. */
export const FormAdd: Story = {
  render: () => <SchedulesDialogView {...base} view={{ kind: 'form', schedule: null }} />,
};

/** Add a `once`: a date (today to a year on; it starts at the next whole hour) and the time as an hour and a minute select. */
export const FormOnce: Story = {
  render: () => <SchedulesDialogView {...base} view={{ kind: 'form', schedule: null }} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.selectOptions(dialog.getByLabelText('When'), 'once');
    await expect(dialog.getByLabelText('Hour')).toBeInTheDocument();
  },
};

/** A `once` on a past date: the form refuses it, at the date. */
export const FormOncePast: Story = {
  render: () => <SchedulesDialogView {...base} view={{ kind: 'form', schedule: null }} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.selectOptions(dialog.getByLabelText('When'), 'once');
    await userEvent.type(dialog.getByLabelText('Date'), '2020-01-01');
    await userEvent.click(dialog.getByLabelText('What to send'));
    await userEvent.paste('Remind me');
    await userEvent.click(dialog.getByRole('button', { name: 'Add' }));
    await expect(await dialog.findByRole('alert')).toHaveTextContent('Pick a time in the future.');
  },
};

/** Edit a `once`: the date and the time fill from it. */
export const FormEditOnce: Story = {
  render: () => <SchedulesDialogView {...base} view={{ kind: 'form', schedule: SEVERAL[3] }} />,
};

/** Add with nothing typed: the form says what is missing and sends nothing. */
export const FormPromptRequired: Story = {
  render: () => <SchedulesDialogView {...base} view={{ kind: 'form', schedule: null }} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.click(dialog.getByRole('button', { name: 'Add' }));
    await expect(await dialog.findByRole('alert')).toHaveTextContent('Enter what to send.');
  },
};

/** A prompt over 1000 characters: the count and the warning say how many. */
export const FormPromptTooLong: Story = {
  render: () => <SchedulesDialogView {...base} view={{ kind: 'form', schedule: null }} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.click(dialog.getByLabelText('What to send'));
    await userEvent.paste('p'.repeat(1001));
    await userEvent.click(dialog.getByRole('button', { name: 'Add' }));
    await expect(await dialog.findByRole('alert')).toHaveTextContent('What to send can be up to 1000 characters (now 1001).');
  },
};

/** Edit a weekly schedule, with the server's 400 message under the form. */
export const FormEditRefused: Story = {
  render: () => <SchedulesDialogView {...base} view={{ kind: 'form', schedule: SEVERAL[2] }} formError="Can't save this schedule: once_at must be within a year" />,
};

/** The history of a schedule: one by hand, one that failed, one refused something, one skipped. */
export const History: Story = {
  render: () => (
    <SchedulesDialogView
      {...base}
      view={{ kind: 'history', schedule: SEVERAL[0] }}
      runs={[
        run(5, { outcome: 'denied', manual: true, denials: [{ tool: 'Edit', target: 'SOUL.md' }, { tool: 'Bash', target: 'touch t.txt' }] }),
        run(4, { outcome: 'failed', reason: 'exited: code 1', due: '2026-11-27 09:00' }),
        run(3, { outcome: 'no_reply', due: '2026-11-26 09:00' }),
        run(2, { outcome: 'skipped_missed', due: '2026-11-25 09:00' }),
        run(1, { outcome: 'ok', due: '2026-11-24 09:00' }),
      ]}
    />
  ),
};

/** A schedule that has not run yet. */
export const HistoryEmpty: Story = {
  render: () => <SchedulesDialogView {...base} view={{ kind: 'history', schedule: SEVERAL[3] }} runs={[]} />,
};
