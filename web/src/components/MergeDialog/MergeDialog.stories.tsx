import type { Meta, StoryObj } from '@storybook/react-vite';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { MergeInfo } from '../../api/types';
import { OTHER_REPO, REPO, SESSION_INFO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { MergeDialog } from './MergeDialog';

const SESSION_ID = SESSION_INFO.id;

const OPEN: MergeInfo = {
  state: 'open',
  is_draft: false,
  mergeable: 'MERGEABLE',
  merge_state_status: 'CLEAN',
  review_decision: 'APPROVED',
  checks_state: 'SUCCESS',
  head_sha: SESSION_INFO.head_sha,
  head_matches: true,
  local_head_differs: false,
  base_ref_name: 'main',
  can_update: true,
  methods: ['merge', 'squash', 'rebase'],
  default_method: 'squash',
  messages: {
    merge: { title: 'Merge pull request #412 from mika-dev/storybook', body: 'Add a Storybook for the web components' },
    squash: { title: 'Add a Storybook for the web components (#412)', body: '* Add the stories\n* Cover the dialogs' },
  },
  delete_branch_on_merge: false,
  can_merge: true,
  can_close: true,
  can_reopen: false,
  can_delete_branch: false,
  head_branch: 'mika-dev/storybook',
  merge_queue: false,
  merge_commit_sha: null,
  stack: null,
};

function seeds(merge: MergeInfo | Error | undefined) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.repos(), [REPO, OTHER_REPO]],
    ...(merge ? [[keys.merge(SESSION_ID), merge] as const] : []),
  ] as const;
}

const meta = {
  title: 'Components/MergeDialog',
  component: MergeDialog,
  parameters: { layout: 'fullscreen', queryData: seeds(OPEN) },
  beforeEach: () => {
    useAppStore.setState({ mergeSessionId: SESSION_ID, selectedSessionId: SESSION_ID });
  },
} satisfies Meta<typeof MergeDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Ready to merge: the default method's message is filled in. */
export const Default: Story = {};
/** Waiting for the merge box from GitHub. */
export const Loading: Story = { parameters: { queryData: seeds(undefined) } };
export const LoadFailed: Story = {
  parameters: { queryData: seeds(new ApiError(502, 'GitHub returned 502 Bad Gateway')) },
};
/** Only a rebase merge is allowed: no commit message. */
export const RebaseOnly: Story = {
  parameters: { queryData: seeds({ ...OPEN, methods: ['rebase'], default_method: 'rebase' }) },
};
/** Some non-required checks fail: a warning, merging stays possible. */
export const Unstable: Story = {
  parameters: { queryData: seeds({ ...OPEN, merge_state_status: 'UNSTABLE', checks_state: 'FAILURE' }) },
};
export const Conflict: Story = {
  parameters: { queryData: seeds({ ...OPEN, mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' }) },
};
/** A draft: the reason says to mark it ready from the header. */
export const Draft: Story = { parameters: { queryData: seeds({ ...OPEN, is_draft: true }) } };
export const ReviewRequired: Story = {
  parameters: { queryData: seeds({ ...OPEN, merge_state_status: 'BLOCKED', review_decision: 'REVIEW_REQUIRED' }) },
};
export const Behind: Story = { parameters: { queryData: seeds({ ...OPEN, merge_state_status: 'BEHIND' }) } };
/** GitHub is still working it out; the dialog reads once more after a few seconds. */
export const Computing: Story = {
  parameters: { queryData: seeds({ ...OPEN, mergeable: 'UNKNOWN', merge_state_status: 'UNKNOWN' }) },
};
const STACK_BELOW = [
  { number: 141, title: 'Add the diff worker', is_draft: false, head_sha: '3f9c2ab07d1e4c5a8b6d9e0f1a2b3c4d5e6f7a8b' },
  { number: 140, title: 'Split the highlighter', is_draft: true, head_sha: '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b' },
];
/** The top of a stack: two open steps below, one of them a draft (merging stays possible). */
export const StackTop: Story = {
  parameters: { queryData: seeds({ ...OPEN, stack: { number: 12, position: 3, size: 3, below: STACK_BELOW } }) },
};
/** The second step of three: one open step below, so the singular wording. */
export const StackOneBelow: Story = {
  parameters: { queryData: seeds({ ...OPEN, stack: { number: 12, position: 2, size: 3, below: STACK_BELOW.slice(0, 1) } }) },
};
/** The lowest open step of a stack: nothing else is merged, so no notice. */
export const StackBottom: Story = {
  parameters: { queryData: seeds({ ...OPEN, stack: { number: 12, position: 1, size: 3, below: [] } }) },
};
export const HeadMoved: Story = { parameters: { queryData: seeds({ ...OPEN, head_matches: false }) } };
export const MergeQueue: Story = { parameters: { queryData: seeds({ ...OPEN, merge_queue: true }) } };
export const NoPermission: Story = {
  parameters: { queryData: seeds({ ...OPEN, can_merge: false, can_close: false, merge_state_status: 'BLOCKED' }) },
};
/** Merged, and the head branch is still there to delete. */
export const Merged: Story = {
  parameters: {
    queryData: seeds({
      ...OPEN,
      state: 'merged',
      mergeable: 'CONFLICTING',
      can_delete_branch: true,
      merge_commit_sha: '7d3e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e',
    }),
  },
};
/** Merged and the repository deletes the branch itself: only the session is left to delete. */
export const MergedBranchDeleted: Story = {
  parameters: {
    queryData: seeds({
      ...OPEN,
      state: 'merged',
      can_delete_branch: true,
      delete_branch_on_merge: true,
      merge_commit_sha: '7d3e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e',
    }),
  },
};
export const Closed: Story = {
  parameters: { queryData: seeds({ ...OPEN, state: 'closed', can_reopen: true, can_delete_branch: true, delete_branch_on_merge: true }) },
};

// The Develop screen's dialog (docs/design.md §68 「ヘッダーのマージの入口と片付け」).
const develop = () => {
  useAppStore.setState({ appMode: 'develop' });
  return () => useAppStore.setState({ appMode: 'review' });
};
/** Commits in the worktree that the pull request does not have: a warning line under the reason (merging stays possible); the summary names the PR's head and its base. */
export const DevelopLocalHeadDiffers: Story = {
  parameters: { queryData: seeds({ ...OPEN, local_head_differs: true, base_ref_name: 'develop' }) },
  beforeEach: develop,
};
/** Merged: the session's deletion is the worktree's (`Delete worktree…`), and no Party Snake plays. */
export const DevelopMerged: Story = {
  parameters: {
    queryData: seeds({ ...OPEN, state: 'merged', can_delete_branch: true, merge_commit_sha: '7d3e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e' }),
  },
  beforeEach: develop,
};
