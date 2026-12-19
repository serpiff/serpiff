//! `GET`/`POST /api/sessions/{id}/comments`,
//! `PATCH`/`DELETE /api/sessions/{id}/comments/{comment_id}`: reads a pull
//! request's pending line comments and writes them straight into the
//! reviewer's own GitHub pending review — docs/design.md §16 "行コメント".
//!
//! `GET /api/sessions/{id}/threads`, `POST /api/sessions/{id}/threads/{thread_id}/replies`,
//! `PUT /api/sessions/{id}/threads/{thread_id}/resolved`: the M4 段階 4
//! additions — every review thread on the pull request (published, other
//! people's, resolved), a reply, and resolve/unresolve — docs/design.md §16
//! "スレッド". `PATCH`/`DELETE /api/sessions/{id}/threads/{thread_id}/comments/{comment_id}`
//! edit and delete the viewer's own comments (#43). `GET /comments` above stays working for stage 3b's web (which
//! `GET /threads` will replace in stage 4b); the write routes (`POST`/
//! `PATCH`/`DELETE /comments...`) are unchanged except `POST`'s new
//! `start_line`.
//!
//! Same overall shape as `routes::review` (which this module's `load_session`/
//! `require_pull_request` mirror rather than share — see that module's own
//! doc): every check that can be answered without a GitHub call runs first,
//! so `crates/server/tests/comments.rs` can exercise a `local_branch`
//! session's 404 and an empty body's 400 entirely offline.
//!
//! `GET /api/sessions/{id}/conversation`, `POST .../conversation/comments`:
//! the M4 段階 5 addition — the PR's own description, every kept review, and
//! every Conversation-tab comment, plus posting a new one —
//! docs/design.md §16 "Conversation".

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::Deserialize;

use serpiff_core::error::Error as CoreError;
use serpiff_core::git::Sha;
use serpiff_core::github::{
    self, CommentSubject, CommentTarget, ConversationDescription, ConversationItem, DiffSide,
    PendingComment, Thread, ThreadAuthor, ThreadComment, ThreadResolution,
};
use serpiff_core::markdown::{self, Rendered};
use serpiff_core::store::{RepoRecord, SessionId, SessionRecord};

use super::{load_session, pr_target, require_pull_request};
use crate::error::{ApiError, AppJson, AppPath};
use crate::state::AppState;

/// Response of `GET /api/sessions/{id}/comments`.
#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct CommentsInfo {
    /// GitHub's current head for the pull request (not necessarily the
    /// session's own tracked head — see `head_matches`).
    head_sha: Sha,
    /// Whether GitHub's `head_sha` above matches the session's own tracked
    /// head. `false` means the PR has moved since this session last
    /// refreshed — the web shows every comment in the "outside the diff"
    /// list rather than inline in that case (docs/design.md §16 "行コメント"
    /// §12; stage 3b).
    head_matches: bool,
    comments: Vec<PendingComment>,
}

/// Body of `POST /api/sessions/{id}/comments`.
#[derive(Debug, Deserialize)]
pub(crate) struct AddCommentBody {
    path: String,
    /// `"line"` (default) or `"file"` (GitHub Web's "Comment on this file",
    /// docs/design.md §16 "ファイル単位のコメント"). A `"file"` comment takes
    /// no `side` / `line` / `start_line` (400 if sent).
    #[serde(default)]
    subject: CommentSubject,
    /// Required for a line comment, forbidden for a file comment.
    #[serde(default)]
    side: Option<DiffSide>,
    /// Required for a line comment, forbidden for a file comment.
    #[serde(default)]
    line: Option<u32>,
    /// The first line of a multi-line comment's range, on the SAME `side`
    /// as `line` — `None` for a single-line comment. Must be `< line`
    /// (checked by [`post_comment`] before any GitHub call); GitHub decides
    /// whether the whole range is acceptable (docs/design.md §16 "スレッド").
    #[serde(default)]
    start_line: Option<u32>,
    #[serde(default)]
    body: String,
}

/// Body of every edit route: `PATCH /api/sessions/{id}/comments/{comment_id}`
/// (a pending comment), `PATCH .../threads/{thread_id}/comments/{comment_id}`,
/// and the Conversation's `PATCH .../conversation/comments/{comment_id}` and
/// `PATCH .../conversation/reviews/{review_id}`.
#[derive(Debug, Deserialize)]
pub(crate) struct UpdateCommentBody {
    #[serde(default)]
    body: String,
}

/// `github::PendingComment`'s wire shape for `POST`/`PATCH /comments`, plus
/// `body_rendered` — `body` rendered through `serpiff_core::markdown::render_comment`
/// at RESPONSE time, same reasoning as `ThreadCommentResponse` above (core's
/// own `PendingComment` stays a thin wrapper over GitHub's shape). Added
/// 2026-09-22 (review fix, M4 "Markdown" k1 c1): without this, editing the
/// viewer's own comment left `ThreadCard` showing the OLD rendered body —
/// `useUpdateComment` (`api/queries.ts`) patches its cached `ThreadComment`
/// with this response's `body`/`body_rendered` together now. `#[serde(flatten)]`
/// keeps every `PendingComment` field at the top level, `body_rendered`
/// alongside `body` — same wire shape `ThreadCommentResponse` uses.
#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct PendingCommentResponse {
    #[serde(flatten)]
    comment: PendingComment,
    body_rendered: Rendered,
}

impl From<PendingComment> for PendingCommentResponse {
    fn from(comment: PendingComment) -> Self {
        let body_rendered = markdown::render_comment(&comment.body);
        PendingCommentResponse {
            comment,
            body_rendered,
        }
    }
}

/// Fetches the repo row `session` belongs to, plus a fresh GitHub token —
/// what every route below needs before its own GitHub call(s).
async fn repo_and_token(
    state: &AppState,
    session: &SessionRecord,
) -> Result<(RepoRecord, String), ApiError> {
    let repo_id = session.repo_id;
    let repo = crate::blocking(&state.service, move |service| {
        service
            .store()
            .get_repo(repo_id)?
            .ok_or(CoreError::NotFound("repo", repo_id.0))
    })
    .await?;
    // Tests point the GitHub calls at a mock (`AppState::github_api_override`).
    let token = match &state.github_api_override {
        Some(o) => o.token.clone(),
        None => github::token(state.service.config().github_token).await?,
    };
    Ok((repo, token))
}

/// `GET /api/sessions/{id}/comments`: never cached server-side — always a
/// fresh read against GitHub (the reviewer's pending review can change from
/// outside serpiff, e.g. the GitHub Web UI, at any time).
pub(crate) async fn get_comments(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<CommentsInfo>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = require_pull_request(id, &session.kind)?;

    let (repo, token) = repo_and_token(&state, &session).await?;
    let pending =
        github::pull_request_pending_comments(&token, &repo.owner, &repo.name, number).await?;
    let head_matches = pending.head_sha == session.head_sha;

    Ok(Json(CommentsInfo {
        head_sha: pending.head_sha,
        head_matches,
        comments: pending.comments,
    }))
}

/// `POST /api/sessions/{id}/comments`: adds a line comment to the
/// reviewer's own pending review, per docs/design.md §16 "行コメント"'s
/// numbered steps — session kind, then body validation, then the
/// head-matches check, mirroring `routes::review::post_review`'s own
/// ordering (and, like that route, the reason `tests/comments.rs` can
/// exercise the first two offline).
pub(crate) async fn post_comment(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<AddCommentBody>,
) -> Result<Json<PendingCommentResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = require_pull_request(id, &session.kind)?;

    // Unlike a review's body, GitHub itself accepts an empty comment body
    // (docs/design.md §16 "行コメント" §8) — this 400 is entirely serpiff's
    // own call, checked before any GitHub round trip either way.
    if body.body.trim().is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "a comment body is required",
        ));
    }
    let target = match body.subject {
        CommentSubject::File => {
            if body.side.is_some() || body.line.is_some() || body.start_line.is_some() {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "a file comment takes no side, line or start_line",
                ));
            }
            CommentTarget::File
        }
        CommentSubject::Line => {
            let (Some(side), Some(line)) = (body.side, body.line) else {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "side and line are required for a line comment",
                ));
            };
            // Also serpiff's own call, also checked before any GitHub round trip:
            // a range's start must come before its end. GitHub decides whether the
            // resulting range is acceptable at all (both ends within the accepted
            // range — §14) once this passes (docs/design.md §16 "スレッド").
            if let Some(start_line) = body.start_line
                && start_line >= line
            {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "start_line must be before line",
                ));
            }
            CommentTarget::Line {
                side,
                line,
                start_line: body.start_line,
            }
        }
    };

    let (repo, token) = repo_and_token(&state, &session).await?;
    // The lighter review-state read (docs/design.md §16 "レビュー送信"), not
    // `pull_request_pending_comments`: this only needs the PR's node id and
    // current head to check against, not its existing comments.
    let review = github::pull_request_review_state(&token, &repo.owner, &repo.name, number).await?;
    if review.head_sha != session.head_sha {
        // Same 409/message as `routes::review::post_review`'s own head
        // check, and the same reason: a comment's `line` is interpreted
        // against GitHub's CURRENT head, so committing to one against a
        // head serpiff's own diff doesn't match would misplace it.
        return Err(CoreError::HeadMoved.into());
    }

    let comment =
        github::add_comment(&token, &review.node_id, &body.path, target, &body.body).await?;
    Ok(Json(comment.into()))
}

/// Reads the reviewer's pending comments and finds `comment_id` among them,
/// or 404s — shared by `PATCH`/`DELETE` below. Both routes read-before-write
/// (rather than trusting `update_comment`/`delete_comment` to fail cleanly
/// on their own) because the comment may no longer be *pending* at all: the
/// user could have submitted the review from the GitHub Web UI since the
/// client last fetched its id, and GitHub's edit/delete mutations happily
/// act on a now-public, already-submitted review comment — there is no
/// separate "is this still pending" check on GitHub's side to lean on
/// instead (docs/design.md §16 "行コメント").
async fn find_pending_comment(
    repo: &RepoRecord,
    token: &str,
    number: u64,
    comment_id: &str,
) -> Result<PendingComment, ApiError> {
    let pending =
        github::pull_request_pending_comments(token, &repo.owner, &repo.name, number).await?;
    pending
        .comments
        .into_iter()
        .find(|c| c.id == comment_id)
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "pending comment not found"))
}

/// `PATCH /api/sessions/{id}/comments/{comment_id}`: edits a comment's
/// body. No head check (editing doesn't move anything) — see
/// docs/design.md §16 "行コメント". Reads the pending comments FIRST
/// ([`find_pending_comment`]) rather than trusting `update_comment`'s own
/// response, which (a) can't report `side` at all (`PullRequestReviewComment`
/// doesn't carry one) and (b) would happily edit a comment that's no longer
/// pending. The response is the pre-read `PendingComment` with `body`
/// replaced by the new body as received — no post-mutation re-read.
pub(crate) async fn patch_comment(
    State(state): State<AppState>,
    AppPath((id, comment_id)): AppPath<(i64, String)>,
    AppJson(body): AppJson<UpdateCommentBody>,
) -> Result<Json<PendingCommentResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = require_pull_request(id, &session.kind)?;

    if body.body.trim().is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "a comment body is required",
        ));
    }

    let (repo, token) = repo_and_token(&state, &session).await?;
    let mut comment = find_pending_comment(&repo, &token, number, &comment_id).await?;

    github::update_comment(&token, &comment_id, &body.body).await?;

    comment.body = body.body.clone();
    Ok(Json(comment.into()))
}

/// `DELETE /api/sessions/{id}/comments/{comment_id}`: deletes a comment. No
/// head check, same reasoning as `PATCH` above. Reads the pending comments
/// FIRST ([`find_pending_comment`]) for the same "is this still pending at
/// all" reason `PATCH` does — `delete_comment` would otherwise happily
/// delete an already-submitted, now-public review comment. Deleting a
/// pending review's last comment also deletes the review itself on
/// GitHub's side (docs/design.md §16 "行コメント" §8) — nothing extra for
/// serpiff to do for that, since it never tracks the review's own node id.
pub(crate) async fn delete_comment(
    State(state): State<AppState>,
    AppPath((id, comment_id)): AppPath<(i64, String)>,
) -> Result<StatusCode, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = require_pull_request(id, &session.kind)?;

    let (repo, token) = repo_and_token(&state, &session).await?;
    find_pending_comment(&repo, &token, number, &comment_id).await?;

    github::delete_comment(&token, &comment_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

// == Review threads (M4 段階 4, docs/design.md §16 "スレッド") =============

/// Response of `GET /api/sessions/{id}/threads`.
#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct ThreadsResponse {
    /// GitHub's current head for the pull request — unlike `comments`
    /// above, there is no `head_matches` field here: a thread's own `line`/
    /// `outdated` already say everything the client needs about whether
    /// it's safely placeable against the CURRENT diff (docs/design.md §16
    /// "スレッド" — stage 4b compares this against `SessionInfo.head_sha`
    /// itself, the same way stage 3b already does for `comments`, rather
    /// than trusting a server-computed boolean captured at read time).
    head_sha: Sha,
    /// When the viewer last submitted a review (null if never) — the boundary for the web's New
    /// marks (§16 "Threads 区画と New の印").
    last_review_at: Option<String>,
    threads: Vec<ThreadResponse>,
    /// The configured `poll_interval_secs` (0 = no polling). Not a GitHub field: the route adds
    /// the configured value, which only the web's refetch of other people's comments uses (§16
    /// "他人のコメントの自動取得").
    poll_interval_secs: u64,
}

/// `github::Thread`'s wire shape for `GET /threads`, unchanged field for
/// field EXCEPT `comments`, which carries [`ThreadCommentResponse`] (with
/// `body_rendered`) instead of the bare `github::ThreadComment` — see that
/// type's own doc for why the rendering happens here rather than in
/// `core::github`. A plain conversion struct (not `#[serde(flatten)]` over
/// `github::Thread`) since `comments` needs its own element type; every
/// other field is just copied through.
#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct ThreadResponse {
    id: String,
    path: String,
    subject: CommentSubject,
    side: Option<DiffSide>,
    line: Option<u32>,
    start_line: Option<u32>,
    original_line: Option<u32>,
    outdated: bool,
    resolved: bool,
    resolved_by: Option<String>,
    can_resolve: bool,
    comments: Vec<ThreadCommentResponse>,
}

impl From<Thread> for ThreadResponse {
    fn from(t: Thread) -> Self {
        ThreadResponse {
            id: t.id,
            path: t.path,
            subject: t.subject,
            side: t.side,
            line: t.line,
            start_line: t.start_line,
            original_line: t.original_line,
            outdated: t.outdated,
            resolved: t.resolved,
            resolved_by: t.resolved_by,
            can_resolve: t.can_resolve,
            comments: t
                .comments
                .into_iter()
                .map(ThreadCommentResponse::from)
                .collect(),
        }
    }
}

/// `github::ThreadComment`'s wire shape, plus `body_rendered` — `body`
/// rendered through `serpiff_core::markdown::render_comment` at RESPONSE time
/// (here, not in `core::github`, which stays a thin wrapper over GitHub's
/// own GraphQL shape — docs/design.md §19 "Markdown"). `body` itself is
/// kept alongside `body_rendered`, unrendered: it's what the editor loads
/// to let the viewer edit their OWN comment (`CommentEditor`'s `PATCH`
/// body), where raw Markdown, not HTML, is what belongs in a textarea.
#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct ThreadCommentResponse {
    id: String,
    author: ThreadAuthor,
    created_at: String,
    body: String,
    body_rendered: Rendered,
    pending: bool,
    mine: bool,
    /// When the review holding this comment was submitted; null while pending.
    published_at: Option<String>,
    /// Node id of the review this comment belongs to; null when GitHub
    /// reports none. The web matches it to a Conversation review item's id.
    review_id: Option<String>,
    /// The comment's own GitHub URL; the Develop screen links to it
    /// instead of "go to the diff" (§68).
    url: String,
}

impl From<ThreadComment> for ThreadCommentResponse {
    fn from(c: ThreadComment) -> Self {
        let body_rendered = markdown::render_comment(&c.body);
        ThreadCommentResponse {
            id: c.id,
            author: c.author,
            created_at: c.created_at,
            body: c.body,
            body_rendered,
            pending: c.pending,
            mine: c.mine,
            published_at: c.published_at,
            review_id: c.review_id,
            url: c.url,
        }
    }
}

/// Body of `POST /api/sessions/{id}/threads/{thread_id}/replies`.
#[derive(Debug, Deserialize)]
pub(crate) struct ReplyBody {
    #[serde(default)]
    body: String,
}

/// Body of `PUT /api/sessions/{id}/threads/{thread_id}/resolved`.
#[derive(Debug, Deserialize)]
pub(crate) struct SetResolvedBody {
    resolved: bool,
}

/// `GET /api/sessions/{id}/threads`: never cached server-side — always a
/// fresh read against GitHub, same reasoning as `GET /comments` above.
/// Read-only, so it follows the PR of a `local_branch` session too
/// ([`pr_target`], for the Develop Conversations, docs/design.md §68); every
/// write below stays on [`require_pull_request`].
pub(crate) async fn get_threads(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<ThreadsResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = pr_target(id, &session)?.number;

    let (repo, token) = repo_and_token(&state, &session).await?;
    let threads = match &state.github_api_override {
        Some(o) => {
            github::pull_request_threads_at(&o.graphql_url, &token, &repo.owner, &repo.name, number)
                .await?
        }
        None => github::pull_request_threads(&token, &repo.owner, &repo.name, number).await?,
    };

    Ok(Json(ThreadsResponse {
        head_sha: threads.head_sha,
        last_review_at: threads.last_review_at,
        threads: threads
            .threads
            .into_iter()
            .map(ThreadResponse::from)
            .collect(),
        poll_interval_secs: state.service.config().poll_interval_secs,
    }))
}

/// `POST /api/sessions/{id}/threads/{thread_id}/replies`: replies to
/// `thread_id`. No head check — a reply isn't anchored to a line the way a
/// new comment is (docs/design.md §16 "スレッド"). `thread_id` is trusted
/// as-is: the client only ever sends one read from THIS session's own
/// `GET /threads`, and GitHub itself scopes the mutation by the token (a
/// thread id from a PR the token can't see, or a malformed one, just 404s/
/// 422s from GitHub) — there is nothing for serpiff to check locally on
/// top of that.
///
/// Ensures the reviewer has a pending review BEFORE calling
/// [`github::add_reply`]: GitHub joins a reply into an existing pending
/// review implicitly, but PUBLISHES it immediately if the reviewer has none
/// — serpiff's own rule is that every write goes through the pending
/// review (so it's submitted, and only submitted, alongside everything
/// else when the reviewer sends their review), so this route creates one on
/// demand ([`github::add_pending_review`]) rather than letting GitHub's
/// default apply, and passes its id explicitly to [`github::add_reply`]
/// (rather than relying on GitHub's own implicit join) so a review that
/// vanishes in the meantime surfaces as a 422 instead of a silently
/// published reply.
///
/// Two races/failures this handles explicitly (docs/design.md §16
/// "スレッド"):
///
/// - **A pending review appears between the read and the create**: GitHub
///   allows only one pending review per user per PR, so
///   [`github::add_pending_review`] itself fails with a `422` ("one
///   pending review per pull request") if something else (another serpiff
///   request, the GitHub Web UI) created one in that window. Rather than
///   failing the whole reply over a race that already resolved itself,
///   this re-reads [`github::pull_request_review_state`] to pick up
///   whichever review is there now.
/// - **This route created the pending review, and the reply into it then
///   fails**: without cleanup, that would leave an empty pending review
///   sitting on GitHub (visible, and confusing, in the GitHub Web UI, and
///   liable to make a LATER attempt fail with the same one-pending-review
///   error). [`github::delete_review`] removes it again — best effort: a
///   failure to delete is only logged (`%e`), since the reply's own error
///   is what the client needs to see, not a secondary cleanup failure.
pub(crate) async fn post_reply(
    State(state): State<AppState>,
    AppPath((id, thread_id)): AppPath<(i64, String)>,
    AppJson(body): AppJson<ReplyBody>,
) -> Result<Json<ThreadCommentResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = require_pull_request(id, &session.kind)?;

    if body.body.trim().is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "a reply body is required",
        ));
    }

    let (repo, token) = repo_and_token(&state, &session).await?;
    let review = github::pull_request_review_state(&token, &repo.owner, &repo.name, number).await?;

    let (review_id, review_created_here) = match review.pending {
        Some(pending) => (pending.node_id, false),
        None => match github::add_pending_review(&token, &review.node_id).await {
            Ok(created) => (created.node_id, true),
            Err(CoreError::Github {
                status: 422,
                message,
            }) => {
                tracing::warn!(
                    %message,
                    "a pending review appeared between the read and the create; re-reading to find it"
                );
                let review =
                    github::pull_request_review_state(&token, &repo.owner, &repo.name, number)
                        .await?;
                match review.pending {
                    Some(pending) => (pending.node_id, false),
                    None => {
                        return Err(ApiError::new(
                            StatusCode::BAD_GATEWAY,
                            "GitHub reported a pending-review conflict but no pending review \
                             could be found",
                        ));
                    }
                }
            }
            Err(e) => return Err(e.into()),
        },
    };

    match github::add_reply(&token, &thread_id, &review_id, &body.body).await {
        Ok(comment) => Ok(Json(comment.into())),
        Err(e) => {
            if review_created_here
                && let Err(delete_err) = github::delete_review(&token, &review_id).await
            {
                tracing::warn!(
                    %delete_err,
                    "failed to delete the now-empty pending review this route created"
                );
            }
            Err(e.into())
        }
    }
}

/// `PUT /api/sessions/{id}/threads/{thread_id}/resolved`: resolves or
/// unresolves `thread_id`, immediately (no pending-review concept for this
/// mutation — docs/design.md §16 "スレッド"). No head check, and no need for
/// the session's own repo/PR context beyond confirming this is a pull
/// request session at all: `set_thread_resolved` only needs the thread's
/// own node id and a token. Same trust in `thread_id` as `post_reply`
/// above — GitHub scopes the mutation by the token, not by serpiff's own
/// session boundary. The web (stage 4b) is responsible for invalidating its
/// `GET /threads` cache after a successful call here, the same way it
/// already does after a comment write.
pub(crate) async fn put_resolved(
    State(state): State<AppState>,
    AppPath((id, thread_id)): AppPath<(i64, String)>,
    AppJson(body): AppJson<SetResolvedBody>,
) -> Result<Json<ThreadResolution>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    require_pull_request(id, &session.kind)?;

    let token = github::token(state.service.config().github_token).await?;
    let resolution = github::set_thread_resolved(&token, &thread_id, body.resolved).await?;
    Ok(Json(resolution))
}

/// `DELETE /api/sessions/{id}/threads/{thread_id}/comments/{comment_id}`:
/// deletes one of the viewer's OWN published comments (docs/design.md §16
/// "スレッド"). Unlike `DELETE /comments/{comment_id}` above — which is for
/// pending comments and 404s for anything not in the pending review —
/// this one reads the PR's threads first and only proceeds when
/// `comment_id` is a comment of `thread_id` with `mine == true`: GitHub
/// would let a repository admin delete other people's comments too, and
/// serpiff deliberately never does (the web only offers the button on the
/// viewer's own comments, this is the server-side guard). A pending
/// comment is accepted here as well (it is `mine` by definition), so the
/// web needs no second code path. GitHub removes the thread itself when its
/// last comment goes. 404 when the pair isn't found or isn't the viewer's.
pub(crate) async fn delete_thread_comment(
    State(state): State<AppState>,
    AppPath((id, thread_id, comment_id)): AppPath<(i64, String, String)>,
) -> Result<StatusCode, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = require_pull_request(id, &session.kind)?;

    let (repo, token) = repo_and_token(&state, &session).await?;
    let threads = github::pull_request_threads(&token, &repo.owner, &repo.name, number).await?;
    find_own_thread_comment(&threads.threads, &thread_id, &comment_id)?;
    github::delete_comment(&token, &comment_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `PATCH /api/sessions/{id}/threads/{thread_id}/comments/{comment_id}`:
/// edits the body of one of the viewer's OWN comments (docs/design.md §16
/// "スレッド", #43). Same guard as `delete_thread_comment`: the PR's
/// threads are read FIRST and the edit proceeds only when `comment_id` is a
/// `mine` comment of `thread_id` ([`find_own_thread_comment`]; 404
/// otherwise), so another person's comment is never edited even if the
/// token's permissions would allow it. An empty (or whitespace-only) body is
/// a 400 before any GitHub call, like pending `PATCH /comments`. No head
/// check (editing moves nothing). The response is the pre-read
/// `ThreadComment` with `body` replaced by the new body as received (and
/// `body_rendered` drawn from it) — no post-mutation re-read.
pub(crate) async fn patch_thread_comment(
    State(state): State<AppState>,
    AppPath((id, thread_id, comment_id)): AppPath<(i64, String, String)>,
    AppJson(body): AppJson<UpdateCommentBody>,
) -> Result<Json<ThreadCommentResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = require_pull_request(id, &session.kind)?;

    if body.body.trim().is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "a comment body is required",
        ));
    }

    let (repo, token) = repo_and_token(&state, &session).await?;
    let threads = github::pull_request_threads(&token, &repo.owner, &repo.name, number).await?;
    let mut comment = find_own_thread_comment(&threads.threads, &thread_id, &comment_id)?.clone();

    github::update_comment(&token, &comment_id, &body.body).await?;

    comment.body = body.body;
    Ok(Json(comment.into()))
}

/// Finds `comment_id` among `thread_id`'s comments, only when it is the
/// viewer's own (`mine`). Shared by `delete_thread_comment` and
/// `patch_thread_comment`; a missing thread, a missing comment, a comment
/// that belongs to a different thread, and someone else's comment all give
/// the same 404.
fn find_own_thread_comment<'a>(
    threads: &'a [Thread],
    thread_id: &str,
    comment_id: &str,
) -> Result<&'a ThreadComment, ApiError> {
    threads
        .iter()
        .find(|t| t.id == thread_id)
        .and_then(|t| t.comments.iter().find(|c| c.id == comment_id))
        .filter(|c| c.mine)
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::NOT_FOUND,
                "comment not found in this thread, or not yours",
            )
        })
}

// == Conversation (M4 段階 5, #41, docs/design.md §16 "Conversation") ======

/// `github::ConversationDescription`'s wire shape, plus `body_rendered` —
/// same "core stays a thin wrapper; the server renders Markdown at response
/// time" reasoning as `ThreadCommentResponse`/`PendingCommentResponse` above.
#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct ConversationDescriptionResponse {
    author: ThreadAuthor,
    created_at: String,
    body: String,
    body_rendered: Rendered,
}

impl From<ConversationDescription> for ConversationDescriptionResponse {
    fn from(d: ConversationDescription) -> Self {
        let body_rendered = markdown::render_comment(&d.body);
        ConversationDescriptionResponse {
            author: d.author,
            created_at: d.created_at,
            body: d.body,
            body_rendered,
        }
    }
}

/// `github::ConversationItem`'s wire shape, plus `body_rendered` — same
/// `#[serde(flatten)]` pattern as `PendingCommentResponse` above (unlike
/// `ThreadCommentResponse`, which mirrors a STRUCT field for field, this
/// flattens straight over `github::ConversationItem`'s own two-variant enum:
/// `#[serde(flatten)]` works the same way over an internally-tagged enum,
/// keeping `type`/`id`/`state`/… at the top level with `body_rendered`
/// alongside `body`).
#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct ConversationItemResponse {
    #[serde(flatten)]
    item: ConversationItem,
    body_rendered: Rendered,
}

impl From<ConversationItem> for ConversationItemResponse {
    fn from(item: ConversationItem) -> Self {
        let body_rendered = match &item {
            ConversationItem::Review { body, .. } | ConversationItem::Comment { body, .. } => {
                markdown::render_comment(body)
            }
        };
        ConversationItemResponse {
            item,
            body_rendered,
        }
    }
}

/// Response of `GET /api/sessions/{id}/conversation`.
#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct ConversationInfo {
    description: ConversationDescriptionResponse,
    items: Vec<ConversationItemResponse>,
    /// The configured `poll_interval_secs` (0 = no polling). Not a GitHub field: the route adds
    /// the configured value, which only the web's refetch of other people's comments uses (§16
    /// "他人のコメントの自動取得").
    poll_interval_secs: u64,
}

/// Body of `POST /api/sessions/{id}/conversation/comments`.
#[derive(Debug, Deserialize)]
pub(crate) struct AddConversationCommentBody {
    #[serde(default)]
    body: String,
}

/// `GET /api/sessions/{id}/conversation`: never cached server-side — always
/// a fresh read against GitHub, same reasoning as `GET /comments`/
/// `GET /threads` above.
pub(crate) async fn get_conversation(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<ConversationInfo>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = pr_target(id, &session)?.number;

    let (repo, token) = repo_and_token(&state, &session).await?;
    let conversation =
        github::pull_request_conversation(&token, &repo.owner, &repo.name, number).await?;

    Ok(Json(ConversationInfo {
        description: conversation.description.into(),
        items: conversation
            .items
            .into_iter()
            .map(ConversationItemResponse::from)
            .collect(),
        poll_interval_secs: state.service.config().poll_interval_secs,
    }))
}

/// `POST /api/sessions/{id}/conversation/comments`: posts a new comment to
/// the PR's Conversation tab, published immediately (no pending-review
/// concept — docs/design.md §16 "Conversation"). Check order matches every
/// other write route in this module: session kind (no PR target → 404),
/// then body (empty/blank → 400), then GitHub. No head check — a
/// Conversation comment isn't anchored to a line the way a new review
/// comment is.
pub(crate) async fn post_conversation_comment(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<AddConversationCommentBody>,
) -> Result<Json<ConversationItemResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = pr_target(id, &session)?.number;

    if body.body.trim().is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "a comment body is required",
        ));
    }

    let (repo, token) = repo_and_token(&state, &session).await?;
    // `pull_request_node_id`, not `pull_request_review_state` (which
    // `post_comment` above reuses for `add_comment`'s `pullRequestId`) and
    // not `pull_request_conversation`: this route needs nothing but the
    // PR's node id for `addComment`'s `subjectId` — no head check, no
    // description, no existing items — so a parse failure in any of THOSE
    // reads' other fields can't turn a plain comment post into an unrelated
    // `502` (see `PULL_REQUEST_NODE_ID_QUERY`'s own doc).
    let pr_node_id = github::pull_request_node_id(&token, &repo.owner, &repo.name, number).await?;
    let item = github::add_issue_comment(&token, &pr_node_id, &body.body).await?;
    Ok(Json(item.into()))
}

/// Which kind of [`ConversationItem`] an edit or delete route targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConversationItemKind {
    Comment,
    Review,
}

/// Finds the item `id` of `kind` among the Conversation's items, only when
/// it is the viewer's own (`mine`). Reached through `read_own_conversation_item`
/// from both edit routes and `delete_conversation_comment`; a missing id, an id of the other kind
/// (a comment's id on the reviews route, or the reverse), and someone
/// else's item all give the same 404.
fn find_own_conversation_item<'a>(
    items: &'a [ConversationItem],
    kind: ConversationItemKind,
    id: &str,
) -> Result<&'a ConversationItem, ApiError> {
    items
        .iter()
        .find(|item| match (kind, item) {
            (ConversationItemKind::Comment, ConversationItem::Comment { id: i, mine, .. })
            | (ConversationItemKind::Review, ConversationItem::Review { id: i, mine, .. }) => {
                i == id && *mine
            }
            _ => false,
        })
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::NOT_FOUND,
                match kind {
                    ConversationItemKind::Comment => {
                        "comment not found in the conversation, or not yours"
                    }
                    ConversationItemKind::Review => {
                        "review not found in the conversation, or not yours"
                    }
                },
            )
        })
}

/// Re-reads the Conversation and returns the token with the `mine` item
/// `item_id` of `kind` ([`find_own_conversation_item`]; 404 otherwise).
/// Shared by the edit routes and the comment delete route: nothing is
/// written before this check passes.
async fn read_own_conversation_item(
    state: &AppState,
    session: &SessionRecord,
    number: u64,
    kind: ConversationItemKind,
    item_id: &str,
) -> Result<(String, ConversationItem), ApiError> {
    let (repo, token) = repo_and_token(state, session).await?;
    let conversation =
        github::pull_request_conversation(&token, &repo.owner, &repo.name, number).await?;
    let item = find_own_conversation_item(&conversation.items, kind, item_id)?.clone();
    Ok((token, item))
}

/// Replaces the `body` of a Comment/Review item.
fn with_body(mut item: ConversationItem, new_body: String) -> ConversationItem {
    match &mut item {
        ConversationItem::Review { body, .. } | ConversationItem::Comment { body, .. } => {
            *body = new_body;
        }
    }
    item
}

/// Shared body of the two Conversation edit routes (docs/design.md §16
/// "Conversation" "自分の項目の編集", #43). Check order: session kind
/// (no PR target → 404), body (blank → 400, before any GitHub call or
/// token), then the Conversation is re-read and the item must be a `mine`
/// item of `kind` ([`find_own_conversation_item`]; 404 otherwise) before
/// anything is written. No head check (editing moves nothing). The response
/// is the pre-read item with `body` replaced by the new body as received
/// (untrimmed) and `body_rendered` drawn from it — no post-mutation re-read.
async fn patch_conversation_item(
    state: AppState,
    id: i64,
    kind: ConversationItemKind,
    item_id: String,
    new_body: String,
) -> Result<Json<ConversationItemResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = pr_target(id, &session)?.number;

    if new_body.trim().is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "a comment body is required",
        ));
    }

    let (token, item) =
        read_own_conversation_item(&state, &session, number, kind, &item_id).await?;

    match kind {
        ConversationItemKind::Comment => {
            github::update_issue_comment(&token, &item_id, &new_body).await?
        }
        ConversationItemKind::Review => {
            github::update_review_body(&token, &item_id, &new_body).await?
        }
    }

    Ok(Json(with_body(item, new_body).into()))
}

/// `PATCH /api/sessions/{id}/conversation/comments/{comment_id}`: edits one
/// of the viewer's OWN Conversation comments (`updateIssueComment`); see
/// [`patch_conversation_item`] for the checks and the response.
pub(crate) async fn patch_conversation_comment(
    State(state): State<AppState>,
    AppPath((id, comment_id)): AppPath<(i64, String)>,
    AppJson(body): AppJson<UpdateCommentBody>,
) -> Result<Json<ConversationItemResponse>, ApiError> {
    patch_conversation_item(
        state,
        id,
        ConversationItemKind::Comment,
        comment_id,
        body.body,
    )
    .await
}

/// `DELETE /api/sessions/{id}/conversation/comments/{comment_id}`: deletes
/// one of the viewer's OWN Conversation comments (`deleteIssueComment`;
/// docs/design.md §16 "Conversation" "自分のコメントの削除", #232). Session
/// kind (no PR target → 404), then the Conversation is re-read and the id
/// must be a `mine` comment ([`find_own_conversation_item`]; a review's id,
/// someone else's, or an unknown id → 404) before anything is deleted. No
/// head check. GitHub's refusal is 422; success is 204.
pub(crate) async fn delete_conversation_comment(
    State(state): State<AppState>,
    AppPath((id, comment_id)): AppPath<(i64, String)>,
) -> Result<StatusCode, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = pr_target(id, &session)?.number;
    let (token, _) = read_own_conversation_item(
        &state,
        &session,
        number,
        ConversationItemKind::Comment,
        &comment_id,
    )
    .await?;
    github::delete_issue_comment(&token, &comment_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `PATCH /api/sessions/{id}/conversation/reviews/{review_id}`: edits the
/// body of one of the viewer's OWN reviews (`updatePullRequestReview`); see
/// [`patch_conversation_item`] for the checks and the response.
pub(crate) async fn patch_conversation_review(
    State(state): State<AppState>,
    AppPath((id, review_id)): AppPath<(i64, String)>,
    AppJson(body): AppJson<UpdateCommentBody>,
) -> Result<Json<ConversationItemResponse>, ApiError> {
    patch_conversation_item(
        state,
        id,
        ConversationItemKind::Review,
        review_id,
        body.body,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `poll_interval_secs` sits next to the threads in one flat object (§16 "他人のコメントの
    /// 自動取得").
    #[test]
    fn the_threads_response_carries_poll_interval_secs_in_one_flat_object() {
        let response = ThreadsResponse {
            head_sha: "0123456789abcdef0123456789abcdef01234567"
                .parse()
                .expect("sha"),
            last_review_at: Some("2026-10-15T00:00:00Z".to_string()),
            threads: Vec::new(),
            poll_interval_secs: 60,
        };
        let value = serde_json::to_value(&response).expect("serialize");
        assert_eq!(value["poll_interval_secs"], 60);
        assert_eq!(value["last_review_at"], "2026-10-15T00:00:00Z");
        assert_eq!(value["threads"], serde_json::json!([]));
        assert!(value.get("head_sha").is_some(), "value was: {value:?}");
    }

    /// `published_at` is passed through, null for a pending comment.
    #[test]
    fn the_thread_comment_response_carries_published_at_or_null() {
        let mut c = thread_comment("c1", false);
        let v = serde_json::to_value(ThreadCommentResponse::from(c.clone())).expect("serialize");
        assert_eq!(v["url"], "https://github.com/o/r/pull/1#discussion_rc1");
        assert_eq!(v["published_at"], "2026-09-28T00:00:05Z");
        c.pending = true;
        c.published_at = None;
        let v = serde_json::to_value(ThreadCommentResponse::from(c)).expect("serialize");
        assert!(v["published_at"].is_null());
    }

    /// `review_id` is passed through, null when GitHub reports no review.
    #[test]
    fn the_thread_comment_response_carries_review_id_or_null() {
        let mut c = thread_comment("c1", false);
        let v = serde_json::to_value(ThreadCommentResponse::from(c.clone())).expect("serialize");
        assert_eq!(v["review_id"], "PRR_1");
        c.review_id = None;
        let v = serde_json::to_value(ThreadCommentResponse::from(c)).expect("serialize");
        assert!(v["review_id"].is_null());
    }

    /// Same for the Conversation response.
    #[test]
    fn the_conversation_response_carries_poll_interval_secs_in_one_flat_object() {
        let response = ConversationInfo {
            description: ConversationDescriptionResponse::from(
                serpiff_core::github::ConversationDescription {
                    author: ThreadAuthor {
                        login: "alice".to_string(),
                        avatar_url: "u".to_string(),
                        bot: false,
                    },
                    created_at: "2026-09-28T00:00:00Z".to_string(),
                    body: String::new(),
                },
            ),
            items: Vec::new(),
            poll_interval_secs: 60,
        };
        let value = serde_json::to_value(&response).expect("serialize");
        assert_eq!(value["poll_interval_secs"], 60);
        assert_eq!(value["items"], serde_json::json!([]));
        assert!(value.get("description").is_some(), "value was: {value:?}");
    }

    fn thread_comment(id: &str, mine: bool) -> ThreadComment {
        ThreadComment {
            id: id.to_string(),
            author: ThreadAuthor {
                login: "alice".to_string(),
                avatar_url: "u".to_string(),
                bot: false,
            },
            created_at: "2026-09-28T00:00:00Z".to_string(),
            body: "b".to_string(),
            pending: false,
            mine,
            published_at: Some("2026-09-28T00:00:05Z".to_string()),
            review_id: Some("PRR_1".to_string()),
            url: format!("https://github.com/o/r/pull/1#discussion_r{id}"),
        }
    }

    fn thread(id: &str, comments: Vec<ThreadComment>) -> Thread {
        Thread {
            id: id.to_string(),
            path: "a.go".to_string(),
            subject: CommentSubject::Line,
            side: Some(DiffSide::Right),
            line: Some(1),
            start_line: None,
            original_line: Some(1),
            outdated: false,
            resolved: false,
            resolved_by: None,
            can_resolve: true,
            comments,
        }
    }

    #[test]
    fn find_own_thread_comment_finds_my_comment_in_a_file_thread() {
        let mut t = thread("PRRT_file", vec![thread_comment("PRRC_1", true)]);
        t.subject = CommentSubject::File;
        t.side = None;
        t.line = None;
        t.original_line = None;
        let threads = [t];
        assert!(find_own_thread_comment(&threads, "PRRT_file", "PRRC_1").is_ok());
    }

    #[test]
    fn thread_response_serializes_a_file_thread_with_null_positions() {
        let mut t = thread("PRRT_file", vec![thread_comment("PRRC_1", true)]);
        t.subject = CommentSubject::File;
        t.side = None;
        t.line = None;
        t.original_line = None;
        let v = serde_json::to_value(ThreadResponse::from(t)).unwrap();
        assert_eq!(v["subject"], "file");
        for k in ["side", "line", "start_line", "original_line"] {
            assert!(v[k].is_null(), "{k}");
        }
    }

    #[test]
    fn find_own_thread_comment_accepts_only_my_comment_in_that_thread() {
        let threads = vec![
            thread(
                "T1",
                vec![thread_comment("C1", true), thread_comment("C2", false)],
            ),
            thread("T2", vec![thread_comment("C3", true)]),
        ];
        let found = find_own_thread_comment(&threads, "T1", "C1").expect("mine");
        assert_eq!(found.id, "C1");
        // Someone else's comment.
        assert!(find_own_thread_comment(&threads, "T1", "C2").is_err());
        // Right comment, wrong thread.
        assert!(find_own_thread_comment(&threads, "T1", "C3").is_err());
        // Unknown thread / comment.
        assert!(find_own_thread_comment(&threads, "T9", "C1").is_err());
        assert!(find_own_thread_comment(&threads, "T1", "C9").is_err());
    }

    fn conv_comment(id: &str, mine: bool) -> ConversationItem {
        ConversationItem::Comment {
            id: id.to_string(),
            author: ThreadAuthor {
                login: "alice".to_string(),
                avatar_url: "u".to_string(),
                bot: false,
            },
            created_at: "2026-09-28T00:00:00Z".to_string(),
            body: "b".to_string(),
            mine,
        }
    }

    fn conv_review(id: &str, mine: bool) -> ConversationItem {
        ConversationItem::Review {
            id: id.to_string(),
            state: serpiff_core::github::ConversationReviewState::Commented,
            author: ThreadAuthor {
                login: "alice".to_string(),
                avatar_url: "u".to_string(),
                bot: false,
            },
            submitted_at: "2026-09-28T00:00:00Z".to_string(),
            body: "b".to_string(),
            mine,
        }
    }

    #[test]
    fn find_own_conversation_item_accepts_only_my_item_of_the_right_kind() {
        use ConversationItemKind::{Comment, Review};
        let items = vec![
            conv_comment("IC_1", true),
            conv_comment("IC_2", false),
            conv_review("PRR_1", true),
            conv_review("PRR_2", false),
        ];
        let found = find_own_conversation_item(&items, Comment, "IC_1").expect("mine");
        assert!(matches!(found, ConversationItem::Comment { id, .. } if id == "IC_1"));
        let found = find_own_conversation_item(&items, Review, "PRR_1").expect("mine");
        assert!(matches!(found, ConversationItem::Review { id, .. } if id == "PRR_1"));
        // Someone else's.
        assert!(find_own_conversation_item(&items, Comment, "IC_2").is_err());
        assert!(find_own_conversation_item(&items, Review, "PRR_2").is_err());
        // Right id, wrong kind.
        assert!(find_own_conversation_item(&items, Review, "IC_1").is_err());
        assert!(find_own_conversation_item(&items, Comment, "PRR_1").is_err());
        // Unknown id.
        assert!(find_own_conversation_item(&items, Comment, "IC_9").is_err());
        assert!(find_own_conversation_item(&items, Review, "PRR_9").is_err());
    }

    #[test]
    fn with_body_replaces_the_body_of_either_variant_untrimmed() {
        let c = with_body(conv_comment("IC_1", true), " new \n".to_string());
        assert!(matches!(c, ConversationItem::Comment { body, .. } if body == " new \n"));
        let r = with_body(conv_review("PRR_1", true), "x".to_string());
        assert!(matches!(r, ConversationItem::Review { body, .. } if body == "x"));
    }

    /// Pins `ConversationItemResponse`'s JSON shape for both variants:
    /// `#[serde(flatten)]` over `github::ConversationItem` must keep `type`/
    /// `state`/… at the TOP level (not nested under an `item` key), with
    /// `body_rendered` sitting alongside `body` at that same level — the
    /// regression `PendingCommentResponse` already guards against for its
    /// own struct, now for `ConversationItemResponse`'s enum.
    #[test]
    fn conversation_item_response_flattens_type_and_state_alongside_body_rendered() {
        let author = ThreadAuthor {
            login: "alice".to_string(),
            avatar_url: "u".to_string(),
            bot: false,
        };

        let review = ConversationItemResponse::from(ConversationItem::Review {
            id: "PRR_1".to_string(),
            state: serpiff_core::github::ConversationReviewState::Approved,
            author: author.clone(),
            submitted_at: "2026-09-28T00:00:00Z".to_string(),
            body: "looks good".to_string(),
            mine: false,
        });
        let value = serde_json::to_value(&review).expect("serialize");
        assert_eq!(value["type"], "review");
        assert_eq!(value["id"], "PRR_1");
        assert_eq!(value["state"], "approved");
        assert_eq!(value["body"], "looks good");
        assert!(value.get("body_rendered").is_some(), "value was: {value:?}");
        assert!(value.get("item").is_none(), "must be flattened: {value:?}");

        let comment = ConversationItemResponse::from(ConversationItem::Comment {
            id: "IC_1".to_string(),
            author,
            created_at: "2026-09-28T00:00:00Z".to_string(),
            body: "hi".to_string(),
            mine: true,
        });
        let value = serde_json::to_value(&comment).expect("serialize");
        assert_eq!(value["type"], "comment");
        assert_eq!(value["id"], "IC_1");
        assert_eq!(value["body"], "hi");
        assert!(value.get("body_rendered").is_some(), "value was: {value:?}");
        assert!(value.get("item").is_none(), "must be flattened: {value:?}");
    }
}
