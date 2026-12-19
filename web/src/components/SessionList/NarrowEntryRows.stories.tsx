import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import type { ReviewRequestEntry } from '../../api/types';
import { narrowScreen } from '../../../.storybook/narrow';
import { OTHER_REPO, REPO, SESSIONS } from '../../../.storybook/fixtures';
import { SessionPanelInline } from './SessionList';

function request(number: number, isNew: boolean): ReviewRequestEntry {
  return {
    repo_id: REPO.id,
    owner: REPO.owner,
    name: REPO.name,
    number,
    title: `PR ${number}`,
    draft: false,
    updated_at: '2026-10-06T00:00:00Z',
    author: null,
    session_id: null,
    requested_at: '2026-10-05T00:00:00Z',
    new: isNew,
    dismissed: false,
  };
}

const SEEDS = [
  [keys.repos(), [REPO, OTHER_REPO]],
  [keys.sessions(), SESSIONS],
] as const;

const meta = {
  title: 'SessionList/NarrowEntryRows',
  component: SessionPanelInline,
  parameters: {
    layout: 'fullscreen',
    queryData: [...SEEDS, [keys.reviewRequests(), { items: [request(512, true), request(498, false), request(477, true)], total: 3 }]],
  },
  beforeEach: () => narrowScreen(),
} satisfies Meta<typeof SessionPanelInline>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The home screen and the session sheet on a phone: two rows (each at least 44px high) above the list. New requests add a `n new` badge. */
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole('button', { name: /Review requests 3/ })).toBeInTheDocument();
    await expect(c.getByText('2 new')).toBeInTheDocument();
    await expect(c.getByRole('button', { name: /Open a PR/ })).toBeInTheDocument();
  },
};
/** No request (or only Dismissed ones): the row stays, with `0`. */
export const NoReviewRequests: Story = {
  parameters: { queryData: [...SEEDS, [keys.reviewRequests(), { items: [], total: 0 }]] },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('button', { name: /Review requests 0/ })).toBeInTheDocument();
  },
};
/** "Open a PR" pressed: the full-screen PR sheet. */
export const PrSheetOpen: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /Open a PR/ }));
    await expect(within(canvasElement).getByLabelText('PR URL or number')).toBeInTheDocument();
  },
};
