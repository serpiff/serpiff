import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DetailsCandidateKind } from '../../api/types';
import {
  DETAILS_ASSIGNEE_CANDIDATES,
  DETAILS_EMPTY,
  DETAILS_LABEL_CANDIDATES,
  DETAILS_MILESTONE_CANDIDATES,
  DETAILS_MILESTONE_SEARCH_V,
  DETAILS_PROJECT_CANDIDATES,
  DETAILS_PROJECTS_FULL,
  detailsProjectItem,
  SESSION_INFO,
} from '../../../.storybook/fixtures';
import { LOADING } from '../../../.storybook/queryClient';
import { resetDetailsWrites } from '../../lib/detailsWrites';
import { AddAssigneesDialog, AddLabelsDialog, AddToProjectsDialog, LockConversationDialog, SetMilestoneDialog, SetProjectStatusDialog } from './DetailsDialogs';

const SESSION_ID = SESSION_INFO.id;

function seeds(kind: DetailsCandidateKind, details: unknown, ...candidates: Array<readonly [string, unknown]>) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.details(SESSION_ID), details],
    [keys.detailsProjects(SESSION_ID), DETAILS_PROJECTS_FULL],
    ...candidates.map(([q, value]) => [keys.detailsCandidates(SESSION_ID, kind, q), value] as const),
  ] as const;
}

const meta = {
  title: 'Sidebar/DetailsDialogs',
  component: AddAssigneesDialog,
  args: { sessionId: SESSION_ID, onClose: fn() },
  argTypes: { sessionId: { control: false } },
  parameters: { layout: 'fullscreen' },
  // The changes on their way and the failures are kept in memory per session (`lib/detailsWrites.ts`): start each story clean.
  beforeEach: () => resetDetailsWrites(),
} satisfies Meta<typeof AddAssigneesDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

// -- Add assignees ----------------------------------------------------------------------------

/** An empty input lists who can be assigned, the viewer (`noi`) first. Those already assigned are left out. */
export const AssigneesList: Story = {
  parameters: {
    queryData: seeds('assignees', DETAILS_EMPTY, ['', { items: [{ login: 'noi', name: null, avatar_url: null, bot: false }, ...DETAILS_ASSIGNEE_CANDIDATES] }]),
  },
};
export const AssigneesLoading: Story = { parameters: { queryData: seeds('assignees', DETAILS_EMPTY, ['', LOADING]) } };
export const AssigneesNoMatch: Story = { parameters: { queryData: seeds('assignees', DETAILS_EMPTY, ['', { items: [] }]) } };
export const AssigneesLoadFailed: Story = { parameters: { queryData: seeds('assignees', DETAILS_EMPTY, ['', new ApiError(502, 'GitHub request failed')]) } };

/** Several picks (the tick box, `aria-selected`) go out in one `Assign`. */
export const AssigneesSelected: Story = {
  parameters: { queryData: seeds('assignees', DETAILS_EMPTY, ['', { items: DETAILS_ASSIGNEE_CANDIDATES }]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('option', { name: /ken-r/ }));
    await userEvent.click(canvas.getByRole('option', { name: /sato/ }));
    await expect(canvas.getByText('2 selected')).toBeVisible();
  },
};

const assignKenAndSato: NonNullable<Story['play']> = async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  await userEvent.click(canvas.getByRole('option', { name: /ken-r/ }));
  await userEvent.click(canvas.getByRole('option', { name: /sato/ }));
  await userEvent.click(canvas.getByRole('button', { name: 'Assign' }));
};

/** `Assign` sends the picks and closes the dialog at once; the write goes on in the background (Issue #1247, §54 「送ったら閉じる」). Its row and any failure are in the Assignees section (the DetailsPanel stories `AssigneesSending`, `AssigneesRefused`, `AssigneesNotAdded`). */
export const AssigneesSendCloses: Story = {
  parameters: { stubbedFetch: true, queryData: seeds('assignees', DETAILS_EMPTY, ['', { items: DETAILS_ASSIGNEE_CANDIDATES }]) },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
    return () => spy.mockRestore();
  },
  play: async (context) => {
    await assignKenAndSato(context);
    await waitFor(() => expect(context.args.onClose).toHaveBeenCalled());
  },
};

// -- Add labels -------------------------------------------------------------------------------

/** Labels with their colour dot and description; those already on the PR are left out. */
export const LabelsList: StoryObj<typeof AddLabelsDialog> = {
  render: (args) => <AddLabelsDialog {...args} />,
  parameters: { queryData: seeds('labels', DETAILS_EMPTY, ['', { items: DETAILS_LABEL_CANDIDATES }]) },
};
export const LabelsSelected: StoryObj<typeof AddLabelsDialog> = {
  render: (args) => <AddLabelsDialog {...args} />,
  parameters: { queryData: seeds('labels', DETAILS_EMPTY, ['', { items: DETAILS_LABEL_CANDIDATES }]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('option', { name: /documentation/ }));
    await userEvent.click(canvas.getByRole('option', { name: /question/ }));
    await expect(canvas.getByText('2 selected')).toBeVisible();
  },
};
export const LabelsNoMatch: StoryObj<typeof AddLabelsDialog> = {
  render: (args) => <AddLabelsDialog {...args} />,
  parameters: { queryData: seeds('labels', DETAILS_EMPTY, ['', { items: [] }]) },
};

/** A name no label has: the last row is `+ Create label "needs triage"` with the colour the dialog drew. */
export const LabelsCreateRow: StoryObj<typeof AddLabelsDialog> = {
  render: (args) => <AddLabelsDialog {...args} />,
  // The colour is drawn at random when the dialog opens: fixed here so the story looks the same each time.
  beforeEach: () => {
    const spy = spyOn(Math, 'random').mockReturnValue(0.3);
    return () => spy.mockRestore();
  },
  parameters: { queryData: seeds('labels', DETAILS_EMPTY, ['', { items: DETAILS_LABEL_CANDIDATES }], ['needs triage', { items: [] }]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole('textbox'), 'needs triage');
    await waitFor(() => expect(canvas.getByRole('option', { name: 'Create label "needs triage"' })).toBeVisible());
  },
};
/** The create row, picked: a ticked `New` row at the top (the label is made when the picks are sent: `Apply`, Enter, or any close). */
export const LabelsNewPicked: StoryObj<typeof AddLabelsDialog> = {
  render: (args) => <AddLabelsDialog {...args} />,
  // The colour is drawn at random when the dialog opens: fixed here so the story looks the same each time.
  beforeEach: () => {
    const spy = spyOn(Math, 'random').mockReturnValue(0.3);
    return () => spy.mockRestore();
  },
  parameters: { queryData: seeds('labels', DETAILS_EMPTY, ['', { items: DETAILS_LABEL_CANDIDATES }], ['needs triage', { items: [] }]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole('textbox'), 'needs triage');
    await userEvent.click(await canvas.findByRole('option', { name: 'Create label "needs triage"' }));
    await userEvent.clear(canvas.getByRole('textbox'));
    await userEvent.click(await canvas.findByRole('option', { name: /documentation/ }));
    await expect(canvas.getByRole('option', { name: 'needs triage, New' })).toBeVisible();
    await expect(canvas.getByText('2 selected')).toBeVisible();
  },
};
/** A viewer below WRITE (TRIAGE) can add labels but not create them: no create row. */
export const LabelsCannotCreate: StoryObj<typeof AddLabelsDialog> = {
  render: (args) => <AddLabelsDialog {...args} />,
  parameters: {
    queryData: seeds('labels', { ...DETAILS_EMPTY, viewer_can_create_labels: false }, ['', { items: DETAILS_LABEL_CANDIDATES }], ['needs triage', { items: [] }]),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole('textbox'), 'needs triage');
    await waitFor(() => expect(canvas.getByText('No matching labels')).toBeVisible());
  },
};

// -- Set milestone ----------------------------------------------------------------------------

/** Open milestones by due date (those without one last). Choosing one (click or Enter) sets it at once. */
export const MilestoneList: StoryObj<typeof SetMilestoneDialog> = {
  render: (args) => <SetMilestoneDialog {...args} />,
  parameters: { queryData: seeds('milestones', DETAILS_EMPTY, ['', { items: DETAILS_MILESTONE_CANDIDATES }]) },
};
/** Typing searches open and closed milestones; the closed one has `Closed` at the right. */
export const MilestoneSearch: StoryObj<typeof SetMilestoneDialog> = {
  render: (args) => <SetMilestoneDialog {...args} />,
  parameters: {
    queryData: seeds('milestones', DETAILS_EMPTY, ['', { items: DETAILS_MILESTONE_CANDIDATES }], ['v', { items: DETAILS_MILESTONE_SEARCH_V }]),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole('textbox'), 'v');
    await waitFor(() => expect(canvas.getByRole('option', { name: /v1\.0/ })).toBeVisible());
  },
};
export const MilestoneNoMatch: StoryObj<typeof SetMilestoneDialog> = {
  render: (args) => <SetMilestoneDialog {...args} />,
  parameters: { queryData: seeds('milestones', DETAILS_EMPTY, ['', { items: [] }]) },
};
/** Choosing one sends it and closes the dialog at once (the answer never comes here); the row shows the new value in the section (DetailsPanel story `MilestoneSending`). */
export const MilestoneSendCloses: StoryObj<typeof SetMilestoneDialog> = {
  render: (args) => <SetMilestoneDialog {...args} />,
  parameters: { stubbedFetch: true, queryData: seeds('milestones', DETAILS_EMPTY, ['', { items: DETAILS_MILESTONE_CANDIDATES }]) },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByRole('option', { name: /v1\.3/ }));
    await waitFor(() => expect(args.onClose).toHaveBeenCalled());
  },
};

// -- Add to projects (Issue #1056, docs/design.md §55) ------------------------------------------

/** The repository's projects first, then the owner's (the server's order); owner/number under each name. */
export const ProjectsList: StoryObj<typeof AddToProjectsDialog> = {
  render: (args) => <AddToProjectsDialog {...args} />,
  parameters: { queryData: seeds('projects', DETAILS_EMPTY, ['', { items: DETAILS_PROJECT_CANDIDATES }]) },
};
export const ProjectsLoading: StoryObj<typeof AddToProjectsDialog> = {
  render: (args) => <AddToProjectsDialog {...args} />,
  parameters: { queryData: seeds('projects', DETAILS_EMPTY, ['', LOADING]) },
};
export const ProjectsNoMatch: StoryObj<typeof AddToProjectsDialog> = {
  render: (args) => <AddToProjectsDialog {...args} />,
  parameters: { queryData: seeds('projects', DETAILS_EMPTY, ['', { items: [] }]) },
};
/** Several picks go out in one `Add`. */
export const ProjectsSelected: StoryObj<typeof AddToProjectsDialog> = {
  render: (args) => <AddToProjectsDialog {...args} />,
  parameters: { queryData: seeds('projects', DETAILS_EMPTY, ['', { items: DETAILS_PROJECT_CANDIDATES }]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('option', { name: /Serpiff board/ }));
    await userEvent.click(canvas.getByRole('option', { name: /Personal todo/ }));
    await expect(canvas.getByText('2 selected')).toBeVisible();
  },
};
/** The candidates themselves are refused for the project scope: the same line as a refused change, with the command. */
export const ProjectsNeedScope: StoryObj<typeof AddToProjectsDialog> = {
  render: (args) => <AddToProjectsDialog {...args} />,
  parameters: {
    queryData: seeds('projects', DETAILS_EMPTY, ['', new ApiError(403, 'the GitHub token lacks the project scope', undefined, undefined, undefined, undefined, 'project_scope', undefined, undefined, undefined, 'gh')]),
  },
};
/** The same with a `GITHUB_TOKEN`. */
export const ProjectsNeedScopeEnv: StoryObj<typeof AddToProjectsDialog> = {
  render: (args) => <AddToProjectsDialog {...args} />,
  parameters: {
    queryData: seeds('projects', DETAILS_EMPTY, ['', new ApiError(403, 'the GitHub token lacks the project scope', undefined, undefined, undefined, undefined, 'project_scope', undefined, undefined, undefined, 'env')]),
  },
};
/** `Add` sends the picks and closes the dialog at once; a refusal or a missing scope shows in the Projects section (DetailsPanel stories `ProjectsAddRefused`, `ProjectsAddNeedsScope`). */
export const ProjectsSendCloses: StoryObj<typeof AddToProjectsDialog> = {
  render: (args) => <AddToProjectsDialog {...args} />,
  parameters: { stubbedFetch: true, queryData: seeds('projects', DETAILS_EMPTY, ['', { items: DETAILS_PROJECT_CANDIDATES }]) },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('option', { name: /Serpiff board/ }));
    await userEvent.click(canvas.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(args.onClose).toHaveBeenCalled());
  },
};

// -- Set status ---------------------------------------------------------------------------------

/** The project's options in GitHub's order with their colours; the current value (In progress) is left out and `Clear status` comes first. */
export const StatusList: StoryObj<typeof SetProjectStatusDialog> = {
  render: (args) => <SetProjectStatusDialog {...args} item={detailsProjectItem(2, 'Q4 Roadmap', 'opt-progress')} />,
  parameters: { queryData: seeds('projects', DETAILS_EMPTY) },
};
/** No value set: no `Clear status`. */
export const StatusUnset: StoryObj<typeof SetProjectStatusDialog> = {
  render: (args) => <SetProjectStatusDialog {...args} item={detailsProjectItem(5, 'Triage', null)} />,
  parameters: { queryData: seeds('projects', DETAILS_EMPTY) },
};
/** The search is a part of the name, in the web. */
export const StatusSearch: StoryObj<typeof SetProjectStatusDialog> = {
  render: (args) => <SetProjectStatusDialog {...args} item={detailsProjectItem(5, 'Triage', null)} />,
  parameters: { queryData: seeds('projects', DETAILS_EMPTY) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole('textbox'), 'in ');
    await waitFor(() => expect(canvas.getAllByRole('option')).toHaveLength(2));
  },
};
export const StatusNoMatch: StoryObj<typeof SetProjectStatusDialog> = {
  render: (args) => <SetProjectStatusDialog {...args} item={detailsProjectItem(5, 'Triage', null)} />,
  parameters: { queryData: seeds('projects', DETAILS_EMPTY) },
  play: async ({ canvasElement }) => {
    await userEvent.type(within(canvasElement).getByRole('textbox'), 'zzz');
    await waitFor(() => expect(within(canvasElement).getByText('No matching statuses')).toBeVisible());
  },
};
/** Choosing an option sends it and closes the dialog at once; the row shows the new Status in the section (DetailsPanel story `StatusSending`). */
export const StatusSendCloses: StoryObj<typeof SetProjectStatusDialog> = {
  render: (args) => <SetProjectStatusDialog {...args} item={detailsProjectItem(5, 'Triage', null)} />,
  parameters: { stubbedFetch: true, queryData: seeds('projects', DETAILS_EMPTY) },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
    return () => spy.mockRestore();
  },
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByRole('option', { name: 'Done' }));
    await waitFor(() => expect(args.onClose).toHaveBeenCalled());
  },
};

// -- Lock conversation (Issue #1057, docs/design.md §56) --------------------------------------

/** The lock dialog: the sentence, the reason (`No reason` chosen), `Cancel` and `Lock conversation`. */
export const LockDefault: Story = {
  render: (args) => <LockConversationDialog {...args} />,
  parameters: { queryData: seeds('assignees', DETAILS_EMPTY) },
};
/** A reason chosen. */
export const LockReasonChosen: Story = {
  render: (args) => <LockConversationDialog {...args} />,
  parameters: { queryData: seeds('assignees', DETAILS_EMPTY) },
  play: async () => {
    await userEvent.click(within(document.body).getByRole('radio', { name: 'Too heated' }));
    await expect(within(document.body).getByRole('radio', { name: 'Too heated' })).toBeChecked();
  },
};
/** `Lock conversation` closes the dialog at once and the lock goes on in the background (the answer never comes here); the Lock section shows `Locking…` with a spinner, a failure is its line with `Retry` (DetailsPanel stories `LockSending`, `LockRefused`; §54 「送ったら閉じる」). */
export const LockCloses: Story = {
  render: (args) => <LockConversationDialog {...args} />,
  parameters: { stubbedFetch: true, queryData: seeds('assignees', DETAILS_EMPTY) },
  beforeEach: () => {
    const spy = spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => undefined));
    return () => spy.mockRestore();
  },
  play: async ({ args }) => {
    await userEvent.click(within(document.body).getByRole('button', { name: 'Lock conversation' }));
    await waitFor(() => expect(args.onClose).toHaveBeenCalled());
  },
};
