import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { keys } from '../../api/queries';
import { inHeaderBarWidth } from '../../../.storybook/decorators';
import { OTHER_REPO, REPO, SESSIONS_QUIET, SESSION_INFO, SETTINGS } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { SessionUnavailable } from './SessionUnavailable';

// Issue #191: what DiffView shows while the session has no data yet. The header is
// the real bar's own classes, so its height matches `HeaderBar`.
const meta = {
  title: 'DiffView/SessionUnavailable',
  component: SessionUnavailable,
  args: { error: null, sessionId: SESSION_INFO.id, onRetry: fn(), onClose: fn() },
  decorators: [inHeaderBarWidth],
  parameters: {
    layout: 'fullscreen',
    queryData: [
      [keys.repos(), [REPO, OTHER_REPO]],
      [keys.sessions(), SESSIONS_QUIET],
      [keys.settings(), SETTINGS],
    ],
  },
  beforeEach: () => {
    // The sidebar closed (docs/design.md §13), so the bar has the open button.
    useAppStore.setState({ selectedSessionId: SESSION_INFO.id, sidebarPanel: null });
  },
} satisfies Meta<typeof SessionUnavailable>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Loading: Story = {};
/** The sidebar open: no open button in this bar either. */
export const SidebarOpen: Story = {
  beforeEach: () => {
    useAppStore.setState({ sidebarPanel: 'files' });
  },
};
export const Failed: Story = { args: { error: '500 Internal Server Error' } };
/** The repo is in the list with `clone_missing`, so `Locate clone…` shows beside Retry / Close session (Issue #356). */
export const CloneMissing: Story = {
  parameters: {
    queryData: [
      [keys.repos(), [{ ...REPO, clone_missing: true }, OTHER_REPO]],
      [keys.sessions(), SESSIONS_QUIET],
      [keys.settings(), SETTINGS],
    ],
  },
  args: { error: 'local clone not found: /Users/me/dev/repo/serpiff', cloneMissing: { displayPath: '~/dev/repo/serpiff' } },
};
