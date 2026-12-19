import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import type { DevelopMovePlan } from '../../api/types';
import { MoveToDevelopDialog } from './MoveToDevelopDialog';

// docs/design.md §59 「Review のセッションを Develop へ移す」.
const PLAN: DevelopMovePlan = {
  action: 'move',
  branch: 'noi/fix-login',
  upstream: 'origin/noi/fix-login',
  existing_worktree: null,
  existing_worktree_display: null,
  default_name: 'noi-fix-login',
  dest_dir_display: '~/serpiff/workspaces/serpiff',
  refusal: null,
};
const PR = { id: 5, kind: { type: 'pull_request', number: 123 }, title: 'Fix login redirect' } as const;
const BRANCH = { id: 6, kind: { type: 'local_branch', name: 'noi/fix-login' }, title: null } as const;

const meta = {
  title: 'Develop/MoveToDevelopDialog',
  component: MoveToDevelopDialog,
  args: { session: PR, plan: PLAN, onClose: fn() },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof MoveToDevelopDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A PR: its number and title, the branch with its upstream, and where the worktree is made. */
export const Default: Story = {};

/** A branch session, which has no upstream here. */
export const BranchSession: Story = {
  args: { session: BRANCH, plan: { ...PLAN, upstream: null } },
};

/** Change name opens the Name field. */
export const NameOpen: Story = {
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.click(dialog.getByRole('button', { name: 'Change name' }));
    await expect(dialog.getByLabelText('Name')).toHaveValue('noi-fix-login');
  },
};

/** The branch is checked out in another worktree: that one is used, so there is no Name. */
export const ExistingWorktree: Story = {
  args: { plan: { ...PLAN, action: 'adopt', existing_worktree: '/Users/me/dev/serpiff-fix', existing_worktree_display: '~/dev/serpiff-fix' } },
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await expect(dialog.getByText('~/dev/serpiff-fix (already has this branch)')).toBeInTheDocument();
    await expect(dialog.queryByRole('button', { name: 'Change name' })).toBeNull();
  },
};

/** The plan already says why it can't move: the sentence is shown and the button is off. */
export const Refused: Story = {
  args: { plan: { ...PLAN, refusal: { code: 'worktree_dirty', message: 'The worktree has changes' } } },
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await expect(await dialog.findByRole('alert')).toHaveTextContent('uncommitted changes');
    await expect(dialog.getByRole('button', { name: 'Move to Develop' })).toBeDisabled();
  },
};

/** A fork's PR: the branch is not decided, so only the refusal is shown. */
export const ForkPr: Story = {
  args: { plan: { ...PLAN, branch: null, upstream: null, default_name: '', refusal: { code: 'fork_pr', message: 'fork' } } },
};

/** The branch is in another review session's slot: the slot's path is in the sentence. */
export const BranchInSlot: Story = {
  args: {
    plan: {
      ...PLAN,
      refusal: { code: 'branch_in_slot', message: 'x', path: '/Users/me/slots/3', display_path: '~/slots/3' },
    },
  },
};

/** Another session already has the worktree: it can be opened from here. */
export const SessionExists: Story = {
  args: { plan: { ...PLAN, refusal: { code: 'session_already_exists', message: 'x', existing_session_id: 41 } } },
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await expect(dialog.getByRole('button', { name: 'Open that session' })).toBeEnabled();
  },
};
