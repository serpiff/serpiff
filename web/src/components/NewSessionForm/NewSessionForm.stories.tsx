import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { PullRequestPreview, WorktreeSuggestion } from '../../api/types';
import { LOADING } from '../../../.storybook/queryClient';
import { OTHER_REPO, PICKER, REPO } from '../../../.storybook/fixtures';
import { NewSessionForm } from './NewSessionForm';

// #418 has no session yet (the picker fixture lists #412 as already created).
const PR_NUMBER = 418;
const PREVIEW: PullRequestPreview = {
  number: PR_NUMBER,
  title: 'Restore terminal tabs after a restart',
  head_sha: '5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a3928',
  base_ref: 'main',
  head_ref: 'mika/restore-tabs',
  cross_repository: false,
};

const WORKTREES: WorktreeSuggestion[] = [
  { path: '/Users/me/dev/repo/serpiff', display_path: '~/dev/repo/serpiff', branch: 'main', head_sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' },
  { path: '/Users/me/dev/review/restore-tabs', display_path: '~/dev/review/restore-tabs', branch: 'mika/restore-tabs', head_sha: PREVIEW.head_sha },
  { path: '/Users/me/dev/review/old-restore-tabs', display_path: '~/dev/review/old-restore-tabs', branch: 'mika/restore-tabs', head_sha: '0123456789abcdef0123456789abcdef01234567' },
];

const REPOS = [
  [keys.repos(), [REPO, OTHER_REPO]],
  [keys.pullRequestPicker(REPO.id), PICKER],
] as const;

const meta = {
  title: 'NewSessionForm/NewSessionForm',
  component: NewSessionForm,
  args: { onCreated: fn(), onCancel: fn() },
  argTypes: { initialRepoId: { control: false } },
  parameters: { queryData: REPOS },
  decorators: [
    (Story) => (
      <div style={{ width: 360, margin: 16, padding: 8, background: 'var(--panel-bg)', border: '1px solid var(--border)', color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof NewSessionForm>;

export default meta;
type Story = StoryObj<typeof meta>;

// The PR number and Branch name fields are buttons that open a picker dialog
// (#494): "entering" a value is opening it, typing in its input, and Enter.
async function typePr(canvasElement: HTMLElement) {
  const canvas = within(canvasElement);
  await userEvent.click(canvas.getByLabelText('PR number'));
  await userEvent.type(
    await canvas.findByRole('textbox', { name: 'Filter pull requests or enter a number' }),
    `${PR_NUMBER}{Enter}`,
  );
}

async function typeBranch(canvas: ReturnType<typeof within>, name: string) {
  await userEvent.click(canvas.getByLabelText('Branch name'));
  const input = await canvas.findByRole('textbox', { name: 'Filter branches or enter a name' });
  await userEvent.clear(input);
  await userEvent.type(input, `${name}{Enter}`);
}

export const PullRequest: Story = {};
export const LocalBranch: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.selectOptions(within(canvasElement).getByLabelText('Target'), 'local_branch');
  },
};
/** Issue #460: `origin/HEAD` is not set (or is stale), so the hint explains how to set it. */
export const LocalBranchOriginHeadUnset: Story = {
  parameters: {
    queryData: [
      [keys.repos(), [{ ...REPO, default_base_ref: 'origin/main', default_base_ref_source: 'fallback' }, OTHER_REPO]],
      [keys.pullRequestPicker(REPO.id), PICKER],
    ],
  },
  play: async ({ canvasElement }) => {
    await userEvent.selectOptions(within(canvasElement).getByLabelText('Target'), 'local_branch');
  },
};
export const ExistingWorktreePath: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.selectOptions(within(canvasElement).getByLabelText('Worktree'), 'external');
  },
};
/** The PR number is typed and the pull request is found (after a short debounce). */
export const PullRequestFound: Story = {
  parameters: { queryData: [...REPOS, [keys.pullRequestPreview(REPO.id, PR_NUMBER), PREVIEW]] },
  play: async ({ canvasElement }) => {
    await typePr(canvasElement);
    await waitFor(() => expect(within(canvasElement).getByRole('status')).toHaveTextContent(`#${PR_NUMBER}`), { timeout: 5000 });
  },
};
/** The lookup is in flight (after the debounce): "Looking up PR…". */
export const LookingUpPullRequest: Story = {
  parameters: { queryData: [...REPOS, [keys.pullRequestPreview(REPO.id, PR_NUMBER), LOADING]] },
  play: async ({ canvasElement }) => {
    await typePr(canvasElement);
    await waitFor(() => expect(within(canvasElement).getByRole('status')).toHaveTextContent('Looking up PR'), { timeout: 5000 });
  },
};
export const PullRequestNotFound: Story = {
  parameters: { queryData: [...REPOS, [keys.pullRequestPreview(REPO.id, PR_NUMBER), new ApiError(404, 'not found')]] },
  play: async ({ canvasElement }) => {
    await typePr(canvasElement);
    await waitFor(() => expect(within(canvasElement).getByRole('status')).toHaveTextContent('not found'), { timeout: 5000 });
  },
};
export const GitHubUnreachable: Story = {
  parameters: { queryData: [...REPOS, [keys.pullRequestPreview(REPO.id, PR_NUMBER), new ApiError(502, 'bad gateway')]] },
  play: async ({ canvasElement }) => {
    await typePr(canvasElement);
    await waitFor(() => expect(within(canvasElement).getByRole('status')).toHaveTextContent('GitHub unreachable'), { timeout: 5000 });
  },
};
/** Create with no PR number. */
export const InvalidPrNumber: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Create' }));
  },
};
/** Create is in flight (there is no server, so it never finishes). */
export const Creating: Story = {
  play: async ({ canvasElement }) => {
    await typePr(canvasElement);
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Create' }));
  },
};
/** `+` next to Repository opens the New repository dialog. */
export const AddingRepository: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'New repository' }));
  },
};
/** The PR number field opens the picker. */
export const PickingPullRequest: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByLabelText('PR number'));
  },
};
/** A character typed on the PR number field opens the picker with it as the first character. */
export const TypingOnPullRequestField: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    canvas.getByLabelText('PR number').focus();
    await userEvent.keyboard('4');
    await expect(
      await canvas.findByRole('textbox', { name: 'Filter pull requests or enter a number' }),
    ).toHaveValue('4');
  },
};
/** Without a repository the field is disabled. */
export const PullRequestFieldWithoutRepository: Story = {
  parameters: { queryData: [[keys.repos(), []]] },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByLabelText('PR number')).toBeDisabled();
  },
};
export const NoRepositories: Story = { parameters: { queryData: [[keys.repos(), []]] } };
export const LoadingRepositories: Story = { parameters: { queryData: [] } };

const WITH_WORKTREES = [...REPOS, [keys.repoWorktrees(REPO.id), WORKTREES]] as const;

/** Local branch typed, then Worktree set to Managed by hand: the existing worktree on that
 * branch is suggested (while the default is in effect the path is already in, so no suggestion). */
export const LocalBranchWorktreeSuggested: Story = {
  parameters: { queryData: WITH_WORKTREES },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(canvas.getByLabelText('Target'), 'local_branch');
    await typeBranch(canvas, 'main');
    await userEvent.selectOptions(canvas.getByLabelText('Worktree'), 'managed');
    await waitFor(() => expect(canvas.getByRole('button', { name: /^Use / })).toBeInTheDocument(), { timeout: 5000 });
  },
};

const BRANCH_WITH_PR = 'noi/callers';

/** The typed branch has an open PR and no session: `Use PR` switches Target to Pull request. */
export const BranchHasOpenPullRequest: Story = {
  parameters: {
    queryData: [
      ...REPOS,
      [keys.branchPull(REPO.id, BRANCH_WITH_PR), { pull_request: { number: 45, title: 'Add callers view', session_id: null } }],
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(canvas.getByLabelText('Target'), 'local_branch');
    await typeBranch(canvas, BRANCH_WITH_PR);
    await expect(await canvas.findByText('PR #45 is open for this branch: Add callers view')).toBeInTheDocument();
    await userEvent.click(canvas.getByRole('button', { name: 'Use PR' }));
    await expect(canvas.getByLabelText('Target')).toHaveValue('pull_request');
    await expect(canvas.getByLabelText('PR number')).toHaveTextContent('#45');
  },
};
/** The PR already has a session: `Open that session` replaces `Use PR`. */
export const BranchPullRequestHasSession: Story = {
  parameters: {
    queryData: [
      ...REPOS,
      [keys.branchPull(REPO.id, BRANCH_WITH_PR), { pull_request: { number: 45, title: 'Add callers view', session_id: 7 } }],
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(canvas.getByLabelText('Target'), 'local_branch');
    await typeBranch(canvas, BRANCH_WITH_PR);
    await expect(await canvas.findByText('PR #45 already has a session')).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: 'Open that session' })).toBeInTheDocument();
  },
};
/** PR found: the worktree at the PR head and one whose HEAD differs. */
export const PullRequestWorktreeSuggested: Story = {
  parameters: { queryData: [...WITH_WORKTREES, [keys.pullRequestPreview(REPO.id, PR_NUMBER), PREVIEW]] },
  play: async ({ canvasElement }) => {
    await typePr(canvasElement);
    await waitFor(() => expect(within(canvasElement).getAllByRole('button', { name: /^Use / })).toHaveLength(2), { timeout: 5000 });
    await expect(within(canvasElement).getByText('HEAD differs from the PR head')).toBeInTheDocument();
  },
};
/** Existing path chosen with the field still empty: the same suggestions under the input. */
export const ExistingPathWorktreeSuggested: Story = {
  parameters: { queryData: [...WITH_WORKTREES, [keys.pullRequestPreview(REPO.id, PR_NUMBER), PREVIEW]] },
  play: async ({ canvasElement }) => {
    await typePr(canvasElement);
    await userEvent.selectOptions(within(canvasElement).getByLabelText('Worktree'), 'external');
    await waitFor(() => expect(within(canvasElement).getAllByRole('button', { name: /^Use / })).toHaveLength(2), { timeout: 5000 });
  },
};
/** `Use` switches Worktree to Existing path and fills the path in. */
export const UsingSuggestedWorktree: Story = {
  parameters: { queryData: WITH_WORKTREES },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(canvas.getByLabelText('Target'), 'local_branch');
    await typeBranch(canvas, 'main');
    await userEvent.selectOptions(canvas.getByLabelText('Worktree'), 'managed');
    await userEvent.click(await canvas.findByRole('button', { name: /^Use / }, { timeout: 5000 }));
    await expect(canvas.getByLabelText('External worktree path')).toHaveValue('/Users/me/dev/repo/serpiff');
  },
};
/** The worktree list failed to load: no suggestions, and the form is otherwise unchanged.
 * Read together with `LocalBranchDefaultsToExistingWorktree` (same input: with the list the
 * default is Existing path, without it Managed). Limit: this also passes while the list is still loading, so it only guards a failure
 * that wrongly produces candidates, not one that breaks the form. */
export const WorktreeListFailed: Story = {
  parameters: { queryData: [...REPOS, [keys.repoWorktrees(REPO.id), new ApiError(500, 'git failed')]] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(canvas.getByLabelText('Target'), 'local_branch');
    await typeBranch(canvas, 'main');
    await expect(canvas.queryByRole('button', { name: /^Use / })).not.toBeInTheDocument();
    await expect(canvas.getByLabelText('Worktree')).toHaveValue('managed');
  },
};
/** Local branch: a typed name that matches a worktree's branch switches Worktree to Existing path
 * and says so; changing the name so it no longer matches puts it back to Managed. */
export const LocalBranchDefaultsToExistingWorktree: Story = {
  parameters: { queryData: WITH_WORKTREES },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(canvas.getByLabelText('Target'), 'local_branch');
    await typeBranch(canvas, 'main');
    await expect(canvas.getByLabelText('Worktree')).toHaveValue('external');
    await expect(canvas.getByLabelText('External worktree path')).toHaveValue('/Users/me/dev/repo/serpiff');
    await expect(canvas.getByText('Using the existing worktree of main')).toBeInTheDocument();
    await typeBranch(canvas, 'main2');
    await expect(canvas.getByLabelText('Worktree')).toHaveValue('managed');
  },
};
/** After Worktree was set to Managed by hand, confirming the same name leaves it; confirming a different name applies the default again. */
export const ConfirmingADifferentBranchResumesFollowing: Story = {
  parameters: { queryData: WITH_WORKTREES },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(canvas.getByLabelText('Target'), 'local_branch');
    await typeBranch(canvas, 'main');
    await expect(canvas.getByLabelText('Worktree')).toHaveValue('external');
    await userEvent.selectOptions(canvas.getByLabelText('Worktree'), 'managed');
    // Confirming the same name only closes: the hand change stays.
    await typeBranch(canvas, 'main');
    await expect(canvas.getByLabelText('Worktree')).toHaveValue('managed');
    // Confirming another name is a choice: it follows again (design.md §1).
    await typeBranch(canvas, 'other');
    await typeBranch(canvas, 'main');
    await expect(canvas.getByLabelText('Worktree')).toHaveValue('external');
  },
};
/** Pull request ↔ Local branch: the default Existing path does not carry over to a PR (Managed),
 * and coming back to Local branch applies the default again. */
export const DefaultedWorktreeDoesNotCarryOverToPullRequest: Story = {
  parameters: { queryData: WITH_WORKTREES },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(canvas.getByLabelText('Target'), 'local_branch');
    await typeBranch(canvas, 'main');
    await expect(canvas.getByLabelText('Worktree')).toHaveValue('external');
    await userEvent.selectOptions(canvas.getByLabelText('Target'), 'pull_request');
    await expect(canvas.getByLabelText('Worktree')).toHaveValue('managed');
    await userEvent.selectOptions(canvas.getByLabelText('Target'), 'local_branch');
    await expect(canvas.getByLabelText('Worktree')).toHaveValue('external');
  },
};

const PICKER_BRANCHES = {
  branches: [
    {
      name: 'mika/restore-tabs',
      head_sha: 'a'.repeat(40),
      committed_at: '2026-10-04T09:00:00+09:00',
      subject: 'Restore terminal tabs',
      worktree: {
        path: '/Users/me/dev/review/restore-tabs',
        display_path: '~/dev/review/restore-tabs',
      },
      session_id: null,
    },
    {
      name: 'topic',
      head_sha: 'b'.repeat(40),
      committed_at: '2026-10-03T09:00:00+09:00',
      subject: 'A branch with no worktree',
      worktree: null,
      session_id: null,
    },
    {
      name: 'noi/in-review',
      head_sha: 'c'.repeat(40),
      committed_at: '2026-10-02T09:00:00+09:00',
      subject: 'Already has a session',
      worktree: null,
      session_id: 7,
    },
  ],
  total: 3,
};
const WITH_BRANCH_PICKER = [
  ...WITH_WORKTREES,
  [keys.branchPicker(REPO.id), PICKER_BRANCHES],
] as const;

async function openBranchPicker(canvasElement: HTMLElement) {
  const canvas = within(canvasElement);
  await userEvent.selectOptions(canvas.getByLabelText('Target'), 'local_branch');
  await userEvent.click(canvas.getByLabelText('Branch name'));
  // The dialog is portal-free, so it is inside the canvas.
  return canvas;
}

/** Local branch: the Branch name field opens the branch picker. */
export const PickingBranch: Story = {
  parameters: { queryData: WITH_BRANCH_PICKER },
  play: async ({ canvasElement }) => {
    await openBranchPicker(canvasElement);
  },
};
/** A branch with a worktree: the name goes in, Worktree becomes Existing path with that path,
 * and the one-line suggestion stays hidden (the path field is not empty). */
export const PickedBranchWithWorktree: Story = {
  parameters: { queryData: WITH_BRANCH_PICKER },
  play: async ({ canvasElement }) => {
    const canvas = await openBranchPicker(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: /^Use branch mika\/restore-tabs/ }));
    await expect(canvas.getByLabelText('Branch name')).toHaveValue('mika/restore-tabs');
    await expect(canvas.getByLabelText('Worktree')).toHaveValue('external');
    await expect(canvas.getByLabelText('External worktree path')).toHaveValue(
      '/Users/me/dev/review/restore-tabs',
    );
    await expect(canvas.queryByRole('button', { name: /^Use \// })).not.toBeInTheDocument();
  },
};
/** A branch with no worktree puts Worktree back to Managed, even if it was Existing path. */
export const PickedBranchWithoutWorktree: Story = {
  parameters: { queryData: WITH_BRANCH_PICKER },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(canvas.getByLabelText('Worktree'), 'external');
    await openBranchPicker(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: /^Use branch topic:/ }));
    await expect(canvas.getByLabelText('Branch name')).toHaveValue('topic');
    await expect(canvas.getByLabelText('Worktree')).toHaveValue('managed');
  },
};
/** A branch that already has a session opens it instead of filling the form in. */
export const PickedBranchWithSession: Story = {
  parameters: { queryData: WITH_BRANCH_PICKER },
  play: async ({ canvasElement, args }) => {
    const canvas = await openBranchPicker(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: /^Open session for branch noi\/in-review/ }));
    await expect(args.onCreated).toHaveBeenCalledWith(7);
  },
};
