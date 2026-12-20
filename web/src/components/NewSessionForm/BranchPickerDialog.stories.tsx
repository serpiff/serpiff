import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { BranchPickerEntry, BranchPickerResponse } from '../../api/types';
import { BranchPickerDialog } from './BranchPickerDialog';

const REPO_ID = 1;

const entry = (n: number, over: Partial<BranchPickerEntry> = {}): BranchPickerEntry => ({
  name: `feature/branch-${n}`,
  head_sha: String(n).padStart(40, 'a'),
  committed_at: `2026-10-0${(n % 5) + 1}T09:00:00+09:00`,
  subject: `Work on branch ${n}`,
  worktree: null,
  session_id: null,
  ...over,
});

const MIXED: BranchPickerResponse = {
  branches: [
    entry(1, {
      name: 'mika/restore-tabs',
      subject: 'Restore terminal tabs after a restart',
      worktree: {
        path: '/Users/me/dev/review/restore-tabs',
        display_path: '~/dev/review/restore-tabs',
      },
    }),
    entry(2, { name: 'noi/i49-worktree-suggest', session_id: 7 }),
    entry(3, { name: 'main', subject: 'Merge pull request #420' }),
  ],
  total: 3,
};

const meta = {
  title: 'NewSessionForm/BranchPickerDialog',
  component: BranchPickerDialog,
  args: { repoId: REPO_ID, initialQuery: '', selectAll: true, onClose: fn(), onSubmit: fn(), onOpenSession: fn() },
  argTypes: { repoId: { control: false } },
  parameters: {
    layout: 'fullscreen',
    queryData: [[keys.branchPicker(REPO_ID), MIXED]],
  },
} satisfies Meta<typeof BranchPickerDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A branch with a worktree shows `⎇ path`; one with a session says "created". */
export const Default: Story = {};
/** Cut at 20 of 47: the heading says so. */
export const Truncated: Story = {
  parameters: {
    queryData: [
      [
        keys.branchPicker(REPO_ID),
        { branches: Array.from({ length: 20 }, (_, i) => entry(i + 1)), total: 47 },
      ],
    ],
  },
};
export const NoBranches: Story = {
  parameters: { queryData: [[keys.branchPicker(REPO_ID), { branches: [], total: 0 }]] },
};
export const Loading: Story = { parameters: { queryData: [] } };
export const LoadFailed: Story = {
  parameters: { queryData: [[keys.branchPicker(REPO_ID), new ApiError(500, 'git failed')]] },
};

const INPUT = 'Filter branches or enter a name';

/** Opens with the input focused (not the dialog itself). */
export const InputFocused: Story = {
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('textbox', { name: INPUT })).toHaveFocus();
  },
};
/** A typed character opens it with that character in the input. */
export const OpenedByTyping: Story = {
  args: { initialQuery: 'm', selectAll: false },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('textbox', { name: INPUT })).toHaveValue('m');
  },
};
/** A case-insensitive substring of the name: `TABS` keeps `mika/restore-tabs` only. */
export const Filtered: Story = {
  args: { initialQuery: 'TABS', selectAll: false },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByRole('button', { name: /branch / })).toHaveLength(1);
  },
};
/** Nothing matches: Enter uses the typed name (for a branch older than the list). */
export const NoMatches: Story = {
  args: { initialQuery: 'old/branch', selectAll: false },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('No matches. Press Enter to use "old/branch".')).toBeInTheDocument();
  },
};
/** Enter confirms the typed name (trimmed). */
export const ConfirmWithEnter: Story = {
  args: { initialQuery: '', selectAll: false },
  play: async ({ canvasElement, args }) => {
    await userEvent.type(within(canvasElement).getByRole('textbox', { name: INPUT }), '  old/branch {Enter}');
    await expect(args.onSubmit).toHaveBeenCalledWith('old/branch');
  },
};
/** Confirming an empty input empties the field (`''`). */
export const ConfirmEmpty: Story = {
  args: { initialQuery: 'main', selectAll: true },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.clear(canvas.getByRole('textbox', { name: INPUT }));
    await userEvent.click(canvas.getByRole('button', { name: 'OK' }));
    await expect(args.onSubmit).toHaveBeenCalledWith('');
  },
};
