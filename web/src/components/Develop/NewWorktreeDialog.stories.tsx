import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import { OTHER_REPO, REPO, SESSION_BRANCH } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { DevelopTarget } from '../../api/types';
import { ApiError } from '../../api/client';
import { NewWorktreeDialog } from './NewWorktreeDialog';

// docs/design.md §59 「作成」「`Branch` の判定」. Storybook has no server: the answers of `develop/target` are seeded
// under the key of the input a story types (the dialog asks 300ms after typing stops).
const NONE = { worktree: null, pull_request: null, path_exists: false, existing_session_id: null };
const target = (branch: string, t: Partial<DevelopTarget> & Pick<DevelopTarget, 'kind'>): DevelopTarget => ({ branch, ...NONE, ...t });
const PR = { number: 42, title: 'Restore the open tabs on launch' };
const seed = (mode: 'branch' | 'pr', value: string, answer: DevelopTarget | ApiError) =>
  [keys.developTarget(REPO.id, mode, value), answer] as const;

const meta = {
  title: 'Develop/NewWorktreeDialog',
  component: NewWorktreeDialog,
  args: { onClose: fn(), onCreated: fn(), onCreating: fn() },
  parameters: {
    layout: 'fullscreen',
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), []],
    ],
  },
} satisfies Meta<typeof NewWorktreeDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** New: Branch first; Base starts on origin/<default branch>. */
export const Default: Story = {};

/** Name is Branch with `/` turned into `-`, shown in the path line. */
export const NameFromBranch: Story = {
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.type(dialog.getByLabelText('Branch or PR'), 'noi/fix-login');
    await expect(dialog.getByText(/Created at .*\/noi-fix-login$/)).toBeInTheDocument();
  },
};

/** Change name opens the Name field; once typed in, it no longer follows Branch. */
export const NameChangedByHand: Story = {
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.type(dialog.getByLabelText('Branch or PR'), 'noi/fix-login');
    await userEvent.click(dialog.getByRole('button', { name: 'Change name' }));
    await userEvent.clear(dialog.getByLabelText('Name'));
    await userEvent.type(dialog.getByLabelText('Name'), 'login');
    await userEvent.type(dialog.getByLabelText('Branch or PR'), '-2');
    await expect(dialog.getByLabelText('Name')).toHaveValue('login');
  },
};

/** A name that is not allowed is refused before the server is asked. */
export const InvalidName: Story = {
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.type(dialog.getByLabelText('Branch or PR'), 'noi/fix');
    await userEvent.click(dialog.getByRole('button', { name: 'Change name' }));
    await userEvent.clear(dialog.getByLabelText('Name'));
    await userEvent.type(dialog.getByLabelText('Name'), 'a b');
    await userEvent.click(dialog.getByRole('button', { name: 'Create' }));
    await expect(await dialog.findByRole('alert')).toHaveTextContent('Name can use letters');
  },
};

/** Types into Branch and waits for the line the server's answer gives. */
async function typeBranch(value: string, line: RegExp) {
  const dialog = within(await within(document.body).findByRole('dialog'));
  await userEvent.type(dialog.getByLabelText('Branch or PR'), value);
  await expect(await dialog.findByText(line)).toBeInTheDocument();
  return dialog;
}

/** An existing worktree has the branch checked out: it is used as it is (Base and the path row go; Open). */
export const ExistingWorktree: Story = {
  parameters: {
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), []],
      seed('branch', 'noi/restore-tabs', target('noi/restore-tabs', { kind: 'worktree', worktree: { path: '/Users/me/dev/review/restore-tabs', display_path: '~/dev/review/restore-tabs', session_id: null } })),
    ],
  },
  play: async () => {
    const dialog = await typeBranch('noi/restore-tabs', /Uses the existing worktree: ~\/dev\/review\/restore-tabs/);
    await expect(dialog.queryByText('Base')).toBeNull();
    await expect(dialog.getByRole('button', { name: 'Open' })).toBeInTheDocument();
  },
};

/** The branch exists here: a worktree is made from it; no Base. */
export const ExistingBranch: Story = {
  parameters: {
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), []],
      seed('branch', 'noi/fix-login', target('noi/fix-login', { kind: 'branch' })),
    ],
  },
  play: async () => {
    const dialog = await typeBranch('noi/fix-login', /Creates a worktree from the branch noi\/fix-login/);
    await expect(dialog.queryByText('Base')).toBeNull();
    await expect(dialog.getByRole('button', { name: 'Change name' })).toBeInTheDocument();
  },
};

/** The branch is only on origin. */
export const RemoteBranch: Story = {
  parameters: {
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), []],
      seed('branch', 'mika/sync', target('mika/sync', { kind: 'remote_branch' })),
    ],
  },
  play: async () => {
    await typeBranch('mika/sync', /Creates a worktree from origin\/mika\/sync/);
  },
};

/** A new branch keeps Base and the path row. */
export const NewBranch: Story = {
  parameters: {
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), []],
      seed('branch', 'noi/new-thing', target('noi/new-thing', { kind: 'new' })),
    ],
  },
  play: async () => {
    const dialog = await typeBranch('noi/new-thing', /Created at .*\/noi-new-thing$/);
    await expect(dialog.getByText('Base')).toBeInTheDocument();
  },
};

/** The path for the name is taken already (`path_exists`): `Name` opens by itself with the error, and Create is off. */
export const PathExists: Story = {
  parameters: {
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), []],
      seed('branch', 'noi/new-thing', target('noi/new-thing', { kind: 'new', path_exists: true })),
    ],
  },
  play: async () => {
    const dialog = await typeBranch('noi/new-thing', /already exists\./);
    await expect(dialog.getByLabelText('Name')).toBeInTheDocument();
    await expect(dialog.getByRole('button', { name: 'Create' })).toBeDisabled();
  },
};

/** A Review session already has the branch (`existing_session_id`): the 409's text is said in the dialog, and Create is off. */
export const SessionInReview: Story = {
  parameters: {
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), []],
      seed('branch', 'noi/new-thing', target('noi/new-thing', { kind: 'branch', existing_session_id: 4 })),
    ],
  },
  play: async () => {
    const dialog = await typeBranch('noi/new-thing', /Creates a worktree from the branch/);
    await expect(await dialog.findByRole('alert')).toHaveTextContent(/already exists in Review/);
    await expect(dialog.getByRole('button', { name: 'Create' })).toBeDisabled();
  },
};

/** A Develop session already has the branch (its row stays after the directory was removed): the list's row is named, and Create is off. */
export const SessionInDevelop: Story = {
  parameters: {
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), [{ ...SESSION_BRANCH, id: 4, kind: { type: 'local_branch', name: 'noi/new-thing' }, develop: true }]],
      seed('branch', 'noi/new-thing', target('noi/new-thing', { kind: 'branch', existing_session_id: 4 })),
    ],
  },
  play: async () => {
    const dialog = await typeBranch('noi/new-thing', /Creates a worktree from the branch/);
    await expect(await dialog.findByRole('alert')).toHaveTextContent(/already in the Develop list/);
    await expect(dialog.getByRole('button', { name: 'Create' })).toBeDisabled();
  },
};

/** `#<number>`: the PR first, then what its head branch gets. */
export const PullRequest: Story = {
  parameters: {
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), []],
      seed('pr', '42', target('noi/restore-tabs', { kind: 'remote_branch', pull_request: PR })),
    ],
  },
  play: async () => {
    const dialog = await typeBranch('#42', /PR #42 Restore the open tabs on launch — noi\/restore-tabs/);
    await expect(dialog.getByText(/Created at .*\/noi-restore-tabs$/)).toBeInTheDocument();
  },
};

/** A PR the server refuses (a fork, closed, none): the reason in the error colour, and Create is off. */
const refused = (number: string, code: string | undefined, status: number): Story => ({
  parameters: {
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), []],
      seed('pr', number, new ApiError(status, 'refused', undefined, undefined, undefined, undefined, code)),
    ],
  },
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.type(dialog.getByLabelText('Branch or PR'), `#${number}`);
    await expect(await dialog.findByTestId('nwd-target-error')).toBeInTheDocument();
    await expect(dialog.getByRole('button', { name: 'Create' })).toBeDisabled();
  },
});

export const PullRequestFork: Story = refused('43', 'fork_pull_request', 400);
export const PullRequestClosed: Story = refused('44', 'pull_request_closed', 400);
export const PullRequestNotFound: Story = refused('45', undefined, 404);

/** No repository is registered. */
export const NoRepositories: Story = {
  parameters: { queryData: [[keys.repos(), []], [keys.sessions(), []]] },
};
