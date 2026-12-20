import type { Meta, StoryObj } from '@storybook/react-vite';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DetailsInfo, DetailsProjectsInfo, MergeInfo } from '../../api/types';
import { resetDetailsWrites } from '../../lib/detailsWrites';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';
import { inSidebar } from '../../../.storybook/decorators';
import {
  DETAILS_ASSIGNEE_CANDIDATES,
  DETAILS_EMPTY,
  DETAILS_FULL,
  DETAILS_LABEL_CANDIDATES,
  DETAILS_PROJECT_CANDIDATES,
  DETAILS_PROJECTS_CLOSED,
  DETAILS_PROJECTS_COLORS,
  DETAILS_PROJECTS_EMPTY,
  DETAILS_PROJECTS_FULL,
  DETAILS_PROJECTS_LONG_STATUS,
  DETAILS_PROJECTS_PARTLY_READ_ONLY,
  DETAILS_PROJECTS_READ_ONLY,
  DETAILS_PROJECTS_SCOPE_MISSING,
  DETAILS_MILESTONE_CANDIDATES,
  DETAILS_READ_ONLY,
  REVIEWERS_MIXED,
  REVIEWERS_NONE,
  SESSION_INFO,
  SESSIONS_QUIET,
} from '../../../.storybook/fixtures';
import { PrActionDialog } from '../PrActionDialog/PrActionDialog';
import { DetailsPanel } from './DetailsPanel';

const SESSION_ID = SESSION_INFO.id;

function seeds(details: DetailsInfo | undefined, reviewers = REVIEWERS_MIXED, ...more: Array<readonly [readonly unknown[], unknown]>) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.reviewers(SESSION_ID), reviewers],
    ...(details ? [[keys.details(SESSION_ID), details] as const] : []),
    // The Projects list is its own request (§55); the default is three projects, a story swaps it.
    [keys.detailsProjects(SESSION_ID), DETAILS_PROJECTS_FULL],
    ...more,
  ] as never;
}

/** The default panel with the Projects list replaced. */
function projectSeeds(projects: DetailsProjectsInfo, ...more: Array<readonly [readonly unknown[], unknown]>) {
  return seeds(DETAILS_FULL, REVIEWERS_MIXED, [keys.detailsProjects(SESSION_ID), projects], ...more);
}

const meta = {
  title: 'Sidebar/DetailsPanel',
  component: DetailsPanel,
  args: { sessionId: SESSION_ID, shown: true },
  argTypes: { sessionId: { control: false } },
  parameters: { queryData: seeds(DETAILS_FULL) },
  decorators: [inSidebar(340, 560)],
  // The changes on their way and the failures are kept in memory per session (`lib/detailsWrites.ts`): start each story clean.
  beforeEach: () => resetDetailsWrites(),
} satisfies Meta<typeof DetailsPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Reviewers (as before), then Assignees, Labels (colour dot; the white one has a faint ring) and Milestone, each under its English heading with a `+` at the right end. `×` appears on hover and focus; the whole panel scrolls as one. */
export const Default: Story = {};
/** Nothing set: `No one — assign yourself`, `None yet`, `No milestone`; Reviewers has no rows either. */
export const Empty: Story = { parameters: { queryData: seeds(DETAILS_EMPTY, REVIEWERS_NONE) } };
/** The first read of Assignees / Labels / Milestone is still on its way. */
export const Loading: Story = { parameters: { queryData: seeds(undefined) } };
/** The viewer cannot edit: the values without `+`, `×` or `assign yourself`; Reviewers keeps its own rule (`viewer_can_request`). */
export const NoPermission: Story = { parameters: { queryData: seeds(DETAILS_READ_ONLY) } };
/** No permission and nothing set: plain `No one`, `None yet`, `No milestone`. */
export const NoPermissionEmpty: Story = { parameters: { queryData: seeds({ ...DETAILS_EMPTY, viewer_can_edit: false, viewer_can_create_labels: false }) } };
/** A closed milestone, `Closed` faintly after its name. */
export const ClosedMilestone: Story = {
  parameters: { queryData: seeds({ ...DETAILS_FULL, milestone: { number: 1, title: 'v1.0', state: 'closed', due_on: null } }) },
};
/** Long names truncate with an ellipsis (the full text is the row's title). */
export const LongNames: Story = {
  parameters: {
    queryData: seeds({
      ...DETAILS_FULL,
      labels: [{ name: 'a-very-long-label-name-that-does-not-fit-in-a-narrow-sidebar-at-all', color: '0e8a16', description: null }],
      milestone: { number: 2, title: 'A milestone with a very long title that needs to be cut off', state: 'open', due_on: null },
    }),
  },
};

/** Puts the cached details into the state a failed read leaves them in (`withData` false: no data). */
function DetailsFail({ withData, children }: { withData: boolean; children: ReactNode }) {
  const qc = useQueryClient();
  useEffect(() => {
    const cache = qc.getQueryCache();
    const query = cache.find({ queryKey: keys.details(SESSION_ID) }) ?? cache.build(qc, { queryKey: keys.details(SESSION_ID) });
    query.setState({
      ...(withData ? {} : { data: undefined, dataUpdatedAt: 0 }),
      status: 'error',
      error: new ApiError(502, 'GitHub request failed'),
      fetchStatus: 'idle',
      errorUpdateCount: 1,
      errorUpdatedAt: Date.now(),
    });
  }, [qc, withData]);
  return <>{children}</>;
}

/** The first read failed: GitHub's message in place of the three sections (Reviewers is its own read). */
export const LoadFailed: Story = {
  parameters: { queryData: seeds(undefined) },
  decorators: [
    (Story) => (
      <DetailsFail withData={false}>
        <Story />
      </DetailsFail>
    ),
  ],
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(within(canvasElement).getByText('Failed to load details: GitHub request failed')).toBeVisible());
  },
};

/** A re-read failed while the values are on screen: `Failed to refresh details` above Assignees. */
export const RefreshFailed: Story = {
  decorators: [
    (Story) => (
      <DetailsFail withData>
        <Story />
      </DetailsFail>
    ),
  ],
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(within(canvasElement).getByText('Failed to refresh details: GitHub request failed')).toBeVisible());
  },
};

/** `×` pressed while the request is in flight (the answer never comes): the button stays focused but ignores clicks (`aria-disabled`). */
export const Running: Story = {
  parameters: { stubbedFetch: true },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const button = within(canvasElement).getByRole('button', { name: 'Remove label bug' });
    await userEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'));
  },
};

/** A refused `×` (422): one line above that section's rows, the rows unchanged. */
export const RemoveRefused: Story = {
  parameters: { stubbedFetch: true },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockResolvedValue(json({ error: 'Could not resolve to a Label' }, 422));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Remove label bug' }));
    await waitFor(() => expect(canvas.getByRole('alert')).toHaveTextContent(/^GitHub refused the change: Could not resolve/));
  },
};

/** Any other failure of `×`. */
export const RemoveFailed: Story = {
  parameters: { stubbedFetch: true },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockResolvedValue(json({ error: 'GitHub request failed' }, 502));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Remove assignee noi' }));
    await waitFor(() => expect(canvas.getByRole('alert')).toHaveTextContent(/^Failed to update the pull request:/));
  },
};

/** assign yourself while GitHub silently ignores it (the viewer is not assignable): the answer has no assignee and `not_added` names the viewer; the line sits above the section's rows. */
export const AssignYourselfIgnored: Story = {
  parameters: { stubbedFetch: true, queryData: seeds(DETAILS_EMPTY) },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockResolvedValue(json({ ...DETAILS_EMPTY, not_added: ['noi'] }));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'assign yourself' }));
    await waitFor(() => expect(canvas.getByText(/GitHub didn't add: noi\./)).toBeVisible());
  },
};

const dialogCandidates = [
  [keys.detailsCandidates(SESSION_ID, 'assignees', ''), { items: DETAILS_ASSIGNEE_CANDIDATES }],
  [keys.detailsCandidates(SESSION_ID, 'labels', ''), { items: DETAILS_LABEL_CANDIDATES }],
  [keys.detailsCandidates(SESSION_ID, 'milestones', ''), { items: DETAILS_MILESTONE_CANDIDATES }],
  [keys.detailsCandidates(SESSION_ID, 'projects', ''), { items: DETAILS_PROJECT_CANDIDATES }],
] as const;

/** The `+` of Assignees opens Add assignees. */
export const AddAssigneesOpen: Story = {
  parameters: { layout: 'fullscreen', queryData: seeds(DETAILS_FULL, REVIEWERS_MIXED, ...dialogCandidates) },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Add assignees' }));
    await waitFor(() => expect(within(document.body).getByRole('dialog', { name: 'Add assignees' })).toBeVisible());
  },
};
/** The `+` of Labels opens Add labels. */
export const AddLabelsOpen: Story = {
  parameters: { layout: 'fullscreen', queryData: seeds(DETAILS_FULL, REVIEWERS_MIXED, ...dialogCandidates) },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Add labels' }));
    await waitFor(() => expect(within(document.body).getByRole('dialog', { name: 'Add labels' })).toBeVisible());
  },
};
/** The `+` of Milestone opens Set milestone (also when one is set: it can be replaced). */
export const SetMilestoneOpen: Story = {
  parameters: { layout: 'fullscreen', queryData: seeds(DETAILS_FULL, REVIEWERS_MIXED, ...dialogCandidates) },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Set milestone' }));
    await waitFor(() => expect(within(document.body).getByRole('dialog', { name: 'Set milestone' })).toBeVisible());
  },
};

// Issue #1167 (docs/design.md §68): the pull request actions above Lock conversation (the state and `pr_draft` of the session's row in the list, the permissions from the read of `GET merge`).
// The same read is seeded under `keys.merge` too: the confirmation dialog reads it, and the Storybook client is offline, so a GET would never be answered.
const prActions = (read: { state: 'open' | 'closed'; is_draft: boolean; can_update?: boolean; can_close?: boolean; can_reopen?: boolean }, pr_state: 'open' | 'closed' = read.state) => {
  const merge = { can_update: true, can_close: true, can_reopen: true, ...read };
  return seeds(DETAILS_FULL, REVIEWERS_MIXED, [keys.prActions(SESSION_ID), merge], [keys.merge(SESSION_ID), { ...merge, head_sha: SESSION_INFO.head_sha } as MergeInfo], [
    keys.sessions(),
    SESSIONS_QUIET.map((r) => (r.id === SESSION_ID ? { ...r, pr_state, pr_draft: read.is_draft } : r)),
  ]);
};
/** An open pull request: `Convert to draft` and a red `Close pull request`. */
export const PrActionsOpen: Story = { parameters: { queryData: prActions({ state: 'open', is_draft: false }) } };
/** A draft: `Ready for review` and `Close pull request`. */
export const PrActionsDraft: Story = { parameters: { queryData: prActions({ state: 'open', is_draft: true }) } };
/** Closed: `Reopen pull request` alone. */
export const PrActionsClosed: Story = { parameters: { queryData: prActions({ state: 'closed', is_draft: false }) } };
/** No permission to close or switch: no lines. */
export const PrActionsNoPermission: Story = {
  parameters: { queryData: prActions({ state: 'open', is_draft: false, can_update: false, can_close: false }) },
};

// -- Projects (Issue #1056, docs/design.md §55) ------------------------------------------------

/** Between Labels and Milestone: the project name over `Status: <value>` (a colour dot; `Status: None` when unset; none at all for a project without a Status field). The Status line is a button; `×` shows on hover and focus. */
export const Projects: Story = {};
/** The PR is in no project: `None yet` and the `+`. */
export const ProjectsEmpty: Story = { parameters: { queryData: projectSeeds(DETAILS_PROJECTS_EMPTY) } };
/** Every GitHub colour name once, on the dark and light themes (toolbar). */
export const ProjectsColors: Story = { parameters: { queryData: projectSeeds(DETAILS_PROJECTS_COLORS) } };
/** A closed project: `Closed` faintly after the name (it can still be changed). */
export const ProjectsClosed: Story = { parameters: { queryData: projectSeeds(DETAILS_PROJECTS_CLOSED) } };
/** The viewer cannot update the second project: its Status is plain text and it has no `×`. */
export const ProjectsPartlyReadOnly: Story = { parameters: { queryData: projectSeeds(DETAILS_PROJECTS_PARTLY_READ_ONLY) } };
/** A Status name too long for the sidebar: one 20px line ending in `…` on both the button row and the read-only row (the read-only one has the full name in its `title`); the short row is for comparison. */
export const ProjectsLongStatus: Story = { parameters: { queryData: projectSeeds(DETAILS_PROJECTS_LONG_STATUS) } };
/** No permission on the pull request: no `+`, `×` or Status button. */
export const ProjectsNoPermission: Story = { parameters: { queryData: projectSeeds(DETAILS_PROJECTS_READ_ONLY) } };
/** The token lacks the project scope: the heading without `+`, how many projects, and the command to copy. Other sections are unaffected. */
export const ProjectsScopeMissing: Story = {
  parameters: { queryData: projectSeeds(DETAILS_PROJECTS_SCOPE_MISSING) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('This pull request is in 2 project(s). Needs the project scope to show them.')).toBeVisible();
  },
};
/** The scope is missing and the PR is in no project (or the count is unknown). */
export const ProjectsScopeMissingNoCount: Story = {
  parameters: { queryData: projectSeeds({ ...DETAILS_PROJECTS_SCOPE_MISSING, hidden_count: 0 }) },
};
/** A `GITHUB_TOKEN`: no command to copy, a line about the token instead. */
export const ProjectsScopeMissingEnv: Story = {
  parameters: { queryData: projectSeeds({ ...DETAILS_PROJECTS_SCOPE_MISSING, token_source: 'env' }) },
};
/** The Projects read is still on its way; the other sections are shown. */
export const ProjectsLoading: Story = {
  parameters: {
    queryData: [
      [keys.session(SESSION_ID), SESSION_INFO],
      [keys.reviewers(SESSION_ID), REVIEWERS_MIXED],
      [keys.details(SESSION_ID), DETAILS_FULL],
    ] as never,
  },
};

/** The Details read failed but Projects loaded: only Reviewers and Projects are shown, with the failure line in place of Assignees / Labels / Milestone. */
export const DetailsFailedProjectsShown: Story = {
  parameters: { queryData: seeds(undefined) },
  decorators: [
    (Story) => (
      <DetailsFail withData={false}>
        <Story />
      </DetailsFail>
    ),
  ],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByText('Failed to load details: GitHub request failed')).toBeVisible());
    await expect(canvas.getByText('Q4 Roadmap')).toBeVisible();
  },
};

/** `×` refused with 403 `project_scope`: the change line and the command, in the section (not a failure line). */
export const ProjectsRemoveNeedsScope: Story = {
  parameters: { stubbedFetch: true },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockResolvedValue(
      json({ error: 'the GitHub token lacks the project scope', code: 'project_scope', token_source: 'gh' }, 403),
    );
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Remove from project Q4 Roadmap' }));
    await waitFor(() => expect(canvas.getByText('Needs the project scope to change projects.')).toBeVisible());
  },
};
/** A refused `×` (422). */
export const ProjectsRemoveRefused: Story = {
  parameters: { stubbedFetch: true },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockResolvedValue(json({ error: 'Could not remove the item' }, 422));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Remove from project Q4 Roadmap' }));
    await waitFor(() => expect(canvas.getByRole('alert')).toHaveTextContent(/^GitHub refused the change: Could not remove/));
  },
};
/** The `+` of Projects opens Add to projects. */
export const AddProjectsOpen: Story = {
  parameters: { layout: 'fullscreen', queryData: seeds(DETAILS_FULL, REVIEWERS_MIXED, ...dialogCandidates) },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Add to projects' }));
    await waitFor(() => expect(within(document.body).getByRole('dialog', { name: 'Add to projects' })).toBeVisible());
  },
};
/** The Status line opens Set status in that project. */
export const SetStatusOpen: Story = {
  parameters: { layout: 'fullscreen' },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Set status in Q4 Roadmap' }));
    await waitFor(() => expect(within(document.body).getByRole('dialog', { name: 'Set status in Q4 Roadmap' })).toBeVisible());
  },
};

// -- Writes from the dialogs go on in the background (Issue #1247, §54 「送ったら閉じる」) --

const pending = () => spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
const answering = (body: unknown, status = 200) => spyOn(globalThis, 'fetch').mockResolvedValue(json(body, status));
const body = () => within(document.body);
/** One section of the panel, so a name shown in two sections (ken-r in Reviewers and Assignees) is looked up in the right one. */
function section(canvasElement: HTMLElement, id: string) {
  const el = canvasElement.querySelector<HTMLElement>(`[data-details-section="${id}"]`);
  if (!el) throw new Error(`no details section ${id}`);
  return within(el);
}

/** Opens a dialog from its `+`, picks the option (and presses `submit`, for the multi-select ones): the dialog is gone at once. */
async function send(canvasElement: HTMLElement, plus: string, option: string | RegExp, submit?: string) {
  await userEvent.click(within(canvasElement).getByRole('button', { name: plus }));
  await userEvent.click(await body().findByRole('option', { name: option }));
  if (submit) await userEvent.click(body().getByRole('button', { name: submit }));
  await waitFor(() => expect(body().queryByRole('dialog')).toBeNull());
}
const dialogSeeds = (details: DetailsInfo = DETAILS_FULL) => ({ layout: 'fullscreen', queryData: seeds(details, REVIEWERS_MIXED, ...dialogCandidates) });

/** `Assign` closes the dialog; the person is already in Assignees, dimmed, with a spinner at the right end, until the answer comes (it never does here). */
export const AssigneesSending: Story = {
  parameters: { stubbedFetch: true, ...dialogSeeds() },
  beforeEach: () => {
    const spy = pending();
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await send(canvasElement, 'Add assignees', /ken-r/, 'Assign');
    await waitFor(() => expect(section(canvasElement, 'assignees').getByText('ken-r').closest('li')).toHaveAttribute('aria-busy', 'true'));
  },
};

/** A refused `Assign` (422): the line above Assignees' rows, with `Retry` (the picks are not in a dialog any more), and the row is gone. */
export const AssigneesRefused: Story = {
  parameters: { stubbedFetch: true, ...dialogSeeds() },
  beforeEach: () => {
    const spy = answering({ error: 'Could not resolve to a User' }, 422);
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await send(canvasElement, 'Add assignees', /ken-r/, 'Assign');
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole('alert')).toHaveTextContent(/^GitHub refused the change: Could not resolve/));
    await expect(canvas.getByRole('button', { name: 'Retry' })).toBeVisible();
  },
};

/** GitHub silently skipped the person (no access): `GitHub didn't add: …` in the same place, no `Retry` (sending again gives the same answer). */
export const AssigneesNotAdded: Story = {
  parameters: { stubbedFetch: true, ...dialogSeeds() },
  beforeEach: () => {
    const spy = answering({ ...DETAILS_FULL, not_added: ['ken-r'] });
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await send(canvasElement, 'Add assignees', /ken-r/, 'Assign');
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByText(/GitHub didn't add: ken-r\./)).toBeVisible());
    await expect(canvas.queryByRole('button', { name: 'Retry' })).toBeNull();
  },
};

/** A label on its way: its colour and name in Labels, dimmed with a spinner. */
export const LabelsSending: Story = {
  parameters: { stubbedFetch: true, ...dialogSeeds(DETAILS_EMPTY) },
  beforeEach: () => {
    const spy = pending();
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await send(canvasElement, 'Add labels', /enhancement/, 'Apply');
    await waitFor(() => expect(section(canvasElement, 'labels').getByText('enhancement').closest('li')).toHaveAttribute('aria-busy', 'true'));
  },
};

/** Choosing a milestone closes the dialog; the section shows the new one, dimmed with a spinner. */
export const MilestoneSending: Story = {
  parameters: { stubbedFetch: true, ...dialogSeeds() },
  beforeEach: () => {
    const spy = pending();
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await send(canvasElement, 'Set milestone', /v1\.3/);
    await waitFor(() => expect(within(canvasElement).getByText('v1.3').closest('li')).toHaveAttribute('aria-busy', 'true'));
  },
};

/** A refused milestone: the line with `Retry`, and the milestone as it was. */
export const MilestoneRefused: Story = {
  parameters: { stubbedFetch: true, ...dialogSeeds() },
  beforeEach: () => {
    const spy = answering({ error: 'Could not resolve to a Milestone' }, 422);
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await send(canvasElement, 'Set milestone', /v1\.3/);
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole('alert')).toHaveTextContent(/^GitHub refused the change:/));
    await expect(canvas.getByRole('button', { name: 'Retry' })).toBeVisible();
  },
};

/** A project on its way: its name, no Status yet, dimmed with a spinner. */
export const ProjectsAdding: Story = {
  parameters: { stubbedFetch: true, ...dialogSeeds() },
  beforeEach: () => {
    const spy = pending();
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await send(canvasElement, 'Add to projects', /Serpiff board/, 'Add');
    await waitFor(() => expect(within(canvasElement).getByText('Serpiff board').closest('li')).toHaveAttribute('aria-busy', 'true'));
  },
};

/** 403 `project_scope` after `Add`: the scope row in the Projects section (§55), no `Retry`. */
export const ProjectsAddNeedsScope: Story = {
  parameters: { stubbedFetch: true, ...dialogSeeds() },
  beforeEach: () => {
    const spy = answering({ error: 'the GitHub token lacks the project scope', code: 'project_scope', token_source: 'gh' }, 403);
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await send(canvasElement, 'Add to projects', /Serpiff board/, 'Add');
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByText('Needs the project scope to change projects.')).toBeVisible());
    await expect(canvas.queryByRole('button', { name: 'Retry' })).toBeNull();
  },
};

/** A Status chosen in the dialog replaces the row's value at once, dimmed with a spinner. */
export const StatusSending: Story = {
  parameters: { stubbedFetch: true, layout: 'fullscreen' },
  beforeEach: () => {
    const spy = pending();
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Set status in Q4 Roadmap' }));
    await userEvent.click(await body().findByRole('option', { name: 'Done' }));
    await waitFor(() => expect(body().queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(within(canvasElement).getByRole('button', { name: 'Set status in Q4 Roadmap' }).closest('li')).toHaveAttribute('aria-busy', 'true'));
  },
};

// -- Development, Notifications, Participants, Lock conversation (Issue #1057, §56) --

/** The four sections filled (it is the default): Development rows in each state, the subscription, four participants, an unlocked conversation. */
export const FourSections: Story = {};
/** Nothing in the four sections: `None yet` twice, an unsubscribed sentence with `Subscribe`, and `Lock conversation`. */
export const FourSectionsEmpty: Story = { parameters: { queryData: seeds({ ...DETAILS_FULL, ...DETAILS_QUIET }) } };
/** Locked with a reason: `Locked as too heated` and `Unlock conversation`. */
export const LockedWithReason: Story = {
  parameters: { queryData: seeds({ ...DETAILS_FULL, lock: { locked: true, reason: 'too_heated' } }) },
};
/** Locked with no reason: just `Locked`. */
export const LockedNoReason: Story = {
  parameters: { queryData: seeds({ ...DETAILS_FULL, lock: { locked: true, reason: null } }) },
};
/** A viewer who cannot edit sees the lock state only (no button), and nothing at all when unlocked. */
export const LockedReadOnly: Story = {
  parameters: { queryData: seeds({ ...DETAILS_FULL, viewer_can_edit: false, viewer_can_create_labels: false, lock: { locked: true, reason: 'spam' } }) },
};
/** The repository is ignored: its own sentence, and `Subscribe`. */
export const NotificationsIgnored: Story = {
  parameters: { queryData: seeds({ ...DETAILS_FULL, subscription: { state: 'ignored', viewer_can_subscribe: true } }) },
};
/** `viewerCanSubscribe` is false: the sentence without a button. */
export const NotificationsNoButton: Story = {
  parameters: { queryData: seeds({ ...DETAILS_FULL, subscription: { state: 'unsubscribed', viewer_can_subscribe: false } }) },
};
/** More than 20 closing Issues: the first 20, then a plain `+N more`. */
export const DevelopmentOverflow: Story = {
  parameters: {
    queryData: seeds({
      ...DETAILS_FULL,
      development: {
        repo: 'noi/serpiff',
        issues: Array.from({ length: 20 }, (_, i) => ({
          number: i + 1,
          title: `Closing Issue number ${i + 1}`,
          url: `https://github.com/noi/serpiff/issues/${i + 1}`,
          state: 'open' as const,
          state_reason: null,
          repo: 'noi/serpiff',
        })),
        total_count: 27,
      },
    }),
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('+7 more')).toBeVisible();
  },
};
/** More than 100 participants: the first 100 avatars, then `+N`; the heading carries the whole count. */
export const ParticipantsOverflow: Story = {
  parameters: {
    queryData: seeds({
      ...DETAILS_FULL,
      participants: { users: Array.from({ length: 100 }, (_, i) => ({ login: `user-${i + 1}`, name: null, avatar_url: null })), total_count: 130 },
    }),
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('+30')).toBeVisible();
  },
};
/** Only `PUT .../details/subscription` is refused (403 `notifications_scope`); the details re-read after it
 * succeeds, and any other request is a 404. */
function notificationsScopeFetch(tokenSource: 'gh' | 'env'): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method === 'PUT' && url.pathname.endsWith('/details/subscription')) {
      return json({ error: 'the GitHub token lacks the notifications scope', code: 'notifications_scope', token_source: tokenSource }, 403);
    }
    if (method === 'GET' && url.pathname.endsWith('/details')) {
      return json({ ...DETAILS_FULL, subscription: { state: 'unsubscribed', viewer_can_subscribe: true } });
    }
    return json({ error: `unexpected request: ${method} ${url.pathname}` }, 404);
  };
}
/** `Subscribe` refused with 403 `notifications_scope` (the `gh` login): the scope line and the command to copy, in the section. */
export const NotificationsNeedsScopeGh: Story = {
  parameters: { stubbedFetch: true, queryData: seeds({ ...DETAILS_FULL, subscription: { state: 'unsubscribed', viewer_can_subscribe: true } }) },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockImplementation(notificationsScopeFetch('gh'));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Subscribe' }));
    await waitFor(() => expect(canvas.getByText('Needs the notifications scope to change notifications.')).toBeVisible());
    await expect(canvas.getByText('gh auth refresh -s project,notifications')).toBeVisible();
  },
};
/** The same with a `GITHUB_TOKEN`: no command, a line about the token instead. */
export const NotificationsNeedsScopeEnv: Story = {
  parameters: { stubbedFetch: true, queryData: seeds({ ...DETAILS_FULL, subscription: { state: 'unsubscribed', viewer_can_subscribe: true } }) },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockImplementation(notificationsScopeFetch('env'));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Subscribe' }));
    await waitFor(() => expect(canvas.getByText('Add the notifications scope to GITHUB_TOKEN.')).toBeVisible());
  },
};
/** `Lock conversation` opens the lock dialog. */
export const LockDialogOpen: Story = {
  parameters: { layout: 'fullscreen' },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Lock conversation' }));
    await waitFor(() => expect(within(document.body).getByRole('dialog', { name: 'Lock conversation on this pull request' })).toBeVisible());
  },
};

/** Choosing `Lock conversation` in the dialog closes it at once; the Lock line says `Locking…` with a spinner until the answer (it never comes here). */
export const LockSending: Story = {
  parameters: { stubbedFetch: true, layout: 'fullscreen' },
  beforeEach: () => {
    const spy = pending();
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Lock conversation' }));
    await userEvent.click(within(await body().findByRole('dialog', { name: 'Lock conversation on this pull request' })).getByRole('button', { name: 'Lock conversation' }));
    await waitFor(() => expect(body().queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(within(canvasElement).getByText('Locking…', { selector: 'span' })).toBeVisible());
  },
};
/** A refused lock: the line above the Lock line with `Retry` (the reason chosen is sent again). */
export const LockRefused: Story = {
  parameters: { stubbedFetch: true, layout: 'fullscreen' },
  beforeEach: () => {
    const spy = answering({ error: 'Must have admin rights to Repository.' }, 422);
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Lock conversation' }));
    await userEvent.click(within(await body().findByRole('dialog', { name: 'Lock conversation on this pull request' })).getByRole('button', { name: 'Lock conversation' }));
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole('alert')).toHaveTextContent(/^GitHub refused the change: Must have admin/));
    await expect(canvas.getByRole('button', { name: 'Retry' })).toBeVisible();
  },
};

// -- The pull request actions go on in the background too (docs/design.md §68, §54 「送ったら閉じる」) --

/** `App.tsx` mounts the confirmation; the panel's stories mount it beside the panel. */
const withPrActionDialog = (Story: () => ReactNode) => (
  <>
    <Story />
    <PrActionDialog />
  </>
);
async function pressClose(canvasElement: HTMLElement) {
  await userEvent.click(within(canvasElement).getByRole('button', { name: 'Close pull request' }));
  const confirm = within(await body().findByRole('alertdialog')).getByRole('button', { name: 'Close pull request' });
  await waitFor(() => expect(confirm).toBeEnabled());
  await userEvent.click(confirm);
  await waitFor(() => expect(body().queryByRole('alertdialog')).toBeNull());
}

/** `Close pull request` in the confirmation closes it at once; the line says `Closing…` (dimmed, with a spinner) and both lines wait. */
export const PrActionSending: Story = {
  parameters: { stubbedFetch: true, layout: 'fullscreen', queryData: prActions({ state: 'open', is_draft: false }) },
  decorators: [withPrActionDialog],
  beforeEach: () => {
    const spy = pending();
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await pressClose(canvasElement);
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole('button', { name: 'Closing…' })).toHaveAttribute('aria-disabled', 'true'));
    await expect(canvas.getByRole('button', { name: 'Convert to draft' })).toHaveAttribute('aria-disabled', 'true');
  },
};
/** A refused close: the line above the actions with `Retry` (the same close is sent again). */
export const PrActionRefused: Story = {
  parameters: { stubbedFetch: true, layout: 'fullscreen', queryData: prActions({ state: 'open', is_draft: false }) },
  decorators: [withPrActionDialog],
  beforeEach: () => {
    const spy = answering({ error: 'Must have admin rights to Repository.' }, 422);
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement }) => {
    await pressClose(canvasElement);
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole('alert')).toHaveTextContent(/^GitHub refused the close: Must have admin/));
    await expect(canvas.getByRole('button', { name: 'Retry' })).toBeVisible();
  },
};
