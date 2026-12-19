import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import {
  REVIEWERS_MIXED,
  REVIEWER_RECENT_AND_SUGGESTIONS,
  REVIEWER_SEARCH_CO,
  REVIEWER_SUGGESTIONS,
  SESSION_INFO,
} from '../../../.storybook/fixtures';
import { LOADING } from '../../../.storybook/queryClient';
import { resetDetailsWrites } from '../../lib/detailsWrites';
import { RequestReviewersDialog } from './RequestReviewersDialog';

const SESSION_ID = SESSION_INFO.id;

function seeds(...candidates: Array<readonly [string, unknown]>) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.reviewers(SESSION_ID), REVIEWERS_MIXED],
    ...candidates.map(([q, value]) => [keys.reviewerCandidates(SESSION_ID, q), value] as const),
  ] as const;
}

const meta = {
  title: 'Sidebar/RequestReviewersDialog',
  component: RequestReviewersDialog,
  args: { sessionId: SESSION_ID, onClose: fn() },
  argTypes: { sessionId: { control: false } },
  parameters: { layout: 'fullscreen', queryData: seeds(['', { items: REVIEWER_SUGGESTIONS }]) },
  // The changes on their way and the failures are kept in memory per session (`lib/detailsWrites.ts`): start each story clean.
  beforeEach: () => resetDetailsWrites(),
} satisfies Meta<typeof RequestReviewersDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** An empty input lists GitHub's suggestions under a `Suggestions` heading, each with why (Commented on this PR / Changed these files / both). People who already have a pending request or wrote the PR are left out (`mika-dev` here is awaiting, so she is not listed). */
export const Suggestions: Story = {};

/** People asked recently come first under a `Recent` heading (a person and a Team here), then `Suggestions`; the arrows cross both groups. */
export const RecentAndSuggestions: Story = {
  parameters: { queryData: seeds(['', { items: REVIEWER_RECENT_AND_SUGGESTIONS }]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('group', { name: 'Recent' })).toBeVisible();
    await expect(canvas.getByRole('group', { name: 'Suggestions' })).toBeVisible();
    await expect(canvas.getByRole('option', { name: /acme\/compilers/ })).toBeVisible();
  },
};

export const LoadingSuggestions: Story = { parameters: { queryData: seeds(['', LOADING]) } };
export const NoSuggestions: Story = { parameters: { queryData: seeds(['', { items: [] }]) } };
export const LoadFailed: Story = { parameters: { queryData: seeds(['', new ApiError(502, 'GitHub request failed')]) } };

/** Typing searches 250 ms after the last key: people and Teams (`org/slug`, a person icon). */
export const SearchResults: Story = {
  parameters: { queryData: seeds(['', { items: REVIEWER_SUGGESTIONS }], ['co', { items: REVIEWER_SEARCH_CO }]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole('textbox'), 'co');
    await waitFor(() => expect(canvas.getByRole('option', { name: /acme\/core/ })).toBeVisible());
  },
};

export const NoMatches: Story = {
  parameters: { queryData: seeds(['', { items: REVIEWER_SUGGESTIONS }], ['zzz', { items: [] }]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole('textbox'), 'zzz');
    await waitFor(() => expect(canvas.getByText('No matches.')).toBeVisible());
  },
};

/** Several picks (the tick box, `aria-selected`) go out in one `Request`. */
export const Selected: Story = {
  parameters: { queryData: seeds(['', { items: REVIEWER_SUGGESTIONS }], ['co', { items: REVIEWER_SEARCH_CO }]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('option', { name: /ken-r/ }));
    await userEvent.type(canvas.getByRole('textbox'), 'co');
    await waitFor(() => expect(canvas.getByRole('option', { name: /acme\/core/ })).toBeVisible());
    await userEvent.click(canvas.getByRole('option', { name: /acme\/core/ }));
    await expect(canvas.getByText('2 selected')).toBeVisible();
  },
};

/** `Request` sends the picks and closes the dialog at once (the answer never comes here); the people and Teams show in the Reviewers section while they are being asked, and a failure is that section's line (DetailsPanel stories `RequestReviewersSending`, `RequestRefused`, `RequestNotAdded`; §54 「送ったら閉じる」). */
export const RequestCloses: Story = {
  parameters: { stubbedFetch: true },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('option', { name: /ken-r/ }));
    await userEvent.click(canvas.getByRole('option', { name: /sato/ }));
    await userEvent.click(canvas.getByRole('button', { name: 'Request' }));
    await waitFor(() => expect(args.onClose).toHaveBeenCalled());
  },
};
