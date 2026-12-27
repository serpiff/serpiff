// TanStack Query hooks over the `/api/*` REST API.

import type { MutationFilters } from '@tanstack/react-query';
import { keepPreviousData, mutationOptions, queryOptions, useInfiniteQuery, useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Query, QueryClient, UseQueryOptions } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import {
  ApiError,
  SETUP_HEADER,
  STORYBOOK_HEADER,
  TRUST_HEADER,
  acceptAllSuggestions,
  deleteQuestionThread,
  deleteSuggestions,
  denyAllSuggestions,
  acceptSuggestion,
  addComment,
  addReply,
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  apiPut,
  addAssignees,
  addLabels,
  cancelQuestionTurn,
  cancelSuggestionRun,
  deleteComment,
  deleteThreadComment,
  getCheckAnnotations,
  getCheckLog,
  getCheckRunDetail,
  getChecks,
  getConversation,
  getDetails,
  getDetailsCandidates,
  getDetailsProjects,
  getStack,
  addToProjects,
  removeFromProjects,
  setProjectStatus,
  getReviewerCandidates,
  getReviewers,
  getQuestions,
  getSuggestions,
  getThreads,
  postConversationComment,
  postQuestion,
  postQuestionTurn,
  postSuggestionRun,
  postReviewRequestsSeen,
  putReviewRequestDismissed,
  putSuggestionState,
  removeAssignees,
  removeLabels,
  removeReviewRequests,
  requestReviewers,
  rerunChecks,
  setLock,
  setMilestone,
  setSubscription,
  setThreadResolved,
  type RerunChecksBody,
  updateComment,
  deleteConversationComment,
  updateConversationComment,
  updateConversationReview,
  updateThreadComment,
} from './client';
import { can } from '../lib/capabilities';
import { orderBody, withPositions } from '../lib/developOrder';
import type { DevelopOrderChange } from '../lib/developOrder';
import { useCan } from '../lib/useCan';
import { isRemoteMode } from '../lib/remoteAccess';
import { fillRemoteRepo } from '../lib/remoteRepos';
import type { RemoteRepoRecord } from '../lib/remoteRepos';
import { applyFolds, foldResetsOnLayoutSwitch, layoutFoldTarget, pendingFoldTarget } from '../lib/diffLayoutSwitch';
import { annotationsSignature, checksRefetchInterval, isPollStopError } from '../lib/checks';
import { botDraftKey, clearDraft, standaloneDraftKey } from '../lib/chatDrafts';
import { folderKeptText, isBotGone } from '../lib/bots';
import { isStandaloneGone, standaloneKeptText } from '../lib/standaloneChats';
import { forgetDetailsWrites } from '../lib/detailsWrites';
import { commentPollInterval, shouldWriteThreadsPoll } from '../lib/commentPolling';
import { diffScopeOf, isSnapshotScope, scopeKeyPrefix, scopeRoute, snapshotFoldKey, useDiffSource } from '../lib/diffSource';
import { cardTabKey, SessionNotLoadedError } from '../lib/questions';
import { keepMergeCommit } from '../lib/mergeDialog';
import { readsCalls } from '../lib/callMarks';
import { lspLanguageForPath } from '../lib/langByExtension';
import { errorPreparing, isLspNotReadyError, isPreparingError } from '../lib/lspStartingText';
import type { DiffScope, DiffSource, Snapshot } from '../lib/diffSource';
import type { LspTargetKind } from '../lib/peekOutcome';
import { encodePathSegments } from '../lib/paths';
import { reviewRequestKey, seenItemsFor, withReviewRequestDismissed, withReviewRequestFlags, withReviewRequestsSeen } from '../lib/reviewRequests';
import { collapseMermaidRows } from '../lib/renderedComments';
import { storybookIsInProgress } from '../lib/storybook';
import { currentT } from '../i18n';
import type { CreatingDevelop } from '../lib/develop';
import { developCreateFailureReason, isDevelopSessionIn } from '../lib/developErrors';
import { developNoteText } from '../lib/developNotes';
import { mergeReadDiffersFromRow } from '../lib/develop';
import { pullRequestSessionState } from '../lib/prActions';
import { useDevelopScope } from '../lib/developScope';
import { removeSessionNotes } from '../lib/worktreeNotesStore';
import { closeSession, findCommentDraft, reviewViewSessionId, useAppStore } from '../store';
import type { CommentDraft, CommentDraftMode } from '../store';
import { failureMessage } from '../lib/failureText';
import type {
  About,
  QuestionsResponse,
  AddCommentBody,
  DiffSide,
  AddConversationCommentBody,
  ConversationInfo,
  ConversationItem,
  AllDiffsResponse,
  BranchPr,
  BranchPrResponse,
  BranchPullResponse,
  CommitList,
  CreateRepoBody,
  CreateSessionBody,
  DeclEntry,
  DeclStateResponse,
  DeleteSessionResponse,
  DevelopRequest,
  DevelopMovePlan,
  DevelopResponse,
  DevelopTarget,
  ClaudeUsage,
  Features,
  KeepAwake,
  DevelopRemovalCheck,
  BotCreated,
  StandaloneChat,
  StandaloneDeleted,
  BotDeleted,
  BotRecord,
  BotGithub,
  BotGithubBody,
  BotLookAround,
  BotLookAroundBody,
  BotMemory,
  DismissedSuggestion,
  BotMemoryRestored,
  BotMemoryTidy,
  BotMemoryVersion,
  BotSchedule,
  ScheduleBody,
  ScheduleRun,
  DevelopStatusEntry,
  DeclSummary,
  FileDiff,
  FileEntry,
  FileStateResponse,
  LspCallersResponse,
  LspUsagesResponse,
  LspCallsResponse,
  LspDefinitionResponse,
  ChecksInfo,
  ReviewersBody,
  ReviewersInfo,
  AssignedDetailsInfo,
  DetailsCandidateKind,
  DetailsInfo,
  NewLabel,
  LockReason,
  DetailsProjectsInfo,
  ProjectStatusBody,
  LspHoverResponse,
  LspRetryStartResponse,
  LspInstallPlan,
  LspUpdates,
  LspUpdatesCheckResponse,
  LspStatusResponse,
  BranchPickerResponse,
  PullRequestPickerResponse,
  PullRequestPreview,
  PullRequestSearchResponse,
  RepoLabelCandidate,
  RepoUserCandidate,
  ReviewRequestDismissBody,
  ReviewRequestSeenItem,
  ReviewRequestsResponse,
  RefreshOutcome,
  RenderedDiffResponse,
  TreeFiles,
  WorktreeChangesRange,
  ReplyBody,
  RepoRecord,
  ReviewInfo,
  SessionInfo,
  WorktreeDirty,
  SessionRecord,
  Sha,
  TokenKind,
  TokenKindResponse,
  SetupInfo,
  SetupScriptLog,
  SetupScriptResponse,
  Settings,
  SettingsPatch,
  SinceViewedResponse,
  CallMarksResponse,
  SourceResponse,
  StatePatchBody,
  StartSuggestionRunBody,
  StorybookResponse,
  AskQuestionBody,
  FollowUpBody,
  SuggestionsResponse,
  SubmitReviewBody,
  SubmittedReview,
  ThreadComment,
  ThreadsInfo,
  WorktreeSuggestion,
  MergeBody,
  MergeInfo,
  PrState,
  MarkViewedByPatternBody,
  MarkViewedByPatternResponse,
  RepoSettings,
  RepoSettingsPatch,
  ViewedPatternsMatches,
} from './types';

/**
 * Central query-key registry, so invalidation targets stay in sync with
 * fetch keys.
 *
 * `sessions()` (the list) and `session(id)` (one session's own info/files/
 * diffs) deliberately live under two *different* root keys (`'sessions'`
 * vs `'session'`), not one as a prefix of the other: TanStack Query's
 * `invalidateQueries` matches by key *prefix*, so if `session(id)` were
 * `['sessions', id, ...]`, invalidating the plain list key `['sessions']`
 * (e.g. after creating or deleting a session) would also invalidate every
 * other session's cached info, file list, and every cached file diff —
 * none of which changed. Keeping them under separate roots means
 * `keys.sessions()` only ever matches the list query, and `keys.session(id)`
 * (itself a prefix of `files(id)`/`fileDiff(id, path)`) can be used on its
 * own to invalidate exactly one session's info + files + diffs together
 * (see `invalidateSession` below).
 */
export const keys = {
  repos: () => ['repos'] as const,
  // Issue #1093 (docs/design.md §59): the Develop mode's marks. Not under a session.
  developStatus: () => ['develop', 'status'] as const,
  // Issue #1347 (docs/design.md §76): the bots and what their chats are doing.
  bots: () => ['bots', 'list'] as const,
  botClaudeSessions: (botId: number) => ['bot-claude-sessions', botId] as const,
  // Issue #1546 (docs/design.md §104): the standalone chats and their conversations.
  standaloneChats: () => ['standalone-chats', 'list'] as const,
  standaloneClaudeSessions: (chatId: number) => ['standalone-claude-sessions', chatId] as const,
  // Issue #1348 (docs/design.md §77): a bot's schedules and the runs of one.
  botSchedules: (botId: number) => ['bot-schedules', botId] as const,
  botScheduleRuns: (botId: number, scheduleId: number) => ['bot-schedules', botId, 'runs', scheduleId] as const,
  // Issue #1350 (docs/design.md §81): what wakes a bot on GitHub.
  botGithub: (botId: number) => ['bot-github', botId] as const,
  botLookAround: (botId: number) => ['bot-look-around', botId] as const,
  botMemory: (botId: number) => ['bot-memory', botId] as const,
  botMemoryVersions: (botId: number) => ['bot-memory-versions', botId] as const,
  // Issue #1206 (docs/design.md §59 「削除を裏で進める」): the Delete dialog's removal check.
  developRemovalCheck: (sessionId: number) => ['develop', 'removal-check', sessionId] as const,
  // Issue #1095 (docs/design.md §60): the Claude plan's usage windows, account-wide.
  claudeUsage: () => ['claude', 'usage'] as const,
  keepAwake: () => ['keep-awake'] as const,
  sessions: () => ['sessions', 'list'] as const,
  // Issue #305 (docs/design.md §23 "設定の保存"): the server-wide settings.
  // Not under `keys.session(id)` — they belong to no session — so the
  // `settings_updated` SSE handler refetches it by hand.
  settings: () => ['settings'] as const,
  language: () => ['language'] as const,
  // Issue #1476: the serpiff and macOS versions for the feedback button.
  about: () => ['about'] as const,
  features: () => ['features'] as const,
  // Issue #773 (docs/design.md §40): a repository's own settings (the Viewed patterns). Not under a
  // session; the editor writes it, and nothing pushes a change.
  repoSettings: (repoId: number) => ['repo', repoId, 'settings'] as const,
  // The files the patterns match. Under `keys.session(id)` (a head change drops it), and a
  // Viewed dependent (`VIEWED_DEPENDENT_KEYS`): a mark or a Viewed toggle moves files between its
  // two lists. `patterns` is the text being edited, `null` for the saved patterns.
  viewedPatternsMatches: (id: number, patterns: string | null) =>
    ['session', id, 'viewedPatterns', patterns] as const,
  session: (id: number) => ['session', id] as const,
  // Issue #959 (docs/design.md §27 「タブと分割」): the terminal layout. Not under `session(id)`: a
  // head change leaves it alone, and the panel owns the cache (it writes it on every change).
  terminals: (id: number) => ['terminals', id] as const,
  // Issue #416 (docs/design.md §39): the setup script's log. Not under `session(id)`: a head change
  // leaves the log alone (the run is not tied to the head).
  setupLog: (id: number) => ['setupLog', id] as const,
  files: (id: number) => ['session', id, 'files'] as const,
  fileDiff: (id: number, path: string) => ['session', id, 'diff', path] as const,
  // Issue #52 (docs/design.md §2 "強制表示"): a too-large file's diff fetched with
  // `?force=true`. A key of its own (not `fileDiff`'s), so every reader of
  // `fileDiff` (peek, Calls, rendered, search, ...) still sees `too_large`;
  // under `keys.session(id)` like it, so a head change drops it too.
  fileDiffForce: (id: number, path: string) => ['session', id, 'diff', path, 'force'] as const,
  // M4 "Markdown" k3 (#37, docs/design.md §19 "レンダー差分"): under the
  // same `keys.session(id)` prefix as `fileDiff` above, so the head
  // reconcile drops a stale rendered-diff read on a head change too.
  renderedDiff: (id: number, path: string) => ['session', id, 'rendered', path] as const,
  // Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "取得"): same
  // `keys.session(id)` prefix as `fileDiff`/`renderedDiff`, so
  // the head reconcile (`useHeadReconcile`) drops a stale read on a head change too.
  sinceViewed: (id: number, path: string) => ['session', id, 'sinceViewed', path] as const,
  // Issue #1266 (docs/design.md §72): the call marks of a file's diff. Same `keys.session(id)`
  // prefix (a head change drops it); a Viewed change invalidates every file's (`invalidateCallMarks`),
  // and the session's one watcher (`useCallMarksLspWatch`) does so when a language server's state changes.
  callMarks: (id: number, path: string) => ['session', id, 'callMarks', path] as const,
  // docs/design.md §20 "検索": same `keys.session(id)`
  // prefix as `fileDiff`/`renderedDiff` above, so the head reconcile (`useHeadReconcile`) drops
  // this too on a head change — see `useAllDiffs` below.
  allDiffs: (id: number) => ['session', id, 'diffs'] as const,
  // docs/design.md §28 "コミットの差分": the commit list lives under the
  // session (a head reconcile drops it and it is read again); a commit's own
  // files / diffs are decided by its SHA and never change, so they sit OUTSIDE
  // `keys.session(id)` (the head reconcile leaves them alone). The per-session
  // prefix `['commit', id]` is only what a session's deletion removes.
  commits: (id: number) => ['session', id, 'commits'] as const,
  commitFiles: (id: number, sha: Sha) => ['commit', id, sha, 'files'] as const,
  commitDiff: (id: number, sha: Sha, path: string) => ['commit', id, sha, 'diff', path] as const,
  commitDiffForce: (id: number, sha: Sha, path: string) => ['commit', id, sha, 'diff', path, 'force'] as const,
  commitRendered: (id: number, sha: Sha, path: string) => ['commit', id, sha, 'rendered', path] as const,
  commitAllDiffs: (id: number, sha: Sha) => ['commit', id, sha, 'diffs'] as const,
  // docs/design.md §69: a Develop worktree snapshot's own files / diffs, decided by the pair of SHAs (`base`, `tree`)
  // and so, like a commit's, outside `keys.session(id)`. The prefix `['snapshot', id]` is what a session's deletion removes.
  snapshotFiles: (id: number, snap: Snapshot) => ['snapshot', id, snap.base, snap.tree, 'files'] as const,
  /** The snapshot tree's every file (`Files`, §103). */
  snapshotTreeFiles: (id: number, snap: Snapshot) => ['snapshot', id, snap.base, snap.tree, 'treeFiles'] as const,
  snapshotDiff: (id: number, snap: Snapshot, path: string) => ['snapshot', id, snap.base, snap.tree, 'diff', path] as const,
  snapshotDiffForce: (id: number, snap: Snapshot, path: string) =>
    ['snapshot', id, snap.base, snap.tree, 'diff', path, 'force'] as const,
  snapshotRendered: (id: number, snap: Snapshot, path: string) => ['snapshot', id, snap.base, snap.tree, 'rendered', path] as const,
  snapshotAllDiffs: (id: number, snap: Snapshot) => ['snapshot', id, snap.base, snap.tree, 'diffs'] as const,
  // The snapshot POST's answer, per worktree session and range (§69 「範囲」); read again by `useWorktreeSnapshot`.
  worktreeChanges: (id: number, range: WorktreeChangesRange) => ['worktreeChanges', id, range] as const,
  // Issue #229: a MUTATION key (not a query), for `useSetFileState` — see
  // `setFileStateMutationOptions`.
  setFileState: (id: number) => ['setFileState', id] as const,
  pullRequestPreview: (repoId: number, number: number) =>
    ['pullRequestPreview', repoId, number] as const,
  pullRequestPicker: (repoId: number) => ['pullRequestPicker', repoId] as const,
  // Issue #432 (docs/design.md §1 「PR の検索」): the search string is the key, so a page is cached per string.
  pullRequestSearch: (repoId: number, q: string) => ['pullRequestSearch', repoId, q] as const,
  repoLabelCandidates: (repoId: number, query: string) => ['repoLabelCandidates', repoId, query] as const,
  repoUserCandidates: (repoId: number, role: UserCandidateRole, query: string) =>
    ['repoUserCandidates', repoId, role, query] as const,
  // Issue #497 (docs/design.md §34): not under any repo or session — it spans every registered repo.
  reviewRequests: () => ['reviewRequests'] as const,
  repoWorktrees: (repoId: number) => ['repoWorktrees', repoId] as const,
  developTarget: (repoId: number, mode: 'branch' | 'pr', value: string, name = '') => ['developTarget', repoId, mode, value, name] as const,
  branchPicker: (repoId: number) => ['branchPicker', repoId] as const,
  branchPull: (repoId: number, branch: string) => ['branchPull', repoId, branch] as const,
  // -- LSP hover/peek/Calls (docs/design.md §8–§10) -----------------------
  // All four nested under `keys.session(id)` (the same `['session', id]`
  // prefix as `files`/`fileDiff` above), so the head reconcile
  // (`useHeadReconcile`) drops these too on a head change without needing
  // its own update: "web は下の「head の照合」で `['session', id]` 配下を捨てる
  // （LSP のクエリもここに乗せる）" (docs/design.md §3).
  lspStatus: (id: number) => ['session', id, 'lsp', 'status'] as const,
  lspHover: (id: number, path: string, line: number, character: number) =>
    ['session', id, 'lsp', 'hover', path, line, character] as const,
  lspDefinition: (id: number, path: string, line: number, character: number) =>
    ['session', id, 'lsp', 'definition', path, line, character] as const,
  lspImplementation: (id: number, path: string, line: number, character: number) =>
    ['session', id, 'lsp', 'implementation', path, line, character] as const,
  lspCalls: (id: number, path: string, line: number, character: number) =>
    ['session', id, 'lsp', 'calls', path, line, character] as const,
  lspCallers: (id: number, path: string, line: number, character: number) =>
    ['session', id, 'lsp', 'callers', path, line, character] as const,
  lspUsages: (id: number, path: string, line: number, character: number) =>
    ['session', id, 'lsp', 'usages', path, line, character] as const,
  tokenKind: (id: number, path: string, line: number, character: number) =>
    ['session', id, 'tokenKind', path, line, character] as const,
  source: (id: number, path: string) => ['session', id, 'source', path] as const,
  // docs/design.md §28 "LSP" (stage 4): a commit's own LSP answers and source
  // sit under `['commit', id, sha, ...]` like its diffs — outside
  // `keys.session(id)`, so the head reconcile leaves them alone (decided by the
  // SHA), and never equal to a head key, so
  // head's cache can never show on a commit's lines nor the other way round.
  commitLspStatus: (id: number, sha: Sha) => ['commit', id, sha, 'lsp', 'status'] as const,
  commitTokenKind: (id: number, sha: Sha, path: string, line: number, character: number) =>
    ['commit', id, sha, 'tokenKind', path, line, character] as const,
  commitLspHover: (id: number, sha: Sha, path: string, line: number, character: number) =>
    ['commit', id, sha, 'lsp', 'hover', path, line, character] as const,
  commitLspDefinition: (id: number, sha: Sha, path: string, line: number, character: number) =>
    ['commit', id, sha, 'lsp', 'definition', path, line, character] as const,
  commitLspImplementation: (id: number, sha: Sha, path: string, line: number, character: number) =>
    ['commit', id, sha, 'lsp', 'implementation', path, line, character] as const,
  commitLspCalls: (id: number, sha: Sha, path: string, line: number, character: number) =>
    ['commit', id, sha, 'lsp', 'calls', path, line, character] as const,
  commitLspCallers: (id: number, sha: Sha, path: string, line: number, character: number) =>
    ['commit', id, sha, 'lsp', 'callers', path, line, character] as const,
  commitLspUsages: (id: number, sha: Sha, path: string, line: number, character: number) =>
    ['commit', id, sha, 'lsp', 'usages', path, line, character] as const,
  commitSource: (id: number, sha: Sha, path: string) => ['commit', id, sha, 'source', path] as const,
  // M4 段階 2 (docs/design.md §16 "レビュー送信"): under the same
  // `keys.session(id)` prefix as everything else above, so the head reconcile
  // also drops a stale `review` read on a moved head (a new head makes
  // `head_matches` stale too).
  review: (id: number) => ['session', id, 'review'] as const,
  /** The review dialog's own read of the threads (`useReviewThreads`), apart from `threads`. */
  reviewThreads: (id: number) => ['session', id, 'review-threads'] as const,
  // Issue #433 (docs/design.md §16 「マージと close」): the merge box, read
  // fresh each time `MergeDialog` opens; under `keys.session(id)` like `review`.
  merge: (id: number) => ['session', id, 'merge'] as const,
  // Issue #1167 (docs/design.md §68): the Details panel's own read of the pull request actions (draft, and the
  // permissions of Close / Reopen / the draft switch; `GET merge`, kept apart from `merge`, whose `gcTime: 0` and Develop's
  // signature refresh skip). A third segment other than `merge`, so the signature's `['session', id, …]` invalidate reaches it.
  prActions: (id: number) => ['session', id, 'pr-actions'] as const,
  // M4 段階 4b (docs/design.md §16 "スレッド"): replaces stage 3's
  // `keys.comments` — also under `keys.session(id)`, so the head reconcile
  // drops a stale read on a moved head the same way it does for `review`
  // (a manual Refresh re-reads it explicitly — see `useRefresh` below).
  // Deliberately NOT invalidated by the SSE `session_updated`
  // handler (`api/events.ts`) otherwise: while the poller is holding this
  // session's head back for a pending comment (`SessionInfo.remote_head`),
  // re-reading on every `session_updated` would repeatedly serve `line`
  // values resolved against GitHub's NEW head, which don't line up with
  // this session's still-old diff (docs/design.md §16 "行コメント" "取得" —
  // the same reasoning that applied to stage 3's `comments`). A MANUAL
  // Refresh is the one exception (`useRefresh` below invalidates this even
  // on an `Unchanged` outcome): it's the only way to pick up another
  // reviewer's new threads/comments when nothing about this session's own
  // head moved at all (docs/design.md §16 "行コメント" "取得").
  developThreads: (id: number) => ['session', id, 'threads', 'develop'] as const,
  threads: (id: number) => ['session', id, 'threads'] as const,
  // M4 区切り作業 #31 (docs/design.md §18 "Setup（依存チェック）"): standalone,
  // not nested under any session — the dependency check is app-wide, not
  // per-session.
  setup: () => ['setup'] as const,
  // Issue #130 stage 2 (docs/design.md §8's "Language Server が無いときの
  // 提案"): also standalone, not nested under `setup()` — install-plan is
  // fetched independently (only while a popover/Setup row for that one
  // language is actually open), not as part of the app-wide dependency
  // check `useSetup` already covers.
  lspInstallPlan: (langId: string) => ['lspInstallPlan', langId] as const,
  // Issue #1033 (docs/design.md §8 「入っている言語サーバーの更新」): the newer server versions. Server-wide,
  // refetched on the `lsp_updates_updated` SSE event and on every SSE `open`.
  lspUpdates: () => ['lspUpdates'] as const,
  // docs/design.md §21 (Issue #161): under the same `keys.session(id)`
  // prefix as everything else above, so the head reconcile drops a stale
  // build status on a moved head too — a new head means a different
  // commit's build entirely.
  storybook: (id: number, path: string) => ['session', id, 'storybook', path] as const,
  // M4 段階 5 (#41, docs/design.md §16 "Conversation"): under the same
  // `keys.session(id)` prefix as `threads`/`review` above, so both a
  // manual Refresh and the head reconcile (on a moved head) drop a
  // stale read here too — see `useConversation`'s own doc.
  conversation: (id: number) => ['session', id, 'conversation'] as const,
  // Issue #347 (docs/design.md §24): under the same `keys.session(id)` prefix,
  // so a head reconcile (`useHeadReconcile`) re-reads it too (which
  // suggestions are "current" depends on the head; that comparison itself is
  // client-side, `lib/suggestions.ts`). The SSE `suggestions_updated` event
  // (`api/events.ts`) invalidates exactly this key.
  suggestions: (id: number) => ['session', id, 'suggestions'] as const,
  // Issue #774 (docs/design.md §41): same prefix and the same reasons as
  // `suggestions` above — a head reconcile re-reads it (which threads are
  // "current" depends on the head), and the SSE `questions_updated` event
  // (`api/events.ts`) invalidates exactly this key.
  questions: (id: number) => ['session', id, 'questions'] as const,
  // Issue #427 (docs/design.md §29): under the same `keys.session(id)`
  // prefix, so the head reconcile re-reads them on a moved head (a manual
  // Refresh does not). Annotations are nested under `checks`, so
  // invalidating `checks` drops both.
  checks: (id: number) => ['session', id, 'checks'] as const,
  checkAnnotations: (id: number, signature: string) => ['session', id, 'checks', 'annotations', signature] as const,
  checkRunDetail: (id: number, checkRunId: number) => ['session', id, 'checks', 'run', checkRunId] as const,
  checkLog: (id: number, jobId: number) => ['session', id, 'checks', 'log', jobId] as const,
  // Issue #840 (docs/design.md §43 「取り直し」): the PR's reviewers, under the same
  // `keys.session(id)` prefix (the head reconcile drops it; a manual Refresh invalidates it explicitly in `useRefresh`). NOT `reviewRequests`
  // below: that is §34's chips, the requests made to the viewer.
  reviewers: (id: number) => ['session', id, 'reviewers'] as const,
  reviewerCandidates: (id: number, q: string) => ['session', id, 'reviewerCandidates', q] as const,
  /** Every search of one session's candidates, for invalidating them together. */
  reviewerCandidatesAll: (id: number) => ['session', id, 'reviewerCandidates'] as const,
  // Issue #1055 (docs/design.md §54 「取り直し」): the Details panel's Assignees / Labels / Milestone,
  // read only while the panel is open; same `keys.session(id)` prefix and manual Refresh as `reviewers`.
  details: (id: number) => ['session', id, 'details'] as const,
  // Issue #1336 (docs/design.md §74 「取り直し」): the stacked PR the session's PR is in. Under the same
  // `keys.session(id)` prefix as `details`: the head reconcile and Develop's signature refresh (every `['session', id, …]`
  // but `merge`) reach it, and a manual Refresh invalidates it in `useRefresh`.
  stack: (id: number) => ['session', id, 'stack'] as const,
  // The one mutation key of the five Details writes / of the Reviewers writes (Issue #1061, §54「変更」).
  detailsWrite: (id: number) => ['session', id, 'detailsWrite'] as const,
  reviewersWrite: (id: number) => ['session', id, 'reviewersWrite'] as const,
  detailsCandidates: (id: number, kind: DetailsCandidateKind, q: string) => ['session', id, 'detailsCandidates', kind, q] as const,
  /** The Projects section's list (Issue #1056, §55 「取り直し」): a separate request from `details`, so a missing token scope cannot take the other sections down. */
  detailsProjects: (id: number) => ['session', id, 'detailsProjects'] as const,
  /** The one mutation key of the Projects writes (add, remove, set status). */
  detailsProjectsWrite: (id: number) => ['session', id, 'detailsProjectsWrite'] as const,
  /** Every search of one kind of Details candidates (the Add to projects dialog's, after a write). */
  detailsCandidatesOf: (id: number, kind: DetailsCandidateKind) => ['session', id, 'detailsCandidates', kind] as const,
  /** Every search of one session's Details candidates, for invalidating them together. */
  detailsCandidatesAll: (id: number) => ['session', id, 'detailsCandidates'] as const,
  // Mutation keys (not query keys) under the same prefix, for `useIsMutating`
  // (`useSuggestionBusy`, `useSuggestionsMutating`). `useSuggestionsMutating`
  // matches this whole prefix, so Run / Cancel must
  // NOT get a key under it (that would stop `RenderedDiff`'s empty-popover
  // check for the whole time a run is going).
  suggestionAccept: (id: number, suggestionId: number) => ['session', id, 'suggestions', 'accept', suggestionId] as const,
  suggestionState: (id: number, suggestionId: number) => ['session', id, 'suggestions', 'state', suggestionId] as const,
  suggestionAcceptAll: (id: number) => ['session', id, 'suggestions', 'accept-all'] as const,
  suggestionDenyAll: (id: number) => ['session', id, 'suggestions', 'deny-all'] as const,
  // One key for deleting one denied suggestion and for Delete all.
  suggestionDelete: (id: number) => ['session', id, 'suggestions', 'delete'] as const,
};

// -- queries -------------------------------------------------------------

/** The commit / snapshot flavour of the diff keys (docs/design.md §28, §69), one place for the prefix. */
export const scopedKeys = {
  files: (id: number, scope: Sha | Snapshot) => [...scopeKeyPrefix(id, scope), 'files'] as const,
  diff: (id: number, scope: Sha | Snapshot, path: string, force = false) =>
    (force ? [...scopeKeyPrefix(id, scope), 'diff', path, 'force'] : [...scopeKeyPrefix(id, scope), 'diff', path]) as readonly unknown[],
  rendered: (id: number, scope: Sha | Snapshot, path: string) => [...scopeKeyPrefix(id, scope), 'rendered', path] as const,
  allDiffs: (id: number, scope: Sha | Snapshot) => [...scopeKeyPrefix(id, scope), 'diffs'] as const,
};

/** TanStack Query v5 returns the cached data of a query even when it is
 * `enabled: false`, so a hook that is switched off for a commit's read-only
 * diff (docs/design.md §28) must also look at a key nothing is ever cached
 * under — else whatever Changes read (threads, Suggestions, ...) would show
 * on the commit's lines. The LSP / source hooks use it only while Commits has
 * no commit yet; with one they read the commit's own keys. */
export function readOnlyKey<K extends readonly unknown[]>(readOnly: boolean, key: K): K | readonly ['readOnly', ...K] {
  return readOnly ? ['readOnly', ...key] : key;
}

/** The one place that decides which scope an LSP / source query talks to
 * (docs/design.md §28 "LSP"): the session's head (`commit: null`, the default
 * context), one commit's worktree (`readOnly` with a `commit`), or nothing
 * (`readOnly` without a commit yet — kept off on a never-filled key). It
 * yields the cache key, the `&commit=<sha>` query-string suffix and whether
 * the query may run at all. */
export interface LspScope {
  /** `false` while Commits has no commit chosen yet. */
  available: boolean;
  commit: Sha | null;
  /** The Develop worktree snapshot (§69): the requests stay on head (`commit` is `null`) and add `snapshot_base` /
   * `snapshot_tree` to the positional ones, so only `in_diff` / `status` are judged against it. */
  snapshot: Snapshot | null;
  /** `''` for head, `&commit=<sha>` for a commit, `&snapshot_base=<sha>&snapshot_tree=<sha>` for a snapshot (appended to a query string
   * that already has parameters). */
  param: string;
}

export function lspScopeOf(src: DiffSource): LspScope {
  return {
    available: !src.readOnly || src.commit !== null || (src.snapshot ?? null) !== null,
    commit: src.readOnly ? src.commit : null,
    snapshot: src.readOnly ? (src.snapshot ?? null) : null,
    param:
      src.readOnly && src.commit !== null
        ? `&commit=${encodeURIComponent(src.commit)}`
        : src.readOnly && src.snapshot
          ? `&snapshot_base=${encodeURIComponent(src.snapshot.base)}&snapshot_tree=${encodeURIComponent(src.snapshot.tree)}`
          : '',
  };
}

export function useLspScope(): LspScope {
  const src = useDiffSource();
  return useMemo(() => lspScopeOf(src), [src]);
}

type LspPositionKind = 'Hover' | 'Definition' | 'Implementation' | 'Calls' | 'Callers' | 'Usages';

function lspPositionKey(
  kind: LspPositionKind,
  scope: LspScope,
  id: number,
  path: string,
  line: number,
  character: number,
) {
  if (scope.commit !== null) {
    const sha = scope.commit;
    switch (kind) {
      case 'Hover':
        return keys.commitLspHover(id, sha, path, line, character);
      case 'Definition':
        return keys.commitLspDefinition(id, sha, path, line, character);
      case 'Implementation':
        return keys.commitLspImplementation(id, sha, path, line, character);
      case 'Calls':
        return keys.commitLspCalls(id, sha, path, line, character);
      case 'Callers':
        return keys.commitLspCallers(id, sha, path, line, character);
      case 'Usages':
        return keys.commitLspUsages(id, sha, path, line, character);
    }
  }
  const head = {
    Hover: keys.lspHover,
    Definition: keys.lspDefinition,
    Implementation: keys.lspImplementation,
    Calls: keys.lspCalls,
    Callers: keys.lspCallers,
    Usages: keys.lspUsages,
  }[kind](id, path, line, character);
  // A snapshot's answers carry its `in_diff`: head's key with the pair of SHAs after it (still under `['session', id, 'lsp', kind]`).
  if (scope.snapshot !== null) return [...head, 'snapshot', scope.snapshot.base, scope.snapshot.tree] as const;
  return readOnlyKey(!scope.available, head);
}

const STATUS_NUDGE_MIN_MS = 2000;
const lastStatusNudge = new WeakMap<QueryClient, Map<string, number>>();

/** A commit-scope LSP request that was answered 503 `starting` (or says the
 * worktree is being prepared) changes what `lsp/status?commit=` reports
 * (`preparing` / `starting`), so that query is dropped right away instead of
 * waiting out its 30s poll. */
function useCommitStatusNudge(scope: LspScope, id: number | undefined) {
  const qc = useQueryClient();
  return useCallback(
    (err: unknown) => {
      if (scope.commit === null || id === undefined) return;
      if (err instanceof ApiError && err.status === 503 && (err.state === 'starting' || isPreparingError(err))) {
        const key = keys.commitLspStatus(id, scope.commit);
        // Already known (a fast poll is running): invalidating again on every
        // retry would only cancel the status fetch in flight.
        const cached = qc.getQueryData<LspStatusResponse>(key);
        if (cached?.preparing === true || Object.values(cached?.languages ?? {}).some((l) => l.state === 'starting')) return;
        // C# without a project answers `starting` per file while the language
        // stays `ready`: the status never shows it, so the 1s re-asks of
        // hover / definition would drop it every time. Once per fast-poll interval.
        let last = lastStatusNudge.get(qc);
        if (!last) lastStatusNudge.set(qc, (last = new Map()));
        const k = JSON.stringify(key);
        const now = Date.now();
        if (now - (last.get(k) ?? -Infinity) < STATUS_NUDGE_MIN_MS) return;
        last.set(k, now);
        void qc.invalidateQueries({ queryKey: key }, { cancelRefetch: false });
      }
    },
    [qc, scope.commit, id],
  );
}

/** The language servers start lazily on the first LSP request
 * (docs/design.md §8「遅延起動」, §38「言語サーバー」), and a head request is
 * held by the server until the start is over. Waiting for the 30s poll of
 * `lsp/status` would skip `starting` (the footer went `off` -> `ready`), so
 * when a request goes out for a path whose language the scope's cached status
 * says is `off` (not while the commit's worktree is `preparing`, which shows
 * every language as `off`), that language is shown as `starting` right away.
 * `useLspStatus` then polls every 2s while a language is `starting`, and the
 * real state (`ready`, or `off` if nothing started) replaces it. Touches only
 * an existing cache entry's `off` language. Not for the Head scope while the setup script runs
 * (docs/design.md §39): no server starts then, every request is answered 503 `preparing: "setup"`
 * until it ends, so the language would be rewritten again and again and read "starting". */
function markStartingOnRequest(qc: QueryClient, scope: LspScope, id: number | undefined, path: string | undefined): void {
  if (id === undefined || path === undefined) return;
  if (scope.commit === null && qc.getQueryData<SessionInfo>(keys.session(id))?.setup?.status === 'running') return;
  const key = scope.commit !== null ? keys.commitLspStatus(id, scope.commit) : keys.lspStatus(id);
  const cached = qc.getQueryData<LspStatusResponse>(key);
  if (cached === undefined || cached.preparing === true) return;
  const lang = lspLanguageForPath(path, cached.languages);
  if (lang === null || cached.languages[lang]?.state !== 'off') return;
  qc.setQueryData<LspStatusResponse>(key, {
    ...cached,
    languages: { ...cached.languages, [lang]: { ...cached.languages[lang], state: 'starting' } },
  });
}

/** Runs `fn`, nudging the commit's status query when it fails the way
 * {@link useCommitStatusNudge} looks for. */
async function nudgingOnError<T>(fn: () => Promise<T>, nudge: (err: unknown) => void): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    nudge(err);
    throw err;
  }
}

/** `GET /api/repos`. `poll` (the Develop mode) reads it every 30 seconds too, like `useSessions`: a clone's
 * `clone_branch` changes when its branch is switched in a chat, and the row would otherwise show it only
 * after the window regains focus (docs/design.md §59). */
export function useRepos(poll = false) {
  return useQuery({
    queryKey: keys.repos(),
    queryFn: async () => {
      // A phone's answer is trimmed (docs/design.md §91): the missing fields are filled in.
      if (isRemoteMode()) return (await apiGet<RemoteRepoRecord[]>('/api/repos')).map(fillRemoteRepo);
      return apiGet<RepoRecord[]>('/api/repos');
    },
    // `clone_missing` comes from a stat on every listing, so a clone moved
    // while the window was in the background shows on return (docs/design.md
    // §1「clone の付け替え」). The app's default turns this off.
    refetchOnWindowFocus: true,
    refetchInterval: poll ? 30_000 : false,
  });
}

/** Issue #305: `GET /api/settings`. Refetched on the `settings_updated` SSE
 * event (this window's own change included; another window's too) and on every SSE `open`. */
export function settingsQueryOptions() {
  return queryOptions({
    queryKey: keys.settings(),
    queryFn: () => apiGet<Settings>('/api/settings'),
    // Never garbage-collected: the previous value is what `refreshSettings` compares with to tell
    // whether `auto_view_generated` moved, so it must outlive the screens that read it (Issue #852).
    gcTime: Infinity,
  });
}

export function useSettings() {
  return useQuery(settingsQueryOptions());
}

/** Issue #857 (docs/design.md §44 「言語の決め方」): `GET /api/language`, the language the UI is
 * drawn in. Outside the consent gate, so it answers before the agreement too (`/api/settings`
 * does not). Refetched on the `settings_updated` SSE event and the app's `serpiff:language-updated`
 * window event (`LanguageBridge`), the SSE `open`, and window focus (Issue #852: the change may have
 * been made in another window or while no connection was up). A failure keeps the last language
 * `LanguageBridge` took. */
export function languageQueryOptions() {
  return queryOptions({
    queryKey: keys.language(),
    queryFn: () => apiGet<{ language: 'en' | 'ja' }>('/api/language'),
    // The app's default turns this off; a window coming back to the front reads it again.
    refetchOnWindowFocus: true,
  });
}

/** Issue #1476: `GET /api/about`. The values do not change during a run; a failure leaves `data` undefined. */
export function useAbout() {
  return useQuery({ queryKey: keys.about(), queryFn: () => apiGet<About>('/api/about'), staleTime: Infinity, retry: false });
}

export function useLanguage() {
  return useQuery(languageQueryOptions());
}

/** Issue #305: `PUT /api/settings` (a partial update). The response — the
 * settings as they are now — replaces the cached value; the file/diff caches
 * are dropped by the `settings_updated` SSE event the server sends (to this
 * window too), and here too when the value differs from the cached one (in
 * case the SSE stream was down). A failure toasts and leaves the cache as it was
 * (the checkbox shows `variables` only while the PUT is pending). */
export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation(updateSettingsMutationOptions(qc));
}

/** `useUpdateSettings`'s options, split out so a test can drive them
 * through a `MutationObserver` (like `setFileStateMutationOptions`). */
export function updateSettingsMutationOptions(qc: QueryClient) {
  return mutationOptions({
    mutationFn: (patch: SettingsPatch) => apiPut<Settings>('/api/settings', patch),
    onSuccess: (data) => {
      const previous = qc.getQueryData<Settings>(keys.settings());
      qc.setQueryData(keys.settings(), data);
      // The UI language follows the response at once, like the settings (docs/design.md §44).
      if (data.language !== undefined) qc.setQueryData(keys.language(), { language: data.language });
      // The server sends `settings_updated` for a real change, but this
      // window may have missed it (the SSE stream dropped): do the same
      // invalidation here. Harmless twice.
      if (previous !== undefined && previous.auto_view_generated !== data.auto_view_generated) {
        void invalidateViewedDependentQueries(qc);
      }
    },
    onError: (err) => {
      useAppStore.getState().pushToast(currentT()('api.settingsSaveFailed', { message: err instanceof Error ? err.message : String(err) }), 'danger');
    },
  });
}

/** Issue #773 (docs/design.md §40): `GET /api/repos/{id}/settings`. Read when a dialog opens, so a
 * change from elsewhere shows; written only by `useUpdateRepoSettings` below. */
export function repoSettingsQueryOptions(repoId: number | undefined, enabled = true) {
  return queryOptions({
    queryKey: keys.repoSettings(repoId ?? -1),
    queryFn: () => apiGet<RepoSettings>(`/api/repos/${repoId}/settings`),
    enabled: enabled && repoId !== undefined,
    retry: false,
  });
}

export function useRepoSettings(repoId: number | undefined, enabled = true) {
  return useQuery({ ...repoSettingsQueryOptions(repoId), enabled: enabled && repoId !== undefined });
}

/** `PUT /api/repos/{id}/settings` (a partial update). The response — the settings as they are
 * now — replaces the cache, and the matches (which follow the saved patterns) are read again. A
 * 400 `invalid_pattern` reaches the caller, which shows its line; no toast here. */
export function updateRepoSettingsMutationOptions(qc: QueryClient, repoId: number) {
  return mutationOptions({
    mutationFn: (patch: RepoSettingsPatch) => apiPut<RepoSettings>(`/api/repos/${repoId}/settings`, patch),
    // A read already in flight is canceled so its older answer does not overwrite the response below.
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: keys.repoSettings(repoId) });
    },
    // The canceled read does not run again by itself: after a failure, read the settings afresh.
    onError: () => void qc.invalidateQueries({ queryKey: keys.repoSettings(repoId) }),
    onSuccess: (data, patch) => {
      qc.setQueryData(keys.repoSettings(repoId), data);
      // Only a patch that touches the viewed-pattern fields moves what those lists show.
      if (!('viewed_patterns' in patch || 'viewed_patterns_auto' in patch || 'viewed_patterns_confirm' in patch)) return;
      // The patterns changed, not Viewed: only the lists that follow them are read again —
      // the matches, and the file lists, whose `viewed_pattern` (Issue #821) follows them too.
      void qc.invalidateQueries({
        predicate: (query) => {
          const key = query.queryKey as unknown[];
          return (
            key[0] === 'session' && typeof key[1] === 'number' && (key[2] === 'viewedPatterns' || key[2] === 'files')
          );
        },
      });
    },
  });
}

export function useUpdateRepoSettings(repoId: number) {
  const qc = useQueryClient();
  return useMutation(updateRepoSettingsMutationOptions(qc, repoId));
}

/** `GET /api/sessions/{id}/viewed-patterns/matches`: with `patterns` undefined the saved ones, else
 * that text (the editor's live count). Always read afresh on mount: the list is what a Mark
 * sends, so an older answer must not stand in (the one exception is `useViewedPatternsMatches`'s
 * `reuseCached`, the creation-time run's confirmation, §40). A 400 `invalid_pattern` is not retried. */
export function viewedPatternsMatchesQueryOptions(id: number | undefined, patterns?: string) {
  return queryOptions({
    queryKey: keys.viewedPatternsMatches(id ?? -1, patterns ?? null),
    queryFn: ({ signal }) =>
      apiGet<ViewedPatternsMatches>(
        `/api/sessions/${id}/viewed-patterns/matches${patterns === undefined ? '' : `?patterns=${encodeURIComponent(patterns)}`}`,
        signal,
      ),
    enabled: id !== undefined,
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always' as const,
    refetchOnWindowFocus: false,
  });
}

/** `reuseCached`: do not read again on mount when the cache already holds an answer (the
 * creation-time run's, which the confirmation shows as it is, §40) — unless it was invalidated since
 * (a push between the run's read and the open), when it is read again with the list kept on screen.
 * Later invalidations read as usual. */
export function useViewedPatternsMatches(id: number | undefined, patterns?: string, enabled = true, reuseCached = false) {
  return useQuery({
    ...viewedPatternsMatchesQueryOptions(id, patterns),
    ...(reuseCached ? { refetchOnMount: (q: { state: { isInvalidated: boolean } }) => q.state.isInvalidated } : {}),
    enabled: enabled && id !== undefined,
    // The editor types into `patterns`: the last count stays up while the next is read.
    placeholderData: patterns === undefined ? undefined : keepPreviousData,
  });
}

/** `POST /api/sessions/{id}/viewed-patterns/mark`. The server sends no SSE for it, so this window
 * reads the Viewed dependents again itself — after a failure too, since a failed batch may have
 * written some files. A 409 `head_moved` (nothing was written) also reads the session info, like
 * the Viewed PUT (§6 「見ていた head との照合」). */
export function markViewedByPatternMutationOptions(qc: QueryClient, id: number) {
  return mutationOptions({
    mutationFn: (body: MarkViewedByPatternBody) =>
      apiPost<MarkViewedByPatternResponse>(`/api/sessions/${id}/viewed-patterns/mark`, body),
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409 && err.code === 'head_moved') {
        void qc.invalidateQueries({ queryKey: keys.session(id), exact: true });
      }
    },
    // Issue #1522 (§6 「トグル」): the store's `from base` overrides are Review's view's session's (`reviewViewSessionId`), so only then. Done here,
    // not by `usePruneSinceViewedVsBase`, which does not run while Commits is shown or in Develop. No toggle seq. A failed batch has no
    // `marked` to clear; what it wrote is left to that prune after `onSettled`'s read.
    onSuccess: (res) => {
      if (reviewViewSessionId(useAppStore.getState()) !== id) return;
      for (const path of res.marked) useAppStore.getState().clearSinceViewedVsBase(path);
    },
    // Not awaited: the answer (and the dialog closing) does not wait for the files to be read again.
    onSettled: () => {
      void invalidateViewedDependentQueries(qc);
    },
  });
}

export function useMarkViewedByPattern(id: number) {
  const qc = useQueryClient();
  return useMutation(markViewedByPatternMutationOptions(qc, id));
}

/** `POST /api/sessions/{id}/viewed-patterns/pending/clear`: the creation-time run has been dealt
 * with. The server sends `session_updated` when the mark changed; the info is read again here too. */
export function clearViewedPatternsPending(qc: QueryClient, id: number): Promise<void> {
  return apiPost<void>(`/api/sessions/${id}/viewed-patterns/pending/clear`).then(
    () => qc.invalidateQueries({ queryKey: keys.session(id), exact: true }),
  );
}

export function useSessions() {
  return useQuery({
    queryKey: keys.sessions(),
    queryFn: () => apiGet<SessionRecord[]>('/api/sessions'),
    // Session `title`s can change server-side (a PR retitled on GitHub,
    // picked up by the poller or a manual refresh) without this list's own
    // query being invalidated directly — `session_updated`/`head_updated`
    // SSE wiring covers a session already open, but the list itself has no
    // such push yet, so fall back to a plain poll on an interval, plus a
    // refetch on window focus (overriding the app-wide default of `false`
    // in `main.tsx`, which is otherwise right for data that doesn't go
    // stale server-side on its own).
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });
}

/**
 * Pure part of `useSession`'s list write-through (Issue #343): the list with
 * session `id`'s `last_opened_at` replaced. Returns the same array when the
 * row is missing or the value is unchanged. The caller must then skip
 * `setQueryData` (`mirrorLastOpenedIntoList`): `setQueryData` advances
 * `dataUpdatedAt` even for the same value, which would pass for a newer list
 * (Issue #486, docs/design.md §7 「一覧に無いセッションの選択」).
 */
export function withSessionLastOpened(
  list: SessionRecord[],
  id: number,
  lastOpenedAt: string,
): SessionRecord[] {
  const i = list.findIndex((s) => s.id === id);
  if (i < 0 || list[i].last_opened_at === lastOpenedAt) return list;
  const next = list.slice();
  next[i] = { ...list[i], last_opened_at: lastOpenedAt };
  return next;
}

/** `useSession`'s write-through of `last_opened_at` into the list cache.
 * Writes only when the list actually changes, so a same-value write does not
 * advance the list's `dataUpdatedAt` (Issue #486). No cache -> nothing to do. */
export function mirrorLastOpenedIntoList(qc: QueryClient, id: number, lastOpenedAt: string): void {
  const old = qc.getQueryData<SessionRecord[]>(keys.sessions());
  if (!old) return;
  const next = withSessionLastOpened(old, id, lastOpenedAt);
  if (next !== old) qc.setQueryData<SessionRecord[]>(keys.sessions(), next);
}

// docs/design.md §42 「割り当て」: `GET /api/sessions/{id}` is a pure read; `?open=1` is the opening of
// a session (it stamps `last_opened_at` and starts a worktree assignment for a session without a
// slot). Only the user's own actions open: selecting a session, `Prepare worktree`, `Retry` after a
// failed opening (and the terminal's click to connect). Every other read (SSE and focus refetches,
// error retries, polling) is a plain GET, or windows left open would take each other's slots in a loop.
// The state is per QueryClient (tests get a fresh one with theirs).
interface OpenState {
  /** Sessions whose current opening has made its request (or joined it): `useOpenSession` forgets
   * one when the session is no longer selected. */
  opened: Set<number>;
  /** Sessions whose query has made its first fetch in the current opening. */
  fetched: Set<number>;
  /** Sessions whose opening request failed: `Retry` opens again explicitly. */
  failed: Set<number>;
  /** The open request in flight, with the order number it started at. */
  inFlight: Map<number, { promise: Promise<SessionInfo>; seq: number }>;
  /** The order number at which the last plain read of a session started. */
  lastRead: Map<number, number>;
  seq: number;
}
const openStates = new WeakMap<QueryClient, OpenState>();
function openState(qc: QueryClient): OpenState {
  let st = openStates.get(qc);
  if (!st) {
    st = { opened: new Set(), fetched: new Set(), failed: new Set(), inFlight: new Map(), lastRead: new Map(), seq: 0 };
    openStates.set(qc, st);
  }
  return st;
}

/** Starts the `?open=1` GET, or joins the one in flight. `opening`: this is the session's opening
 * (recorded either way, so the query's later fetches stay plain; a failure is remembered for
 * `Retry`), not `Prepare worktree` (whose failure changes nothing else). */
function startOpen(qc: QueryClient, id: number, opening: boolean): { promise: Promise<SessionInfo>; seq: number } {
  const st = openState(qc);
  if (opening) st.opened.add(id);
  const inFlight = st.inFlight.get(id);
  if (inFlight) return inFlight;
  const entry = { seq: ++st.seq, promise: undefined as unknown as Promise<SessionInfo> };
  entry.promise = apiGet<SessionInfo>(`/api/sessions/${id}?open=1`)
    .then((info) => {
      // The server stamps `last_opened_at`; mirror it into the list cache so the list's recent-use
      // order is current without a refetch. Skipped when nothing changes: `setQueryData` would bump
      // the list's `dataUpdatedAt` all the same (Issue #486).
      mirrorLastOpenedIntoList(qc, info.id, info.last_opened_at);
      // The server marks the PR's review request seen (and an auto-created session opened, §45):
      // the chip's red dot and the Dock badge follow now, not at the next 30-second read. A plain GET;
      // a `refresh=1` already in flight is left to finish (cancelling it would search GitHub twice).
      if (info.kind.type === 'pull_request') {
        void qc.invalidateQueries({ queryKey: keys.reviewRequests() }, { cancelRefetch: false });
      }
      if (opening) st.failed.delete(id);
      return info;
    })
    .catch((err: unknown) => {
      if (opening) st.failed.add(id);
      throw err;
    })
    .finally(() => {
      if (st.inFlight.get(id) === entry) st.inFlight.delete(id);
    });
  st.inFlight.set(id, entry);
  return entry;
}

/** Puts an open request's answer in the query cache, unless a plain read started after the request
 * (its answer is newer). */
function seedOpened(qc: QueryClient, id: number, seq: number, info: SessionInfo): void {
  if ((openState(qc).lastRead.get(id) ?? 0) > seq) return;
  qc.setQueryData<SessionInfo>(keys.session(id), info);
}

/** The session query's fetch. The first one of an opening of the selected session makes the open
 * request (or joins the open effect's); every other fetch (invalidation, retry, focus) is a plain
 * GET on its own and never waits for the open request. */
function fetchSessionInfo(qc: QueryClient, id: number): Promise<SessionInfo> {
  const st = openState(qc);
  const first = !st.fetched.has(id);
  st.fetched.add(id);
  if (first && useAppStore.getState().selectedSessionId === id && (!st.opened.has(id) || st.inFlight.has(id))) {
    return startOpen(qc, id, true).promise;
  }
  st.lastRead.set(id, ++st.seq);
  return apiGet<SessionInfo>(`/api/sessions/${id}`);
}

/** Reads `GET /api/sessions/{id}` into the cache, for deciding the mode an entrance opens the session in
 * (`lib/sessionMode.ts`'s `readOpenMode`, docs/design.md §59「Develop と Review のセッションを分ける」). A plain read
 * that is not the session's opening: it does not go through `fetchSessionInfo`, so `fetched` is untouched and the
 * first fetch after the session is selected still makes (or joins) the `?open=1` request. */
export function readSessionForOpen(qc: QueryClient, id: number): Promise<SessionInfo> {
  return qc.fetchQuery({
    queryKey: keys.session(id),
    queryFn: () => apiGet<SessionInfo>(`/api/sessions/${id}`),
    staleTime: 0,
    retry: false,
  });
}

/** The opening of the selected session (mounted once, by `StaleSessionGuard`): opens when the
 * session query has not (it has cached data and does not refetch on mount), puts the answer in the
 * query cache, and forgets the opening when the selection moves on or away, so the next opening
 * opens again. */
export function useOpenSession(id: number | null) {
  const qc = useQueryClient();
  useEffect(() => {
    if (id === null) return;
    const st = openState(qc);
    if (!st.opened.has(id) || st.inFlight.has(id)) {
      const { promise, seq } = startOpen(qc, id, true);
      void promise.then(
        (info) => {
          if (useAppStore.getState().selectedSessionId === id) seedOpened(qc, id, seq, info);
        },
        // A failure shows through the session query; `Retry` opens again.
        () => {},
      );
    }
    return () => {
      st.opened.delete(id);
      st.fetched.delete(id);
      st.failed.delete(id);
      st.lastRead.delete(id);
    };
  }, [qc, id]);
}

/** `Retry` of the session info (§42): after a failed opening it opens again (the reader's click),
 * otherwise it is a plain refetch. */
export async function retrySession(qc: QueryClient, id: number): Promise<unknown> {
  const st = openState(qc);
  if (!st.failed.has(id)) return qc.refetchQueries({ queryKey: keys.session(id), exact: true });
  const { promise, seq } = startOpen(qc, id, true);
  try {
    seedOpened(qc, id, seq, await promise);
  } catch {
    // The query keeps its error; the notice stays.
  }
  return undefined;
}

/** `Prepare worktree` (§42): an open request on demand, for a session that lost its slot while it
 * was open. A failure changes nothing else (the button stays). */
export function usePrepareWorktree(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const { promise, seq } = startOpen(qc, id, false);
      return { info: await promise, seq };
    },
    onSuccess: ({ info, seq }) => seedOpened(qc, id, seq, info),
  });
}

export function useSession(id: number | undefined) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: keys.session(id ?? -1),
    queryFn: () => fetchSessionInfo(qc, id!),
    enabled: id !== undefined,
    // `worktree_status` can change without any head movement: the user
    // checks out the right commit in an external worktree from a terminal,
    // then comes back to the browser. Refetching on focus catches exactly
    // that moment (overriding the app-wide `false` in `main.tsx`).
    refetchOnWindowFocus: true,
  });
}

/**
 * A fresh worktree-dirty flag for the delete confirmation (docs/design.md
 * §27): `null` when the fetch failed. Always asks the server instead of
 * reading a cache — the flag changes whenever the reader types in the
 * terminal, with nothing invalidating the cache, and a stale "clean" would
 * hide the warning exactly when it matters. Its own route, not `GET
 * /api/sessions/{id}`: that one stamps `last_opened_at`, so asking for a
 * confirmation that is then cancelled used to reorder the list.
 */
export async function fetchWorktreeDirty(id: number): Promise<boolean | null> {
  try {
    return (await apiGet<WorktreeDirty>(`/api/sessions/${id}/worktree-dirty`)).dirty;
  } catch {
    return null;
  }
}

/** The commit's own folds on top of its file list (docs/design.md §28): the
 * commit's `collapsed` is only ever `generated`, and nothing is written to
 * the server for it — a fold the reader makes is kept in the store
 * (`commitCollapsed`) and laid over here. */
function overlayCollapsed(files: FileEntry[], overrides: Record<string, boolean> | undefined): FileEntry[] {
  if (overrides === undefined) return files;
  return files.map((f) => (f.path in overrides && overrides[f.path] !== f.collapsed ? { ...f, collapsed: overrides[f.path]! } : f));
}

/** The session's own `/files` as query options, for a read outside a component (`useJumpToThread`
 * asks for the list before it decides where a thread is). Same key and fetch as `useFiles` in the
 * non-Commits view. */
export function sessionFilesQueryOptions(id: number): {
  queryKey: readonly unknown[];
  queryFn: () => Promise<FileEntry[]>;
} {
  return { queryKey: keys.files(id), queryFn: () => apiGet<FileEntry[]>(`/api/sessions/${id}/files`) };
}

/**
 * The file list of whatever the diff column shows (`lib/diffSource.tsx`): the
 * session's own `/files`, or, in the Commits view, the commit's `/files`
 * (docs/design.md §28) with the reader's own folds laid over it.
 *
 * `options.refetchOnMount: false` only stops the refetch at mount when the cache already has the
 * list: with no data it still fetches, and a refetch by invalidation is not stopped.
 */
export function useFiles(id: number | undefined, options?: { refetchOnMount?: boolean; enabled?: boolean }) {
  const { readOnly, commit, snapshot = null } = useDiffSource();
  // The reader's own folds: a commit's by its SHA, a snapshot's by the pair (kept across a snapshot made again, §69).
  const foldKey = readOnly ? (snapshot !== null ? snapshotFoldKey(id ?? -1, snapshot) : commit) : null;
  const overrides = useAppStore((s) => (foldKey !== null ? s.commitCollapsed[foldKey] : undefined));
  const select = useCallback((files: FileEntry[]) => overlayCollapsed(files, overrides), [overrides]);
  const scope = diffScopeOf({ commit, snapshot });
  return useQuery({
    ...(readOnly
      ? {
          queryKey: scope === null ? keys.commitFiles(id ?? -1, '') : scopedKeys.files(id ?? -1, scope),
          queryFn: () => apiGet<FileEntry[]>(`/api/sessions/${id}/${scopeRoute(scope)}/files`),
          // A snapshot made again keeps showing the files it had until the new list arrives (§69 「取り直し」).
          ...(snapshot !== null ? { placeholderData: keepPreviousData } : {}),
        }
      : sessionFilesQueryOptions(id ?? -1)),
    enabled: id !== undefined && (!readOnly || scope !== null) && options?.enabled !== false,
    // A commit's files are decided by its SHA.
    staleTime: readOnly ? Infinity : undefined,
    select: readOnly ? select : undefined,
    ...(options?.refetchOnMount === undefined ? {} : { refetchOnMount: options.refetchOnMount }),
  });
}

/**
 * `GET /api/sessions/{id}/worktree-changes/{base}/{tree}/tree-files` (docs/design.md §103): the files of a Develop snapshot's tree, for
 * `Files`. Decided by the pair of SHAs, so a snapshot made again with another tree reads again and keeps showing the old list meanwhile.
 */
export function useTreeFiles(id: number | undefined, snapshot: Snapshot | null) {
  return useQuery({
    queryKey: keys.snapshotTreeFiles(id ?? -1, snapshot ?? { base: '', tree: '' }),
    queryFn: () => apiGet<TreeFiles>(`/api/sessions/${id}/worktree-changes/${snapshot?.base}/${snapshot?.tree}/tree-files`),
    enabled: id !== undefined && snapshot !== null,
    // The list of the tree before keeps showing while the next one is read — but not another worktree's.
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === id ? previous : undefined),
    staleTime: Infinity,
  });
}

/** `GET /api/sessions/{id}/commits` (docs/design.md §28): the Commits graph's
 * list. Under `keys.session(id)`, so `head_updated` reads it again. */
export function useCommits(id: number | undefined, enabled = true) {
  return useQuery({
    queryKey: keys.commits(id ?? -1),
    queryFn: () => apiGet<CommitList>(`/api/sessions/${id}/commits`),
    enabled: enabled && id !== undefined,
    staleTime: Infinity,
  });
}

/**
 * `useFileDiff`'s query shape (key + fetcher + staleTime), without the
 * `enabled` gate — exported so `lib/useChainViewed.ts` can fetch several
 * files' diffs at once via `useQueries` (one options object per distinct
 * path) using the exact same cache entries `useFileDiff` itself reads and
 * `useSetFileState`'s optimistic update writes, rather than duplicating the
 * key/fetch shape by hand.
 */
export function fileDiffQueryOptions(
  id: number,
  path: string,
  /** The commit (a SHA) or the Develop worktree snapshot (§69) the diff is of; `null` / absent for the session's own. */
  commit?: DiffScope,
  /** Issue #52: ignore the size caps (`?force=true`), under the `*Force` keys. */
  force = false,
): { queryKey: readonly unknown[]; queryFn: () => Promise<FileDiff>; staleTime: number } {
  const query = force ? '?force=true' : '';
  if (commit) {
    return {
      queryKey: scopedKeys.diff(id, commit, path, force),
      queryFn: () => apiGet<FileDiff>(`/api/sessions/${id}/${scopeRoute(commit)}/diff/${encodePathSegments(path)}${query}`),
      staleTime: Infinity, // decided by the commit's SHA (a snapshot's pair of SHAs)
    };
  }
  return {
    queryKey: force ? keys.fileDiffForce(id, path) : keys.fileDiff(id, path),
    queryFn: () => apiGet<FileDiff>(`/api/sessions/${id}/diff/${encodePathSegments(path)}${query}`),
    staleTime: Infinity, // a file's diff is immutable until the session's head changes
  };
}

export function useFileDiff(id: number | undefined, path: string | undefined, enabled = true, force = false) {
  const { readOnly, commit, snapshot = null } = useDiffSource();
  const scope = diffScopeOf({ commit, snapshot });
  return useQuery({
    ...fileDiffQueryOptions(id ?? -1, path ?? '', scope, force),
    // Commits with no commit chosen yet must not fall back to the session's cache.
    ...(readOnly && !scope
      ? { queryKey: readOnlyKey(true, force ? keys.fileDiffForce(id ?? -1, path ?? '') : keys.fileDiff(id ?? -1, path ?? '')) }
      : {}),
    // A snapshot made again keeps showing the file's last diff until the new one arrives (§69 「取り直し」).
    ...(snapshot !== null ? { placeholderData: keepPreviousData } : {}),
    enabled: id !== undefined && path !== undefined && enabled && (!readOnly || scope !== null),
  });
}

/**
 * M4 #128, docs/design.md §19 "mermaid": collapses every mermaid block's
 * own per-line `units` into one (`lib/renderedComments.ts`'s
 * `collapseMermaidRows`) — `useRenderedDiff`'s own `select`, below, hoisted
 * to a module-level function rather than an inline arrow so its identity is
 * stable across renders (an inline `select` is a fresh function every call,
 * which defeats TanStack Query's own memoization of the selected result —
 * it would re-run `collapseMermaidRows` over EVERY row on every render of
 * every `useRenderedDiff` caller, not just when the underlying query data
 * actually changes). Runs against the raw cached `data` for every observer
 * independently, so defining it once, here — rather than in either caller —
 * is what keeps `RenderedDiff.tsx` (`enabled: true`, the one that actually
 * fetches) and `FileDiffSection.tsx` (`enabled: false`, a read-only view of
 * the SAME cached query) in sync: both need to see the IDENTICAL collapsed
 * shape, or a thread anchored on a mermaid block's fence line can resolve
 * to two different units depending on which one asks
 * (`collapseMermaidRows`'s own doc has the full story).
 */
function selectRenderedDiff(data: RenderedDiffResponse): RenderedDiffResponse {
  return { ...data, rows: collapseMermaidRows(data.rows) };
}

/** `useRenderedDiff`'s query shape without the hook-only parts (`enabled`, `placeholderData`, `select`). */
export function renderedDiffQueryOptions(id: number, path: string, scope: DiffScope | null, readOnly: boolean) {
  return {
    queryKey: scope ? scopedKeys.rendered(id, scope, path) : readOnlyKey(readOnly, keys.renderedDiff(id, path)),
    queryFn: () =>
      apiGet<RenderedDiffResponse>(
        scope ? `/api/sessions/${id}/${scopeRoute(scope)}/rendered/${encodePathSegments(path)}` : `/api/sessions/${id}/rendered/${encodePathSegments(path)}`,
      ),
    staleTime: Infinity,
  };
}

/**
 * M4 "Markdown" k3 (#37, docs/design.md §19 "レンダー差分"): the rendered
 * (block-level) split diff for one Markdown file — `FileDiffSection.tsx`'s
 * `enabled` gate is `rendered mode on AND the file is Markdown`
 * (`lib/paths.ts`'s `isMarkdownPath`), so a Go session (or a Markdown file
 * with the raw toggle picked) never issues this request at all. Same
 * `staleTime: Infinity` convention as `useFileDiff` — immutable until the
 * session's head changes, at which point the head reconcile drops it via
 * the shared `keys.session(id)` prefix. `select: selectRenderedDiff` (above)
 * is what every caller (`RenderedDiff.tsx`, `FileDiffSection.tsx`) actually
 * reads from `.data`.
 */
export function useRenderedDiff(id: number | undefined, path: string | undefined, enabled: boolean) {
  const { readOnly, commit, snapshot = null } = useDiffSource();
  const scope = diffScopeOf({ commit, snapshot });
  return useQuery({
    ...renderedDiffQueryOptions(id ?? -1, path ?? '', scope, readOnly),
    ...(snapshot !== null ? { placeholderData: keepPreviousData } : {}),
    enabled: id !== undefined && path !== undefined && enabled && (!readOnly || scope !== null),
    select: selectRenderedDiff,
  });
}

/**
 * Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "取得"): one
 * file's `since_viewed` declarations' diff against their saved
 * `viewed_text` — fetched ALONGSIDE `useFileDiff` (not gated on it, so it
 * starts at the same time) by whichever `since_viewed` unit(s) the file
 * list's own `DeclSummary`s already flagged, from `FileDiffSection.tsx`.
 * `staleTime: Infinity`, same convention as `useFileDiff`/`useRenderedDiff` —
 * immutable until the session's head changes (the head reconcile drops it
 * via the shared `keys.session(id)` prefix), or until a Viewed PUT for this
 * path explicitly discards it (`useSetFileState`'s own `onSuccess`, below —
 * a unit just marked Viewed is no longer `since_viewed` regardless of what
 * this cache still holds for it).
 *
 * Never 404s in the UI even when the server route does (a path not in the
 * diff at all): `enabled` is only ever `true` for a path the file list
 * already knows is in the diff, so that case shouldn't arise in practice —
 * and if it somehow did, `FileDiffSection.tsx` simply treats the resulting
 * `isError` the same as any other failure (fall back to the base diff, no
 * toggle — docs/design.md §6's own "取得に失敗したら base との差分で出す").
 */
export function sinceViewedQueryOptions(id: number, path: string) {
  return {
    queryKey: keys.sinceViewed(id, path),
    queryFn: () => apiGet<SinceViewedResponse>(`/api/sessions/${id}/since-viewed/${encodePathSegments(path)}`),
    staleTime: Infinity,
  };
}

export function useSinceViewedDiff(id: number | undefined, path: string | undefined, enabled: boolean) {
  const readOnly = useDiffSource().readOnly;
  return useQuery({
    ...sinceViewedQueryOptions(id ?? -1, path ?? ''),
    queryKey: readOnlyKey(readOnly, keys.sinceViewed(id ?? -1, path ?? '')),
    // A commit has no "since viewed" (docs/design.md §28 "読むだけ").
    enabled: id !== undefined && path !== undefined && enabled && !readOnly,
  });
}

/** How long a `pending` call-marks answer waits before the next ask (docs/design.md §72). */
export const CALL_MARKS_RETRY_MS = 1_500;
/** How long after a failed read the next ask comes; doubles with each failure in a row, up to the cap. */
export const CALL_MARKS_ERROR_RETRY_MS = 5_000;
const CALL_MARKS_ERROR_RETRY_MAX_MS = 60_000;

/** The re-ask interval a call-marks read decides: `pending` asks again after 1.5s, a failure (a
 * passing 500) after 5s, 10s, ... up to a minute, `ready` / `unavailable` never. */
export function callMarksRefetchInterval(data: CallMarksResponse | undefined, failures = 0): number | false {
  if (failures > 0) return Math.min(CALL_MARKS_ERROR_RETRY_MS * 2 ** (failures - 1), CALL_MARKS_ERROR_RETRY_MAX_MS);
  return data?.state === 'pending' ? CALL_MARKS_RETRY_MS : false;
}

/** Failures in a row per call-marks query (`session:path`): `QueryState.errorUpdateCount` is not reset by a
 * success, so the backoff counts for itself. A success resets it. */
const callMarksFailures = new Map<string, number>();
const callMarksFailureKey = (id: number, path: string) => `${id}\u0000${path}`;

/** How many mounted `useCallMarks` hooks read each file (`session:path`; a body and its peek cards share
 * one query, docs/design.md §10 「カードの中の呼び出しの印」). The failure count is forgotten only when the
 * last one goes away. */
const callMarksReaders = new Map<string, number>();

/** `pending` answers in a row per call-marks query (`session:path`); a failed read between two does
 * not break the row. */
const callMarksPendings = new Map<string, number>();

/** Forgets the counts of a file (its last reader went away, or the file changed). */
function forgetCallMarksCounts(id: number | undefined, path: string | undefined) {
  if (id === undefined || path === undefined) return;
  callMarksFailures.delete(callMarksFailureKey(id, path));
  callMarksPendings.delete(callMarksFailureKey(id, path));
}

export function callMarksQueryOptions(id: number, path: string) {
  return {
    queryKey: keys.callMarks(id, path),
    queryFn: async ({ client }: { client: QueryClient }) => {
      try {
        const res = await apiGet<CallMarksResponse>(`/api/sessions/${id}/call-marks?${new URLSearchParams({ path }).toString()}`);
        const counted = callMarksFailureKey(id, path);
        callMarksFailures.delete(counted);
        if (res.state === 'pending') {
          const pendings = (callMarksPendings.get(counted) ?? 0) + 1;
          callMarksPendings.set(counted, pendings);
          if (pendings >= 2) refetchLspStatusForCallMarks(client, id, pendings === 2 ? LSP_STATUS_FRESH_MS : LSP_STATUS_STILL_PENDING_MS);
        } else {
          callMarksPendings.delete(counted);
        }
        return res;
      } catch (err) {
        const k = callMarksFailureKey(id, path);
        callMarksFailures.set(k, (callMarksFailures.get(k) ?? 0) + 1);
        throw err;
      }
    },
    staleTime: Infinity,
    retry: false,
    refetchInterval: (query: { state: { data: CallMarksResponse | undefined; status: string } }) =>
      callMarksRefetchInterval(query.state.data, query.state.status === 'error' ? (callMarksFailures.get(callMarksFailureKey(id, path)) ?? 1) : 0),
  };
}

/** Every file's call marks of session `id`: a mark's Viewed comes from ANOTHER file's declaration,
 * so a Viewed change anywhere re-reads them all. A file answered `unavailable` is left alone (its
 * Viewed does not matter, and it would only ask the server again for nothing) unless
 * `includeUnavailable` (a language server's state changed, which is what makes it available). The
 * queries nobody observes (files far from the viewport) are only marked stale: no request. */
export function invalidateCallMarks(qc: QueryClient, id: number, includeUnavailable = false): Promise<void> {
  if (includeUnavailable) return qc.invalidateQueries({ queryKey: ['session', id, 'callMarks'] });
  return qc.invalidateQueries({
    predicate: (query) => {
      const key = query.queryKey;
      if (key[0] !== 'session' || key[1] !== id || key[2] !== 'callMarks') return false;
      return includeUnavailable || (query.state.data as CallMarksResponse | undefined)?.state !== 'unavailable';
    },
  });
}

/** Resets the remembered `definition` / `implementation` answers of session `id` (every session when
 * `id` is omitted): the candidates carry `viewed` / `changed_since_viewed` for the picker's call marks
 * (docs/design.md §10 「定義が複数あるとき」), and `staleTime: Infinity` would show the old state when the
 * same call opens its list again. A query nobody observes is removed from the cache (`reset` would leave
 * it empty and, having cleared its GC timer, never collected; the next click asks again and never reads
 * the old state). One being read is reset: read again on the spot, and, if still in flight (a click
 * waiting for a starting language server), cancelled and restarted instead of being left pending
 * (`remove` would leave its observer on a destroyed pending query). A commit's answers
 * (`['commit', ...]`) carry no Viewed (always null), so they stay; a Develop snapshot's
 * (`['session', id, 'lsp', 'definition', ..., 'snapshot', ...]`) match too and are only read again. */
export function resetLspPickerAnswers(qc: QueryClient, id?: number): void {
  const matches = (query: Query): boolean => {
    const key = query.queryKey as unknown[];
    if (key[0] !== 'session' || typeof key[1] !== 'number' || (id !== undefined && key[1] !== id)) return false;
    return key[2] === 'lsp' && (key[3] === 'definition' || key[3] === 'implementation');
  };
  qc.removeQueries({ predicate: (query) => matches(query) && query.getObserversCount() === 0 });
  void qc.resetQueries({ predicate: matches });
}

/** Whether `useCallMarks` makes a request: the one place that decides it (the file header's mark asks too). */
export function useCallMarksActive(id: number | undefined, path: string | undefined, enabled: boolean): boolean {
  const readOnly = useDiffSource().readOnly;
  // Asked from outside too (§96); `callMarks` is off only where code navigation is not offered at all.
  const offered = useCan('callMarks');
  return id !== undefined && path !== undefined && enabled && !readOnly && offered && readsCalls(path);
}

/**
 * docs/design.md §72: the marks dots of `path`'s changed lines. Off (and no request) for a
 * commit / Develop Changes (`readOnly`), for a file the server reads no calls of (`readsCalls`) and
 * while `enabled` is false (the body passes `nearViewport || isSelected`; a peek card's reader, true).
 * Asked again 1.5s after a
 * `pending` and after a failure (see `callMarksRefetchInterval`); read again when a language
 * server's state changes (`useCallMarksLspWatch`).
 */
export function useCallMarks(id: number | undefined, path: string | undefined, enabled: boolean, options?: CallMarksReaderOptions) {
  const active = useCallMarksActive(id, path, enabled);
  // The count of failures in a row lives only as long as a file is shown (a query kept in the cache
  // past that is read again on return, from 5s): until its last reader (a mounted
  // hook, enabled or not) goes away.
  useEffect(() => {
    if (id === undefined || path === undefined) return;
    const k = callMarksFailureKey(id, path);
    callMarksReaders.set(k, (callMarksReaders.get(k) ?? 0) + 1);
    return () => {
      const left = (callMarksReaders.get(k) ?? 1) - 1;
      if (left > 0) {
        callMarksReaders.set(k, left);
        return;
      }
      callMarksReaders.delete(k);
      forgetCallMarksCounts(id, path);
    };
  }, [id, path]);
  return useQuery({
    ...callMarksQueryOptions(id ?? -1, path ?? ''),
    enabled: active,
    // A peek card (`CARD_READER_OPTIONS`): a reader added to a query in error must not ask at once.
    ...options,
  });
}

type CallMarksReaderOptions = Pick<UseQueryOptions<CallMarksResponse>, 'retryOnMount' | 'refetchOnMount'>;

/** A peek card's reader (docs/design.md §10 「カードの中の呼び出しの印」): joining a query that is in error
 * (`retryOnMount: false` covers one that never had data; `refetchOnMount` the one that has, which
 * `isInvalidated` would read at once) asks nothing, the body's own timer does. An invalidated query that
 * is not in error is read as before. Only effective when the reader MOUNTS (`setOptions` of a live
 * observer ignores both), so a card draws it as a component of its own (`PeekPanel`'s `CardCallMarksReader`). */
const CARD_READER_OPTIONS: CallMarksReaderOptions = {
  retryOnMount: false,
  refetchOnMount: (query) => query.state.status !== 'error',
};

/** The reader of a peek card: asks (as the body does) and counts as a reader of the file's failures. Draws nothing. */
export function useCardCallMarksReader(id: number, path: string) {
  useCallMarks(id, path, true, CARD_READER_OPTIONS);
}

/** The cached marks of a peek card's file, never asking (`enabled: false`: not a reader, not counted): the card's
 * `CardCallMarksReader` asks. `undefined` unless `active` (a body cut from the diff), and in a commit / Develop Changes. */
export function useCardCallMarksData(id: number, path: string, active: boolean): CallMarksResponse | undefined {
  const readOnly = useDiffSource().readOnly;
  const data = useQuery({ ...callMarksQueryOptions(id, path), enabled: false }).data;
  return active && !readOnly && readsCalls(path) ? data : undefined;
}

/** What of `lsp/status` decides whether a language server can answer `definition`: every language's state and its warning kind (a failed import changes the answers). */
export function lspStatusSignature(status: LspStatusResponse | undefined): string | undefined {
  if (!status) return undefined;
  const languages = Object.entries(status.languages)
    .map(([lang, l]) => `${lang}:${l.enabled ? 1 : 0}:${l.state}:${l.warning?.kind ?? ''}`)
    .sort()
    .join(',');
  return `${status.enabled ? 1 : 0}|${status.worktree_unassigned ? 1 : 0}|${status.preparing ? 1 : 0}|${languages}`;
}

/**
 * The one watcher of a session (called where the session's `lsp/status` is read, not per file): when
 * a language server's state changes (it came up, a failure was fixed, trust was given), every file's
 * call marks are read again. A file far from the viewport is only marked stale and reads when it comes
 * near, so a change while it was away is not lost. The first status read is no change.
 */
export function useCallMarksLspWatch(id: number | undefined, status: LspStatusResponse | undefined) {
  const qc = useQueryClient();
  const signature = lspStatusSignature(status);
  const last = useRef<{ id: number | undefined; signature: string | undefined }>({ id, signature });
  useEffect(() => {
    const before = last.current;
    last.current = { id, signature };
    if (id === undefined || before.id !== id || before.signature === undefined || signature === undefined || before.signature === signature) return;
    void invalidateCallMarks(qc, id, true);
  }, [qc, id, signature]);
}

/**
 * Writes an `AllDiffsResponse` into `qc`'s `fileDiff`/`renderedDiff` caches
 * for `id`, one entry per file — but ONLY into a key that isn't already
 * cached. A pure function of `(qc, id, data, currentHeadSha)` (no hook, no
 * `id === undefined` guard: the caller only ever has a `data` to pass once a
 * fetch actually resolved, at which point `id` is necessarily defined too)
 * so `queries.test.ts` can drive it directly against a real `QueryClient`
 * rather than mounting a component.
 *
 * Never overwriting an existing key matters because this response merely
 * reflects state as of its OWN fetch time: a file the reader had already
 * opened — and, on top of that, possibly an optimistic Viewed update just
 * applied via `useSetFileState` — must not be clobbered by an older-or-equal
 * snapshot arriving from `/diffs`.
 *
 * `currentHeadSha`, when given, is the session's CURRENT `head_sha`
 * (`SessionInfo.head_sha`) at the moment this is called — a file whose own
 * `diff.head_sha` doesn't match is skipped entirely (neither cache entry is
 * written for it), since a push can land between `/diffs`' request going
 * out and its response coming back: even when that race doesn't outright
 * cancel the fetch (`useAllDiffs`'s own `signal` check), the response's
 * per-file content is simply stale relative to what the rest of the app is
 * already showing for this session. `undefined` (the caller couldn't look
 * the current head up) skips this check entirely, same as before.
 */
export function seedDiffCaches(
  qc: QueryClient,
  id: number,
  data: AllDiffsResponse,
  currentHeadSha?: string,
  commit?: DiffScope,
): void {
  for (const file of data.files) {
    if (currentHeadSha !== undefined && file.diff.head_sha !== currentHeadSha) continue;
    const diffKey = commit ? scopedKeys.diff(id, commit, file.path) : keys.fileDiff(id, file.path);
    if (qc.getQueryData(diffKey) === undefined) {
      qc.setQueryData(diffKey, file.diff);
    }
    if (file.rendered) {
      const renderedKey = commit ? scopedKeys.rendered(id, commit, file.path) : keys.renderedDiff(id, file.path);
      if (qc.getQueryData(renderedKey) === undefined) {
        qc.setQueryData(renderedKey, file.rendered);
      }
    }
  }
}

/**
 * `GET /api/sessions/{id}/diffs` (docs/design.md §20
 * "検索"): every changed file's `FileDiff` (+ rendered diff for Markdown) in
 * one request — what `lib/useSearch.ts` builds its search index from,
 * rather than issuing one `useFileDiff`/`useRenderedDiff` per file.
 * `enabled` is the caller's own gate (`useSearch`: the search bar open AND
 * the query non-empty — no point fetching every file's diff just because
 * the bar is open with nothing typed yet). `staleTime: Infinity`, same
 * convention as `useFileDiff`/`useRenderedDiff` — immutable until the
 * session's head changes, at which point the head reconcile drops it via
 * the shared `keys.session(id)` prefix.
 *
 * `seedDiffCaches` runs INSIDE `queryFn`, right after the fetch resolves —
 * not in a `useEffect` watching `query.data` — so it runs exactly once per
 * actual network response, regardless of how many times (or components)
 * this hook itself re-renders/re-mounts while that same cached response is
 * being read.
 *
 * A push landing WHILE this fetch is in flight is a real race
 * (`seedDiffCaches`'s own doc has the full reasoning): `signal` (TanStack's
 * own per-fetch `AbortSignal`, threaded into `apiGet` so the underlying HTTP
 * request itself aborts once a newer fetch for this same query supersedes
 * it) handles the common case — an aborted `fetch()` rejects, so `queryFn`
 * throws before ever reaching `seedDiffCaches`. `signal.aborted`, checked
 * again right before calling it, is belt-and-braces for the narrow case
 * where the response still resolved anyway (a fetch already fully buffered
 * by the time the abort fires). Neither of those catches a push that DOESN'T
 * cancel this particular fetch at all (this call is still the CURRENT one
 * from TanStack's own point of view) but whose response nonetheless reflects
 * pre-push state — `seedDiffCaches`'s own `currentHeadSha` check (looked up
 * from `keys.session(id)`'s cache, if it's there) is what catches that.
 */
export function useAllDiffs(id: number | undefined, enabled: boolean) {
  const qc = useQueryClient();
  const { readOnly, commit, snapshot = null } = useDiffSource();
  const scope = diffScopeOf({ commit, snapshot });
  return useQuery({
    queryKey: scope ? scopedKeys.allDiffs(id ?? -1, scope) : readOnlyKey(readOnly, keys.allDiffs(id ?? -1)),
    queryFn: async ({ signal }) => {
      // Only ever invoked while `enabled` (id !== undefined) — see the
      // `enabled` option below.
      if (scope) {
        // docs/design.md §28: the commit's own `/diffs`; its files carry the
        // commit as `head_sha`, which is what the seeding checks against.
        // A snapshot's (§69) carry the tree's SHA, which is not checked here: the pair is the key.
        const data = await apiGet<AllDiffsResponse>(`/api/sessions/${id}/${scopeRoute(scope)}/diffs`, signal);
        if (!signal.aborted) seedDiffCaches(qc, id as number, data, isSnapshotScope(scope) ? undefined : scope, scope);
        return data;
      }
      const data = await apiGet<AllDiffsResponse>(`/api/sessions/${id}/diffs`, signal);
      if (!signal.aborted) {
        const currentHeadSha = qc.getQueryData<SessionInfo>(keys.session(id as number))?.head_sha;
        seedDiffCaches(qc, id as number, data, currentHeadSha);
      }
      return data;
    },
    enabled: enabled && id !== undefined && (!readOnly || scope !== null),
    staleTime: Infinity,
  });
}

/**
 * Whether `useAllDiffs`'s own cache entry has been invalidated by a push
 * (a head change — the head reconcile) since it was last fetched. NOT the
 * same as reading a `useAllDiffs(...)` result's own `isStale` — a query
 * OBSERVER built with `enabled: false` always reports `isStale: false` in
 * TanStack Query v5, regardless of the underlying query's real invalidation
 * state (the staleness check an observer performs only actually runs while
 * it's active/enabled). `lib/useSearch.ts`'s own instance hits this while
 * the bar is closed (its `useAllDiffs` call is `enabled: false` then too) —
 * reading the query CLIENT's own state directly (`getQueryState`, which has
 * no such bug) is the fix, and works identically whether or not the
 * observer asking happens to be enabled right now.
 */
export function isAllDiffsInvalidated(qc: QueryClient, id: number | undefined, commit?: DiffScope): boolean {
  // A commit's diffs are decided by its SHA (a snapshot's by its pair, §69) and are never invalidated.
  if (id === undefined || commit) return false;
  return qc.getQueryState(keys.allDiffs(id))?.isInvalidated ?? false;
}

/**
 * A preview of a PR (title, base/head) for `NewSessionForm`, shown while
 * the user is still typing a PR number and hasn't created the session yet.
 * `retry: false` since a bad/private/nonexistent PR number is an expected,
 * not transient, failure — retrying it just delays showing the error. The
 * caller (`NewSessionForm`) debounces `number` itself so typing doesn't
 * fire a request per keystroke; `staleTime: 30_000` on top of that means
 * re-typing (or clearing and retyping) the same number within 30s of a
 * previous lookup doesn't refetch it either.
 */
export function usePullRequestPreview(repoId: number | undefined, prNumber: number | undefined) {
  return useQuery({
    queryKey: keys.pullRequestPreview(repoId ?? -1, prNumber ?? -1),
    queryFn: () => apiGet<PullRequestPreview>(`/api/repos/${repoId}/pulls/${prNumber}`),
    enabled: repoId !== undefined && prNumber !== undefined,
    retry: false,
    staleTime: 30_000,
  });
}

/**
 * `GET /api/repos/{id}/worktrees` (Issue #49, docs/design.md §1 「既存
 * worktree の提案」) — fetched once when a repo is selected in the
 * new-session form; matching against what is typed happens in the web
 * (`matchWorktrees`). `refetchOnMount: 'always'` so each form open sees
 * worktrees created since; a failure just yields no suggestions
 * (`retry: false`).
 */
export function useRepoWorktrees(repoId: number | undefined) {
  return useQuery({
    queryKey: keys.repoWorktrees(repoId ?? -1),
    queryFn: () => apiGet<WorktreeSuggestion[]>(`/api/repos/${repoId}/worktrees`),
    enabled: repoId !== undefined,
    retry: false,
    refetchOnMount: 'always',
  });
}

/**
 * `GET /api/repos/{id}/branch-pull` (Issue #461, docs/design.md §1 「PR のある
 * ブランチの提案」) — the open PR of the new-session form's Local branch.
 * Asked when the (repo, trimmed branch name) key changes, and not again while
 * the form keeps watching the same key (`staleTime: Infinity`: focus and
 * re-renders never re-ask). Nothing is kept once the form is gone
 * (`gcTime: 0`), so reopening it asks again for a fresh `session_id`; going
 * A -> B -> A asks A again too. `refetchOnMount` can't do this: the form
 * mounts with no branch, so the key changes later.
 * A failure (401 / 502) yields no hint (`retry: false`).
 */
export function useBranchPull(repoId: number | undefined, branch: string, enabled: boolean) {
  const name = branch.trim();
  return useQuery({
    queryKey: keys.branchPull(repoId ?? -1, name),
    queryFn: () =>
      apiGet<BranchPullResponse>(
        `/api/repos/${repoId}/branch-pull?branch=${encodeURIComponent(name)}`,
      ),
    enabled: enabled && repoId !== undefined && name !== '',
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
}

/**
 * `GET /api/repos/{id}/pulls` (Issue #81) — the new-session form's PR
 * picker's dialog (`PullRequestPickerDialog`), opened from the PR number
 * field while a repo is selected and Target is `Pull request`. `refetchOnMount: 'always'`: a genuine form
 * open should always show a fresh list (a PR could have been merged, or a
 * session created for one, since the form was last open) — this forces that
 * regardless of `staleTime` the moment the form itself (re-)mounts.
 * `staleTime: 15_000`, not `0`: swapping the Repository `<select>` re-keys
 * this query per `repoId` (`keys.pullRequestPicker`), and each arrow-key
 * step fires its own `change` event — without a `staleTime`, bouncing
 * through a few repos means a GitHub round trip (two searches each) per
 * step; 15s lets flipping back to a repo already seen this form-open reuse
 * that cache instead, while the query key changing (not a fresh mount) is
 * what `refetchOnMount` doesn't govern, so this doesn't fight the "always
 * fresh on open" goal above. `refetchOnWindowFocus` is left at the app-wide
 * default (`false` — see `main.tsx`) since the picker only matters while the
 * form is actually open, not in the background. `retry: false` so a GitHub
 * hiccup settles into `isError` quickly — the caller shows a muted line and
 * points at the dialog's input (a number typed there is still usable)
 * rather than leaving the picker spinning.
 */
export function usePullRequestPicker(repoId: number | undefined) {
  return useQuery({
    queryKey: keys.pullRequestPicker(repoId ?? -1),
    queryFn: () => apiGet<PullRequestPickerResponse>(`/api/repos/${repoId}/pulls`),
    enabled: repoId !== undefined,
    staleTime: 15_000,
    refetchOnMount: 'always',
    retry: false,
  });
}

/**
 * `GET /api/repos/{id}/pulls/search` (Issue #432, docs/design.md §1 「PR の検索」): the
 * dialog's search state, 25 rows a page, `Load more` passing the previous page's
 * `end_cursor` as `after`. `q` is the (settled) string the user typed; the server
 * fixes the scope. `staleTime: 15_000` and `retry: false` as `usePullRequestPicker`
 * (a failure settles into `isError` and the dialog shows one line).
 */
export function usePullRequestSearch(repoId: number | undefined, q: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: keys.pullRequestSearch(repoId ?? -1, q),
    queryFn: ({ pageParam, signal }) => {
      const after = pageParam ? `&after=${encodeURIComponent(pageParam)}` : '';
      return apiGet<PullRequestSearchResponse>(
        `/api/repos/${repoId}/pulls/search?q=${encodeURIComponent(q)}${after}`,
        signal,
      );
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.end_cursor,
    enabled: enabled && repoId !== undefined,
    staleTime: 15_000,
    refetchOnMount: 'always',
    // The previous string's rows stay on screen (dimmed) until the new ones arrive.
    placeholderData: keepPreviousData,
    retry: false,
  });
}

/** `GET /api/repos/{id}/labels?query=` — the Label dropdown's candidates (Issue #432). */
export function useRepoLabelCandidates(repoId: number | undefined, query: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.repoLabelCandidates(repoId ?? -1, query),
    queryFn: ({ signal }) =>
      apiGet<{ labels: RepoLabelCandidate[] }>(`/api/repos/${repoId}/labels?query=${encodeURIComponent(query)}`, signal),
    enabled: enabled && repoId !== undefined,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

/** Which people `useRepoUserCandidates` lists: Author takes `mentionable`, Assignee `assignable`. */
export type UserCandidateRole = 'mentionable' | 'assignable';

/** `GET /api/repos/{id}/users?role=&query=` — the Author / Assignee dropdowns' candidates (Issue #432). */
export function useRepoUserCandidates(repoId: number | undefined, role: UserCandidateRole, query: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.repoUserCandidates(repoId ?? -1, role, query),
    queryFn: ({ signal }) =>
      apiGet<{ users: RepoUserCandidate[] }>(
        `/api/repos/${repoId}/users?role=${role}&query=${encodeURIComponent(query)}`,
        signal,
      ),
    enabled: enabled && repoId !== undefined,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

/** How often `useReviewRequests` reads the server's cached search (docs/design.md §45: the server
 * itself searches GitHub every 2 minutes, so this costs no GitHub calls). */
export const REVIEW_REQUESTS_INTERVAL_MS = 30_000;

/** A `?refresh=1` the query owes: set by `refreshReviewRequests`, cleared when a refresh fetch
 * succeeds or fails for real (not when it is aborted). While it is set, every `queryFn` run adds
 * `?refresh=1`, so a refresh cancelled by an invalidate or a Dismiss's `cancelQueries` is not lost.
 * Module state because react-query has no per-fetch argument. */
let reviewRequestsRefreshOwed = false;
/** Numbers the `queryFn` runs, so a cancelled older run's cleanup cannot clear a newer run's state. */
let reviewRequestsFetchSeq = 0;
/** The run number of the `?refresh=1` fetch in flight, if any: a second request for a refresh
 * (focus, then the dialog) keeps it instead of restarting it. */
let reviewRequestsRefreshSeq: number | null = null;
/** When `refreshReviewRequests` last started one (`performance.now()`, which a clock change cannot move); what the focus throttle reads. */
let reviewRequestsLastRefreshAt = Number.NEGATIVE_INFINITY;

/** Focus refreshes are skipped within this long of the last refresh (docs/design.md §45): focus
 * and `visibilitychange` come in bursts (clicking between the terminal and this window), and each
 * refresh is a GitHub search. The dialog opening ignores it. */
export const REVIEW_REQUESTS_FOCUS_REFRESH_MIN_MS = 15_000;

/** Test only: forgets the module state above, which would otherwise carry over between tests. */
export function resetReviewRequestsRefreshForTest(): void {
  reviewRequestsRefreshOwed = false;
  reviewRequestsFetchSeq = 0;
  reviewRequestsRefreshSeq = null;
  reviewRequestsLastRefreshAt = Number.NEGATIVE_INFINITY;
}

/**
 * Reads `GET /api/review-requests?refresh=1` into the one `useReviewRequests` query (docs/design.md
 * §45 「取り直すタイミング」): the server searches GitHub now instead of answering from its cache.
 * Used when the window gains focus (`useReviewRequests`) and when the dialog opens (`App.tsx`).
 *
 * It goes through the query's own `queryFn`, so it is the same fetch the 30-second poll and the
 * invalidates share. The refresh is owed until a refresh fetch finishes: `cancelRefetch` drops a
 * plain fetch in flight (its answer would be the older, cached one; react-query only does this when
 * there is data already), and if the query is cancelled meanwhile, or a plain fetch could not be
 * dropped, the next fetch still carries `?refresh=1`. A refresh already in flight is kept.
 */
export function refreshReviewRequests(qc: QueryClient): void {
  reviewRequestsLastRefreshAt = performance.now();
  if (reviewRequestsRefreshSeq !== null) return;
  reviewRequestsRefreshOwed = true;
  const options = { queryKey: keys.reviewRequests(), exact: true } as const;
  const hadData = qc.getQueryData(keys.reviewRequests()) !== undefined;
  void qc.refetchQueries(options, { cancelRefetch: true }).then(() => {
    // The first fetch (no data yet) cannot be cancelled, so it joined as a plain one: go again.
    // (With data, an abort by a Dismiss's `cancelQueries` must stay cancelled until the next fetch.)
    if (!hadData && reviewRequestsRefreshOwed && reviewRequestsRefreshSeq === null) {
      return qc.refetchQueries(options, { cancelRefetch: true });
    }
  });
}

/**
 * `GET /api/review-requests` (Issue #497, docs/design.md §34 「取り直すタイミング」, §45): the PRs
 * with a review requested from the viewer across every registered repo — the header chip, its dialog
 * and the Dock badge all read this ONE query, which `App.tsx` owns (a second observer would add a
 * second timer).
 *
 * Read every 30 seconds, in the background too (the Dock badge is for noticing while another app is
 * in front): the server answers from its own 2-minute search, without calling GitHub. When the window
 * gains focus (not within 15 seconds of the last refresh), and when the dialog opens (`App.tsx`),
 * `refreshReviewRequests` asks for `?refresh=1`;
 * `createSessionMutationOptions` and `useSubmitReview` (Issue #797) invalidate it without. A failed
 * refetch keeps the last `data` (react-query's default), so the chip keeps
 * showing the previous count; with no data yet there is no chip and no badge.
 * `retry: false`: the next tick is the retry, and a 401/502 is not transient
 * on that scale.
 *
 * Nothing here refreshes the session list for a session the server created by itself (§45): it
 * shows within `useSessions`' own 30-second poll.
 */
export function useReviewRequests() {
  const qc = useQueryClient();
  // Not `focusManager`: it does notify on every focus while the page is visible, but this needs a
  // `refresh=1` fetch and the 15-second throttle rather than a plain refetch (§45).
  useEffect(() => {
    const onFocus = () => {
      if (performance.now() - reviewRequestsLastRefreshAt < REVIEW_REQUESTS_FOCUS_REFRESH_MIN_MS) return;
      refreshReviewRequests(qc);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') onFocus();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [qc]);
  return useQuery({
    queryKey: keys.reviewRequests(),
    queryFn: async ({ signal }) => {
      const seq = ++reviewRequestsFetchSeq;
      if (!reviewRequestsRefreshOwed) return apiGet<ReviewRequestsResponse>('/api/review-requests', signal);
      reviewRequestsRefreshSeq = seq;
      try {
        const data = await apiGet<ReviewRequestsResponse>('/api/review-requests?refresh=1', signal);
        if (reviewRequestsFetchSeq === seq) reviewRequestsRefreshOwed = false;
        return data;
      } catch (err) {
        // An abort keeps the debt (the next fetch pays it); a real failure (401 / 502) settles it,
        // or every later plain fetch would keep asking for a refresh.
        if (!signal.aborted && reviewRequestsFetchSeq === seq) reviewRequestsRefreshOwed = false;
        throw err;
      } finally {
        if (reviewRequestsRefreshSeq === seq) reviewRequestsRefreshSeq = null;
      }
    },
    refetchInterval: REVIEW_REQUESTS_INTERVAL_MS,
    refetchIntervalInBackground: true,
    // Focus is handled above (it must refresh, not just refetch).
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/** The mutation key both review-request writes share: the cache is only
 * refetched once the LAST of them settles (see `settleReviewRequestWrite`). */
const REVIEW_REQUEST_WRITE_KEY = ['reviewRequestWrite'] as const;

/** Every write ends with an invalidate (a failure's rollback and the server's
 * own truth both come from the refetch) — but not while another write is still
 * in flight: that refetch could land before the other write and wipe its
 * optimistic change, and the other write's own settle refetches anyway. */
function settleReviewRequestWrite(qc: QueryClient) {
  if (qc.isMutating({ mutationKey: REVIEW_REQUEST_WRITE_KEY }) <= 1) {
    void qc.invalidateQueries({ queryKey: keys.reviewRequests() });
  }
}

/**
 * `PUT /api/review-requests/dismissed` (Issue #532, docs/design.md §34
 * 「ダイアログ」): Dismiss / Restore one row. Optimistic: the cached row flips
 * at once (a Dismissed row is not new), and on failure only THAT row goes back
 * to what it was — not a snapshot of the whole list, which would also undo a
 * different row's write made in the meantime. In-flight refetches are
 * cancelled first so a stale response cannot overwrite the change (a cancelled
 * `?refresh=1` stays owed to the next fetch, see `refreshReviewRequests`). A fetch
 * that STARTS during the write (poll, focus, a session creation's invalidate)
 * can still land before it and flash the old state: accepted, since a plain GET
 * only reads the server's memory (§45) and the local write is quick, a
 * `?refresh=1` one waits for a GitHub search, and the last settle's invalidate
 * fixes whatever remains.
 */
export function dismissReviewRequestMutationOptions(qc: QueryClient) {
  return {
    mutationKey: REVIEW_REQUEST_WRITE_KEY,
    mutationFn: (body: ReviewRequestDismissBody) => putReviewRequestDismissed(body),
    onMutate: async (body: ReviewRequestDismissBody) => {
      await qc.cancelQueries({ queryKey: keys.reviewRequests() });
      const row = qc
        .getQueryData<ReviewRequestsResponse>(keys.reviewRequests())
        ?.items.find((i) => reviewRequestKey(i) === reviewRequestKey(body) && i.requested_at === body.requested_at);
      qc.setQueryData<ReviewRequestsResponse>(keys.reviewRequests(), (old) =>
        old ? withReviewRequestDismissed(old, body, body.dismissed) : old,
      );
      return row ? { previous: { dismissed: row.dismissed, new: row.new } } : { previous: undefined };
    },
    onError: (_err: Error, body: ReviewRequestDismissBody, context: { previous?: { dismissed: boolean; new: boolean } } | undefined) => {
      const previous = context?.previous;
      if (previous === undefined) return;
      qc.setQueryData<ReviewRequestsResponse>(keys.reviewRequests(), (old) =>
        old ? withReviewRequestFlags(old, body, previous) : old,
      );
    },
    onSettled: () => settleReviewRequestWrite(qc),
  };
}

export function useDismissReviewRequest() {
  const qc = useQueryClient();
  return useMutation(dismissReviewRequestMutationOptions(qc));
}

/**
 * `POST /api/review-requests/seen` (Issue #532, §34 「ダイアログ」): marks rows
 * as seen. The cached rows stop being new first, so the dots go at once; a
 * failure needs no handling of its own beyond the refetch, which brings the
 * dots back (no toast: they simply reappear, and the next close tries again).
 */
export function markReviewRequestsSeenMutationOptions(qc: QueryClient) {
  return {
    mutationKey: REVIEW_REQUEST_WRITE_KEY,
    mutationFn: (items: ReviewRequestSeenItem[]) => postReviewRequestsSeen(items),
    onMutate: async (items: ReviewRequestSeenItem[]) => {
      await qc.cancelQueries({ queryKey: keys.reviewRequests() });
      qc.setQueryData<ReviewRequestsResponse>(keys.reviewRequests(), (old) =>
        old ? withReviewRequestsSeen(old, items) : old,
      );
    },
    onSettled: () => settleReviewRequestWrite(qc),
  };
}

/**
 * Marks every new row as seen when the review-request dialog closes (Issue
 * #532, §34 「ダイアログ」), whichever way it closed — it watches the store's
 * `open` flag going true → false, so ✕, Escape, the backdrop and Open / Create
 * are one path. The rows are read from the cache at that moment (the latest
 * data the dialog showed, including rows a refetch added while it was open).
 */
export function useMarkReviewRequestsSeenOnClose(open: boolean) {
  const qc = useQueryClient();
  const mark = useMutation(markReviewRequestsSeenMutationOptions(qc));
  const { mutate } = mark;
  const wasOpen = useRef(open);
  useEffect(() => {
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    // Not from outside: the outward listener does not serve `seen` (§94).
    if (!closed || !can('reviewRequestManage', useAppStore.getState())) return;
    const items = seenItemsFor(qc.getQueryData<ReviewRequestsResponse>(keys.reviewRequests()));
    if (items.length > 0) mutate(items);
  }, [open, qc, mutate]);
}

/**
 * `GET /api/repos/{id}/branches` (Issue #49, docs/design.md §1 「ブランチ
 * ピッカー」) — the Local branch picker dialog's list. Same fetch shape as
 * `usePullRequestPicker`: the dialog is mounted fresh on each open, and
 * `refetchOnMount: 'always'` makes that a fresh read.
 */
export function useBranchPicker(repoId: number | undefined) {
  return useQuery({
    queryKey: keys.branchPicker(repoId ?? -1),
    queryFn: () => apiGet<BranchPickerResponse>(`/api/repos/${repoId}/branches`),
    enabled: repoId !== undefined,
    staleTime: 15_000,
    refetchOnMount: 'always',
    retry: false,
  });
}

// -- setup (docs/design.md §18 "Setup（依存チェック）") ----------------------

/**
 * `GET /api/setup`: whether `git`/`gh`/`gopls` are usable right now —
 * `App.tsx` reads this to decide whether to show the Setup screen in place
 * of the normal UI, and `SetupDialog` reads it for the manual "Setup…" row
 * of the header's "…" menu (`HeaderBar`).
 *
 * `staleTime: Infinity` + `refetchOnWindowFocus: false`: this never goes
 * stale on its own (nothing server-side invalidates it — the whole point is
 * a fresh probe on demand, via `refetch()`, not a background poll).
 * `retry: false` so a server that isn't reachable yet (or a genuine 5xx)
 * settles into `isError` once rather than looping retries against a route
 * that answers instantly either way.
 */
export function setupQueryOptions() {
  return queryOptions({
    queryKey: keys.setup(),
    queryFn: () => apiGet<SetupInfo>('/api/setup'),
    refetchOnWindowFocus: false,
    staleTime: Infinity,
    retry: false,
  });
}

export function useSetup() {
  // The Mac's dependency check: not asked from outside (§94).
  return useQuery({ ...setupQueryOptions(), enabled: useCan('setupCheck') });
}

/**
 * True while the setup answer is in and not ready: the Setup screen takes over the main pane, so the
 * Develop / Review screens are not mounted (docs/design.md §7 「セッションを開く間の表示」). No answer yet,
 * or a failed one, counts as not blocking.
 */
export function useSetupBlocking(): boolean {
  const { data } = useSetup();
  return data !== undefined && !data.ready;
}

/**
 * The shared "Check again" flow for a missing/too_old language server
 * (Issue #130 stage 1, docs/design.md §8's "Language Server が無いときの
 * 提案"): refetches `setup` itself (so every caller's `useSetup()` —
 * `SetupPanel`'s `checking` included — follows it), calls
 * `POST /api/lsp/{lang}/retry` for every language that IS now `ok` —
 * idempotent for a language whose entry was never `Failed` to begin with
 * (`LspManager::reset_failed` only ever touches a `Failed` one) — then
 * invalidates every session's cached `lsp/status` so a language that just
 * got installed stops reporting `failed` the moment the reader hovers
 * again, rather than waiting out `MAX_CONSECUTIVE_START_FAILURES` on its
 * own. It also invalidates the `install-plan` of every language still `missing` / `too_old` (Issue #1656),
 * so a tool installed since (`uv`, `go`…) turns the row's guidance into `Install…`; the shown ones are
 * refetched in parallel with the retries, and a failed refetch is ignored. The `recheckingLanguages` record is
 * released once the retries and `lsp/status` are done, without waiting for the plans; the returned promise
 * resolves after them, so a caller's "Checking…" lasts until the rows have changed.
 *
 * A plain `refetch()` alone isn't enough: `useSetup`'s own probe never
 * touches any session's `LspManager` entry, so a session whose language
 * already ran into `Failed` (three failed hovers before the reader
 * installed the binary) would otherwise stay stuck there until something
 * else (a push) called `LspManager::restart`.
 *
 * Issue #290: the languages that are `missing` / `too_old` in the cached
 * `setup` when this starts are recorded in the store's
 * `recheckingLanguages` BEFORE the refetch and released only after the
 * retries and the refetch of the active `lsp/status` queries (the only ones
 * `invalidateQueries` waits for) have finished (whatever happens —
 * a failed `setup` refetch included), so `failedLspLanguages` doesn't show
 * their stale `failed` in the gap after `setup` turns `ok`. The record is
 * a per-language counter and this call releases only what it added, so
 * overlapping Check agains are safe. (The install button's path,
 * `runLspInstall`, doesn't need this: the server resets `Failed` itself
 * when the install succeeds.)
 *
 * `lsp/status` is invalidated by a `predicate`, not `keys.lspStatus(id)`
 * for one known `id`: this can run from the header bar (one open session)
 * or `SetupPanel` (no session in scope at all, e.g. the Setup dialog from
 * `HelpOverlay`), and a language just retried is global across every
 * session using it (`LspManager::reset_failed`'s own doc) — so every
 * session's cached status needs dropping, not just the current one's.
 *
 * Uses `Promise.allSettled`, not `Promise.all` (review fix): most call
 * sites call this with `void` (fire-and-forget, from an onClick handler),
 * so a `Promise.all` rejection — one language's `retry` failing (a network
 * hiccup, the server briefly unreachable) — would both skip the
 * `lsp/status` invalidate for every OTHER language that DID succeed, and
 * surface as an unhandled promise rejection at each of those `void` call
 * sites. `allSettled` never rejects itself, so the invalidate always runs
 * once every retry has settled, succeeded or not (the popover, which does
 * await it, relies on this too). A failed `setup`
 * refetch likewise ends the flow quietly (the caller's `useSetup()` shows
 * its own error state) — but resolves `false`, and `true` otherwise, so the
 * popover's Check again can say "Could not check" (Issue #274); the other
 * callers ignore the result.
 */
export function useRecheckLanguageServers(): () => Promise<boolean> {
  const qc = useQueryClient();
  return async () => {
    const notInstalled = Object.entries(qc.getQueryData<SetupInfo>(keys.setup())?.languages ?? {})
      .filter(([, status]) => status.state === 'missing' || status.state === 'too_old')
      .map(([id]) => id);
    const { beginLanguageRecheck, endLanguageRecheck } = useAppStore.getState();
    beginLanguageRecheck(notInstalled);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      endLanguageRecheck(notInstalled);
    };
    try {
      try {
        await qc.refetchQueries({ queryKey: keys.setup() }, { throwOnError: true });
      } catch {
        return false;
      }
      const info = qc.getQueryData<SetupInfo>(keys.setup());
      if (!info) return false;
      const okLanguages = Object.entries(info.languages)
        .filter(([, status]) => status.state === 'ok')
        .map(([id]) => id);
      // Issue #1656: the install plan of a language still not installed (the tool may have been installed
      // meanwhile); started before the retries so the two wait together. A failed refetch just leaves the row as it was.
      const plans = Promise.allSettled(
        Object.entries(info.languages)
          .filter(([, status]) => status.state === 'missing' || status.state === 'too_old')
          .map(([id]) => qc.invalidateQueries({ queryKey: keys.lspInstallPlan(id) })),
      );
      if (okLanguages.length > 0) {
        await Promise.allSettled(okLanguages.map((id) => apiPost<void>(`/api/lsp/${id}/retry`)));
        await invalidateEveryLspStatus(qc);
      }
      // The record is for `lsp/status`'s stale `failed`; the plans are not part of it.
      release();
      await plans;
      return true;
    } finally {
      release();
    }
  };
}

/** Drops every session's cached `lsp/status` (see
 * `useRecheckLanguageServers`'s own doc for why every session, not one) —
 * resolves once the active ones have refetched. */
function invalidateEveryLspStatus(qc: QueryClient): Promise<void> {
  return qc.invalidateQueries({
    predicate: (query) =>
      isLspStatusKey(query.queryKey),
  });
}

/** `['session', id, 'lsp', 'status']` (head) or `['commit', id, sha, 'lsp',
 * 'status']` (a commit's). */
export function isLspStatusKey(key: readonly unknown[]): boolean {
  return (
    (key[0] === 'session' && key[2] === 'lsp' && key[3] === 'status') ||
    (key[0] === 'commit' && key[3] === 'lsp' && key[4] === 'status')
  );
}

/** Drops one session's cached `lsp/status`, head's and every commit's
 * (trusting the session changes both). */
export function invalidateSessionLspStatus(qc: QueryClient, id: number): Promise<void> {
  return qc.invalidateQueries({
    predicate: (query) => isLspStatusKey(query.queryKey) && query.queryKey[1] === id,
  });
}

/**
 * "Retry" on a failed language server's row in the footer's "⚠ N" list
 * (docs/design.md §7/§8, Issue #291): `POST
 * /api/sessions/{id}/lsp/{lang}/retry` (with `?commit=<sha>` while the
 * diff shown is a commit's) — which resets every session's `Failed` entry
 * for the language AND starts this session's server in that scope in place —
 * waits for the answer, then refetches `lsp/status` (every session's, same
 * as `useRecheckLanguageServers`, since the reset is global). Resolves to
 * the answer (`{ state, reason }`: `failed` means it failed again; anything
 * else leaves the row to the refetch), so the caller can leave its
 * "Retrying…" state and say "Failed again." A failed POST (including a
 * commit worktree that could not be prepared, a 503) shows a danger toast
 * (`Retry failed: <message>`, same shape as `Refresh failed: …`), still
 * refetches, and resolves to `null`. Check again keeps using the
 * session-less `POST /api/lsp/{lang}/retry` (`useRecheckLanguageServers`).
 */
export function useRetryLanguageServer(sessionId: number): (lang: string) => Promise<LspRetryStartResponse | null> {
  const qc = useQueryClient();
  const scope = useLspScope();
  const commit = scope.commit;
  return async (lang: string) => {
    let response: LspRetryStartResponse | null = null;
    try {
      const query = commit === null ? '' : `?commit=${encodeURIComponent(commit)}`;
      response = await apiPost<LspRetryStartResponse>(`/api/sessions/${sessionId}/lsp/${lang}/retry${query}`);
    } catch (err) {
      if (errorPreparing(err) === 'setup') {
        // docs/design.md §39: the Head scope's servers do not start while the setup script runs; not a failure.
        useAppStore.getState().pushToast(currentT()('diff.footer.retryWaitsSetup'));
      } else {
        useAppStore.getState().pushToast(currentT()('diff.footer.retryFailed', { message: err instanceof Error ? err.message : String(err) }), 'danger');
      }
    }
    await invalidateEveryLspStatus(qc);
    return response;
  };
}

/**
 * `GET /api/lsp/{lang}/install-plan` (Issue #130 stage 2, docs/design.md
 * §8's "Language Server が無いときの提案") — fetched only while a language's
 * own popover section (`LspSetupNotice.tsx`) or Setup row (`SetupPanel.tsx`)
 * is actually showing its "Install…" button, via `enabled` (never eagerly,
 * unlike `useSetup`'s own always-on probe). `retry: false`: a failed fetch
 * (network hiccup, a 404/503 for a language that got disabled out from
 * under an open popover) is treated as "no plan" by the caller
 * (`lib/lspInstall.ts`'s own doc) rather than retried automatically.
 *
 * `staleTime: 30_000` + `refetchOnWindowFocus: false` (review fix "n6"):
 * the popover's own `LanguageSection` unmounts on close and remounts fresh
 * on reopen, so "each open re-probes" already falls out of `staleTime: 0`
 * on a fresh mount without needing either of these — but `SetupPanel`'s
 * `Row` stays mounted for as long as the Setup screen itself is showing,
 * and without this, `staleTime: 0`'s default `refetchOnWindowFocus: true`
 * meant tabbing back to the app re-ran `go version`/`go env` (a real
 * subprocess call each time) on every single focus while a language was
 * still missing. A Check again drops the cached plan of every language still
 * missing (`useRecheckLanguageServers`, Issue #1656), so the 30s never keeps a
 * stale "no tool" from before the tool was installed.
 */
export function useLspInstallPlan(langId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: keys.lspInstallPlan(langId ?? ''),
    queryFn: () => apiGet<LspInstallPlan>(`/api/lsp/${langId}/install-plan`),
    enabled: enabled && langId !== undefined,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

/**
 * Issue #1033 (docs/design.md §8 「入っている言語サーバーの更新」): `GET /api/lsp/updates`, the languages
 * whose server has a newer version and when that was last checked. The server tells a change by SSE
 * `lsp_updates_updated` (`useSessionEvents` refetches); `staleTime: Infinity` keeps this from asking on
 * every mount. A failure leaves the last answer (the rows just show no update).
 */
export function lspUpdatesQueryOptions() {
  return queryOptions({
    queryKey: keys.lspUpdates(),
    queryFn: () => apiGet<LspUpdates>('/api/lsp/updates'),
    staleTime: Infinity,
    retry: false,
    // Screens with no SSE (the blocking Setup, the dialog with no session selected) would never hear the
    // `lsp_updates_updated` that ends a check: while one runs, ask again every second.
    refetchInterval: (query) => (query.state.data?.checking ? 1000 : false),
  });
}

export function useLspUpdates() {
  return useQuery({ ...lspUpdatesQueryOptions(), enabled: useCan('lspUpdates') });
}

/** How often the blocking Setup screen asks `GET /api/lsp/updates` again (see {@link useLspUpdatesPolling}). */
export const LSP_UPDATES_POLL_MS = 60_000;

/**
 * While `active`, reads `GET /api/lsp/updates` again every {@link LSP_UPDATES_POLL_MS}. For the blocking
 * Setup screen (`App`'s `setupBlocking`), which has no SSE: a first read right after start says
 * `checking: false`, and it would never learn of the automatic check that begins 10 seconds later
 * (`useLspUpdates` then polls every second for as long as one runs).
 */
export function useLspUpdatesPolling(active: boolean) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void qc.invalidateQueries({ queryKey: keys.lspUpdates() }), LSP_UPDATES_POLL_MS);
    return () => clearInterval(timer);
  }, [active, qc]);
}

/**
 * `POST /api/lsp/updates/check` (the Setup `Check for updates` button): the server checks every language
 * now and answers with the same shape as `GET /api/lsp/updates`, which goes straight into the cache. A
 * failure (the server is not reachable) is `isError`; the caller words it.
 */
export function useCheckLspUpdates() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<LspUpdatesCheckResponse>('/api/lsp/updates/check'),
    // The cache holds `GET`'s shape: the outcome is for the caller of `mutate` only.
    onSuccess: ({ outcome: _outcome, ...updates }) => qc.setQueryData(keys.lspUpdates(), updates),
  });
}

// -- language server hover/peek queries (docs/design.md §9–§10) ------

/**
 * Every LSP language's state for this session (`LspStatusResponse.languages`,
 * docs/design.md §8), polled every 30s so a `starting` language (the first
 * hover/Calls request in a session for that language, lazily starting its
 * server — see `serpiff_core::lsp::LspManager::get`'s own doc) is picked up
 * once it settles to `ready`/`failed` without the user having to hover
 * again. `refetchIntervalInBackground` is deliberately left at TanStack
 * Query's own default (`false`) rather than overridden — not polling while
 * the document is hidden is exactly that default's own behavior, so
 * there's nothing to add here.
 *
 * Never `retry`s: `status` "never errors over any language server's own
 * state" (the server's own doc on this route) except a 404 for an unknown
 * session, which retrying wouldn't fix either.
 */
export function useLspStatus(id: number | undefined) {
  return useLspStatusSelected(id, lspStatusWithoutWork);
}

/** `useLspStatus` with each language's `progress` and `call_marks`, for the footer, which shows them.
 * They change every 2s while a server works; without them no other reader renders for that. */
export function useLspStatusWithWork(id: number | undefined) {
  return useLspStatusSelected(id, wholeLspStatus);
}

const wholeLspStatus = (status: LspStatusResponse) => status;

/** The structural sharing of the selected value keeps the reference while nothing else changes. */
function lspStatusWithoutWork(status: LspStatusResponse): LspStatusResponse {
  const busy = Object.values(status.languages ?? {}).some((l) => l.progress !== undefined || l.call_marks !== undefined);
  if (!busy) return status;
  const languages = Object.entries(status.languages).map(([id, language]) => {
    const rest = { ...language };
    delete rest.progress;
    delete rest.call_marks;
    return [id, rest] as const;
  });
  return { ...status, languages: Object.fromEntries(languages) };
}

/** The language server that serves `path` (`null` for none, or before `lsp/status` is read). A reader of
 * `useLspStatus`'s query that renders again only when this changes. */
export function useLspLanguageId(id: number | undefined, path: string): string | null {
  // Which language serves a path does not change by being read again: a file's header mounting reads nothing.
  return useLspStatusSelected(id, (status) => lspLanguageForPath(path, status.languages), { refetchOnMount: false }).data ?? null;
}

function useLspStatusSelected<T>(id: number | undefined, select: (status: LspStatusResponse) => T, options?: { refetchOnMount: false }) {
  const scope = useLspScope();
  const codeNavigation = useCan('codeNavigation');
  return useQuery({
    queryKey:
      scope.commit !== null
        ? keys.commitLspStatus(id ?? -1, scope.commit)
        : readOnlyKey(!scope.available, keys.lspStatus(id ?? -1)),
    queryFn: () =>
      apiGet<LspStatusResponse>(
        `/api/sessions/${id}/lsp/status${scope.commit !== null ? `?commit=${encodeURIComponent(scope.commit)}` : ''}`,
      ),
    select,
    ...options,
    // Served from outside too (§96); off only where code navigation is not offered.
    enabled: id !== undefined && scope.available && codeNavigation,
    // Faster while ANY language is coming up, so the header bar's spinner
    // and the Calls tree's messages stop within a couple of seconds of that
    // language being ready rather than up to 30s later — Issue #40 stage 2:
    // there's no single top-level `state` to check anymore, so this looks
    // across every entry in `languages` instead of just Go's. A commit's
    // status is also fast while its worktree is being prepared (`preparing`,
    // docs/design.md §28). And while a server says what it is doing, or has files of call marks
    // running or waiting (Issue #1691, §38 「取り直し」).
    refetchInterval: (query) => (lspStatusPollsFast(query.state.data) ? LSP_STATUS_FAST_MS : 30_000),
    retry: false,
  });
}

const LSP_STATUS_FAST_MS = 2_000;

function lspStatusPollsFast(status: LspStatusResponse | undefined): boolean {
  return (
    status?.preparing === true ||
    Object.values(status?.languages ?? {}).some((l) => l.state === 'starting' || l.progress !== undefined || l.call_marks !== undefined)
  );
}

/** A file's call marks are `pending` twice or more in a row: they take long enough for the footer to
 * say so (docs/design.md §38 「取り直し」), and `lsp/status` may be up to 30s old. Read it, unless it is
 * already polled fast or was read less than `maxAge` ago (the session's files share the one status). */
function refetchLspStatusForCallMarks(qc: QueryClient, id: number, maxAge: number): void {
  const queryKey = keys.lspStatus(id);
  const state = qc.getQueryState<LspStatusResponse>(queryKey);
  // A failed read counts too: while `lsp/status` keeps failing it is not asked on every `pending`.
  if (!state || lspStatusPollsFast(state.data) || Date.now() - Math.max(state.dataUpdatedAt, state.errorUpdatedAt) < maxAge) return;
  void qc.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
}

/** At the second `pending`. Shorter than `CALL_MARKS_RETRY_MS`: a status this new was asked for after
 * the file's first `pending`. */
const LSP_STATUS_FRESH_MS = 1_000;
/** From the third: what the second read found quiet may have started since (a setup script, a worktree
 * being assigned, a moved head, a file given up on). */
const LSP_STATUS_STILL_PENDING_MS = 5_000;

/** Query-string builder shared by `useHover`/`useDefinition`/`useCalls` —
 * the three `lsp/*` routes taking the same `PositionQuery` shape
 * (`path`/`line`/`character`, server/src/routes/lsp.rs). */
function positionQuery(path: string, line: number, character: number): string {
  return new URLSearchParams({ path, line: String(line), character: String(character) }).toString();
}

/** What the token under a click is (docs/design.md §10 "クリックの対象と待っている間の印"), asked before every
 * Ctrl/Cmd-click and Option-click. Not cached (the worktree's file can change). Any failure — the
 * network, a 4xx/5xx, a value this build does not know — answers `identifier`: a failed check must
 * not make the click stop working. `character` is the same unit `lsp/definition` takes: a Unicode scalar
 * index (docs/design.md §8 「座標」; `IdentAt.charStart`). */
export async function fetchTokenKind(
  sessionId: number,
  path: string,
  line: number,
  character: number,
  commit: Sha | null,
): Promise<TokenKind> {
  // Asked from outside too (§96); not asked where code navigation is not offered.
  if (!can('codeNavigation', useAppStore.getState())) return 'identifier';
  try {
    const scope = commit === null ? '' : `&commit=${encodeURIComponent(commit)}`;
    const res = await apiGet<TokenKindResponse>(`/api/sessions/${sessionId}/token-kind?${positionQuery(path, line, character)}${scope}`);
    const kind = (res as { kind?: unknown } | null)?.kind;
    return kind === 'keyword' || kind === 'string' || kind === 'comment' ? kind : 'identifier';
  } catch {
    return 'identifier';
  }
}

/**
 * What the token under a dwelling pointer is, asked before `useHover` (docs/design.md §10 「ホバーにも挟む」).
 * Cached per position (and commit) like `useHover`, dropped on a head update. `data` is `undefined`
 * while pending (the caller shows nothing); a failure is already `identifier` (`fetchTokenKind`).
 * Independent of the LSP gate.
 */
export function useTokenKind(
  id: number | undefined,
  path: string | undefined,
  line: number | undefined,
  character: number | undefined,
  enabled: boolean,
) {
  const scope = useLspScope();
  const codeNavigation = useCan('codeNavigation');
  const sid = id ?? -1;
  const p = path ?? '';
  const l = line ?? -1;
  const c = character ?? -1;
  const key = scope.commit !== null ? keys.commitTokenKind(sid, scope.commit, p, l, c) : keys.tokenKind(sid, p, l, c);
  return useQuery({
    queryKey: readOnlyKey(!scope.available, key),
    queryFn: () => fetchTokenKind(sid, p, l, c, scope.commit),
    enabled: enabled && codeNavigation && scope.available && id !== undefined && path !== undefined && line !== undefined && character !== undefined,
    staleTime: Infinity,
    retry: false,
  });
}

/** True only for a settled `identifier` answer. After a head update the old data stays while the
 * refetch runs, so a fetching query does not count (a stale `identifier` must not let a hover through). */
export function isSettledIdentifier(q: { data: TokenKind | undefined; isFetching: boolean }): boolean {
  return q.data === 'identifier' && !q.isFetching;
}

/**
 * The language server's hover for one identifier — `enabled` is the
 * caller's own gate (SplitDiff/PeekPanel only flip it on once the pointer
 * has dwelled on this exact identifier for 400ms AND `lsp/status` allows
 * it for that identifier's own language; see `lib/useHoverIdentifier.ts`).
 * `staleTime: Infinity` plus keying on the exact identifier's position (not
 * just its text) means the same identifier is never re-queried, for free,
 * for as long as this session's cache lives — a head update still drops it
 * via the head reconcile.
 *
 * A 503 (`state` set on the thrown `ApiError` — see `client.ts`) means
 * "that language's server isn't available right now", not a real failure:
 * the caller checks `error instanceof ApiError && error.state !== undefined`
 * and simply hides the tooltip (docs/design.md §8: 静かに握り潰す). Only a
 * 503 `starting` / `preparing` is asked again (`notReadyRefetchInterval`, while
 * the pointer stays); any other failure, a 504 (timeout) included, is never
 * retried (`retry: false`).
 */
export function useHover(
  id: number | undefined,
  path: string | undefined,
  line: number | undefined,
  character: number | undefined,
  enabled: boolean,
) {
  // docs/design.md §28 "LSP": head, or the commit's worktree (`commit=<sha>`),
  // never head's answers for a commit's code.
  const scope = useLspScope();
  const nudge = useCommitStatusNudge(scope, id);
  const qc = useQueryClient();
  const codeNavigation = useCan('codeNavigation');
  return useQuery({
    queryKey: lspPositionKey('Hover', scope, id ?? -1, path ?? '', line ?? -1, character ?? -1),
    queryFn: () => {
      markStartingOnRequest(qc, scope, id, path);
      return nudgingOnError(
        () =>
          apiGet<LspHoverResponse>(
            `/api/sessions/${id}/lsp/hover?${positionQuery(path ?? '', line ?? 0, character ?? 0)}${scope.param}`,
          ),
        nudge,
      );
    },
    enabled: enabled && codeNavigation && id !== undefined && scope.available && path !== undefined && line !== undefined && character !== undefined,
    staleTime: Infinity,
    retry: false,
    refetchInterval: notReadyRefetchInterval,
  });
}

/** The language server's definition for one identifier — fetched on a Ctrl/Cmd+click
 * (see `SplitDiff.tsx`'s peek-open handler), not on hover; `enabled` is
 * the caller's own one-shot gate (set for exactly the pending click, then
 * cleared once handled). Same 503/504 handling as `useHover`.
 * `kind: 'implementation'` (a Ctrl/Cmd+Option+click, docs/design.md §10 「実装へのピークとジャンプ」)
 * asks `lsp/implementation` instead: the same answer shape, its own cache key. A plain Cmd+click on an
 * interface call asks it too, after `definition` (docs/design.md §10 「interface 越しの呼び出しでは
 * Cmd+クリックで実装を開く」). */
export function useDefinition(
  id: number | undefined,
  path: string | undefined,
  line: number | undefined,
  character: number | undefined,
  enabled: boolean,
  kind: LspTargetKind,
) {
  // docs/design.md §28 "LSP": head, or the commit's worktree (`commit=<sha>`),
  // never head's answers for a commit's code.
  const scope = useLspScope();
  const nudge = useCommitStatusNudge(scope, id);
  const qc = useQueryClient();
  const codeNavigation = useCan('codeNavigation');
  const query = useQuery({
    queryKey: lspPositionKey(kind === 'implementation' ? 'Implementation' : 'Definition', scope, id ?? -1, path ?? '', line ?? -1, character ?? -1),
    queryFn: () => {
      markStartingOnRequest(qc, scope, id, path);
      return nudgingOnError(
        () =>
          apiGet<LspDefinitionResponse>(
            `/api/sessions/${id}/lsp/${kind}?${positionQuery(path ?? '', line ?? 0, character ?? 0)}${scope.param}`,
          ),
        nudge,
      );
    },
    enabled: enabled && codeNavigation && id !== undefined && scope.available && path !== undefined && line !== undefined && character !== undefined,
    // An EMPTY implementation answer is not kept: before the language server has indexed (Rust,
    // Swift, C#, Kotlin, Perl) it cannot be told from "no implementation", so the next click asks
    // again (docs/design.md §10 「実装へのピークとジャンプ」). Definitions stay cached.
    staleTime: (q) => (kind === 'implementation' && (q.state.data as LspDefinitionResponse | undefined)?.targets.length === 0 ? 0 : Infinity),
    retry: false,
    refetchInterval: notReadyRefetchInterval,
  });
  // While that stale empty answer is being asked again, it is not an answer: the click waits for the new one.
  if (kind === 'implementation' && query.isFetching && query.data?.targets.length === 0) {
    return { ...query, data: undefined, isPending: true } as typeof query;
  }
  return query;
}

/** The language server's outgoing calls for one declaration — part of the
 * `lsp/*` API surface (docs/design.md §12 "Calls"); included now so that
 * stage builds on this file's queries the same way `useDefinition` does,
 * rather than adding its own ad hoc fetch later. */
export function useCalls(
  id: number | undefined,
  path: string | undefined,
  line: number | undefined,
  character: number | undefined,
  enabled: boolean,
) {
  // docs/design.md §28 "LSP": head, or the commit's worktree (`commit=<sha>`),
  // never head's answers for a commit's code.
  const scope = useLspScope();
  const nudge = useCommitStatusNudge(scope, id);
  const qc = useQueryClient();
  return useQuery({
    queryKey: lspPositionKey('Calls', scope, id ?? -1, path ?? '', line ?? -1, character ?? -1),
    queryFn: () => {
      markStartingOnRequest(qc, scope, id, path);
      return nudgingOnError(
        () =>
          apiGet<LspCallsResponse>(
            `/api/sessions/${id}/lsp/calls?${positionQuery(path ?? '', line ?? 0, character ?? 0)}${scope.param}`,
          ),
        nudge,
      );
    },
    enabled: enabled && id !== undefined && scope.available && path !== undefined && line !== undefined && character !== undefined,
    staleTime: Infinity,
    retry: false,
    refetchInterval: lspStartingRefetchInterval,
  });
}

/** The language server's incoming calls (callers) for one declaration —
 * docs/design.md §12 "呼び出し元（incoming）". The same shape as `useCalls`
 * (`staleTime: Infinity`, the same 503 `starting` / `off` re-asking — that
 * includes the TypeScript project warm-up the server answers `starting` for). */
export function useCallers(
  id: number | undefined,
  path: string | undefined,
  line: number | undefined,
  character: number | undefined,
  enabled: boolean,
) {
  // docs/design.md §28 "LSP": head, or the commit's worktree (`commit=<sha>`),
  // never head's answers for a commit's code.
  const scope = useLspScope();
  const nudge = useCommitStatusNudge(scope, id);
  const qc = useQueryClient();
  return useQuery({
    queryKey: lspPositionKey('Callers', scope, id ?? -1, path ?? '', line ?? -1, character ?? -1),
    queryFn: () => {
      markStartingOnRequest(qc, scope, id, path);
      return nudgingOnError(
        () =>
          apiGet<LspCallersResponse>(
            `/api/sessions/${id}/lsp/callers?${positionQuery(path ?? '', line ?? 0, character ?? 0)}${scope.param}`,
          ),
        nudge,
      );
    },
    enabled: enabled && id !== undefined && scope.available && path !== undefined && line !== undefined && character !== undefined,
    staleTime: Infinity,
    retry: false,
    refetchInterval: lspStartingRefetchInterval,
  });
}

/** The uses of a non-function declaration (a type, constant, variable, field) —
 * docs/design.md §12 "使用箇所（Usages）". The same shape as `useCallers`
 * (`staleTime: Infinity`, the same 503 `starting` / `off` re-asking). */
export function useUsages(
  id: number | undefined,
  path: string | undefined,
  line: number | undefined,
  character: number | undefined,
  enabled: boolean,
) {
  const scope = useLspScope();
  const nudge = useCommitStatusNudge(scope, id);
  const qc = useQueryClient();
  return useQuery({
    queryKey: lspPositionKey('Usages', scope, id ?? -1, path ?? '', line ?? -1, character ?? -1),
    queryFn: () => {
      markStartingOnRequest(qc, scope, id, path);
      return nudgingOnError(
        () =>
          apiGet<LspUsagesResponse>(
            `/api/sessions/${id}/lsp/usages?${positionQuery(path ?? '', line ?? 0, character ?? 0)}${scope.param}`,
          ),
        nudge,
      );
    },
    enabled: enabled && id !== undefined && scope.available && path !== undefined && line !== undefined && character !== undefined,
    staleTime: Infinity,
    retry: false,
    refetchInterval: lspStartingRefetchInterval,
  });
}

/** `refetchInterval` for `useHover` / `useDefinition` (docs/design.md §28):
 * a 503 `starting` or one that says a commit's worktree is being prepared
 * (the first request on a commit starts the checkout; C# without a project
 * answers `starting` per file while Roslyn loads it), or a 503 `off` from a
 * connection that dropped back to Off mid-request (§8 "エラー"), is asked again, so the
 * hover shows / the pending Ctrl+click completes once it is ready. Any other
 * failure is final, as before. The interval only runs while the query is
 * enabled, so moving the pointer away or a new click stops it. */
function notReadyRefetchInterval(query: { state: { error: unknown } }): number | false {
  return isLspNotReadyError(query.state.error) ? LSP_NOT_READY_RETRY_MS : false;
}

const LSP_NOT_READY_RETRY_MS = 1000;

/** `refetchInterval` shared by `useCalls` / `useCallers` / `useUsages`.
 *
 * A 503 whose body names the server's state (`ApiError.state`,
 * client.ts) means that language's server is starting (or restarting
 * after a push), not that this position has no answer — ask again on a short interval
 * until it answers for real. Polling here, on the query itself, rather
 * than waiting for `useLspStatus` to report `ready` (the Calls tree
 * used to do that): the status query is cached and refetched every
 * 30s, so it can already say `ready` from before a restart while the
 * calls route is still answering 503 — a "transition to ready" never
 * happens, and the tree stayed at "Language server starting…" for good
 * (2026-09-20, from the real app).
 *
 * Only `'starting'`/`'off'` — NOT any other truthy `state` — get this
 * retry. Review fix (2026-09-20): the previous `!== undefined &&
 * !== 'failed'` also matched `state: 'ready'`, which a genuine
 * `Protocol`/`Io` error (the connection died mid-request, say) answers
 * with — `map_lsp_error` reports the server's CURRENT state regardless
 * of which error produced the 503, and a language server can very much
 * still be `ready` right after a request-level failure. That combination would
 * poll forever: `ready` never becomes some OTHER, retry-worthy state on
 * its own, since nothing is actually restarting. `failed` already got
 * no retry for the reader-must-act reason below; this narrows to the
 * two states that genuinely mean "still coming up, ask again" instead.
 * The reader has to act on both `failed` (the header bar's `!`) and now
 * `ready` (retrying `lsp/status` itself, or the request that failed).
 */
function lspStartingRefetchInterval(query: { state: { error: unknown } }): number | false {
  const err = query.state.error;
  return err instanceof ApiError && (err.state === 'starting' || err.state === 'off') ? LSP_STARTING_RETRY_MS : false;
}

/** How often a `useCalls` / `useCallers` query held up by a starting language server asks
 * again — see `lspStartingRefetchInterval`. Both gopls and `tsc --lsp --stdio`
 * answer within a few seconds of being spawned; this keeps the tree at
 * most this long behind. */
const LSP_STARTING_RETRY_MS = 1500;

/** A worktree file's full text + outline, for peeking a definition that
 * isn't part of this session's diff (`DeclRef.in_diff === false`) — see
 * `PeekPanel.tsx`. `staleTime: Infinity` for the same reason as
 * `useFileDiff`: head's entry is immutable until the session's head changes,
 * at which point the head reconcile drops it (same `keys.session(id)`
 * prefix). With `commit` it reads that commit's worktree
 * (`?commit=<sha>`, docs/design.md §28) under `keys.commitSource`, which
 * is decided by the SHA and outside `keys.session(id)`. */
export function sourceQueryOptions(id: number, path: string, commit?: Sha | null) {
  return {
    queryKey: commit ? keys.commitSource(id, commit, path) : keys.source(id, path),
    queryFn: () =>
      apiGet<SourceResponse>(
        `/api/sessions/${id}/source/${encodePathSegments(path)}${commit ? `?commit=${encodeURIComponent(commit)}` : ''}`,
      ),
    // A commit's source is decided by its SHA.
    staleTime: Infinity,
  };
}

/** The hook form of {@link sourceQueryOptions} — the options are split out so
 * `lib/useSearch.ts` can subscribe (disabled, read-only) to the SAME cache
 * entries an open peek card fetches through this hook (#131 段階 2b). In
 * Commits it reads the commit's worktree (`?commit=<sha>`), under its own key. */
export function useSource(id: number | undefined, path: string | undefined) {
  const scope = useLspScope();
  return useQuery({
    ...sourceQueryOptions(id ?? -1, path ?? '', scope.commit),
    ...(scope.available ? {} : { queryKey: readOnlyKey(true, keys.source(id ?? -1, path ?? '')) }),
    enabled: id !== undefined && path !== undefined && scope.available,
  });
}

/**
 * `GET /api/sessions/{id}/review` (docs/design.md §16 "レビュー送信") —
 * fetched only while `ReviewDialog` is open (`enabled`), and never cached
 * across opens: `staleTime: 0`/`gcTime: 0` mean every open is a fresh read
 * (the server itself never caches this either — GitHub's review/head state
 * can change between one open and the next), `refetchOnWindowFocus: false`
 * since a background refetch while the dialog sits open would yank kind
 * selection/body text underneath the reader, and `retry: false` since a 404
 * (`local_branch` — shouldn't happen, the dialog never opens for one) or a
 * transient GitHub failure is shown in the dialog itself, not worth
 * retrying automatically.
 */
export function useReviewInfo(id: number | undefined, enabled: boolean) {
  return useQuery({
    queryKey: keys.review(id ?? -1),
    queryFn: () => apiGet<ReviewInfo>(`/api/sessions/${id}/review`),
    enabled: enabled && id !== undefined,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/**
 * `POST /api/sessions/{id}/review` — on success, drops the just-read
 * `review` cache outright (`removeQueries`, not `invalidateQueries`): with
 * `ReviewDialog` staying mounted across a close (same always-mounted-modal
 * pattern `HelpOverlay`/`SetupDialog` use, so `App.tsx` can just render it
 * unconditionally), an `invalidateQueries` here would refetch immediately
 * while the dialog is STILL open at the moment THIS mutation's own
 * `onSuccess` runs (its `useReviewInfo` observer never unmounted, and
 * `ReviewDialog`'s `handleSubmit` only calls `setReviewOpen(false)` AFTER
 * `mutateAsync` resolves), spending one wasted GitHub round-trip before the
 * dialog even finishes closing. `removeQueries` just drops the cache entry
 * — the next open re-fetches fresh, same as `gcTime: 0` already intends,
 * without that extra immediate refetch. The session refetch is fire-and-
 * forget (not awaited) for the same reason: nothing here needs to block on
 * it before returning to the caller (`ReviewDialog`'s `onSuccess` closes
 * the dialog and plays Party Snake immediately).
 *
 * M4 段階 4b: submitting takes the reviewer's WHOLE pending review with it
 * on GitHub — every line comment (and reply) on it, not just the review's
 * own body — so this also updates the `threads` cache: every comment that
 * was `pending` is optimistically flipped to `pending: false` in place
 * (the Review button's count, `FileHeader`'s pending figure, and every
 * `Pending` chip must disappear the instant this resolves, not after
 * whatever `staleTime: Infinity`-respecting refetch happens to come next —
 * unlike stage 3's `comments` cache, threads aren't simply emptied: a
 * submitted comment becomes a real published comment on its thread, not a
 * comment that vanished) and invalidated for good measure (the next mount
 * reads fresh — e.g. an outdated-but-pending thread may now be resolved
 * differently, or simply drop out once nothing about it is pending
 * anymore).
 *
 * Also invalidates `keys.sessions()` (Issue #80): the server writes the new
 * `review_state` badge as part of this same submission
 * (`routes::review::post_review`), and the session-list row reads it off
 * `SessionRecord` from THAT query, not `keys.session(id)` above — without
 * this, the sidebar's badge would lag the header's (which does read
 * `keys.session(id)`) until whatever next refetches the list.
 *
 * Issue #797: also invalidates `keys.reviewRequests()` and the session's repo's
 * PR picker (every picker if the repo is not in the cache); the server does
 * the hiding of the reviewed PR.
 */
export function useSubmitReview() {
  const qc = useQueryClient();
  return useMutation({
    // `sessionId` rides in the variables, not the hook argument: the dialog
    // can be closed and the session switched mid-request, and the mutation
    // observer then re-binds to the new options — `onSuccess` must still
    // act on the session the reader pressed Submit in.
    mutationFn: ({ sessionId, ...body }: SubmitReviewBody & { sessionId: number }) =>
      apiPost<SubmittedReview>(`/api/sessions/${sessionId}/review`, body),
    onSuccess: (_review, { sessionId: id, body }) => {
      // Clear the dialog's stored body only if it is still what was sent
      // (same rule as `useAddConversationComment`; docs/design.md §24).
      const st = useAppStore.getState();
      if ((st.reviewDrafts[id] ?? '') === body) st.setReviewDraft(id, '');
      qc.removeQueries({ queryKey: keys.review(id) });
      qc.removeQueries({ queryKey: keys.reviewThreads(id) });
      void qc.invalidateQueries({ queryKey: keys.session(id), exact: true });
      void qc.invalidateQueries({ queryKey: keys.sessions() });
      // `published_at` stays null until the re-read below (it is GitHub's value, so it is not made up
      // here); these are the viewer's own comments, so New (Issue #807) is unaffected.
      qc.setQueryData<ThreadsInfo>(keys.threads(id), (prev) =>
        prev
          ? {
              ...prev,
              threads: prev.threads.map((t) => ({
                ...t,
                comments: t.comments.map((c) => (c.pending ? { ...c, pending: false } : c)),
              })),
            }
          : prev,
      );
      void qc.invalidateQueries({ queryKey: keys.threads(id) });
      // The review (with the threads it started) joins the Conversation list (Issue #1019).
      void qc.invalidateQueries({ queryKey: keys.conversation(id) });
      // Issue #797 (docs/design.md §34 「取り直すタイミング（web）」): the server
      // drops the reviewed PR from the review-request list and the picker's
      // `review_requested`; read both again (never edit them here — the
      // server is the source of truth). The repo comes from the cached
      // session of the one the reader pressed Submit in; with no cached
      // record (neither the session nor the list), every repo's picker.
      const repoId =
        qc.getQueryData<SessionInfo>(keys.session(id))?.repo_id ??
        qc.getQueryData<SessionRecord[]>(keys.sessions())?.find((s) => s.id === id)?.repo_id;
      void qc.invalidateQueries({
        queryKey: repoId === undefined ? ['pullRequestPicker'] : keys.pullRequestPicker(repoId),
      });
      // Issue #432: the search results carry the review decision and `session_id` too.
      void qc.invalidateQueries({
        queryKey: repoId === undefined ? ['pullRequestSearch'] : ['pullRequestSearch', repoId],
      });
      void qc.invalidateQueries({ queryKey: keys.reviewRequests() });
      // Issue #840 (§43 「取り直し」): the viewer's own row (Approved / Changes requested / Commented) changes.
      void qc.invalidateQueries({ queryKey: keys.reviewers(id) });
    },
  });
}

/**
 * `GET /api/sessions/{id}/merge` (Issue #433, docs/design.md §16 「マージと
 * close」) — the merge box as GitHub reports it right now. Never cached, like
 * `useReviewInfo`: `staleTime: 0`, `gcTime: 0`, no retry (a failure is shown
 * in the dialog), and `enabled` is the dialog's open flag.
 */
export function useMergeInfo(id: number | undefined, enabled: boolean) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: keys.merge(id ?? -1),
    queryFn: async () => {
      const info = await apiGet<MergeInfo>(`/api/sessions/${id}/merge`);
      // The Develop screen has no SSE (§59): what this read learned (merged by `gh`, a new head) reaches the header and the
      // rail through the list, once per read (a read that leaves the list differing is not read again by this).
      if (useAppStore.getState().appMode === 'develop') {
        const row = qc.getQueryData<SessionRecord[]>(keys.sessions())?.find((s) => s.id === id);
        if (row && mergeReadDiffersFromRow(info, row)) void qc.invalidateQueries({ queryKey: keys.sessions() });
      }
      // The Details panel's read learns from every read of the merge box (Issue #1167).
      qc.setQueryData<PrActionsRead>(keys.prActions(id ?? -1), prActionsRead(info));
      return keepMergeCommit(qc.getQueryData<MergeInfo>(keys.merge(id ?? -1)), info);
    },
    enabled: enabled && id !== undefined,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/** What the Details panel keeps of a merge read: the state, whether it is a draft, and the permissions of the actions. */
export interface PrActionsRead {
  state: PrState;
  is_draft: boolean;
  can_update: boolean;
  can_close: boolean;
  can_reopen: boolean;
}

function prActionsRead(info: MergeInfo): PrActionsRead {
  return { state: info.state, is_draft: info.is_draft, can_update: info.can_update, can_close: info.can_close, can_reopen: info.can_reopen };
}

/**
 * The Details panel's read for the pull request actions (Issue #1167, docs/design.md §68): `GET merge` for the
 * permissions (`can_update`, `can_close`, `can_reopen`) and the `state` that says whether the read is of the state the list
 * shows (`usePrActionRows`' `fresh`); the lines themselves follow the session list (`branch_pr.state`; `pr_state` and
 * `pr_draft`). Read when the panel shows (`enabled`: a pull request that is not merged), then only when something
 * invalidates it: Develop's signature refresh (all of the session's PR queries), `usePrActionRows` when the list's state of
 * the pull request changes (Review's `session_updated` mostly reaches only the session info, not this key), a write of the
 * merge or action dialogs (they set it from their answer), or any `GET merge` read (`useMergeInfo` sets it too). `GET merge`
 * also records the state (and the draft flag) and syncs a branch session's head on the server, which writes nothing (and
 * sends no `session_updated`) when the row already agrees, so this read cannot loop. A read that differs from the list's row
 * (a row stored before `pr_draft` existed says open for a draft) reads the list again, once: the row then agrees with the
 * read and nothing follows (Develop's `useMergeInfo` does the same; this one is for Review too).
 */
export function usePrActionsRead(id: number | undefined, enabled: boolean) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: keys.prActions(id ?? -1),
    queryFn: async (): Promise<PrActionsRead> => {
      const info = await apiGet<MergeInfo>(`/api/sessions/${id}/merge`);
      const row = qc.getQueryData<SessionRecord[]>(keys.sessions())?.find((s) => s.id === id);
      if (row && mergeReadDiffersFromRow(info, row)) void qc.invalidateQueries({ queryKey: keys.sessions() });
      return prActionsRead(info);
    },
    enabled: enabled && id !== undefined,
    staleTime: Infinity,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/** A failed write leaves the dialog showing something that may be stale (a
 * branch already gone after a 404, the state before a 422): read it again,
 * quietly. The form and the error line stay. */
function onMergeWriteFailed(qc: QueryClient, id: number): void {
  void qc.invalidateQueries({ queryKey: keys.merge(id), exact: true });
}

/** What the four merge writes do on success: the answer (the merge box in its
 * new state) replaces the `merge` cache so the open dialog draws the next
 * state at once, and the session and the list are read again (`pr_state`;
 * the server also sends `session_updated`). */
function onMergeWritten(qc: QueryClient, id: number, info: MergeInfo, stackMoved = true): void {
  qc.setQueryData(keys.merge(id), keepMergeCommit(qc.getQueryData<MergeInfo>(keys.merge(id)), info));
  qc.setQueryData<PrActionsRead>(keys.prActions(id), prActionsRead(info));
  void qc.invalidateQueries({ queryKey: keys.session(id), exact: true });
  void qc.invalidateQueries({ queryKey: keys.sessions() });
  // The stack's chip and rows show the PR's state (§74 「取り直し」): merge, close, reopen, draft switch (not a branch's deletion).
  if (stackMoved) void qc.invalidateQueries({ queryKey: keys.stack(id), exact: true });
}

/** `POST /api/sessions/{id}/merge`. `sessionId` rides in the variables (the
 * dialog can outlive a session switch), like `useSubmitReview`. */
export function useMergePullRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId, ...body }: MergeBody & { sessionId: number }) =>
      apiPost<MergeInfo>(`/api/sessions/${sessionId}/merge`, body),
    onSuccess: (info, { sessionId }) => onMergeWritten(qc, sessionId, info),
    onError: (_err, { sessionId }) => onMergeWriteFailed(qc, sessionId),
  });
}

/** `POST /api/sessions/{id}/close`. */
export function useClosePullRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId }: { sessionId: number }) => apiPost<MergeInfo>(`/api/sessions/${sessionId}/close`),
    onSuccess: (info, { sessionId }) => onMergeWritten(qc, sessionId, info),
    onError: (_err, { sessionId }) => onMergeWriteFailed(qc, sessionId),
  });
}

/** `POST /api/sessions/{id}/reopen`. */
export function useReopenPullRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId }: { sessionId: number }) => apiPost<MergeInfo>(`/api/sessions/${sessionId}/reopen`),
    onSuccess: (info, { sessionId }) => onMergeWritten(qc, sessionId, info),
    onError: (_err, { sessionId }) => onMergeWriteFailed(qc, sessionId),
  });
}

/** `POST /api/sessions/{id}/ready` (`markPullRequestReadyForReview`, docs/design.md §68). */
export function useMarkPullRequestReady() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId }: { sessionId: number }) => apiPost<MergeInfo>(`/api/sessions/${sessionId}/ready`),
    onSuccess: (info, { sessionId }) => onMergeWritten(qc, sessionId, info),
    onError: (_err, { sessionId }) => onMergeWriteFailed(qc, sessionId),
  });
}

/** `POST /api/sessions/{id}/draft` (`convertPullRequestToDraft`). */
export function useConvertPullRequestToDraft() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId }: { sessionId: number }) => apiPost<MergeInfo>(`/api/sessions/${sessionId}/draft`),
    onSuccess: (info, { sessionId }) => onMergeWritten(qc, sessionId, info),
    onError: (_err, { sessionId }) => onMergeWriteFailed(qc, sessionId),
  });
}

/** `POST /api/sessions/{id}/delete-branch`. */
export function useDeleteBranch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId }: { sessionId: number }) => apiPost<MergeInfo>(`/api/sessions/${sessionId}/delete-branch`),
    onSuccess: (info, { sessionId }) => onMergeWritten(qc, sessionId, info, false),
    onError: (_err, { sessionId }) => onMergeWriteFailed(qc, sessionId),
  });
}

/**
 * `GET /api/sessions/{id}/threads` (docs/design.md §16 "スレッド", replacing
 * stage 3b's `useComments`/`GET /comments`) — fetched for the lifetime of a
 * `pull_request` session's diff view (`enabled` is the caller's own
 * `kind.type === 'pull_request'` check, same convention as
 * `useReviewInfo`'s `enabled`), NOT re-fetched on every render:
 * `staleTime: Infinity` plus the deliberately narrow invalidation on
 * `keys.threads` above (own mutations, `head_updated`, a submitted review,
 * and a manual Refresh even when `Unchanged`) is what keeps a held
 * session's inline positions stable while the poller has stopped following
 * GitHub's new head (docs/design.md §16 "行コメント" "取得"). Other reviewers' new
 * threads/comments arrive by a manual Refresh and by `useThreadsPolling`'s own timer
 * (§16 "他人のコメントの自動取得"; this hook itself never polls). Called from more
 * than one component (`SplitDiff`/`FileDiffSection` for the inline/tail
 * rendering, `DiffView` for the Review button's count) — TanStack Query
 * dedupes identical query keys into one shared subscription, the same trick
 * `useLspStatus` already relies on being called per-file.
 */
export function useThreads(id: number | undefined, enabled: boolean, poll = false) {
  const readOnly = useDiffSource().readOnly;
  const develop = useDevelopScope();
  // The Develop screen's rail reads the threads while the changes (read-only) show too: Conversations' threads, counts and polling
  // are the pull request's, not the diff's (§69). Its own cache (`developThreads`) is what it reads.
  const active = enabled && id !== undefined && (develop || !readOnly);
  const query = useQuery({
    // The Develop screen's own cache (§68 「取り直し」): the Review diff's `keys.threads` is written only after a head and hold check.
    queryKey: develop ? keys.developThreads(id ?? -1) : readOnlyKey(readOnly, keys.threads(id ?? -1)),
    queryFn: () => getThreads(id as number),
    enabled: active,
    staleTime: Infinity,
    // `poll` (the Develop screen's `SidebarPanels` only, which has no `useThreadsPolling`, §68 「取り直し」):
    // one observer owns the timer, as for `useConversation`.
    refetchInterval: poll
      ? (query) => commentPollInterval(query.state.data, query.state.status === 'error' ? query.state.error : null)
      : false,
  });
  // A disabled query still hands back what the cache holds: a caller that is not enabled sees no data.
  return active ? query : { ...query, data: undefined };
}

/**
 * The New boundary (`ThreadsInfo.last_review_at`, Issue #807, docs/design.md §16
 * "Threads 区画と New の印") read from the `useThreads` cache without fetching or
 * polling (the owner of the fetch is `useThreads`). A thread card uses it to mark
 * New comments; `select` keeps a card from re-rendering on a poll that leaves the
 * boundary as it was. `null` before the first read, and when no review was sent.
 */
export function useThreadsBoundary(id: number): string | null {
  const develop = useDevelopScope();
  return (
    useQuery({
      queryKey: develop ? keys.developThreads(id) : keys.threads(id),
      queryFn: () => getThreads(id),
      enabled: false,
      staleTime: Infinity,
      select: (d) => d.last_review_at,
    }).data ?? null
  );
}

/**
 * The review dialog's own read of `GET /api/sessions/{id}/threads` (Issue #767,
 * docs/design.md §16 "送信前の pending のコメントの一覧"), under its own key and
 * shaped like `useReviewInfo` (never cached, `enabled` is the dialog's open
 * flag). It deliberately never writes `keys.threads`: the diff column places
 * threads from that cache against the session's head, and a read made while
 * the follow is held (`remote_head` set, GitHub ahead) would move every thread
 * to the tail (§16 "他人のコメントの自動取得", `shouldWriteThreadsPoll`).
 */
export function useReviewThreads(id: number | undefined, enabled: boolean) {
  return useQuery({
    queryKey: keys.reviewThreads(id ?? -1),
    queryFn: () => getThreads(id as number),
    enabled: enabled && id !== undefined,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/**
 * `GET /api/sessions/{id}/conversation` (M4 段階 5, #41, docs/design.md
 * §16 "Conversation") — the sidebar's third panel: the PR's own
 * description plus its reviews/issue-comments timeline. Same convention as
 * `useThreads` right above: `enabled` is the caller's own
 * `kind.type === 'pull_request'` check (`SidebarPanels.tsx`, since
 * `local_branch` never renders this panel at all — docs/design.md §16
 * "対象は PR セッションのみ"), `staleTime: Infinity` since this is never
 * cached server-side either (re-read fresh on every actual fetch), and
 * called from more than one place (`SidebarPanels.tsx` for the header's
 * own item count, `ConversationPanel.tsx` for the body) — TanStack Query
 * dedupes the identical query key into one shared subscription. Refetched
 * by a manual Refresh and by the head reconcile (on a moved head) via
 * the shared `keys.session(id)` prefix, same as `threads`/`review` — no
 * dedicated ⟳ on the panel itself (docs/design.md §16 "Conversation"
 * "取り直し"). Other people's new items also arrive every `poll_interval_secs`
 * (§16 "他人のコメントの自動取得"), but only through the one observer passed
 * `poll: true` (`SidebarPanels`'s), the same single-owner rule as `useChecks`:
 * each observer with a `refetchInterval` would run its own timer.
 */
export function useConversation(id: number | undefined, enabled: boolean, poll = false) {
  // A failed fetch leaves the query invalidated (TanStack Query marks it on every error), so
  // selecting the session again re-reads it despite `staleTime: Infinity`; that result decides
  // whether the timer resumes or stops again (§16 "他人のコメントの自動取得").
  return useQuery({
    queryKey: keys.conversation(id ?? -1),
    queryFn: () => getConversation(id as number),
    enabled: enabled && id !== undefined,
    staleTime: Infinity,
    refetchInterval: poll
      ? (query) => commentPollInterval(query.state.data, query.state.status === 'error' ? query.state.error : null)
      : false,
  });
}

/**
 * The timer that re-reads `GET /threads` every `poll_interval_secs` (docs/design.md §16
 * "他人のコメントの自動取得"). Not a `refetchInterval`: a result is written to the cache only
 * when `shouldWriteThreadsPoll` allows it (same head as the session's, no hold, nothing else
 * wrote meanwhile), otherwise it is thrown away. Mount it in ONE place (`DiffView`); `enabled`
 * is the caller's own "a PR session, not read-only". Failures are silent and leave the cache's
 * error state alone; a 401 / 403 (not a rate limit) stops the timer until the cached data is
 * written again (manual Refresh, `invalidateSession`) or the session changes.
 */
export function useThreadsPolling(id: number | undefined, enabled: boolean): void {
  const qc = useQueryClient();
  // Reads the cache without fetching (the owner of the fetch is `useThreads`).
  const cached = useQuery({
    queryKey: keys.threads(id ?? -1),
    queryFn: () => getThreads(id as number),
    enabled: false,
    staleTime: Infinity,
  });
  // Stopped by a 401 / 403 poll: `stopped` is the `dataUpdateCount` (+1 on every write, even within
  // one millisecond) the failed poll started at, so any later write lifts it; `stoppedFor` is the
  // session it belongs to, and selecting another session clears it, so coming back to this one
  // starts again (§16 "他人のコメントの自動取得").
  const [stopped, setStopped] = useState<number | null>(null);
  const [stoppedFor, setStoppedFor] = useState(id);
  if (stoppedFor !== id) {
    setStoppedFor(id);
    setStopped(null);
  }
  const isStopped = stopped !== null && stopped === (qc.getQueryState(keys.threads(id ?? -1))?.dataUpdateCount ?? 0);
  // `cached.dataUpdatedAt` is what re-renders this hook on a write (the count itself is not in the result).
  void cached.dataUpdatedAt;
  const ms = commentPollInterval(cached.data, cached.error);
  const active = enabled && id !== undefined && ms !== false && !isStopped;

  useEffect(() => {
    if (!active) return;
    let alive = true;
    let inFlight = false;
    const key = keys.threads(id);
    const tick = async () => {
      if (inFlight || document.visibilityState === 'hidden') return;
      const session = qc.getQueryData<SessionInfo>(keys.session(id));
      const before = qc.getQueryState(key);
      if (!session || session.remote_head !== null || !before || before.fetchStatus === 'fetching') return;
      const startedCount = before.dataUpdateCount;
      inFlight = true;
      try {
        const res = await getThreads(id);
        if (!alive) return;
        const now = qc.getQueryState(key);
        const nowSession = qc.getQueryData<SessionInfo>(keys.session(id));
        if (
          now &&
          nowSession &&
          shouldWriteThreadsPoll({
            responseHead: res.head_sha,
            sessionHead: nowSession.head_sha,
            remoteHead: nowSession.remote_head,
            startedUpdateCount: startedCount,
            currentUpdateCount: now.dataUpdateCount,
            fetchStatus: now.fetchStatus,
          })
        ) {
          qc.setQueryData<ThreadsInfo>(key, res);
        }
      } catch (e) {
        if (alive && isPollStopError(e))
          setStopped(startedCount);
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => void tick(), ms);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [active, id, ms, qc]);
}

/**
 * `GET /api/sessions/{id}/reviewers` (Issue #840, docs/design.md §43): who is on the PR. `enabled`
 * is the caller's `kind.type === 'pull_request'` check, and it fetches even while the panel is
 * folded (the header's counts). `staleTime: Infinity`; re-read by the head reconcile (the
 * `keys.session(id)` prefix), by a manual Refresh (`useRefresh`), by the viewer's own POST /
 * DELETE (which write the response in), and by `useSubmitReview`.
 *
 * Other people's changes arrive every `poll_interval_secs` (the response carries it, 0 = never),
 * the same rule as `useConversation`'s (§16 "他人のコメントの自動取得"); a 401 / 403 stops it. The one
 * observer that fetches and polls is `SidebarPanels`'s; `ReviewersPanel` and the dialog use
 * `useReviewersCache`, since each observer with a `refetchInterval` would run its own timer.
 */
export function useReviewers(id: number | undefined, enabled: boolean, poll = true) {
  return useQuery({
    queryKey: keys.reviewers(id ?? -1),
    queryFn: () => getReviewers(id as number),
    enabled: enabled && id !== undefined,
    staleTime: Infinity,
    // `poll` false: the Develop screen's closed panel (docs/design.md §68 「取り直し」) reads only once.
    refetchInterval: poll
      ? (query) => commentPollInterval(query.state.data, query.state.status === 'error' ? query.state.error : null)
      : false,
  });
}

/** The cached `keys.reviewers(id)` read without fetching or polling (`enabled: false`), for the
 * readers that are not the polling owner (`useReviewers`): `ReviewersPanel` and the dialog. */
export function useReviewersCache(id: number | undefined) {
  return useQuery({
    queryKey: keys.reviewers(id ?? -1),
    queryFn: () => getReviewers(id as number),
    enabled: false,
    staleTime: Infinity,
  });
}

/**
 * `GET /api/sessions/{id}/reviewers/candidates?q=` (§43 「依頼を足すダイアログ」): the suggestions
 * (`q` empty) or a search. `staleTime` 60 s; the key carries `q`, so a newer search leaves the
 * older one alone, and its request is aborted when the dialog's query moves on.
 */
export function useReviewerCandidates(id: number | undefined, q: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.reviewerCandidates(id ?? -1, q),
    queryFn: ({ signal }) => getReviewerCandidates(id as number, q, signal),
    enabled: enabled && id !== undefined,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/**
 * The shared shape of the Details and Reviewers writes (Issue #1061, docs/design.md §54 「変更」, §43):
 * a write's answer is the list as the server read it right after THAT write, so with two writes in
 * the air the earlier one's answer can still hold what the later one removed, and it can arrive
 * last. Writes of one section that overlap therefore write nothing; the LAST one to settle refetches
 * the list. A write that ran alone cancels the reads in flight (an older poll must not land over the
 * answer) and replaces the cache with its answer.
 *
 * The last overlapped write's `mutateAsync` resolves only after the refetch landed; the others resolve
 * earlier, so a caller that must see the final list (a row re-enabling, the row of a change on its way
 * leaving `lib/detailsWrites.ts`' store) waits with `waitWritesIdle`. If a Refresh or a head follow
 * cancels that refetch with its own read of the list, the cancelled `invalidateQueries` stays pending
 * until that read ends (checked in `DetailsPanel.background.dom.test.ts`), so `waitWritesIdle` does too.
 * A failed refetch does not reject it (`invalidateQueries` swallows the error). With
 * `refetchType: 'all'` the refetch is also made when the list has no observer left (the writer went to
 * another session meanwhile), so coming back does not show the list from before the writes. A list
 * whose observers are all disabled (the panel hidden in the same session) is still not refetched;
 * opening the panel again refetches it (docs/design.md §54 "送ったら閉じる").
 *
 * The overlap is counted here, not with `isMutating`: two writes that resolve in the same tick would
 * both still see the other as running and neither would refetch.
 */
interface WriteState {
  /** Writes between `onMutate` and the start of their `onSettled`. */
  count: number;
  /** Writes between `onMutate` and the end of their `onSettled` (the refetch included). */
  pending: number;
  /** Another write ran while one was running, since the section was last idle. */
  overlapped: boolean;
  idle: (() => void)[];
}
const writeStates = new WeakMap<QueryClient, Map<string, WriteState>>();

function writeStateOf(qc: QueryClient, flag: string): WriteState {
  let map = writeStates.get(qc);
  if (!map) writeStates.set(qc, (map = new Map()));
  let st = map.get(flag);
  if (!st) map.set(flag, (st = { count: 0, pending: 0, overlapped: false, idle: [] }));
  return st;
}

/** Resolves when no write of the section (mutation key) is running any more, the final refetch included;
 * at once when none is. Waits on nothing but the writes' own `onSettled`; the last one's refetch can pause
 * (a failed GET's retry waits while the window is unfocused, a GET that never returns has no
 * timeout) until focus returns or a later write's `cancelQueries` / a manual Refresh cancels
 * it, and the rows stay disabled until then. */
function waitWritesIdle(qc: QueryClient, mutationKey: readonly unknown[]): Promise<void> {
  const st = writeStates.get(qc)?.get(JSON.stringify(mutationKey));
  if (!st || st.pending === 0) return Promise.resolve();
  return new Promise((resolve) => st.idle.push(resolve));
}

function writeSectionOptions<V, R>(
  qc: QueryClient,
  section: { mutationKey: readonly unknown[]; listKey: readonly unknown[]; candidatesKey: readonly unknown[] },
  fn: (variables: V) => Promise<R>,
  write: (info: R) => void,
) {
  const flag = JSON.stringify(section.mutationKey);
  return {
    mutationFn: fn,
    mutationKey: section.mutationKey,
    onMutate: () => {
      const st = writeStateOf(qc, flag);
      st.count++;
      st.pending++;
      if (st.count > 1) st.overlapped = true;
    },
    onSuccess: async (info: R) => {
      const st = writeStateOf(qc, flag);
      if (st.overlapped) return;
      await qc.cancelQueries({ queryKey: section.listKey });
      if (st.overlapped) return; // another write started meanwhile: the last one refetches
      write(info);
      // The candidates leave out what is already set / pending: what was taken off must come back.
      void qc.invalidateQueries({ queryKey: section.candidatesKey });
    },
    onSettled: async (_info: R | undefined, error: unknown) => {
      const st = writeStateOf(qc, flag);
      st.count--;
      try {
        if (st.count > 0) return;
        const overlapped = st.overlapped;
        st.overlapped = false;
        // The end of overlapping writes, or a failure: the change may have been applied in part, or
        // not at all, so the server's truth is unknown until the list is read again.
        if (overlapped || error) {
          void qc.invalidateQueries({ queryKey: section.candidatesKey });
          await qc.invalidateQueries({ queryKey: section.listKey, refetchType: 'all' });
        }
      } finally {
        st.pending--;
        if (st.pending === 0) {
          writeStates.get(qc)?.delete(flag);
          for (const resolve of st.idle.splice(0)) resolve();
        }
      }
    },
  };
}

/** Resolves when no Details write is running (the last one's refetch included). */
export function waitDetailsWritesIdle(qc: QueryClient, id: number): Promise<void> {
  return waitWritesIdle(qc, keys.detailsWrite(id));
}

/** Resolves when no Reviewers write (add, ↻ re-request, remove) is running. */
export function waitReviewersWritesIdle(qc: QueryClient, id: number): Promise<void> {
  return waitWritesIdle(qc, keys.reviewersWrite(id));
}

/** Writes a POST / DELETE answer over the cached list (`not_added` is the POST's alone). */
function writeReviewers(qc: QueryClient, id: number, info: ReviewersInfo): void {
  qc.setQueryData<ReviewersInfo>(keys.reviewers(id), {
    reviewers: info.reviewers,
    viewer_can_request: info.viewer_can_request,
    author_login: info.author_login,
    poll_interval_secs: info.poll_interval_secs,
  });
}

function reviewersWriteOptions<V, R extends ReviewersInfo>(qc: QueryClient, id: number, fn: (body: V) => Promise<R>) {
  return writeSectionOptions(
    qc,
    { mutationKey: keys.reviewersWrite(id), listKey: keys.reviewers(id), candidatesKey: keys.reviewerCandidatesAll(id) },
    fn,
    (info) => writeReviewers(qc, id, info),
  );
}

/**
 * `POST /api/sessions/{id}/reviewers` (§43): adds reviewers, and is the re-request too. The
 * answer replaces the cached list unless writes overlap (see `writeSectionOptions`); the caller
 * reads `not_added` off the result. A failure re-reads the list.
 */
export function useRequestReviewers(id: number) {
  const qc = useQueryClient();
  return useMutation(reviewersWriteOptions(qc, id, (body: ReviewersBody) => requestReviewers(id, body)));
}

/** `DELETE /api/sessions/{id}/reviewers` (§43): takes the named review requests off. */
export function useRemoveReviewRequests(id: number) {
  const qc = useQueryClient();
  return useMutation(reviewersWriteOptions(qc, id, (body: ReviewersBody) => removeReviewRequests(id, body)));
}

/**
 * `GET /api/sessions/{id}/details` (Issue #1055, docs/design.md §54): the Assignees, Labels and
 * Milestone of the PR. `enabled` is "the Details panel is the open one of a PR session": nothing in
 * the heading needs it, so a closed panel does not fetch (the cache, if any, is shown first when it
 * opens). `staleTime: Infinity`; re-read by the head reconcile (`keys.session(id)` prefix), a manual
 * Refresh (`useRefresh`), the viewer's own changes (which write the answer in), and every
 * `poll_interval_secs` while enabled (a 401 / 403 stops it, as `useReviewers`'). `SidebarPanels` is
 * the one observer that fetches and polls; the panel and the dialogs use `useDetailsCache`.
 */
export function useDetails(id: number | undefined, enabled: boolean) {
  return usePolledOnOpen(keys.details(id ?? -1), () => getDetails(id as number), id, enabled);
}

/**
 * The shape of `useDetails` and `useDetailsProjects`: `staleTime: Infinity`, the timed re-read of
 * `poll_interval_secs`, and a re-read on every open (the cache first, then `refetch` once).
 */
function usePolledOnOpen<D extends { poll_interval_secs: number }>(
  queryKey: readonly unknown[],
  queryFn: () => Promise<D>,
  id: number | undefined,
  enabled: boolean,
) {
  const on = enabled && id !== undefined;
  const query = useQuery({
    queryKey,
    queryFn,
    enabled: on,
    staleTime: Infinity,
    refetchInterval: (q) => commentPollInterval(q.state.data, q.state.status === 'error' ? q.state.error : null),
  });
  // Opening the panel (or showing another session's) shows the cache first and reads again: a
  // `staleTime: Infinity` entry would otherwise sit as it was left.
  const wasOn = useRef(false);
  const lastId = useRef(id);
  const { refetch, data } = query;
  useEffect(() => {
    if (lastId.current !== id) {
      lastId.current = id;
      wasOn.current = false;
    }
    if (on && !wasOn.current && data !== undefined) void refetch({ cancelRefetch: false });
    wasOn.current = on;
  }, [on, id, data, refetch]);
  return query;
}

/**
 * `GET /api/sessions/{id}/details/projects` (Issue #1056, docs/design.md §55): the Projects (v2) the PR
 * is in. Read and polled like `useDetails` (and by the same observer, `SidebarPanels`), but a request of
 * its own: its failure or a missing token scope touches no other section.
 */
export function useDetailsProjects(id: number | undefined, enabled: boolean) {
  return usePolledOnOpen(keys.detailsProjects(id ?? -1), () => getDetailsProjects(id as number), id, enabled);
}

/**
 * `GET /api/sessions/{id}/stack` (Issue #1336, docs/design.md §74 「取り直し」): the stacked pull request the
 * session's PR is in. `enabled` is "a session with a PR target is the selected one" (a list's rows never read it).
 * Read when selected (also when coming back to a session whose cache is there: `usePolledOnOpen`), every
 * `poll_interval_secs` (0: never; a 401 / 403 stops it, a rate limit does not), when `popoverOpen` turns true, by the
 * head reconcile and Develop's signature refresh (`keys.session(id)` prefix), a manual Refresh (`useRefresh`), the PR
 * state writes (`onMergeWritten`), and when the PR's state in the session list changes (`stackStateKey`: a merge that
 * finishes after its dialog closed, a merge or close made outside; Review learns it through `session_updated` → the
 * session info → the list, Develop through the list's 30 s read). The list is read from the cache here, not fetched.
 * A failed re-read keeps the last answer (`data` stays; `isError` says the re-read failed). As `useDetails`, a first
 * read that fails starts no poll (`commentPollInterval` needs data). `session_updated` itself does not re-read it, as
 * it does not re-read `details` (`onSessionUpdated` reads an errored query again, and everything but threads when the scope is `all`).
 */
export function useStack(id: number | undefined, enabled: boolean, popoverOpen = false) {
  const qc = useQueryClient();
  const query = usePolledOnOpen(keys.stack(id ?? -1), () => getStack(id as number), id, enabled);
  const { refetch } = query;
  const wasOpen = useRef(false);
  useEffect(() => {
    const opened = enabled && id !== undefined && popoverOpen && !wasOpen.current;
    wasOpen.current = popoverOpen;
    if (opened) void refetch({ cancelRefetch: false });
  }, [enabled, id, popoverOpen, refetch]);
  // The PR's state moved (not the first sight of a session): the stack's entry for it moved too.
  const state = useQuery({
    queryKey: keys.sessions(),
    queryFn: () => apiGet<SessionRecord[]>('/api/sessions'),
    enabled: false,
    staleTime: Infinity,
    select: (rows) => stackStateKey(rows.find((r) => r.id === id)),
  }).data;
  const seen = useRef<{ id: number | undefined; state: string | undefined }>({ id, state });
  useEffect(() => {
    const prev = seen.current;
    seen.current = { id, state };
    if (!enabled || id === undefined || prev.id !== id || prev.state === undefined || state === undefined || prev.state === state) return;
    void qc.invalidateQueries({ queryKey: keys.stack(id), exact: true });
  }, [qc, enabled, id, state]);
  return query;
}

/** The session row's PR for `useStack`: `pr_state` and `pr_draft` of a PR session, and the number and `state` of
 * `branch_pr` for a branch session (another PR in its place moves it too); `undefined` when the row is missing or has
 * no PR read yet. */
function stackStateKey(row: SessionRecord | undefined): string | undefined {
  if (row === undefined) return undefined;
  if (row.kind.type === 'pull_request') return pullRequestSessionState(row) ?? undefined;
  return row.branch_pr === null || row.branch_pr === undefined ? undefined : `${row.branch_pr.number}:${row.branch_pr.state}`;
}

/** Whether the Projects `+` may show (the viewer can edit and the token scope is there): the panel subscribes to this alone, so the poll re-renders only the Projects section. */
export function useDetailsProjectsCanAdd(id: number | undefined) {
  return useQuery({
    queryKey: keys.detailsProjects(id ?? -1),
    queryFn: () => getDetailsProjects(id as number),
    enabled: false,
    staleTime: Infinity,
    select: (d) => d.viewer_can_edit && !d.scope_missing,
  }).data === true;
}

/** The cached `keys.detailsProjects(id)` read without fetching or polling. */
export function useDetailsProjectsCache(id: number | undefined) {
  return useQuery({
    queryKey: keys.detailsProjects(id ?? -1),
    queryFn: () => getDetailsProjects(id as number),
    enabled: false,
    staleTime: Infinity,
  });
}

/** The cached `keys.details(id)` read without fetching or polling, for everyone but `useDetails`' owner. */
export function useDetailsCache(id: number | undefined) {
  return useQuery({
    queryKey: keys.details(id ?? -1),
    queryFn: () => getDetails(id as number),
    enabled: false,
    staleTime: Infinity,
  });
}

/**
 * `GET /api/sessions/{id}/details/candidates?kind=&q=` (§54 「ダイアログ」). `staleTime` 60 s; the key
 * carries `kind` and `q`, and the request is aborted when the dialog's query moves on.
 */
export function useDetailsCandidates<T>(id: number | undefined, kind: DetailsCandidateKind, q: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.detailsCandidates(id ?? -1, kind, q),
    queryFn: ({ signal }) => getDetailsCandidates<T>(id as number, kind, q, signal),
    enabled: enabled && id !== undefined,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/** Writes a change's answer over the cached details (`not_added` is the assignees POST's alone). */
function writeDetails(qc: QueryClient, id: number, info: DetailsInfo): void {
  qc.setQueryData<DetailsInfo>(keys.details(id), {
    assignees: info.assignees,
    labels: info.labels,
    milestone: info.milestone,
    development: info.development,
    subscription: info.subscription,
    participants: info.participants,
    lock: info.lock,
    viewer_can_edit: info.viewer_can_edit,
    viewer_can_create_labels: info.viewer_can_create_labels,
    viewer_login: info.viewer_login,
    poll_interval_secs: info.poll_interval_secs,
  });
}

/** One of the Details writes: the answer replaces the cached details unless writes overlap
 * (`writeSectionOptions`), a failure re-reads them. */
function useDetailsMutation<V, R extends DetailsInfo = DetailsInfo>(id: number, fn: (variables: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation(
    writeSectionOptions(
      qc,
      { mutationKey: keys.detailsWrite(id), listKey: keys.details(id), candidatesKey: keys.detailsCandidatesAll(id) },
      fn,
      (info: R) => writeDetails(qc, id, info),
    ),
  );
}

/** `POST .../details/assignees` (§54): the caller reads `not_added` off the result. */
export function useAddAssignees(id: number) {
  return useDetailsMutation<string[], AssignedDetailsInfo>(id, (logins) => addAssignees(id, logins));
}
export function useRemoveAssignees(id: number) {
  return useDetailsMutation<string[]>(id, (logins) => removeAssignees(id, logins));
}
/** `POST .../details/labels`: `names` are existing labels, `create` the new ones (§54 「ラベルを作る」). A failure
 * re-reads the list and the candidates (`writeSectionOptions`): labels created before it stay in the repository. */
export function useAddLabels(id: number) {
  return useDetailsMutation<{ names: string[]; create: NewLabel[] }>(id, ({ names, create }) => addLabels(id, names, create));
}
export function useRemoveLabels(id: number) {
  return useDetailsMutation<string[]>(id, (names) => removeLabels(id, names));
}
/** Writes a Projects change's answer over the cached list. */
function writeDetailsProjects(qc: QueryClient, id: number, info: DetailsProjectsInfo): void {
  qc.setQueryData<DetailsProjectsInfo>(keys.detailsProjects(id), {
    items: info.items,
    scope_missing: info.scope_missing,
    hidden_count: info.hidden_count,
    viewer_can_edit: info.viewer_can_edit,
    poll_interval_secs: info.poll_interval_secs,
    token_source: info.token_source,
  });
}

/**
 * One of the Projects writes (§55 「変更」): the same shape as the Details writes (`writeSectionOptions`)
 * over its own list. Any failure re-reads the list, a 422 included: of several projects added at once some
 * may already be on GitHub while the server answers only the failure. A 403 `project_scope` is a failure
 * like the others for this (the re-read then tells `scope_missing`).
 */
function useProjectsMutation<V>(id: number, fn: (variables: V) => Promise<DetailsProjectsInfo>) {
  const qc = useQueryClient();
  return useMutation(
    writeSectionOptions(
      qc,
      { mutationKey: keys.detailsProjectsWrite(id), listKey: keys.detailsProjects(id), candidatesKey: keys.detailsCandidatesOf(id, 'projects') },
      fn,
      (info: DetailsProjectsInfo) => writeDetailsProjects(qc, id, info),
    ),
  );
}

/** `POST .../details/projects`: adds the PR to the projects by id. */
export function useAddToProjects(id: number) {
  return useProjectsMutation<string[]>(id, (projectIds) => addToProjects(id, projectIds));
}
/** `DELETE .../details/projects`: takes the PR out of the projects. */
export function useRemoveFromProjects(id: number) {
  return useProjectsMutation<Array<{ project_id: string; item_id: string }>>(id, (items) => removeFromProjects(id, items));
}
/** `PUT .../details/projects/status`: sets (or, with `option_id: null`, clears) a project's Status. */
export function useSetProjectStatus(id: number) {
  return useProjectsMutation<ProjectStatusBody>(id, (body) => setProjectStatus(id, body));
}

/** Resolves when no Projects write is running (the last one's refetch included). */
export function waitProjectsWritesIdle(qc: QueryClient, id: number): Promise<void> {
  return waitWritesIdle(qc, keys.detailsProjectsWrite(id));
}

/** `PUT .../details/milestone`: `null` takes the milestone off. */
export function useSetMilestone(id: number) {
  return useDetailsMutation<number | null>(id, (number) => setMilestone(id, number));
}

/** `PUT .../details/subscription` (§56). */
export function useSetSubscription(id: number) {
  return useDetailsMutation<'subscribed' | 'unsubscribed'>(id, (state) => setSubscription(id, state));
}

/** `PUT .../details/lock` (§56): lock with an optional reason, or unlock. */
export function useSetLock(id: number) {
  return useDetailsMutation<{ locked: boolean; reason: LockReason | null }>(id, ({ locked, reason }) => setLock(id, locked, reason));
}

/**
 * `GET /api/sessions/{id}/checks` (Issue #427, docs/design.md §29) — the CI
 * results of the session's head commit. Like `useConversation`, `enabled` is
 * the caller's own `kind.type === 'pull_request'` check (a `local_branch`
 * session has no checks). `staleTime: Infinity`: re-read by the head
 * reconcile (a moved head) through the shared `keys.session(id)` prefix; a
 * manual Refresh does not touch it. While any
 * check is pending it also refetches every `poll_interval_secs` (the response carries
 * it; 0 = never; §29 "取り直し"), and stops once none is. The one observer that fetches and
 * polls is `SidebarPanels`'s: every other reader (`ChecksPanel`, the detail dialog, the
 * annotation consumers) uses `useChecksCache` / `useChecksSignature`, since each observer of
 * this would run its own `refetchInterval` timer.
 */
export function useChecks(id: number | undefined, enabled: boolean, pollAlways = false) {
  const rerunAt = useAppStore((s) => s.checksRerunAt);
  return useQuery({
    queryKey: keys.checks(id ?? -1),
    queryFn: () => getChecks(id as number),
    enabled: enabled && id !== undefined,
    staleTime: Infinity,
    refetchInterval: (query) => {
      const error = query.state.status === 'error' ? query.state.error : null;
      const interval = checksRefetchInterval(query.state.data, error, rerunAt, Date.now());
      // `pollAlways`: the Develop screen's open panel reads every `poll_interval_secs` even with nothing
      // pending (docs/design.md §68 「取り直し」), as it does the other sections.
      return interval === false && pollAlways ? commentPollInterval(query.state.data, error) : interval;
    },
  });
}

/**
 * `POST /api/sessions/{id}/checks/rerun` (Issue #427 stage 5, §29 "再実行"). A success reads the
 * list again (the re-run gives every check run a new id) and stamps `checksRerunAt`, which
 * `useChecks` reads to keep polling for a while even with nothing pending (GitHub may not have
 * made the new attempt's check runs yet). The callbacks are on the hook, not on `mutate`, so they
 * still run when the dialog that pressed the button has gone (its content is re-keyed when it
 * follows a run to a new id). The stamp is skipped if another session was opened meanwhile.
 */
export function useRerunChecks(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: RerunChecksBody) => rerunChecks(id, body),
    onSuccess: () => {
      const state = useAppStore.getState();
      // The session on screen now: the Develop screen's own in the Develop mode (docs/design.md §68).
      const shownId = state.appMode === 'develop' ? state.developSessionId : state.selectedSessionId;
      if (shownId === id) state.setChecksRerunAt(Date.now());
      return qc.invalidateQueries({ queryKey: keys.checks(id) });
    },
  });
}

/**
 * `annotationsSignature` of what `useChecks` has cached (`undefined` until it is), read without
 * fetching or polling (`enabled: false`): the annotation consumers (every file's diff, the file
 * header, Files) need only that string, and each observer of `useChecks` would run its own
 * `refetchInterval` timer. `select` is the module's function, so its result is compared by value
 * and a poll that changes nothing re-renders none of them. The one that fetches is the sidebar's
 * (`SidebarPanels`).
 */
export function useChecksSignature(id: number | undefined) {
  return useQuery({
    queryKey: keys.checks(id ?? -1),
    queryFn: () => getChecks(id as number),
    enabled: false,
    staleTime: Infinity,
    select: annotationsSignature,
  });
}

/**
 * The cached Checks list (and its loading / error state) read without fetching or polling
 * (`enabled: false`), for the readers that are not the polling owner (`useChecks`, see there):
 * `ChecksPanel` and the detail dialog. `select` narrows the result; pass a stable function.
 */
export function useChecksCache<T = ChecksInfo>(id: number | undefined, select?: (info: ChecksInfo) => T) {
  return useQuery({
    queryKey: keys.checks(id ?? -1),
    queryFn: () => getChecks(id as number),
    enabled: false,
    staleTime: Infinity,
    select: select as (info: ChecksInfo) => T,
  });
}

/**
 * `GET /api/sessions/{id}/checks/runs/{check_run_id}` (Issue #427 stage 4, §29 "詳細のダイアログ"):
 * steps, every annotation and the output of one check run. `enabled` is "the dialog is showing
 * it"; it is re-read on each open (a run may have finished since), not polled.
 */
export function useCheckRunDetail(id: number | undefined, checkRunId: number | null, enabled: boolean) {
  return useQuery({
    queryKey: keys.checkRunDetail(id ?? -1, checkRunId ?? -1),
    queryFn: () => getCheckRunDetail(id as number, checkRunId as number),
    enabled: enabled && id !== undefined && checkRunId !== null,
    staleTime: 0,
  });
}

/**
 * `GET /api/sessions/{id}/checks/jobs/{job_id}/log` (§29 "ログ"). A finished job's log never
 * changes (`staleTime: Infinity`); `available: false` (the job was still running) is stale at
 * once, so a later open reads it again; `never_ran` never changes either.
 */
export function useCheckLog(id: number | undefined, jobId: number | null, enabled: boolean) {
  return useQuery({
    queryKey: keys.checkLog(id ?? -1, jobId ?? -1),
    queryFn: () => getCheckLog(id as number, jobId as number),
    enabled: enabled && id !== undefined && jobId !== null,
    staleTime: (query) => (query.state.data?.available || query.state.data?.never_ran ? Infinity : 0),
  });
}

/**
 * `GET /api/sessions/{id}/checks/annotations` (Issue #427, §29) — every
 * annotation of the head commit's check runs (up to 1000, `truncated`
 * beyond). `signature` is `lib/checks.ts`'s `annotationsSignature` of the
 * list: it is part of the key, so a list refetch that changes a check run's
 * annotation count (a re-run's new ids, annotations arriving mid-run) refetches
 * this too, `keepPreviousData` keeping the old cards up meanwhile. An empty
 * signature (no check run has annotations) never fetches. Still under
 * `['session', id]`, so the head reconcile reaches it.
 */
export function useCheckAnnotations(id: number | undefined, signature: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.checkAnnotations(id ?? -1, signature),
    queryFn: () => getCheckAnnotations(id as number),
    enabled: enabled && id !== undefined && signature !== '',
    staleTime: Infinity,
    placeholderData: keepPreviousData,
  });
}

/**
 * `GET /api/sessions/{id}/suggestions` (Issue #347, docs/design.md §24) — the
 * Suggestions panel's list, the cards on the diff and the header's count.
 * Unlike `useThreads`/`useConversation` this is valid for a `local_branch`
 * session too (a self-review before the PR exists), so there is no
 * `enabled` beyond the id. `staleTime: Infinity`: the server tells this
 * client when it changes (SSE `suggestions_updated`, `api/events.ts`), and a
 * head update drops it through the shared `keys.session(id)` prefix. Called
 * from several places (`SidebarPanels`, `SuggestionsPanel`, every file's
 * diff) — TanStack Query dedupes the identical key into one subscription.
 */
export function useSuggestions(id: number | undefined) {
  const readOnly = useDiffSource().readOnly;
  const offered = useCan('suggestionsQuestions');
  return useQuery({
    queryKey: readOnlyKey(readOnly, keys.suggestions(id ?? -1)),
    queryFn: () => getSuggestions(id as number),
    enabled: id !== undefined && !readOnly && offered,
    staleTime: Infinity,
  });
}

/** `POST .../suggestions/runs` — starts a run. The server answers 202 and
 * announces the start (and the end) with `suggestions_updated`; the
 * invalidate here is just the "in case" for a missed event. */
export function useStartSuggestionRun(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: StartSuggestionRunBody) => postSuggestionRun(id, body),
    // A run this tab just started is "seen" at once (Issue #380): the list
    // read that shows it may arrive after the reader moved to another
    // session, and `✦ N` must not count their own run.
    onSuccess: (data) => {
      useAppStore.getState().markSuggestionRunSeenRunning(id, data.run_id);
      void qc.invalidateQueries({ queryKey: keys.sessions() });
    },
    // Not returned: the dialog closes on the POST's success at once (the SSE
    // event follows anyway); nothing waits on this re-read.
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.suggestions(id) });
    },
  });
}

/** `DELETE .../suggestions/runs/{run_id}`. Settled either way: a 409
 * `already_finished` just means "read the list again". */
export function useCancelSuggestionRun(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (runId: number) => cancelSuggestionRun(id, runId),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.suggestions(id) }),
  });
}

/** `PUT .../{suggestion_id}/state` — Deny (`denied`) / Restore (`open`). The
 * response is the updated suggestion, folded into the cache before the
 * re-read. */
export function usePutSuggestionState(id: number, suggestionId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: keys.suggestionState(id, suggestionId),
    mutationFn: ({ state }: { state: 'open' | 'denied' }) => putSuggestionState(id, suggestionId, state),
    onSuccess: (updated) => {
      qc.setQueryData<SuggestionsResponse>(keys.suggestions(id), (prev) =>
        prev ? { ...prev, suggestions: prev.suggestions.map((s) => (s.id === updated.id ? updated : s)) } : prev,
      );
    },
    // Returned, so the mutation stays pending until the re-read is in (the
    // buttons don't come back before the list is current).
    onSettled: () => qc.invalidateQueries({ queryKey: keys.suggestions(id) }),
  });
}

/**
 * `POST .../{suggestion_id}/accept` — the suggestion becomes a Pending
 * comment in the reviewer's pending review, so on success both
 * `keys.suggestions` (the card / row goes) and `keys.threads` (the new
 * Pending thread appears) are re-read. Settled: a failure (409
 * `already_accepted`, `stale_head`, ...) also re-reads the suggestions.
 * `body` is the edited text (omitted = as written).
 */
export function useAcceptSuggestion(id: number, suggestionId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: keys.suggestionAccept(id, suggestionId),
    mutationFn: ({ body }: { body?: string }) => acceptSuggestion(id, suggestionId, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.threads(id) }),
    // Returned: pending until both re-reads are in.
    onSettled: () => qc.invalidateQueries({ queryKey: keys.suggestions(id) }),
  });
}

/** `POST .../accept-all` — same invalidation as {@link useAcceptSuggestion}
 * (some may have been accepted even when others failed). */
export function useAcceptAllSuggestions(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: keys.suggestionAcceptAll(id),
    mutationFn: () => acceptAllSuggestions(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.threads(id) }),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.suggestions(id) }),
  });
}

/** `POST .../deny-all` with the ids the reader is looking at. Its pending
 * state lasts until the suggestions re-read is in (`onSettled` returns it),
 * so the buttons come back only once the list is current. */
export function useDenyAllSuggestions(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: keys.suggestionDenyAll(id),
    mutationFn: (ids: number[]) => denyAllSuggestions(id, ids),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.suggestions(id) }),
  });
}

/** `POST .../delete` with the denied ids to remove (one for a row's trash, all
 * of them for Delete all). Pending until the suggestions re-read is in. */
export function useDeleteSuggestions(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: keys.suggestionDelete(id),
    mutationFn: (ids: number[]) => deleteSuggestions(id, ids),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.suggestions(id) }),
  });
}

/**
 * `GET /api/sessions/{id}/questions` (Issue #774, docs/design.md §41) — the
 * cards on the diff and the sidebar's Questions section. Valid for a
 * `local_branch` session too, like {@link useSuggestions}; `staleTime:
 * Infinity` for the same reason (SSE `questions_updated` tells this client
 * when it changes, and a head update drops it through the shared
 * `keys.session(id)` prefix).
 */
export function useQuestions(id: number | undefined) {
  const readOnly = useDiffSource().readOnly;
  const offered = useCan('suggestionsQuestions');
  return useQuery({
    queryKey: readOnlyKey(readOnly, keys.questions(id ?? -1)),
    queryFn: async () => {
      const data = await getQuestions(id as number);
      // A follow-up box of a thread that no longer exists (deleted elsewhere) is dropped.
      const { followUpDrafts, setFollowUpDraft } = useAppStore.getState();
      const alive = new Set(data.threads.map((t) => t.id));
      for (const threadId of Object.keys(followUpDrafts).map(Number)) {
        if (!alive.has(threadId)) setFollowUpDraft(threadId, '');
      }
      return data;
    },
    enabled: id !== undefined && !readOnly && offered,
    staleTime: Infinity,
  });
}

/**
 * `POST .../questions` — asks the first question of a new thread. The server
 * answers 202 and announces the start and the end with `questions_updated`;
 * the re-read here is the "in case" for a missed event.
 *
 * Closes `store.ts`'s `commentDraft` when it still targets exactly this
 * question's spot (and is a draft of this session, not a note: Issue #1595, docs/design.md §16 「送ったセッションの下書きだけ」; the card tab is
 * set only while the session is shown), from the hook-level `onSuccess` for the same reason as
 * {@link useAddComment} (the editor can unmount before the response arrives).
 */
export const askMutationKey = (id: number) => ['askQuestion', id] as const;
export const addCommentMutationKey = (id: number) => ['addComment', id] as const;
export const updateCommentMutationKey = (id: number) => ['updateComment', id] as const;
export const updateThreadCommentMutationKey = (id: number) => ['updateThreadComment', id] as const;

/** Issue #1586: the filter of the sends in flight that came from `draft` (matched the way `onSuccess` / `onError` match it:
 * a reply on its thread, an edit on its comment, a new comment or a question on its place). Read by `useIsMutating` to keep
 * Submit off, also in an editor made again after the send began, and synchronously (`qc.isMutating`) at the head of `submit()`. */
export function draftSendFilter(id: number, draft: CommentDraft | null): MutationFilters {
  return {
    predicate: (m) => {
      const key = m.options.mutationKey;
      if (draft === null || key === undefined || key[1] !== id) return false;
      const v = m.state.variables as { threadId?: string; commentId?: string; path: string; subject?: 'file' | 'line'; side?: DiffSide; line?: number } | undefined;
      if (v === undefined) return false;
      switch (key[0]) {
        case 'addReply':
          return draft.replyToThreadId !== null && v.threadId === draft.replyToThreadId;
        case 'updateComment':
        case 'updateThreadComment':
          return draft.commentId !== null && v.commentId === draft.commentId;
        case 'addComment':
        case 'askQuestion':
          return draftMatchesNew(draft, v);
        default:
          return false;
      }
    },
  };
}

/** Whether a send of `draft` is in flight, read again on every render (`useIsMutating` keeps the filters of its first render until the
 * next cache event, so a draft that changed while a send was on its way would be judged by the old one) and on every cache event. */
export function useDraftSending(id: number, draft: CommentDraft | null): boolean {
  const qc = useQueryClient();
  const cache = qc.getMutationCache();
  const subscribe = useCallback((notify: () => void) => cache.subscribe(notify), [cache]);
  return useSyncExternalStore(subscribe, () => qc.isMutating(draftSendFilter(id, draft)) > 0);
}

export function useAskQuestion(id: number) {
  const qc = useQueryClient();
  const sessionHead = useSession(id).data?.head_sha;
  return useMutation({
    mutationKey: askMutationKey(id),
    // The line numbers belong to the diff the reader is looking at, so the
    // head sent is that diff's (`viewedHeadFor`, a forced diff included), not
    // the session record's — which a head update may have moved already.
    mutationFn: (body: Omit<AskQuestionBody, 'head_sha'>) => {
      const head = viewedHeadFor(qc, id, body.path) ?? sessionHead;
      // Never send an empty head (the server would answer 400): the session is not loaded yet.
      if (head === undefined) return Promise.reject(new SessionNotLoadedError());
      return postQuestion(id, { ...body, head_sha: head });
    },
    // The head the line numbers were sent against (see `tabsHead`).
    onMutate: (variables) => viewedHeadFor(qc, id, variables.path),
    onError: (err, variables) => {
      // Only while the draft is still a question: its tab may have been switched to Comment while this was in flight.
      useAppStore
        .getState()
        .setCommentDraftSubmitErrorWhere(ofSession(id, (d) => draftMatchesNew(d, variables) && d.mode === 'question'), { askError: err });
      // The head moved under the diff the question was asked on: the same as a Viewed mark
      // (`useSetFileState`'s onError) — read the session, files and diffs again; no toast.
      if (err instanceof ApiError && err.status === 409 && err.code === 'head_moved') {
        void qc.invalidateQueries({ queryKey: keys.session(id), exact: true });
        void qc.invalidateQueries({ queryKey: keys.files(id) });
        void qc.invalidateQueries({ queryKey: keys.fileDiff(id, variables.path) });
        void qc.invalidateQueries({ queryKey: keys.allDiffs(id) });
      }
    },
    onSuccess: (_data, variables, sentHead) => {
      useAppStore.getState().closeCommentDraftWhere(ofSession(id, (d) => draftMatchesNew(d, variables)));
      // The new thread must not hide behind the Comments tab of its line (docs/design.md §41 "行の下のタブ"). Only while the session is the one Review's view belongs to (#1595, §89).
      if (isReviewViewSession(id) && sentHead === viewedHeadFor(qc, id, variables.path)) {
        useAppStore.getState().setCardTab(cardTabKey(variables.path, variables.side, variables.line), 'question');
      }
    },
    onSettled: () => qc.invalidateQueries({ queryKey: keys.questions(id) }),
  });
}

/** `POST .../questions/{thread_id}/turns` — a follow-up question. */
export function useAskFollowUp(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ threadId, body }: { threadId: number; body: FollowUpBody }) => postQuestionTurn(id, threadId, body),
    // Hook-level (the card may be unmounted by the virtualizer before the
    // response): the sent text is dropped from the store's follow-up box.
    onMutate: () => tabsHead(qc, id),
    onSuccess: (_data, { threadId, body }, sentHead) => {
      // Text typed while the send was in flight is kept.
      const { followUpDrafts, setFollowUpDraft } = useAppStore.getState();
      if ((followUpDrafts[threadId] ?? '') === body.question) setFollowUpDraft(threadId, '');
      const thread = qc.getQueryData<QuestionsResponse>(keys.questions(id))?.threads.find((t) => t.id === threadId);
      if (thread && isReviewViewSession(id) && sentHead === tabsHead(qc, id)) useAppStore.getState().setCardTab(cardTabKey(thread.path, thread.side, thread.line), 'question');
    },
    onSettled: () => qc.invalidateQueries({ queryKey: keys.questions(id) }),
  });
}

/** `DELETE .../questions/turns/{turn_id}` — Cancel. Settled either way: a 409
 * `already_finished` just means "read the list again". */
export function useCancelQuestionTurn(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (turnId: number) => cancelQuestionTurn(id, turnId),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.questions(id) }),
  });
}

/** `DELETE .../questions/{thread_id}` — deletes the thread. */
export function useDeleteQuestionThread(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (threadId: number) => deleteQuestionThread(id, threadId),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.questions(id) }),
  });
}

/**
 * Whether any Accept / Deny / Restore / Accept all / Deny all / Delete of this session is in
 * flight (prefix match on the mutation keys). Their pending state lasts until
 * the suggestions AND threads re-reads are in, so "false" means both are
 * current — what `RenderedDiff` waits for before judging a popover empty.
 */
export function useSuggestionsMutating(id: number): boolean {
  return useIsMutating({ mutationKey: ['session', id, 'suggestions'] }) > 0;
}

/**
 * Whether anything that would change suggestion `suggestionId` is in flight
 * for this session: its own Accept, its own Deny / Restore, Accept all,
 * Deny all or a Delete (one or all).
 * The card and the sidebar row both disable their buttons on this, so the
 * two surfaces (and Accept all) can't act on the same suggestion at once.
 */
export function useSuggestionBusy(id: number, suggestionId: number): boolean {
  const accepting = useIsMutating({ mutationKey: keys.suggestionAccept(id, suggestionId) });
  const deciding = useIsMutating({ mutationKey: keys.suggestionState(id, suggestionId) });
  const acceptingAll = useIsMutating({ mutationKey: keys.suggestionAcceptAll(id) });
  const denyingAll = useIsMutating({ mutationKey: keys.suggestionDenyAll(id) });
  const deleting = useIsMutating({ mutationKey: keys.suggestionDelete(id) });
  return accepting + deciding + acceptingAll + denyingAll + deleting > 0;
}

/**
 * `POST /api/sessions/{id}/conversation/comments` (M4 段階 5 段階 3, #41,
 * docs/design.md §16 "Conversation" "投稿欄") — on success, invalidates
 * `keys.conversation(id)` (same reasoning as {@link useAddReply}: one new
 * item, not worth folding into the cache by hand), clears the composer's
 * own stored draft (`store.ts`'s `conversationDrafts`) IF it still matches
 * what was actually sent, and plays the `comment` Party Snake
 * (`playPartySnake`, docs/design.md §16 "投稿欄").
 *
 * `mutationKey: ['conversationPost', id]` — read back by
 * `ConversationComposer` via `useIsMutating({ mutationKey })`, so a
 * SECOND composer instance (the sidebar panel's own, mounted fresh after
 * the reader opens `ConversationDialog` mid-request) can see that a post
 * for this session is already in flight, even though its own local
 * `addComment.isPending` knows nothing about a request some
 * OTHER, now-unmounted instance started.
 *
 * The draft-clear and Party Snake both live HERE, in the mutation's own
 * hook-level `onSuccess` — reading `useAppStore.getState()` directly
 * rather than a value closed over from the caller — not as callbacks
 * passed to the `.mutate()` call in `ConversationPanel.tsx`'s
 * `ConversationComposer`: same reasoning as {@link useAddComment}'s own
 * doc. `ConversationComposer` isn't just anchored to a session any more
 * (M4 段階 5 追補) — it can unmount mid-request when the reader opens
 * `ConversationDialog` right after hitting Comment (the sidebar swaps to
 * the "Shown in the dialog" placeholder the instant the dialog opens,
 * unmounting the sidebar's own composer), and a per-`mutate()`-call
 * callback has no guarantee of still running once its caller is gone.
 * `onPosted` (the scroll-to-just-posted-comment target) is the one thing
 * that STAYS a per-call callback: it's `ConversationPanel`'s own local
 * `scrollToId` state, not anything in the store, and if the composer that
 * posted happens to be the one that unmounted in that same race, there is
 * genuinely no longer any mounted scroll container to scroll — a missed
 * scroll there is harmless, unlike a stale draft or a reaction that never
 * plays.
 *
 * The draft-clear is conditional (`currentDraft === variables.body`,
 * `variables` being the exact `{ body }` this POST sent) rather than an
 * unconditional clear: without it, text the reader typed INTO the box
 * while this request was still in flight — building on, or replacing,
 * what had already been sent — would be silently wiped out from under
 * them the instant the (unrelated, already-in-flight) request resolves.
 * Only a draft that's still exactly the thing that just got posted counts
 * as "nothing new to lose".
 *
 * A failure is the hook's to keep too (Issue #1594, docs/design.md §16 "送信の失敗"): `onError` writes the raw error to
 * `conversationPostErrors[id]` for the composer to word when drawn, so a composer unmounted mid-request (the dialog, a
 * hidden panel, a session switch) does not lose it. The next post (`onMutate`) and a success clear it; editing the draft
 * does not.
 */
export function useAddConversationComment(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['conversationPost', id],
    mutationFn: (body: AddConversationCommentBody) => postConversationComment(id, body),
    onMutate: () => {
      useAppStore.getState().setConversationPostError(id, null);
    },
    onError: (err) => {
      useAppStore.getState().setConversationPostError(id, err);
    },
    onSuccess: (_comment, variables) => {
      useAppStore.getState().setConversationPostError(id, null);
      void qc.invalidateQueries({ queryKey: keys.conversation(id) });
      const currentDraft = useAppStore.getState().conversationDrafts[id] ?? '';
      if (currentDraft === variables.body) {
        useAppStore.getState().setConversationDraft(id, '');
      }
      useAppStore.getState().playPartySnake('comment');
    },
  });
}

/**
 * `PATCH /api/sessions/{id}/conversation/{comments|reviews}/{id}` (Issue #43,
 * docs/design.md §16 "Conversation" "自分の項目の編集"). On success writes the
 * response's `body`/`body_rendered` into the matching (same type and id) item of the
 * cached conversation, invalidates it, and closes the session's edit box if it is still
 * on that item. As with {@link useAddConversationComment} this lives in the hook-level
 * `onSuccess` (the panel can unmount mid-request when the dialog opens). No Party Snake,
 * no scroll — it is not a new post.
 *
 * `mutationKey: ['conversationEdit', id]` lets a remounted box see an edit in flight.
 *
 * A failure is kept on the edit (`ConversationEdit.submitError`, Issue #1594, docs/design.md §16 "送信の失敗") by `onError`,
 * only while the session's edit is still on the item that was sent (the match `onSuccess` closes it by); the next send
 * (`onMutate`) clears it.
 */
export function useUpdateConversationItem(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['conversationEdit', id],
    mutationFn: (v: { itemType: 'comment' | 'review'; itemId: string; body: string }) =>
      v.itemType === 'comment'
        ? updateConversationComment(id, v.itemId, { body: v.body })
        : updateConversationReview(id, v.itemId, { body: v.body }),
    onMutate: (v) => {
      useAppStore.getState().setConversationEditSubmitError(id, v.itemType, v.itemId, null);
    },
    onError: (err, v) => {
      useAppStore.getState().setConversationEditSubmitError(id, v.itemType, v.itemId, err);
    },
    onSuccess: (updated, variables) => {
      qc.setQueryData<ConversationInfo>(keys.conversation(id), (old) =>
        old
          ? {
              ...old,
              items: old.items.map((it): ConversationItem =>
                it.type === variables.itemType && it.id === variables.itemId
                  ? { ...it, body: updated.body, body_rendered: updated.body_rendered }
                  : it,
              ),
            }
          : old,
      );
      void qc.invalidateQueries({ queryKey: keys.conversation(id) });
      const edit = useAppStore.getState().conversationEdits[id];
      if (edit && edit.itemType === variables.itemType && edit.itemId === variables.itemId) {
        useAppStore.getState().closeConversationEdit(id);
      }
    },
  });
}

/**
 * `DELETE /api/sessions/{id}/conversation/comments/{comment_id}` (Issue #232, docs/design.md §16
 * "Conversation" "自分のコメントの削除") — on success drops that comment from the cached
 * conversation right away (`setQueryData`), then invalidates it to refetch. An edit box still
 * open on the vanished item is closed by `ConversationScroll`'s "item no longer in the list"
 * effect, so nothing closes it here.
 *
 * `mutationKey: ['conversationDelete', id]` lets a remounted card (sidebar <-> dialog) see a
 * delete in flight.
 *
 * A failure is kept per item (`conversationDeleteErrors`, Issue #1594, docs/design.md §16 "送信の失敗") by `onError`; the
 * next delete of that item (`onMutate`) and a success clear it.
 */
export function useDeleteConversationComment(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['conversationDelete', id],
    mutationFn: (v: { itemId: string }) => deleteConversationComment(id, v.itemId),
    onMutate: (v) => {
      useAppStore.getState().setConversationDeleteError(id, v.itemId, null);
    },
    onError: (err, v) => {
      useAppStore.getState().setConversationDeleteError(id, v.itemId, err);
    },
    onSuccess: (_data, variables) => {
      useAppStore.getState().setConversationDeleteError(id, variables.itemId, null);
      qc.setQueryData<ConversationInfo>(keys.conversation(id), (old) =>
        old
          ? { ...old, items: old.items.filter((it) => !(it.type === 'comment' && it.id === variables.itemId)) }
          : old,
      );
      void qc.invalidateQueries({ queryKey: keys.conversation(id) });
    },
  });
}

/** Issue #1595 (docs/design.md §16 「送ったセッションの下書きだけ」): `match` narrowed to a draft of session `id` (the one a send was made
 * in; `sessionId` is stamped where the draft is made). Every send hook passes its match through this to `closeCommentDraftWhere` /
 * `setCommentDraftSubmitErrorWhere` / `findCommentDraft` (which also look at the parked drafts and leave notes out, #1596), so a result of
 * session A never lands on a draft of B that happens to sit at the same place / thread / comment. */
function ofSession(id: number, match: (draft: CommentDraft) => boolean): (draft: CommentDraft) => boolean {
  return (draft) => draft.sessionId === id && match(draft);
}

/** Issue #1595: whether session `id` is the one Review's view belongs to (the card tabs are one global map, so only that session's result may write them;
 * `reviewViewSessionId`, §89「Develop モードの間の Review の選択」). */
function isReviewViewSession(id: number): boolean {
  return reviewViewSessionId(useAppStore.getState()) === id;
}

/** Issue #1586: whether `draft` is the NEW draft (not a reply or an edit) that a send of `sent` came from, matched on
 * `(path, side, line)` — the only handle a not-yet-created comment has; a file draft on `(path, subject: 'file')`. Shared by
 * the `onSuccess` that closes the draft and the `onError` that writes its `submitError`. */
function draftMatchesNew(
  draft: CommentDraft | null,
  sent: { path: string; subject?: 'file' | 'line'; side?: DiffSide; line?: number },
): boolean {
  return (
    draft !== null &&
    draft.commentId === null &&
    draft.replyToThreadId === null &&
    draft.path === sent.path &&
    (sent.subject === 'file'
      ? draft.subject === 'file'
      : draft.subject === 'line' && draft.side === sent.side && draft.line === sent.line)
  );
}

/**
 * `POST /api/sessions/{id}/comments` (unchanged by stage 4b — still how a
 * NEW comment/thread is created) — on success, invalidates `keys.threads`
 * (the response is a `PendingComment`, not a `Thread`, so there's no cheap
 * way to fold it into the cached thread list the way stage 3 folded it into
 * `comments`; a refetch is simplest and this is a rare-ish mutation, not a
 * per-keystroke one).
 *
 * Also closes `store.ts`'s `commentDraft` when it still targets exactly
 * this new comment's spot (a POST always came from a NEW draft —
 * `commentId === null && replyToThreadId === null` — matched on `(path,
 * side, line)`, the only handle a not-yet-created comment has; a file draft
 * matches on `(path, subject: 'file')`; and only a draft of THIS session, via {@link ofSession}: Issue #1595,
 * docs/design.md §16 「送ったセッションの下書きだけ」, as for the card tab). This lives
 * HERE, in the mutation's own hook-level `onSuccess`, not as a callback
 * passed to the `.mutate()` call in `CommentEditor.tsx`: that component
 * (and its row) can unmount before the request resolves (the virtualizer
 * scrolling it out of the overscan window, or the reader switching files
 * entirely), and a per-call callback has no guarantee of still running once
 * its caller is gone — TanStack Query mutations aren't cancelled by an
 * unmount, but per-`mutate()` callbacks are observer-bound. Reading
 * `commentDraft` fresh via `useAppStore.getState()` (not a value captured
 * in this hook's own closure, which only runs once) is what makes "still
 * targets this spot" correct even if the reader opened/closed other drafts
 * in the meantime.
 */
export function useAddComment(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: addCommentMutationKey(id),
    // `fromQuestionThreadId` (a draft made by a question card's `Post as comment`) and `draftMode` stay out of the request.
    mutationFn: ({ fromQuestionThreadId: _from, draftMode: _mode, ...body }: AddCommentBody & { fromQuestionThreadId?: number; draftMode?: CommentDraftMode }) =>
      addComment(id, body),
    onMutate: () => tabsHead(qc, id),
    // Issue #1417: a 409 says the head moved on GitHub; if the poller has written a hold, the session shows it (held).
    onError: (err, variables) => {
      if (err instanceof ApiError && err.status === 409) void qc.invalidateQueries({ queryKey: keys.session(id), exact: true });
      // Only while the draft is still on the tab it was sent from (`draftMode`, the draft's own: a draft whose mode is Question
      // where Question is not available is sent as a comment): the tab may have been switched while this was in flight.
      useAppStore
        .getState()
        .setCommentDraftSubmitErrorWhere(
          ofSession(id, (d) => draftMatchesNew(d, variables) && d.mode === variables.draftMode),
          err instanceof ApiError && err.status === 409 ? { headMoved: true } : { message: failureMessage(err) },
        );
    },
    onSuccess: (_comment, variables, sentHead) => {
      void qc.invalidateQueries({ queryKey: keys.threads(id) });
      useAppStore.getState().closeCommentDraftWhere(ofSession(id, (d) => draftMatchesNew(d, variables)));
      // Issue #1007 (docs/design.md §41 "行コメントにする"): a comment made from a question card replaces it. The
      // thread is the one the send was made with (the draft may be gone or replaced by now). A failed send never
      // gets here, so the question stays; a failed delete is told (not a 404: it is gone), the comment being posted.
      const fromQuestion = variables.fromQuestionThreadId;
      if (fromQuestion !== undefined) {
        deleteQuestionThread(id, fromQuestion)
          .then(() => useAppStore.getState().setFollowUpDraft(fromQuestion, ''))
          .catch((err: unknown) => {
            if (err instanceof ApiError && err.status === 404) return;
            useAppStore
              .getState()
              .pushToast(currentT()('diff.question.postDeleteFailed', { message: err instanceof Error ? err.message : String(err) }), 'danger');
          })
          .finally(() => void qc.invalidateQueries({ queryKey: keys.questions(id) }));
      }
      // A file comment has no line card (no Comments / Questions tabs).
      if (variables.subject !== 'file' && isReviewViewSession(id) && sentHead === tabsHead(qc, id)) {
        useAppStore.getState().setCardTab(cardTabKey(variables.path, variables.side, variables.line), 'comment');
      }
    },
  });
}

/** `PATCH /api/sessions/{id}/comments/{comment_id}` (unchanged by stage
 * 4b — still how the viewer edits their own pending comment). M4 段階 4b
 * review fix (S4): writes the response's `body` straight into the cached
 * thread's matching comment (the edited card shows the new text the
 * instant this resolves, not after whatever `staleTime: Infinity`-
 * respecting refetch happens to come next) BEFORE invalidating for good
 * measure. Nothing else about the comment (its `pending`/`mine`, the
 * thread's own `resolved`/`can_resolve`/…) can change from a PATCH — only
 * `body` needs patching. 2026-09-22 (review fix, M4 "Markdown" k1 c1):
 * `body_rendered` gets patched alongside `body` — `ThreadCard` displays
 * `body_rendered` (`<Markdown>`), not `body`, so patching `body` alone left
 * the card showing the OLD rendered text even though the raw `body` had
 * already updated underneath it. Closes a matching `commentDraft` the same
 * way, keyed by `id` (an edit's draft always carries the `commentId` it's
 * editing) rather than position, of this session only (Issue #1595, {@link ofSession}) — same "hook-level, not a call-site
 * callback" reasoning. */
export function useUpdateComment(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: updateCommentMutationKey(id),
    mutationFn: ({ commentId, body }: { commentId: string; body: string }) =>
      updateComment(id, commentId, { body }),
    onSuccess: (comment) => applyEditedComment(qc, id, comment),
    onError: (err, variables) => setEditError(id, variables.commentId, err),
  });
}

/** `PATCH /api/sessions/{id}/threads/{thread_id}/comments/{comment_id}`
 * (issue #43, docs/design.md §16 "スレッド") — edits one of the viewer's own
 * PUBLISHED comments. Same cache write and draft closing as
 * {@link useUpdateComment} ({@link applyEditedComment}). */
export function useUpdateThreadComment(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: updateThreadCommentMutationKey(id),
    mutationFn: ({ threadId, commentId, body }: { threadId: string; commentId: string; body: string }) =>
      updateThreadComment(id, threadId, commentId, { body }),
    onSuccess: (comment) => applyEditedComment(qc, id, comment),
    onError: (err, variables) => setEditError(id, variables.commentId, err),
  });
}

/** Issue #1586: a failed edit is told on the draft that is still editing `commentId`. */
function setEditError(id: number, commentId: string, err: unknown) {
  useAppStore.getState().setCommentDraftSubmitErrorWhere(ofSession(id, (d) => d.commentId === commentId), { message: failureMessage(err) });
}

/** What both edit hooks do once the server answers: write the response's
 * `body`/`body_rendered` into the matching cached comment, invalidate, and
 * close a `commentDraft` that was editing it. */
function applyEditedComment(qc: QueryClient, id: number, comment: Pick<ThreadComment, 'id' | 'body' | 'body_rendered'>) {
  qc.setQueryData<ThreadsInfo>(keys.threads(id), (prev) =>
    prev
      ? {
          ...prev,
          threads: prev.threads.map((t) =>
            t.comments.some((c) => c.id === comment.id)
              ? {
                  ...t,
                  comments: t.comments.map((c) =>
                    c.id === comment.id ? { ...c, body: comment.body, body_rendered: comment.body_rendered } : c,
                  ),
                }
              : t,
          ),
        }
      : prev,
  );
  void qc.invalidateQueries({ queryKey: keys.threads(id) });
  useAppStore.getState().closeCommentDraftWhere(ofSession(id, (d) => d.commentId === comment.id));
}

/** `DELETE /api/sessions/{id}/comments/{comment_id}` (unchanged by stage
 * 4b). M4 段階 4b review fix (S4): drops the comment from its cached thread
 * immediately (a `DELETE` answers 204, so there's no response body to read
 * it back from) — and drops the WHOLE thread too if that was its last
 * comment (deleting the sole pending comment of an own-pending-only thread
 * — stage 3's "single card" — makes the thread cease to exist, same as it
 * would on GitHub itself), then invalidates for good measure. */
export function useDeleteComment(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (commentId: string) => deleteComment(id, commentId),
    onSuccess: (_data, commentId) => {
      qc.setQueryData<ThreadsInfo>(keys.threads(id), (prev) =>
        prev
          ? {
              ...prev,
              threads: prev.threads
                .map((t) =>
                  t.comments.some((c) => c.id === commentId)
                    ? { ...t, comments: t.comments.filter((c) => c.id !== commentId) }
                    : t,
                )
                .filter((t) => t.comments.length > 0),
            }
          : prev,
      );
      void qc.invalidateQueries({ queryKey: keys.threads(id) });
    },
  });
}

/**
 * `DELETE /api/sessions/{id}/threads/{thread_id}/comments/{comment_id}`
 * (docs/design.md §16 "スレッド") — deletes one of the viewer's own
 * PUBLISHED comments. Same optimistic cache edit as {@link useDeleteComment}
 * (drop the comment, drop the thread once empty), then a refetch.
 */
export function useDeleteThreadComment(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ threadId, commentId }: { threadId: string; commentId: string }) =>
      deleteThreadComment(id, threadId, commentId),
    onSuccess: (_data, { commentId }) => {
      qc.setQueryData<ThreadsInfo>(keys.threads(id), (prev) =>
        prev
          ? {
              ...prev,
              threads: prev.threads
                .map((t) =>
                  t.comments.some((c) => c.id === commentId)
                    ? { ...t, comments: t.comments.filter((c) => c.id !== commentId) }
                    : t,
                )
                .filter((t) => t.comments.length > 0),
            }
          : prev,
      );
      void qc.invalidateQueries({ queryKey: keys.threads(id) });
    },
  });
}

/** The key of `useAddReply`'s mutation (the variables carry the `threadId`). */
export const replyMutationKey = (id: number) => ['addReply', id] as const;

/**
 * `POST /api/sessions/{id}/threads/{thread_id}/replies` (M4 段階 4b,
 * docs/design.md §16 "スレッド") — invalidates `keys.threads` on success
 * (the response is a `ThreadComment`, not the whole `Thread` it landed on;
 * a refetch is simplest, same reasoning as {@link useAddComment}). Closes
 * `store.ts`'s `commentDraft` when it's still the reply that just
 * succeeded (`replyToThreadId` matches the thread replied to), same
 * hook-level-`onSuccess` reasoning as every other comment mutation here.
 */
export function useAddReply(id: number) {
  const qc = useQueryClient();
  return useMutation({
    // `CommentEditor` reads it (`replySending`): an editor made again while a reply is on its way must not offer a second send.
    mutationKey: replyMutationKey(id),
    mutationFn: ({ threadId, body }: { threadId: string; body: ReplyBody }) => addReply(id, threadId, body),
    onMutate: () => tabsHead(qc, id),
    onError: (err, variables) => {
      useAppStore.getState().setCommentDraftSubmitErrorWhere(ofSession(id, (d) => d.replyToThreadId === variables.threadId), { message: failureMessage(err) });
    },
    onSuccess: (_comment, variables, sentHead) => {
      // Read BEFORE the invalidation: what matters is where the thread was placed while replying.
      const info = qc.getQueryData<ThreadsInfo>(keys.threads(id));
      const replied = info?.threads.find((t) => t.id === variables.threadId);
      void qc.invalidateQueries({ queryKey: keys.threads(id) });
      const matchesReply = ofSession(id, (d) => d.replyToThreadId === variables.threadId);
      // Parked drafts too (docs/design.md §16 「退避中の下書き」): the send may have outlived the screen it started on.
      const draft = findCommentDraft(useAppStore.getState(), matchesReply);
      if (draft) {
        // The draft's position mirrors the thread's (`openReplyDraft`). A thread that isn't placed on
        // its line (outdated, no current line, or the threads' head differs from the session's —
        // `placeThreads`) carries an `original_line` / GitHub's-head line here, which can be another
        // card's line at this head: no tab to switch. Not in the cache: as before.
        const placed =
          !replied || (!replied.outdated && replied.subject === 'line' && replied.line !== null && info?.head_sha === sentHead);
        if (draft.subject === 'line' && placed && isReviewViewSession(id) && sentHead === tabsHead(qc, id)) {
          useAppStore.getState().setCardTab(cardTabKey(draft.path, draft.side, draft.line), 'comment');
        }
        useAppStore.getState().closeCommentDraftWhere(matchesReply);
      }
    },
  });
}

/**
 * `PUT /api/sessions/{id}/threads/{thread_id}/resolved` (M4 段階 4b,
 * docs/design.md §16 "スレッド") — resolve/unresolve is immediate (no
 * pending state on GitHub's side). M4 段階 4b review fix (S4): applies the
 * response's `{ resolved, resolved_by }` to the matching cached thread
 * right away (the [Resolve]/[Unresolve] button and the `Resolved by …`
 * label update the instant this resolves), then invalidates anyway — the
 * response doesn't say what else may have shifted (`can_resolve` flips
 * from `viewerCanResolve` to `viewerCanUnresolve`, `outdated`/the comment
 * list are both untouched by this call but worth a fresh read regardless),
 * so the invalidate is what settles the rest.
 */
export function useSetThreadResolved(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ threadId, resolved }: { threadId: string; resolved: boolean }) =>
      setThreadResolved(id, threadId, { resolved }),
    onSuccess: (resolution, variables) => {
      qc.setQueryData<ThreadsInfo>(keys.threads(id), (prev) =>
        prev
          ? {
              ...prev,
              threads: prev.threads.map((t) =>
                t.id === variables.threadId
                  ? { ...t, resolved: resolution.resolved, resolved_by: resolution.resolved_by }
                  : t,
              ),
            }
          : prev,
      );
      void qc.invalidateQueries({ queryKey: keys.threads(id) });
    },
  });
}

// -- Storybook (Issue #161, docs/design.md §21) --------------------------

/** How often `useStorybookStatus` polls while a build is `queued`/
 * `building` — see that hook's own `refetchInterval`. */
const STORYBOOK_POLL_INTERVAL_MS = 1_000;

/**
 * `GET /api/sessions/{id}/storybook/{*path}` — reports the current
 * base/head build state without ever starting one (docs/design.md §21
 * "API"). Polled every `STORYBOOK_POLL_INTERVAL_MS` while either side is
 * `queued`/`building`, and not at all once both have settled
 * (`ready`/`failed`/`absent`/`idle`) — "web は queued / building の間だけ
 * 1 秒ごとに取り直す".
 *
 * `staleTime: 0`, deliberately NOT `Infinity` like `useFileDiff`'s own
 * immutable-until-head-changes convention: a `queued`/`building` response is
 * NOT immutable, and caching it as if it were would mean a file re-expanded
 * (or the `Stories` toggle flipped off and back on) after the build finished
 * elsewhere keeps showing the stale in-progress state until a head reconcile
 * happens to fire — the exact "準備中の応答をキャッシュしたままにしない" mistake
 * docs/design.md §8's own "準備中" section warns about for `experimental/
 * serverStatus`. A `0` `staleTime` costs nothing extra here: this query is
 * only ever mounted while `StorybookPanel` itself is (the `Stories` toggle
 * is on), so there's no "idle tab in the background" case to protect
 * against by caching a settled result for longer.
 */
export function useStorybookStatus(id: number | undefined, path: string | undefined, enabled: boolean) {
  const readOnly = useDiffSource().readOnly;
  return useQuery({
    queryKey: readOnlyKey(readOnly, keys.storybook(id ?? -1, path ?? '')),
    queryFn: () => apiGet<StorybookResponse>(`/api/sessions/${id}/storybook/${encodePathSegments(path ?? '')}`),
    enabled: enabled && id !== undefined && path !== undefined && !readOnly,
    staleTime: 0,
    retry: false,
    refetchInterval: (query) => (storybookIsInProgress(query.state.data) ? STORYBOOK_POLL_INTERVAL_MS : false),
  });
}

/**
 * `POST /api/sessions/{id}/storybook/{*path}` — queues whichever side(s)
 * aren't already queued/building/ready (idempotent server-side), fired once
 * when `StorybookPanel` mounts (the `Stories` toggle turning on) and again
 * by that side's own `Retry` button after a failure. 403s with `code:
 * "untrusted"` when the session isn't trusted (docs/design.md §21 "信頼") —
 * `StorybookPanel` doesn't branch on that error itself; it shows the Trust
 * prompt whenever `useStorybookStatus`'s own `trusted` field is `false`
 * (GET never blocks on trust, so that field is reliable regardless of
 * whether this POST just failed), and simply lets a failed POST here be a
 * silent no-op — the next `useStorybookStatus` poll/refetch still reports
 * the true state either way.
 *
 * On success, seeds `useStorybookStatus`'s own cache directly with the
 * response (identical shape) rather than merely invalidating — this POST's
 * response IS the freshest possible read, so there's no reason to wait on a
 * second round-trip before showing it.
 *
 * **Review "m2"**: `StorybookPanel` fires this at the same moment
 * `useStorybookStatus`'s own `GET` starts (both on mount) — if that `GET`
 * happens to resolve AFTER this `POST` (a real race: the `POST` does more
 * work server-side, enqueueing a build, but the `GET` request itself is
 * simpler and can still land second over a loaded network), it would
 * overwrite this `setQueryData` with a stale `idle` snapshot taken before
 * the enqueue took effect — and since `idle` isn't `storybookIsInProgress`,
 * polling would never resume on its own. `qc.cancelQueries` first: any
 * `GET` for this exact key that's still in flight has its result DISCARDED
 * (TanStack Query rejects the outstanding fetch with a cancellation, rather
 * than letting a late resolution reach the cache) — so whichever finishes
 * last, this `setQueryData` is guaranteed to be the one that sticks. Must
 * be awaited (an async `onSuccess`): calling `setQueryData` before the
 * cancellation has actually taken effect would reopen the same race.
 *
 * **Review "b2"/"c1"**: the cancelled `GET` isn't always a stale duplicate
 * of THIS request — it could instead have been a head-reconcile
 * refetch for a genuinely NEWER commit pair (the reconcile firing
 * while this `POST` was still in flight for the OLD one). Discarding it
 * outright would leave this `setQueryData`'s (now stale) response marked
 * fresh, with nothing to prompt a re-read of the actual new head. Marking
 * the key invalidated right after with the DEFAULT `refetchType`
 * (`'active'`) fires one real refetch for it — review "c1" corrected an
 * earlier version that passed `refetchType: 'none'` here, which turned out
 * to be pointless: `useStorybookStatus`'s own `staleTime: 0` already means
 * every read is treated as stale regardless, so `'none'` only suppressed
 * the one thing this invalidate exists to cause (an actual re-fetch that
 * can supersede this `setQueryData` with the true current state).
 */
export function useBuildStorybook(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (path: string) =>
      apiPost<StorybookResponse>(`/api/sessions/${id}/storybook/${encodePathSegments(path)}`, undefined, STORYBOOK_HEADER),
    onSuccess: async (data, path) => {
      const queryKey = keys.storybook(id, path);
      await qc.cancelQueries({ queryKey });
      qc.setQueryData(queryKey, data);
      void qc.invalidateQueries({ queryKey });
    },
  });
}

/**
 * Invalidates every `keys.storybook(id, *)` query for session `id`,
 * regardless of which file's path — trust (the only thing that currently
 * needs this) isn't per-file, so a session-wide predicate is simplest.
 * Shared by {@link useTrustSessionForStorybook} and `lib/lspTrust.ts`'s
 * `runLspTrust` (review "m1": trusting a session via the HEADER's `Trust
 * this PR` chip must unblock an already-open `StorybookPanel` just as much
 * as this hook's own button does — both are the exact same
 * `POST /lsp/trust` underneath).
 */
export function invalidateStorybookQueries(qc: QueryClient, id: number): void {
  void qc.invalidateQueries({
    predicate: (query) =>
      query.queryKey[0] === 'session' && query.queryKey[1] === id && query.queryKey[2] === 'storybook',
  });
}

/**
 * `POST /api/sessions/{id}/lsp/trust` (docs/design.md §8 "信頼"/§21 "信頼")
 * — the `Trust this session` button in `StorybookPanel`'s untrusted notice.
 * Session-wide, not Storybook-specific (the same flag gates rust-analyzer,
 * kotlin-lsp and sourcekit-lsp), but this hook itself only ever invalidates
 * the two surfaces this app currently reads it through: every `storybook`
 * query of this session ({@link invalidateStorybookQueries}) and
 * `lsp/status` (a bonus: if this PR also touches Rust, Kotlin or Swift,
 * trusting it here starts that language's server too, same as the header
 * bar's own `Trust this PR`).
 *
 * Doesn't reuse `lib/lspTrust.ts`'s `runLspTrust`: that helper's whole
 * `LspTrustUiState` machinery (posting/started/error, keyed by `languageIds`)
 * exists to drive the header chip's "Starting rust-analyzer… → ready" fade,
 * which has no Storybook counterpart — `StorybookPanel` only ever needs to
 * know when the POST settles, then let the next `useStorybookStatus`
 * refetch (`trusted` flipping to `true`) take it from there. It doesn't need
 * to also fire a build itself (review "m1"): `StorybookPanel`'s own
 * idle-and-trusted effect picks that up the moment this refetch lands.
 */
export function useTrustSessionForStorybook(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<void>(`/api/sessions/${id}/lsp/trust`, undefined, TRUST_HEADER),
    onSuccess: () => {
      invalidateStorybookQueries(qc, id);
      void invalidateSessionLspStatus(qc, id);
    },
  });
}

// -- mutations -----------------------------------------------------------

/**
 * `useRegisterRepo`'s mutation options, pulled out so `queries.test.ts` can
 * drive the real lifecycle.
 *
 * A `409` (already registered) also invalidates `repos`: the server has
 * re-read `origin` and may have updated the row's owner/name (Issue #402,
 * docs/design.md §1 "リポジトリの名前の追従").
 */
export function registerRepoMutationOptions(qc: QueryClient) {
  return {
    mutationFn: (body: CreateRepoBody) => apiPost<RepoRecord>('/api/repos', body),
    // Returned (not `void`-fired-and-forgotten): `onSuccess` / `onError`
    // return values are awaited by the mutation itself, so `mutateAsync`
    // doesn't settle until `repos` has actually refetched.
    // `NewRepositoryDialog` relies on this — without it, `onAdded(repo.id)`
    // could run (and `NewSessionForm` select that id) a tick before
    // `useRepos()` even has the new repo in its list, briefly showing
    // nothing selected (no matching `<option>` yet) instead.
    // A new repo adds its review requests (Issue #497, docs/design.md §34);
    // a 409's rename changes the rows' `owner/name`.
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: keys.repos() }),
        qc.invalidateQueries({ queryKey: keys.reviewRequests() }),
      ]),
    onError: (err: Error) => {
      if (err instanceof ApiError && err.status === 409) {
        return Promise.all([
          qc.invalidateQueries({ queryKey: keys.repos() }),
          qc.invalidateQueries({ queryKey: keys.reviewRequests() }),
        ]);
      }
      return undefined;
    },
  };
}

export function useRegisterRepo() {
  const qc = useQueryClient();
  return useMutation(registerRepoMutationOptions(qc));
}

/** `useUpdateRepoSetupScript`'s variables. */
export interface UpdateRepoSetupScriptVars {
  repoId: number;
  /** `null` (or text of only whitespace, which the server also stores as none) clears the script. */
  setupScript: string | null;
}

/**
 * `useUpdateRepoSetupScript`'s mutation options (docs/design.md §39「設定」):
 * `PATCH /api/repos/{id}` with `{ setup_script }`. The response is the repo as the list has it, so
 * it replaces that row in the cache straight away (both users, the repository settings dialog and
 * the setup log dialog's `Script` field, read the saved value back from there) and the list is refetched to
 * be sure.
 */
export function updateRepoSetupScriptMutationOptions(qc: QueryClient) {
  return {
    mutationFn: ({ repoId, setupScript }: UpdateRepoSetupScriptVars) =>
      apiPatch<RepoRecord>(`/api/repos/${repoId}`, { setup_script: setupScript }),
    onSuccess: (repo: RepoRecord) => {
      qc.setQueryData<RepoRecord[]>(keys.repos(), (old) => old?.map((r) => (r.id === repo.id ? repo : r)));
      return qc.invalidateQueries({ queryKey: keys.repos() });
    },
  };
}

export function useUpdateRepoSetupScript() {
  const qc = useQueryClient();
  return useMutation(updateRepoSetupScriptMutationOptions(qc));
}

/**
 * The setup script's log and state (docs/design.md §39「状態とログ」): `GET /api/sessions/{id}/setup/log`,
 * the end of the log. Asked again every second while the run is going (the dialog follows the tail);
 * the state changes arrive as `SessionUpdated` and the dialog asks once more when `SessionInfo.setup`
 * changes. Only fetched while the dialog is open (`enabled`).
 */
export function useSetupLog(id: number | undefined, enabled: boolean) {
  return useQuery({
    queryKey: keys.setupLog(id ?? -1),
    queryFn: () => apiGet<SetupScriptLog>(`/api/sessions/${id}/setup/log`),
    enabled: enabled && id !== undefined,
    retry: false,
    // Reopening shows what was there at once, then the fresh log replaces it.
    staleTime: 0,
    refetchInterval: (query) => (query.state.data?.setup?.status === 'running' ? SETUP_LOG_POLL_MS : false),
  });
}

/** How often the log dialog asks for the log while the script runs (docs/design.md §39「画面」). */
export const SETUP_LOG_POLL_MS = 1_000;

/** `POST /api/sessions/{id}/setup/run` / `.../setup/cancel`: after either, the session (its `setup`) and the log are read again. */
function setupActionMutationOptions(qc: QueryClient, action: 'run' | 'cancel') {
  return {
    mutationFn: (id: number) =>
      apiPost<SetupScriptResponse>(`/api/sessions/${id}/setup/${action}`, undefined, action === 'run' ? SETUP_HEADER : undefined),
    onSettled: (_data: unknown, _err: unknown, id: number) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: keys.session(id), exact: true }),
        qc.invalidateQueries({ queryKey: keys.setupLog(id) }),
        // A run stops the language servers; they start again with the next request.
        qc.invalidateQueries({ queryKey: keys.lspStatus(id) }),
      ]),
  };
}

/** `Run` / `Run again` of the setup script log dialog (docs/design.md §39). The variable is the session id. */
export function useRunSetupScript() {
  const qc = useQueryClient();
  return useMutation(setupActionMutationOptions(qc, 'run'));
}

/** `Cancel run` of the setup script log dialog. The variable is the session id. */
export function useCancelSetupScript() {
  const qc = useQueryClient();
  return useMutation(setupActionMutationOptions(qc, 'cancel'));
}

/** `useRelocateRepo`'s variables. */
export interface RelocateRepoVars {
  repoId: number;
  path: string;
}

/**
 * `useRelocateRepo`'s mutation options (docs/design.md §1「clone の付け替え」):
 * `POST /api/repos/{id}/relocate`. On success the repo list (the `Clone missing`
 * mark goes away), the session list, and every cache of that repo's sessions
 * are refetched: session info, LSP status, and whatever under
 * `['session', id]` / `['commit', id]` failed with `clone_missing` (not the
 * ones that ask GitHub). The server rebuilds the
 * re-cloned managed worktrees in the background, so nothing else is needed.
 * Only `repos` is awaited (like `registerRepoMutationOptions`), so the mark is
 * gone by the time `mutateAsync` settles.
 */
export function relocateRepoMutationOptions(qc: QueryClient) {
  return {
    mutationFn: ({ repoId, path }: RelocateRepoVars) =>
      apiPost<RepoRecord>(`/api/repos/${repoId}/relocate`, { path }),
    onSuccess: (_repo: RepoRecord, { repoId }: RelocateRepoVars) => {
      const sessions = qc.getQueryData<SessionRecord[]>(keys.sessions()) ?? [];
      for (const s of sessions) {
        if (s.repo_id !== repoId) continue;
        const id = s.id;
        void qc.invalidateQueries({ queryKey: keys.session(id), exact: true });
        void qc.invalidateQueries({ queryKey: keys.lspStatus(id) });
        // Whatever else failed with `clone_missing` (files, diffs, commits, ...).
        // Threads / review / conversation / checks ask GitHub, so they are left
        // to the server's refresh and the SSE events.
        void qc.invalidateQueries({
          predicate: ({ queryKey, state }) =>
            (queryKey[0] === 'session' || queryKey[0] === 'commit') &&
            queryKey[1] === id &&
            state.error instanceof ApiError &&
            state.error.code === 'clone_missing',
        });
      }
      void qc.invalidateQueries({ queryKey: keys.sessions() });
      void qc.invalidateQueries({ queryKey: keys.repoWorktrees(repoId) });
      void qc.invalidateQueries({ queryKey: keys.branchPicker(repoId) });
      return qc.invalidateQueries({ queryKey: keys.repos() });
    },
  };
}

export function useRelocateRepo() {
  const qc = useQueryClient();
  return useMutation(relocateRepoMutationOptions(qc));
}

/** The mutation-key prefix every web-side session creation shares (Issue #784,
 * docs/design.md §34): a creation anywhere (a review-request row, the New
 * session form) makes `useIsCreatingSession` true everywhere, so the UI shows
 * the others as unavailable, and the press handlers refuse (`isCreatingSession`). */
const SESSION_CREATE_KEY = ['sessionCreate'] as const;

/** A key under the shared prefix. */
export type SessionCreateKey = readonly ['sessionCreate', ...unknown[]];

/** Synchronous version for press handlers: it reads the mutation cache right
 * now, so a second press (or an Enter) handled before React re-rendered with
 * the first one's pending state still sees it. */
export function isCreatingSession(qc: QueryClient): boolean {
  return qc.isMutating({ mutationKey: SESSION_CREATE_KEY }) > 0;
}

/** The mutation key of the review-request row for one pull request. */
export function reviewRequestCreateKey(repoId: number, number: number) {
  return [...SESSION_CREATE_KEY, 'reviewRequest', repoId, number] as const;
}

/** The mutation key of the New session form's creation. */
const FORM_CREATE_KEY = [...SESSION_CREATE_KEY, 'form'] as const;

/** The mutation key of the PR session `Open in Review` creates from the Develop mode (Issue #1168). */
const DEVELOP_REVIEW_CREATE_KEY = [...SESSION_CREATE_KEY, 'developReview'] as const;

/** Whether any web-side session creation is in flight, read from the mutation
 * cache (so it survives the dialog / form being closed and reopened). Re-renders
 * on a change, but TanStack's notification reaches React a tick late. */
export function useIsCreatingSession(): boolean {
  return useIsMutating({ mutationKey: SESSION_CREATE_KEY }) > 0;
}

/**
 * `useCreateSession`'s mutation options (see `registerRepoMutationOptions`
 * for why they are a factory). The key is required, so a creation can't be
 * left out of `useIsCreatingSession`'s count (Issue #784).
 */
export function createSessionMutationOptions(qc: QueryClient, mutationKey: SessionCreateKey) {
  return {
    mutationKey,
    mutationFn: (body: CreateSessionBody) => apiPost<SessionRecord>('/api/sessions', body),
    onSuccess: (created: SessionRecord) => {
      // Add the new record to the list cache right away (Issue #191): the
      // caller selects its id the moment the POST resolves, before the
      // invalidation below has refetched the list, and a selected id missing
      // from the list is what `useSessionPanelState` treats as a stale
      // selection. The list is ordered on the client (`groupByRepo`, docs/design.md
      // §1「セッション一覧の並び」), so the position here doesn't matter.
      // Only when it changes the cache: `setQueryData` advances `dataUpdatedAt`
      // even for the same value (Issue #486, docs/design.md §7).
      const list = qc.getQueryData<SessionRecord[]>(keys.sessions());
      if (list && !list.some((s) => s.id === created.id)) {
        qc.setQueryData<SessionRecord[]>(keys.sessions(), [...list, created]);
      }
      void qc.invalidateQueries({ queryKey: keys.sessions() });
      // A newly-created `pull_request` session means some repo's PR picker
      // (Issue #81) now has a `session_id` for a row that used to read as
      // "create" — every repo's cached picker is invalidated (the leading
      // `'pullRequestPicker'` element alone is `keys.pullRequestPicker`'s
      // own prefix, matching any `repoId`), not just the one this session
      // was created under: the form's own `staleTime: 15_000` means a
      // repo the reader bounced away from and back to could otherwise keep
      // showing a stale "create" row for up to 15s after creating a
      // session for that very PR from elsewhere.
      void qc.invalidateQueries({ queryKey: ['pullRequestPicker'] });
      // Issue #432: the search results' rows have a `session_id` too.
      void qc.invalidateQueries({ queryKey: ['pullRequestSearch'] });
      // The review-request list's rows carry a `session_id` too (Issue #497).
      void qc.invalidateQueries({ queryKey: keys.reviewRequests() });
    },
    // Creating a session re-reads `origin` on the server, which may have
    // renamed the repo (Issue #402): the list headings come from `repos`.
    // On settle, not just success: the server keeps the rename even when
    // the creation itself fails afterwards.
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.repos() });
      // The rename shows in the review-request rows' `owner/name` too.
      void qc.invalidateQueries({ queryKey: keys.reviewRequests() });
    },
  };
}

/** `Open in Review` of a Develop branch session whose PR has no session yet: the same `POST /api/sessions` as
 * picking the PR in the PR picker (docs/design.md §59「Develop と Review のセッションを分ける」). */
export function useCreateReviewSession() {
  const qc = useQueryClient();
  return useMutation(createSessionMutationOptions(qc, DEVELOP_REVIEW_CREATE_KEY));
}

export function useCreateSession() {
  const qc = useQueryClient();
  return useMutation(createSessionMutationOptions(qc, FORM_CREATE_KEY));
}

/** Sessions whose delete button was pressed and which are not done yet: from
 * the click (the worktree-dirty fetch and the confirmation come first,
 * docs/design.md §27) until the DELETE settles. A second press on the same
 * session meanwhile does nothing — it would send a second DELETE that 404s.
 * The click handler (`SessionList.tsx`) adds and, when the user cancels,
 * removes; `deleteSessionMutationOptions`'s `onSettled` removes after the
 * DELETE. */
export const sessionDeletionsInProgress = new Set<number>();

/**
 * The cache/store cleanup once a session's DELETE has actually succeeded:
 * deselects `id` if it was the open session, then drops its own caches.
 * Pulled out to a plain function — called from `deleteSessionMutationOptions`'s
 * `onSuccess` below — so `queries.test.ts` can drive it directly against a
 * real `QueryClient` + the zustand store without a mutation lifecycle at
 * all.
 *
 * `useAppStore.getState()`, not the hook form: this runs outside React's
 * render tree (see `deleteSessionMutationOptions`'s own doc for why that
 * matters here). The order of these calls — deselect, then invalidate/
 * remove queries — isn't itself load-bearing: `setSelectedSessionId` only
 * *schedules* a React render, and `removeQueries` doesn't notify any
 * `useQuery` observer either way, so nothing here observes a "half-updated"
 * state between them regardless of which line runs first.
 */
export function onSessionDeleted(qc: QueryClient, id: number): void {
  if (useAppStore.getState().selectedSessionId === id) closeSession();
  void qc.invalidateQueries({ queryKey: keys.sessions() });
  // Drops the deleted session's own cached info/files/diffs (all under
  // the `keys.session(id)` prefix) — they'd otherwise sit in the cache
  // indefinitely, unreachable but not cleaned up.
  void qc.removeQueries({ queryKey: keys.session(id) });
  seenHeads.delete(id);
  heldReviewMoves.delete(id);
  reviewReconciled.delete(id);
  seenSetupRunning.delete(id);
  seenPrNumber.delete(id);
  manualPromotions.delete(id);
  forgetDetailsWrites(id); // the Details dialogs' changes on their way and failures (§54)
  // A commit's files / diffs sit outside that prefix (docs/design.md §28).
  void qc.removeQueries({ queryKey: ['commit', id] });
  void qc.removeQueries({ queryKey: ['snapshot', id] });
  void qc.removeQueries({ predicate: (q) => q.queryKey[0] === 'worktreeChanges' && q.queryKey[1] === id });
  // Same reasoning as `useCreateSession`'s own invalidate above, the
  // other direction: a deleted `pull_request` session's PR picker row
  // must stop reading as "open" (pointing at a `session_id` that no
  // longer exists).
  void qc.invalidateQueries({ queryKey: ['pullRequestPicker'] });
  void qc.invalidateQueries({ queryKey: ['pullRequestSearch'] }); // Issue #432: same for the search results
  // The review-request rows' `session_id` (Issue #497, §34): the home screen's
  // red dot must come back at once, not on the next focus.
  void qc.invalidateQueries({ queryKey: keys.reviewRequests() });
  // Issue #164 review "c7": a deleted session's own Rust-trust
  // "Keep off" (`lib/lspTrustDismissed.ts`) would otherwise linger in
  // `localStorage` forever, keyed by an id nothing will ever reuse —
  // harmless clutter, but pointless to keep.
  useAppStore.getState().clearLspTrustKeptOff(id);
  // The notes for Claude that were not sent go with the worktree (docs/design.md §103 「保存」).
  removeSessionNotes(id);
}

/**
 * `useDeleteSession`'s mutation options, pulled out to a factory so
 * `queries.test.ts` can drive the REAL mutation lifecycle — via a
 * `MutationObserver` built from these same options — rather than only the
 * cache-cleanup half (`onSessionDeleted` above) in isolation.
 *
 * Issue #173: deselecting the just-deleted session (when it's the one
 * currently open) used to be `SessionList.tsx`'s job, via a per-call
 * `deleteSession.mutate(id, { onSuccess })`. That broke for the common case
 * of deleting the CURRENTLY OPEN session: the DELETE is slow (rust-analyzer
 * stop + worktree removal), and while it's in flight the open session's own
 * info query can refetch (window focus after `confirm()`, or an
 * SSE-triggered invalidate) and error — `DiffView` then renders only its
 * error div in place of everything else, which unmounts its whole header
 * bar, `SessionSwitcher` included. `useDeleteSession` itself is held by
 * `useSessionPanelState`, i.e. by `SessionSwitcher`/`SessionPanelInline` —
 * NOT by the `SessionList` row that clicked delete — so it's exactly that
 * header unmount (not the row) that takes the mutation's observer down with
 * it. TanStack Query drops a per-call `mutate()` callback once its observer
 * has unmounted, so that `onSuccess` never ran, and the UI was left stuck on
 * "Failed to load session: …" instead of returning home.
 *
 * Putting both `onSuccess` (`onSessionDeleted`) and `onError` HERE, in the
 * mutation's own hook-level options rather than attached per `mutate()`
 * call, fixes that: they fire once the DELETE settles regardless of which
 * components are still mounted.
 *
 * `onError` is new: a failed DELETE (the worktree still locked, a
 * permissions error) used to fail silently — the session simply stayed in
 * the list with no feedback at all. Same danger-toast idiom as
 * `DiffView.tsx`'s own `handleRefresh` (`Refresh failed: …`); `pushToast`
 * is a plain store action, reachable via `useAppStore.getState()` the same
 * unmount-independent way as `onSessionDeleted`'s own calls above.
 */
export function deleteSessionMutationOptions(qc: QueryClient) {
  return {
    mutationFn: (id: number) => apiDelete<void>(`/api/sessions/${id}`),
    onSuccess: (_data: void, id: number) => onSessionDeleted(qc, id),
    onError: (err: Error) => {
      useAppStore.getState().pushToast(currentT()('api.deleteFailed', { message: err.message }), 'danger');
    },
    // Hook-level for the same reason as the two above (a per-call callback is
    // dropped once the row's observer unmounts): the click handler keeps the
    // id in `sessionDeletionsInProgress` through the DELETE, and this lets go.
    onSettled: (_data: void | undefined, _err: Error | null, id: number) => {
      sessionDeletionsInProgress.delete(id);
    },
  };
}

export function useDeleteSession() {
  const qc = useQueryClient();
  return useMutation(deleteSessionMutationOptions(qc));
}

// -- Develop mode (Issue #1093, docs/design.md §59) --------------------------

/** `GET /api/develop/status`: what each worktree's `claude` is doing. Read every 2 seconds while the Develop
 * mode is shown, every 5 seconds while the Review footer's bell chip is (`intervalMs`, docs/design.md §59
 * 「Review のフッターの Develop のベル」); not at all when not `enabled`. Both share one query, but the Develop screen and the Review footer are never mounted
 * together, so only one of the two intervals is in effect at a time. */
export function useDevelopStatus(enabled: boolean, intervalMs: number = DEVELOP_STATUS_POLL_MS) {
  const offered = useCan('developStatusRead');
  return useQuery({
    queryKey: keys.developStatus(),
    queryFn: () => apiGet<DevelopStatusEntry[]>('/api/develop/status'),
    enabled: enabled && offered,
    refetchInterval: intervalMs,
    refetchOnWindowFocus: true,
    // A failure (a restart) leaves the last marks up; the next poll corrects them.
    retry: false,
  });
}

/** `GET /api/bots` (docs/design.md §76): the bots with what their chats are doing. Read like the worktrees' marks: every 2 seconds
 * while the Develop mode is shown, every 5 seconds while the Review footer's bell chip is (`intervalMs`); not at all when not `enabled`. */
export function useBots(enabled: boolean, intervalMs: number = DEVELOP_STATUS_POLL_MS) {
  // Not read from outside: bots are not offered there (§98).
  const offered = useCan('botsRead');
  return useQuery({
    queryKey: keys.bots(),
    queryFn: () => apiGet<BotRecord[]>('/api/bots'),
    enabled: enabled && offered,
    refetchInterval: intervalMs,
    refetchOnWindowFocus: true,
    // A failure (a restart) leaves the last list up; the next poll corrects it.
    retry: false,
  });
}

// -- Standalone chats (Issue #1546, docs/design.md §104) ---------------------------------

/** `GET /api/chats`: the chats with what their conversations are doing. Read like the bots': every 2 seconds while the Develop mode is shown, every
 * 5 seconds while the Review footer's bell chip is (`intervalMs`); not at all when not `enabled`. */
export function useStandaloneChats(enabled: boolean, intervalMs: number = DEVELOP_STATUS_POLL_MS) {
  // Not read from outside: the chats are not offered there (§94).
  const offered = useCan('standaloneChatsRead');
  return useQuery({
    queryKey: keys.standaloneChats(),
    queryFn: () => apiGet<StandaloneChat[]>('/api/chats'),
    enabled: enabled && offered,
    refetchInterval: intervalMs,
    refetchOnWindowFocus: true,
    // A failure (a restart) leaves the last list up; the next poll corrects it.
    retry: false,
  });
}

/** After a 404 `no_such_chat` the list is read again: the chat is gone (deleted elsewhere). */
function readStandaloneIfGone(qc: QueryClient, err: unknown) {
  if (isStandaloneGone(err)) void qc.refetchQueries({ queryKey: keys.standaloneChats() });
}

/** `POST /api/chats`: a new chat, or the empty one that was there (200). The list is read again before the mutation resolves, so the caller can choose
 * the chat at once. */
export function useCreateStandaloneChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<StandaloneChat>('/api/chats'),
    onSuccess: async () => {
      await qc.refetchQueries({ queryKey: keys.standaloneChats() });
    },
  });
}

/** `PATCH /api/chats/{id} { title }`: the reader's name for the chat. */
export function useRenameStandaloneChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, title }: { id: number; title: string }) => apiPatch<StandaloneChat>(`/api/chats/${id}`, { title }),
    onSuccess: async () => {
      await qc.refetchQueries({ queryKey: keys.standaloneChats() });
    },
    onError: (err) => readStandaloneIfGone(qc, err),
  });
}

/** `DELETE /api/chats/{id}`: a chat that was the chosen one is let go of (the Develop screen goes back to a worktree row). What could not be removed
 * (`notes`) is a toast from here (`name` is the row's, for it): the chat is deleted all the same. */
export function useDeleteStandaloneChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: number; name: string }) => apiDelete<StandaloneDeleted>(`/api/chats/${id}`),
    onSuccess: async (response, { id, name }) => {
      const store = useAppStore.getState();
      if (store.developStandaloneId === id) store.setDevelopStandaloneId(null);
      void qc.removeQueries({ queryKey: keys.standaloneClaudeSessions(id) });
      clearDraft(standaloneDraftKey(id));
      const text = standaloneKeptText(currentT(), name, response.notes);
      if (text !== null) store.pushToast(text, 'info');
      await qc.refetchQueries({ queryKey: keys.standaloneChats() });
    },
    onError: (err, { id }) => {
      // Gone already: what it left in this window goes too, as when it is seen gone in the list.
      if (isStandaloneGone(err)) {
        clearDraft(standaloneDraftKey(id));
        void qc.removeQueries({ queryKey: keys.standaloneClaudeSessions(id) });
      }
      readStandaloneIfGone(qc, err);
    },
  });
}

/** `POST /api/chats/{id}/open-folder`: shows the chat's folder in the file manager. */
export function useOpenStandaloneFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => apiPost<void>(`/api/chats/${id}/open-folder`),
    onError: (err) => readStandaloneIfGone(qc, err),
  });
}

/** After a 404 `no_such_bot` the list is read again: the bot is gone (deleted elsewhere). */
function readBotsIfGone(qc: QueryClient, err: unknown) {
  if (isBotGone(err)) void qc.refetchQueries({ queryKey: keys.bots() });
}

/** `POST /api/bots { name, purpose }`: the list is read again before the mutation resolves, so the caller can choose the new bot at once.
 * What the response tells (an existing folder taken over) is a toast from here, so it is said even if the dialog is gone; choosing the bot is
 * the caller's own `onSuccess` of `mutate`, which does not run for a dialog that is gone. */
export function useCreateBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string; purpose: string; icon?: string; color?: string }) => apiPost<BotCreated>('/api/bots', body),
    onSuccess: async (bot) => {
      if (bot.notes.includes('folder_adopted')) useAppStore.getState().pushToast(currentT()('bots.new.adopted', { path: bot.display }), 'info');
      await qc.refetchQueries({ queryKey: keys.bots() });
    },
  });
}

/** `PATCH /api/bots/{id} { name?, icon?, color? }` (docs/design.md §76, §88): only what is given changes; `null` for `icon` / `color` goes back to the default. */
export function useUpdateBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: { id: number; name?: string; icon?: string | null; color?: string | null }) => apiPatch<BotRecord>(`/api/bots/${id}`, body),
    onSuccess: async () => {
      await qc.refetchQueries({ queryKey: keys.bots() });
    },
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `PUT /api/bots/{id}/avatar`: the bot's own image (a PNG, §88). The list is read again before the mutation resolves. */
export function usePutBotAvatar() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, png }: { id: number; png: Blob }) => apiPut<BotRecord>(`/api/bots/${id}/avatar`, png),
    onSuccess: async () => {
      await qc.refetchQueries({ queryKey: keys.bots() });
    },
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `DELETE /api/bots/{id}/avatar`: back to the preset. */
export function useDeleteBotAvatar() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => apiDelete<void>(`/api/bots/${id}/avatar`),
    onSuccess: async () => {
      await qc.refetchQueries({ queryKey: keys.bots() });
    },
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `DELETE /api/bots/{id}[?remove_folder=1]`: a bot that was the chosen one is let go of (the Develop screen goes back to a worktree row). A folder
 * that was asked to go and was kept is a toast from here (`name` is the row's, for it). */
export function useDeleteBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, removeFolder }: { id: number; removeFolder: boolean; name: string }) =>
      apiDelete<BotDeleted>(`/api/bots/${id}${removeFolder ? '?remove_folder=1' : ''}`),
    onSuccess: async (response, { id, removeFolder, name }) => {
      const store = useAppStore.getState();
      if (store.developBotId === id) store.setDevelopBotId(null);
      void qc.removeQueries({ queryKey: keys.botClaudeSessions(id) });
      clearDraft(botDraftKey(id));
      if (removeFolder) {
        const text = folderKeptText(currentT(), name, response.notes);
        if (text !== null) store.pushToast(text, 'info');
      }
      await qc.refetchQueries({ queryKey: keys.bots() });
    },
    onError: (err, { id }) => {
      // Gone already: what it left in this window goes too, as when it is seen gone in the list.
      if (isBotGone(err)) {
        clearDraft(botDraftKey(id));
        void qc.removeQueries({ queryKey: keys.botClaudeSessions(id) });
      }
      readBotsIfGone(qc, err);
    },
  });
}

/** `POST /api/bots/{id}/open-folder`: shows the bot's folder in the file manager. */
export function useOpenBotFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => apiPost<void>(`/api/bots/${id}/open-folder`),
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `DELETE /api/bots/{id}/claude`: a new chat for the bot (the conversation ends; the folder and the memory stay). */
export function useNewBotChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => apiDelete<void>(`/api/bots/${id}/claude`),
    onSuccess: async (_response, id) => {
      void qc.invalidateQueries({ queryKey: keys.botClaudeSessions(id) });
      await qc.refetchQueries({ queryKey: keys.bots() });
    },
    onError: (err) => readBotsIfGone(qc, err),
  });
}

// -- Scheduled bot runs (Issue #1348, docs/design.md §77) ---------------------------

/** How often the Schedules dialog reads the list again while it is open (a run going, its last result). */
export const SCHEDULES_POLL_MS = 5000;

/** `GET /api/bots/{id}/schedules`: read every 5 seconds while the dialog is open (`enabled`). */
export function useBotSchedules(botId: number, enabled = true) {
  return useQuery({
    queryKey: keys.botSchedules(botId),
    queryFn: () => apiGet<BotSchedule[]>(`/api/bots/${botId}/schedules`),
    enabled,
    refetchInterval: SCHEDULES_POLL_MS,
    retry: false,
  });
}

/** `GET /api/bots/{id}/schedules/{sid}/runs`: the last 50 runs, newest first. */
export function useScheduleRuns(botId: number, scheduleId: number | null) {
  return useQuery({
    queryKey: keys.botScheduleRuns(botId, scheduleId ?? 0),
    queryFn: () => apiGet<ScheduleRun[]>(`/api/bots/${botId}/schedules/${scheduleId}/runs`),
    enabled: scheduleId !== null,
    refetchInterval: SCHEDULES_POLL_MS,
    retry: false,
  });
}

/** After a change the list is read again (the row's own mark and count come with the bot list). */
function refreshSchedules(qc: QueryClient, botId: number) {
  void qc.invalidateQueries({ queryKey: keys.botSchedules(botId) });
  void qc.invalidateQueries({ queryKey: keys.bots() });
}

/** `POST /api/bots/{id}/schedules`. */
export function useCreateSchedule(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ScheduleBody) => apiPost<BotSchedule>(`/api/bots/${botId}/schedules`, body),
    onSuccess: () => refreshSchedules(qc, botId),
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `PATCH /api/bots/{id}/schedules/{sid}`: the fields given only (`enabled` for the switch). */
export function useUpdateSchedule(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: number; body: Partial<ScheduleBody> }) => apiPatch<BotSchedule>(`/api/bots/${botId}/schedules/${id}`, body),
    onSuccess: () => refreshSchedules(qc, botId),
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `DELETE /api/bots/{id}/schedules/{sid}`. */
export function useDeleteSchedule(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => apiDelete<void>(`/api/bots/${botId}/schedules/${id}`),
    onSuccess: () => refreshSchedules(qc, botId),
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `POST /api/bots/{id}/schedules/{sid}/run`: Run now. 409 `bot_busy` / `schedule_running` are the caller's to word. */
export function useRunSchedule(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => apiPost<{ started: boolean; due: string }>(`/api/bots/${botId}/schedules/${id}/run`),
    onSuccess: () => refreshSchedules(qc, botId),
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `POST /api/bots/{id}/schedules/seen`: the owner has opened Schedules; the row's alert goes. */
export function useMarkSchedulesSeen(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<void>(`/api/bots/${botId}/schedules/seen`),
    onSuccess: () => void qc.refetchQueries({ queryKey: keys.bots() }),
    onError: (err) => readBotsIfGone(qc, err),
  });
}

// -- Waking a bot on GitHub events (Issue #1350, docs/design.md §81) ---------------------

/** `GET /api/bots/{id}/github`: read every 5 seconds while the dialog is open, for the last look and its error (the owner's edits are the dialog's own). */
export function useBotGithub(botId: number) {
  return useQuery({
    queryKey: keys.botGithub(botId),
    queryFn: () => apiGet<BotGithub>(`/api/bots/${botId}/github`),
    refetchInterval: SCHEDULES_POLL_MS,
    retry: false,
  });
}

/** `PUT /api/bots/{id}/github`: the whole setting; the answer has the same shape as the `GET`'s. */
export function useSaveBotGithub(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: BotGithubBody) => apiPut<BotGithub>(`/api/bots/${botId}/github`, body),
    // A read still on its way (the 5-second one) must not land after the save and bring back what it was before.
    onMutate: () => qc.cancelQueries({ queryKey: keys.botGithub(botId) }),
    onSuccess: async (saved) => {
      // A read started during the PUT may be older than it.
      await qc.cancelQueries({ queryKey: keys.botGithub(botId) });
      qc.setQueryData(keys.botGithub(botId), saved);
    },
    onError: (err) => readBotsIfGone(qc, err),
  });
}

// -- A bot's look-around (Issue #1351, docs/design.md §84) ---------------------------------

/** `GET /api/bots/{id}/look-around`. The dialog reads it every 5 seconds (the owner's edits are the dialog's own); the chat's cards read it once for the dismissed ones (`poll: false`). */
export function useBotLookAround(botId: number, poll = true) {
  return useQuery({
    queryKey: keys.botLookAround(botId),
    queryFn: () => apiGet<BotLookAround>(`/api/bots/${botId}/look-around`),
    refetchInterval: poll ? SCHEDULES_POLL_MS : false,
    retry: false,
  });
}

/** `PUT /api/bots/{id}/look-around`: the whole setting; the answer has the same shape as the `GET`'s. */
export function useSaveBotLookAround(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: BotLookAroundBody) => apiPut<BotLookAround>(`/api/bots/${botId}/look-around`, body),
    // A read still on its way (the 5-second one) must not land after the save and bring back what it was before.
    onMutate: () => qc.cancelQueries({ queryKey: keys.botLookAround(botId) }),
    onSuccess: async (saved) => {
      await qc.cancelQueries({ queryKey: keys.botLookAround(botId) });
      qc.setQueryData(keys.botLookAround(botId), saved);
    },
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `POST /api/bots/{id}/look-around/run`: looks around now (409 `bot_busy` is the caller's to word). The state is read again: the run is under way. */
export function useLookAroundNow(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<{ started: boolean; due: string }>(`/api/bots/${botId}/look-around/run`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.botLookAround(botId) }),
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `POST /api/bots/{id}/suggestions/dismiss`: the owner does not want this suggestion (`title` and `ask` as the cards show them). The cached list of dismissed ones takes it at once. */
export function useDismissSuggestion(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: DismissedSuggestion) => apiPost<void>(`/api/bots/${botId}/suggestions/dismiss`, v),
    onSuccess: async (_r, v) => {
      // A read that was on its way may be older than the dismissal.
      await qc.cancelQueries({ queryKey: keys.botLookAround(botId) });
      qc.setQueryData<BotLookAround>(keys.botLookAround(botId), (d) => (d === undefined || d.dismissed.some((x) => x.title === v.title && x.ask === v.ask) ? d : { ...d, dismissed: [v, ...d.dismissed] }));
    },
    onError: (err) => readBotsIfGone(qc, err),
  });
}

// -- A bot's memory (Issue #1351, docs/design.md §84) ---------------------------------

/** `GET /api/bots/{id}/memory`: the files and the tidy-up's state, read every 5 seconds while the dialog is open (the owner's edit is the dialog's own). */
export function useBotMemory(botId: number) {
  return useQuery({
    queryKey: keys.botMemory(botId),
    queryFn: () => apiGet<BotMemory>(`/api/bots/${botId}/memory`),
    refetchInterval: SCHEDULES_POLL_MS,
    retry: false,
  });
}

/** `GET /api/bots/{id}/memory/versions`: the newest 30, read every 5 seconds while the tidy-up tab is shown (`enabled`). */
export function useBotMemoryVersions(botId: number, enabled = true) {
  return useQuery({
    queryKey: keys.botMemoryVersions(botId),
    queryFn: () => apiGet<BotMemoryVersion[]>(`/api/bots/${botId}/memory/versions`),
    enabled,
    refetchInterval: SCHEDULES_POLL_MS,
    retry: false,
  });
}

function refreshMemory(qc: QueryClient, botId: number) {
  void qc.invalidateQueries({ queryKey: keys.botMemory(botId) });
  void qc.invalidateQueries({ queryKey: keys.botMemoryVersions(botId) });
}

/** `PUT /api/bots/{id}/memory/file`: saves one file against the hash that was shown (409 `memory_changed` carries what is there now). The cache takes the new content at once. */
export function useSaveMemoryFile(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { path: string; content: string; base: string }) => apiPut<{ hash: string }>(`/api/bots/${botId}/memory/file`, v),
    onMutate: () => qc.cancelQueries({ queryKey: keys.botMemory(botId) }),
    onSuccess: async ({ hash }, v) => {
      // A read started during the PUT may be older than it.
      await qc.cancelQueries({ queryKey: keys.botMemory(botId) });
      qc.setQueryData<BotMemory>(keys.botMemory(botId), (m) =>
        m === undefined ? m : { ...m, files: m.files.some((f) => f.path === v.path) ? m.files.map((f) => (f.path === v.path ? { ...f, content: v.content, hash } : f)) : [...m.files, { path: v.path, content: v.content, hash, too_large: false, link: false }] },
      );
      refreshMemory(qc, botId);
    },
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `DELETE /api/bots/{id}/memory/file`: removes a file under `memory/` against the hash that was shown. */
export function useDeleteMemoryFile(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { path: string; base: string }) => apiDelete<void>(`/api/bots/${botId}/memory/file`, v),
    onMutate: () => qc.cancelQueries({ queryKey: keys.botMemory(botId) }),
    onSuccess: async (_r, v) => {
      await qc.cancelQueries({ queryKey: keys.botMemory(botId) });
      qc.setQueryData<BotMemory>(keys.botMemory(botId), (m) => (m === undefined ? m : { ...m, files: m.files.filter((f) => f.path !== v.path) }));
      refreshMemory(qc, botId);
    },
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** Writes the tidy-up's state into the cached memory without touching when it was read (`dataUpdatedAt`): a dialog that waits for a read made after a conflict must not take this for one. */
function setTidyInCache(qc: QueryClient, botId: number, tidy: (t: BotMemoryTidy) => BotMemoryTidy) {
  const key = keys.botMemory(botId);
  qc.setQueryData<BotMemory>(key, (m) => (m === undefined ? m : { ...m, tidy: tidy(m.tidy) }), { updatedAt: qc.getQueryState(key)?.dataUpdatedAt });
}

/** `PUT /api/bots/{id}/memory/tidy`: the daily tidy-up on or off; the answer is its state. Only the cached `tidy` is written; the files' read is left running. */
export function useSetTidy(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => apiPut<BotMemoryTidy>(`/api/bots/${botId}/memory/tidy`, { enabled }),
    onSuccess: (tidy) => setTidyInCache(qc, botId, () => tidy),
    // A read that was on its way may land after this answer with what it was before: the read made now (the one on its way is dropped) is what stays.
    onSettled: () => refreshMemory(qc, botId),
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `POST /api/bots/{id}/memory/tidy`: tidies now; answers once the run has started (409 `memory_tidying` while one runs). */
export function useTidyNow(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<{ started: boolean }>(`/api/bots/${botId}/memory/tidy`),
    // The run has started: a second press before the next read would be a 409.
    onSuccess: () => setTidyInCache(qc, botId, (t) => ({ ...t, running: true })),
    onSettled: () => refreshMemory(qc, botId),
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `POST /api/bots/{id}/memory/versions/{vid}/restore`: puts the files of that version back. */
export function useRestoreMemoryVersion(botId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vid: number) => apiPost<BotMemoryRestored>(`/api/bots/${botId}/memory/versions/${vid}/restore`),
    onSettled: () => refreshMemory(qc, botId),
    onError: (err) => readBotsIfGone(qc, err),
  });
}

/** `GET /api/claude/usage`: the Claude plan's usage windows (docs/design.md §60). Read every 2 seconds
 * while the Develop mode is shown (`enabled`), like the marks. */
export function useClaudeUsage(enabled: boolean) {
  return useQuery({
    queryKey: keys.claudeUsage(),
    queryFn: () => apiGet<ClaudeUsage>('/api/claude/usage'),
    enabled,
    refetchInterval: DEVELOP_STATUS_POLL_MS,
    refetchOnWindowFocus: true,
    // A failure (a restart) leaves the last values up; the next poll corrects them.
    retry: false,
  });
}

/** `GET /api/features` (docs/design.md §109): what the server's machine can do. Read once; a failure leaves `data` undefined, and a feature that
 * is not known to be there is not offered. */
export function useFeatures() {
  return useQuery(featuresQuery);
}

/** The query of {@link useFeatures}, also read ahead at startup (`main.tsx`) so that the answer is there when a footer asks. One retry: a read
 * that fails once (a restart in progress) must not leave the button away until the page is loaded again. */
export const featuresQuery = {
  queryKey: keys.features(),
  queryFn: () => apiGet<Features>('/api/features'),
  staleTime: Infinity,
  retry: 1,
};

/** `GET /api/keep-awake` (docs/design.md §86): whether the Mac is kept awake. Read while a footer that has the button (Develop's or Review's) is
 * mounted and again when the window comes back to the front (another window or tab may have changed it); no polling. `enabled` is off where the
 * server cannot do it (`useFeatures`). */
export function useKeepAwake(enabled = true) {
  return useQuery({
    queryKey: keys.keepAwake(),
    queryFn: () => apiGet<KeepAwake>('/api/keep-awake'),
    enabled,
    // The default is off (main.tsx); the state is shared by every window, so coming back to the front reads it again.
    refetchOnWindowFocus: true,
    retry: false,
  });
}

/** `PUT /api/keep-awake { on }`: the cache takes the value the server answered (no optimistic update). A failure may
 * have left the server either way (a lost answer), so the value is read again instead of guessing off; the caller shows
 * the error from the mutation. */
export function useSetKeepAwake() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (on: boolean) => apiPut<KeepAwake>('/api/keep-awake', { on }),
    // A read still on its way must not land after the answer and bring back what it was before.
    onMutate: () => qc.cancelQueries({ queryKey: keys.keepAwake() }),
    onSuccess: async (data) => {
      // A read started during the PUT may be older than it.
      await qc.cancelQueries({ queryKey: keys.keepAwake() });
      qc.setQueryData(keys.keepAwake(), data);
    },
    onError: () => {
      void qc.invalidateQueries({ queryKey: keys.keepAwake() });
    },
  });
}

function developTargetPath(repoId: number, mode: 'branch' | 'pr', value: string, name?: string): string {
  const base = `/api/repos/${repoId}/develop/target?${mode === 'pr' ? 'pr' : 'branch'}=${encodeURIComponent(value)}`;
  return name === undefined || name === '' ? base : `${base}&name=${encodeURIComponent(name)}`;
}

/** Asks the same question as `useDevelopTarget` now (Create pressed before the debounced answer is in); the hook's query of the
 * same key joins it. Rejects with the `ApiError` the server answered. */
export function fetchDevelopTarget(qc: QueryClient, repoId: number, mode: 'branch' | 'pr', value: string, name?: string, signal?: AbortSignal): Promise<DevelopTarget> {
  return qc.fetchQuery({
    queryKey: keys.developTarget(repoId, mode, value, name ?? ''),
    queryFn: () => apiGet<DevelopTarget>(developTargetPath(repoId, mode, value, name), signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

/**
 * `GET /api/repos/{id}/develop/target` (docs/design.md §59 「`Branch` の判定」「作成を裏で進める」): what the New worktree
 * dialog's `Branch` would do. `value` is the branch name, or the PR number as text for `mode: 'pr'`; `undefined` asks nothing.
 * `name` (only a valid, non-empty one; `undefined` for none) is the Name the worktree would get: it decides `path_exists`.
 * Never kept (`gcTime: 0`, no retry): the answer reads the worktrees and refs as they are now. While only `name` differs the
 * previous answer stays (`placeholderData` for the same repository, mode and value), so the lines under `Branch` do not
 * flicker; the answer of another input is never shown.
 */
export function useDevelopTarget(repoId: number | undefined, mode: 'branch' | 'pr', value: string | undefined, name?: string) {
  return useQuery({
    queryKey: keys.developTarget(repoId ?? -1, mode, value ?? '', name ?? ''),
    queryFn: () => apiGet<DevelopTarget>(developTargetPath(repoId!, mode, value ?? '', name)),
    enabled: repoId !== undefined && value !== undefined,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    placeholderData: (previous, previousQuery) => {
      const k = previousQuery?.queryKey;
      return k !== undefined && k[1] === (repoId ?? -1) && k[2] === mode && k[3] === (value ?? '') ? previous : undefined;
    },
  });
}

/** How often the worktree list's marks are read again. */
export const DEVELOP_STATUS_POLL_MS = 2000;

/** How often the Review footer's Develop bell chip reads the status again (docs/design.md §59 「Review のフッターの Develop のベル」). */
export const DEVELOP_STATUS_REVIEW_POLL_MS = 5000;

/** `POST /api/repos/{id}/develop`: creates a worktree on a new branch, or adopts an existing one. */
export function createDevelopMutationOptions(qc: QueryClient) {
  return {
    mutationFn: ({ repoId, request }: { repoId: number; request: DevelopRequest }) =>
      apiPost<DevelopResponse>(`/api/repos/${repoId}/develop`, request),
    onSuccess: (response: DevelopResponse, vars: { repoId: number; request: DevelopRequest }) => {
      // The new (or newly adopted) session is in the list at once: the screen opens it before the
      // list is read again, and must not fall back to the first row meanwhile.
      const { notes: _notes, ...session } = response;
      qc.setQueryData<SessionRecord[]>(keys.sessions(), (list) =>
        list === undefined
          ? [session]
          : list.some((s) => s.id === session.id)
            ? list.map((s) => (s.id === session.id ? { ...s, ...session } : s))
            : [...list, session],
      );
      // The repository's clone row now has this session (the server matches paths; the answer to
      // `clone: true` is for the clone, so the cache says so until the list is read again).
      // A branch the clone has checked out also lands on its row (Issue #1129): matched by the path as written, and
      // the invalidation below corrects what a symlink hides.
      qc.setQueryData<RepoRecord[]>(keys.repos(), (list) =>
        list?.map((r) =>
          r.id === vars.repoId && ('clone' in vars.request || r.path === session.worktree_path)
            ? { ...r, clone_session_id: session.id }
            : r,
        ),
      );
      void qc.invalidateQueries({ queryKey: keys.sessions() });
      void qc.invalidateQueries({ queryKey: keys.repos() });
      void qc.invalidateQueries({ queryKey: keys.developStatus() });
    },
  };
}

export const createWorktreeMutationKey = ['createWorktree'] as const;

/** What a background creation from the New worktree dialog needs (docs/design.md §59 「作成を裏で進める」). */
export interface CreateWorktreeVars {
  /** This creation's own key (`newCreationKey`): the placeholder row and the chosen row are matched by it. */
  key: string;
  repoId: number;
  request: DevelopRequest;
  /** The worktree's `Name` (the last part of its path): the placeholder's name and the toast's. */
  name: string;
  /** What the error texts need (the dialog's own, §59 「作成」): a PR input, the branch, and the path for `path_exists`. */
  isPr: boolean;
  branch: string;
  path: string;
}

let creationSeq = 0;
/** A key no other creation of this page has. */
export function newCreationKey(): string {
  creationSeq += 1;
  return `create${creationSeq}`;
}

/**
 * `POST /api/repos/{id}/develop` for a worktree that is made (not `Open`), run in the background: the dialog is gone by the
 * time it answers, so the result is handled here, not in `mutate`'s callbacks (§59 「作成を裏で進める」). Success: the notes
 * become info toasts; if the placeholder is still the chosen row, the created session is opened (its branch's PR looked up,
 * as `onCreated` does), else nothing moves. Failure: a danger toast `Couldn't create <name>: <reason>` (the dialog's own
 * reasons, `developCreateErrorMark`); a chosen placeholder is marked failed, and the screen moves to the repository's clone.
 * `gcTime: 1000`: a finished creation leaves the mutation cache soon (`visibleCreating` hides it as soon as its session is listed).
 */
export function createWorktreeMutationOptions(qc: QueryClient) {
  const base = createDevelopMutationOptions(qc);
  return {
    mutationKey: createWorktreeMutationKey,
    gcTime: 1000,
    mutationFn: ({ repoId, request }: CreateWorktreeVars) =>
      apiPost<DevelopResponse>(`/api/repos/${repoId}/develop`, request),
    onSuccess: (response: DevelopResponse, vars: CreateWorktreeVars) => {
      base.onSuccess(response, vars);
      const store = useAppStore.getState();
      for (const note of response.notes) store.pushToast(developNoteText(currentT(), note), 'info');
      // Its branch's PR is looked up once, as for any chosen row (whoever is on screen).
      if (response.kind.type === 'local_branch') {
        void refreshBranchPrMutationOptions(qc).mutationFn({ sessionId: response.id }).catch(() => undefined);
      }
      const creating = store.developCreating;
      if (creating?.key === vars.key && !creating.failed) {
        // The placeholder is still the chosen row: open the session. When the reader has started to go elsewhere, nothing moves.
        if (creating.left) store.endDevelopCreating(vars.key, response.id);
        else store.setDevelopSessionId(response.id);
      }
    },
    onError: (err: unknown, vars: CreateWorktreeVars) => {
      const t = currentT();
      const isDevelopSession = isDevelopSessionIn(qc.getQueryData<SessionRecord[]>(keys.sessions()));
      const reason = developCreateFailureReason(err, { isPr: vars.isPr, branch: vars.branch, path: vars.path, isDevelopSession, t });
      const store = useAppStore.getState();
      store.pushToast(t('develop.create.failedToast', { name: vars.name, reason }), 'danger');
      store.failDevelopCreating(vars.key);
    },
  };
}

export function useCreateWorktree() {
  const qc = useQueryClient();
  return useMutation(createWorktreeMutationOptions(qc));
}

/** The creations this window has started (every mutation under `createWorktreeMutationKey`, from any dialog): what the list
 * draws placeholder rows from. Pending ones, and a finished one for as long as its session is not in the list yet
 * (`visibleCreating`, so the placeholder and the real row never show together nor neither). */
export function useCreatingDevelops(): CreatingDevelop[] {
  const all = useMutationState({
    // An idle one (just built, `mutate` has not set its variables yet) is nothing to draw.
    filters: { mutationKey: createWorktreeMutationKey, predicate: (m) => m.state.variables !== undefined },
    select: (m): CreatingDevelop => {
      const vars = m.state.variables as CreateWorktreeVars;
      return {
        key: vars.key,
        repoId: vars.repoId,
        name: vars.name,
        status: m.state.status,
        sessionId: m.state.status === 'success' ? (m.state.data as DevelopResponse).id : null,
      };
    },
  });
  return all;
}

/** `GET /api/sessions/{id}/develop`: what moving the session to the Develop mode would do. Read when the menu row
 * is pressed, not cached (the answer follows the worktree's state at that moment). */
export function fetchDevelopMovePlan(sessionId: number): Promise<DevelopMovePlan> {
  return apiGet<DevelopMovePlan>(`/api/sessions/${sessionId}/develop`);
}

/** `POST /api/sessions/{id}/develop`: moves the session to the Develop mode (`develop = 1`, the same row). Resolves
 * once the session list and the repositories (the clone's default-branch row may have taken this session) are read again,
 * so the Develop screen does not show the worktree twice for a moment. */
export async function moveToDevelop(qc: QueryClient, sessionId: number, name?: string): Promise<DevelopResponse> {
  const response = await apiPost<DevelopResponse>(`/api/sessions/${sessionId}/develop`, name === undefined ? {} : { name });
  // `develop = true` reaches the list first, whatever the reads below take.
  const { notes: _notes, ...session } = response;
  qc.setQueryData<SessionRecord[]>(keys.sessions(), (list) =>
    list?.map((s) => (s.id === session.id ? { ...s, ...session } : s)),
  );
  // The session's own reads (files, commits, ...) are slow and not what the Develop screen waits for.
  void qc.invalidateQueries({ queryKey: keys.developStatus() });
  void invalidateSessionExceptThreads(qc, session.id);
  await Promise.all([qc.invalidateQueries({ queryKey: keys.sessions() }), qc.invalidateQueries({ queryKey: keys.repos() })]);
  return response;
}

export function moveToDevelopMutationOptions(qc: QueryClient) {
  return {
    mutationFn: ({ sessionId, name }: { sessionId: number; name?: string }) => moveToDevelop(qc, sessionId, name),
  };
}

export function useMoveToDevelop() {
  const qc = useQueryClient();
  return useMutation(moveToDevelopMutationOptions(qc));
}

export function useCreateDevelop() {
  const qc = useQueryClient();
  return useMutation(createDevelopMutationOptions(qc));
}

/**
 * `POST /api/sessions/{id}/claude/chats`: adds a chat to the worktree (a row's add-session button). Resolves with the new chat's
 * id once the list has been read again, so the caller can choose it. Not retried: a second POST would add a second chat.
 */
export function createChatMutationOptions(qc: QueryClient) {
  return {
    mutationFn: async ({ sessionId }: { sessionId: number }): Promise<number> => {
      const { chat_id } = await apiPost<{ chat_id: number }>(`/api/sessions/${sessionId}/claude/chats`);
      await qc.refetchQueries({ queryKey: keys.developStatus() });
      return chat_id;
    },
  };
}

export function useCreateChat() {
  const qc = useQueryClient();
  return useMutation(createChatMutationOptions(qc));
}

/** `DELETE /api/sessions/{id}/claude/chats/{chat}`: closes a chat (`Close session`); the list is read again before it resolves. */
export function closeChatMutationOptions(qc: QueryClient) {
  return {
    mutationFn: async ({ sessionId, chatId }: { sessionId: number; chatId: number }): Promise<void> => {
      try {
        await apiDelete<void>(`/api/sessions/${sessionId}/claude/chats/${chatId}`);
      } finally {
        // Also after a refusal (404 `no_such_chat`): the list may be behind.
        await qc.refetchQueries({ queryKey: keys.developStatus() });
      }
      // A chat that is gone from the list read above is removed; a row that stays (the last chat is ended, not
      // removed) is read again by the prefix invalidation below.
      const status = qc.getQueryData<DevelopStatusEntry[]>(keys.developStatus());
      if (!status?.some((c) => c.session_id === sessionId && c.chat_id === chatId)) {
        void qc.removeQueries({ queryKey: ['claude-sessions', sessionId, chatId] });
      }
      // The conversation the closed chat held is free again.
      void qc.invalidateQueries({ queryKey: ['claude-sessions', sessionId] });
    },
  };
}

/**
 * `POST /api/sessions/{id}/branch-pr`: looks the PR of a Develop worktree's branch up now (choosing a row,
 * docs/design.md §59 「ブランチの PR の印」). The answer is written into the session list's row (the server also
 * pushes `session_updated` when it changed, which reads the list again). Callers show no failure: the badge stays
 * as it was.
 */
export function refreshBranchPrMutationOptions(qc: QueryClient) {
  return {
    mutationFn: async ({ sessionId }: { sessionId: number }): Promise<BranchPr | null> => {
      const { branch_pr, branch_pr_branch } = await apiPost<BranchPrResponse>(`/api/sessions/${sessionId}/branch-pr`);
      const old = qc.getQueryData<SessionRecord[]>(keys.sessions());
      const i = old?.findIndex((s) => s.id === sessionId) ?? -1;
      if (old && i >= 0 && (JSON.stringify(old[i].branch_pr) !== JSON.stringify(branch_pr) || (old[i].branch_pr_branch ?? null) !== (branch_pr_branch ?? null))) {
        const next = old.slice();
        next[i] = { ...old[i], branch_pr, branch_pr_branch: branch_pr_branch ?? null };
        qc.setQueryData<SessionRecord[]>(keys.sessions(), next);
      }
      // A GET of the list that is still in flight must not write its older answer over this one. Also when
      // the PR is unchanged: the server read the PR head's Checks (Issue #1152, docs/design.md §29) and its conflict state (Issue #1202), which
      // this response does not carry, and the Develop screen does not follow `session_updated`.
      void qc.invalidateQueries({ queryKey: keys.sessions() });
      return branch_pr;
    },
  };
}

export function useRefreshBranchPr() {
  const qc = useQueryClient();
  return useMutation(refreshBranchPrMutationOptions(qc));
}

export function useCloseChat() {
  const qc = useQueryClient();
  return useMutation(closeChatMutationOptions(qc));
}

/** What `onDevelopDeleted` clears: the session is gone from both modes' memories. */
export function onDevelopDeleted(qc: QueryClient, id: number): Promise<void> {
  const store = useAppStore.getState();
  if (store.developSessionId === id) store.setDevelopSessionId(null);
  onSessionDeleted(qc, id);
  void qc.removeQueries({ queryKey: ['claude-sessions', id] });
  // Resolves when both lists are read again (the caller may hold the mutation pending until then).
  return readDevelopLists(qc);
}

/** Reads the session list and the Develop status again; resolves when both have answered (or failed). */
async function readDevelopLists(qc: QueryClient): Promise<void> {
  await Promise.allSettled([
    qc.invalidateQueries({ queryKey: keys.sessions() }),
    qc.invalidateQueries({ queryKey: keys.developStatus() }),
  ]);
}

export const deleteDevelopMutationKey = ['deleteDevelop'] as const;

/** What a Develop deletion needs: the session, `Delete anyway`, and the row's name for the toast of a failure. */
export interface DeleteDevelopVars {
  id: number;
  force: boolean;
  name: string;
}

/**
 * `DELETE /api/sessions/{id}?remove_worktree=1` for a Develop worktree (docs/design.md §59 「削除」「削除を裏で進める」): the
 * only caller that asks for the disk to be cleaned. The dialog closes at once, so the result is handled here, not in
 * the caller's `mutate` callbacks (they do not run once the component is gone). Success: the `200` body's `notes`
 * (a kept branch) become a toast. 409: something changed since the dialog's check, so a toast says to check again from
 * Delete. 404: already gone, nothing to say. Another failure: a toast. A failure reads the lists again (the row is
 * a normal row again).
 */
export function deleteDevelopMutationOptions(qc: QueryClient) {
  return {
    mutationKey: deleteDevelopMutationKey,
    mutationFn: ({ id, force }: DeleteDevelopVars) =>
      apiDelete<DeleteSessionResponse | undefined>(
        `/api/sessions/${id}?remove_worktree=1${force ? '&force=1' : ''}`,
      ),
    // The lists are awaited in both handlers: the mutation stays pending (the row stays "Deleting…") until they are
    // read again, so the row does not flash back to a normal one in between (as `deleteRepoMutationOptions` awaits too).
    onSuccess: async (data: DeleteSessionResponse | undefined, vars: DeleteDevelopVars) => {
      await onDevelopDeleted(qc, vars.id);
      for (const note of data?.notes ?? []) {
        useAppStore.getState().pushToast(developNoteText(currentT(), note), 'info');
      }
    },
    onError: async (err: unknown, vars: DeleteDevelopVars) => {
      const t = currentT();
      if (err instanceof ApiError && err.status === 404) {
        await onDevelopDeleted(qc, vars.id);
        return;
      }
      await readDevelopLists(qc);
      const code = err instanceof ApiError ? err.code : undefined;
      const message = err instanceof Error ? err.message : '';
      // The dialog's check offers `Delete anyway` after each of these 409s (git's refusal is kept by the server, §59).
      const text =
        code === 'worktree_dirty'
          ? t('develop.delete.changedMeanwhile', { name: vars.name })
          : code === 'worktree_remove_refused'
            ? t('develop.delete.refusedToast', { name: vars.name, message })
            : code === 'detached_commits' || code === 'worktree_locked'
              ? t('develop.delete.stateChanged', { name: vars.name })
              : t('develop.delete.failed', { message });
      useAppStore.getState().pushToast(text, 'danger');
    },
  };
}

export function useDeleteDevelop() {
  const qc = useQueryClient();
  return useMutation(deleteDevelopMutationOptions(qc));
}

/** Ids of the sessions whose Develop DELETE is in flight (every pending mutation, from any dialog): the list
 * shows them as being deleted until the status says so (docs/design.md §59 「削除を裏で進める」). */
export function useDeletingDevelopIds(): ReadonlySet<number> {
  const ids = useMutationState({
    filters: { mutationKey: deleteDevelopMutationKey, status: 'pending' },
    select: (m) => (m.state.variables as DeleteDevelopVars).id,
  });
  return useMemo(() => new Set(ids), [ids]);
}

/**
 * `GET /api/sessions/{id}/develop/removal-check` (docs/design.md §59 「削除を裏で進める」): what would make the deletion
 * answer 409 now, asked every time the Delete dialog opens (`gcTime: 0`, `staleTime: 0`, no retry). `enabled: false`
 * for an adopted worktree (its deletion does not touch the disk).
 */
export function useDevelopRemovalCheck(sessionId: number, enabled: boolean) {
  return useQuery({
    queryKey: keys.developRemovalCheck(sessionId),
    queryFn: () => apiGet<DevelopRemovalCheck>(`/api/sessions/${sessionId}/develop/removal-check`),
    enabled,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
  });
}

/** What `DELETE /api/repos/{id}` needs to be cleaned up after: the repo and
 * the ids of the sessions under it. The ids are captured by the caller at
 * click time (from the list's cache) because `onRepoDeleted` runs after the
 * list is invalidated and can no longer look them up. `label` is the
 * repo's name shown in the failure toast: `<owner>/<name>`, plus ` · <tail>`
 * when another repo shares it (docs/design.md §1「同名のリポジトリの見分け」). */
export interface DeleteRepoVars {
  repoId: number;
  sessionIds: number[];
  label: string;
}

/** Shared by success and failure: the server may have deleted some of the
 * sessions before failing (docs/design.md §1 "途中で失敗したら"), so the
 * lists are stale either way. A selected session that vanished is then
 * closed by `useSessionPanelState`'s stale-selection effect (list no longer
 * has it) or `App`'s `StaleSessionGuard` (its info query 404s). */
function invalidateRepoDeleteLists(qc: QueryClient): Promise<void> {
  // Returned so the mutation stays pending until the lists are re-read:
  // while it is pending the repo's rows show as "deleting" (docs/design.md §1
  // 「削除中の表示」), and a success that came earlier would show the stale
  // list as normal rows for a moment. The GitHub-backed ones below are not
  // waited for (they take seconds).
  const lists = Promise.all([
    qc.invalidateQueries({ queryKey: keys.sessions() }),
    qc.invalidateQueries({ queryKey: keys.repos() }),
  ]).then(() => undefined);
  // Same reason as `onSessionDeleted`: the picker's "open" rows point at
  // sessions that no longer exist; so are the review-request rows (§34),
  // whose repos are gone.
  void qc.invalidateQueries({ queryKey: ['pullRequestPicker'] });
  void qc.invalidateQueries({ queryKey: ['pullRequestSearch'] }); // Issue #432
  void qc.invalidateQueries({ queryKey: keys.reviewRequests() });
  return lists;
}

/**
 * The cache/store cleanup after a repo's deletion (Issue #401, docs/design.md
 * §1 "リポジトリの削除"): the open session is closed when it was one of the
 * repo's, every session's own cache and LSP trust "Keep off" goes the same
 * way `onSessionDeleted` does it, and the repo's folded state, last-used
 * repo and PR picker/preview caches are dropped.
 * Only the sessions in `sessionIds` are cleaned: the server deletes all of
 * the repo's sessions, but one created while the DELETE ran isn't known
 * here — its leftover cache is harmless and the list invalidate hides it.
 * Resolves once the session and repo lists are re-read; the repo's unfolding
 * waits for that, or a repo that was folded would open for a moment while it
 * still reads as "deleting".
 */
export async function onRepoDeleted(qc: QueryClient, { repoId, sessionIds }: DeleteRepoVars): Promise<void> {
  const store = useAppStore.getState();
  if (store.selectedSessionId !== null && sessionIds.includes(store.selectedSessionId)) {
    closeSession();
  }
  // Develop's open worktree, if it was the repo's: let go, so the screen moves on to the first row left (Review's `✕` too).
  if (store.developSessionId !== null && sessionIds.includes(store.developSessionId)) {
    store.setDevelopSessionId(null);
  }
  // Before the invalidate: it refetches active queries on the spot, so
  // removing the deleted repo's picker/preview afterwards would still send
  // `GET /api/repos/{id}/pulls`. Removed first, they aren't refetched.
  void qc.removeQueries({ queryKey: keys.pullRequestPicker(repoId) });
  // Issue #432: the repo's searches and their label / user candidates.
  void qc.removeQueries({ queryKey: ['pullRequestSearch', repoId] });
  void qc.removeQueries({ queryKey: ['repoLabelCandidates', repoId] });
  void qc.removeQueries({ queryKey: ['repoUserCandidates', repoId] });
  void qc.removeQueries({ queryKey: ['pullRequestPreview', repoId] });
  // Also before the invalidate, whose refetch goes through GitHub and takes
  // seconds: until then the deleted repo's review-request rows would stay,
  // under a heading that no longer tells it from a same-named clone (§1
  // 「同名のリポジトリの見分け」).
  qc.setQueryData<ReviewRequestsResponse>(
    keys.reviewRequests(),
    (old) => old && { ...old, items: old.items.filter((i) => i.repo_id !== repoId) },
  );
  const listsRead = invalidateRepoDeleteLists(qc);
  for (const id of sessionIds) {
    void qc.removeQueries({ queryKey: keys.session(id) });
    forgetDetailsWrites(id); // the Details dialogs' changes on their way and failures (§54)
    store.clearLspTrustKeptOff(id);
  }
  if (store.lastRepoId === repoId) store.setLastRepoId(null);
  await listsRead;
  store.setRepoCollapsed(repoId, false);
  store.setDevelopRepoCollapsed(repoId, false);
}

/** Held by `useDeleteRepo`; `useMutationState` filters on it. */
export const deleteRepoMutationKey = ['deleteRepo'] as const;

/**
 * `useDeleteRepo`'s mutation options — a factory with `onSuccess`/`onError`
 * at the hook level for the same reason as `deleteSessionMutationOptions`
 * (the DELETE is slow, and the observer's component can unmount meanwhile).
 * A 404 means the repo is already gone, so it is cleaned up like a success;
 * a 409 is the server giving up after sessions kept appearing.
 */
export function deleteRepoMutationOptions(qc: QueryClient) {
  return {
    mutationKey: deleteRepoMutationKey,
    mutationFn: ({ repoId }: DeleteRepoVars) => apiDelete<void>(`/api/repos/${repoId}`),
    onSuccess: (_data: void, vars: DeleteRepoVars) => onRepoDeleted(qc, vars),
    // All three return the re-read of the lists, so the mutation is `pending`
    // (the repo reads as "deleting") until the list no longer has the repo.
    onError: async (err: Error, vars: DeleteRepoVars) => {
      // Assumes `DELETE /api/repos/{id}` answers 404 only when the repo is
      // gone (no other 404 path exists mid-cleanup today). If that ever
      // stops holding, the list refetch after the cleanup brings the repo
      // back and it can be deleted again.
      if (err instanceof ApiError && err.status === 404) {
        return onRepoDeleted(qc, vars);
      }
      // The lists are re-read first, and the toast comes after: the repo reads
      // as "deleting" until then, and the failure toast should not sit next to
      // that wording.
      await invalidateRepoDeleteLists(qc);
      const message =
        err instanceof ApiError && err.status === 409
          ? currentT()('api.repoDeleteConflict', { label: vars.label })
          : err.message;
      useAppStore.getState().pushToast(currentT()('api.deleteFailed', { message }), 'danger');
    },
  };
}

export function useDeleteRepo() {
  const qc = useQueryClient();
  return useMutation(deleteRepoMutationOptions(qc));
}

/** Ids of the repos whose DELETE is in flight — every pending mutation, not
 * just the observer's last, and from any panel. */
export function useDeletingRepoIds(): ReadonlySet<number> {
  // `useMutationState` keeps the array's identity while its content is the
  // same (structural sharing), so the Set is stable too.
  const ids = useMutationState({
    filters: { mutationKey: deleteRepoMutationKey, status: 'pending' },
    select: (m) => (m.state.variables as DeleteRepoVars).repoId,
  });
  return useMemo(() => new Set(ids), [ids]);
}

/** The saves of the order, one after another (a later one must not reach the server first, nor be written over by an earlier one's read), and how many are not done. */
let reorderChain: Promise<void> = Promise.resolve();
let reordersLeft = 0;

/**
 * Reorders the Develop list's cards (docs/design.md §59 「カードと並べ替え」): the list in the cache takes the new `develop_position`s at once
 * (so the next move is worked out from it), `PUT /api/develop/order` writes them, one request at a time, and both lists are read again once
 * nothing is waiting. A failure puts back the positions the listed items had before (by id, onto the list as it is now, so what came
 * in meanwhile stays) and reads again, which also sets it right when that read fails; it says so on the console. Limit: while other
 * moves are waiting, nothing is put back by the failure itself; the read after the last one shows the server's order.
 */
export async function reorderDevelop(qc: QueryClient, change: DevelopOrderChange): Promise<void> {
  type Positioned = { id: number; develop_position: number | null };
  const key = 'repoIds' in change ? keys.repos() : keys.sessions();
  const ids = 'repoIds' in change ? change.repoIds : change.sessionIds;
  reordersLeft++;
  const before = new Map<number, number | null>();
  let failed = false;
  try {
    // A read that is on its way would bring the old order back over the new one.
    await qc.cancelQueries({ queryKey: key });
    for (const item of qc.getQueryData<Positioned[]>(key) ?? []) if (ids.includes(item.id)) before.set(item.id, item.develop_position);
    qc.setQueryData<Positioned[]>(key, (list) => (list === undefined ? list : withPositions(list, ids)));
    const run = reorderChain.then(async () => {
      try {
        // A read started since (every 30 seconds, on focus) would bring the old order back too.
        await qc.cancelQueries({ queryKey: key });
        await apiPut<void>('/api/develop/order', orderBody(change));
      } catch (error) {
        failed = true;
        console.warn('could not save the order of the Develop list', error);
      }
    });
    reorderChain = run;
    await run;
  } finally {
    reordersLeft--;
    if (failed && reordersLeft === 0) {
      qc.setQueryData<Positioned[]>(key, (list) => list?.map((item) => (before.has(item.id) ? { ...item, develop_position: before.get(item.id)! } : item)));
    }
    if (reordersLeft === 0) await Promise.all([qc.invalidateQueries({ queryKey: keys.repos() }), qc.invalidateQueries({ queryKey: keys.sessions() })]);
  }
}

/** {@link reorderDevelop} for a component. */
export function useReorderDevelop(): (change: DevelopOrderChange) => Promise<void> {
  const qc = useQueryClient();
  return useCallback((change) => reorderDevelop(qc, change), [qc]);
}

interface SetFileStateArgs {
  path: string;
  patch: StatePatchBody;
}

/**
 * Copies a `DeclStateResponse`'s review fields onto a `DeclSummary`/`DeclEntry`
 * by key — deliberately field-by-field, never `{ ...summary, ...state }`:
 * `DeclStateResponse` also carries `path`/`viewed_hash` (and `DeclEntry`
 * additionally has `kind`/`name`/`status`/`segments`) that don't belong on
 * the other shape at all (docs/design.md §6: "`DeclState` と `DeclSummary` /
 * `DeclEntry` は形が違うので spread しない"). `DeclSummary`
 * has no `collapsed` of its own (there's no diff view to collapse in the
 * file list), so only `applyDeclStateToEntry` touches it. `since_viewed`
 * (Issue #113) is copied by BOTH — see `docs/design.md`§6 "伝播": the file
 * list and `fileDiff` caches must agree on which units show the `from viewed`
 * toggle, same as the server's own three other fields.
 */
function applyDeclStateToSummary(summary: DeclSummary, state: DeclStateResponse): DeclSummary {
  return { ...summary, viewed: state.viewed, changed_since_viewed: state.changed_since_viewed, since_viewed: state.since_viewed };
}

function applyDeclStateToEntry(entry: DeclEntry, state: DeclStateResponse): DeclEntry {
  return {
    ...entry,
    viewed: state.viewed,
    collapsed: state.collapsed,
    changed_since_viewed: state.changed_since_viewed,
    since_viewed: state.since_viewed,
  };
}

/**
 * `diff`'s own `decls` (if any), each patched from `declStates` (`data.decls`
 * off a `FileStateResponse`) by key — factored out of {@link
 * applyFileStateResponse} (m2 review fix, 2026-09-26) so `useSetFileState`'s
 * `onSuccess` can apply the SAME real, authoritative decl states to the
 * `keys.allDiffs(id)` cache's own copy of this file's `diff` too, not just
 * `keys.fileDiff(id, path)` — search (`lib/useSearch.ts`) reads declarations
 * from `allDiffs.data`, which never gets these PUT responses at all
 * otherwise (only a push invalidates it). `undefined`/no-`decls` `diff`, or
 * no `declStates` at all, passes through UNCHANGED (same reference) — not
 * just unchanged content — so a caller than only cares about `decls`
 * (`patchAllDiffsDiff` below) can cheaply tell "nothing to do" apart from "a
 * new object with identical values".
 */
export function applyDeclStatesToFileDiff(diff: FileDiff | undefined, declStates: DeclStateResponse[] | null | undefined): FileDiff | undefined {
  if (!declStates || !diff?.decls) return diff;
  return {
    ...diff,
    decls: diff.decls.map((d) => {
      const state = declStates.find((s) => s.key === d.key);
      return state ? applyDeclStateToEntry(d, state) : d;
    }),
  };
}

/**
 * The real, authoritative update a `FileStateResponse` (`data`) makes to
 * both caches for `path` — pure, so `useSetFileState`'s `onSuccess` (which
 * calls this once per PUT response; see there) is the only place that
 * needs to reason about *when* to apply it. `files`/`diff` are the CURRENT
 * cache contents (not necessarily the pre-mutation snapshot — a second
 * response, from the follow-up `{ collapsed }` PUT below, is applied on top
 * of whatever the first response's call already wrote), and either may be
 * `undefined` (nothing cached yet/anymore) or lack a `decls` array (non-Go
 * file, parse error) — both pass through unchanged in that case.
 */
export function applyFileStateResponse(
  files: FileEntry[] | undefined,
  diff: FileDiff | undefined,
  path: string,
  data: FileStateResponse,
): { files: FileEntry[] | undefined; diff: FileDiff | undefined } {
  const declStates = data.decls;
  const nextFiles = files?.map((f) => {
    if (f.path !== path) return f;
    return {
      ...f,
      viewed: data.viewed,
      collapsed: data.collapsed,
      changed_since_viewed: data.changed_since_viewed,
      // Issue #1510: the file-level since-viewed flag (a file without declaration units) as of this response.
      since_viewed: data.since_viewed ?? f.since_viewed,
      auto_viewed: data.auto_viewed,
      decls:
        f.decls && declStates
          ? f.decls.map((d) => {
              const state = declStates.find((s) => s.key === d.key);
              return state ? applyDeclStateToSummary(d, state) : d;
            })
          : f.decls,
    };
  });
  const nextDiff = applyDeclStatesToFileDiff(diff, declStates);
  return { files: nextFiles, diff: nextDiff };
}

/**
 * Same as {@link applyFileStateResponse}, but for the FIRST response of a
 * decl-patch that flips the file's own derived `viewed` (`useSetFileState`'s
 * `onSuccess`, `fileFlipped` — see the comment there) — overrides the
 * result's file-level `collapsed` to `viewed` instead of taking the
 * response's own value.
 *
 * The server never propagates `collapsed` from a decl patch to its file
 * (docs/design.md §6: "collapsed は伝播しない"), so this first response's own
 * `collapsed` is still the file's PRE-toggle fold state — applying it as-is
 * would show the file in the WRONG fold state for one render, until the
 * follow-up whole-file `{ collapsed: data.viewed }` PUT's own response
 * (applied through the plain `applyFileStateResponse` right after, unmodified)
 * corrects it a moment later — a visible flicker (fold → flash open/shut →
 * fold again, GitHub Issue #100). Overriding it here to `viewed` up front
 * anticipates that second PUT's result, so applying this response never shows
 * the in-between state (a `files` read already in flight at this point would,
 * so `onSuccess` cancels it — Issue #1689). `FileDiff` has no file-level
 * `collapsed` of its own (only per-declaration, via `decls`), so only `files`
 * needs this.
 */
export function applyFirstFileStateResponseAnticipatingFold(
  files: FileEntry[] | undefined,
  diff: FileDiff | undefined,
  path: string,
  data: FileStateResponse,
): { files: FileEntry[] | undefined; diff: FileDiff | undefined } {
  const applied = applyFileStateResponse(files, diff, path, data);
  return {
    files: applied.files?.map((f) => (f.path === path ? { ...f, collapsed: data.viewed } : f)),
    diff: applied.diff,
  };
}

/**
 * `useSetFileState`'s `onSuccess` applies its PRIMARY response (the reply to
 * whichever PUT it actually sent — a decl patch or a whole-file one) through
 * this single function, rather than deciding `fileFlipped` and picking
 * between {@link applyFileStateResponse} / {@link
 * applyFirstFileStateResponseAnticipatingFold} inline — pinning the choice
 * itself as something a test can check, not just the two apply functions in
 * isolation (GitHub Issue #100 review note: a regression that reverted
 * `onSuccess` back to always calling plain `applyFileStateResponse` would
 * otherwise pass every existing test for the two apply functions and still
 * reintroduce the flicker).
 *
 * `fileFlipped` (also returned, since `onSuccess` needs it again afterwards
 * to decide whether to send the follow-up `{ collapsed }` PUT at all) is
 * `patch.decl !== undefined && before !== undefined && data.viewed !==
 * before.viewed` — this patch targeted one declaration, AND the file itself
 * had a viewed state to compare against (always true once `onMutate` has run,
 * false only if this session's `files` weren't cached at all), AND the
 * response says the file's derived `viewed` actually changed. Only then does
 * this apply through the anticipating variant; a decl patch that DIDN'T flip
 * the file, or a whole-file patch (`patch.decl === undefined`, which never
 * has a second PUT to anticipate), applies through the plain
 * `applyFileStateResponse` — its own `collapsed` is already authoritative in
 * both those cases.
 */
export function applyPrimaryFileStateResponse(
  files: FileEntry[] | undefined,
  diff: FileDiff | undefined,
  path: string,
  data: FileStateResponse,
  previousFiles: FileEntry[] | undefined,
  patch: StatePatchBody,
): { files: FileEntry[] | undefined; diff: FileDiff | undefined; fileFlipped: boolean } {
  const before = previousFiles?.find((f) => f.path === path);
  const fileFlipped = patch.decl !== undefined && before !== undefined && data.viewed !== before.viewed;
  const applied = fileFlipped
    ? applyFirstFileStateResponseAnticipatingFold(files, diff, path, data)
    : applyFileStateResponse(files, diff, path, data);
  return { ...applied, fileFlipped };
}

/**
 * Optimistic (pre-response) guess at each declaration summary after `patch`
 * — mirrors the server's own Viewed-propagation rule (docs/design.md §6
 * "伝播") closely enough to avoid a visible flicker for the common case, but is
 * always superseded by the real `DeclState[]` once the response lands (see
 * `onSuccess` below), so it doesn't need to be exact. `undefined`/`null`
 * `decls` (non-Go file, or nothing loaded yet) passes through unchanged.
 */
function optimisticDeclSummaries(
  decls: DeclSummary[] | null | undefined,
  patch: StatePatchBody,
): DeclSummary[] | null | undefined {
  if (!decls || patch.viewed === undefined) return decls;
  const viewed = patch.viewed;
  return decls.map((d) =>
    patch.decl === undefined || d.key === patch.decl
      ? {
          ...d,
          viewed,
          changed_since_viewed: viewed ? false : d.changed_since_viewed,
          // Issue #113: viewing a unit clears `changed_since_viewed`
          // server-side, which is one of `since_viewed`'s own two
          // conditions (`docs/design.md`§6 "前回 Viewed 時点との差分") —
          // mirrored here the same way `changed_since_viewed` itself is,
          // so the file list drops the toggle immediately rather than
          // waiting for the PUT response. Un-viewing never resets either
          // field server-side, so it's left alone here too.
          since_viewed: viewed ? false : d.since_viewed,
        }
      : d,
  );
}

/** Optimistic guess at the FILE's own `viewed` after `patch`, following the
 * same propagation rule the server derives it with (docs/design.md §6,
 * "unchanged の宣言は確認対象外"): only CHANGED declarations (added/deleted/modified)
 * count — an `unchanged` one is out of Viewed's scope entirely, so
 * un/viewing one never affects the file either way. Toggling a changed
 * declaration off always un-views the file; toggling one on only views the
 * file once every OTHER changed declaration is (now) viewed too, and only
 * if there's at least one changed declaration at all; a whole-file patch
 * (`patch.decl` unset) is authoritative already. */
function optimisticFileViewed(entry: FileEntry, patch: StatePatchBody): boolean {
  if (patch.decl === undefined) return patch.viewed ?? entry.viewed;
  const changed = entry.decls?.filter((d) => d.status !== 'unchanged');
  const isChangedDecl = changed?.some((d) => d.key === patch.decl) ?? false;
  if (!isChangedDecl) return entry.viewed;
  if (patch.viewed === false) return false;
  if (patch.viewed === true) {
    return changed?.every((d) => d.key === patch.decl || d.viewed) ?? entry.viewed;
  }
  return entry.viewed;
}

/** Optimistic guess at the FILE's `changed_since_viewed` after a
 * declaration-level patch, over the same scope as the server's
 * `propagate_file_from_decls` (docs/design.md §6, "unchanged の宣言は確認対象外",
 * Issue #580): any CHANGED (non-`unchanged`) declaration's flag counts; a file
 * with no changed declaration falls back to all of them. */
function optimisticFileChangedSinceViewed(
  decls: DeclSummary[] | null | undefined,
  fallback: boolean,
): boolean {
  if (!decls) return fallback;
  const changed = decls.filter((d) => d.status !== 'unchanged');
  return (changed.length > 0 ? changed : decls).some((d) => d.changed_since_viewed);
}

/**
 * The same optimistic guess `useSetFileState`'s own `onMutate` makes inline
 * against `keys.fileDiff(id, path)`'s `decls` (a `DeclEntry[]`, `collapsed`
 * included — unlike `DeclSummary`, which has none) — factored out (m2 review
 * fix, 2026-09-26) so the identical guess also applies to the
 * `keys.allDiffs(id)` cache's own copy of this file's `decls`. Search
 * (`lib/useSearch.ts`) reads declarations from `allDiffs.data`, which
 * otherwise never sees a Viewed toggle at all until the next push
 * invalidates it — a decl folded (or unfolded) by Viewed read as stale there
 * for however long that takes, disagreeing with what `SplitDiff.tsx`/
 * `RenderedDiff.tsx` (reading the OTHER, patched cache) show on screen.
 */
export function optimisticFileDiffDecls(decls: DeclEntry[], patch: StatePatchBody, viewed: boolean): DeclEntry[] {
  return decls.map((d) => {
    if (patch.decl !== undefined) {
      // A per-declaration patch always sends `collapsed` alongside `viewed`
      // (see `FileDiffSection.tsx`'s `onToggleDeclViewed`) — `collapsed`
      // here is simply what was just sent, not server-propagated, so it's
      // `viewed` for exactly the one key this patch targets.
      return d.key === patch.decl
        ? {
            ...d,
            viewed,
            collapsed: viewed,
            changed_since_viewed: viewed ? false : d.changed_since_viewed,
            // Issue #113 — same optimistic guess as `optimisticDeclSummaries`.
            since_viewed: viewed ? false : d.since_viewed,
          }
        : d;
    }
    // A whole-file patch propagates `viewed`/`changed_since_viewed` to every
    // declaration, and pairs a CHANGED declaration's `collapsed` with
    // `viewed` (mirrors the server's own `set_file_state`). Unchanged
    // declarations keep their fold state — they ride the hunk gaps and
    // folding them would bury the file.
    return {
      ...d,
      viewed,
      collapsed: d.status !== 'unchanged' ? viewed : d.collapsed,
      changed_since_viewed: viewed ? false : d.changed_since_viewed,
      since_viewed: viewed ? false : d.since_viewed,
    };
  });
}

/**
 * `allDiffs`'s own copy of `path`'s `FileDiff`, run through `updateDiff` —
 * `undefined` (no cache yet) or `path` not found both pass through AS-IS
 * (same `AllDiffsResponse` reference), and `updateDiff` returning its own
 * input unchanged (same reference) short-circuits back to the ORIGINAL
 * `allDiffs` too, not just a shallow-equal copy — either way, a caller can
 * tell "nothing to write" from "genuinely patched" by reference equality
 * alone. Deliberately never reaches into `rows`/`rendered` itself, and never
 * touches any OTHER file's own entry: `lib/search.ts`'s per-file match
 * caches (`rawIndexCache`/`renderedIndexCache`) are keyed on a `rows`/
 * `RenderedRow[]` array's own object identity, so keeping every OTHER
 * field/file untouched is what lets every file this call ISN'T about keep
 * hitting those caches instead of re-scanning — and the `useSearch.ts`
 * `column` rebuild this cache write triggers (`allDiffs.data` itself gets a
 * new top-level identity regardless) stays cheap for the same reason.
 */
export function withPatchedAllDiffsFileDiff(
  allDiffs: AllDiffsResponse | undefined,
  path: string,
  updateDiff: (diff: FileDiff) => FileDiff,
): AllDiffsResponse | undefined {
  if (!allDiffs) return allDiffs;
  const idx = allDiffs.files.findIndex((f) => f.path === path);
  if (idx === -1) return allDiffs;
  const prevDiff = allDiffs.files[idx].diff;
  const nextDiff = updateDiff(prevDiff);
  if (nextDiff === prevDiff) return allDiffs;
  const nextFiles = [...allDiffs.files];
  nextFiles[idx] = { ...nextFiles[idx], diff: nextDiff };
  return { ...allDiffs, files: nextFiles };
}

/** Optimistically updates the cached `files` list (and, for a declaration
 * toggle, the matching `fileDiff`/`allDiffs` caches' `decls`) for a
 * viewed/collapsed toggle — file-level or declaration-level (`patch.decl`
 * set) — rolling both back on error. The real `FileStateResponse` (file +
 * every declaration's state) then supersedes this guess in `onSuccess`. */
/**
 * Per-session serialization of the state PUTs, and per-path "latest
 * mutation" bookkeeping — module-level so every `useSetFileState`
 * instance (the header checkbox, each declaration's, the keyboard
 * handler) shares one queue and one counter.
 *
 * Two quick toggles (tick the file, untick it) otherwise race: over
 * separate connections the server may apply the second before the
 * first and leave the file ticked, and even in order the FIRST reply
 * lands after the SECOND optimistic update and briefly re-ticks it.
 * So: the network calls run one at a time, in order (`chains`), while
 * each optimistic update still applies the instant it's clicked (a
 * TanStack `scope` would queue the optimistic step too — the untick
 * would then not show until the tick's round trip finished); and a
 * reply is only applied to the caches if it belongs to the LATEST
 * mutation issued for that path (`seq`) — earlier ones are simply
 * superseded, and the last one's reply (plus `onSettled`'s refetch)
 * settles the truth.
 */
const chains = new Map<number, Promise<unknown>>();
const seq = new Map<string, number>();

function serialized<T>(sessionId: number, run: () => Promise<T>): Promise<T> {
  const prev = chains.get(sessionId) ?? Promise.resolve();
  const next = prev.then(run, run);
  chains.set(sessionId, next.catch(() => undefined));
  return next;
}

export function useSetFileState(id: number) {
  const qc = useQueryClient();
  const mutation = useMutation(setFileStateMutationOptions(qc, id));
  const { readOnly, commit, snapshot = null } = useDiffSource();
  // docs/design.md §28: a commit has no Viewed state, so nothing is sent to
  // the server (a Develop worktree snapshot has none either, §69). A file-level fold (`collapsed` without a declaration) stays
  // usable — it is kept in the store and laid over the commit's file list by
  // `useFiles`; every other patch (Viewed, declaration state) is dropped.
  const foldKey = snapshot !== null ? snapshotFoldKey(id, snapshot) : commit;
  const mutate = useCallback(
    ({ path, patch }: SetFileStateArgs) => {
      if (foldKey !== null && patch.collapsed !== undefined && patch.decl === undefined) {
        useAppStore.getState().setCommitCollapsed(foldKey, path, patch.collapsed);
      }
    },
    [foldKey],
  );
  return useMemo(() => (readOnly ? { ...mutation, mutate } : mutation), [readOnly, mutation, mutate]);
}

/** The head each `viewed: true` mutation decided at its click
 * (`setFileStateMutationOptions`'s `onMutate`), picked up by its `mutationFn`.
 * Keyed by the variables object, which TanStack passes to both. */
const viewedHeads = new WeakMap<SetFileStateArgs, string | undefined>();

/** `query`'s data only when it is still what the user sees: fresh, or
 * active (an enabled observer — which, while a refetch runs, still shows the
 * old content). Anything else (invalidated by a head change and not
 * refetched, e.g. a folded file's `enabled: false` observer or none at all)
 * is kept by the cache with a stale head, and must not be taken for what was
 * viewed. */
function currentCacheData<T>(qc: QueryClient, queryKey: readonly unknown[]): T | undefined {
  const q = qc.getQueryCache().find({ queryKey, exact: true });
  if (!q || (q.state.isInvalidated && !q.isActive())) return undefined;
  return q.state.data as T | undefined;
}

/** Writes the declared file state into a diff cache (`fileDiff` /
 * `fileDiffForce` / `allDiffs`) without clearing a head change's invalidation:
 * `setQueryData` drops the mark, and the data written is still the old head's
 * rows, so the mark is put back (`Query#invalidate` starts no refetch).
 * Known limit: a manual `setQueryData` records `isInvalidated: false` as the
 * state to revert to and a later `invalidate()` does not update it, so if a
 * refetch running at write time is cancelled with a revert (`useAllDiffs`'s
 * `signal`, when its observers all detach), the mark is lost.
 * docs/design.md §6 "見ていた head との照合", Issue #731. */
function setDiffCacheData<T>(qc: QueryClient, queryKey: readonly unknown[], data: T): void {
  const q = qc.getQueryCache().find({ queryKey, exact: true });
  const wasInvalidated = q?.state.isInvalidated === true;
  qc.setQueryData<T>(queryKey, data);
  if (wasInvalidated) q?.invalidate();
}

/** The head the Comments / Questions tab choices belong to: their keys hold line numbers, so a choice made
 * after the head moved (`reconcileHead` has already cleared the store's) would key a stale line. Taken when a
 * request is sent (`onMutate`) and again when it succeeds. */
function tabsHead(qc: QueryClient, id: number): string | undefined {
  return qc.getQueryData<SessionInfo>(keys.session(id))?.head_sha;
}

/** docs/design.md §6 "見ていた head との照合": the head of the diff the user is
 * looking at for `path` (the file's diff, else the search's), else the
 * session's. */
function viewedHeadFor(qc: QueryClient, id: number, path: string): string | undefined {
  return (
    currentCacheData<FileDiff>(qc, keys.fileDiff(id, path))?.head_sha ??
    currentCacheData<FileDiff>(qc, keys.fileDiffForce(id, path))?.head_sha ??
    currentCacheData<AllDiffsResponse>(qc, keys.allDiffs(id))?.files.find((f) => f.path === path)?.diff.head_sha ??
    qc.getQueryData<SessionInfo>(keys.session(id))?.head_sha ??
    undefined
  );
}

/** `useSetFileState`'s own options, split out (like
 * `deleteSessionMutationOptions`) so a test can drive the real mutation
 * through a `MutationObserver` without mounting React. `mutationKey` is
 * what `resetFoldsForLayoutSwitch` finds a path's in-flight mutation by. */
export function setFileStateMutationOptions(qc: QueryClient, id: number) {
  // Issue #52: rewrites the forced diff cache entry of `path`, only when there is one.
  const applyToForceDiff = (path: string, fn: (diff: FileDiff) => FileDiff | undefined) => {
    const current = qc.getQueryData<FileDiff>(keys.fileDiffForce(id, path));
    const next = current && fn(current);
    if (next && next !== current) setDiffCacheData(qc, keys.fileDiffForce(id, path), next);
  };
  return mutationOptions({
    mutationKey: keys.setFileState(id),
    mutationFn: (args: SetFileStateArgs) => {
      const { path, patch } = args;
      // Decided in `onMutate`'s synchronous part (about the click); a call
      // that bypassed it decides here.
      const viewedHead = viewedHeads.has(args) ? viewedHeads.get(args) : viewedHeadFor(qc, id, path);
      const body: StatePatchBody = patch.viewed === true && viewedHead ? { ...patch, head_sha: viewedHead } : patch;
      return serialized(id, () =>
        apiPut<FileStateResponse>(`/api/sessions/${id}/state/${encodePathSegments(path)}`, body),
      );
    },
    onMutate: async (args: SetFileStateArgs) => {
      const { path, patch } = args;
      const seqKey = `${id}\u0000${path}`;
      const mySeq = (seq.get(seqKey) ?? 0) + 1;
      seq.set(seqKey, mySeq);
      // Issue #505: the head the user is looking at, fixed before the first
      // `await` below (a refetch landing during `cancelQueries` must not
      // change it) and used by `mutationFn` when it sends the PUT.
      if (patch.viewed === true) viewedHeads.set(args, viewedHeadFor(qc, id, path));
      // Review m7 (docs/design.md §6 "トグル"): a `viewed: true` patch drops
      // the `from base` override for the unit(s) it targets — `patch.decl`
      // given removes just that one; a whole-file patch (`patch.decl`
      // `undefined`) views every changed declaration in it at once, so
      // every one of the path's own overrides goes with it. Otherwise a
      // stale override would resurface already `from base` the next time this
      // same key becomes `since_viewed` again after some future push.
      if (patch.viewed === true) {
        useAppStore.getState().clearSinceViewedVsBase(path, patch.decl);
      }
      // Snapshot and write the optimistic state SYNCHRONOUSLY, before any
      // `await`: React re-renders a controlled checkbox right after its
      // click, and if the cache hasn't changed yet by then the box snaps
      // back to unchecked — so a second click a moment later reads "still
      // unchecked" and sends `viewed: true` again instead of `false`.
      // In-flight refetches are cancelled afterwards (they can't have
      // landed in between — nothing yields until the `await` below).
      const previousFiles = qc.getQueryData<FileEntry[]>(keys.files(id));
      const previousDiff = qc.getQueryData<FileDiff>(keys.fileDiff(id, path));
      // Issue #52: the forced read of a too-large file, if one is cached, gets
      // the same patch (a section showing it must follow a Viewed toggle too).
      const previousForceDiff = qc.getQueryData<FileDiff>(keys.fileDiffForce(id, path));
      // m2 review fix (2026-09-26): `keys.allDiffs(id)` — search's own diff
      // snapshot — gets the SAME optimistic decl patch as `previousDiff`
      // right below, so `lib/useSearch.ts` never judges a declaration's own
      // `collapsed`/`viewed`/`changed_since_viewed` against stale data for
      // however long it takes the next push to invalidate this cache.
      // `previousAllDiffs` itself is only needed HERE, to build the patched
      // response below — `onError`'s own rollback (b2 review fix,
      // 2026-09-26) keeps just this ONE file's pre-mutation `FileDiff`
      // (`previousAllDiffsFileDiff`) rather than the whole snapshot, so a
      // push that replaced some OTHER file's entry in between never gets
      // reverted by mistake.
      const previousAllDiffs = qc.getQueryData<AllDiffsResponse>(keys.allDiffs(id));
      const previousAllDiffsFileDiff = previousAllDiffs?.files.find((f) => f.path === path)?.diff;

      if (previousFiles) {
        qc.setQueryData<FileEntry[]>(
          keys.files(id),
          previousFiles.map((f) => {
            if (f.path !== path) return f;
            const decls = optimisticDeclSummaries(f.decls, patch);
            const viewed = optimisticFileViewed(f, patch);
            return {
              ...f,
              viewed,
              // `collapsed` never propagates across a decl/file boundary on
              // the server (docs/design.md §6: "collapsed は伝播しない"), so a
              // per-declaration patch leaves it alone — EXCEPT when that
              // patch is the one that flips the file's own derived
              // `viewed`: then the file folds/unfolds exactly as its own
              // checkbox would have (the same viewed⇔collapsed pairing
              // `FileDiffSection`'s checkbox sends), and `onSuccess` below
              // persists that with a follow-up whole-file patch.
              collapsed:
                patch.decl === undefined
                  ? (patch.collapsed ?? f.collapsed)
                  : viewed !== f.viewed
                    ? viewed
                    : f.collapsed,
              // Issue #305: any Viewed write (file or declaration) ends
              // `auto`; a `collapsed`-only patch keeps it.
              auto_viewed: patch.viewed !== undefined ? false : f.auto_viewed,
              // Issue #1510: marking the whole file Viewed (or un-Viewed) ends its file-level since-viewed diff
              // (the pill and the heading go at once); the response's `since_viewed` replaces this guess.
              since_viewed: patch.decl === undefined && patch.viewed !== undefined ? false : f.since_viewed,
              changed_since_viewed:
                patch.decl === undefined
                  ? patch.viewed === true
                    ? false
                    : f.changed_since_viewed
                  : optimisticFileChangedSinceViewed(decls, f.changed_since_viewed),
              decls,
            };
          }),
        );
      }

      // Issue #740 (docs/design.md §6 "見ていた head との照合"): what each diff
      // cache holds right after this mutation's optimistic write, READ BACK
      // from the cache — `setQueryData` stores a structurally shared copy, not
      // the object passed in, so the passed object never `===`s the cache's
      // data. `onError` rolls a cache back only while it still holds exactly
      // this reference; otherwise a push's refetch has replaced it since (the
      // snapshot is the old head's rows). Left `undefined` for a cache this
      // mutation did not write (`collapsed`-only patch, no decls).
      let writtenDiff: FileDiff | undefined;
      let writtenForceDiff: FileDiff | undefined;
      let writtenAllDiffsFileDiff: FileDiff | undefined;
      if (previousDiff?.decls && patch.viewed !== undefined) {
        const viewed = patch.viewed;
        setDiffCacheData<FileDiff>(qc, keys.fileDiff(id, path), {
          ...previousDiff,
          decls: optimisticFileDiffDecls(previousDiff.decls, patch, viewed),
        });
        writtenDiff = qc.getQueryData<FileDiff>(keys.fileDiff(id, path));
        // m2 review fix: same optimistic decls patch, applied to `allDiffs`'s
        // own copy of this file's `diff` — see `previousAllDiffs`'s own doc
        // above. `rows`/`rendered` stay untouched (`withPatchedAllDiffsFileDiff`'s
        // own doc), so this doesn't cost the per-file search caches anything.
        const nextAllDiffs = withPatchedAllDiffsFileDiff(previousAllDiffs, path, (diff) =>
          diff.decls ? { ...diff, decls: optimisticFileDiffDecls(diff.decls, patch, viewed) } : diff,
        );
        if (nextAllDiffs && nextAllDiffs !== previousAllDiffs) {
          setDiffCacheData(qc, keys.allDiffs(id), nextAllDiffs);
          writtenAllDiffsFileDiff = qc
            .getQueryData<AllDiffsResponse>(keys.allDiffs(id))
            ?.files.find((f) => f.path === path)?.diff;
        }
      }

      if (previousForceDiff?.decls && patch.viewed !== undefined) {
        setDiffCacheData<FileDiff>(qc, keys.fileDiffForce(id, path), {
          ...previousForceDiff,
          decls: optimisticFileDiffDecls(previousForceDiff.decls, patch, patch.viewed),
        });
        writtenForceDiff = qc.getQueryData<FileDiff>(keys.fileDiffForce(id, path));
      }

      // Only the file LIST is cancelled: it's refetched on every settle
      // (`onSettled`), so an in-flight one could land on top of the
      // optimistic state with pre-patch values. The file's DIFF query
      // must NOT be cancelled — it's `staleTime: Infinity`, only ever
      // refetched on a head update, and cancelling its INITIAL fetch
      // (toggling a file whose diff is still loading — right after a tree
      // click, say) left that query empty for good: the section unfolded
      // to nothing and looked as if it had never expanded at all.
      await qc.cancelQueries({ queryKey: keys.files(id) });
      return {
        previousFiles,
        previousDiff,
        previousForceDiff,
        previousAllDiffsFileDiff,
        writtenDiff,
        writtenForceDiff,
        writtenAllDiffsFileDiff,
        seq: mySeq,
      };
    },
    onError: (err, { path }, context) => {
      // Issue #505: the head moved under a Viewed mark. The optimistic value
      // is not rolled back to the snapshot (that is the OLD head's data and
      // would overwrite what the refetch brings), and no toast: the new
      // head's files / diffs are read again and show the real state.
      if (err instanceof ApiError && err.status === 409 && err.code === 'head_moved') {
        void qc.invalidateQueries({ queryKey: keys.session(id), exact: true });
        // A later operation on this path is still queued: skip the rest so
        // the view does not flicker through an in-between state (the latest
        // one's `onSettled` refetches files; its own PUT decides the diff).
        if (context && seq.get(`${id}\u0000${path}`) !== context.seq) return;
        void qc.invalidateQueries({ queryKey: keys.files(id) });
        void qc.invalidateQueries({ queryKey: keys.fileDiff(id, path) });
        void qc.invalidateQueries({ queryKey: keys.allDiffs(id) });
        return;
      }
      // A superseded mutation's failure is not this path's current state
      // either way; only the latest one rolls back.
      if (context && seq.get(`${id}\u0000${path}`) !== context.seq) return;
      if (context?.previousFiles) {
        qc.setQueryData(keys.files(id), context.previousFiles);
      }
      // Issue #740: each diff cache is rolled back only while it still holds
      // the value this mutation's optimistic write left there (`===`). A
      // push's refetch landing during the PUT replaced it with the new head's
      // rows, and the snapshot is the old head's, so restoring it would
      // overwrite them (and, the cache being valid, nothing would refetch).
      // A cache this mutation did not write has no `written*` and stays.
      if (context?.previousDiff && context.writtenDiff) {
        if (qc.getQueryData<FileDiff>(keys.fileDiff(id, path)) === context.writtenDiff) {
          setDiffCacheData(qc, keys.fileDiff(id, path), context.previousDiff);
        }
      }
      if (context?.previousForceDiff && context.writtenForceDiff) {
        if (qc.getQueryData<FileDiff>(keys.fileDiffForce(id, path)) === context.writtenForceDiff) {
          setDiffCacheData(qc, keys.fileDiffForce(id, path), context.previousForceDiff);
        }
      }
      // Only THIS file's entry (its whole `FileDiff`) within `keys.allDiffs(id)`
      // is rolled back (`withPatchedAllDiffsFileDiff`), never the whole snapshot: restoring
      // the entire pre-mutation `AllDiffsResponse` would also discard any
      // other file's data a push refetched in the meantime.
      // `writtenAllDiffsFileDiff` is this file's `diff` as read back from the
      // cache after the optimistic write; if the current one is not the same
      // reference, a fresher push already superseded it.
      if (context?.writtenAllDiffsFileDiff && context.previousAllDiffsFileDiff) {
        const currentAllDiffs = qc.getQueryData<AllDiffsResponse>(keys.allDiffs(id));
        const currentFileDiff = currentAllDiffs?.files.find((f) => f.path === path)?.diff;
        if (currentAllDiffs && currentFileDiff === context.writtenAllDiffsFileDiff) {
          const rolledBack = withPatchedAllDiffsFileDiff(currentAllDiffs, path, () => context.previousAllDiffsFileDiff!);
          if (rolledBack !== currentAllDiffs) setDiffCacheData(qc, keys.allDiffs(id), rolledBack);
        }
      }
    },
    onSuccess: async (data, { path, patch }, context) => {
      // Superseded by a later mutation for this path (see `seq` above):
      // its reply is what counts, not this one.
      if (context && seq.get(`${id}\u0000${path}`) !== context.seq) return;

      // A declaration toggle that flipped the file's derived `viewed` also
      // folds/unfolds the file, mirroring what the file's own checkbox does
      // (see `onMutate`'s `collapsed` note). The server keeps `collapsed`
      // independent, so this needs a second, whole-file `{ collapsed }`
      // PUT below — its response is applied as-is, through the plain
      // `applyFileStateResponse` (the primary response above goes through
      // `applyPrimaryFileStateResponse`'s anticipating variant instead — see
      // its own doc), NOT (as an earlier version of this comment claimed)
      // routed back through this same `onSuccess` handler; a mutation's own
      // `onSuccess` only ever runs for its own `mutate` call.
      //
      // The primary response is applied to both caches right away, via
      // `applyPrimaryFileStateResponse` — see its own doc for why that
      // decision (not just the two apply functions it picks between) is its
      // own pure, testable function (GitHub Issue #100).
      const primary = applyPrimaryFileStateResponse(
        qc.getQueryData<FileEntry[]>(keys.files(id)),
        qc.getQueryData<FileDiff>(keys.fileDiff(id, path)),
        path,
        data,
        context?.previousFiles,
        patch,
      );
      qc.setQueryData(keys.files(id), primary.files);
      setDiffCacheData(qc, keys.fileDiff(id, path), primary.diff);
      applyToForceDiff(path, (diff) => applyDeclStatesToFileDiff(diff, data.decls));
      // m2 review fix: the primary response is REAL, authoritative decl
      // state — the same `applyDeclStatesToFileDiff` `applyFileStateResponse`
      // itself uses for `primary.diff` above, applied here to `allDiffs`'s
      // own copy too. Guarded by reference equality (not just calling
      // `setQueryData` unconditionally) — `withPatchedAllDiffsFileDiff`
      // returns the SAME `AllDiffsResponse` when there's nothing to patch,
      // and `setQueryData` bumps the query's own `dataUpdatedAt` (and so
      // notifies subscribers) regardless of whether the value it's given
      // actually differs.
      {
        const currentAllDiffs = qc.getQueryData<AllDiffsResponse>(keys.allDiffs(id));
        const nextAllDiffs = withPatchedAllDiffsFileDiff(currentAllDiffs, path, (diff) => applyDeclStatesToFileDiff(diff, data.decls) ?? diff);
        if (nextAllDiffs !== currentAllDiffs) setDiffCacheData(qc, keys.allDiffs(id), nextAllDiffs);
      }

      // AWAITED, not fired-and-forgotten: `onSettled` below invalidates
      // `files` right after this handler returns, and an un-awaited PUT here
      // could still be in flight when that refetch lands, which could then
      // overwrite this fold/unfold with the pre-fold server state, only for
      // the PUT's own (now pointless) response to clobber it again a moment
      // later.
      if (primary.fileFlipped) {
        // Issue #1689: a `files` read from between the two PUTs still says
        // "viewed, not folded" and would undo the anticipated `collapsed`;
        // `onSettled` reads it again. After the `setQueryData` above, so the
        // revert target is that value. Not awaited: the cancel and revert are
        // synchronous, and a later operation must not slip in before the PUT.
        void qc.cancelQueries({ queryKey: keys.files(id) });
        try {
          const data2 = await apiPut<FileStateResponse>(
            `/api/sessions/${id}/state/${encodePathSegments(path)}`,
            { collapsed: data.viewed },
          );
          const second = applyFileStateResponse(
            qc.getQueryData<FileEntry[]>(keys.files(id)),
            qc.getQueryData<FileDiff>(keys.fileDiff(id, path)),
            path,
            data2,
          );
          qc.setQueryData(keys.files(id), second.files);
          setDiffCacheData(qc, keys.fileDiff(id, path), second.diff);
          applyToForceDiff(path, (diff) => applyDeclStatesToFileDiff(diff, data2.decls));
          // m2 review fix: same as the primary response above — this second
          // PUT's own declStates are just as authoritative.
          const currentAllDiffs2 = qc.getQueryData<AllDiffsResponse>(keys.allDiffs(id));
          const nextAllDiffs2 = withPatchedAllDiffsFileDiff(currentAllDiffs2, path, (diff) => applyDeclStatesToFileDiff(diff, data2.decls) ?? diff);
          if (nextAllDiffs2 !== currentAllDiffs2) setDiffCacheData(qc, keys.allDiffs(id), nextAllDiffs2);
        } catch {
          // Cosmetic: the fold didn't persist. Nothing to roll back — the
          // cache above already reflects the intent, and a refetch will
          // simply show the server's own value.
        }
      }
    },
    onSettled: (_data, _err, { path, patch }, context) => {
      // A superseded mutation must not refetch either: its refetch would
      // land while the later mutation's PUT is still queued behind it
      // (see `serialized`), snapshotting the server's in-between state —
      // untick, re-tick fast, and the box blinked off again for a moment.
      // The latest mutation's own settle does the refetch.
      // docs/design.md §72: a call's mark shows ANOTHER file's declaration's Viewed. Before the early
      // returns (a superseded mutation or a fold batch must not leave the marks stale).
      if (patch.viewed !== undefined) {
        void invalidateCallMarks(qc, id);
        resetLspPickerAnswers(qc, id); // the picker's marks (§10) read Viewed from these answers
      }
      if (context && seq.get(`${id}\u0000${path}`) !== context.seq) return;
      // Issue #229: while a layout switch's fold batch still has PUTs to
      // send, a refetch here would come back without them and unfold/fold
      // those files back for a moment — the batch refetches once itself
      // when it's done (`resetFoldsForLayoutSwitch`).
      if ((layoutFoldBatches.get(id)?.pending.size ?? 0) > 0) return;
      void qc.invalidateQueries({ queryKey: keys.files(id) });
    },
  });
}

/**
 * Issue #229 (docs/design.md §2 "Unified 表示" "切り替えたら表示の状態は
 * 初期状態に戻す"): a Split ⇄ Unified switch's own path for the file folds —
 * `collapsed: layoutFoldTarget` (Viewed, or generated) for every file of this session whose fold differs,
 * computed here from the cached file list (`foldResetsOnLayoutSwitch`),
 * possibly many at once (a PR whose Viewed came from GitHub). NOT
 * `useSetFileState` per file: each of those refetches `files` on settle,
 * and that GET comes back without the PUTs still queued behind it, so
 * later files flicker back and forth. Instead:
 *
 *  - one optimistic write of the whole list (`applyFolds`), up front;
 *  - the PUTs one at a time as ONE job on the same per-session `serialized`
 *    chain `useSetFileState` uses (the server takes them one by one anyway,
 *    each reading blobs, so sending them in parallel wouldn't be faster).
 *    Being one job, a `v`/▾ pressed meanwhile queues its PUT AFTER the whole
 *    batch, and the server applies it last;
 *  - a path with a `useSetFileState` mutation still running (found by its
 *    `mutationKey` + `variables.path` among the cache's `pending`
 *    mutations — a TanStack mutation stays `pending` through its own
 *    `onSuccess`/`onSettled`, so this covers the follow-up fold PUT and the
 *    rollback too) is left out entirely: that mutation's reply, decl
 *    patch, follow-up PUT and rollback all stay its own. For every other
 *    path, `seq` is bumped, and a path whose `seq` moves on again before its
 *    turn (the reader toggled it since) is skipped — that later mutation
 *    carries the reader's intent — and never rolled back by the batch;
 *  - no refetch while the batch has PUTs left to send: `useSetFileState`'s
 *    own `onSettled` holds off while `pending` isn't empty, and after every
 *    PUT the batch writes the still-pending targets over the cache again,
 *    so a refetch from anywhere else (an SSE `head_updated`) can't leave
 *    unsent files flipped back. One `files` invalidate at the end, queued on
 *    the chain so it also waits for any `v`/▾ PUT queued during the batch;
 *  - right before each PUT (and on every cache rewrite) the target is
 *    re-checked against the file's CURRENT target (`layoutFoldTarget`: Viewed or generated; `pendingFoldTarget`):
 *    a refetch may have changed it, and a target equal to the pre-switch
 *    fold needs no PUT at all;
 *  - a 404 for one path (`FileNotInDiff` — the file left the diff) skips
 *    just that path; a 404 for the session or its repo (deleted) stops
 *    quietly (`layoutFoldPutFailure`);
 *    any other failure stops, puts the cache back to the pre-switch fold
 *    for every path not yet sent (and still the batch's own), one toast;
 *  - a second switch before this one finishes starts a new generation: the
 *    old job stops at its next path, and the new one carries on with
 *    everything still unsent (`pending` is shared per session; an entry
 *    carried over keeps the fold from before the FIRST switch as its
 *    rollback target);
 *  - the job is closed with `finally`: an unexpected exception drops
 *    `pending` and refetches, so `useSetFileState`'s refetch is never held
 *    off for good.
 */
interface PendingFold {
  collapsed: boolean;
  /** The fold before the switch — for the rollback on failure. */
  previous: boolean;
  /** `seq` for this path as the batch registered it. */
  seq: number;
}
const layoutFoldBatches = new Map<number, { gen: number; pending: Map<string, PendingFold> }>();

/** How the batch treats one failed PUT — see `resetFoldsForLayoutSwitch`.
 * Goes by the 404's `code` (docs/design.md §44): `file_not_in_diff` (the file
 * left the diff) skips just that path; `session_not_found` / `repo_not_found`
 * (`NotFound("session" | "repo", id)`) mean the session is gone; every other
 * 404 (`PathNotFound`, `BlobNotFound`, no such route) and every other error is
 * a real failure. */
export function layoutFoldPutFailure(err: unknown): 'skipPath' | 'sessionGone' | 'fail' {
  if (err instanceof ApiError && err.status === 404) {
    if (err.code === 'file_not_in_diff') return 'skipPath';
    if (err.code === 'session_not_found' || err.code === 'repo_not_found') return 'sessionGone';
  }
  return 'fail';
}

/** Whether `path` has a `useSetFileState` mutation still running. */
function hasRunningFileStateMutation(qc: QueryClient, id: number, path: string): boolean {
  return (
    qc.isMutating({
      mutationKey: keys.setFileState(id),
      predicate: (m) => (m.state.variables as SetFileStateArgs | undefined)?.path === path,
    }) > 0
  );
}

export function resetFoldsForLayoutSwitch(qc: QueryClient, id: number): void {
  const batch = layoutFoldBatches.get(id) ?? { gen: 0, pending: new Map<string, PendingFold>() };
  layoutFoldBatches.set(id, batch);
  batch.gen += 1;
  const gen = batch.gen;

  const files = qc.getQueryData<FileEntry[]>(keys.files(id));
  const resets = foldResetsOnLayoutSwitch(files ?? []).filter((r) => !hasRunningFileStateMutation(qc, id, r.path));
  if (resets.length === 0 && batch.pending.size === 0) return;

  const previousByPath = new Map(files?.map((f) => [f.path, f.collapsed]));
  for (const reset of resets) {
    const seqKey = `${id}\u0000${reset.path}`;
    const mySeq = (seq.get(seqKey) ?? 0) + 1;
    seq.set(seqKey, mySeq);
    const carried = batch.pending.get(reset.path);
    batch.pending.set(reset.path, {
      collapsed: reset.collapsed,
      previous: carried?.previous ?? previousByPath.get(reset.path) ?? !reset.collapsed,
      seq: mySeq,
    });
  }

  const isOurs = (path: string, fold: PendingFold) => seq.get(`${id}\u0000${path}`) === fold.seq;
  const currentTarget = (path: string) => {
    const entry = qc.getQueryData<FileEntry[]>(keys.files(id))?.find((f) => f.path === path);
    return entry && layoutFoldTarget(entry);
  };
  // Writes every still-pending target (the batch's own, re-checked against
  // the current target — `pendingFoldTarget`) over the cache — up front,
  // and again after each PUT (see the doc above).
  const writePending = () => {
    const current = qc.getQueryData<FileEntry[]>(keys.files(id));
    if (!current) return;
    const targetByPath = new Map(current.map((f) => [f.path, layoutFoldTarget(f)]));
    const targets = new Map<string, boolean>();
    for (const [path, fold] of batch.pending) {
      if (isOurs(path, fold)) targets.set(path, pendingFoldTarget(targetByPath.get(path), fold.collapsed, fold.previous).collapsed);
    }
    const next = applyFolds(current, targets);
    if (next !== current) qc.setQueryData(keys.files(id), next);
  };
  writePending();
  void qc.cancelQueries({ queryKey: keys.files(id) });

  const refetchFiles = () =>
    // Queued behind whatever `v`/▾ PUT arrived during the batch — not
    // awaited, so the chain doesn't also wait on the GET itself.
    void serialized(id, async () => {
      void qc.invalidateQueries({ queryKey: keys.files(id) });
    });

  const run = async () => {
    if (batch.gen !== gen) return;
    for (const [path, fold] of [...batch.pending]) {
      if (batch.gen !== gen) return;
      if (isOurs(path, fold)) {
        const target = pendingFoldTarget(currentTarget(path), fold.collapsed, fold.previous);
        fold.collapsed = target.collapsed;
        try {
          if (target.send) {
            await apiPut<FileStateResponse>(`/api/sessions/${id}/state/${encodePathSegments(path)}`, {
              collapsed: target.collapsed,
            });
          }
        } catch (err) {
          if (batch.gen !== gen) return;
          const failure = layoutFoldPutFailure(err);
          if (failure === 'sessionGone') {
            batch.pending.clear();
            return;
          }
          if (failure === 'fail') {
            const rollback = new Map<string, boolean>();
            for (const [p, f] of batch.pending) {
              if (isOurs(p, f)) rollback.set(p, f.previous);
            }
            batch.pending.clear();
            const current = qc.getQueryData<FileEntry[]>(keys.files(id));
            if (current) {
              const restored = applyFolds(current, rollback);
              if (restored !== current) qc.setQueryData(keys.files(id), restored);
            }
            useAppStore.getState().pushToast(currentT()('diff.file.foldFailed', { message: err instanceof Error ? err.message : String(err) }), 'danger');
            break;
          }
          // 'skipPath': this file left the diff — nothing to fold; go on.
        }
      }
      if (batch.pending.get(path) === fold) batch.pending.delete(path);
      if (batch.gen === gen) writePending();
    }
    refetchFiles();
  };

  void serialized(id, async () => {
    // Closed with `finally`: if this generation's job ends on an exception
    // nothing above expected, `pending` would stay non-empty and
    // `useSetFileState`'s own refetch would stay held off for good — so
    // drop it and refetch once instead.
    let completed = false;
    try {
      await run();
      completed = true;
    } finally {
      if (!completed && batch.gen === gen) {
        batch.pending.clear();
        refetchFiles();
      }
    }
  });
}

/** {@link resetFoldsForLayoutSwitch}, bound to this session and the app's
 * `QueryClient`. */
export function useResetFoldsForLayoutSwitch(id: number): () => void {
  const qc = useQueryClient();
  // A commit's folds are local (docs/design.md §28): nothing to PUT while it
  // shows. A layout switch made there is remembered and sent once, when the
  // session's own diff is back, so Changes' folds follow the layout too. It
  // belongs to the session it was made on: another session opened meanwhile
  // (same instance, new `id`) drops it instead of folding that session.
  const readOnly = useDiffSource().readOnly;
  const pendingRef = useRef<number | null>(null);
  useEffect(() => {
    if (readOnly || pendingRef.current === null) return;
    const pendingId = pendingRef.current;
    pendingRef.current = null;
    if (pendingId === id) resetFoldsForLayoutSwitch(qc, id);
  }, [readOnly, qc, id]);
  return useCallback(() => {
    if (readOnly) pendingRef.current = id;
    else resetFoldsForLayoutSwitch(qc, id);
  }, [qc, id, readOnly]);
}

/** Invalidates a session's own info, its file list, and every cached file
 * diff for it. A head change no longer goes through here (`useHeadReconcile`
 * drops everything but the info, docs/design.md §3 "head の照合"); the
 * caller left is `invalidateAfterPromotion` (a manual Switch and `reconcilePromotion`), where the
 * session's `kind` changes so everything must go (rare, so the double fetch with the reconcile is
 * accepted). A single call
 * suffices: `files(id)` and
 * `fileDiff(id, path)` are both under the `keys.session(id)` prefix, and
 * `invalidateQueries` matches by prefix (`keys.allDiffs(id)` too — search's
 * own snapshot). This ALSO drops `keys.threads(id)` (same prefix) — correct
 * here, the same "own refresh" case `keys.threads`'s own doc says threads
 * SHOULD be re-read on.
 *
 * Deliberately does NOT also clear `store.ts`'s own `gapExpanded`/
 * `renderedExpandedRows`/`renderedOpenPopover` here — an earlier, n1 review
 * fix version did, for EVERY path, unconditionally (wiping an UNCHANGED
 * file's expanded gaps/runs/popover for no reason); a b3 review fix
 * (2026-09-26, #131) after that instead tried to clear only the paths whose
 * `rows` had actually changed, compared across two `/diffs` snapshots in
 * `lib/useSearch.ts` — but that snapshot comparison turned out to have its
 * own races (a change while unmounted, a stale mount-time baseline, no prior
 * snapshot yet, a range the user re-opened on already-new rows). The b3
 * REWORK (2026-09-26 review) replaces clearing entirely with VERSION
 * TAGGING: `store.ts`'s own `gapExpanded` doc has the full reasoning. This
 * function still has no reason to touch those three maps at all — a stale
 * entry is simply never read back as live once its version no longer
 * matches, whether or not this particular invalidate ever refetches
 * anything. */
export async function invalidateSession(qc: QueryClient, id: number) {
  await qc.invalidateQueries({ queryKey: keys.session(id) });
}

/** The `(head_sha, merge_base_sha)` last seen for each session id (docs/design.md
 * §3 "head の照合"). Module-level, not in the query cache: the cached
 * `SessionInfo` is gc'd once nothing observes it, and a head that moved while
 * another session was on screen must still be noticed on return. */
const seenHeads = new Map<number, string>();

/** The head or base move the Develop changes' reconcile saw first for the session Review has
 * selected, held for Review's next reconcile of that session (docs/design.md §3「head の照合」, Issue
 * #1609). {@link seenHeads} is one value per session, so the Develop changes showing the same session
 * record the move Review would have seen; they do not toast (§69), so it is announced once when
 * Review reconciles that session again ({@link takeHeldReviewMove}). Module-level for the same reason
 * as {@link seenHeads}. */
const heldReviewMoves = new Map<number, HeadMove>();

/** The sessions Review's own reconcile has seen on this page (docs/design.md §3「head の照合」): Review
 * has a previous head for them. A session Review never reconciled (a reload that starts in Develop) has
 * no head Review saw, so a move of it is not held: Review's first drawing of it is not news. */
const reviewReconciled = new Set<number>();

/** Holds `move` (a head move wins over a base move) for Review's next reconcile of `id`. Only for the
 * session Review's view belongs to (`reviewViewSessionId`, §89「Develop モードの間の Review の選択」: usually the selection,
 * also while Develop is on screen) and that Review has reconciled before: a move of another session, or of one Review has not
 * seen yet, must not be announced when it is first opened later. */
function holdMoveForReview(id: number, move: HeadMove): void {
  if (reviewViewSessionId(useAppStore.getState()) !== id || !reviewReconciled.has(id)) return;
  heldReviewMoves.set(id, heldReviewMoves.get(id) === 'head' ? 'head' : move);
}

/** Takes (and forgets) the move held for Review for session `id`, if any. */
function takeHeldReviewMove(id: number): HeadMove | undefined {
  const held = heldReviewMoves.get(id);
  heldReviewMoves.delete(id);
  return held;
}

/** Whether the setup script was running (`setup.status === 'running'`) in the session info last
 * seen for each session id (docs/design.md §39「言語サーバーとの順序」, Issue #779). Module-level for
 * the same reason as {@link seenHeads}. */
const seenSetupRunning = new Map<number, boolean>();

/** The PR number (`null` for a branch session) of the session info last seen for each session id
 * (docs/design.md §1「ブランチセッションの PR への昇格」の「自動の昇格の知らせ方（web）」). Module-level
 * for the same reason as {@link seenHeads}. */
const seenPrNumber = new Map<number, number | null>();

/** Sessions whose manual Switch is in flight: the kind change it causes is announced by the Switch's
 * own UI, so {@link reconcilePromotion} does not toast it (and keeps the PR number it held back). */
const manualPromotions = new Map<number, number | null>();

/** @internal Test-only: forgets every last-seen head, setup state and kind. */
export function resetSeenSessionInfoForTest(): void {
  seenHeads.clear();
  heldReviewMoves.clear();
  reviewReconciled.clear();
  seenSetupRunning.clear();
  seenPrNumber.clear();
  manualPromotions.clear();
}

/** What a branch session becoming a PR session makes stale: everything under the session, the
 * sidebar's list, and the PR picker (promoting is the same as that PR getting a session, as in
 * `createSessionMutationOptions`/`onSessionDeleted`). `sessionUpdatedScope` doesn't see a kind
 * change, so this is separate from the `session_updated` handling. */
export async function invalidateAfterPromotion(qc: QueryClient, id: number): Promise<void> {
  await Promise.all([
    invalidateSession(qc, id),
    qc.invalidateQueries({ queryKey: keys.sessions() }),
    qc.invalidateQueries({ queryKey: ['pullRequestPicker'] }),
    qc.invalidateQueries({ queryKey: ['pullRequestSearch'] }), // Issue #432
    // Its review-request row gets a `session_id` (Issue #497, §34).
    qc.invalidateQueries({ queryKey: keys.reviewRequests() }),
  ]);
}

/** Marks a manual Switch (`PrPromoteNotice`) of the session: the kind change it brings is not toasted.
 * The mark is not lifted when {@link reconcilePromotion} sees the PR: it REPLACES the mark's value
 * with the PR number it held back (the observers are told a tick after the refetch, so lifting the
 * mark after `await`ing the refetch could come first). The mark is forgotten when the session is
 * deleted. Returns the function for the failure path only: it lifts the mark and, if the auto
 * promotion got in before the Switch (a 409) and was held back meanwhile, toasts that one now. */
export function markManualPromotion(id: number): () => void {
  manualPromotions.set(id, null);
  return () => {
    const held = manualPromotions.get(id);
    manualPromotions.delete(id);
    if (held != null) announcePromotion(held);
  };
}

function announcePromotion(n: number): void {
  useAppStore.getState().pushToast(currentT()('diff.prPromote.autoSwitched', { n }));
}

/** Compares the kind of `info` with the one last seen and records it. A branch session that is now a
 * PR session was promoted by the server on its own (Issue #1168): reads everything stale again
 * ({@link invalidateAfterPromotion}) and toasts, unless a manual Switch is marked
 * ({@link markManualPromotion}): then the PR number replaces the mark's value and the toast is held
 * back (the Switch's failure path announces it).
 * Looking at the info that arrived, not at an SSE's before and after, catches it whichever path read
 * it (`head_updated` refetches the info too), and — the map being module-level, like `seenHeads` —
 * also a promotion that happened while another session was on screen, once this one is shown again.
 * The first sighting only records; a PR going back to a branch is not recorded. Only a mounted
 * session is reconciled; the list's 30 s refetch shows the others. Returns whether it acted. */
function reconcilePromotion(qc: QueryClient, info: SessionInfo): boolean {
  const next = info.kind.type === 'pull_request' ? info.kind.number : null;
  const prev = seenPrNumber.get(info.id);
  if (prev != null && next === null) return false;
  seenPrNumber.set(info.id, next);
  if (prev !== null || next === null) return false;
  void invalidateAfterPromotion(qc, info.id);
  if (manualPromotions.has(info.id)) manualPromotions.set(info.id, next);
  else announcePromotion(next);
  return true;
}

/** Compares whether the setup script is running in `info` with the last seen value and records it.
 * When it changed (a run started or ended), reads the session's `lsp/status` again: the language
 * servers could not start while it ran, and `lsp/status` is otherwise read only every 30 s, so the
 * footer and the hover gate would keep the state from before (or a `failed` that has been retried).
 * Looking at the session info that arrived, not at an SSE's before and after, catches the change
 * whichever path read it (SSE, reconnect, focus, refresh). The first sighting only records. Returns
 * whether it invalidated. */
function reconcileSetupRunning(qc: QueryClient, info: SessionInfo): boolean {
  const next = info.setup?.status === 'running';
  const prev = seenSetupRunning.get(info.id);
  seenSetupRunning.set(info.id, next);
  if (prev === undefined || prev === next) return false;
  // The Head scope only (§39): a commit's worktree has its own servers, which the setup script of the
  // head's worktree does not hold back.
  void qc.invalidateQueries({ queryKey: keys.lspStatus(info.id), exact: true });
  return true;
}

/** What {@link reconcileHead} found moved: the head (a push), or only the merge-base (the base branch
 * moved, docs/design.md §1 "base の tip の追従"). */
export type HeadMove = 'head' | 'base';

/** Compares `info`'s `(head_sha, merge_base_sha)` with the one last seen for
 * the session and records it. When it differs, drops everything under
 * `keys.session(id)` EXCEPT the session info itself (the caller just read it,
 * so refetching it would be a wasted round trip) and returns what moved
 * (`'base'` when the head is the same) so the caller can announce it; `null`
 * when nothing did. The first sighting only records (nothing to compare
 * with, and the diffs were just read at this head). While the session is held (`remote_head` set)
 * and the head did not move, the review diff's threads are kept. Exported for tests. */
export function reconcileHead(qc: QueryClient, info: SessionInfo): HeadMove | null {
  const next = `${info.head_sha}:${info.merge_base_sha}`;
  const prev = seenHeads.get(info.id);
  seenHeads.set(info.id, next);
  if (prev === undefined || prev === next) return null;
  const move: HeadMove = prev.split(':')[0] === info.head_sha ? 'base' : 'head';
  // The Comments / Questions tabs are keyed by line numbers, which mean something else now.
  useAppStore.getState().clearCardTabs();
  // While the poller holds the head for a pending line comment (`remote_head`, §16 "行コメント") and
  // only the base moved, the threads are not read again either: a read now would serve lines resolved
  // against GitHub's new head, which do not line up with this diff. Only `keys.threads` itself: the
  // Develop screen's threads are cut off from the diff's reconcile (§59).
  const keepThreads = info.remote_head != null && move === 'base';
  void qc.invalidateQueries({
    predicate: (q) => {
      const key = q.queryKey;
      if (key[0] !== 'session' || key[1] !== info.id || key.length <= 2) return false;
      return !(keepThreads && key.length === 3 && key[2] === 'threads');
    },
  });
  return move;
}

/** Which screen's DiffView runs {@link useHeadReconcile}: Review's (announces) or the Develop changes'
 * (hold the move for Review instead, docs/design.md §3「head の照合」). */
export type HeadReconcileScreen = 'review' | 'develop';

/** Runs {@link reconcileHead} on every session-info result; also runs
 * {@link reconcileSetupRunning} (the setup script starting or ending, docs/design.md §39) and
 * {@link reconcilePromotion} (a branch session turned into its PR, Issue #1168) — the one place that
 * catches up whether the news came from a refresh, a session switch, a window
 * focus or an SSE (re)connect. Forgets nothing on unmount: see `seenHeads`.
 *
 * `screen` `'review'` (the default) calls `onHeadChanged` (toast, draft mark) once when the head or only the
 * base moved, with the move it found joined to the one the Develop changes held for this session
 * ({@link heldReviewMoves}; a head move wins). A held move alone only calls it: the Develop changes'
 * reconcile already dropped the caches, so only the card tabs are closed again (the draft Review parked has its tab made again then). `'develop'` never calls it (the Develop changes do not toast,
 * §69): a move it finds for the session Review has selected is held for Review. */
export function useHeadReconcile(
  info: SessionInfo | undefined,
  onHeadChanged: (info: SessionInfo, move: HeadMove) => void,
  screen: HeadReconcileScreen = 'review',
) {
  const qc = useQueryClient();
  const onChangedRef = useRef(onHeadChanged);
  useEffect(() => {
    onChangedRef.current = onHeadChanged;
  });
  useEffect(() => {
    if (!info) return;
    reconcileSetupRunning(qc, info);
    reconcilePromotion(qc, info);
    const found = reconcileHead(qc, info);
    if (screen === 'develop') {
      if (found) holdMoveForReview(info.id, found);
      return;
    }
    reviewReconciled.add(info.id);
    const held = takeHeldReviewMove(info.id);
    // The Develop changes' reconcile closed the card tabs while the draft Review parked was not live, so its new-line draft's
    // tab is lost: close them again now that it is back (`clearCardTabs` makes the live draft's tab again). No invalidate.
    if (held) useAppStore.getState().clearCardTabs();
    const move = found === 'head' || held === 'head' ? 'head' : (found ?? held);
    if (move) onChangedRef.current(info, move);
  }, [info, qc, screen]);
}

/**
 * Same as {@link invalidateSession}, but leaves `keys.threads(id)` alone —
 * used ONLY by `api/events.ts`'s `session_updated` handler when it widens
 * to a full invalidate on leaving `'import'` (the syncer's own Viewed
 * import touching files, unrelated to GitHub sync otherwise). `session_updated`
 * is never supposed to refetch threads at all (docs/design.md §16
 * "スレッド": re-reading while the poller holds this session's head for a
 * pending comment would serve `line` values resolved against GitHub's NEW
 * head, which don't line up with the still-old diff) — `invalidateSession`
 * itself stays as-is for `invalidateAfterPromotion`, where that concern doesn't
 * apply (the session's kind changed, threads are SUPPOSED to be re-read).
 */
export async function invalidateSessionExceptThreads(qc: QueryClient, id: number) {
  await qc.invalidateQueries({
    predicate: (query) => {
      const key = query.queryKey as unknown[];
      if (key[0] !== 'session' || key[1] !== id) return false;
      // `keys.threads(id)` is exactly `['session', id, 'threads']` — the
      // one query this leaves untouched.
      return !(key.length === 3 && key[2] === 'threads');
    },
  });
}

/** The `keys.session(id)` sub-keys whose data depends on Viewed
 * (`auto_viewed` included): the file list and every diff flavor. */
const VIEWED_DEPENDENT_KEYS: readonly unknown[] = ['files', 'diff', 'diffs', 'sinceViewed', 'rendered', 'viewedPatterns', 'callMarks'];

/**
 * Issue #305 (docs/design.md §23 "設定の保存"): a setting change
 * (`settings_updated`) affects each session's `auto_viewed`, so EVERY
 * session's file list and diffs (`files`/`diff`/`diffs`/`sinceViewed`/
 * `rendered`) are dropped — but nothing else under `keys.session(id)`
 * (session info, threads, conversation, review, storybook, lsp*, source
 * don't depend on Viewed). The SSE stream that carries the event belongs to
 * just the open session; the others' caches are only marked stale, and
 * refetched when next observed.
 */
export async function invalidateViewedDependentQueries(qc: QueryClient) {
  resetLspPickerAnswers(qc); // auto Viewed (§23) / a pattern's bulk Viewed: the picker's marks (§10) change
  await qc.invalidateQueries({
    predicate: (query) => {
      const key = query.queryKey as unknown[];
      return key[0] === 'session' && typeof key[1] === 'number' && VIEWED_DEPENDENT_KEYS.includes(key[2]);
    },
  });
}

export function useRefresh(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<RefreshOutcome>(`/api/sessions/${id}/refresh`),
    onSuccess: async () => {
      // Whatever the outcome (`updated` or `unchanged`), re-read only the
      // session info and the pieces that never ride on the head: the files
      // and diffs are left to `useHeadReconcile`, which drops them once the
      // fresh info shows a moved head (docs/design.md §3 "head の照合").
      // Dropping the whole prefix here too would refetch them twice.
      // `worktree_status` may change without any head movement.
      await qc.invalidateQueries({ queryKey: keys.session(id), exact: true });
      // M4 段階 4b (docs/design.md §16 "行コメント" "取得") / M4 段階 5
      // (#41, docs/design.md §16 "Conversation" "取り直し"): a manual
      // Refresh is how another reviewer's new threads/comments/
      // conversation entries get picked up even when nothing about THIS
      // session's own head moved.
      await qc.invalidateQueries({ queryKey: keys.threads(id) });
      await qc.invalidateQueries({ queryKey: keys.conversation(id) });
      // Issue #840 (§43 「取り直し」): `keys.session(id)` above is `exact`, so the reviewers are
      // not dropped by it; another person's Approve / new request arrives with a Refresh too.
      await qc.invalidateQueries({ queryKey: keys.reviewers(id) });
      // Issue #1055 (§54 「取り直し」): the Details are the same; unobserved (the panel closed) it
      // only marks them stale, and they are read when the panel opens.
      await qc.invalidateQueries({ queryKey: keys.details(id) });
      await qc.invalidateQueries({ queryKey: keys.detailsProjects(id) });
      // Issue #1336 (§74 「取り直し」): another PR of the stack may have merged or changed; same as the Details.
      void qc.invalidateQueries({ queryKey: keys.stack(id) });
      // Issue #347: a missed SSE `suggestions_updated` (a dropped
      // connection) would leave "Running…" up forever; a manual Refresh is
      // the way out.
      await qc.invalidateQueries({ queryKey: keys.suggestions(id) });
      // Issue #80: a manual refresh is one of the three moments the server
      // writes `review_state` (`routes::sessions::refresh_session`, whether
      // or not the head itself moved) — same reasoning as `useSubmitReview`
      // above: the session-list row reads `keys.sessions()`, not
      // `keys.session(id)`, so without this its badge would lag the header
      // by up to `useSessions`'s own 30s poll.
      void qc.invalidateQueries({ queryKey: keys.sessions() });
    },
    // A failed manual Refresh may still have written `poll_error` on the
    // server (docs/design.md §1 "巡回の失敗の通知"); with the SSE stream
    // down no `SessionUpdated` would carry that, so re-read the session
    // info here for the "Auto-update failed" notice.
    onError: async () => {
      void qc.invalidateQueries({ queryKey: keys.session(id), exact: true });
    },
  });
}
