import type { Meta, StoryObj } from '@storybook/react-vite';
import { createRef } from 'react';
import { fn, userEvent, within } from 'storybook/test';

import { inNoticeList } from '../../../.storybook/decorators';
import { FILES, LSP_STATUS, SESSION_INFO, SETUP_OK } from '../../../.storybook/fixtures';
import type { LspStatusResponse } from '../../api/types';
import { untrustedLspLanguages } from '../../lib/lspTrustNotice';
import { useAppStore } from '../../store';
import { LspTrustNoticeRow } from './LspTrustNotice';

const PATHS = [...FILES.map((f) => f.path), 'crates/server/src/main.go'];

function status(goState: 'untrusted' | 'ready' | 'failed' | 'starting', tsState: 'untrusted' | 'ready' | 'failed' | 'starting'): LspStatusResponse {
  return {
    ...LSP_STATUS,
    languages: {
      go: { ...LSP_STATUS.languages.go, state: goState },
      typescript: { ...LSP_STATUS.languages.typescript, state: tsState },
    },
  };
}

/** `keep`: languages whose state already moved past `untrusted` but that the row still tracks (the trust was just granted). */
function untrusted(s: LspStatusResponse, keep: string[] = []) {
  return untrustedLspLanguages(SETUP_OK, s, PATHS, false, new Set(keep));
}

const ONE = untrusted(status('ready', 'untrusted'));
const BOTH = untrusted(status('untrusted', 'untrusted'));

const clickTurnOn = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: 'Turn on…' }));
};

const meta = {
  title: 'DiffView/LspTrustNotice',
  component: LspTrustNoticeRow,
  args: {
    languages: ONE,
    sessionId: SESSION_INFO.id,
    headSha: SESSION_INFO.head_sha,
    author: 'mika-dev',
    onKeepOff: fn(),
    tone: 'warn',
    listCloseRef: createRef<HTMLButtonElement>(),
  },
  argTypes: { languages: { control: false }, sessionId: { control: false }, listCloseRef: { control: false } },
  decorators: [inNoticeList],
} satisfies Meta<typeof LspTrustNoticeRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Row: Story = {};
export const RowTwoLanguages: Story = { args: { languages: BOTH } };
/** One language: its description, the PR's author and head, and the caution. */
export const Open: Story = { play: clickTurnOn };
export const OpenWithoutAuthor: Story = { args: { author: null }, play: clickTurnOn };
export const OpenTwoLanguages: Story = { args: { languages: BOTH }, play: clickTurnOn };
export const Posting: Story = {
  beforeEach: () => {
    useAppStore.setState({ lspTrust: { [SESSION_INFO.id]: { status: 'posting', languageIds: ['typescript'] } } });
  },
  play: clickTurnOn,
};
/** The trust request went through; the server is starting. */
export const Starting: Story = {
  args: { languages: untrusted(status('ready', 'starting'), ['typescript']) },
  beforeEach: () => {
    useAppStore.setState({ lspTrust: { [SESSION_INFO.id]: { status: 'started', languageIds: ['typescript'] } } });
  },
  play: clickTurnOn,
};
export const StartedReady: Story = {
  args: { languages: untrusted(status('ready', 'ready'), ['typescript']) },
  beforeEach: () => {
    useAppStore.setState({ lspTrust: { [SESSION_INFO.id]: { status: 'started', languageIds: ['typescript'] } } });
  },
  play: clickTurnOn,
};
/** Two languages were trusted; one came up and one did not (when every language fails the row goes back to offering the trust). */
export const StartedOneFailed: Story = {
  args: { languages: untrusted(status('failed', 'ready'), ['go', 'typescript']) },
  beforeEach: () => {
    useAppStore.setState({ lspTrust: { [SESSION_INFO.id]: { status: 'started', languageIds: ['go', 'typescript'] } } });
  },
  play: clickTurnOn,
};
export const TrustFailed: Story = {
  beforeEach: () => {
    useAppStore.setState({
      lspTrust: { [SESSION_INFO.id]: { status: 'error', languageIds: ['typescript'], message: 'Could not reach the server' } },
    });
  },
  play: clickTurnOn,
};
