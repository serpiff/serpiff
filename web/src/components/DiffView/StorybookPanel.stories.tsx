import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { StorybookResponse } from '../../api/types';
import { SESSION_INFO } from '../../../.storybook/fixtures';
import { StorybookPanel } from './StorybookPanel';

// Only the states that draw no story frames: a `ready` side with stories embeds
// the other Storybook in an iframe, which needs that build's server.
const PATH = 'web/src/components/Toast/ToastStack.stories.tsx';

const NO_PROJECT = 'no_storybook_project';

function response(over: Partial<StorybookResponse> = {}): StorybookResponse {
  return { base: { state: 'ready' }, head: { state: 'ready' }, stories: [], trusted: true, ...over };
}

function seed(data: StorybookResponse | Error | undefined) {
  return data ? [[keys.storybook(SESSION_INFO.id, PATH), data] as const] : [];
}

const meta = {
  title: 'DiffView/StorybookPanel',
  component: StorybookPanel,
  args: { sessionId: SESSION_INFO.id, path: PATH, baseSha: SESSION_INFO.merge_base_sha, headSha: SESSION_INFO.head_sha },
  argTypes: { sessionId: { control: false }, path: { control: false }, baseSha: { control: false }, headSha: { control: false } },
  parameters: { queryData: seed(response()) },
  decorators: [
    (Story) => (
      <div style={{ width: 620, margin: 16, color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 6 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof StorybookPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Loading: Story = { parameters: { queryData: seed(undefined) } };
export const StatusFailedToLoad: Story = { parameters: { queryData: seed(new ApiError(500, 'internal error')) } };
/** Building runs the PR's code, so the session has to be trusted first. */
export const NeedsTrust: Story = { parameters: { queryData: seed(response({ trusted: false, base: { state: 'idle' }, head: { state: 'idle' } })) } };
export const Queued: Story = {
  parameters: { queryData: seed(response({ base: { state: 'ready' }, head: { state: 'queued' } })) },
};
export const Building: Story = {
  parameters: { queryData: seed(response({ base: { state: 'building' }, head: { state: 'queued' } })) },
};
/** Neither side has a Storybook project that covers this file (`Side.reason` is a code the web translates). */
export const NoStorybookProject: Story = {
  parameters: {
    queryData: seed(
      response({ base: { state: 'absent', reason: NO_PROJECT }, head: { state: 'absent', reason: NO_PROJECT } }),
    ),
  },
};
/** An added file: it does not exist at the base revision, so only the head side builds. */
export const AddedFile: Story = {
  parameters: {
    queryData: seed(response({ base: { state: 'absent', reason: 'no_file_at_revision' }, head: { state: 'building' } })),
  },
};
/** A deleted file: nothing to build at the head revision. */
export const DeletedFile: Story = {
  parameters: {
    queryData: seed(response({ base: { state: 'ready' }, head: { state: 'absent', reason: 'no_file_at_revision' } })),
  },
};
/** A side that has not been started (the one automatic attempt failed or the server restarted): Build. */
export const NotStarted: Story = {
  parameters: { queryData: seed(response({ base: { state: 'ready' }, head: { state: 'idle' } })) },
};
export const BuildFailed: Story = {
  parameters: {
    queryData: seed(
      response({
        head: { state: 'failed', log_tail: 'error during build:\nCould not resolve "./Missing" from "src/App.tsx"' },
      }),
    ),
  },
};
export const BuildFailedLogOpen: Story = {
  ...BuildFailed,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Log' }));
  },
};
export const NoStoriesForFile: Story = {};
/** The stories glob in `main.ts` does not match this file, on one side or both. */
export const MissingFromIndex: Story = {
  parameters: { queryData: seed(response({ missing_in_index: { base: false, head: true } })) },
};
export const MissingFromIndexBothSides: Story = {
  parameters: { queryData: seed(response({ missing_in_index: { base: true, head: true } })) },
};
