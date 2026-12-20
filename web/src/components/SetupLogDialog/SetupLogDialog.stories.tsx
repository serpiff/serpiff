import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';

import {
  SETUP_CANCELED,
  SETUP_FAILED,
  SETUP_LOG_FAILED,
  SETUP_LOG_RUNNING,
  SETUP_LOG_SUCCEEDED,
  SETUP_LOG_TRUNCATED,
  SETUP_RUNNING,
  SETUP_SUCCEEDED,
  SETUP_TIMED_OUT,
  SESSION_INFO,
  REPO,
} from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { QuerySeed } from '../../../.storybook/queryClient';
import type { SetupScriptLog } from '../../api/types';
import { SetupLogDialog } from './SetupLogDialog';

const SESSION_ID = SESSION_INFO.id;
const seed = (log: SetupScriptLog): { queryData: QuerySeed[] } => ({ queryData: [[keys.setupLog(SESSION_ID), log]] });

const meta = {
  title: 'SetupLogDialog/SetupLogDialog',
  component: SetupLogDialog,
  args: { sessionId: SESSION_ID, setup: SETUP_SUCCEEDED, repo: { ...REPO, setup_script: 'npm ci\nnpm run build' }, onClose: fn() },
  parameters: { layout: 'fullscreen', ...seed(SETUP_LOG_SUCCEEDED) },
} satisfies Meta<typeof SetupLogDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Docs/design.md §39: a run that ended well. `Run again` and `Close`. */
export const Succeeded: Story = {};
/** Running: a spinner next to `Running…`, `Cancel run` in place of `Run again`; the view follows the tail while the log grows. */
export const Running: Story = { args: { setup: SETUP_RUNNING }, parameters: seed(SETUP_LOG_RUNNING) };
/** Failed with an exit code. */
export const Failed: Story = { args: { setup: SETUP_FAILED }, parameters: seed(SETUP_LOG_FAILED) };
/** Failed without one: the 10-minute limit. */
export const TimedOut: Story = {
  args: { setup: SETUP_TIMED_OUT },
  parameters: seed({ ...SETUP_LOG_FAILED, setup: SETUP_TIMED_OUT, log: SETUP_LOG_FAILED.log + '[serpiff] timed out after 10 minutes; stopped\n' }),
};
export const Canceled: Story = { args: { setup: SETUP_CANCELED }, parameters: seed({ ...SETUP_LOG_RUNNING, setup: SETUP_CANCELED }) };
/** A log longer than the 256 KiB the server sends: a line says its beginning is cut. */
export const Truncated: Story = { parameters: seed(SETUP_LOG_TRUNCATED) };
/** A script that has not written anything yet. */
export const NoOutput: Story = { args: { setup: SETUP_RUNNING }, parameters: seed({ setup: SETUP_RUNNING, log: '', truncated: false }) };
/** The script has not run in this session yet: `Not run yet` at the top right, `Run` instead of `Run again`, no log area (Issue #786). */
export const NotRunYet: Story = { args: { setup: null }, parameters: seed({ setup: null, log: '', truncated: false }) };
/** Issue #786 (§39): no script set and never run: `Not run yet`, no log area and no truncated line; the `Script` field is empty and `Run` is disabled. */
export const NoScriptNotRunYet: Story = { args: { setup: null, repo: REPO }, parameters: seed({ setup: null, log: '', truncated: false }) };
/** The log has not arrived yet. */
export const Loading: Story = { parameters: { queryData: [] } };
/** `Run again` while the request is in flight (a mutation is paused offline, as in every story): the buttons are disabled. */
export const Starting: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Run again' }));
  },
};
/** The script is edited (not saved): the run button reads `Save & Run`, and `Save` is enabled. */
export const Editing: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.type(within(canvasElement).getByRole('textbox'), '\nnpm test');
  },
};
/** No script text at all (`Run again` is disabled; the server answers 400 for no script). */
export const NoScript: Story = { args: { repo: REPO } };
/** The repositories have not loaded yet: the `Script` field is left out. */
export const NoRepo: Story = { args: { repo: null } };
