// Thin fetch wrapper: JSON in, JSON out, uniform error shape.
//
// The server always answers an error as `{ "error": "<message>" }` with a
// 4xx/5xx status (crates/server/src/error.rs), so every helper here throws
// an `ApiError` carrying that status and message rather than the raw
// `Response`.

import { isRemoteBlockedPath, isRemoteMode } from '../lib/remoteAccess';
import { clearRemoteToken, getRemoteToken, getRequestToken } from './token';
import type {
  AcceptAllResponse,
  AskQuestionBody,
  DeleteSuggestionsResponse,
  FollowUpBody,
  QuestionsResponse,
  DenyAllResponse,
  AddCommentBody,
  AddConversationCommentBody,
  UpdateConversationItemBody,
  CheckAnnotationsInfo,
  CheckLog,
  CheckRunDetail,
  ChecksInfo,
  AssignedDetailsInfo,
  DetailsCandidateKind,
  DetailsCandidatesInfo,
  DetailsInfo,
  NewLabel,
  LockReason,
  DetailsProjectsInfo,
  StackInfo,
  ProjectStatusBody,
  RequestedReviewersInfo,
  ReviewerCandidatesInfo,
  ReviewersBody,
  ReviewersInfo,
  BlobSide,
  CommentsInfo,
  ConversationCommentItem,
  ConversationInfo,
  ConversationItem,
  EmojisResponse,
  GitToplevel,
  LspErrorState,
  PendingCommentResponse,
  ReplyBody,
  SessionId,
  SessionInfo,
  SetResolvedBody,
  TerminalLayout,
  TerminalsInfo,
  StartSuggestionRunBody,
  Suggestion,
  SuggestionsResponse,
  ThreadComment,
  ThreadResolution,
  ThreadsInfo,
  UpdateCommentBody,
  ReviewRequestDismissBody,
  ReviewRequestSeenItem,
} from './types';
import { encodePathSegments } from '../lib/paths';
import { scopeBlobRoute } from '../lib/diffSource';
import type { DiffScope } from '../lib/diffSource';

export class ApiError extends Error {
  readonly status: number;
  /** `existing_session_id` from a `409` `SessionAlreadyExists` body, if present. */
  readonly existingSessionId?: number;
  /** `existing_repo_id` from a `409` `RepoAlreadyRegistered` body, if
   * present (docs/design.md §1 "リポジトリの登録") — same convention as
   * `existingSessionId` above, just for `POST /api/repos`. */
  readonly existingRepoId?: number;
  /** `state`/`reason` from a `503 { error, state, reason }` body — the
   * shape every `lsp/*` route answers with when LSP integration (globally,
   * or just the request's own language) is disabled or `LspState::Failed`
   * (`server/src/error.rs`'s `ApiError::lsp_unavailable`, docs/design.md §8
   * "エラー"). `undefined` for every OTHER error (a plain `{ error }` body
   * has no `state` field at all, so `parseErrorBody` below never sets
   * these for one). A caller checks `state !== undefined` (not `status ===
   * 503` alone) to tell "that language's server is unavailable" apart from
   * an unrelated 503 some other route might one day return. */
  readonly state?: LspErrorState;
  /** `reason` of the 503 above, and also of a 422 `code: "not_served"` (the adopted Swift package,
   * relative to the worktree, `.` for its root — docs/design.md §8 「出ない理由を見せる」). */
  readonly reason?: string;
  /** The machine-readable `code` of an error body, if it has one
   * (`server/src/error.rs`'s `ApiError::with_code`) — e.g. the Suggestions
   * routes' `stale_head` / `already_accepted` (docs/design.md §24). */
  readonly code?: string;
  /** `preparing` from an `lsp/*` 503 (`"worktree"` while a commit's worktree is
   * being checked out, docs/design.md §28 "LSP"; `"setup"` while the Head scope waits for the
   * repository's setup script, §39). */
  readonly preparing?: string;
  /** `display_path` of a 409 `clone_missing` body (the clone's path), `path_exists` body (the destination of a clone from a URL, §78) or `branch_in_slot` body (the other session's
   * slot), with the home directory shortened to `~` (docs/design.md §1 "clone が見つからない
   * とき", §59). */
  readonly displayPath?: string;
  /** `line` (1-based) of a 400 `code: "invalid_pattern"` body: the pattern line at fault, absent
   * when the server could not tell (docs/design.md §40). */
  readonly line?: number;
  /** `token_source` (`"gh"` | `"env"`) of a 403 `code: "project_scope"` or `"notifications_scope"` body:
   * where the token comes from, which decides how the missing scope is fixed (docs/design.md §55, §56). */
  readonly tokenSource?: string;
  /** The parsed JSON body of the error answer, for the few callers that read more than the message (`POST /api/remote/push/test`'s
   * `status` / `body`, docs/design.md §97). `undefined` when the body was not JSON. */
  readonly data?: unknown;

  constructor(
    status: number,
    message: string,
    existingSessionId?: number,
    existingRepoId?: number,
    state?: LspErrorState,
    reason?: string,
    code?: string,
    preparing?: string,
    displayPath?: string,
    line?: number,
    tokenSource?: string,
    data?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.existingSessionId = existingSessionId;
    this.existingRepoId = existingRepoId;
    this.state = state;
    this.reason = reason;
    this.code = code;
    this.preparing = preparing;
    this.displayPath = displayPath;
    this.line = line;
    this.tokenSource = tokenSource;
    this.data = data;
  }
}

/**
 * Pulls the bits `request` cares about out of a parsed error body: the
 * `error` message string, a `409 SessionAlreadyExists`'s
 * `existing_session_id`, a `409 RepoAlreadyRegistered`'s `existing_repo_id`,
 * and a `lsp/*` route's 503 `state`/`reason` (see `ApiError`'s own doc on
 * the rest). Pure and exported for testing — `data` is whatever
 * `JSON.parse` produced (or `undefined`), not narrowed to any particular
 * shape yet.
 */
export function parseErrorBody(
  data: unknown,
): {
  message?: string;
  existingSessionId?: number;
  existingRepoId?: number;
  state?: LspErrorState;
  reason?: string;
  code?: string;
  preparing?: string;
  displayPath?: string;
  line?: number;
  tokenSource?: string;
} {
  if (!data || typeof data !== 'object') return {};
  const message = 'error' in data && typeof data.error === 'string' ? data.error : undefined;
  const existingSessionId =
    'existing_session_id' in data && typeof data.existing_session_id === 'number'
      ? data.existing_session_id
      : undefined;
  const existingRepoId =
    'existing_repo_id' in data && typeof data.existing_repo_id === 'number'
      ? data.existing_repo_id
      : undefined;
  // `state` is only ever a plain string on the wire (see `LspState`) —
  // not re-validated against its four known values here, same trust-the-
  // server convention as every other server-typed field this app reads
  // (e.g. `WorktreeStatus`).
  const state = 'state' in data && typeof data.state === 'string' ? (data.state as LspErrorState) : undefined;
  const reason = 'reason' in data && typeof data.reason === 'string' ? data.reason : undefined;
  const code = 'code' in data && typeof data.code === 'string' ? data.code : undefined;
  const preparing = 'preparing' in data && typeof data.preparing === 'string' ? data.preparing : undefined;
  const displayPath = 'display_path' in data && typeof data.display_path === 'string' ? data.display_path : undefined;
  const line = 'line' in data && typeof data.line === 'number' ? data.line : undefined;
  const tokenSource = 'token_source' in data && typeof data.token_source === 'string' ? data.token_source : undefined;
  return { message, existingSessionId, existingRepoId, state, reason, code, preparing, displayPath, line, tokenSource };
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  const init: RequestInit = { method, headers: {} };
  if (body instanceof Blob) {
    // A file (the bot avatar's PNG, docs/design.md §88): sent as it is, with its own type.
    init.headers = { 'Content-Type': body.type };
    init.body = body;
  } else if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  // Threaded through from a TanStack `queryFn`'s own context (`useAllDiffs`)
  // so the underlying HTTP request actually aborts when a newer fetch for
  // the same query supersedes this one (a push landing mid-fetch) — without
  // this, `fetch()` itself keeps running to completion regardless of
  // whatever TanStack decides to do with the stale promise it's attached
  // to, and any side effect the caller runs on the resolved value (like
  // `seedDiffCaches`) would still fire against pre-push data.
  if (signal) {
    init.signal = signal;
  }
  // Set for `crates/app`'s embedded server (docs/design.md §17 "起動
  // トークン"); a plain `serpiffd serve` never hands out a token, so
  // `getToken()` is `null` and this is a no-op — every request looks
  // exactly like it did before the app existed.
  const token = getRequestToken();
  if (token !== null) {
    init.headers = { ...init.headers, 'X-Serpiff-Token': token };
  }
  // Issue #130 stage 2 review ("s7"): a mutating route (`POST
  // /api/lsp/{lang}/install`, the only caller of this) can require an extra
  // header this way — a header outside the CORS "safelisted" set forces a
  // preflight for any CROSS-origin request, which a `serve` with no
  // startup token (docs/design.md §17) would otherwise let any site on the
  // network reach via a body-less `no-cors` POST (a "simple" request needs
  // no preflight at all). Same-origin (this app's own UI) is unaffected
  // either way.
  if (extraHeaders) {
    init.headers = { ...init.headers, ...extraHeaders };
  }

  // Remote access (docs/design.md §91): what the outward listener never serves is answered here, as it would be
  // (403 `remote_forbidden`), without a request. Callers treat it like any failed read.
  if (isRemoteMode() && isRemoteBlockedPath(path, method)) {
    throw new ApiError(403, 'this API is not available over remote access', undefined, undefined, undefined, undefined, 'remote_forbidden');
  }

  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (e) {
    throw new ApiError(0, e instanceof Error ? e.message : 'network error');
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  let data: unknown;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      // Not JSON (e.g. an HTML error page from a proxy in front of the
      // server, or a truncated response) — fall through with `data`
      // undefined so the status-text fallback below still produces a
      // usable ApiError instead of throwing a raw SyntaxError.
      data = undefined;
    }
  }

  // Remote access: the device token is not (or no longer) valid — dropped, which brings the pairing screen up
  // (`RemoteGate`). The pairing request itself answers no 401.
  // Only if the token this request carried is still the current one: a late 401 of an old request must not drop a token
  // that was just paired.
  if (res.status === 401 && isRemoteMode() && path !== '/api/remote/pair' && token === getRemoteToken()) clearRemoteToken();

  if (!res.ok) {
    const parsed = parseErrorBody(data);
    const message =
      parsed.message ?? (res.statusText || `request failed with status ${res.status}`);
    throw new ApiError(
      res.status,
      message,
      parsed.existingSessionId,
      parsed.existingRepoId,
      parsed.state,
      parsed.reason,
      parsed.code,
      parsed.preparing,
      parsed.displayPath,
      parsed.line,
      parsed.tokenSource,
      data,
    );
  }

  return data as T;
}

export function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  return request<T>('GET', path, undefined, signal);
}

export function apiPost<T>(path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
  return request<T>('POST', path, body ?? {}, undefined, extraHeaders);
}

/** The header `POST /api/lsp/{lang}/install` requires (Issue #130 stage 2
 * review, "s7") — see `request`'s own doc on `extraHeaders` for why. The
 * server checks for this exact name/value pair
 * (`routes::lsp_install::install`); no other route reads it. */
export const INSTALL_HEADER: Readonly<Record<string, string>> = { 'X-Serpiff-Install': '1' };

/** The header `POST /api/sessions/{id}/lsp/trust` requires (Issue #164
 * stage 2, docs/design.md §8 "信頼") — same reasoning as `INSTALL_HEADER`
 * above (`routes::lsp::trust`'s own `require_trust_header`): a plain
 * cross-site `<form>`/no-cors `fetch` `POST` can't set a custom header, so
 * requiring this one rules out another site silently trusting a session's
 * Rust integration on the reader's behalf. */
export const TRUST_HEADER: Readonly<Record<string, string>> = { 'X-Serpiff-Trust': '1' };

/** The header `POST /api/sessions/{id}/storybook/{*path}` requires
 * (docs/design.md §21 "API"/"信頼") — same reasoning as `INSTALL_HEADER`/
 * `TRUST_HEADER` above (`routes::storybook::require_storybook_header`). */
export const STORYBOOK_HEADER: Readonly<Record<string, string>> = { 'X-Serpiff-Storybook': '1' };

/** The header `POST /api/sessions/{id}/suggestions/runs` requires (Issue
 * #347, docs/design.md §24) — same reasoning as `INSTALL_HEADER`/
 * `STORYBOOK_HEADER` above (`routes::suggestions::require_header`): a run
 * starts a process. */
export const SUGGESTIONS_HEADER: Readonly<Record<string, string>> = { 'X-Serpiff-Suggestions': '1' };

/** The header `POST /api/sessions/{id}/setup/run` requires (Issue #416, docs/design.md §3, §39) —
 * same reasoning as `INSTALL_HEADER` above (`routes::session_setup::run`): a run starts a process.
 * `cancel` needs none. */
export const SETUP_HEADER: Readonly<Record<string, string>> = { 'X-Serpiff-Setup': '1' };

/** The header `POST /api/repos/clone` requires (docs/design.md §78) — same reasoning as `SETUP_HEADER`:
 * it writes to the disk and uses the network. Polling and `cancel` need none. */
export const CLONE_HEADER: Readonly<Record<string, string>> = { 'X-Serpiff-Clone': '1' };

/** The header the mutating `/api/voice/*` routes require (docs/design.md §82 「API」) — same reasoning as
 * `INSTALL_HEADER`: another site's page cannot set it without a preflight. */
export const VOICE_HEADER: Readonly<Record<string, string>> = { 'X-Serpiff-Voice': '1' };

/** `body` may be a `Blob`: it is sent as the raw body with its own `type` (the bot avatar, §88). */
export function apiPut<T>(path: string, body?: unknown): Promise<T> {
  return request<T>('PUT', path, body ?? {});
}

export function apiPatch<T>(path: string, body?: unknown): Promise<T> {
  return request<T>('PATCH', path, body ?? {});
}

export function apiDelete<T>(path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
  return request<T>('DELETE', path, body, undefined, extraHeaders);
}

// -- /api/sessions/{id}/comments (M4 段階 3a, docs/design.md §16 "スレッド") --
//
// Plain fetch wrappers only. `api/queries.ts`'s hooks (their own
// optimistic-update logic included) call these from more than one place,
// same split `review`'s own `GET`/`POST` calls have between this file and
// that one — except review's calls never got their own named `client.ts`
// functions at all, since they only ever needed one call site each.
//
// `getComments`/`GET /comments` itself is UNUSED by the web as of stage
// 4b: `useThreads`/`GET /threads` (below) replaced it as the read side
// (`api/queries.ts`'s stage-3b `useComments` is gone). Left here anyway —
// the server route itself still exists (other, non-serpiff-web clients
// could use it) and this is a thin, harmless wrapper over it; nothing
// currently imports it, which is fine (docs/design.md §16 "スレッド":
// "GET /comments はそのまま動く"). `addComment`/`updateComment`/
// `deleteComment` are very much still used — creating/editing/deleting the
// viewer's own pending comment is unchanged by stage 4b.

/** `GET /api/sessions/{id}/comments`. Unused by the web since stage 4b —
 * see this section's own doc above. */
export function getComments(sessionId: SessionId): Promise<CommentsInfo> {
  return apiGet<CommentsInfo>(`/api/sessions/${sessionId}/comments`);
}

/** `POST /api/sessions/{id}/comments`. */
export function addComment(sessionId: SessionId, body: AddCommentBody): Promise<PendingCommentResponse> {
  return apiPost<PendingCommentResponse>(`/api/sessions/${sessionId}/comments`, body);
}

/** `PATCH /api/sessions/{id}/comments/{comment_id}`. */
export function updateComment(
  sessionId: SessionId,
  commentId: string,
  body: UpdateCommentBody,
): Promise<PendingCommentResponse> {
  return apiPatch<PendingCommentResponse>(
    `/api/sessions/${sessionId}/comments/${encodeURIComponent(commentId)}`,
    body,
  );
}

/** `DELETE /api/sessions/{id}/comments/{comment_id}`. */
export function deleteComment(sessionId: SessionId, commentId: string): Promise<void> {
  return apiDelete<void>(`/api/sessions/${sessionId}/comments/${encodeURIComponent(commentId)}`);
}

/** `PATCH /api/sessions/{id}/threads/{thread_id}/comments/{comment_id}` —
 * edits one of the viewer's own PUBLISHED comments (issue #43,
 * docs/design.md §16 "スレッド"); the server 404s for anyone else's and
 * 400s an empty body. */
export function updateThreadComment(
  sessionId: SessionId,
  threadId: string,
  commentId: string,
  body: UpdateCommentBody,
): Promise<ThreadComment> {
  return apiPatch<ThreadComment>(
    `/api/sessions/${sessionId}/threads/${encodeURIComponent(threadId)}/comments/${encodeURIComponent(commentId)}`,
    body,
  );
}

/** `DELETE /api/sessions/{id}/threads/{thread_id}/comments/{comment_id}` —
 * one of the viewer's own PUBLISHED comments (docs/design.md §16
 * "スレッド"); the server 404s for anyone else's. */
export function deleteThreadComment(sessionId: SessionId, threadId: string, commentId: string): Promise<void> {
  return apiDelete<void>(
    `/api/sessions/${sessionId}/threads/${encodeURIComponent(threadId)}/comments/${encodeURIComponent(commentId)}`,
  );
}

// -- /api/sessions/{id}/threads (M4 段階 4a, docs/design.md §16 "スレッド") --
//
// Plain fetch wrappers only, same convention as the `/comments` functions
// above — `api/queries.ts`'s `useThreads`/`useAddReply`/
// `useSetThreadResolved` (stage 4b) call these.

/** `GET /api/sessions/{id}/threads`. */
export function getThreads(sessionId: SessionId): Promise<ThreadsInfo> {
  return apiGet<ThreadsInfo>(`/api/sessions/${sessionId}/threads`);
}

/** `POST /api/sessions/{id}/threads/{thread_id}/replies`. */
export function addReply(
  sessionId: SessionId,
  threadId: string,
  body: ReplyBody,
): Promise<ThreadComment> {
  return apiPost<ThreadComment>(
    `/api/sessions/${sessionId}/threads/${encodeURIComponent(threadId)}/replies`,
    body,
  );
}

/** `PUT /api/sessions/{id}/threads/{thread_id}/resolved`. */
export function setThreadResolved(
  sessionId: SessionId,
  threadId: string,
  body: SetResolvedBody,
): Promise<ThreadResolution> {
  return apiPut<ThreadResolution>(
    `/api/sessions/${sessionId}/threads/${encodeURIComponent(threadId)}/resolved`,
    body,
  );
}

// -- /api/sessions/{id}/conversation (M4 段階 5, #41, docs/design.md §16
// "Conversation") ------------------------------------------------------------
//
// Plain fetch wrappers only, same convention as the `/threads` functions
// above — no react-query hooks yet (that's stage 2/3's web work).

/** `GET /api/sessions/{id}/conversation`. */
export function getConversation(sessionId: SessionId): Promise<ConversationInfo> {
  return apiGet<ConversationInfo>(`/api/sessions/${sessionId}/conversation`);
}

/** `GET /api/sessions/{id}/checks` (docs/design.md §29). */
export function getChecks(sessionId: SessionId): Promise<ChecksInfo> {
  return apiGet<ChecksInfo>(`/api/sessions/${sessionId}/checks`);
}

/** `GET /api/sessions/{id}/reviewers` (docs/design.md §43). */
export function getReviewers(sessionId: SessionId): Promise<ReviewersInfo> {
  return apiGet<ReviewersInfo>(`/api/sessions/${sessionId}/reviewers`);
}

/** `GET /api/sessions/{id}/reviewers/candidates?q=`: `q` empty is GitHub's suggestions. `signal`
 * aborts the request when a newer search supersedes it. */
export function getReviewerCandidates(sessionId: SessionId, q: string, signal?: AbortSignal): Promise<ReviewerCandidatesInfo> {
  return apiGet<ReviewerCandidatesInfo>(`/api/sessions/${sessionId}/reviewers/candidates?q=${encodeURIComponent(q)}`, signal);
}

/** `POST /api/sessions/{id}/reviewers`: adds (or re-requests) the reviewers. */
export function requestReviewers(sessionId: SessionId, body: ReviewersBody): Promise<RequestedReviewersInfo> {
  return apiPost<RequestedReviewersInfo>(`/api/sessions/${sessionId}/reviewers`, body);
}

/** `DELETE /api/sessions/{id}/reviewers`: removes just those review requests. */
export function removeReviewRequests(sessionId: SessionId, body: ReviewersBody): Promise<ReviewersInfo> {
  return apiDelete<ReviewersInfo>(`/api/sessions/${sessionId}/reviewers`, body);
}

/** `GET /api/sessions/{id}/details` (docs/design.md §54). */
export function getDetails(sessionId: SessionId): Promise<DetailsInfo> {
  return apiGet<DetailsInfo>(`/api/sessions/${sessionId}/details`);
}

/** `GET /api/sessions/{id}/stack` (docs/design.md §74). */
export function getStack(sessionId: SessionId): Promise<StackInfo> {
  return apiGet<StackInfo>(`/api/sessions/${sessionId}/stack`);
}

/** `GET /api/sessions/{id}/details/candidates?kind=&q=`. `signal` aborts the request when a newer search supersedes it. */
export function getDetailsCandidates<T>(
  sessionId: SessionId,
  kind: DetailsCandidateKind,
  q: string,
  signal?: AbortSignal,
): Promise<DetailsCandidatesInfo<T>> {
  return apiGet<DetailsCandidatesInfo<T>>(
    `/api/sessions/${sessionId}/details/candidates?kind=${kind}&q=${encodeURIComponent(q)}`,
    signal,
  );
}

/** `POST /api/sessions/{id}/details/assignees`: the answer carries `not_added`. */
export function addAssignees(sessionId: SessionId, logins: string[]): Promise<AssignedDetailsInfo> {
  return apiPost<AssignedDetailsInfo>(`/api/sessions/${sessionId}/details/assignees`, { logins });
}

/** `DELETE /api/sessions/{id}/details/assignees`. */
export function removeAssignees(sessionId: SessionId, logins: string[]): Promise<DetailsInfo> {
  return apiDelete<DetailsInfo>(`/api/sessions/${sessionId}/details/assignees`, { logins });
}

/** `POST /api/sessions/{id}/details/labels`. */
export function addLabels(sessionId: SessionId, names: string[], create: NewLabel[] = []): Promise<DetailsInfo> {
  return apiPost<DetailsInfo>(`/api/sessions/${sessionId}/details/labels`, create.length > 0 ? { names, create } : { names });
}

/** `DELETE /api/sessions/{id}/details/labels`. */
export function removeLabels(sessionId: SessionId, names: string[]): Promise<DetailsInfo> {
  return apiDelete<DetailsInfo>(`/api/sessions/${sessionId}/details/labels`, { names });
}

/** `GET /api/sessions/{id}/details/projects` (docs/design.md §55). */
export function getDetailsProjects(sessionId: SessionId): Promise<DetailsProjectsInfo> {
  return apiGet<DetailsProjectsInfo>(`/api/sessions/${sessionId}/details/projects`);
}

/** `POST /api/sessions/{id}/details/projects`: adds the PR to the projects. */
export function addToProjects(sessionId: SessionId, projectIds: string[]): Promise<DetailsProjectsInfo> {
  return apiPost<DetailsProjectsInfo>(`/api/sessions/${sessionId}/details/projects`, { project_ids: projectIds });
}

/** `DELETE /api/sessions/{id}/details/projects`: takes the PR's items out of their projects. */
export function removeFromProjects(
  sessionId: SessionId,
  items: Array<{ project_id: string; item_id: string }>,
): Promise<DetailsProjectsInfo> {
  return apiDelete<DetailsProjectsInfo>(`/api/sessions/${sessionId}/details/projects`, { items });
}

/** `PUT /api/sessions/{id}/details/projects/status`: `option_id: null` clears the Status. */
export function setProjectStatus(sessionId: SessionId, body: ProjectStatusBody): Promise<DetailsProjectsInfo> {
  return apiPut<DetailsProjectsInfo>(`/api/sessions/${sessionId}/details/projects/status`, body);
}

/** `PUT /api/sessions/{id}/details/milestone`: `null` clears it. */
export function setMilestone(sessionId: SessionId, number: number | null): Promise<DetailsInfo> {
  return apiPut<DetailsInfo>(`/api/sessions/${sessionId}/details/milestone`, { number });
}

/** `PUT /api/sessions/{id}/details/subscription` (§56): `ignored` is not sendable. */
export function setSubscription(sessionId: SessionId, state: 'subscribed' | 'unsubscribed'): Promise<DetailsInfo> {
  return apiPut<DetailsInfo>(`/api/sessions/${sessionId}/details/subscription`, { state });
}

/** `PUT /api/sessions/{id}/details/lock` (§56): `reason` is sent as `null` when unlocking or locking without one. */
export function setLock(sessionId: SessionId, locked: boolean, reason: LockReason | null): Promise<DetailsInfo> {
  return apiPut<DetailsInfo>(`/api/sessions/${sessionId}/details/lock`, { locked, reason: locked ? reason : null });
}

/** `GET /api/sessions/{id}/checks/annotations`. */
export function getCheckAnnotations(sessionId: SessionId): Promise<CheckAnnotationsInfo> {
  return apiGet<CheckAnnotationsInfo>(`/api/sessions/${sessionId}/checks/annotations`);
}

/** `GET /api/sessions/{id}/checks/runs/{check_run_id}`. */
export function getCheckRunDetail(sessionId: SessionId, checkRunId: number): Promise<CheckRunDetail> {
  return apiGet<CheckRunDetail>(`/api/sessions/${sessionId}/checks/runs/${checkRunId}`);
}

/** The body of `POST /api/sessions/{id}/checks/rerun` (§29 "再実行"): `failed` / `all` take the
 * workflow run's `run_id`, `job` the Actions job's `job_id`. */
export type RerunChecksBody =
  | { kind: 'failed' | 'all'; run_id: number }
  | { kind: 'job'; job_id: number };

/** `POST /api/sessions/{id}/checks/rerun` → 204. GitHub's refusal (a 403 while the run is still
 * going, say) comes back as an `ApiError` with its status and message as they are. */
export function rerunChecks(sessionId: SessionId, body: RerunChecksBody): Promise<void> {
  return apiPost<void>(`/api/sessions/${sessionId}/checks/rerun`, body);
}

/** `GET /api/sessions/{id}/checks/jobs/{job_id}/log`. */
export function getCheckLog(sessionId: SessionId, jobId: number): Promise<CheckLog> {
  return apiGet<CheckLog>(`/api/sessions/${sessionId}/checks/jobs/${jobId}/log`);
}

/** `POST /api/sessions/{id}/conversation/comments` — always a `'comment'`
 * item (this route never creates a review). */
export function postConversationComment(
  sessionId: SessionId,
  body: AddConversationCommentBody,
): Promise<ConversationCommentItem> {
  return apiPost<ConversationCommentItem>(`/api/sessions/${sessionId}/conversation/comments`, body);
}

/** `PATCH /api/sessions/{id}/conversation/comments/{comment_id}` (Issue #43) — edits your own
 * Conversation comment; the response is the item with the new `body`/`body_rendered`. */
export function updateConversationComment(
  sessionId: SessionId,
  commentId: string,
  body: UpdateConversationItemBody,
): Promise<ConversationItem> {
  return apiPatch<ConversationItem>(
    `/api/sessions/${sessionId}/conversation/comments/${encodeURIComponent(commentId)}`,
    body,
  );
}

/** `DELETE /api/sessions/{id}/conversation/comments/{comment_id}` (Issue #232) — deletes your
 * own Conversation comment on GitHub; 204, no body. The server 404s for anyone else's and for
 * a review. */
export function deleteConversationComment(sessionId: SessionId, commentId: string): Promise<void> {
  return apiDelete<void>(`/api/sessions/${sessionId}/conversation/comments/${encodeURIComponent(commentId)}`);
}

/** `PATCH /api/sessions/{id}/conversation/reviews/{review_id}` (Issue #43) — edits your own
 * review's body. */
export function updateConversationReview(
  sessionId: SessionId,
  reviewId: string,
  body: UpdateConversationItemBody,
): Promise<ConversationItem> {
  return apiPatch<ConversationItem>(
    `/api/sessions/${sessionId}/conversation/reviews/${encodeURIComponent(reviewId)}`,
    body,
  );
}

// -- /api/sessions/{id}/blob/{side}/{*path} (#108, "差分で画像ファイルを画像として
// 表示する") -----------------------------------------------------------------

/**
 * Builds the URL for `GET /api/sessions/{id}/blob/{side}/{*path}` — raw
 * image bytes, for an `<img>` tag's own `src` to point at directly.
 * `ImageDiff.tsx` and (Issue #109) `lib/markdownUrls.ts`'s
 * `rewriteMarkdownBlockHtml` are the two callers; this is a plain string
 * builder, not a `request()`-routed call like every other function in this
 * file, because the response isn't JSON and an `<img>` fetch has no way to
 * attach the `X-Serpiff-Token` header `request()` sets for every other
 * request.
 *
 * Two query params ride along instead, same trick `events.ts`'s
 * `EventSource` URL already uses for the identical reason:
 *  - `token`, when the app's startup token (`token.ts`) is set — omitted
 *    entirely for a plain `serpiffd serve` (`getToken()` is `null` then),
 *    same as `events.ts`.
 *  - `v`, when `v` is given (pass `FileDiff.head_sha`) — pure cache
 *    -busting. The browser's HTTP cache has no way to know a Refresh moved
 *    `head` to a new commit at the SAME path; without this, an `<img>` left
 *    mounted across a refresh (or even just remounted from a fresh
 *    `useFileDiff` fetch after the head reconcile) could keep showing the
 *    stale blob it already cached under the un-versioned URL.
 *
 * `path` is percent-encoded the same way every other `*path` route in this
 * app is (`encodePathSegments`): a literal `/` stays a path separator,
 * every other character (spaces, `#`, non-ASCII, …) is escaped.
 */
export function blobUrl(sessionId: SessionId, side: BlobSide, path: string, v?: string, commit?: DiffScope): string {
  const params = new URLSearchParams();
  const token = getRequestToken();
  if (token !== null) params.set('token', token);
  if (v !== undefined) params.set('v', v);
  const query = params.toString();
  // docs/design.md §28: a commit's blobs are `commits/{sha}/blob/{parent|commit}`
  // — `base` is the first parent, `head` the commit itself. A Develop worktree snapshot's (§69) are
  // `worktree-changes/{base}/{tree}/blob/{base|head}`.
  const route = scopeBlobRoute(commit, side);
  return `/api/sessions/${sessionId}/${route}/${encodePathSegments(path)}${query ? `?${query}` : ''}`;
}

/** `/api/bots/{id}/avatar?token=…&v=…` (docs/design.md §88): what an `<img>` of the bot's own image reads; `v` (the row's `avatar`) busts the cache when it changes. */
export function botAvatarUrl(botId: number, v: string): string {
  const params = new URLSearchParams();
  const token = getRequestToken();
  if (token !== null) params.set('token', token);
  params.set('v', v);
  return `/api/bots/${botId}/avatar?${params.toString()}`;
}

// -- /api/git-toplevel (#76, docs/design.md §17 「IPC」) ---------------------------

/** `GET /api/git-toplevel?path=…`: checks a directory the native picker just
 * returned (docs/design.md §17 「IPC」). */
export function getGitToplevel(path: string): Promise<GitToplevel> {
  return apiGet<GitToplevel>(`/api/git-toplevel?path=${encodeURIComponent(path)}`);
}

// -- /api/emojis (Issue #785, docs/design.md §19 「絵文字ショートコード」) -----------

/** `GET /api/emojis`: the shortcode completion's dictionary. */
export function getEmojis(): Promise<EmojisResponse> {
  return apiGet<EmojisResponse>('/api/emojis');
}

// -- /api/sessions/{id}/suggestions (Issue #347, docs/design.md §24) -----------
//
// Plain fetch wrappers only, same convention as the functions above —
// `api/queries.ts`'s hooks call these.

/** `GET /api/sessions/{id}/suggestions`. */
export function getSuggestions(sessionId: SessionId): Promise<SuggestionsResponse> {
  return apiGet<SuggestionsResponse>(`/api/sessions/${sessionId}/suggestions`);
}

/** `POST /api/sessions/{id}/suggestions/runs` (202 `{ run_id }`) — sends the
 * `X-Serpiff-Suggestions` header the route requires. */
export function postSuggestionRun(sessionId: SessionId, body: StartSuggestionRunBody): Promise<{ run_id: number }> {
  return apiPost<{ run_id: number }>(`/api/sessions/${sessionId}/suggestions/runs`, body, SUGGESTIONS_HEADER);
}

// -- /api/sessions/{id}/questions (Issue #774, docs/design.md §41) ------------

/** `GET /api/sessions/{id}/questions`. */
export function getQuestions(sessionId: SessionId): Promise<QuestionsResponse> {
  return apiGet<QuestionsResponse>(`/api/sessions/${sessionId}/questions`);
}

/** `POST /api/sessions/{id}/questions` (202 `{ thread_id, turn_id }`) — the
 * first question of a new thread (Issue #774, docs/design.md §41 "API"). It
 * starts a process like a Suggestions run, so it sends the same
 * `X-Serpiff-Suggestions` header (`routes::questions` reuses
 * `routes::suggestions::require_header`); so does {@link postQuestionTurn}. */
export function postQuestion(
  sessionId: SessionId,
  body: AskQuestionBody,
): Promise<{ thread_id: number; turn_id: number }> {
  return apiPost<{ thread_id: number; turn_id: number }>(`/api/sessions/${sessionId}/questions`, body, SUGGESTIONS_HEADER);
}

/** `POST /api/sessions/{id}/questions/{thread_id}/turns` (202 `{ turn_id }`) —
 * a follow-up question on a current thread. */
export function postQuestionTurn(
  sessionId: SessionId,
  threadId: number,
  body: FollowUpBody,
): Promise<{ turn_id: number }> {
  return apiPost<{ turn_id: number }>(
    `/api/sessions/${sessionId}/questions/${threadId}/turns`,
    body,
    SUGGESTIONS_HEADER,
  );
}

/** `DELETE /api/sessions/{id}/questions/turns/{turn_id}` — Cancel (204; 409
 * `already_finished`). */
export function cancelQuestionTurn(sessionId: SessionId, turnId: number): Promise<void> {
  return apiDelete<void>(`/api/sessions/${sessionId}/questions/turns/${turnId}`);
}

/** `DELETE /api/sessions/{id}/questions/{thread_id}` — deletes the thread
 * (204), stopping a turn of it that is running. */
export function deleteQuestionThread(sessionId: SessionId, threadId: number): Promise<void> {
  return apiDelete<void>(`/api/sessions/${sessionId}/questions/${threadId}`);
}

/** `POST /api/sessions/{id}/promote` (Issue #47, docs/design.md §1
 * "ブランチセッションの PR への昇格") — rewrites the branch session into the
 * session of PR `number` (the same row: Viewed and Suggestions stay). `409`
 * when the session is not a branch session, `number` is no longer its
 * candidate, or the PR is not open; a `409` with `existingSessionId` when
 * that PR already has a session. */
export function promoteSession(sessionId: SessionId, number: number): Promise<SessionInfo> {
  return apiPost<SessionInfo>(`/api/sessions/${sessionId}/promote`, { number });
}

/** `POST /api/sessions/{id}/promote/dismiss` — "Keep as branch": do not ask
 * again about PR `number`. */
export function dismissPromotion(sessionId: SessionId, number: number): Promise<void> {
  return apiPost<void>(`/api/sessions/${sessionId}/promote/dismiss`, { number });
}

/** `DELETE /api/sessions/{id}/suggestions/runs/{run_id}` — cancels the run. */
export function cancelSuggestionRun(sessionId: SessionId, runId: number): Promise<void> {
  return apiDelete<void>(`/api/sessions/${sessionId}/suggestions/runs/${runId}`);
}

/** `PUT /api/sessions/{id}/suggestions/{suggestion_id}/state` — Deny
 * (`denied`) or Restore (`open`); never `accepted`. */
export function putSuggestionState(
  sessionId: SessionId,
  suggestionId: number,
  state: 'open' | 'denied',
): Promise<Suggestion> {
  return apiPut<Suggestion>(`/api/sessions/${sessionId}/suggestions/${suggestionId}/state`, { state });
}

/** `POST /api/sessions/{id}/suggestions/{suggestion_id}/accept` — `body` is
 * the reader's edited text; omit it to post the suggestion as written. */
export function acceptSuggestion(
  sessionId: SessionId,
  suggestionId: number,
  body?: string,
): Promise<PendingCommentResponse> {
  return apiPost<PendingCommentResponse>(
    `/api/sessions/${sessionId}/suggestions/${suggestionId}/accept`,
    body === undefined ? undefined : { body },
  );
}

/** `POST /api/sessions/{id}/suggestions/deny-all`: denies the listed ones
 * that are still open (the rest are skipped) and answers with what changed. */
export function denyAllSuggestions(sessionId: SessionId, ids: number[]): Promise<DenyAllResponse> {
  return apiPost<DenyAllResponse>(`/api/sessions/${sessionId}/suggestions/deny-all`, { ids });
}

/** `POST /api/sessions/{id}/suggestions/accept-all`. */
export function acceptAllSuggestions(sessionId: SessionId): Promise<AcceptAllResponse> {
  return apiPost<AcceptAllResponse>(`/api/sessions/${sessionId}/suggestions/accept-all`);
}

/** `POST /api/sessions/{id}/suggestions/delete`: deletes the listed ones that
 * are still denied (the rest are skipped) and answers with what was removed. */
export function deleteSuggestions(sessionId: SessionId, ids: number[]): Promise<DeleteSuggestionsResponse> {
  return apiPost<DeleteSuggestionsResponse>(`/api/sessions/${sessionId}/suggestions/delete`, { ids });
}

/** `POST /api/review-requests/seen` (Issue #532, docs/design.md §34 「API」): marks the
 * rows as seen as of their `requested_at`. 204. */
export function postReviewRequestsSeen(items: ReviewRequestSeenItem[]): Promise<void> {
  return apiPost<void>('/api/review-requests/seen', { items });
}

/** `PUT /api/review-requests/dismissed` (Issue #532, §34 「API」): dismisses or restores
 * one row as of its `requested_at`. 204. */
export function putReviewRequestDismissed(body: ReviewRequestDismissBody): Promise<void> {
  return apiPut<void>('/api/review-requests/dismissed', body);
}

/** The session's terminal layout and each shell's state (docs/design.md §27 「タブと分割」). The
 * first call makes the initial layout (one tab, one pane). 409 while the session is being
 * deleted or stopped. */
export function getTerminals(sessionId: SessionId): Promise<TerminalsInfo> {
  return apiGet<TerminalsInfo>(`/api/sessions/${sessionId}/terminals`);
}

/** Replaces the layout wholesale; the shells it drops are stopped. `{ tabs: [] }` stops them all
 * and discards the layout (the last tab was closed). */
export function putTerminals(sessionId: SessionId, layout: TerminalLayout): Promise<void> {
  return apiPut<void>(`/api/sessions/${sessionId}/terminals`, layout);
}
