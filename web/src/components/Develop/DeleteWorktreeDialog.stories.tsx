import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import type { DevelopSessionRow } from '../../lib/develop';
import { keys } from '../../api/queries';
import type { DevelopRemovalCheck } from '../../api/types';
import { DeleteWorktreeDialog } from './DeleteWorktreeDialog';

// docs/design.md §59 「削除」.
const session = {
  id: 1,
  repo_id: 1,
  kind: { type: 'local_branch', name: 'noi/fix-login' },
  worktree_path: '/Users/me/serpiff/workspaces/serpiff/fix-login',
  worktree_mode: 'develop',
  develop: true,
} as unknown as DevelopSessionRow['session'];

const ROW: DevelopSessionRow = { session, repoId: 1, isClone: false, deletable: true, name: 'fix-login', path: session.worktree_path, branch: 'noi/fix-login', claude: null, chatId: null, title: '', chatCount: 1, isFirst: true, removing: false, creatingKey: null };

const meta = {
  title: 'Develop/DeleteWorktreeDialog',
  component: DeleteWorktreeDialog,
  args: { row: ROW, onClose: fn() },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof DeleteWorktreeDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

// Storybook has no server: the answer of the removal check is seeded (no seed: the check is still being asked).
const check = (answer: DevelopRemovalCheck) => ({ queryData: [[keys.developRemovalCheck(1), answer]] as const });

/** The check is being asked: `Delete` cannot be pressed yet. */
export const Checking: Story = {};

/** The check found nothing: the folder goes, and the branch when it is pushed. */
export const Default: Story = { parameters: check({ blocker: null, message: null }) };

/** The check found uncommitted changes: the warning from the start, and `Delete anyway`. */
export const UncommittedChanges: Story = { parameters: check({ blocker: 'worktree_dirty', message: 'uncommitted changes' }) };

/** Commits only a detached HEAD holds. */
export const DetachedCommits: Story = { parameters: check({ blocker: 'detached_commits', message: 'detached' }) };

/** Git refused for another reason: what it said, and `Delete anyway`. */
export const Refused: Story = {
  parameters: check({ blocker: 'worktree_remove_refused', message: 'fatal: working trees containing submodules cannot be moved or removed' }),
};

/** Locked: not even `Delete anyway` removes it, so there is no delete button. */
export const Locked: Story = { parameters: check({ blocker: 'worktree_locked', message: 'locked' }) };

/** An adopted worktree: only the list entry goes; no check is asked. */
export const Adopted: Story = {
  args: { row: { ...ROW, session: { ...session, worktree_mode: 'external' } as DevelopSessionRow['session'] } },
};
