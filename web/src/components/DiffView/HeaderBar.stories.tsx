import type { Meta, StoryObj } from '@storybook/react-vite';
import { createRef } from 'react';
import { fn, userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import { inHeaderBarWidth } from '../../../.storybook/decorators';
import {
  BRANCH_INFO,
  COMMITS_BRANCHES,
  FILES,
  OTHER_REPO,
  REMOTE_HEAD,
  REPO,
  SESSIONS_QUIET,
  SESSION_INFO,
  SETTINGS,
  commitSha,
} from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { HeaderBar } from './HeaderBar';

const SESSION_ID = SESSION_INFO.id;

function seeds(sessionId: number, sessions = SESSIONS_QUIET) {
  return [
    [keys.repos(), [REPO, OTHER_REPO]],
    [keys.sessions(), sessions],
    [keys.files(sessionId), FILES],
    [keys.commits(sessionId), COMMITS_BRANCHES],
    [keys.settings(), SETTINGS],
  ] as const;
}

const meta = {
  title: 'DiffView/HeaderBar',
  component: HeaderBar,
  args: {
    sessionId: SESSION_ID,
    info: SESSION_INFO,
    scrollElRef: createRef<HTMLDivElement>(),
    totalCount: FILES.length,
    viewedCount: FILES.filter((f) => f.viewed).length,
    commentCount: 0,
    refreshAttention: false,
    githubSyncAttention: false,
    newCommitsAttention: false,
    connectionAttention: false,
    onRefresh: fn(),
    refreshPending: false,
  },
  argTypes: {
    sessionId: { control: false },
    scrollElRef: { control: false },
    info: { control: false },
  },
  decorators: [inHeaderBarWidth],
  parameters: { layout: 'fullscreen', queryData: seeds(SESSION_ID) },
  beforeEach: () => {
    // The sidebar closed (docs/design.md §13), so the bar has the open button.
    useAppStore.setState({ selectedSessionId: SESSION_ID, sidebarPanel: null });
  },
} satisfies Meta<typeof HeaderBar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const PullRequest: Story = {};
export const AllViewed: Story = { args: { viewedCount: FILES.length } };
/** Pending line comments: their count takes the place of the "Review" label. */
export const PendingComments: Story = { args: { commentCount: 3 } };
/** A local branch has no Review button, review badge, comments toggle or PR link. */
export const LocalBranch: Story = {
  args: { sessionId: BRANCH_INFO.id, info: BRANCH_INFO },
  parameters: { queryData: seeds(BRANCH_INFO.id) },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: BRANCH_INFO.id });
  },
};
export const ReviewApproved: Story = { args: { info: { ...SESSION_INFO, review_state: 'approved' } } };
export const ReviewChangesRequested: Story = { args: { info: { ...SESSION_INFO, review_state: 'changes_requested' } } };
/** The sidebar open (docked or a card): the bar has no open button (the close button is in the sidebar). */
export const SidebarOpen: Story = {
  beforeEach: () => {
    useAppStore.setState({ sidebarPanel: 'files' });
  },
};
/** Issue #433: the merge button for a merged and a closed pull request (open shows `Merge`). */
export const PullRequestMerged: Story = { args: { info: { ...SESSION_INFO, pr_state: 'merged' } } };
export const PullRequestClosed: Story = { args: { info: { ...SESSION_INFO, pr_state: 'closed' } } };
/** Every toggle on, the sidebar hidden and the Unified layout. */
export const TogglesOn: Story = {
  beforeEach: () => {
    useAppStore.setState({
      selectedSessionId: SESSION_ID,
      sidebarPanel: null,
      hideViewed: true,
      hideComments: true,
      diffLayout: 'unified',
    });
  },
};
/** Issue #988 (docs/design.md §13): the saved layout is Split but the window is too narrow for it with the
 * sidebar open, so the diff is shown as Unified and the layout button draws the temporary shape. */
export const TemporaryUnified: Story = {
  beforeEach: () => {
    useAppStore.setState({
      selectedSessionId: SESSION_ID,
      sidebarPanel: 'files',
      diffLayout: 'split',
      windowWidth: 900,
      view: 'changes',
      rightPanelTab: null,
    });
  },
};
const STACK_INFO = {
  stack: {
    number: 9,
    url: 'https://github.com/noi/serpiff/stack/9',
    position: 2,
    size: 3,
    base_ref: 'main',
    total: 3,
    entries: [
      { position: 1, number: 410, title: 'Add the stack query', state: 'merged', head_ref: 'noi/i1-query' },
      { position: 2, number: 412, title: 'Add a Storybook for the web components', state: 'open', head_ref: 'mika-dev/storybook' },
      { position: 3, number: 413, title: 'Show the stack in the header', state: 'draft', head_ref: 'noi/i1-header' },
    ],
  },
  poll_interval_secs: 0,
};
/** Issue #1336 (docs/design.md §74): the pull request is the second of three in a stack: the `≣ 2/3` chip right of the session switcher. */
export const Stacked: Story = {
  parameters: { queryData: [...seeds(SESSION_ID), [keys.stack(SESSION_ID), STACK_INFO]] },
};
/** The chip is the last thing to move into the "…" menu (a narrow bar moves every button first). */
export const StackedNarrow: Story = {
  parameters: { width: 460, queryData: [...seeds(SESSION_ID), [keys.stack(SESSION_ID), STACK_INFO]] },
};
/** The popover open on the chip: the top entry first, then the base branch. */
export const StackedPopoverOpen: Story = {
  parameters: { queryData: [...seeds(SESSION_ID), [keys.stack(SESSION_ID), STACK_INFO]] },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Stack: 2 of 3' }));
  },
};
/** A `Create` pressed in the popover and closed meanwhile (Escape): a spinner for the `≣`, named `Stack: 2 of 3 (Creating a session…)`. */
export const StackedCreating: Story = {
  parameters: { queryData: [...seeds(SESSION_ID), [keys.stack(SESSION_ID), STACK_INFO]] },
  beforeEach: () => {
    useAppStore.setState({ stackMove: { sessionId: SESSION_ID, number: 413, kind: 'create' } });
    return () => useAppStore.setState({ stackMove: null });
  },
};
/** The same while the popover is open: the pressed row has the spinner and the others wait. */
export const StackedCreatingPopoverOpen: Story = {
  parameters: { queryData: [...seeds(SESSION_ID), [keys.stack(SESSION_ID), STACK_INFO]] },
  beforeEach: () => {
    useAppStore.setState({ stackMove: { sessionId: SESSION_ID, number: 413, kind: 'create' } });
    return () => useAppStore.setState({ stackMove: null });
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /^Stack: 2 of 3/ }));
  },
};
/** Commits: the Commits segment is on, and Review / hide-viewed / comments are dimmed (a commit's diff is read-only). */
export const CommitsView: Story = {
  args: { totalCount: 0, viewedCount: 0 },
  decorators: [
    (Story) => (
      <DiffSourceProvider readOnly commit={commitSha(0x27)}>
        <Story />
      </DiffSourceProvider>
    ),
  ],
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_ID, view: 'commits' });
    return () => useAppStore.setState({ view: 'changes' });
  },
};
export const Refreshing: Story = { args: { refreshPending: true } };
/** New commits landed on GitHub: the Refresh button calls for attention (the notice is in the footer, `DiffFooter`). */
export const NewCommits: Story = {
  args: {
    info: { ...SESSION_INFO, remote_head: REMOTE_HEAD },
    newCommitsAttention: true,
    refreshAttention: true,
  },
};
/** Sync and connection problems: Refresh calls for attention (their notices are in the footer). */
export const Attention: Story = {
  args: {
    info: { ...SESSION_INFO, worktree_status: 'missing', github_sync: { enabled: true, state: 'pending', error: 'GitHub returned 502' } },
    githubSyncAttention: true,
    connectionAttention: true,
    refreshAttention: true,
  },
};
export const SettingsOpen: Story = {
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_ID, settingsOpen: true });
  },
};
// -- narrower bars: buttons move into the "…" menu right edge first ----------

export const Narrow: Story = { parameters: { width: 760 } };
export const Narrower: Story = { parameters: { width: 560 } };
/** The narrowest: the repository label and the Review label are gone and the "…" menu opened. */
export const Narrowest: Story = {
  parameters: { width: 430 },
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole('button', { name: 'More actions' }));
  },
};
/** Issue #416 (docs/design.md §39): a managed worktree (a setup script set or not, Issue #786) keeps the "…" button shown at any width; its menu has `Setup script…`. */
export const SetupScript: Story = {
  args: { onOpenSetupLog: fn() },
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole('button', { name: 'More actions' }));
  },
};
