import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect } from 'react';
import { userEvent, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys, useDeleteRepo } from '../../api/queries';
import { inSidebar } from '../../../.storybook/decorators';
import { OTHER_REPO, REPO, SESSIONS } from '../../../.storybook/fixtures';
import { sessionKindLabel } from '../../lib/sessionLabel';
import { useAppStore } from '../../store';
import { ReviewRequestsChip } from '../ReviewRequests/ReviewRequestsChip';
import { SessionPanelInline, SessionSwitcher } from './SessionList';

const SEEDS = [
  [keys.repos(), [REPO, OTHER_REPO]],
  [keys.sessions(), SESSIONS],
] as const;

// The inline panel sits in the sidebar (docs/design.md §13).
function inPanel(story: Story): Story {
  return { ...story, decorators: [inSidebar(360, 480)] };
}

const meta = {
  title: 'SessionList/SessionList',
  component: SessionPanelInline,
  parameters: { queryData: SEEDS },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSIONS[0].id });
  },
} satisfies Meta<typeof SessionPanelInline>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Two repositories; rows show the review state, a running Claude run (spinner) and the PR link on hover. */
export const Default: Story = inPanel({});
/** The home screen: the review-request chip (with its red dot) at the right end of the "+ New session" row (§34). */
export const WithReviewRequests: Story = inPanel({
  args: { trailing: <ReviewRequestsChip count={3} newCount={2} open={false} onClick={() => {}} /> },
});
/** Nothing to review (or only Dismissed ones): the grey `✉ 0` chip, still pressable (§34). */
export const WithNoReviewRequests: Story = inPanel({
  args: { trailing: <ReviewRequestsChip count={0} open={false} onClick={() => {}} /> },
});
/** The pull request's state mark (Issue #1167, docs/design.md §16): open (green), draft (grey), closed, merged; no mark while the state is not read yet. */
export const PrStateMarks: Story = inPanel({
  parameters: {
    queryData: [
      [keys.repos(), [REPO]],
      [
        keys.sessions(),
        (
          [
            ['Open', { pr_state: 'open', pr_draft: false }],
            ['Draft', { pr_state: 'open', pr_draft: true }],
            ['Closed', { pr_state: 'closed', pr_draft: false }],
            ['Merged', { pr_state: 'merged', pr_draft: false }],
            ['Not read yet: no mark', { pr_state: null, pr_draft: null }],
            ['Draft with a Checks mark and a review state', { pr_state: 'open', pr_draft: true, checks_state: 'failing', review_state: 'approved' }],
          ] as const
        ).map(([title, over], i) => ({
          ...SESSIONS[0],
          id: 300 + i,
          kind: { type: 'pull_request' as const, number: 600 + i },
          title,
          review_state: null,
          checks_state: null,
          checks_sha: SESSIONS[0].head_sha,
          ...over,
        })),
      ],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: 300 });
  },
});
/** A finished Claude run the reader has not seen yet marks its row (done, and failed). */
export const UnseenRuns: Story = inPanel({
  beforeEach: () => {
    useAppStore.setState({
      selectedSessionId: SESSIONS[0].id,
      suggestionRunUnseen: {
        [SESSIONS[2].id]: { runId: 8, status: 'done', comments: 4 },
        [SESSIONS[3].id]: { runId: 9, status: 'failed', comments: 0 },
      },
    });
  },
});
/** The Checks mark (docs/design.md §29): failing / pending / success show; neutral, closed and a result read for another commit do not. */
export const ChecksMarks: Story = inPanel({
  parameters: {
    queryData: [
      [keys.repos(), [REPO]],
      [
        keys.sessions(),
        (
          [
            ['Checks failing', { checks_state: 'failing' }],
            ['Checks running', { checks_state: 'pending' }],
            ['Checks passed', { checks_state: 'success' }],
            ['Failing, with a review state (order)', { checks_state: 'failing', review_state: 'approved' }],
            ['PR state not read yet (pr_state null)', { checks_state: 'success', pr_state: null }],
            ['A Develop worktree PR still shows it', { checks_state: 'failing', develop: true }],
            ['No CI (neutral): no mark', { checks_state: 'neutral' }],
            ['Closed: no mark', { checks_state: 'failing', pr_state: 'closed' }],
            ['Merged: no mark', { checks_state: 'pending', pr_state: 'merged' }],
            ['Result for an older commit: no mark', { checks_state: 'failing', checks_sha: 'older0000' }],
          ] as const
        ).map(([title, over], i) => ({
          ...SESSIONS[0],
          id: 200 + i,
          kind: { type: 'pull_request' as const, number: 500 + i },
          title,
          review_state: null,
          pr_state: 'open' as const,
          checks_sha: SESSIONS[0].head_sha,
          ...over,
        })),
      ],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: 200 });
  },
});
/** A Develop worktree (docs/design.md §59) has the D mark before its name, here on the branch session and a PR one. */
export const DevelopWorktrees: Story = inPanel({
  parameters: {
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), SESSIONS.map((s, i) => (i < 2 ? { ...s, develop: true } : s))],
    ],
  },
});
export const OneRepoCollapsed: Story = inPanel({
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSIONS[0].id, collapsedRepos: new Set([REPO.id]) });
  },
});
export const RepoWithoutSessions: Story = inPanel({
  parameters: { queryData: [[keys.repos(), [REPO, OTHER_REPO]], [keys.sessions(), SESSIONS.filter((s) => s.repo_id === 1)]] },
});
export const NoRepositories: Story = inPanel({
  parameters: { queryData: [[keys.repos(), []], [keys.sessions(), []]] },
});
export const Loading: Story = inPanel({ parameters: { queryData: [] } });
export const LoadFailed: Story = inPanel({
  parameters: {
    queryData: [
      [keys.repos(), new ApiError(500, 'internal error')],
      [keys.sessions(), new ApiError(500, 'internal error')],
    ],
  },
});
/** Two clones of one `owner/name`: each heading gets the path tail that tells them apart, faint (§1「同名のリポジトリの見分け」). */
export const SameNameRepositories: Story = inPanel({
  parameters: {
    queryData: [
      [keys.repos(), [REPO, { ...REPO, id: 9, path: '/Users/me/work/serpiff', display_path: '~/work/serpiff' }]],
      [keys.sessions(), SESSIONS.filter((s) => s.repo_id === 1)],
    ],
  },
});
// The story client is offline (`.storybook/queryClient.ts`), so a started DELETE is paused and stays
// `pending`: that is the "deleting" state.
function DeletingRepo() {
  const deleteRepo = useDeleteRepo();
  useEffect(() => {
    deleteRepo.mutate({
      repoId: REPO.id,
      sessionIds: SESSIONS.filter((s) => s.repo_id === REPO.id).map((s) => s.id),
      label: `${REPO.owner}/${REPO.name}`,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount
  }, []);
  return <SessionPanelInline />;
}

/** One repository being deleted beside a normal one: "Deleting…" in place of the hover buttons, dimmed rows that cannot be opened (§1「削除中の表示」). */
export const DeletingRepository: Story = inPanel({
  render: () => <DeletingRepo />,
});

/** A repository whose clone was moved: the `Clone missing` mark beside the name (always visible). */
export const CloneMissing: Story = inPanel({
  parameters: {
    queryData: [[keys.repos(), [{ ...REPO, clone_missing: true }, OTHER_REPO]], [keys.sessions(), SESSIONS]],
  },
});
/** The mark opens the locate dialog. */
export const LocatingClone: Story = {
  ...CloneMissing,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByText('Clone missing'));
  },
};
/** More than five sessions in one repository: the list scrolls. */
export const ManySessions: Story = inPanel({
  parameters: {
    queryData: [
      [keys.repos(), [REPO]],
      [
        keys.sessions(),
        Array.from({ length: 14 }, (_, i) => ({
          ...SESSIONS[0],
          id: 100 + i,
          kind: { type: 'pull_request' as const, number: 300 + i },
          title: `Change number ${i + 1}`,
        })),
      ],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: 100 });
  },
});
/** `+ New session` opens the form in place of the list. */
export const CreatingSession: Story = inPanel({
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('option', { name: /New session/ }));
  },
});

// -- the header's dropdown (`SessionSwitcher`, same file as the inline panel) --

// The dropdown is `position: absolute` under the trigger, positioned by
// `.headerRoot` (`position: relative`, rendered by `SessionSwitcher` itself
// around the trigger and the PR link): a header-like row to sit in, and room
// below for the dropdown to hang into.
const inHeader = (Story: () => React.ReactNode) => (
  <div style={{ width: 640, height: 420, margin: 16, color: 'var(--text)' }}>
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        height: 40,
        padding: '0 8px',
        background: 'var(--panel-bg)',
        border: '1px solid var(--border)',
      }}
    >
      <Story />
    </div>
  </div>
);

/** The header's title button: repository (when more than one is registered), kind and title, and the PR link. */
export const SwitcherClosed: Story = {
  render: () => <SessionSwitcher />,
  decorators: [inHeader],
};
export const SwitcherLocalBranch: Story = {
  render: () => <SessionSwitcher />,
  decorators: [inHeader],
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSIONS[4].id });
  },
};
export const SwitcherSingleRepository: Story = {
  render: () => <SessionSwitcher />,
  decorators: [inHeader],
  parameters: { queryData: [[keys.repos(), [REPO]], [keys.sessions(), SESSIONS.filter((s) => s.repo_id === 1)]] },
};
export const SwitcherOpen: Story = {
  render: () => <SessionSwitcher />,
  decorators: [inHeader],
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: `${sessionKindLabel(SESSIONS[0].kind)} ${SESSIONS[0].title}` }));
  },
};
