import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { DownloadIcon } from '../Icons/DownloadIcon';
import { PowerIcon } from '../Icons/PowerIcon';
import { RefreshIcon } from '../Icons/RefreshIcon';
import { connectionTitle } from '../../lib/headerNoticeTitles';
import { lspFailedNoticeText } from '../../lib/headerNotices';
import { lspLanguageDescription, lspNoticeChipText } from '../../lib/lspSetupNotice';
import { NoticeRow, NoticeRowButton } from './NoticeRow';
import { translator } from '../../i18n';

const t = translator('en');

const GO_MISSING = {
  id: 'go',
  state: 'missing',
  name: 'Go',
  server: 'gopls',
  version: null,
  installCommand: 'go install golang.org/x/tools/gopls@latest',
  installSupported: true,
  missingReason: null,
} as const;

// `NoticeRow` is one row of the footer's "⚠ N" list popover; `NoticeRowButton`
// is the icon button at its right edge. Both live in `NoticeRow.tsx`.

const meta = {
  title: 'DiffView/NoticeRow',
  component: NoticeRow,
  args: { tone: 'warn', text: 'New commits', description: undefined },
  argTypes: { tone: { control: 'inline-radio', options: ['warn', 'danger', 'info'] } },
  decorators: [
    (Story) => (
      <div
        style={{
          width: 360,
          margin: 16,
          padding: '6px 10px',
          background: 'var(--panel-bg)',
          border: '1px solid var(--border)',
          borderRadius: 8,
          color: 'var(--text)',
        }}
      >
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof NoticeRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Warn: Story = {
  args: {
    tone: 'warn',
    text: 'New commits',
    description:
      'The pull request has new commits — Refresh to follow them. Your pending comments will be repositioned by GitHub.',
  },
};

export const Danger: Story = {
  args: { tone: 'danger', text: 'Worktree missing', description: 'managed: /Users/me/.serpiff/worktrees/repo-123' },
};

/** Issue #1033: not a problem, a newer language server is available (blue). */
export const Info: Story = { args: { tone: 'info', text: 'gopls v0.24.0 is available', description: 'Go: v0.23.0 installed' } };

export const TextOnly: Story = { args: { tone: 'warn', text: 'Live updates off', description: connectionTitle('closed', t) } };

export const WithButton: Story = {
  args: {
    tone: 'warn',
    text: lspNoticeChipText([GO_MISSING], t),
    description: lspLanguageDescription(GO_MISSING, t),
    children: <NoticeRowButton label="Install…" icon={<DownloadIcon size={13} />} onClick={fn()} />,
  },
};

export const TrustButton: Story = {
  args: {
    tone: 'warn',
    text: 'Rust features off',
    description: 'Hover, peek, and Calls start only after you trust this PR.',
    children: <NoticeRowButton label="Turn on…" icon={<PowerIcon size={13} />} onClick={fn()} />,
  },
};

export const DangerWithRetry: Story = {
  args: {
    tone: 'danger',
    text: lspFailedNoticeText('go', null, t),
    description: 'gopls exited with status 2',
    children: <NoticeRowButton label="Retry" icon={<RefreshIcon size={13} />} onClick={fn()} />,
  },
};

export const ButtonStates: Story = {
  render: () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <NoticeRow tone="warn" text="Default" description="no state props">
        <NoticeRowButton label="Install…" icon={<DownloadIcon size={13} />} onClick={fn()} />
      </NoticeRow>
      <NoticeRow tone="warn" text="busy" description="aria-disabled while a request is in flight">
        <NoticeRowButton label="Install…" icon={<DownloadIcon size={13} />} onClick={fn()} busy />
      </NoticeRow>
      <NoticeRow tone="warn" text="expanded" description="its popover is open">
        <NoticeRowButton label="Install…" icon={<DownloadIcon size={13} />} onClick={fn()} expanded />
      </NoticeRow>
      <NoticeRow tone="danger" text="spinning" description="the icon rotates (Retrying…)">
        <NoticeRowButton label="Retrying…" icon={<RefreshIcon size={13} />} onClick={fn()} busy spinning />
      </NoticeRow>
    </div>
  ),
};

/** Issue #191: the session query failed while the last data is still shown. */
export const SessionOutOfDate: Story = {
  args: {
    tone: 'danger',
    text: 'Session info out of date',
    description: '502 Bad Gateway',
    children: <NoticeRowButton label="Retry" icon={<RefreshIcon size={13} />} onClick={fn()} />,
  },
};
