import { describe, expect, it } from 'vitest';

import type { LspLanguageWarning, SessionInfo } from '../api/types';
import { lspWarningNoticeTitle, noticeTitle, worktreeNoticeTitle, worktreeSkippedNoticeTitle, worktreeUnassignedNoticeTitle } from './headerNoticeTitles';
import { translator } from '../i18n';
import { ja as jaTexts } from '../i18n/ja';

const t = translator('en');

describe('noticeTitle for the session notice', () => {
  const notice = { key: 'session', text: 'Session info out of date', tone: 'danger' } as const;
  const info = {} as SessionInfo;

  it('is the session error message', () => {
    expect(noticeTitle(notice, info, null, 'open', t, '502 Bad Gateway')).toBe('502 Bad Gateway');
  });

  it('falls back to a plain sentence without one', () => {
    expect(noticeTitle(notice, info, null, 'open', t)).toBe('Failed to refresh the session');
  });
});

describe('noticeTitle for the poll notice', () => {
  const notice = { key: 'poll', text: 'Auto-update failed', tone: 'warn' } as const;

  it('is poll_error followed by the retry hint', () => {
    const info = { poll_error: 'git fetch failed' } as SessionInfo;
    expect(noticeTitle(notice, info, null, 'open', t)).toBe(
      'git fetch failed\nserpiff keeps retrying. Refresh to retry now.',
    );
  });

  it('is only the retry hint without a poll_error', () => {
    const info = { poll_error: null } as SessionInfo;
    expect(noticeTitle(notice, info, null, 'open', t)).toBe('serpiff keeps retrying. Refresh to retry now.');
  });
});

describe('worktreeNoticeTitle (Issue #1192)', () => {
  const stale = (mode: 'managed' | 'external', head?: { sha: string; relation: 'ahead' | 'behind' | 'diverged' } | null) =>
    ({ worktree_mode: mode, worktree_path: '/w', worktree_status: 'stale', head_sha: 'def5678aaaa', worktree_head: head }) as SessionInfo;
  const ja = translator('ja');

  it('ahead says the diff stays at head, in either mode, without telling to check out', () => {
    for (const mode of ['managed', 'external'] as const) {
      expect(worktreeNoticeTitle(stale(mode, { sha: 'abc1234ffff', relation: 'ahead' }), t)).toBe(
        `${mode}: /w\nThe worktree's HEAD (abc1234) is ahead of head (def5678), for example with unpushed commits. The diff stays at head; language servers read the worktree.`,
      );
    }
    expect(worktreeNoticeTitle(stale('external', { sha: 'abc1234ffff', relation: 'ahead' }), ja)).toBe(
      'external: /w\nワークツリーのHEAD（abc1234）はhead（def5678）より先にあります（pushしていないコミットなど）。差分はheadのまま表示し、言語サーバーはワークツリーの内容で動きます',
    );
  });

  it('diverged says it is on a different history', () => {
    expect(worktreeNoticeTitle(stale('external', { sha: 'abc1234ffff', relation: 'diverged' }), t)).toBe(
      "external: /w\nThe worktree's HEAD (abc1234) is on a different history from head (def5678). The diff stays at head; language servers read the worktree.",
    );
    expect(worktreeNoticeTitle(stale('managed', { sha: 'abc1234ffff', relation: 'diverged' }), ja)).toContain('別の履歴');
  });

  it('an orphan HEAD (the empty tree) is not shown as a commit (§79)', () => {
    expect(worktreeNoticeTitle(stale('managed', { sha: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', relation: 'diverged' }), t)).toBe(
      "managed: /w\nThe worktree's HEAD (no commits yet) is on a different history from head (def5678). The diff stays at head; language servers read the worktree.",
    );
  });

  it('a session with no commits says so in ja, and gives no check-out advice (§79)', () => {
    const info = { ...stale('managed', { sha: 'abc1234ffff', relation: 'ahead' }), head_sha: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', head_unborn: true } as SessionInfo;
    expect(worktreeNoticeTitle(info, ja)).toContain('head（まだコミットなし）');
    expect(worktreeNoticeTitle({ ...info, worktree_mode: 'external', worktree_head: null } as SessionInfo, t)).toBe('external: /w');
    expect(jaTexts['develop.changes.noCommits']).toBe('まだコミットがありません');
  });

  it('behind and no worktree_head keep the old text: check-out advice for external only', () => {
    for (const head of [{ sha: 'abc1234ffff', relation: 'behind' as const }, null, undefined]) {
      expect(worktreeNoticeTitle(stale('external', head), t)).toBe(
        'external: /w\nserpiff does not update external worktrees — check out def5678 there yourself.',
      );
      expect(worktreeNoticeTitle(stale('managed', head), t)).toBe('managed: /w');
    }
  });
});

describe('worktreeSkippedNoticeTitle', () => {
  it('names the head and what to do for uncommitted changes', () => {
    expect(worktreeSkippedNoticeTitle('dirty', 'abc1234def5678', t)).toBe(
      'The worktree has uncommitted changes, so it was not moved to head (abc1234). Clean it up and Refresh.',
    );
  });

  it('explains a moved HEAD separately', () => {
    const text = worktreeSkippedNoticeTitle('head_moved', 'abc1234def5678', t);
    expect(text).toContain("The worktree's HEAD has moved");
    expect(text).toContain('head (abc1234)');
    expect(text).toContain('Refresh');
    expect(text).not.toContain('uncommitted');
  });
});

describe('lspWarningNoticeTitle for C# (Issue #281)', () => {
  const TAIL = 'Hover, peek, and Calls for C# files in that project may be empty or incomplete.';

  it('is the reason plus the C# consequence, with no Java hint', () => {
    const warning: LspLanguageWarning = {
      kind: 'import_failed',
      reason: "Couldn't load src/App/App.csproj: Project does not contain 'Compile' target.",
      java_version: null,
    };
    expect(lspWarningNoticeTitle('csharp', warning, t)).toBe(`${warning.reason} ${TAIL}`);
  });

  it('falls back to a plain sentence without a reason', () => {
    const warning: LspLanguageWarning = { kind: 'import_failed', reason: null, java_version: null };
    expect(lspWarningNoticeTitle('csharp', warning, t)).toBe(`The language server couldn't load a C# project. ${TAIL}`);
  });
});

describe('lspWarningNoticeTitle for Unity (Issue #715)', () => {
  const REST = "so hover, peek, and Calls can't show Unity types (MonoBehaviour and others) or packages. Types from this repository still work.";

  it('is the reason plus the Unity consequence', () => {
    const warning: LspLanguageWarning = { kind: 'unity_editor_missing', reason: "Unity 6000.0.9f1 isn't installed", java_version: null };
    expect(lspWarningNoticeTitle('csharp', warning, t)).toBe(`Unity 6000.0.9f1 isn't installed, ${REST}`);
  });

  it('falls back to a plain reason without one', () => {
    const warning: LspLanguageWarning = { kind: 'unity_editor_missing', reason: null, java_version: null };
    expect(lspWarningNoticeTitle('csharp', warning, t)).toBe(`Unity isn't installed, ${REST}`);
  });
});

describe('lspWarningNoticeTitle (Issue #316)', () => {
  const warn = (reason: string | null, java_version: string | null): LspLanguageWarning => ({
    kind: 'import_failed',
    reason,
    java_version,
  });
  const TAIL = 'Hover, peek, and Calls for Java files may be empty or incomplete.';

  it("explains generically when jdtls gave no reason", () => {
    expect(lspWarningNoticeTitle('java', warn(null, null), t)).toBe(
      `jdtls couldn't fully import this PR's Maven or Gradle build. ${TAIL}`,
    );
    expect(lspWarningNoticeTitle('java', warn('', null), t)).toBe(
      `jdtls couldn't fully import this PR's Maven or Gradle build. ${TAIL}`,
    );
    // A version without a reason is not worth a hint.
    expect(lspWarningNoticeTitle('java', warn(null, '27'), t)).toBe(
      `jdtls couldn't fully import this PR's Maven or Gradle build. ${TAIL}`,
    );
  });

  it('is the reason plus the consequence, with the --java-executable hint for Java 21 and up', () => {
    const reason = "Can't use Java 27 and Gradle 8.5 to import Gradle project app.";
    expect(lspWarningNoticeTitle('java', warn(reason, '21'), t)).toBe(
      `${reason} ${TAIL} To run jdtls on Java 21, add args = ["--java-executable", "<JDK 21>/bin/java"] under [lsp.servers.java] in config.toml.`,
    );
    expect(lspWarningNoticeTitle('java', warn(reason, '25'), t)).toContain('"<JDK 25>/bin/java"');
  });

  it.each([['17'], ['20'], [null], ['abc'], ['21.5'], ['']])('adds no hint for java_version %j', (v) => {
    expect(lspWarningNoticeTitle('java', warn('Import failed.', v), t)).toBe(`Import failed. ${TAIL}`);
  });

  it('does not talk about jdtls or Java for another language', () => {
    expect(lspWarningNoticeTitle('rust', warn(null, null), t)).toBe(
      'The language server reported a problem with this project. Hover, peek, and Calls for Rust files may be empty or incomplete.',
    );
    expect(lspWarningNoticeTitle('rust', warn('Oops.', '21'), t)).toBe(
      'Oops. Hover, peek, and Calls for Rust files may be empty or incomplete.',
    );
  });
});

describe('noticeTitle for the setup script notice (Issue #416, docs/design.md §39)', () => {
  const notice = { key: 'setupFailed', text: 'Setup script failed (exit 1)', tone: 'danger' } as const;
  const info = (reason: 'timeout' | 'interrupted' | 'spawn' | 'signal' | null) =>
    ({ setup: { status: 'failed', exit_code: reason === null ? 1 : null, reason, finished_at: null } }) as SessionInfo;

  it('says what happened and what may be missing', () => {
    expect(noticeTitle(notice, info(null), null, 'open', t)).toMatch(/^The script exited with an error\. What the script sets up may be missing/);
    expect(noticeTitle(notice, info('timeout'), null, 'open', t)).toMatch(/^The script ran for more than 10 minutes/);
    expect(noticeTitle(notice, info('interrupted'), null, 'open', t)).toMatch(/^serpiff stopped while the script was running/);
    expect(noticeTitle(notice, info('spawn'), null, 'open', t)).toMatch(/could not start \/bin\/sh/);
    expect(noticeTitle(notice, info('signal'), null, 'open', t)).toMatch(/killed by a signal/);
  });
});

describe('worktreeUnassignedNoticeTitle (docs/design.md §42)', () => {
  it('is the plain sentence without an error', () => {
    expect(worktreeUnassignedNoticeTitle(undefined, t)).toBe('This session has no worktree right now.');
    expect(worktreeUnassignedNoticeTitle('', t)).toBe('This session has no worktree right now.');
  });
  it('adds the last failed attempt, cut when it is long', () => {
    expect(worktreeUnassignedNoticeTitle('git clean failed', t)).toBe(
      'This session has no worktree right now. The last attempt failed: git clean failed',
    );
    const long = worktreeUnassignedNoticeTitle('x'.repeat(500), t);
    expect(long.endsWith('x'.repeat(200) + '…')).toBe(true);
    expect(long.length).toBeLessThan(300);
  });
  it('is the description of the No worktree notice', () => {
    const notice = { key: 'worktreeUnassigned', text: 'No worktree', tone: 'warn' } as const;
    const info = { worktree_error: 'disk full' } as SessionInfo;
    expect(noticeTitle(notice, info, null, 'open', t)).toContain('The last attempt failed: disk full');
  });
});
