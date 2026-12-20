import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { TerminalNotice } from './TerminalNotice';

// docs/design.md §27 "画面": the panel's own states, without xterm or a
// WebSocket. The strips sit on top of a terminal in the app; the two blocks
// replace it.

const meta = {
  title: 'Terminal/TerminalNotice',
  component: TerminalNotice,
  args: { onAction: fn() },
  decorators: [
    (Story) => (
      <div
        style={{
          width: 620,
          height: 150,
          margin: 16,
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--bg)',
          color: 'var(--text)',
          border: '1px solid var(--border)',
          borderRadius: 6,
        }}
      >
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof TerminalNotice>;

export default meta;
type Story = StoryObj<typeof meta>;

/** No startup token (a plain `serpiffd serve`): nothing connects. */
export const NoToken: Story = { args: { state: { kind: 'no-token' } } };
/** The managed or external worktree was deleted: no connection is attempted. */
export const WorktreeMissing: Story = {
  args: { state: { kind: 'worktree-missing', path: '/Users/mika/.local/share/serpiff/worktrees/demo/7' } },
};
export const LoadFailed: Story = { args: { state: { kind: 'load-failed' } } };
/** `GET /terminals` failed: nothing to show yet. */
export const LayoutFailed: Story = { args: { state: { kind: 'layout-failed' } } };
/** `GET /terminals` answered 409: the session is being deleted or stopped. */
export const LayoutRefused: Story = { args: { state: { kind: 'layout-refused' } } };
/** docs/design.md §42: the session has no worktree yet; the server assigns one and starts the shell after it. */
export const PreparingWorktree: Story = { args: { state: { kind: 'preparing' } } };
export const Reconnecting: Story = { args: { state: { kind: 'reconnecting', attempt: 2, delayMs: 2000 } } };
/** Another tab or window took the terminal over (close code 4001). */
export const OpenedElsewhere: Story = { args: { state: { kind: 'disconnected', disconnect: { kind: 'replaced' } } } };
/** Gave up reconnecting. */
export const Disconnected: Story = { args: { state: { kind: 'disconnected', disconnect: { kind: 'lost' } } } };
/** Close code 1011: a plain connect found no worktree (§42); a click connects and assigns one. */
export const NoWorktree: Story = {
  args: { state: { kind: 'disconnected', disconnect: { kind: 'failed', reason: 'The session has no worktree' } } },
};
/** Close code 1011 with the server's reason. */
export const FailedToStart: Story = {
  args: {
    state: {
      kind: 'disconnected',
      disconnect: { kind: 'failed', reason: 'failed to start the shell: No such file or directory (os error 2)' },
    },
  },
};
