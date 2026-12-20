// Pure mapping from a session's worktree/live-connection state to the
// (usually empty) list of "something needs attention" chips DiffView's
// header bar shows — kept here, not inline in DiffView.tsx, so the mapping
// itself is unit-testable without mounting the component.
//
// Deliberately quiet by design: a healthy session (`worktree_status: 'ok'`,
// `connectionStatus: 'open'`) renders nothing at all in the header bar,
// rather than an "OK"/green badge — there's nothing actionable to say, so
// nothing is said.

import type { SessionEventsStatus } from '../api/events';
import type {
  GithubSyncState,
  LspFailureCode,
  LspLanguageWarning,
  LspStatusResponse,
  PrCandidate,
  SetupInfo,
  SetupScriptRun,
  Sha,
  WorktreeHeadRelation,
  WorktreeStatus,
  WorktreeUpdateSkipped,
} from '../api/types';
import { translator } from '../i18n';
import type { T } from '../i18n';
import { langDisplayName } from './callsTree';
import { lspNoticeChipText } from './lspSetupNotice';
import type { LspSetupNoticeLanguage } from './lspSetupNotice';
import type { LspUpdateNoticeLanguage } from './lspUpdateNotice';
import { lspTrustChipText } from './lspTrustNotice';
import type { LspTrustNoticeLanguage } from './lspTrustNotice';
import { prPromoteChipText } from './prPromoteNotice';

/** `info` (Issue #1033): not a problem — a newer language server is available (`'lspUpdate'`). */
export type NoticeTone = 'warn' | 'danger' | 'info';

/** Every notice but `'lspFailed'` and `'lspWarning'` — one per `key` at most. */
export interface PlainNotice {
  /** Which notice this is — the base of its React key (`noticeId`) in the
   * "⚠ N" list popover (`components/DiffView/NoticesOverflowChip.tsx`), and
   * what `lib/headerNoticeTitles.ts`'s `noticeTitle` switches on to pick
   * the row's description — the session-specific text this pure function has no
   * access to (the worktree notice's mode/path; the connection notice's
   * exact sub-state; the GitHub notice's error text). This module only
   * decides *whether* a notice appears and what its text/tone are.
   * `'session'` (Issue #191) has a description (the session query's error)
   * but its row is its own, `SessionNoticeRow` in `NoticesOverflowChip.tsx`,
   * for the Retry button. `'lsp'` (Issue #130 stage 1) and `'lspTrust'`
   * (Issue #164 stage 2) are the two exceptions with no description: their row is a `<button>` that
   * opens its own popover (`components/DiffView/LspSetupNotice.tsx`/
   * `LspTrustNotice.tsx`) instead. `'prPromote'` (Issue #47) likewise has
   * no description: its row carries its own buttons
   * (`PrPromoteNotice.tsx`). `'setupFailed'` (Issue #416) has a description too, plus a `View log`
   * button of its own in the list (`NoticesOverflowChip.tsx`). */
  key:
    | 'worktree'
    | 'worktreeSkipped'
    | 'worktreeUnassigned'
    | 'connection'
    | 'github'
    | 'newCommits'
    | 'poll'
    | 'comments'
    | 'session'
    | 'lsp'
    | 'lspTrust'
    | 'prPromote'
    | 'setupFailed';
  text: string;
  tone: NoticeTone;
}

/** A language server that failed to start (`lsp/status`'s `failed`,
 * 2026-09-29, docs/design.md §7 "通知は常に ⚠ N にまとめる") — one per
 * language, always `danger`. `lang` is the `lsp/status` language id (the
 * `{lang}` of `POST /api/lsp/{lang}/retry` and of the row's Retry,
 * `POST /api/sessions/{id}/lsp/{lang}/retry`); `reason` is that language's own
 * `reason`, shown as the list row's description
 * (`lib/headerNoticeTitles.ts`'s `lspFailedNoticeTitle` — `noticeTitle`
 * never sees this kind; the list popover branches on it first). */
export interface LspFailedNotice {
  key: 'lspFailed';
  lang: string;
  reason: string | null;
  /** `lsp/status`'s `code` for this language, if it has one (Issue #883). */
  code: LspFailureCode | null;
  text: string;
  tone: 'danger';
}

/** A language server that is running but reported a problem that leaves its
 * answers incomplete (`lsp/status`'s `warning`, Issue #316, docs/design.md
 * §8 "Java" → "取り込みの失敗の知らせ"; C#: §8 「出ない理由を見せる」 and "Unity のプロジェクト" →
 * "知らせ方", Issue #715) — one per language, always `warn`,
 * no buttons. `lib/headerNoticeTitles.ts`'s `lspWarningNoticeTitle` is the
 * row's description (`noticeTitle` never sees this kind either). */
export interface LspWarningNotice {
  key: 'lspWarning';
  lang: string;
  warning: LspLanguageWarning;
  text: string;
  tone: 'warn';
}

/** A newer version of an installed language server (Issue #1033, docs/design.md §8 「入っている言語サーバーの
 * 更新」) — one per language, `info` (`danger` while its update failed, set by `DiffView.tsx`). The row has
 * `Later` and `Update…` of its own (`components/DiffView/LspUpdateNotice.tsx`). */
export interface LspUpdateNotice {
  key: 'lspUpdate';
  lang: string;
  text: string;
  tone: NoticeTone;
}

export type Notice = PlainNotice | LspFailedNotice | LspWarningNotice | LspUpdateNotice;

/** A language with a `warning`, as `headerNotices` needs it. */
export interface WarnedLspLanguage {
  id: string;
  warning: LspLanguageWarning;
}

/**
 * The languages that get a `'lspWarning'` notice: enabled (globally and on
 * their own), `ready`, and carrying a `warning` in `lsp/status`. Unlike
 * `'lspFailed'`, no `setup` exclusion (a running server is installed) and,
 * like it, not narrowed to languages among the session's changed files.
 * Sorted by id (`languages` is a `HashMap` on the server).
 */
export function warnedLspLanguages(lspStatus: LspStatusResponse | undefined): WarnedLspLanguage[] {
  if (!lspStatus?.enabled) return [];
  const out: WarnedLspLanguage[] = [];
  for (const [id, l] of Object.entries(lspStatus.languages)) {
    if (l.enabled && l.state === 'ready' && l.warning) out.push({ id, warning: l.warning });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** The list row's text for a language with a warning. */
export function lspWarningNoticeText(langId: string, kind: LspLanguageWarning['kind'], t: T): string {
  // Unity's editor is missing (Issue #715, docs/design.md §8 「Unity のプロジェクト」→「知らせ方」).
  if (kind === 'unity_editor_missing') return t('diff.notice.warningUnity');
  // C# loads a `.csproj` rather than importing a build (docs/design.md §8 「出ない理由を見せる」).
  return langId === 'csharp' ? t('diff.notice.warningCsharp') : t('diff.notice.warningProject', { name: langDisplayName(langId) });
}

/** A failed language, as `headerNotices` needs it: the `lsp/status` id, its
 * `reason` and its `code` (`null` when `lsp/status` has none). */
export interface FailedLspLanguage {
  id: string;
  reason: string | null;
  code: LspFailureCode | null;
}

/**
 * The languages that get a `'lspFailed'` notice: enabled (globally and on
 * their own) and `failed` in `lsp/status` — minus any language whose
 * server isn't installed at all (`setup`'s `missing`/`too_old`, whether or
 * not its install suggestion was dismissed with "Don't show for …"): that
 * failure's cause is already known (the install suggestion says so), and
 * Retry can't fix it. Also minus `rechecking` (Issue #290): the languages
 * that were missing/too_old when "Check again" started
 * (`store.ts`'s `recheckingLanguages`). Once its `setup` refetch says `ok`
 * the exclusion above no longer applies, but the `failed` in `lsp/status`
 * is still the stale one from before the install — the row would flash
 * until the retry and the `lsp/status` refetch land. Sorted by id
 * (`lsp/status`'s `languages` is a Rust `HashMap` on the server — its
 * order can vary response to response).
 */
export function failedLspLanguages(
  lspStatus: LspStatusResponse | undefined,
  setup: SetupInfo | undefined,
  rechecking: ReadonlySet<string> = new Set(),
): FailedLspLanguage[] {
  if (!lspStatus?.enabled) return [];
  return Object.entries(lspStatus.languages)
    .filter(([id, l]) => {
      if (!l.enabled || l.state !== 'failed' || rechecking.has(id)) return false;
      const installState = setup?.languages[id]?.state;
      return installState !== 'missing' && installState !== 'too_old';
    })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, l]) => ({ id, reason: l.reason, code: l.code ?? null }));
}

/**
 * The text of the `'setupFailed'` notice (docs/design.md §39「画面」): the exit code when there is one,
 * else what the run's `reason` says (`timeout`, `interrupted`, `spawn`, `signal`).
 */
export function setupFailedNoticeText(setup: Pick<SetupScriptRun, 'exit_code' | 'reason'>, t: T): string {
  switch (setup.reason) {
    case 'timeout':
      return t('diff.notice.setupTimedOut');
    case 'interrupted':
      return t('diff.notice.setupInterrupted');
    case 'spawn':
      return t('diff.notice.setupSpawn');
    case 'signal':
      return t('diff.notice.setupSignal');
    default:
      return setup.exit_code !== null ? t('diff.notice.setupFailedExit', { code: setup.exit_code }) : t('diff.notice.setupFailed');
  }
}

/** Unique per notice (a React key): `key`, plus the language for
 * `'lspFailed'`, `'lspWarning'` and `'lspUpdate'`, which can appear once per language. */
export function noticeId(notice: Notice): string {
  return notice.key === 'lspFailed' || notice.key === 'lspWarning' || notice.key === 'lspUpdate' ? `${notice.key}:${notice.lang}` : notice.key;
}

/** Whether `langId` failed to start for lack of a compilation database
 * (`lsp/status`'s `code` `cpp_no_compile_commands`, docs/design.md §8 "C++" →
 * "compile_commands.json が無いときの文言"): clangd is not started at all, and
 * the row says how to make one instead of "Language server failed". */
export function isCppNoCompileCommands(langId: string, code: LspFailureCode | null): boolean {
  return langId === 'cpp' && code === 'cpp_no_compile_commands';
}

/** Whether `langId` failed to start because Xcode isn't usable (`code`
 * `swift_xcode_required`, docs/design.md §8 "Swift" → "Xcode が使えないとき"):
 * the build and sourcekit-lsp are not started at all. */
export function isSwiftNeedsXcode(langId: string, code: LspFailureCode | null): boolean {
  return langId === 'swift' && code === 'swift_xcode_required';
}

/** Whether `langId` failed to start because its build has expired (`code`
 * `kotlin_lsp_expired`, docs/design.md §8 "Kotlin" → "期限切れの知らせ", Issue #1639). */
export function isKotlinLspExpired(langId: string, code: LspFailureCode | null): boolean {
  return langId === 'kotlin' && code === 'kotlin_lsp_expired';
}

/** The list row's text for a failed language server. */
export function lspFailedNoticeText(langId: string, code: LspFailureCode | null, t: T): string {
  if (isCppNoCompileCommands(langId, code)) return t('diff.notice.failedCpp');
  if (isSwiftNeedsXcode(langId, code)) return t('diff.notice.failedSwift');
  if (isKotlinLspExpired(langId, code)) return t('diff.notice.failedKotlinExpired');
  return t('diff.notice.failedLsp', { name: langDisplayName(langId) });
}

/** danger beats warn beats info (docs/design.md §7: "色はいちばん重い tone"): the tone of the "⚠ N" chip.
 * Reads `notice.tone`, which `DiffView.tsx` keeps current for `'lsp'` / `'lspTrust'` / `'lspUpdate'` (an
 * in-flight install, trust or update error), so the chip and every list row share one source of truth for
 * tone. Only `info` rows (a newer language server, Issue #1033) leave it in the info colour. */
export function heaviestNoticeTone(notices: readonly Notice[]): NoticeTone {
  if (notices.some((n) => n.tone === 'danger')) return 'danger';
  return notices.some((n) => n.tone === 'warn') ? 'warn' : 'info';
}

/** `notices` with every `danger` one first, then every `warn` one, then every `info` one, each
 * group in its original order (docs/design.md §7: エラーを先に). A stable
 * partition rather than `sort`, so the order within a tone never depends on
 * the engine. Applied by `DiffView.tsx` AFTER its own tone overrides (an
 * install/trust error turns `'lsp'`/`'lspTrust'` into `danger`). */
export function sortNoticesBySeverity(notices: readonly Notice[]): Notice[] {
  return [
    ...notices.filter((n) => n.tone === 'danger'),
    ...notices.filter((n) => n.tone === 'warn'),
    ...notices.filter((n) => n.tone === 'info'),
  ];
}

/** The "⚠ N" chip's `aria-label`/`title` and the list popover's heading,
 * as a breakdown rather than a total (a total next to the error count read
 * ambiguously in `1 notice, 1 error`): `1 errors` / `2 warnings` /
 * `1 errors, 2 warnings, 1 updates, 1 notes` — errors first, same as the list itself; a
 * side with zero is left out. The `info` rows are part of N: a newer language server
 * (`lspUpdate`, Issue #1033) is counted as `updates`, any other one (`Worktree ahead`,
 * Issue #1192) as `notes`. Always the plural, even for 1 (docs/design.md
 * §7 "件数の文言"). `No notices` for an empty list (the footer's
 * chip is always drawn, grey at 0, §38). */
export function noticesLabel(notices: readonly Notice[], t: T): string {
  const errors = notices.filter((n) => n.tone === 'danger').length;
  const infos = notices.filter((n) => n.tone === 'info').length;
  const updates = notices.filter((n) => n.tone === 'info' && n.key === 'lspUpdate').length;
  const notes = infos - updates;
  const warnings = notices.length - errors - infos;
  const parts: string[] = [];
  if (errors > 0) parts.push(t('diff.notice.errors', { n: errors }));
  if (warnings > 0) parts.push(t('diff.annotation.warning', { n: warnings }));
  if (updates > 0) parts.push(t('diff.notice.updates', { n: updates }));
  if (notes > 0) parts.push(t('diff.notice.notes', { n: notes }));
  return parts.length > 0 ? parts.join(t('common.listSeparator')) : t('diff.notice.none');
}

/** What `headerNotices` needs to know about a session's GitHub Viewed-sync
 * status (docs/design.md §16 "GitHub 連携") to decide its notice —
 * `SessionInfo.github_sync`'s `state`/`error`/`enabled` plus `longPending`,
 * a caller-computed flag (DiffView.tsx's own timer, mirroring
 * `CONNECTING_GRACE_MS`) for "has `state` been non-`clean` for at least
 * `SYNC_GRACE_MS`" — this pure function has no notion of elapsed time, same
 * as `connectionStatus`'s own grace period below. */
export interface GithubSyncNotice {
  state: GithubSyncState;
  error: string | null;
  enabled: boolean;
  longPending: boolean;
}

/**
 * `uiLang`: the screen's language (`'en'` / `'ja'`); every notice's `text` is worded in it.
 *
 * `worktreeStatus`: `'ok'` produces nothing; `'stale'` and `'missing'` each
 * produce one chip (amber and danger-toned respectively); `'unassigned'` (§42) a warn `No worktree`
 * one; `'preparing'` none.
 *
 * `connectionStatus`: `'open'` (connected) and `'idle'` (no session to
 * connect to at all — see `useSessionEvents`; in practice `DiffView` never
 * actually sees this, since it's always given a real session id) both
 * produce nothing. `'connecting'`, `'error'`, and `'closed'` all produce
 * the same "Live updates off" chip — callers that want to avoid flashing
 * this during a connection's ordinary brief startup should debounce
 * `'connecting'` themselves before calling this (see `DiffView.tsx`'s
 * `CONNECTING_GRACE_MS`) rather than this function guessing at timing it
 * has no way to observe.
 *
 * `remoteHead` (docs/design.md §16 "行コメント"): non-`null` means the
 * poller is holding this `pull_request` session's head back because a
 * pending line comment exists — produces the warn "New commits" chip, and
 * in that case SUPPRESSES the `github` "GitHub sync waiting" chip below
 * (both would otherwise fire together — a held session's `headRefOid`
 * doesn't match its stored `head_sha` either, which is exactly what the
 * syncer's own wait condition is — but "New commits" already says why, so
 * showing "GitHub sync waiting" too would just be the same fact twice with
 * a less useful explanation). The `github` "GitHub sync failed" chip (an
 * actual error, not a wait) is NOT suppressed — a stuck error is worth
 * flagging regardless of why the head hasn't caught up.
 *
 * `githubSync` (docs/design.md §16 "GitHub 連携"): `enabled` false produces
 * nothing. A non-null `error` always produces the danger "GitHub sync
 * failed" chip, regardless of `state`/`longPending` (a stuck error is worth
 * flagging the moment it happens, unlike the plain "still catching up" case
 * below). Otherwise, `state !== 'clean' && longPending` produces the warn
 * "GitHub sync waiting" chip — `longPending` is the caller's own grace
 * period (see `GithubSyncNotice`'s doc), mirroring `connectionStatus`'s
 * `CONNECTING_GRACE_MS` debounce above — unless `remoteHead` already
 * explains the wait, per above.
 *
 * `commentsError` (M4 段階 3b, docs/design.md §16 "スレッド"): non-`null`
 * (the `GET threads` query's own error message, from `DiffView.tsx`'s
 * `useThreads`) produces a danger "Comments unavailable" chip — the app
 * can't say where the "+" would even go, nor show any existing thread's
 * position, without having read the current threads, so `DiffView`/
 * `SplitDiff` also hide the "+" entirely while this is set (see
 * `SplitDiff.tsx`'s own `commentsAllowed`).
 *
 * `lspMissingLanguages` (Issue #130 stage 1, docs/design.md §8's "Language
 * Server が無いときの提案"): non-empty produces exactly ONE warn `'lsp'`
 * chip regardless of how many languages are in it —
 * `lib/lspSetupNotice.ts`'s `missingLspLanguages` is what actually decides
 * WHICH languages qualify (state, `lsp/status` enabled, a changed file of
 * that language, not dismissed); this function only turns that list into a
 * chip. `lspNoticeChipText` (same module) picks the wording.
 *
 * `lspFailedLanguages` (2026-09-29, docs/design.md §7): one danger
 * `'lspFailed'` notice PER language, after every other notice — the caller
 * (`DiffView.tsx`) passes only languages that are enabled (globally and on
 * their own) and `failed` in `lsp/status`.
 *
 * `lspWarnedLanguages` (Issue #316): one warn `'lspWarning'` notice PER
 * language, right after `'lspTrust'` and before `'lspFailed'` — the caller
 * passes `warnedLspLanguages`'s result.
 *
 * `worktreeUpdateSkipped` (Issue #415, docs/design.md §27 "managed の worktree
 * の更新"): non-`null` means serpiff left a managed worktree where it was
 * (uncommitted changes, or a HEAD moved in the terminal), which is also what
 * makes `worktreeStatus` `'stale'`. The warn `'worktreeSkipped'` notice
 * REPLACES the plain "Worktree behind" one then — the same fact twice, and
 * the replacement says why and what to do. A `'missing'` worktree keeps its
 * own danger notice, and `'ok'` (the worktree already matches head) shows
 * neither.
 *
 * `lspUntrustedLanguages` (Issue #164 stage 2, docs/design.md §8's "web:
 * 信頼のチップとポップオーバー"): same shape as `lspMissingLanguages` just
 * above — `lib/lspTrustNotice.ts`'s `untrustedLspLanguages` decides which
 * languages qualify (state `'untrusted'`, enabled, a changed file, not
 * kept off for this session); this only turns that into ONE warn
 * `'lspTrust'` chip. The install suggestion wins over the trust chip only
 * for the SAME language (Issue #246 stage 3 review "m1"): a language whose
 * server is missing/too_old never reaches `lspUntrustedLanguages` in the
 * first place (`untrustedLspLanguages`'s own `setup` gate, Issue #164
 * review "c4"), so there is nothing to coordinate here — when the two
 * lists name DIFFERENT languages (sourcekit-lsp missing while Rust is
 * untrusted), both notices appear (two rows under "⚠ N"). At most two LSP
 * notices: one install suggestion + one trust notice.
 *
 * `sessionError` (Issue #191, docs/design.md §7「セッション情報の取得の失敗」):
 * non-`null` (the session query's own error message while it still has data —
 * `isError && data !== undefined`; with no data `DiffView` shows
 * `SessionUnavailable` instead and never reaches this) produces a danger
 * `'session'` notice. The row's description is that message and its Retry
 * refetches the session.
 *
 * `pollError` (Issue #48, docs/design.md §1「巡回の失敗の通知」):
 * `SessionInfo.poll_error`. A non-empty one produces a warn `'poll'` notice
 * right after `newCommits` (not a toast, and no Refresh attention: it is
 * warn). The row's description is that text (`noticeTitle`).
 *
 * `setup` (Issue #416, docs/design.md §39「画面」): `SessionInfo.setup`. A `failed` run produces a
 * danger `'setupFailed'` notice (`setupFailedNoticeText`) right after the session one; `canceled`,
 * `running` and `succeeded` produce none.
 *
 * `worktreeHeadRelation` (Issue #1192, docs/design.md §1): `SessionInfo.worktree_head?.relation` — for a
 * `'stale'` worktree, `'ahead'` is an info `Worktree ahead`, `'diverged'` a warn `Worktree differs from head`,
 * `'behind'` / `null` the warn `Worktree behind`. The skipped notice still replaces all three.
 *
 * `lspUpdateLanguages` (Issue #1033, docs/design.md §8 「入っている言語サーバーの更新」):
 * one `info` `'lspUpdate'` notice PER language, last of all —
 * `lib/lspUpdateNotice.ts`'s `lspUpdateNoticeLanguages` decides which.
 *
 * `prCandidate` (Issue #47, docs/design.md §1「ブランチセッションの PR への
 * 昇格」): non-`null` (`SessionInfo.pr_candidate` — the server already
 * leaves it `null` for a PR session, no PR, or a dismissed number) produces
 * ONE warn `'prPromote'` notice, right after the session one (comments → session →
 * prPromote).
 */
export function headerNotices(
  uiLang: string,
  worktreeStatus: WorktreeStatus,
  connectionStatus: SessionEventsStatus,
  githubSync: GithubSyncNotice,
  remoteHead: Sha | null,
  commentsError: string | null = null,
  lspMissingLanguages: readonly LspSetupNoticeLanguage[] = [],
  lspUntrustedLanguages: readonly LspTrustNoticeLanguage[] = [],
  lspFailedLanguages: readonly FailedLspLanguage[] = [],
  worktreeUpdateSkipped: WorktreeUpdateSkipped | null = null,
  prCandidate: PrCandidate | null = null,
  sessionError: string | null = null,
  pollError: string | null = null,
  lspWarnedLanguages: readonly WarnedLspLanguage[] = [],
  setup: SetupScriptRun | null = null,
  lspUpdateLanguages: readonly LspUpdateNoticeLanguage[] = [],
  worktreeHeadRelation: WorktreeHeadRelation | null = null,
): Notice[] {
  const t = translator(uiLang);
  const notices: Notice[] = [];

  if (worktreeStatus === 'stale' && worktreeUpdateSkipped !== null) {
    notices.push({ key: 'worktreeSkipped', text: t('diff.notice.worktreeNotUpdated'), tone: 'warn' });
  } else if (worktreeStatus === 'stale' && worktreeHeadRelation === 'ahead') {
    // Ordinary work (committed, not pushed yet): not a warning (docs/design.md §1, Issue #1192).
    notices.push({ key: 'worktree', text: t('diff.notice.worktreeAhead'), tone: 'info' });
  } else if (worktreeStatus === 'stale' && worktreeHeadRelation === 'diverged') {
    notices.push({ key: 'worktree', text: t('diff.notice.worktreeDiverged'), tone: 'warn' });
  } else if (worktreeStatus === 'stale') {
    // `behind`, or `null` (an older server that does not say).
    notices.push({ key: 'worktree', text: t('diff.notice.worktreeBehind'), tone: 'warn' });
  } else if (worktreeStatus === 'missing') {
    notices.push({ key: 'worktree', text: t('diff.notice.worktreeMissing'), tone: 'danger' });
  } else if (worktreeStatus === 'unassigned') {
    // Also over remote access (§96): opening the session (`?open=1`, which the outward server honours) starts the assignment, and when the slot
    // is lost while it is open (the Mac took it, or the assignment failed), the Prepare worktree button (`GET ?open=1` again) takes it back.
    // docs/design.md §42: the session lost its slot (or its assignment failed). Not `missing`: the row
    // has a `Prepare worktree` button. `preparing` has no notice; the footer says `Preparing worktree…`.
    notices.push({ key: 'worktreeUnassigned', text: t('lsp.reason.noWorktree'), tone: 'warn' });
  }

  if (connectionStatus !== 'open' && connectionStatus !== 'idle') {
    notices.push({ key: 'connection', text: t('diff.notice.liveOff'), tone: 'warn' });
  }

  if (remoteHead !== null) {
    notices.push({ key: 'newCommits', text: t('diff.notice.newCommits'), tone: 'warn' });
  }

  if (pollError !== null && pollError !== '') {
    notices.push({ key: 'poll', text: t('diff.notice.pollFailed'), tone: 'warn' });
  }

  if (githubSync.enabled) {
    if (githubSync.error !== null) {
      notices.push({ key: 'github', text: t('diff.notice.githubSyncFailed'), tone: 'danger' });
    } else if (githubSync.state !== 'clean' && githubSync.longPending && remoteHead === null) {
      notices.push({ key: 'github', text: t('diff.notice.githubSyncWaiting'), tone: 'warn' });
    }
  }

  if (commentsError !== null) {
    notices.push({ key: 'comments', text: t('diff.notice.commentsUnavailable'), tone: 'danger' });
  }

  if (sessionError !== null) {
    notices.push({ key: 'session', text: t('diff.notice.sessionOutOfDate'), tone: 'danger' });
  }

  // docs/design.md §39: a failed run only; `canceled` was the reader's own doing, a run in progress is
  // the footer's `Running setup script…`.
  if (setup !== null && setup.status === 'failed') {
    notices.push({ key: 'setupFailed', text: setupFailedNoticeText(setup, t), tone: 'danger' });
  }

  if (prCandidate !== null) {
    notices.push({ key: 'prPromote', text: prPromoteChipText(prCandidate, t), tone: 'warn' });
  }

  if (lspMissingLanguages.length > 0) {
    notices.push({ key: 'lsp', text: lspNoticeChipText(lspMissingLanguages, t), tone: 'warn' });
  }
  if (lspUntrustedLanguages.length > 0) {
    notices.push({ key: 'lspTrust', text: lspTrustChipText(lspUntrustedLanguages, uiLang), tone: 'warn' });
  }
  for (const lang of lspWarnedLanguages) {
    notices.push({
      key: 'lspWarning',
      lang: lang.id,
      warning: lang.warning,
      text: lspWarningNoticeText(lang.id, lang.warning.kind, t),
      tone: 'warn',
    });
  }
  for (const lang of lspFailedLanguages) {
    notices.push({
      key: 'lspFailed',
      lang: lang.id,
      reason: lang.reason,
      code: lang.code,
      text: lspFailedNoticeText(lang.id, lang.code, t),
      tone: 'danger',
    });
  }
  // Issue #1033: last, the one notice that is not a problem.
  for (const lang of lspUpdateLanguages) {
    notices.push({
      key: 'lspUpdate',
      lang: lang.id,
      text: t('diff.notice.updateAvailable', { server: lang.server, version: lang.latest }),
      tone: 'info',
    });
  }

  return notices;
}
