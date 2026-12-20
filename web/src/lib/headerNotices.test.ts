import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  failedLspLanguages,
  headerNotices,
  heaviestNoticeTone,
  lspWarningNoticeText,
  noticeId,
  noticesLabel,
  setupFailedNoticeText,
  sortNoticesBySeverity,
  warnedLspLanguages,
} from './headerNotices';
import type { GithubSyncNotice, Notice } from './headerNotices';
import { lspFailedNoticeTitle } from './headerNoticeTitles';
import type {
  LspLanguageStatus,
  LspLanguageWarning,
  LspSetupLanguageStatus,
  LspStatusResponse,
  PrCandidate,
  SetupInfo,
  SetupScriptRun,
} from '../api/types';
import type { LspSetupNoticeLanguage } from './lspSetupNotice';
import type { LspTrustNoticeLanguage } from './lspTrustNotice';
import { translator } from '../i18n';

const t = translator('en');

const quietGithubSync: GithubSyncNotice = {
  state: 'clean',
  error: null,
  enabled: false,
  longPending: false,
};

describe('headerNotices without a worktree (docs/design.md §42)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('says "No worktree" (warn) for an unassigned session, not "Worktree missing"', () => {
    expect(headerNotices('en', 'unassigned', 'open', quietGithubSync, null)).toEqual([
      { key: 'worktreeUnassigned', text: 'No worktree', tone: 'warn' },
    ]);
  });

  // docs/design.md §96: over remote access too, so a slot lost while the session is open can be taken again (Prepare worktree is `?open=1`).
  it('has the unassigned notice over remote access too', () => {
    vi.stubGlobal('location', { hostname: 'my-mac.tail1234.ts.net' });
    expect(headerNotices('en', 'unassigned', 'open', quietGithubSync, null).map((n) => n.key)).toEqual(['worktreeUnassigned']);
    expect(headerNotices('en', 'missing', 'open', quietGithubSync, null)).toHaveLength(1);
  });

  it('says nothing while the worktree is being prepared (the footer shows Preparing worktree…)', () => {
    expect(headerNotices('en', 'preparing', 'open', quietGithubSync, null)).toEqual([]);
  });
});

describe('headerNotices', () => {
  it('is silent for a healthy, connected session', () => {
    expect(headerNotices('en', 'ok', 'open', quietGithubSync, null)).toEqual([]);
  });

  it('is silent for idle (no session to connect to) too', () => {
    expect(headerNotices('en', 'ok', 'idle', quietGithubSync, null)).toEqual([]);
  });

  it('flags a stale worktree, amber', () => {
    expect(headerNotices('en', 'stale', 'open', quietGithubSync, null)).toEqual([
      { key: 'worktree', text: 'Worktree behind', tone: 'warn' },
    ]);
  });

  describe('worktree HEAD relation (Issue #1192, docs/design.md §1)', () => {
    const run = (rel: 'ahead' | 'behind' | 'diverged' | null, skipped: 'dirty' | null = null, lang = 'en') =>
      headerNotices(lang, 'stale', 'open', quietGithubSync, null, null, [], [], [], skipped, null, null, null, [], null, [], rel);

    it('ahead is an info "Worktree ahead", not a warning', () => {
      const notices = run('ahead');
      expect(notices).toEqual([{ key: 'worktree', text: 'Worktree ahead', tone: 'info' }]);
      expect(heaviestNoticeTone(notices)).toBe('info');
      expect(noticesLabel(notices, t)).toBe('1 notes');
      expect(run('ahead', null, 'ja')[0].text).toBe('ワークツリーが先に進んでいます');
    });

    it('behind and null (an older server) are the amber "Worktree behind"', () => {
      expect(run('behind')).toEqual([{ key: 'worktree', text: 'Worktree behind', tone: 'warn' }]);
      expect(run(null)).toEqual([{ key: 'worktree', text: 'Worktree behind', tone: 'warn' }]);
    });

    it('diverged is an amber "Worktree differs from head"', () => {
      expect(run('diverged')).toEqual([{ key: 'worktree', text: 'Worktree differs from head', tone: 'warn' }]);
      expect(run('diverged', null, 'ja')[0].text).toBe('ワークツリーがheadと違います');
    });

    it('a skipped update replaces the notice whatever the relation', () => {
      for (const rel of ['ahead', 'behind', 'diverged'] as const) {
        expect(run(rel, 'dirty')).toEqual([{ key: 'worktreeSkipped', text: 'Worktree not updated', tone: 'warn' }]);
      }
    });

    it('is not used for a worktree that is not stale', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [], null, null, null, null, [], null, [], 'ahead')).toEqual([]);
    });
  });

  // Issue #415 (docs/design.md §27): a skipped update makes the worktree
  // stale, and the skipped notice stands in for "Worktree behind".
  it.each(['dirty', 'head_moved'] as const)('replaces "Worktree behind" when the update was skipped (%s)', (why) => {
    expect(
      headerNotices('en', 'stale', 'open', quietGithubSync, null, null, [], [], [], why),
    ).toEqual([{ key: 'worktreeSkipped', text: 'Worktree not updated', tone: 'warn' }]);
  });

  it('keeps "Worktree missing" even if an update was skipped, and shows nothing once the worktree is ok', () => {
    expect(headerNotices('en', 'missing', 'open', quietGithubSync, null, null, [], [], [], 'dirty')).toEqual([
      { key: 'worktree', text: 'Worktree missing', tone: 'danger' },
    ]);
    expect(headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [], 'dirty')).toEqual([]);
  });

  it('flags a missing worktree, danger', () => {
    expect(headerNotices('en', 'missing', 'open', quietGithubSync, null)).toEqual([
      { key: 'worktree', text: 'Worktree missing', tone: 'danger' },
    ]);
  });

  it.each(['connecting', 'error', 'closed'] as const)(
    'flags a %s connection as "Live updates off", amber',
    (status) => {
      expect(headerNotices('en', 'ok', status, quietGithubSync, null)).toEqual([
        { key: 'connection', text: 'Live updates off', tone: 'warn' },
      ]);
    },
  );

  it('reports both notices together, worktree first', () => {
    expect(headerNotices('en', 'missing', 'error', quietGithubSync, null)).toEqual([
      { key: 'worktree', text: 'Worktree missing', tone: 'danger' },
      { key: 'connection', text: 'Live updates off', tone: 'warn' },
    ]);
  });

  describe('github sync', () => {
    it('is silent when disabled, regardless of state/error', () => {
      expect(
        headerNotices('en', 'ok', 'open', {
          state: 'pending',
          error: 'boom',
          enabled: false,
          longPending: true,
        }, null),
      ).toEqual([]);
    });

    it('is silent for a short pending window (no longPending yet)', () => {
      expect(
        headerNotices('en', 'ok', 'open', {
          state: 'pending',
          error: null,
          enabled: true,
          longPending: false,
        }, null),
      ).toEqual([]);
    });

    it('flags a long-pending state as "GitHub sync waiting", amber', () => {
      expect(
        headerNotices('en', 'ok', 'open', {
          state: 'pending',
          error: null,
          enabled: true,
          longPending: true,
        }, null),
      ).toEqual([{ key: 'github', text: 'GitHub sync waiting', tone: 'warn' }]);
    });

    it('flags import the same way as pending when long-pending', () => {
      expect(
        headerNotices('en', 'ok', 'open', {
          state: 'import',
          error: null,
          enabled: true,
          longPending: true,
        }, null),
      ).toEqual([{ key: 'github', text: 'GitHub sync waiting', tone: 'warn' }]);
    });

    it('is silent when clean, even if longPending is somehow true', () => {
      expect(
        headerNotices('en', 'ok', 'open', {
          state: 'clean',
          error: null,
          enabled: true,
          longPending: true,
        }, null),
      ).toEqual([]);
    });

    it('flags an error as "GitHub sync failed", danger, even without longPending', () => {
      expect(
        headerNotices('en', 'ok', 'open', {
          state: 'pending',
          error: 'network unreachable',
          enabled: true,
          longPending: false,
        }, null),
      ).toEqual([{ key: 'github', text: 'GitHub sync failed', tone: 'danger' }]);
    });

    it('reports alongside the other notices, last', () => {
      expect(
        headerNotices('en', 'missing', 'error', {
          state: 'pending',
          error: 'boom',
          enabled: true,
          longPending: false,
        }, null),
      ).toEqual([
        { key: 'worktree', text: 'Worktree missing', tone: 'danger' },
        { key: 'connection', text: 'Live updates off', tone: 'warn' },
        { key: 'github', text: 'GitHub sync failed', tone: 'danger' },
      ]);
    });
  });

  describe('new commits (M4 段階 3, docs/design.md §16 "行コメント")', () => {
    it('is silent when remoteHead is null', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null)).toEqual([]);
    });

    it('flags a held remote_head as "New commits", amber', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, 'a'.repeat(40))).toEqual([
        { key: 'newCommits', text: 'New commits', tone: 'warn' },
      ]);
    });

    it('suppresses "GitHub sync waiting" while held, since New commits already explains it', () => {
      expect(
        headerNotices('en', 'ok',
          'open',
          { state: 'pending', error: null, enabled: true, longPending: true },
          'a'.repeat(40),
        ),
      ).toEqual([{ key: 'newCommits', text: 'New commits', tone: 'warn' }]);
    });

    it('does NOT suppress "GitHub sync failed" while held', () => {
      expect(
        headerNotices('en', 'ok',
          'open',
          { state: 'pending', error: 'boom', enabled: true, longPending: false },
          'a'.repeat(40),
        ),
      ).toEqual([
        { key: 'newCommits', text: 'New commits', tone: 'warn' },
        { key: 'github', text: 'GitHub sync failed', tone: 'danger' },
      ]);
    });

    it('reports alongside the other notices, after connection and before github', () => {
      expect(
        headerNotices('en', 'missing',
          'error',
          { state: 'pending', error: 'boom', enabled: true, longPending: false },
          'a'.repeat(40),
        ),
      ).toEqual([
        { key: 'worktree', text: 'Worktree missing', tone: 'danger' },
        { key: 'connection', text: 'Live updates off', tone: 'warn' },
        { key: 'newCommits', text: 'New commits', tone: 'warn' },
        { key: 'github', text: 'GitHub sync failed', tone: 'danger' },
      ]);
    });
  });

  describe('comments unavailable (M4 段階 3b, docs/design.md §16 "行コメント")', () => {
    it('is silent when there is no comments error', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null, null)).toEqual([]);
    });

    it('is silent when the argument is omitted entirely (default null)', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null)).toEqual([]);
    });

    it('flags a comments-fetch failure as "Comments unavailable", danger', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null, 'network unreachable')).toEqual([
        { key: 'comments', text: 'Comments unavailable', tone: 'danger' },
      ]);
    });

    it('reports last, alongside every other notice', () => {
      expect(
        headerNotices('en', 'missing',
          'error',
          { state: 'pending', error: 'boom', enabled: true, longPending: false },
          'a'.repeat(40),
          'boom',
        ),
      ).toEqual([
        { key: 'worktree', text: 'Worktree missing', tone: 'danger' },
        { key: 'connection', text: 'Live updates off', tone: 'warn' },
        { key: 'newCommits', text: 'New commits', tone: 'warn' },
        { key: 'github', text: 'GitHub sync failed', tone: 'danger' },
        { key: 'comments', text: 'Comments unavailable', tone: 'danger' },
      ]);
    });
  });

  describe('session info out of date (Issue #191, docs/design.md §7)', () => {
    const call = (sessionError?: string | null) =>
      headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [], null, null, sessionError);

    it('is silent without a session error (null or omitted)', () => {
      expect(call(null)).toEqual([]);
      expect(call()).toEqual([]);
    });

    it('flags a failed session refetch as "Session info out of date", danger', () => {
      expect(call('502 Bad Gateway')).toEqual([{ key: 'session', text: 'Session info out of date', tone: 'danger' }]);
    });

    it('sits after comments and before prPromote', () => {
      const candidate = { number: 12, title: 'Fix it', existing_session_id: null } satisfies PrCandidate;
      const keys = headerNotices('en', 'ok', 'open', quietGithubSync, null, 'boom', [], [], [], null, candidate, 'x').map((n) => n.key);
      expect(keys).toEqual(['comments', 'session', 'prPromote']);
    });
  });

  describe('poll failure (Issue #48, docs/design.md §1 "巡回の失敗の通知")', () => {
    const call = (pollError?: string | null, remoteHead: string | null = null) =>
      headerNotices('en', 'ok', 'open', quietGithubSync, remoteHead, null, [], [], [], null, null, null, pollError);

    it('is silent without a poll error (null, empty or omitted)', () => {
      expect(call(null)).toEqual([]);
      expect(call('')).toEqual([]);
      expect(call()).toEqual([]);
    });

    it('flags a poll error as "Auto-update failed", warn', () => {
      expect(call('git fetch failed')).toEqual([{ key: 'poll', text: 'Auto-update failed', tone: 'warn' }]);
    });

    it('sits after newCommits', () => {
      expect(call('x', 'a'.repeat(40)).map((n) => n.key)).toEqual(['newCommits', 'poll']);
    });
  });

  describe('setup script failure (Issue #416, docs/design.md §39)', () => {
    const run = (over: Partial<SetupScriptRun>): SetupScriptRun => ({
      status: 'failed',
      exit_code: null,
      reason: null,
      finished_at: '2026-10-14T00:00:00Z',
      ...over,
    });
    const call = (setup: SetupScriptRun | null) =>
      headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [], null, null, null, null, [], setup);

    it('is silent without a run, while running, after success and after a cancel', () => {
      expect(call(null)).toEqual([]);
      expect(call(run({ status: 'running', finished_at: null }))).toEqual([]);
      expect(call(run({ status: 'succeeded', exit_code: 0 }))).toEqual([]);
      expect(call(run({ status: 'canceled' }))).toEqual([]);
    });

    it('flags a failed run with its exit code, danger', () => {
      expect(call(run({ exit_code: 2 }))).toEqual([{ key: 'setupFailed', text: 'Setup script failed (exit 2)', tone: 'danger' }]);
    });

    it('says why when there is no exit code', () => {
      expect(setupFailedNoticeText(run({ reason: 'timeout' }), t)).toBe('Setup script timed out');
      expect(setupFailedNoticeText(run({ reason: 'interrupted' }), t)).toBe('Setup script was interrupted');
      expect(setupFailedNoticeText(run({ reason: 'spawn' }), t)).toBe('Setup script could not start');
      expect(setupFailedNoticeText(run({ reason: 'signal' }), t)).toBe('Setup script was killed by a signal');
      expect(setupFailedNoticeText(run({}), t)).toBe('Setup script failed');
    });

    it('sits after the session notice and before the PR promotion', () => {
      const keys = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [], null,
        { number: 1, title: 't', existing_session_id: null }, 'boom', null, [], run({ exit_code: 1 }),
      ).map((n) => n.key);
      expect(keys).toEqual(['session', 'setupFailed', 'prPromote']);
    });
  });

  describe('lsp missing/too_old language (Issue #130 stage 1, docs/design.md §8)', () => {
    const goMissing: LspSetupNoticeLanguage = {
      id: 'go',
      state: 'missing',
      name: 'Go',
      server: 'gopls',
      version: null,
      installCommand: 'go install golang.org/x/tools/gopls@latest',
      installSupported: true,
      missingReason: null,
    };
    const tsTooOld: LspSetupNoticeLanguage = {
      id: 'typescript',
      state: 'too_old',
      name: 'TypeScript',
      server: 'tsc',
      version: '5.9.2',
      installCommand: 'npm i -g typescript',
      installSupported: true,
      missingReason: null,
    };

    it('is silent when the list is empty (default)', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null)).toEqual([]);
    });

    it('flags a single missing language by its server name, warn', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [goMissing])).toEqual([
        { key: 'lsp', text: 'gopls not installed', tone: 'warn' },
      ]);
    });

    it('flags a single too_old language by its version floor, warn', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [tsTooOld])).toEqual([
        { key: 'lsp', text: 'TypeScript 7+ required', tone: 'warn' },
      ]);
    });

    it('is always exactly ONE chip, even with two languages missing', () => {
      const notices = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [goMissing, tsTooOld]);
      expect(notices).toEqual([{ key: 'lsp', text: '2 language servers missing', tone: 'warn' }]);
    });

    it('reports last, alongside every other notice', () => {
      expect(
        headerNotices('en', 'missing',
          'error',
          { state: 'pending', error: 'boom', enabled: true, longPending: false },
          'a'.repeat(40),
          'boom',
          [goMissing],
        ),
      ).toEqual([
        { key: 'worktree', text: 'Worktree missing', tone: 'danger' },
        { key: 'connection', text: 'Live updates off', tone: 'warn' },
        { key: 'newCommits', text: 'New commits', tone: 'warn' },
        { key: 'github', text: 'GitHub sync failed', tone: 'danger' },
        { key: 'comments', text: 'Comments unavailable', tone: 'danger' },
        { key: 'lsp', text: 'gopls not installed', tone: 'warn' },
      ]);
    });
  });

  describe('lsp untrusted language (Issue #164 stage 2, docs/design.md §8)', () => {
    const rustUntrusted: LspTrustNoticeLanguage = {
      id: 'rust',
      name: 'Rust',
      server: 'rust-analyzer',
      state: 'untrusted',
    };
    const goMissing: LspSetupNoticeLanguage = {
      id: 'go',
      state: 'missing',
      name: 'Go',
      server: 'gopls',
      version: null,
      installCommand: 'go install golang.org/x/tools/gopls@latest',
      installSupported: true,
      missingReason: null,
    };

    it('is silent when the list is empty (default)', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null)).toEqual([]);
    });

    it('flags a single untrusted language by name, warn', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [rustUntrusted])).toEqual([
        { key: 'lspTrust', text: 'Rust features off', tone: 'warn' },
      ]);
    });

    it('shows the install chip and the trust chip side by side for different languages (Issue #246 stage 3 review "m1")', () => {
      // The install suggestion only wins over trust for the SAME language —
      // `untrustedLspLanguages` already drops a language whose own server is
      // missing/too_old, so a different language's install suggestion must
      // not hide this one's trust chip.
      const notices = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [goMissing], [rustUntrusted]);
      expect(notices).toEqual([
        { key: 'lsp', text: 'gopls not installed', tone: 'warn' },
        { key: 'lspTrust', text: 'Rust features off', tone: 'warn' },
      ]);
    });

    it('sourcekit-lsp missing does not hide the Rust trust chip (Issue #246 stage 3 review "m1")', () => {
      const swiftMissing: LspSetupNoticeLanguage = {
        id: 'swift',
        state: 'missing',
        name: 'Swift',
        server: 'sourcekit-lsp',
        version: null,
        installCommand: 'xcode-select --install',
        installSupported: false,
        missingReason: null,
      };
      const notices = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [swiftMissing], [rustUntrusted]);
      expect(notices.map((n) => n.text)).toEqual(['sourcekit-lsp not installed', 'Rust features off']);
    });

    it('reports last, alongside every other notice', () => {
      expect(
        headerNotices('en', 'missing',
          'error',
          { state: 'pending', error: 'boom', enabled: true, longPending: false },
          'a'.repeat(40),
          'boom',
          [],
          [rustUntrusted],
        ),
      ).toEqual([
        { key: 'worktree', text: 'Worktree missing', tone: 'danger' },
        { key: 'connection', text: 'Live updates off', tone: 'warn' },
        { key: 'newCommits', text: 'New commits', tone: 'warn' },
        { key: 'github', text: 'GitHub sync failed', tone: 'danger' },
        { key: 'comments', text: 'Comments unavailable', tone: 'danger' },
        { key: 'lspTrust', text: 'Rust features off', tone: 'warn' },
      ]);
    });
  });

  describe('PR promotion (Issue #47)', () => {
    const candidate = { number: 12, title: 'Fix the parser', existing_session_id: null };

    it('is silent without a candidate (default)', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [], null, null)).toEqual([]);
    });

    it('flags one warn notice for a candidate', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [], null, candidate)).toEqual([
        { key: 'prPromote', text: 'PR #12 was opened for this branch', tone: 'warn' },
      ]);
    });

    it('sits after comments and before the LSP notices, and counts as one warning', () => {
      const notices = headerNotices('en', 'ok',
        'open',
        quietGithubSync,
        null,
        'boom',
        [],
        [{ id: 'rust', name: 'Rust', server: 'rust-analyzer', state: 'untrusted' }],
        [{ id: 'go', reason: null, code: null }],
        null,
        candidate,
      );
      expect(notices.map((n) => n.key)).toEqual(['comments', 'prPromote', 'lspTrust', 'lspFailed']);
      expect(noticesLabel(notices.filter((n) => n.key === 'prPromote'), t)).toBe('1 warnings');
      expect(noticeId(notices[1])).toBe('prPromote');
    });
  });

  describe('lsp failed language (2026-09-29, docs/design.md §7)', () => {
    it('is silent when the list is empty (default)', () => {
      expect(headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [])).toEqual([]);
    });

    it('flags one danger notice PER failed language, named by display name, carrying lang and reason', () => {
      expect(
        headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [
          { id: 'go', reason: 'gopls exited', code: null },
          { id: 'typescript', reason: null, code: null },
        ]),
      ).toEqual([
        { key: 'lspFailed', lang: 'go', reason: 'gopls exited', code: null, text: 'Language server failed — Go', tone: 'danger' },
        {
          key: 'lspFailed',
          lang: 'typescript',
          reason: null,
          code: null,
          text: 'Language server failed — TypeScript',
          tone: 'danger',
        },
      ]);
    });

    it('reports after every other notice', () => {
      const notices = headerNotices('en', 'stale', 'open', quietGithubSync, null, null, [], [], [{ id: 'rust', reason: 'x', code: null }]);
      expect(notices.map((n) => n.key)).toEqual(['worktree', 'lspFailed']);
    });

    it('gives each failed language its own id (a React key)', () => {
      const notices = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [
        { id: 'go', reason: null, code: null },
        { id: 'rust', reason: null, code: null },
      ]);
      expect(notices.map(noticeId)).toEqual(['lspFailed:go', 'lspFailed:rust']);
      expect(noticeId({ key: 'worktree', text: 'Worktree behind', tone: 'warn' })).toBe('worktree');
    });

    it('describes the row with the reason, or a stand-in without one', () => {
      expect(lspFailedNoticeTitle('gopls exited', null, null, t)).toBe('gopls exited');
      expect(lspFailedNoticeTitle(null, null, null, t)).toBe('No reason was reported.');
    });

    // Issue #334, docs/design.md §8 "C++" → "compile_commands.json が無いときの文言".
    it('says C++ needs compile_commands.json, instead of "failed", when clangd was not started for lack of one', () => {
      const [notice] = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [
        { id: 'cpp', reason: 'compile_commands.json not found', code: 'cpp_no_compile_commands' },
      ]);
      expect(notice).toMatchObject({ key: 'lspFailed', lang: 'cpp', text: 'C/C++ needs compile_commands.json', tone: 'danger' });
      expect(lspFailedNoticeTitle('compile_commands.json not found', 'cpp', 'cpp_no_compile_commands', t)).toBe(
        'clangd needs a compilation database to find your headers and flags. serpiff looked in the worktree (top level, build/, and two levels down) and, for PRs serpiff checked out itself, in the original repository. Generate one, then retry:',
      );
    });

    // Issue #276, docs/design.md §8 "Swift" → "Xcode が使えないとき".
    it('says Swift needs Xcode, instead of "failed", when Xcode is not usable for an Xcode project', () => {
      const [notice] = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [
        { id: 'swift', reason: 'Xcode is required for Xcode projects', code: 'swift_xcode_required' },
      ]);
      expect(notice).toMatchObject({ key: 'lspFailed', lang: 'swift', text: 'Swift needs Xcode', tone: 'danger' });
      expect(lspFailedNoticeTitle('Xcode is required for Xcode projects', 'swift', 'swift_xcode_required', t)).toBe(
        'This repository has an Xcode project. Hover, peek, and Calls for its Swift files need Xcode to build it. Install Xcode, then run:',
      );
    });

    it('keeps the generic row for any other Swift failure, and for the Swift code on another language', () => {
      const [other] = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [
        { id: 'swift', reason: 'xcodebuild failed: exit 65', code: null },
      ]);
      expect(other).toMatchObject({ text: 'Language server failed — Swift' });
      expect(lspFailedNoticeTitle('xcodebuild failed: exit 65', 'swift', null, t)).toBe('xcodebuild failed: exit 65');
      const [cpp] = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [
        { id: 'cpp', reason: 'Xcode is required for Xcode projects', code: 'swift_xcode_required' },
      ]);
      expect(cpp).toMatchObject({ text: 'Language server failed — C/C++' });
      expect(lspFailedNoticeTitle('Xcode is required for Xcode projects', 'cpp', 'swift_xcode_required', t)).toBe('Xcode is required for Xcode projects');
    });

    // Issue #883: the row follows `code`, never the English `reason`.
    it('keeps the generic row when the reason is the C++ or Swift text but there is no code', () => {
      const [cpp, swift] = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [
        { id: 'cpp', reason: 'compile_commands.json not found', code: null },
        { id: 'swift', reason: 'Xcode is required for Xcode projects', code: null },
      ]);
      expect(cpp).toMatchObject({ text: 'Language server failed — C/C++' });
      expect(swift).toMatchObject({ text: 'Language server failed — Swift' });
      expect(lspFailedNoticeTitle('compile_commands.json not found', 'cpp', null, t)).toBe('compile_commands.json not found');
    });

    it('keeps the generic row for any other C++ failure, and for the C++ code on another language', () => {
      const [other] = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [
        { id: 'cpp', reason: 'clangd exited', code: null },
      ]);
      expect(other).toMatchObject({ text: 'Language server failed — C/C++' });
      expect(lspFailedNoticeTitle('clangd exited', 'cpp', null, t)).toBe('clangd exited');
      const [go] = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [
        { id: 'go', reason: 'compile_commands.json not found', code: 'cpp_no_compile_commands' },
      ]);
      expect(go).toMatchObject({ text: 'Language server failed — Go' });
      expect(lspFailedNoticeTitle('compile_commands.json not found', 'go', 'cpp_no_compile_commands', t)).toBe('compile_commands.json not found');
    });
  });
});

describe('failedLspLanguages', () => {
  const lspLang = (state: LspLanguageStatus['state'], reason: string | null = null, enabled = true): LspLanguageStatus => ({
    enabled,
    state,
    reason,
    extensions: [],
  });
  const setupLang = (state: LspSetupLanguageStatus['state']): LspSetupLanguageStatus => ({
    state,
    version: null,
    command: '',
    name: '',
    server: '',
    install_command: '',
    install_supported: true,
    missing_reason: null,
    expired: false,
  });
  const status = (languages: Record<string, LspLanguageStatus>, enabled = true): LspStatusResponse => ({
    enabled,
    languages,
  });
  const setup = (languages: Record<string, LspSetupLanguageStatus>): SetupInfo =>
    ({ languages }) as unknown as SetupInfo;

  it('lists every enabled failed language, sorted by id, with its reason', () => {
    expect(
      failedLspLanguages(
        status({ rust: lspLang('failed', 'boom'), go: lspLang('failed'), typescript: lspLang('ready') }),
        setup({ rust: setupLang('ok'), go: setupLang('ok'), typescript: setupLang('ok') }),
      ),
    ).toEqual([
      { id: 'go', reason: null, code: null },
      { id: 'rust', reason: 'boom', code: null },
    ]);
  });

  it('carries lsp/status\'s code (null when the key is absent)', () => {
    const cpp: LspLanguageStatus = { ...lspLang('failed', 'compile_commands.json not found'), code: 'cpp_no_compile_commands' };
    expect(failedLspLanguages(status({ cpp, go: lspLang('failed') }), undefined)).toEqual([
      { id: 'cpp', reason: 'compile_commands.json not found', code: 'cpp_no_compile_commands' },
      { id: 'go', reason: null, code: null },
    ]);
  });

  it('skips a language that is disabled on its own, or everything when LSP is off globally', () => {
    const langs = { go: lspLang('failed', null, false), rust: lspLang('failed') };
    expect(failedLspLanguages(status(langs), undefined)).toEqual([{ id: 'rust', reason: null, code: null }]);
    expect(failedLspLanguages(status(langs, false), undefined)).toEqual([]);
    expect(failedLspLanguages(undefined, undefined)).toEqual([]);
  });

  it('skips a language whose server is not installed (missing / too_old) — the install suggestion already explains it', () => {
    expect(
      failedLspLanguages(
        status({ go: lspLang('failed'), typescript: lspLang('failed'), rust: lspLang('failed') }),
        setup({ go: setupLang('missing'), typescript: setupLang('too_old'), rust: setupLang('ok') }),
      ),
    ).toEqual([{ id: 'rust', reason: null, code: null }]);
  });

  it('skips it even when its install suggestion was dismissed (the setup state, not the dismissed list, decides)', () => {
    // `failedLspLanguages` never sees the dismissed list at all: a
    // dismissed-but-still-missing language stays `missing` in `setup`.
    expect(failedLspLanguages(status({ go: lspLang('failed') }), setup({ go: setupLang('missing') }))).toEqual([]);
  });

  it('keeps a failed language while setup has not loaded yet', () => {
    expect(failedLspLanguages(status({ go: lspLang('failed') }), undefined)).toEqual([{ id: 'go', reason: null, code: null }]);
  });

  // Issue #290: `setup` already says `ok` (the refetch landed) but the
  // `failed` is the stale pre-install one until the retry is done.
  it('skips a language that a running Check again started from missing, even though setup now says ok', () => {
    expect(
      failedLspLanguages(
        status({ go: lspLang('failed'), rust: lspLang('failed') }),
        setup({ go: setupLang('ok'), rust: setupLang('ok') }),
        new Set(['go']),
      ),
    ).toEqual([{ id: 'rust', reason: null, code: null }]);
  });
});

describe('warnedLspLanguages and the lspWarning notice (Issue #316)', () => {
  const warning: LspLanguageWarning = { kind: 'import_failed', reason: null, java_version: null };
  const lang = (
    state: LspLanguageStatus['state'],
    w?: LspLanguageWarning,
    enabled = true,
  ): LspLanguageStatus => ({ enabled, state, reason: null, extensions: [], ...(w ? { warning: w } : {}) });
  const status = (languages: Record<string, LspLanguageStatus>, enabled = true): LspStatusResponse => ({
    enabled,
    languages,
  });

  it('lists enabled, ready languages that carry a warning, sorted by id', () => {
    expect(
      warnedLspLanguages(
        status({ rust: lang('ready', warning), java: lang('ready', warning), go: lang('ready'), kotlin: lang('ready') }),
      ),
    ).toEqual([
      { id: 'java', warning },
      { id: 'rust', warning },
    ]);
  });

  it('skips a language that is not ready, disabled on its own, or everything when LSP is off globally', () => {
    const langs = {
      java: lang('starting', warning),
      rust: lang('failed', warning),
      go: lang('ready', warning, false),
      typescript: lang('ready', warning),
    };
    expect(warnedLspLanguages(status(langs))).toEqual([{ id: 'typescript', warning }]);
    expect(warnedLspLanguages(status(langs, false))).toEqual([]);
    expect(warnedLspLanguages(undefined)).toEqual([]);
  });

  it('makes one warn notice per language, between lspTrust and lspFailed, with its own id', () => {
    const notices = headerNotices('en', 'ok',
      'open',
      quietGithubSync,
      null,
      null,
      [],
      [{ id: 'rust', name: 'Rust', server: 'rust-analyzer', state: 'untrusted' }],
      [{ id: 'go', reason: null, code: null }],
      null,
      null,
      null,
      null,
      [
        { id: 'java', warning },
        { id: 'rust', warning },
      ],
    );
    expect(notices.map((n) => n.key)).toEqual(['lspTrust', 'lspWarning', 'lspWarning', 'lspFailed']);
    expect(notices[1]).toEqual({
      key: 'lspWarning',
      lang: 'java',
      warning,
      text: 'Java project not fully imported',
      tone: 'warn',
    });
    expect(notices.map(noticeId)).toEqual(['lspTrust', 'lspWarning:java', 'lspWarning:rust', 'lspFailed:go']);
  });

  it('words a C# unity_editor_missing row by its kind (Issue #715)', () => {
    const unity: LspLanguageWarning = { kind: 'unity_editor_missing', reason: "Unity 6000.0.9f1 isn't installed", java_version: null };
    const notices = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [], null, null, null, null, [
      { id: 'csharp', warning: unity },
    ]);
    expect(notices).toEqual([{ key: 'lspWarning', lang: 'csharp', warning: unity, text: 'Unity types not resolved', tone: 'warn' }]);
  });
});

describe('lspWarningNoticeText (Issue #281)', () => {
  it('says "not fully loaded" for C# and "not fully imported" for the others', () => {
    expect(lspWarningNoticeText('csharp', 'import_failed', t)).toBe('C# project not fully loaded');
    expect(lspWarningNoticeText('java', 'import_failed', t)).toBe('Java project not fully imported');
  });

  it('says the Unity types are not resolved for unity_editor_missing, by kind (Issue #715)', () => {
    expect(lspWarningNoticeText('csharp', 'unity_editor_missing', t)).toBe('Unity types not resolved');
  });
});

describe('sortNoticesBySeverity', () => {
  const warnA: Notice = { key: 'connection', text: 'Live updates off', tone: 'warn' };
  const warnB: Notice = { key: 'newCommits', text: 'New commits', tone: 'warn' };
  const dangerA: Notice = { key: 'github', text: 'GitHub sync failed', tone: 'danger' };
  const dangerB: Notice = { key: 'lspFailed', lang: 'go', reason: null, code: null, text: 'Language server failed — Go', tone: 'danger' };

  it('puts every error first, keeping the original order within each tone', () => {
    expect(sortNoticesBySeverity([warnA, dangerA, warnB, dangerB])).toEqual([dangerA, dangerB, warnA, warnB]);
  });

  it('leaves an all-warn list as it is', () => {
    expect(sortNoticesBySeverity([warnA, warnB])).toEqual([warnA, warnB]);
  });

  it('does not mutate its input', () => {
    const input = [warnA, dangerA];
    sortNoticesBySeverity(input);
    expect(input).toEqual([warnA, dangerA]);
  });
});

describe('lspUpdate notices (Issue #1033)', () => {
  const go = {
    id: 'go',
    name: 'Go',
    server: 'gopls',
    current: 'v0.23.0',
    latest: 'v0.24.0',
    configuredCommand: null,
    update: { command: 'go install golang.org/x/tools/gopls@latest', latest: 'v0.24.0', note: null },
  };
  const python = { ...go, id: 'python', name: 'Python', server: 'ty', current: '0.0.84', latest: '0.0.99' };

  it('is one info notice per language, after every other notice', () => {
    const notices = headerNotices(
      'en', 'ok', 'closed', quietGithubSync, null, null, [], [], [], null, null, null, null, [], null, [go, python],
    );
    expect(notices).toEqual([
      { key: 'connection', text: 'Live updates off', tone: 'warn' },
      { key: 'lspUpdate', lang: 'go', text: 'gopls v0.24.0 is available', tone: 'info' },
      { key: 'lspUpdate', lang: 'python', text: 'ty 0.0.99 is available', tone: 'info' },
    ]);
  });

  it('is worded in Japanese', () => {
    const [n] = headerNotices('ja', 'ok', 'open', quietGithubSync, null, null, [], [], [], null, null, null, null, [], null, [go]);
    expect(n.text).toBe('gopls v0.24.0が利用できます');
  });

  it('has an id per language', () => {
    expect(noticeId({ key: 'lspUpdate', lang: 'go', text: '', tone: 'info' })).toBe('lspUpdate:go');
  });

  it('sorts after the warn ones, keeping the order within a tone', () => {
    const info1: Notice = { key: 'lspUpdate', lang: 'go', text: 'a', tone: 'info' };
    const info2: Notice = { key: 'lspUpdate', lang: 'python', text: 'b', tone: 'info' };
    const warn: Notice = { key: 'connection', text: 'Live updates off', tone: 'warn' };
    const danger: Notice = { key: 'lspUpdate', lang: 'rust', text: 'c', tone: 'danger' };
    expect(sortNoticesBySeverity([info1, warn, info2, danger])).toEqual([danger, warn, info1, info2]);
  });

  it('is counted in N, as "updates" in the label', () => {
    const info: Notice = { key: 'lspUpdate', lang: 'go', text: 'a', tone: 'info' };
    const warn: Notice = { key: 'connection', text: 'Live updates off', tone: 'warn' };
    expect(noticesLabel([info], t)).toBe('1 updates');
    expect(noticesLabel([info, warn, info], t)).toBe('1 warnings, 2 updates');
    expect(noticesLabel([info], translator('ja'))).toBe('更新1件');
  });

  it('counts the other info rows as "notes", apart from the updates', () => {
    const update: Notice = { key: 'lspUpdate', lang: 'go', text: 'a', tone: 'info' };
    const ahead: Notice = { key: 'worktree', text: 'Worktree ahead', tone: 'info' };
    const warn: Notice = { key: 'connection', text: 'Live updates off', tone: 'warn' };
    expect(noticesLabel([ahead], t)).toBe('1 notes');
    expect(noticesLabel([warn, update, ahead, update], t)).toBe('1 warnings, 2 updates, 1 notes');
    expect(noticesLabel([ahead], translator('ja'))).toBe('お知らせ1件');
  });
});

describe('heaviestNoticeTone', () => {
  const info: Notice = { key: 'lspUpdate', lang: 'go', text: 'a', tone: 'info' };
  const warn: Notice = { key: 'connection', text: 'Live updates off', tone: 'warn' };
  const danger: Notice = { key: 'lspUpdate', lang: 'rust', text: 'c', tone: 'danger' };

  it('is info only when every row is info, warn once a warning is there, danger beats both', () => {
    expect(heaviestNoticeTone([info, info])).toBe('info');
    expect(heaviestNoticeTone([info, warn])).toBe('warn');
    expect(heaviestNoticeTone([info, danger])).toBe('danger');
    expect(heaviestNoticeTone([info, warn, danger])).toBe('danger');
  });
});

describe('noticesLabel', () => {
  const warn: Notice = { key: 'connection', text: 'Live updates off', tone: 'warn' };
  const danger: Notice = { key: 'comments', text: 'Comments unavailable', tone: 'danger' };

  it('counts warnings alone when there are no errors', () => {
    expect(noticesLabel([warn], t)).toBe('1 warnings');
    expect(noticesLabel([warn, warn], t)).toBe('2 warnings');
  });

  it('counts errors alone when there are no warnings', () => {
    expect(noticesLabel([danger], t)).toBe('1 errors');
    expect(noticesLabel([danger, danger], t)).toBe('2 errors');
  });

  it('gives both, errors first, when there are both (whatever the input order)', () => {
    expect(noticesLabel([danger, warn, warn], t)).toBe('1 errors, 2 warnings');
    expect(noticesLabel([warn, danger, warn, danger], t)).toBe('2 errors, 2 warnings');
    expect(noticesLabel([warn, danger], t)).toBe('1 errors, 1 warnings');
  });

  it('says so for an empty list', () => {
    expect(noticesLabel([], t)).toBe('No notices');
  });
});
