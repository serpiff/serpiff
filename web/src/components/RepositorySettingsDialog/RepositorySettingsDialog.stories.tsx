import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import { REPO, SETUP_SCRIPT } from '../../../.storybook/fixtures';
import { RepositorySettingsDialog } from './RepositorySettingsDialog';

const meta = {
  title: 'RepositorySettingsDialog/RepositorySettingsDialog',
  component: RepositorySettingsDialog,
  args: { repo: REPO, onClose: fn() },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof RepositorySettingsDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** No script set (docs/design.md §39): the empty textarea, what the script runs with, and the caution about code from pull requests. */
export const NoScript: Story = {};
/** A saved script, in monospace. */
export const WithScript: Story = { args: { repo: { ...REPO, setup_script: SETUP_SCRIPT } } };
/** docs/design.md §42: a saved number in `Managed worktrees` (empty follows the config default). */
export const WithManagedWorktrees: Story = {
  parameters: {
    queryData: [
      [
        keys.repoSettings(REPO.id),
        { viewed_patterns: '', viewed_patterns_auto: false, viewed_patterns_confirm: true, max_managed_worktrees: 5, auto_review_sessions: false, auto_review_sessions_since: null },
      ],
    ],
  },
};
/** A number outside 1–99: the message shows under the field and nothing is sent. */
export const ManagedWorktreesOutOfRange: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.type(c.getByLabelText('Managed worktrees'), '100');
    await userEvent.click(c.getByRole('button', { name: 'Save' }));
  },
};
/** The request is in flight: Save, Cancel and × are disabled. */
export const Saving: Story = {
  args: { repo: { ...REPO, setup_script: SETUP_SCRIPT } },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Save' }));
  },
};
/** docs/design.md §45: `Review requests` switched on (the server fills `auto_review_sessions_since`). */
export const AutoReviewSessionsOn: Story = {
  parameters: {
    queryData: [
      [
        keys.repoSettings(REPO.id),
        {
          viewed_patterns: '',
          viewed_patterns_auto: false,
          viewed_patterns_confirm: true,
          max_managed_worktrees: null,
          auto_review_sessions: true,
          auto_review_sessions_since: '2026-10-21T00:00:00Z',
        },
      ],
    ],
  },
};
