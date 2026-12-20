// The description strings behind the header's plain notices
// (`headerNotices.ts`'s `Notice`, everything but `'lsp'`/`'lspTrust'`,
// whose rows open their own richer popovers instead — see `Notice.key`'s
// own doc). Pulled out of `HeaderBar.tsx` (Issue #160 stage 2); since
// Issue #262 the only reader is `NoticesOverflowChip.tsx`'s list popover,
// which shows each one under its notice's text (plus `HeaderBar.tsx`'s
// Refresh button, for `NEW_COMMITS_NOTICE_TITLE`).

import type { SessionEventsStatus } from '../api/events';
import type { LspFailureCode, LspLanguageWarning, SessionInfo, WorktreeUpdateSkipped } from '../api/types';
import type { T } from '../i18n';
import { langDisplayName } from './callsTree';
import type { PlainNotice } from './headerNotices';
import { isCppNoCompileCommands, isKotlinLspExpired, isSwiftNeedsXcode } from './headerNotices';
import { isMac } from './platform';

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** The empty tree's SHA: what a HEAD with no commits is recorded as (docs/design.md §79). */
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** A worktree HEAD's short SHA, or the plain words for a HEAD with no commits (never the empty tree's SHA as if it were a commit). */
function shownSha(sha: string, t: T): string {
  return sha === EMPTY_TREE_SHA ? t('diff.notice.title.worktreeNoCommits') : shortSha(sha);
}

/** The longest `worktree_error` shown whole; a longer one is cut (the rest is in the server log). */
const WORKTREE_ERROR_MAX_CHARS = 200;

/** Description of the `No worktree` notice (docs/design.md §42); its row has a `Prepare worktree`
 * button. With `worktree_error` (the last failed assignment) it says so. */
export function worktreeUnassignedNoticeTitle(error: string | undefined, t: T): string {
  if (error === undefined || error === '') return t('diff.notice.title.worktreeUnassigned');
  const shown = error.length > WORKTREE_ERROR_MAX_CHARS ? `${error.slice(0, WORKTREE_ERROR_MAX_CHARS)}…` : error;
  return t('diff.notice.title.worktreeUnassignedFailed', { error: shown });
}

/**
 * Description for the worktree notice. Always names the mode and path; for
 * an external worktree that has fallen behind, also says that serpiff
 * won't update it (docs/design.md §1, "worktree": external worktrees are
 * read-only to serpiff) so the user knows the fix is theirs to make. When
 * `worktree_head` says the HEAD is ahead of head or diverged (Issue #1192,
 * docs/design.md §1), the description is different and does not tell the user
 * to check out head — that would leave unpushed commits behind.
 */
export function worktreeNoticeTitle(info: SessionInfo, t: T): string {
  const base = `${info.worktree_mode}: ${info.worktree_path}`;
  if (info.worktree_status === 'stale' && info.worktree_head != null && info.worktree_head.relation !== 'behind') {
    // Issue #1192: HEAD is ahead of / off head, so no "check out head" (it would leave unpushed commits behind).
    const key = info.worktree_head.relation === 'ahead' ? 'diff.notice.title.worktreeAhead' : 'diff.notice.title.worktreeDiverged';
    return `${base}\n${t(key, { wt: shownSha(info.worktree_head.sha, t), head: info.head_unborn ? t('diff.notice.title.worktreeNoCommits') : shortSha(info.head_sha) })}`;
  }
  if (info.worktree_mode === 'external' && info.worktree_status === 'stale') {
    if (info.head_unborn) return base;
    return `${base}\n${t('diff.notice.title.externalStale', { sha: shortSha(info.head_sha) })}`;
  }
  return base;
}

/**
 * Description for the "Worktree not updated" notice (Issue #415, docs/design.md
 * §27 "managed の worktree の更新"): why serpiff left the managed worktree
 * where it is, and what to do — there is no "discard and update" button, the
 * cleaning up is the reader's, in the terminal. `skipped` is
 * `SessionInfo.worktree_update_skipped`; `headSha` the head it was not moved
 * to.
 */
export function worktreeSkippedNoticeTitle(skipped: WorktreeUpdateSkipped, headSha: string, t: T): string {
  const sha = shortSha(headSha);
  return skipped === 'dirty' ? t('diff.notice.title.skippedDirty', { sha }) : t('diff.notice.title.skippedMoved', { sha });
}

/** Description for the GitHub-sync notice (docs/design.md §16 "GitHub
 * 連携"): the error text verbatim when there is one, else the fixed
 * "still catching up with a new head" explanation — the only other reason
 * `headerNotices` shows this notice. */
export function githubSyncNoticeTitle(info: SessionInfo, t: T): string {
  if (info.github_sync.error !== null) {
    return info.github_sync.error;
  }
  return t('diff.notice.title.githubSyncWaiting');
}

/** Description for the `newCommits` notice and the Refresh button's tooltip while
 * held (docs/design.md §16 "行コメント"): fixed text, no session-specific
 * detail to fill in (unlike `worktreeNoticeTitle`/`githubSyncNoticeTitle`
 * above). */
export function newCommitsNoticeTitle(t: T): string {
  return t('diff.notice.title.newCommits');
}

/** The live-updates line's text. Despite the `title` in the keys, it shows as the notice row's visible
 * description (`NoticesOverflowChip`), not as a `title` attribute, so "connecting…" keeps its "…". */
export function connectionTitle(status: SessionEventsStatus, t: T): string {
  switch (status) {
    case 'open':
      return t('diff.notice.title.connected');
    case 'connecting':
      return t('diff.notice.title.connecting');
    case 'error':
      return t('diff.notice.title.connectionError');
    case 'closed':
      return t('diff.notice.title.connectionClosed');
    case 'idle':
      return t('diff.notice.title.idle');
  }
}

/** The commands the C++ "needs compile_commands.json" row offers to copy
 * (docs/design.md §8 "C++" → "compile_commands.json が無いときの文言").
 * serpiff runs none of them: every one runs the project's own code. */
export const CPP_COMPILE_COMMANDS_EXAMPLES: readonly string[] = [
  'cmake -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
  'meson setup build',
  'bear -- make',
];

/** The commands the Swift "needs Xcode" row offers to copy (docs/design.md §8
 * "Swift" → "Xcode が使えないとき"). serpiff runs neither; the buttons only copy. */
export const SWIFT_XCODE_SETUP_COMMANDS: readonly string[] = [
  'sudo xcode-select -s /Applications/Xcode.app/Contents/Developer',
  'sudo xcodebuild -runFirstLaunch',
];

/** The command the Kotlin "has expired" row (macOS) and the Setup screen's `Expired` row offer to copy
 * (docs/design.md §8 "Kotlin" → "期限切れの知らせ"): update the Homebrew cask, then lift the quarantine
 * as in "Setup とインストール". serpiff runs nothing; the button only copies. */
export const KOTLIN_LSP_UPDATE_COMMANDS: readonly string[] = [
  'brew upgrade --cask kotlin-lsp && xattr -dr com.apple.quarantine "$(brew --prefix)/Caskroom/kotlin-lsp"',
];

/** Where a new kotlin-lsp build is downloaded (docs/design.md §8 "Kotlin" → "期限切れの知らせ"). */
export const KOTLIN_LSP_RELEASES_URL = 'https://github.com/Kotlin/kotlin-lsp/releases';

/** The commands a failed language server's row offers to copy; `null` for a
 * row with none (every failure but C++ without a compilation database,
 * Swift without Xcode, and an expired kotlin-lsp on macOS). */
export function lspFailedNoticeCommands(langId: string, code: LspFailureCode | null): readonly string[] | null {
  if (isCppNoCompileCommands(langId, code)) return CPP_COMPILE_COMMANDS_EXAMPLES;
  if (isSwiftNeedsXcode(langId, code)) return SWIFT_XCODE_SETUP_COMMANDS;
  if (isKotlinLspExpired(langId, code) && isMac) return KOTLIN_LSP_UPDATE_COMMANDS;
  return null;
}

/** Description for a failed language server's row: `lsp/status`'s own
 * `reason`, or a short stand-in when it didn't give one. C++ without a
 * compilation database and Swift without Xcode (`code` set, as for
 * {@link lspFailedNoticeCommands}) get an explanation instead of the
 * `reason` (the row lists the commands under it). */
export function lspFailedNoticeTitle(reason: string | null, langId: string | null, code: LspFailureCode | null, t: T): string {
  if (langId !== null && isCppNoCompileCommands(langId, code)) return t('diff.notice.title.cppCompileDb');
  if (langId !== null && isSwiftNeedsXcode(langId, code)) return t('diff.notice.title.swiftXcode');
  if (langId !== null && isKotlinLspExpired(langId, code)) {
    return t(isMac ? 'diff.notice.title.kotlinExpired' : 'diff.notice.title.kotlinExpiredOther');
  }
  return reason ?? t('diff.notice.title.noReason');
}

/** Description for a language-with-a-warning row (Issue #316, docs/design.md
 * §8 "Java" → "取り込みの失敗の知らせ"). Java and C# carry a warning today; the
 * jdtls/Maven/Gradle wording and the `--java-executable` hint are Java's, C# has its own sentence
 * (§8 「出ない理由を見せる」), and any other language gets a neutral one. C#'s `unity_editor_missing`
 * (Issue #715, §8 "C#" → "Unity のプロジェクト" → "知らせ方") is told apart by `kind`, before C#'s own wording. */
export function lspWarningNoticeTitle(langId: string, warning: LspLanguageWarning, t: T): string {
  if (warning.kind === 'unity_editor_missing') {
    // `reason` is `Unity <version> isn't installed` (docs/design.md §8 「Unity のプロジェクト」→「知らせ方」).
    return t('diff.notice.title.warningUnity', { reason: warning.reason || t('diff.notice.title.warningUnityNoReason') });
  }
  const name = langDisplayName(langId);
  const tail = t('diff.notice.title.warningTail', { name });
  if (langId === 'csharp') {
    // `reason` is `Couldn't load <path>: …` (docs/design.md §8 「出ない理由を見せる」).
    const csharpTail = t('diff.notice.title.warningTailCsharp');
    return warning.reason
      ? t('diff.notice.title.warningWithReason', { reason: warning.reason, tail: csharpTail })
      : t('diff.notice.title.warningCsharpNone', { tail: csharpTail });
  }
  if (langId !== 'java') {
    return warning.reason
      ? t('diff.notice.title.warningWithReason', { reason: warning.reason, tail })
      : t('diff.notice.title.warningProblem', { tail });
  }
  if (!warning.reason) {
    return t('diff.notice.title.warningJavaNone', { tail });
  }
  const v = warning.java_version;
  // `java_version` is jdtls's `highestJavaVersion`; below 21 jdtls itself
  // could not run, so there is nothing to suggest.
  const n = v !== null && /^\d+$/.test(v) ? Number(v) : NaN;
  const withReason = t('diff.notice.title.warningWithReason', { reason: warning.reason, tail });
  return n >= 21 ? t('diff.notice.title.warningWithHint', { text: withReason, hint: t('diff.notice.title.warningJavaHint', { n }) }) : withReason;
}

/** Description for the `'setupFailed'` notice (docs/design.md §39): what happened, and that what the
 * script sets up may be missing. `Run again` and the log are in the dialog `View log` opens. */
export function setupFailedNoticeTitle(setup: SessionInfo['setup'], t: T): string {
  const consequence = t('diff.notice.title.setupConsequence');
  switch (setup?.reason) {
    case 'timeout':
      return t('diff.notice.title.setupTimeout', { consequence });
    case 'interrupted':
      return t('diff.notice.title.setupInterrupted', { consequence });
    case 'spawn':
      return t('diff.notice.title.setupSpawn', { consequence });
    case 'signal':
      return t('diff.notice.title.setupSignal', { consequence });
    default:
      return t('diff.notice.title.setupError', { consequence });
  }
}

/** Dispatches a `PlainNotice` to its own description string above, for
 * `NoticesOverflowChip.tsx`'s list popover rows. `'lspFailed'` and
 * `'lspWarning'` are not `PlainNotice`s by type: their rows use
 * `lspFailedNoticeTitle` (in its own Retry row) and `lspWarningNoticeTitle`.
 * Never actually called for `'lsp'`/`'lspTrust'`/`'prPromote'` either: the
 * caller branches on `notice.key` first (they have their own rows with a
 * button or a popover), so `'connection'` is the only real match for the
 * `default` arm. */
export function noticeTitle(
  notice: PlainNotice,
  info: SessionInfo,
  commentsErrorMessage: string | null,
  connectionStatus: SessionEventsStatus,
  t: T,
  sessionErrorMessage: string | null = null,
): string {
  switch (notice.key) {
    case 'worktree':
      return worktreeNoticeTitle(info, t);
    case 'worktreeUnassigned':
      return worktreeUnassignedNoticeTitle(info.worktree_error, t);
    case 'worktreeSkipped':
      // Always set while this notice shows (it is only built from a
      // non-null `worktree_update_skipped`); the fallback is for a refetch
      // landing between the notice list and this row.
      return worktreeSkippedNoticeTitle(info.worktree_update_skipped ?? 'dirty', info.head_sha, t);
    case 'github':
      return githubSyncNoticeTitle(info, t);
    case 'newCommits':
      return newCommitsNoticeTitle(t);
    case 'poll':
      // docs/design.md §1 "巡回の失敗の通知": the failure text, then what
      // serpiff does about it. Only built from a non-empty `poll_error`.
      return info.poll_error
        ? `${info.poll_error}\n${t('diff.notice.title.pollRetry')}`
        : t('diff.notice.title.pollRetry');
    case 'comments':
      return commentsErrorMessage ?? t('diff.notice.title.commentsFailed');
    case 'setupFailed':
      return setupFailedNoticeTitle(info.setup, t);
    case 'session':
      // The row itself is `SessionNoticeRow` (it carries a Retry button); this
      // is its description.
      return sessionErrorMessage ?? t('diff.notice.title.sessionFailed');
    default:
      return connectionTitle(connectionStatus, t);
  }
}
