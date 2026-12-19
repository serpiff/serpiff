import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { keys } from '../../api/queries';
import type { RepoSettings, ReviewRequestEntry, ReviewRequestsResponse } from '../../api/types';
import { narrowScreen } from '../../../.storybook/narrow';
import { overrideRemoteModeForStory } from '../../lib/remoteAccess';
import { REPO } from '../../../.storybook/fixtures';
import { ReviewRequestsDialog } from './ReviewRequestsDialog';

function ago(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function entry(
  repo_id: number,
  name: string,
  number: number,
  title: string,
  minutes: number,
  opts: { draft?: boolean; session_id?: number; author?: string; new?: boolean; dismissed?: boolean } = {},
): ReviewRequestEntry {
  return {
    repo_id,
    owner: 'noi',
    name,
    number,
    title,
    draft: opts.draft ?? false,
    updated_at: ago(minutes),
    author: opts.author ? { login: opts.author, avatar_url: '' } : null,
    session_id: opts.session_id ?? null,
    requested_at: ago(minutes + 1),
    new: opts.new ?? false,
    dismissed: opts.dismissed ?? false,
  };
}

const THREE_REPOS: ReviewRequestsResponse = {
  items: [
    entry(1, 'serpiff', 512, 'Show review requests in the header', 12, { author: 'mika-dev', new: true }),
    entry(2, 'serpiff-examples', 7, 'Update the sample workflow', 90, { author: 'github-actions', session_id: 31 }),
    entry(1, 'serpiff', 498, 'A long title that does not fit on one line so it is cut off with an ellipsis at the end', 400, { draft: true, author: 'mika-dev' }),
    entry(3, 'dotfiles', 21, 'Switch the shell prompt', 3000),
  ],
  total: 4,
};

function repoSettings(auto: boolean): RepoSettings {
  return {
    viewed_patterns: '',
    viewed_patterns_auto: false,
    viewed_patterns_confirm: true,
    max_managed_worktrees: null,
    auto_review_sessions: auto,
    auto_review_sessions_since: auto ? ago(60) : null,
  };
}

const REGISTERED_REPOS = [
  REPO,
  { ...REPO, id: 2, name: 'serpiff-examples', path: '/Users/me/dev/repo/serpiff-examples', display_path: '~/dev/repo/serpiff-examples', created_at: '2026-09-02T09:00:00Z' },
  { ...REPO, id: 3, name: 'dotfiles', path: '/Users/me/dev/repo/dotfiles', display_path: '~/dev/repo/dotfiles', created_at: '2026-09-03T09:00:00Z' },
];

/** Each registered repo's setting: `serpiff` is on (it stays listed), the others off. */
const AUTO_QUERY_DATA = [
  [keys.repos(), REGISTERED_REPOS],
  [keys.sessions(), []],
  [keys.repoSettings(1), repoSettings(true)],
  [keys.repoSettings(2), repoSettings(false)],
  [keys.repoSettings(3), repoSettings(false)],
] as const;

const meta = {
  title: 'ReviewRequests/ReviewRequestsDialog',
  component: ReviewRequestsDialog,
  args: { data: THREE_REPOS, errorMessage: null, onClose: fn(), onOpenSession: fn() },
  argTypes: { data: { control: false } },
  parameters: { layout: 'fullscreen', queryData: AUTO_QUERY_DATA },
} satisfies Meta<typeof ReviewRequestsDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Repos under `owner/name` headings, newest first; a row with a session has Open session (↗), the others Create session (+); a draft is marked. */
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getAllByRole('button', { name: /^Open session for/ })).toHaveLength(1);
    await expect(c.getAllByRole('button', { name: /^Create session for/ })).toHaveLength(3);
  },
};
const WITH_DISMISSED: ReviewRequestsResponse = {
  items: [
    ...THREE_REPOS.items,
    entry(1, 'serpiff', 477, 'Refactor the poller into one task per repo', 9000, { author: 'mika-dev', dismissed: true }),
    entry(2, 'serpiff-examples', 12, 'demo: callers across packages', 5000, { session_id: 40, dismissed: true }),
  ],
  total: 6,
};

/** #512 is new: a red dot at its avatar's top right (the other rows have none). The dot stays while the dialog is open; closing it marks the row as seen. */
export const NewRow: Story = {
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelectorAll('[data-testid="new-dot"]')).toHaveLength(1);
  },
};
/** Dismissed rows sit under a folded `Dismissed (K)`; the heading's N leaves them out. */
export const WithDismissedClosed: Story = {
  args: { data: WITH_DISMISSED },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole('button', { name: /Dismissed \(2\)/ })).toHaveAttribute('aria-expanded', 'false');
    await expect(c.queryByRole('button', { name: /^Restore pull request/ })).toBeNull();
  },
};
/** Opened: the dismissed rows are muted, grouped by repo, with Open / Create still pressable and Restore (↩) as the second button. (A failed Dismiss / Restore puts `Failed to dismiss: …` / `Failed to restore: …` under the row; there is no API behind Storybook to fail, so the dom test covers it.) */
export const WithDismissedOpen: Story = {
  args: { data: WITH_DISMISSED },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole('button', { name: /Dismissed \(2\)/ }));
    await expect(c.getAllByRole('button', { name: /^Restore pull request/ })).toHaveLength(2);
  },
};
/** Nothing left but dismissed rows: `No review requests.` above the folded `Dismissed (K)`. */
export const OnlyDismissed: Story = {
  args: {
    data: {
      items: WITH_DISMISSED.items.filter((i) => i.dismissed),
      total: 2,
    },
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('No review requests.')).toBeInTheDocument();
  },
};
/** Create session pressed: the request is in flight (Storybook never answers it), so the button spins and is aria-disabled. A failure's `Failed to create session: …` line is covered by the dom test (no API behind Storybook to fail). */
export const Creating: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Create session for pull request #512' }));
    await waitFor(() =>
      expect(within(canvasElement).getByRole('button', { name: 'Creating session for pull request #512' })).toHaveAttribute('aria-disabled', 'true'),
    );
  },
};
/** One repo still gets its heading, like the PR picker's single section. */
export const OneRepo: Story = {
  args: { data: { items: THREE_REPOS.items.filter((i) => i.repo_id === 1), total: 2 } },
};
/** `total` is more than the rows that came back: the heading says "50 of 87". */
export const Truncated: Story = {
  args: {
    data: {
      items: Array.from({ length: 50 }, (_, i) => entry(1 + (i % 2), i % 2 === 0 ? 'serpiff' : 'dotfiles', 600 - i, `Change number ${i + 1}`, 10 + i * 30)),
      total: 87,
    },
  },
};
export const Loading: Story = { args: { data: undefined } };
export const LoadError: Story = { args: { data: undefined, errorMessage: 'GitHub request failed (502)' } };
/** The last request left none (the chip is gone, but the dialog may still be open). */
export const Empty: Story = { args: { data: { items: [], total: 0 } } };

/** Paid: under the lists, `Create a session when my review is requested` with a checkbox per repo (the ones with a row, Dismissed-only included) and the note, in quiet text. */
export const AutoSessions: Story = {
  args: { data: WITH_DISMISSED },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole('group', { name: 'Create a session when my review is requested' })).toBeInTheDocument();
    await expect(c.getByRole('checkbox', { name: 'noi/serpiff' })).toBeChecked();
    await expect(c.getByRole('checkbox', { name: 'noi/dotfiles' })).not.toBeChecked();
  },
};
/** No requests: `No review requests.` and, under it, the checkboxes for every registered repo (a setting that works for the requests to come). */
export const AutoSessionsNoRequests: Story = {
  args: { data: { items: [], total: 0 } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByText('No review requests.')).toBeInTheDocument();
    await expect(c.getAllByRole('checkbox')).toHaveLength(3);
  },
};

/** The narrow screen (docs/design.md §93): a full-screen sheet, 44px buttons on the rows, and no auto-create checkboxes (they write the repositories' settings). */
export const Narrow: Story = {
  beforeEach: () => narrowScreen(),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getAllByRole('button', { name: /^Create session for/ })).toHaveLength(3);
    await expect(within(canvasElement).queryByText('Create a session when my review is requested')).toBeNull();
  },
};

/** Over remote access (docs/design.md §93): Create / Open session only. No Dismiss or Restore, no folded Dismissed list, no auto-create checkboxes. */
export const NarrowRemote: Story = {
  args: { data: WITH_DISMISSED },
  beforeEach: () => {
    const narrow = narrowScreen();
    const back = overrideRemoteModeForStory(true);
    return () => {
      back();
      narrow();
    };
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.queryByRole('button', { name: /^Dismiss pull request/ })).toBeNull();
    await expect(c.queryByRole('button', { name: /Dismissed \(/ })).toBeNull();
    await expect(c.getAllByRole('button', { name: /^Create session for/ })).toHaveLength(3);
  },
};
