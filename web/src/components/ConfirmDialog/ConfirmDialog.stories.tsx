import { useEffect } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import type { Meta, StoryObj } from '@storybook/react-vite';

import { confirmAction } from '../../lib/tauri';
import { ConfirmDialog } from './ConfirmDialog';

/** Mounts the dialog and asks `questions` once it is there (the queue declines until a host is mounted, §48). */
function Asker({ questions }: { questions: string[] }) {
  useEffect(() => {
    for (const q of questions) void confirmAction(q);
  }, [questions]);
  return <ConfirmDialog />;
}

const meta = {
  title: 'Components/ConfirmDialog',
  component: ConfirmDialog,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof ConfirmDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const ONE = ['Delete this session?'];
const LONG = [
  'The worktree has uncommitted changes:\n/Users/someone/serpiff/workspaces/a-very-long-repository-name/i1425-a-long-worktree-name-without-breaks\n\nDelete it anyway?',
];
const QUEUED = ['First question?', 'Second question, shown after the first is answered.'];

/** A one-line question: OK (danger) has the focus, so Enter confirms. */
export const Short: Story = {
  render: () => <Asker questions={ONE} />,
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    const ok = await body.findByRole('button', { name: 'OK' });
    await waitFor(() => expect(ok).toHaveFocus());
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(body.queryByRole('alertdialog')).toBeNull());
  },
};

/** Line breaks are kept and a long path wraps inside the dialog. */
export const MultiLine: Story = { render: () => <Asker questions={LONG} /> };

/** Two questions asked together: the second appears when the first is answered. */
export const Queued: Story = { render: () => <Asker questions={QUEUED} /> };
