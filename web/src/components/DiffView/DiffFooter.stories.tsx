import type { Meta, StoryObj } from '@storybook/react-vite';
import { createRef } from 'react';
import { fn, userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import type { QuerySeed } from '../../../.storybook/queryClient';
import { atWindowBottom } from '../../../.storybook/decorators';
import {
  BRANCH_INFO,
  FILES,
  LSP_STATUS,
  REMOTE_HEAD,
  SESSIONS,
  SESSIONS_QUIET,
  SESSION_INFO,
  SETUP_FAILED,
  SETUP_OK,
  SETUP_RUNNING,
  SYNC_CLEAN,
  lspStatusWith,
  withLanguage,
} from '../../../.storybook/fixtures';
import { headerNotices } from '../../lib/headerNotices';
import { missingLspLanguages } from '../../lib/lspSetupNotice';
import { untrustedLspLanguages } from '../../lib/lspTrustNotice';
import type { LspLanguageStatus, LspState, LspStatusResponse } from '../../api/types';
import { useAppStore } from '../../store';
import { DiffFooter } from './DiffFooter';

const FILE_PATHS = FILES.map((f) => f.path);
const SESSION_ID = SESSION_INFO.id;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const lspSeed = (status: LspStatusResponse): QuerySeed => [keys.lspStatus(SESSION_ID), status] as const;

// Docs/design.md §38: the window footer of a loaded session. The stories pin it to the bottom of the
// viewport (`atWindowBottom`), where `App.tsx`'s `.footerSlot` puts it, so the chips' lists open upward.
const meta = {
  title: 'DiffView/DiffFooter',
  component: DiffFooter,
  args: {
    sessionId: SESSION_ID,
    info: SESSION_INFO,
    sha: SESSION_INFO.head_sha,
    filePaths: FILE_PATHS,
    diffPaneRef: createRef<HTMLElement>(),
    notices: [],
    missingLanguages: [],
    untrustedLanguages: [],
    updateLanguages: [],
    onDismissLspLanguage: fn(),
    onCheckAgainLsp: fn(async () => true),
    lspTrustAuthorValue: null,
    connectionStatus: 'open',
    commentsErrorMessage: null,
    sessionErrorMessage: null,
    onRetrySession: () => Promise.resolve(),
  },
  argTypes: {
    sessionId: { control: false },
    info: { control: false },
    diffPaneRef: { control: false },
    notices: { control: false },
    missingLanguages: { control: false },
    untrustedLanguages: { control: false },
    updateLanguages: { control: false },
  },
  decorators: [atWindowBottom],
  parameters: { layout: 'fullscreen', queryData: [[keys.sessions(), SESSIONS_QUIET]] },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_ID, suggestionRunUnseen: {} });
  },
} satisfies Meta<typeof DiffFooter>;

export default meta;
type Story = StoryObj<typeof meta>;

const openNotices = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: /(error|warning)\(s\)/ }));
};

const synced = (over: Partial<typeof SESSION_INFO> = {}) => ({ ...SESSION_INFO, polled_at: ago(2 * 60_000), ...over });

/** Left: `main…mika-dev/storybook 3f9a1c2` (a PR, from `head_label`; the languages are those of the diff's files, or neither off nor untrusted), `Synced 2m ago`, the language servers. */
export const PullRequest: Story = { args: { info: synced() } };
/** Issue #959 (§38): the terminal panel is open, so the toggle left of the chips shows pressed. */
export const TerminalOpen: Story = {
  args: { info: synced() },
  beforeEach: () => {
    useAppStore.setState({ terminalOpen: true });
    return () => useAppStore.setState({ terminalOpen: false });
  },
};
/** A local_branch session: the branch's own name as the head. */
export const LocalBranch: Story = { args: { info: { ...BRANCH_INFO, polled_at: ago(40_000) } } };
/** Commits with one commit selected: that commit's SHA. */
export const CommitSelected: Story = { args: { info: synced(), sha: '7d1e0b94a2c35f68e0d9b1c4a7f3e2d5c6b8a901' } };
/** A long branch name shrinks with an ellipsis; the SHA, Synced and the chips keep their width. */
export const LongBranchName: Story = {
  args: {
    info: synced({
      base_ref: 'origin/release/2026-q4/long-lived-integration-branch',
      kind: { type: 'local_branch', name: 'mika-dev/feature/a-very-long-branch-name-that-does-not-fit-in-the-footer-at-all' },
    }),
  },
  parameters: { viewport: { defaultViewport: 'mobile1' } },
};
/** A fork's PR: GitHub's `owner:branch`, so it is not taken for the base's `main`. */
export const ForkPullRequest: Story = { args: { info: synced({ head_label: 'forker:main' }) } };
/** A PR session not read from GitHub yet (`head_label` null): `#412`. */
export const PullRequestWithoutHeadLabel: Story = { args: { info: synced({ head_label: null }) } };
export const AutoUpdateOff: Story = { args: { info: synced({ auto_update: false }) } };
export const NotSyncedYet: Story = { args: { info: { ...SESSION_INFO, polled_at: null } } };

const lspStories = (state: LspState, reason: string | null = null) => ({
  args: { info: synced() },
  parameters: { queryData: [[keys.sessions(), SESSIONS_QUIET], lspSeed(lspStatusWith(state, reason))] satisfies QuerySeed[] },
});
/** TypeScript in each state next to Go (ready). Hover for the state and the reason; press the name for its files. */
export const LspReady: Story = lspStories('ready');
export const LspStarting: Story = lspStories('starting');
export const LspFailed: Story = lspStories('failed', 'typescript-language-server exited with code 1');
export const LspOff: Story = lspStories('off');
export const LspUntrusted: Story = lspStories('untrusted', 'Not trusted yet');
/** A commit's worktree is being prepared (§28): one ring and `Preparing worktree…` instead of the languages. */
export const LspPreparing: Story = {
  args: { info: synced() },
  parameters: {
    queryData: [[keys.sessions(), SESSIONS_QUIET], lspSeed({ ...lspStatusWith('starting'), preparing: true })],
  },
};

const serverSeed = (go: Partial<LspLanguageStatus>) => ({
  args: { info: synced() },
  parameters: {
    queryData: [
      [keys.sessions(), SESSIONS_QUIET],
      [keys.setup(), SETUP_OK],
      lspSeed({ ...LSP_STATUS, languages: { ...LSP_STATUS.languages, go: { ...LSP_STATUS.languages.go, ...go } } }),
    ] satisfies QuerySeed[],
  },
});
const openGo = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: /^Go:/ }));
};
const QUEUE = {
  running: [
    { path: 'internal/limiter/limit.go', done: 8, total: 23 },
    { path: 'internal/limiter/limit_test.go', done: 2, total: 40 },
  ],
  waiting: ['internal/server/server.go', 'internal/config/config.go', 'cmd/a/very/deeply/nested/directory/that/goes/on/and/on/main.go'],
};

/** A starting server says what it is doing (§38, Issue #1691): the title and a count, */
export const LspProgressCount: Story = serverSeed({ state: 'starting', progress: { title: 'indexing', done: 1, total: 3 } });
/** a percentage, */
export const LspProgressPercentage: Story = serverSeed({ state: 'starting', progress: { title: 'Building compile-time-deps', percentage: 40 } });
/** the title alone, */
export const LspProgressTitleOnly: Story = serverSeed({ state: 'starting', progress: { title: 'Setting up workspace' } });
/** or `starting` without a progress. */
export const LspProgressNone: Story = serverSeed({ state: 'starting' });
/** A ready server still loading (gopls). */
export const LspReadyProgress: Story = serverSeed({ progress: { title: 'Setting up workspace' } });
export const LspResolving: Story = serverSeed({ call_marks: QUEUE });
export const LspWaitingOnly: Story = serverSeed({ call_marks: { running: [], waiting: QUEUE.waiting } });
/** The list of files, opened from the language's name. */
export const LspFilesList: Story = { ...serverSeed({ call_marks: QUEUE }), play: openGo };
export const LspFilesListPreparing: Story = { ...serverSeed({ state: 'starting', call_marks: QUEUE }), play: openGo };
export const LspFilesListEmpty: Story = { ...serverSeed({}), play: openGo };

/** docs/design.md §42: the session's own worktree is being assigned (even with the language servers off). */
export const WorktreePreparing: Story = {
  args: { info: synced({ worktree_status: 'preparing', worktree_path: '' }) },
  parameters: { queryData: [[keys.sessions(), SESSIONS_QUIET], lspSeed({ ...lspStatusWith('off'), preparing: true })] },
};
/** docs/design.md §42: no worktree and no assignment running; the `⚠ N` list has `Prepare worktree`. */
export const NoWorktree: Story = {
  args: {
    info: synced({ worktree_status: 'unassigned', worktree_path: '' }),
    notices: headerNotices('en', 'unassigned', 'open', SYNC_CLEAN, null),
  },
  parameters: {
    queryData: [[keys.sessions(), SESSIONS_QUIET], lspSeed({ ...lspStatusWith('off'), worktree_unassigned: true })],
  },
};

/** The repository's setup script is running (docs/design.md §39): `Running setup script…` in place of the languages; it opens the log. */
export const SetupScriptRunning: Story = {
  args: { info: synced({ setup: SETUP_RUNNING }), onOpenSetupLog: fn() },
};
/** The setup script failed: the `⚠ 1` list has `Setup script failed (exit 2)` and a `View log` button. */
export const SetupScriptFailed: Story = {
  args: {
    info: synced({ setup: SETUP_FAILED }),
    notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, [], [], [], null, null, null, null, [], SETUP_FAILED),
    onOpenSetupLog: fn(),
  },
  play: openNotices,
};

/** Nothing to report: `✦ 0` and `⚠ 0` are there, grey and still. */
export const Quiet: Story = {};
/** New commits landed on GitHub: the `⚠ 1` chip jumps. */
export const NewCommits: Story = {
  args: {
    info: { ...SESSION_INFO, remote_head: REMOTE_HEAD },
    notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, REMOTE_HEAD),
  },
};
/** Errors and warnings together; the list opens upward. */
export const NoticesWarnAndDanger: Story = {
  args: {
    info: { ...SESSION_INFO, worktree_status: 'missing', github_sync: { enabled: true, state: 'pending', error: 'GitHub returned 502' } },
    notices: headerNotices('en', 'missing',
      'error',
      { state: 'pending', error: 'GitHub returned 502', enabled: true, longPending: false },
      null,
    ),
    connectionStatus: 'error',
  },
  play: openNotices,
};
/** Other sessions' Claude runs (one going, one finished unseen) show as `✦ N`, left of the notices. */
export const OtherSessionRunFinished: Story = {
  parameters: { queryData: [[keys.sessions(), SESSIONS]] },
  beforeEach: () => {
    useAppStore.setState({
      selectedSessionId: SESSION_ID,
      suggestionRunUnseen: { [SESSIONS[2].id]: { runId: 8, status: 'done', comments: 4 } },
    });
  },
};
export const OtherSessionRunOpen: Story = {
  ...OtherSessionRunFinished,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /Suggestions in/ }));
  },
};
export const MissingLanguageServer: Story = {
  args: (() => {
    const setup = withLanguage(SETUP_OK, 'typescript', 'missing');
    const missing = missingLspLanguages(setup, LSP_STATUS, FILE_PATHS, new Set());
    return {
      missingLanguages: missing,
      notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, missing),
    };
  })(),
  play: openNotices,
};
export const UntrustedLanguageServer: Story = {
  args: (() => {
    const status = lspStatusWith('untrusted');
    const untrusted = untrustedLspLanguages(SETUP_OK, status, FILE_PATHS, false);
    return {
      untrustedLanguages: untrusted,
      lspTrustAuthorValue: 'mika-dev',
      notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, [], untrusted),
    };
  })(),
};
