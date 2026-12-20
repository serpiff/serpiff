import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import {
  CHECKS_MIXED,
  CHECK_DETAIL_FAILED,
  CHECK_DETAIL_OUTPUT,
  CHECK_DETAIL_RUNNING,
  CHECK_LOG_BIG,
  CHECK_LOG_COLOURS,
  CHECK_LOG_FAILED,
  CHECK_LOG_UNAVAILABLE,
  PROBE_FILES,
  SESSION_INFO,
  wholeFileDiff,
} from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { CheckRunDialog } from './CheckRunDialog';

const SESSION_ID = SESSION_INFO.id;

/** `CHECKS_MIXED`'s failing Actions job `test (web)`, the running job `e2e`, the neutral `size-limit`. */
const FAILED = 101;
const RUNNING = 104;
const SKIPPED = 108;
const NEUTRAL = 107;

/** The list, the changed files and their whole-file diffs (an annotation binds when its line is in the rows). */
const BASE = [
  [keys.session(SESSION_ID), SESSION_INFO],
  [keys.checks(SESSION_ID), CHECKS_MIXED],
  [keys.files(SESSION_ID), PROBE_FILES],
  [keys.fileDiff(SESSION_ID, 'internal/probe/probe.go'), wholeFileDiff(12)],
  [keys.fileDiff(SESSION_ID, 'main.go'), wholeFileDiff(8)],
] as const;

/** Opens the dialog on `runId` for the story, and closes it again afterwards. */
function opened(runId: number) {
  return {
    beforeEach: () => {
      useAppStore.setState({ checkDialogRunId: runId });
      return () => useAppStore.setState({ checkDialogRunId: null });
    },
  };
}

const meta = {
  title: 'Sidebar/CheckRunDialog',
  component: CheckRunDialog,
  args: { sessionId: SESSION_ID },
  argTypes: { sessionId: { control: false } },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof CheckRunDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A failed Actions job (§29): steps, annotations (the two on probe.go bind to the diff and are buttons, the README and the runner's are outside it) and the log, its folds closed except the one with the first error, which is scrolled to. */
export const FailedJob: Story = {
  ...opened(FAILED),
  parameters: {
    queryData: [
      ...BASE,
      [keys.checkRunDetail(SESSION_ID, FAILED), CHECK_DETAIL_FAILED],
      [keys.checkLog(SESSION_ID, FAILED), CHECK_LOG_FAILED],
    ],
  },
};

/** Presses `label`, then the "Confirm re-run" it turned into. */
async function rerunTwice(canvasElement: HTMLElement, label: string) {
  const canvas = within(canvasElement);
  await userEvent.click(await canvas.findByRole('button', { name: label }));
  await userEvent.click(await canvas.findByRole('button', { name: 'Confirm re-run' }));
}

/** The re-run that GitHub refuses: Storybook has no server, so `fetch` answers with `status` / `message` (`parameters.stubbedFetch` lets the re-run mutation reach it while the story client is offline). */
function refusedRerun(status: number, message: string, code?: string): Story['play'] {
  return async ({ canvasElement }) => {
    const realFetch = window.fetch;
    window.fetch = async () =>
      new Response(JSON.stringify({ error: message, code }), { status, headers: { 'Content-Type': 'application/json' } });
    try {
      await rerunTwice(canvasElement, 'Re-run all jobs…');
      await waitFor(() => expect(within(canvasElement).getByRole('alert')).toHaveTextContent(message));
    } finally {
      window.fetch = realFetch;
    }
  };
}

const FAILED_QUERY_DATA = [
  ...BASE,
  [keys.checkRunDetail(SESSION_ID, FAILED), CHECK_DETAIL_FAILED],
  [keys.checkLog(SESSION_ID, FAILED), CHECK_LOG_FAILED],
] as const;

/** The re-run buttons (§29 "再実行"), in the header before the GitHub link: this job's run has a failing job, so all three show. */
export const RerunButtons: Story = {
  ...opened(FAILED),
  parameters: { queryData: FAILED_QUERY_DATA },
};

/** After one press: the button turns into the warn-coloured "Confirm re-run" (it goes back after 3 s, on another click or on Esc, which leaves the dialog open). */
export const RerunConfirming: Story = {
  ...opened(FAILED),
  parameters: { queryData: FAILED_QUERY_DATA },
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole('button', { name: 'Re-run failed jobs…' }));
  },
};

/** GitHub's 403 for a run that is going, as it is and without the permission hint (the token is fine). */
export const RerunAlreadyRunning: Story = {
  ...opened(FAILED),
  parameters: { queryData: FAILED_QUERY_DATA, stubbedFetch: true },
  play: refusedRerun(403, 'This workflow is already running', 'already_running'),
};

/** A 403 for the token: GitHub's message and the Actions: write hint. */
export const RerunForbidden: Story = {
  ...opened(FAILED),
  parameters: { queryData: FAILED_QUERY_DATA, stubbedFetch: true },
  play: refusedRerun(403, 'Resource not accessible by personal access token'),
};

/** A check run made through the API (not Actions): the output's Markdown and an annotation, no Steps or Log. */
export const NeutralWithOutput: Story = {
  ...opened(NEUTRAL),
  parameters: { queryData: [...BASE, [keys.checkRunDetail(SESSION_ID, NEUTRAL), CHECK_DETAIL_OUTPUT]] },
};

/** A running job: the log is not fetched, and the dialog says when it will be available. */
export const RunningJob: Story = {
  ...opened(RUNNING),
  parameters: { queryData: [...BASE, [keys.checkRunDetail(SESSION_ID, RUNNING), CHECK_DETAIL_RUNNING]] },
};

/** The job has finished but GitHub has no log for it yet (`available: false`): the same note as a running job. */
export const LogNotAvailable: Story = {
  ...opened(FAILED),
  parameters: {
    queryData: [
      ...BASE,
      [keys.checkRunDetail(SESSION_ID, FAILED), CHECK_DETAIL_FAILED],
      [keys.checkLog(SESSION_ID, FAILED), CHECK_LOG_UNAVAILABLE],
    ],
  },
};

/** A skipped job never ran: the log is not fetched, and the dialog says it has none. */
export const SkippedJob: Story = {
  ...opened(SKIPPED),
  parameters: { queryData: [...BASE, [keys.checkRunDetail(SESSION_ID, SKIPPED), CHECK_DETAIL_RUNNING]] },
};

export const LoadingDetail: Story = {
  ...opened(FAILED),
  parameters: { queryData: BASE },
};

/** GitHub's message as it is, with the permissions a fine-grained token needs (Checks: read for the detail, Actions: read for the log). */
export const Forbidden: Story = {
  ...opened(FAILED),
  parameters: {
    queryData: [
      ...BASE,
      [keys.checkRunDetail(SESSION_ID, FAILED), new ApiError(403, 'Resource not accessible by personal access token')],
      [keys.checkLog(SESSION_ID, FAILED), new ApiError(403, 'Resource not accessible by personal access token')],
    ],
  },
};

/** The detail came, the log's request failed. */
export const LogForbidden: Story = {
  ...opened(FAILED),
  parameters: {
    queryData: [
      ...BASE,
      [keys.checkRunDetail(SESSION_ID, FAILED), CHECK_DETAIL_FAILED],
      [keys.checkLog(SESSION_ID, FAILED), new ApiError(403, 'Resource not accessible by personal access token')],
    ],
  },
};

/** Six thousand lines (a fold per hundred) with the error at line 5433, and the "last 20 MB" note: only the rows in view are drawn. */
export const BigLog: Story = {
  ...opened(FAILED),
  parameters: {
    queryData: [
      ...BASE,
      [keys.checkRunDetail(SESSION_ID, FAILED), { ...CHECK_DETAIL_FAILED, steps: [], annotations: [] }],
      [keys.checkLog(SESSION_ID, FAILED), CHECK_LOG_BIG],
    ],
  },
};

/** The 16 ANSI colours and bold: each must read on the page in both themes. */
export const LogColours: Story = {
  ...opened(FAILED),
  parameters: {
    queryData: [
      ...BASE,
      [keys.checkRunDetail(SESSION_ID, FAILED), { ...CHECK_DETAIL_FAILED, steps: [], annotations: [] }],
      [keys.checkLog(SESSION_ID, FAILED), CHECK_LOG_COLOURS],
    ],
  },
};
