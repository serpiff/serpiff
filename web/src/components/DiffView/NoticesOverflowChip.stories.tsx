import type { Meta, StoryObj } from '@storybook/react-vite';
import { createRef } from 'react';
import { fn, userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import type { SessionInfo } from '../../api/types';
import { inFooterRow } from '../../../.storybook/decorators';
import { FILES, LSP_STATUS, LSP_UPDATES, REMOTE_HEAD, SESSION_INFO, SETUP_FAILED, SETUP_OK, SETUP_TIMED_OUT, SYNC_CLEAN, lspStatusWith, withLanguage } from '../../../.storybook/fixtures';
import { failedLspLanguages, headerNotices } from '../../lib/headerNotices';
import { missingLspLanguages } from '../../lib/lspSetupNotice';
import { untrustedLspLanguages } from '../../lib/lspTrustNotice';
import { lspUpdateNoticeLanguages } from '../../lib/lspUpdateNotice';
import { NoticesOverflowChip } from './NoticesOverflowChip';

const PATHS = FILES.map((f) => f.path);

const open = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: /(error|warning)\(s\)/ }));
};

const missingSetup = withLanguage(SETUP_OK, 'typescript', 'missing');
const missing = missingLspLanguages(missingSetup, LSP_STATUS, PATHS, new Set());
const untrusted = untrustedLspLanguages(SETUP_OK, lspStatusWith('untrusted'), PATHS, false);
const failed = failedLspLanguages(lspStatusWith('failed', 'tsc exited with status 1'), SETUP_OK);

const updateLanguages = lspUpdateNoticeLanguages(LSP_UPDATES, SETUP_OK, LSP_STATUS, PATHS, {}, {});

const NEW_COMMITS = headerNotices('en', 'ok', 'open', SYNC_CLEAN, REMOTE_HEAD);

const meta = {
  title: 'DiffView/NoticesOverflowChip',
  component: NoticesOverflowChip,
  args: {
    notices: NEW_COMMITS,
    info: { ...SESSION_INFO, remote_head: REMOTE_HEAD } satisfies SessionInfo,
    connectionStatus: 'open',
    commentsErrorMessage: null,
    sessionErrorMessage: null,
    onRetrySession: () => Promise.resolve(),
    missingLanguages: [],
    untrustedLanguages: [],
    updateLanguages: [],
    sessionId: SESSION_INFO.id,
    lspTrustAuthorValue: 'mika-dev',
    onDismissLspLanguage: fn(),
    onCheckAgainLsp: fn(async () => true),
    onKeepOffLspTrust: fn(),
    onOpenSetupLog: fn(),
    diffPaneRef: createRef<HTMLElement>(),
  },
  argTypes: {
    notices: { control: false },
    info: { control: false },
    sessionId: { control: false },
    missingLanguages: { control: false },
    untrustedLanguages: { control: false },
    updateLanguages: { control: false },
    diffPaneRef: { control: false },
  },
  decorators: [inFooterRow],
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof NoticesOverflowChip>;

export default meta;
type Story = StoryObj<typeof meta>;

/** No notice (docs/design.md §38): the grey `⚠ 0`, still, opens nothing. */
export const Empty: Story = { args: { notices: [] } };
/** One warning: the chip is amber. */
export const ClosedWarning: Story = {};
/** Any error turns the chip red. */
export const ClosedError: Story = {
  args: {
    info: { ...SESSION_INFO, worktree_status: 'missing' },
    notices: headerNotices('en', 'missing', 'open', SYNC_CLEAN, null),
  },
};
/** The list opens upward from the footer. */
export const OpenWarning: Story = { play: open };
/** Every kind of notice, errors first. */
export const OpenEverything: Story = {
  args: {
    info: {
      ...SESSION_INFO,
      worktree_status: 'missing',
      remote_head: REMOTE_HEAD,
      github_sync: { enabled: true, state: 'pending', error: 'GitHub returned 502' },
    },
    connectionStatus: 'error',
    commentsErrorMessage: 'GitHub returned 502 Bad Gateway',
    sessionErrorMessage: null,
    onRetrySession: () => Promise.resolve(),
    missingLanguages: missing,
    untrustedLanguages: untrusted,
    notices: headerNotices('en', 'missing',
      'error',
      { state: 'pending', error: 'GitHub returned 502', enabled: true, longPending: false },
      REMOTE_HEAD,
      'GitHub returned 502 Bad Gateway',
      missing,
      untrusted,
      failed,
    ),
  },
  play: open,
};
export const OpenStaleWorktree: Story = {
  args: {
    info: { ...SESSION_INFO, worktree_status: 'stale' },
    notices: headerNotices('en', 'stale', 'closed', SYNC_CLEAN, null),
    connectionStatus: 'closed',
  },
  play: open,
};
/** Issue #1192 (docs/design.md §1): HEAD ahead of head (unpushed commits) is an info note, so the chip is blue and does not jump. */
export const OpenWorktreeAhead: Story = {
  args: {
    info: { ...SESSION_INFO, worktree_status: 'stale', worktree_head: { sha: 'abc1234def5678abc1234def5678abc1234def56', relation: 'ahead' } },
    notices: headerNotices('en', 'stale', 'open', SYNC_CLEAN, null, null, [], [], [], null, null, null, null, [], null, [], 'ahead'),
  },
  play: open,
};
/** ... or on a different history from head (rebased, force-pushed): amber. */
export const OpenWorktreeDiverged: Story = {
  args: {
    info: { ...SESSION_INFO, worktree_status: 'stale', worktree_head: { sha: 'abc1234def5678abc1234def5678abc1234def56', relation: 'diverged' } },
    notices: headerNotices('en', 'stale', 'open', SYNC_CLEAN, null, null, [], [], [], null, null, null, null, [], null, [], 'diverged'),
  },
  play: open,
};
const SKIPPED_ARGS = (why: 'dirty' | 'head_moved') => ({
  info: { ...SESSION_INFO, worktree_status: 'stale', worktree_update_skipped: why } satisfies SessionInfo,
  notices: headerNotices('en', 'stale', 'open', SYNC_CLEAN, null, null, [], [], [], why),
});
/** docs/design.md §27: a refresh left the managed worktree alone because of uncommitted changes (it stands in for "Worktree behind"). */
export const OpenWorktreeNotUpdatedDirty: Story = { args: SKIPPED_ARGS('dirty'), play: open };
/** ... or because HEAD moved (a commit or checkout in the terminal). */
export const OpenWorktreeNotUpdatedHeadMoved: Story = { args: SKIPPED_ARGS('head_moved'), play: open };
/** Issue #316: jdtls could not fully import the build (text only, no buttons). */
export const OpenJavaImportWarning: Story = {
  args: {
    notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, [], [], [], null, null, null, null, [
      {
        id: 'java',
        warning: {
          kind: 'import_failed',
          reason: "Can't use Java 27 and Gradle 8.5 to import Gradle project app.",
          java_version: '21',
        },
      },
    ]),
  },
  play: open,
};

/** Issue #715: a Unity project whose editor is not installed (text only, no buttons). */
export const OpenUnityEditorMissing: Story = {
  args: {
    notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, [], [], [], null, null, null, null, [
      {
        id: 'csharp',
        warning: { kind: 'unity_editor_missing', reason: "Unity 6000.0.9f1 isn't installed", java_version: null },
      },
    ]),
  },
  play: open,
};

/** The language server failed to start: Retry (the row shows the failure reason on hover). */
export const OpenLanguageServerFailed: Story = {
  args: { notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, [], [], failed) },
  play: open,
};
/** Issue #1639: the Kotlin build has expired (on macOS the Homebrew command to copy and the releases link under it; elsewhere only the link in the description). */
export const OpenKotlinLspExpired: Story = {
  args: {
    notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, [], [], [
      { id: 'kotlin', reason: 'kotlin-lsp has expired', code: 'kotlin_lsp_expired' },
    ]),
  },
  play: open,
};
/** Issue #291: Retry pressed and the language server failed again (the row says so under its description). */
export const OpenLanguageServerFailedAgain: Story = {
  args: { notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, [], [], failed) },
  play: async (ctx) => {
    await open(ctx);
    // Storybook has no server, so `fetch` answers the retry with a start that failed again.
    const realFetch = globalThis.fetch;
    globalThis.fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ state: 'failed', reason: 'tsc exited with status 1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    try {
      await userEvent.click(within(ctx.canvasElement).getByRole('button', { name: 'Retry' }));
      await within(ctx.canvasElement).findByText('Failed again.', undefined, { timeout: 2000 });
    } finally {
      globalThis.fetch = realFetch;
    }
  },
};
const openUpdates = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: /updates?$/ }));
};
const UPDATES_ARGS = {
  updateLanguages,
  notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, [], [], [], null, null, null, null, [], null, updateLanguages),
};
/** Issue #1033: newer language servers are `info` rows (not a problem): the chip is blue and the label says `2 updates`; each row has `Later` and `Update…`. */
export const OpenLanguageServerUpdates: Story = { args: UPDATES_ARGS, play: openUpdates };
/** `Update…` pressed: the popover with the update command, the tool, and the restart line (`Cancel` / `Update`). */
export const OpenLanguageServerUpdateConfirm: Story = {
  args: UPDATES_ARGS,
  parameters: {
    queryData: [
      [keys.lspInstallPlan('go'), { command: 'go install golang.org/x/tools/gopls@latest', tool: { name: 'go', path: '/opt/homebrew/bin/go', version: 'go1.25.3' }, target_dir: '/Users/me/go/bin' }],
    ],
  },
  play: async (ctx) => {
    await openUpdates(ctx);
    await userEvent.click(within(ctx.canvasElement).getByRole('button', { name: 'Update gopls' }));
  },
};
/** Updates and warnings together: the warning wins the chip's colour, the info rows come last. */
export const OpenLanguageServerUpdatesWithWarning: Story = {
  args: {
    updateLanguages,
    info: { ...SESSION_INFO, remote_head: REMOTE_HEAD },
    notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, REMOTE_HEAD, null, [], [], [], null, null, null, null, [], null, updateLanguages),
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /warnings/ }));
  },
};
/** Issue #48: the poller or a manual Refresh could not follow the PR's head (the row shows the failure and the retry hint on hover). */
export const OpenPollFailed: Story = {
  args: {
    info: { ...SESSION_INFO, poll_error: 'git fetch failed: could not resolve host' } satisfies SessionInfo,
    notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, [], [], [], null, null, null, 'git fetch failed: could not resolve host'),
  },
  play: open,
};
/** Issue #1417: the `New commits` row has a `Refresh` button (the header's own Refresh). */
export const OpenNewCommitsRefresh: Story = { args: { onRefresh: fn() }, play: open };
/** The Refresh request is in flight: the button is busy. */
export const OpenNewCommitsRefreshing: Story = { args: { onRefresh: fn(), refreshPending: true }, play: open };
/** docs/design.md §42: the session lost its worktree slot; `Prepare worktree` is the touch that assigns one. */
export const OpenNoWorktree: Story = {
  args: {
    info: { ...SESSION_INFO, worktree_status: 'unassigned', worktree_path: '' },
    notices: headerNotices('en', 'unassigned', 'open', SYNC_CLEAN, null),
  },
  play: open,
};
/** Issue #191: a failed session refetch while the last data is shown (Retry refetches it). */
export const OpenSessionOutOfDate: Story = {
  args: {
    sessionErrorMessage: '502 Bad Gateway',
    notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, REMOTE_HEAD, null, [], [], [], null, null, '502 Bad Gateway'),
  },
  play: open,
};
/** Issue #416 (docs/design.md §39): the setup script exited with an error. `View log` closes the list and opens the log dialog. */
export const OpenSetupScriptFailed: Story = {
  args: {
    info: { ...SESSION_INFO, setup: SETUP_FAILED } satisfies SessionInfo,
    notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, [], [], [], null, null, null, null, [], SETUP_FAILED),
  },
  play: open,
};
/** The setup script ran past its 10 minutes and was stopped. */
export const OpenSetupScriptTimedOut: Story = {
  args: {
    info: { ...SESSION_INFO, setup: SETUP_TIMED_OUT } satisfies SessionInfo,
    notices: headerNotices('en', 'ok', 'open', SYNC_CLEAN, null, null, [], [], [], null, null, null, null, [], SETUP_TIMED_OUT),
  },
  play: open,
};
