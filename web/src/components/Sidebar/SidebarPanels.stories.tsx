import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState, type ComponentProps } from 'react';

import { keys } from '../../api/queries';
import { ApiError } from '../../api/client';
import type { ChecksInfo, ReviewersInfo, SessionInfo, SuggestionsResponse } from '../../api/types';
import { inSidebar, withEmptySearch } from '../../../.storybook/decorators';
import {
  BRANCH_INFO,
  CHECKS_MIXED,
  CHECKS_NONE,
  CHECKS_FAILING,
  CHECKS_PASSING,
  CONVERSATION,
  FILES,
  LSP_STATUS,
  QUESTIONS_DONE,
  SESSION_INFO,
  SETUP_OK,
  SUGGESTIONS_DONE,
  THREADS_REVIEWED,
  REVIEWERS_MIXED,
  REVIEWERS_NONE,
  DETAILS_FULL,
} from '../../../.storybook/fixtures';
import type { SidebarPanelId } from '../../lib/sidebarPanels';
import { useAppStore } from '../../store';
import { SidebarPanels } from './SidebarPanels';

const SESSION_ID = SESSION_INFO.id;

/** The queries the sidebar reads for one session. */
function seeds(
  session: SessionInfo,
  suggestions: SuggestionsResponse = SUGGESTIONS_DONE,
  checks: ChecksInfo | Error = CHECKS_MIXED,
  reviewers: ReviewersInfo | Error = REVIEWERS_MIXED,
) {
  const id = session.id;
  return [
    [keys.session(id), session],
    [keys.files(id), FILES],
    [keys.setup(), SETUP_OK],
    [keys.lspStatus(id), LSP_STATUS],
    [keys.conversation(id), CONVERSATION],
    [keys.suggestions(id), suggestions],
    [keys.checks(id), checks],
    [keys.reviewers(id), reviewers],
    [keys.details(id), DETAILS_FULL],
    [keys.questions(id), QUESTIONS_DONE],
    [keys.threads(id), THREADS_REVIEWED],
  ] as const;
}

/** The sidebar as the app lays it out (docs/design.md §13「レールと 1 区画ずつの表示」): the 40px rail
 * (`SidebarShell`'s element, which the panels draw their icons into) and the open panel beside it. */
function WithRail(args: ComponentProps<typeof SidebarPanels>) {
  const [railEl, setRailEl] = useState<HTMLElement | null>(null);
  return (
    <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
      <div
        ref={setRailEl}
        style={{ flex: '0 0 40px', width: 40, boxSizing: 'border-box', borderRight: '1px solid var(--border)', background: 'var(--panel-bg)' }}
      />
      <SidebarPanels {...args} railHost={railEl} />
    </div>
  );
}

const meta = {
  title: 'Sidebar/SidebarPanels',
  component: SidebarPanels,
  args: { sessionId: SESSION_ID },
  argTypes: { sessionId: { control: false }, railHost: { control: false } },
  render: (args) => <WithRail {...args} />,
  decorators: [inSidebar(360, 720), withEmptySearch],
  parameters: { queryData: seeds(SESSION_INFO) },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_ID, sidebarPanel: 'files', sidebarLastPanel: 'files' });
  },
} satisfies Meta<typeof SidebarPanels>;

export default meta;
type Story = StoryObj<typeof meta>;

const open = (sidebarPanel: SidebarPanelId | null) => () => {
  useAppStore.setState({ selectedSessionId: SESSION_ID, sidebarPanel });
};

/** The first-run layout: Files is the open panel; hover an icon for its name and count (viewed files, conversation items, New threads, unprocessed suggestions, current questions, the checks counts `✕ 2 ● 2 ✓ 3`). Threads has its New dot, Checks its red one. */
export const PullRequest: Story = {};
export const CallsOpen: Story = { beforeEach: open('calls') };
export const UsagesOpen: Story = { beforeEach: open('callers') };
/** The Details panel (id `reviewers`): Reviewers, Assignees, Labels and Milestone, one scroll. The heading keeps `✓N ✕N ●N`; each section has its own `+`. */
export const DetailsOpen: Story = { beforeEach: open('reviewers') };
export const ConversationsOpen: Story = { beforeEach: open('conversation') };
export const ThreadsOpen: Story = { beforeEach: open('threads') };
export const ChecksOpen: Story = { beforeEach: open('checks') };
/** A local branch has no Details, Conversations, Threads or Checks icon. */
export const LocalBranch: Story = {
  args: { sessionId: BRANCH_INFO.id },
  parameters: { queryData: seeds(BRANCH_INFO) },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: BRANCH_INFO.id, sidebarPanel: 'files' });
  },
};
/** The saved open panel (Details) is hidden in this session: Files is drawn and the saved value is left alone. */
export const SavedPanelHidden: Story = {
  args: { sessionId: BRANCH_INFO.id },
  parameters: { queryData: seeds(BRANCH_INFO) },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: BRANCH_INFO.id, sidebarPanel: 'reviewers' });
  },
};
/** No panel open: the rail only (the shell hides the rest). */
export const Closed: Story = { beforeEach: open(null) };
/** The conversation is open in its dialog, so its panel shows a placeholder. */
export const ConversationInDialog: Story = {
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_ID, sidebarPanel: 'conversation', conversationDialogOpen: true });
  },
};
/** No CI on the commit: the Checks header shows no counts. */
export const ChecksNone: Story = {
  beforeEach: open('checks'), parameters: { queryData: seeds(SESSION_INFO, SUGGESTIONS_DONE, CHECKS_NONE) } };
/** Only failures: just `✕ 2` in the header. */
export const ChecksFailingOnly: Story = {
  beforeEach: open('checks'), parameters: { queryData: seeds(SESSION_INFO, SUGGESTIONS_DONE, CHECKS_FAILING) } };
/** Only a running check: an amber spinning arc in the header icon, `● 2`; the rail icon has a yellow dot. */
export const ChecksRunning: Story = {
  beforeEach: open('checks'),
  parameters: {
    queryData: seeds(SESSION_INFO, SUGGESTIONS_DONE, {
      ...CHECKS_PASSING,
      summary: { failing: 0, pending: 2, success: 0, neutral: 0, skipped: 0, cancelled: 0 },
    }),
  },
};
/** Everything passed: a green check in the header icon. */
export const ChecksPassing: Story = {
  beforeEach: open('checks'), parameters: { queryData: seeds(SESSION_INFO, SUGGESTIONS_DONE, CHECKS_PASSING) } };
/** The read failed: a faint `!` in the Checks header (the message on hover). */
export const ChecksLoadFailed: Story = {
  beforeEach: open('checks'),
  parameters: { queryData: seeds(SESSION_INFO, SUGGESTIONS_DONE, new ApiError(403, 'Resource not accessible by personal access token')) },
};
/** No reviewers: no counts in the Details header. */
export const DetailsNoReviewers: Story = {
  beforeEach: open('reviewers'),
  parameters: { queryData: seeds(SESSION_INFO, SUGGESTIONS_DONE, CHECKS_MIXED, REVIEWERS_NONE) },
};
/** The reviewers read failed: a faint `!` in the Details header. */
export const DetailsReviewersLoadFailed: Story = {
  beforeEach: open('reviewers'),
  parameters: { queryData: seeds(SESSION_INFO, SUGGESTIONS_DONE, CHECKS_MIXED, new ApiError(403, 'Resource not accessible by personal access token')) },
};
