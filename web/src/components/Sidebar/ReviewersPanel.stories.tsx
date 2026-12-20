import type { Meta, StoryObj } from '@storybook/react-vite';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { Reviewer, ReviewersInfo } from '../../api/types';
import { inSidebar } from '../../../.storybook/decorators';
import { REVIEWERS_MIXED, REVIEWERS_NONE, REVIEWERS_READ_ONLY, SESSION_INFO } from '../../../.storybook/fixtures';
import { resetDetailsWrites, submitInBackground } from '../../lib/detailsWrites';
import { ReviewersPanel } from './ReviewersPanel';

const SESSION_ID = SESSION_INFO.id;

function seeds(reviewers: ReviewersInfo | Error | undefined) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    ...(reviewers ? [[keys.reviewers(SESSION_ID), reviewers] as const] : []),
  ] as const;
}

function only(...rows: Partial<Reviewer>[]): ReviewersInfo {
  return {
    reviewers: rows.map((r) => ({
      kind: 'user',
      login: 'someone',
      name: null,
      avatar_url: null,
      state: 'awaiting',
      as_code_owner: false,
      is_viewer: false,
      ...r,
    })),
    viewer_can_request: true,
    author_login: 'author',
    poll_interval_secs: 60,
  };
}

const meta = {
  title: 'Sidebar/ReviewersPanel',
  component: ReviewersPanel,
  args: { sessionId: SESSION_ID },
  argTypes: { sessionId: { control: false } },
  parameters: { queryData: seeds(REVIEWERS_MIXED) },
  decorators: [inSidebar(340, 360)],
  // The changes on their way and the failures are kept in memory per session (`lib/detailsWrites.ts`): start each story clean.
  beforeEach: () => resetDetailsWrites(),
} satisfies Meta<typeof ReviewersPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Awaiting (a person, a Team requested through CODEOWNERS `ⓒ`, a Team the viewer cannot see, an Enterprise Team, Copilot), then Changes requested, Approved (someone else's and the viewer's own: no ↻), Commented. ✕ / ↻ appear on hover and focus; Copilot and the two hidden Teams have none. */
export const Default: Story = {};
export const Team: Story = { parameters: { queryData: seeds(only({ kind: 'team', login: 'acme/core', name: 'Core' })) } };
export const CodeOwner: Story = { parameters: { queryData: seeds(only({ login: 'sato', as_code_owner: true })) } };
/** A request to a Team the viewer cannot see: `Team (not visible)`, no actions. */
export const HiddenTeam: Story = { parameters: { queryData: seeds(only({ kind: 'hidden_team', login: '' })) } };
/** An Enterprise Team: shown by its slug, no actions. */
export const EnterpriseTeam: Story = {
  parameters: { queryData: seeds(only({ kind: 'hidden_team', login: 'acme-ent/platform' })) },
};
/** Copilot is a Bot: the squarer avatar, and neither ✕ nor ↻ (REST cannot take a Bot off). */
export const Bot: Story = {
  parameters: { queryData: seeds(only({ kind: 'bot', login: 'copilot-pull-request-reviewer' })) },
};
export const OthersApprove: Story = { parameters: { queryData: seeds(only({ login: 'sato', state: 'approved' })) } };
export const ChangesRequested: Story = {
  parameters: { queryData: seeds(only({ login: 'ken-r', state: 'changes_requested' })) },
};
export const Commented: Story = { parameters: { queryData: seeds(only({ login: 'lena', state: 'commented' })) } };
/** The viewer's own rows: ✕ on a pending request, no ↻ after their own review. */
export const OwnRows: Story = {
  parameters: {
    queryData: seeds(
      only({ login: 'noi', state: 'awaiting', is_viewer: true }, { login: 'noi-2', state: 'approved', is_viewer: true }),
    ),
  },
};
/** With permission, rows with and without ✕ / ↻ (a Bot, a hidden Team, the viewer's own review) keep the same 20px slot, so the state labels' right edges line up. */
export const AlignedLabels: Story = {
  parameters: {
    queryData: seeds(
      only(
        { login: 'mika-dev', state: 'awaiting' },
        { kind: 'bot', login: 'copilot-pull-request-reviewer', state: 'commented' },
        { kind: 'hidden_team', login: '', state: 'awaiting' },
        { login: 'noi', state: 'approved', is_viewer: true },
      ),
    ),
  },
};
export const Empty: Story = { parameters: { queryData: seeds(REVIEWERS_NONE) } };
export const Loading: Story = { parameters: { queryData: seeds(undefined) } };
/** The read failed: GitHub's message inside the panel (no toast). */
export const LoadFailed: Story = { parameters: { queryData: seeds(new ApiError(502, 'GitHub request failed')) } };
/** Without write or triage permission (or a merged PR): the same rows and no ✕ / ↻ (and no `+` in its section heading). */
export const NoPermission: Story = { parameters: { queryData: seeds(REVIEWERS_READ_ONLY) } };

/** ✕ pressed while the request is in flight (the answer never comes): the row's button stays focused but ignores clicks (`aria-disabled`), and the other rows are untouched. */
export const Running: Story = {
  parameters: { stubbedFetch: true, queryData: seeds(only({ login: 'mika-dev' }, { login: 'ken-r' })) },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const button = within(canvasElement).getByRole('button', { name: 'Remove review request from mika-dev' });
    await userEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'));
  },
};

/** A refused ✕ / ↻ (here a 422 on ↻): one line above the list, the rows unchanged. */
export const ActionFailed: Story = {
  parameters: { stubbedFetch: true, queryData: seeds(only({ login: 'sato', state: 'approved' })) },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Review cannot be requested from pull request author' }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      }),
    );
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Re-request review from sato' }));
    await waitFor(() => expect(canvas.getByRole('alert')).toHaveTextContent(/^GitHub refused the review request:/));
  },
};

/** Starts a request from the dialog (§54 「送ったら閉じる」) whose `send` is `send`, for the stories of its states. */
const requestFromDialog = (send: () => Promise<{ notAdded?: string[] }>) =>
  submitInBackground({
    session: SESSION_ID,
    section: 'reviewers',
    change: {
      kind: 'reviewers',
      add: [
        { kind: 'user', login: 'ken-r', name: 'Ken R', avatar_url: null, suggested_reason: null, recent: false },
        { kind: 'team', login: 'acme/core', name: null, avatar_url: null, suggested_reason: null, recent: false },
      ],
    },
    send,
    idle: async () => undefined,
  });

/** A request sent from the dialog and not answered yet: the person and the Team are rows already, ● awaiting, dimmed, with a spinner where ✕ goes. */
export const RequestSending: Story = {
  beforeEach: () => requestFromDialog(() => new Promise(() => undefined)),
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(within(canvasElement).getByText('ken-r').closest('li')).toHaveAttribute('aria-busy', 'true'));
  },
};
/** A refused request (422): one line above the rows with `Retry`, the rows as they were. */
export const RequestRefused: Story = {
  beforeEach: () => requestFromDialog(() => Promise.reject(new ApiError(422, 'Review cannot be requested from pull request author'))),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole('alert')).toHaveTextContent(/^GitHub refused the review request:/));
    await expect(canvas.getByRole('button', { name: 'Retry' })).toBeVisible();
  },
};
/** GitHub left a person out (no access): `GitHub didn't add: …` in the same place, no `Retry`. */
export const RequestNotAdded: Story = {
  beforeEach: () => requestFromDialog(() => Promise.resolve({ notAdded: ['sato'] })),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByText(/GitHub didn't add: sato\./)).toBeVisible());
    await expect(canvas.queryByRole('button', { name: 'Retry' })).toBeNull();
  },
};

/** Puts the cached list into the state a failed re-read leaves it in: the rows stay, the query is in error. */
function RefreshFails({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  useEffect(() => {
    const query = qc.getQueryCache().find({ queryKey: keys.reviewers(SESSION_ID) });
    query?.setState({ status: 'error', error: new ApiError(502, 'GitHub request failed'), fetchStatus: 'idle', errorUpdateCount: 1, errorUpdatedAt: Date.now() });
  }, [qc]);
  return <>{children}</>;
}

/** A re-read failed while the list is on screen: `Failed to refresh reviewers` above the rows (the first read failing is LoadFailed). */
export const RefreshFailed: Story = {
  parameters: { queryData: seeds(REVIEWERS_MIXED) },
  decorators: [
    (Story) => (
      <RefreshFails>
        <Story />
      </RefreshFails>
    ),
  ],
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(within(canvasElement).getByText('Failed to refresh reviewers: GitHub request failed')).toBeVisible());
  },
};
