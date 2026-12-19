import type { Meta, StoryObj } from '@storybook/react-vite';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import { SESSION_INFO } from '../../../.storybook/fixtures';
import { LOADING } from '../../../.storybook/queryClient';
import { useAppStore } from '../../store';
import { LoadingOverlay } from './LoadingOverlay';

// docs/design.md §7「セッションを開く間の表示」: a dark scrim over the window with the breathing
// snake and one line. The page underneath is a stand-in; the real one shows through.
const meta = {
  title: 'LoadingOverlay/LoadingOverlay',
  component: LoadingOverlay,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <div style={{ minHeight: '100vh', padding: 24, background: 'var(--bg)', color: 'var(--text)' }}>
        <h3>Whatever is on screen</h3>
        <p>The current screen shows through, dimmed. Nothing under the scrim can be clicked or typed into.</p>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof LoadingOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

/** §17「更新の間の表示」: the app is downloading its update (the total size is known). */
export const UpdateDownloading: Story = {
  beforeEach: () => {
    useAppStore.setState({ updaterState: { phase: 'downloading', percent: 42 } });
  },
};

/** The download's total size is unknown: no percentage. */
export const UpdateDownloadingUnknownSize: Story = {
  beforeEach: () => {
    useAppStore.setState({ updaterState: { phase: 'downloading' } });
  },
};

/** Installing (also while the system waits for an administrator password). */
export const UpdateInstalling: Story = {
  beforeEach: () => {
    useAppStore.setState({ updaterState: { phase: 'installing' } });
  },
};

/** The new version is about to start. */
export const UpdateRelaunching: Story = {
  beforeEach: () => {
    useAppStore.setState({ updaterState: { phase: 'relaunching' } });
  },
};

/** The selected session's info is on its way. */
export const LoadingSession: Story = {
  parameters: { queryData: [[keys.session(SESSION_INFO.id), LOADING]] },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_INFO.id });
  },
};

/** The session is known; its files are on their way. */
export const LoadingFiles: Story = {
  parameters: {
    queryData: [
      [keys.session(SESSION_INFO.id), SESSION_INFO],
      [keys.files(SESSION_INFO.id), LOADING],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_INFO.id });
  },
};

/** Files waiting while the session fetch failed: no scrim, so §7's failure screen is what shows. */
export const NothingToWaitFor: Story = {
  parameters: {
    queryData: [
      [keys.session(SESSION_INFO.id), new ApiError(500, 'internal error')],
      [keys.files(SESSION_INFO.id), LOADING],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_INFO.id });
  },
};
