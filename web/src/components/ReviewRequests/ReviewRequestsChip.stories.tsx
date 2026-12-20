import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { inHeaderRow } from '../../../.storybook/decorators';
import { ReviewRequestsChip } from './ReviewRequestsChip';

const meta = {
  title: 'ReviewRequests/ReviewRequestsChip',
  component: ReviewRequestsChip,
  args: { count: 3, open: false, onClick: fn() },
  decorators: [inHeaderRow(320, 80)],
} satisfies Meta<typeof ReviewRequestsChip>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Some rows are new: a solid accent fill with a faint ring, a red dot at the top right, and it jumps like the "⚠ N" chip (still under reduced motion). The label says how many are new. */
export const WithNew: Story = { args: { count: 3, newCount: 1 } };
/** None is new: the same fill, no dot, no jump. */
export const NoneNew: Story = {};
export const One: Story = { args: { count: 1, newCount: 1 } };
export const TwoDigits: Story = { args: { count: 50 } };
/** 0 rows (or only Dismissed ones): grey, still, no ring; `✉ 0` is pressable to reach the Dismissed list. */
export const Empty: Story = { args: { count: 0 } };
/** No value yet (first fetch, or it failed with nothing cached): nothing is drawn. */
export const NoValue: Story = { args: { count: undefined } };
