import type { Decorator, Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import {
  COMMITS_BRANCHES,
  COMMITS_LONG,
  COMMITS_NOW,
  COMMITS_OUT_OF_RANGE,
  COMMITS_STRAIGHT,
  commitSha,
} from '../../../.storybook/fixtures';
import { CommitGraphView } from './CommitGraph';

/** The graph column: a panel-coloured, bordered flex column of the given size. */
function inGraphColumn(width: number, height: number): Decorator {
  return (Story) => (
    <div
      style={{
        width,
        height,
        margin: 16,
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--panel-bg)',
        border: '1px solid var(--border)',
        color: 'var(--text)',
      }}
    >
      <Story />
    </div>
  );
}

const meta = {
  title: 'CommitGraph/CommitGraph',
  component: CommitGraphView,
  args: {
    commits: COMMITS_STRAIGHT.commits,
    mergeBase: COMMITS_STRAIGHT.merge_base,
    baseLabel: 'origin/main',
    selected: null,
    onSelect: fn(),
    now: COMMITS_NOW,
  },
  argTypes: { commits: { control: false }, onSelect: { control: false }, now: { control: false } },
  decorators: [inGraphColumn(380, 260)],
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof CommitGraphView>;

export default meta;
type Story = StoryObj<typeof meta>;

/** One line of history down to the merge-base: the trunk (accent), the base's hollow grey node. */
export const Straight: Story = {};

/** The newest commit selected: the ring and the selected row's background. */
export const Selected: Story = { args: { selected: COMMITS_STRAIGHT.commits[0]!.sha } };

/** Side branches (each in its own peek colour) fork off the trunk and merge back; a merge commit is hollow. */
export const BranchesAndMerge: Story = {
  args: { commits: COMMITS_BRANCHES.commits, mergeBase: COMMITS_BRANCHES.merge_base, selected: commitSha(0x27) },
  decorators: [inGraphColumn(380, 420)],
};

/** A merge from base: its second parent is outside the range, so a short dashed line and a badge naming the base. */
export const OutOfRangeParent: Story = {
  args: { commits: COMMITS_OUT_OF_RANGE.commits, mergeBase: COMMITS_OUT_OF_RANGE.merge_base, selected: commitSha(0x33) },
};

/** Subjects ellipsize in a narrow column. */
export const NarrowColumn: Story = {
  args: { commits: COMMITS_BRANCHES.commits, mergeBase: COMMITS_BRANCHES.merge_base, selected: commitSha(0x24) },
  decorators: [inGraphColumn(240, 420)],
};

/** A long history scrolls inside the column; the selected commit (far down) is brought into view. */
export const LongHistory: Story = {
  args: { commits: COMMITS_LONG.commits, mergeBase: COMMITS_LONG.merge_base, selected: commitSha(0x1008) },
  decorators: [inGraphColumn(380, 480)],
};

/** Nothing in the range (head is the merge-base): just the base row. */
export const NoCommits: Story = { args: { commits: [], mergeBase: COMMITS_STRAIGHT.merge_base } };
