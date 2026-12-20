import type { Meta, StoryObj } from '@storybook/react-vite';

import { atWindowBottom } from '../../../.storybook/decorators';
import { keys } from '../../api/queries';
import { overrideRemoteModeForStory } from '../../lib/remoteAccess';
import type { ClaudeUsage, ClaudeUsageWindow } from '../../api/types';
import { ReviewRequestsChip } from '../ReviewRequests/ReviewRequestsChip';
import { UsageFooter } from './UsageFooter';

// docs/design.md §60 「画面」. The windows reset relative to when this stories file is loaded.
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const win = (key: string, utilization: number, resetsIn: number, status = 'allowed'): ClaudeUsageWindow => ({
  key,
  utilization,
  resets_at: inMs(resetsIn),
  status,
});

const meta = {
  title: 'Develop/UsageFooter',
  component: UsageFooter,
  parameters: { layout: 'fullscreen' },
  decorators: [atWindowBottom],
} satisfies Meta<typeof UsageFooter>;

export default meta;
type Story = StoryObj<typeof meta>;

const seed = (usage: ClaudeUsage) => ({ queryData: [[keys.claudeUsage(), usage]] as const });

/** Nothing has arrived since the server started: `Used —`. */
export const NothingYet: Story = { parameters: seed({ windows: [], received_at: null }) };
/** Ordinary use: the bars and numbers are muted. */
export const Normal: Story = {
  parameters: seed({
    windows: [win('five_hour', 0.12, 2 * HOUR + 10 * 60_000), win('seven_day', 0.02, 5 * DAY + 3 * HOUR), win('seven_day_overage_included', 0, 5 * DAY + 3 * HOUR)],
    received_at: inMs(-5 * 60_000),
  }),
};
/** 80% or more: warn. */
export const HighUsage: Story = {
  parameters: seed({ windows: [win('five_hour', 0.83, 40 * 60_000), win('seven_day', 0.4, 3 * DAY)], received_at: inMs(-60_000) }),
};
export const AllowedWarning: Story = {
  parameters: seed({ windows: [win('five_hour', 0.5, HOUR, 'allowed_warning'), win('seven_day', 0.4, 3 * DAY)], received_at: inMs(-60_000) }),
};
export const Rejected: Story = {
  parameters: seed({ windows: [win('five_hour', 1, 90 * 60_000, 'rejected'), win('seven_day', 0.4, 3 * DAY)], received_at: inMs(-60_000) }),
};
/** `resets_at` is past: the bar is empty, `—`, no time left. */
export const Reset: Story = {
  parameters: seed({ windows: [win('five_hour', 0.9, -60_000), win('seven_day', 0.4, 3 * DAY)], received_at: inMs(-3 * HOUR) }),
};
/** A name not known yet is shown as it came. */
export const UnknownName: Story = {
  parameters: seed({ windows: [win('five_hour', 0.12, HOUR), win('thirty_day_x', 0.3, 20 * DAY)], received_at: inMs(-60_000) }),
};
/** The request failed and no value has been read yet: `Used —`, the title says why. */
export const ReadFailed: Story = { parameters: { queryData: [[keys.claudeUsage(), new Error('offline')]] } };
/** With a worktree open: the terminal button at the right, as in Review's footer. */
export const WithTerminalButton: Story = {
  args: { terminal: true },
  parameters: seed({ windows: [win('five_hour', 0.12, 2 * HOUR), win('seven_day', 0.02, 5 * DAY)], received_at: inMs(-5 * 60_000) }),
};

const usageNormal = seed({ windows: [win('five_hour', 0.12, 2 * HOUR), win('seven_day', 0.02, 5 * DAY)], received_at: inMs(-5 * 60_000) });
const chip = (count: number, newCount = 0) => <ReviewRequestsChip count={count} newCount={newCount} open={false} onClick={() => {}} />;
/** The review-request chip (§34) left of the terminal button, on the footer's own background: the order, the ring of light, the red dot and the jump are not clipped by the 26px bar. */
export const WithReviewChipNew: Story = { args: { terminal: true, reviewChip: chip(3, 2) }, parameters: usageNormal };
/** No worktree open, so no terminal button: the chip alone at the right end. */
export const ReviewChipWithoutTerminal: Story = { args: { reviewChip: chip(3, 1) }, parameters: usageNormal };

const keepAwakeSeed = (on: boolean) => ({
  queryData: [...usageNormal.queryData, [keys.features(), { keep_awake: true }], [keys.keepAwake(), { on }]] as const,
});
/** Keep-awake (§86) off: the cup in the footer's right end, even with no worktree open (no terminal button) and no chip. */
export const KeepAwakeOff: Story = { parameters: keepAwakeSeed(false) };
/** Keep-awake on: the button is pressed, like the terminal button while the terminal is open. */
export const KeepAwakeOn: Story = { args: { terminal: true, reviewChip: chip(3, 1) }, parameters: keepAwakeSeed(true) };

/** From outside (docs/design.md §98): no plan usage, no keep-awake and no terminal button; the review chip stays. */
export const FromOutside: Story = {
  args: { terminal: true, reviewChip: chip(3, 1) },
  beforeEach: () => overrideRemoteModeForStory(true),
};
