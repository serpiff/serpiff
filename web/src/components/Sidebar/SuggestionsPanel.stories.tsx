import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { SuggestionRun, SuggestionsResponse } from '../../api/types';
import {
  FILES,
  BRANCH_INFO,
  SESSION_INFO,
  SUGGESTIONS_DONE,
  SUGGESTIONS_IDLE,
  SUGGESTION_RUN,
  SUGGESTION_RUN_RUNNING,
  SUGGESTION_SUMMARY,
  suggestion,
} from '../../../.storybook/fixtures';
import { inSidebar } from '../../../.storybook/decorators';
import { SuggestionsPanel } from './SuggestionsPanel';

const SESSION_ID = SESSION_INFO.id;

function seeds(suggestions: SuggestionsResponse | Error | undefined) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.files(SESSION_ID), FILES],
    ...(suggestions ? [[keys.suggestions(SESSION_ID), suggestions] as const] : []),
  ] as const;
}

// Started 42 s before the story is drawn, so "Running… 42s" reads sensibly.
const RUNNING: SuggestionRun = { ...SUGGESTION_RUN_RUNNING, started_at: new Date(Date.now() - 42_000).toISOString() };
const OLD_SHA = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';

const meta = {
  title: 'Sidebar/SuggestionsPanel',
  component: SuggestionsPanel,
  args: { sessionId: SESSION_ID },
  argTypes: { sessionId: { control: false } },
  parameters: { queryData: seeds(SUGGESTIONS_DONE) },
  decorators: [inSidebar(340, 560)],
} satisfies Meta<typeof SuggestionsPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A finished run on a pull request: suggestions per file, Accept all / Deny all and the summary. */
export const Default: Story = {};
export const Running: Story = { parameters: { queryData: seeds({ ...SUGGESTIONS_IDLE, running: RUNNING }) } };
/** A running run on top of the previous run's results. */
export const RunningWithResults: Story = {
  parameters: { queryData: seeds({ ...SUGGESTIONS_DONE, running: RUNNING }) },
};
/** On a local branch nothing can be accepted (no pull request); the summary can be copied instead. */
export const LocalBranch: Story = {
  args: { sessionId: BRANCH_INFO.id },
  parameters: {
    queryData: [
      [keys.session(BRANCH_INFO.id), BRANCH_INFO],
      [keys.files(BRANCH_INFO.id), FILES],
      [keys.suggestions(BRANCH_INFO.id), SUGGESTIONS_DONE],
    ],
  },
};
/** Suggestions made for another head are listed apart ("at <sha>") and cannot be accepted. */
export const OlderCommits: Story = {
  parameters: {
    queryData: seeds({
      ...SUGGESTIONS_DONE,
      suggestions: [suggestion(1, { run_id: 6, head_sha: OLD_SHA }), suggestion(2, { run_id: 6, head_sha: OLD_SHA, line: 31 }), suggestion(3)],
    }),
  },
};
export const DeniedCollapsed: Story = {
  parameters: {
    queryData: seeds({ ...SUGGESTIONS_DONE, suggestions: [suggestion(1), suggestion(2, { state: 'denied' }), suggestion(3, { state: 'denied', line: 44 })] }),
  },
};
export const DeniedOpen: Story = {
  ...DeniedCollapsed,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /Denied \(2\)/ }));
  },
};
/** The summary heading carries the label counts of its run's suggestions. */
export const SummaryLabelCounts: Story = {
  parameters: {
    queryData: seeds({
      ...SUGGESTIONS_DONE,
      suggestions: [
        suggestion(1, { body: '[must]\nThis breaks the build.' }),
        suggestion(2, { body: '[imo]\nA smaller helper reads better.', line: 31 }),
        suggestion(3, { body: '[nits]\nTypo.', line: 44 }),
        suggestion(4, { body: 'No label here.', line: 52, state: 'denied' }),
      ],
    }),
  },
};
/** The widest heading row: all four counts plus Contains link wrap by item. */
export const SummaryWidestHeading: Story = {
  parameters: {
    queryData: seeds({
      ...SUGGESTIONS_DONE,
      summary: { ...SUGGESTION_SUMMARY, contains_link: true },
      suggestions: [
        suggestion(1, { body: '[must]\nA' }),
        suggestion(2, { body: '[imo]\nB', line: 31 }),
        suggestion(3, { body: '[nits]\nC', line: 44 }),
        suggestion(4, { body: 'plain', line: 52 }),
      ],
    }),
  },
};
/** A summary or suggestion with a link is flagged, since it would be posted to GitHub as written. */
export const ContainsLink: Story = {
  parameters: {
    queryData: seeds({
      ...SUGGESTIONS_DONE,
      summary: { ...SUGGESTION_SUMMARY, contains_link: true },
      suggestions: [suggestion(1, { contains_link: true })],
    }),
  },
};
export const RunFailed: Story = {
  parameters: {
    queryData: seeds({
      ...SUGGESTIONS_IDLE,
      latest: { ...SUGGESTION_RUN, status: 'failed', error: 'claude exited with status 1: not logged in' },
    }),
  },
};
export const RunCanceled: Story = {
  parameters: { queryData: seeds({ ...SUGGESTIONS_IDLE, latest: { ...SUGGESTION_RUN, status: 'canceled' } }) },
};
/** Some suggestions were dropped (they did not land on the diff) and some files were not sent. */
export const DroppedAndNotSent: Story = {
  parameters: {
    queryData: seeds({
      ...SUGGESTIONS_DONE,
      latest: { ...SUGGESTION_RUN, dropped: 2, files_not_sent: ['web/src/api/generated.ts', 'docs/design.md'] },
    }),
  },
};
export const NoOpenSuggestions: Story = {
  parameters: { queryData: seeds({ ...SUGGESTIONS_IDLE, latest: SUGGESTION_RUN }) },
};
export const NoRunYet: Story = { parameters: { queryData: seeds(SUGGESTIONS_IDLE) } };
export const Loading: Story = { parameters: { queryData: seeds(undefined) } };
export const LoadFailed: Story = { parameters: { queryData: seeds(new ApiError(500, 'internal error')) } };
