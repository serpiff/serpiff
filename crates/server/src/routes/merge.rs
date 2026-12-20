//! `GET`/`POST /api/sessions/{id}/merge`, `.../close`, `.../reopen`,
//! `.../delete-branch`: reads a pull request's merge box from GitHub and
//! merges, closes, reopens it or deletes its head branch — docs/design.md
//! §16 "マージと close", docs/github-api.md §12; `.../ready` and `.../draft`
//! switch draft ⇄ ready for review (§68, docs/github-api.md §24). A
//! `local_branch` session works on its `branch_pr` (§68 "PR の対象の解決").
//!
//! Like the review routes, nothing here goes through the syncer: the dialog
//! reads when it opens and writes when the reader sends. Every route checks
//! the session kind first, then its input, then calls GitHub.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use serpiff_core::git::Sha;
use serpiff_core::github::{
    self, BranchPrState, MergeAsyncOutcome, MergeMessage, MergeMethod, MergeState, MutationOutcome,
    PrState, StackInfo,
};
use serpiff_core::store::{RepoRecord, SessionId, SessionKind, SessionRecord};

use super::sessions::repo_and_token;
use super::{PrTarget, load_session, pr_target};
use crate::error::{ApiError, AppJson, AppPath};
use crate::state::{AppState, Event};

/// Response of the seven routes: the merge box as GitHub reports it right now.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct MergeInfo {
    state: PrState,
    is_draft: bool,
    mergeable: Option<String>,
    merge_state_status: Option<String>,
    review_decision: Option<String>,
    checks_state: Option<String>,
    /// The pull request's head as the session knows it ([`PrTarget`]) — what
    /// `POST merge` passes as `sha`.
    head_sha: Sha,
    /// Whether GitHub's `headRefOid` equals `head_sha`.
    head_matches: bool,
    /// A `local_branch` session whose own `head_sha` (the worktree branch's
    /// tip) differs from the PR's head; always false for a `pull_request`.
    local_head_differs: bool,
    /// `baseRefName`.
    base_ref_name: String,
    /// `viewerCanUpdate`: whether the draft ⇄ ready switch is offered.
    can_update: bool,
    methods: Vec<MergeMethod>,
    default_method: Option<MergeMethod>,
    messages: Messages,
    delete_branch_on_merge: bool,
    can_merge: bool,
    can_close: bool,
    can_reopen: bool,
    can_delete_branch: bool,
    head_branch: Option<String>,
    merge_queue: bool,
    merge_commit_sha: Option<String>,
    /// The stack this pull request is in (docs/design.md §16 "stack の PR と
    /// 非同期のマージ"); null when it is in none.
    stack: Option<Stack>,
}

#[derive(Debug, Clone, Serialize)]
struct Stack {
    number: u64,
    position: u32,
    size: u32,
    /// The open pull requests below this one, the one right below first.
    below: Vec<StackBelow>,
}

#[derive(Debug, Clone, Serialize)]
struct StackBelow {
    number: u64,
    title: String,
    is_draft: bool,
    head_sha: String,
}

impl From<&StackInfo> for Stack {
    fn from(s: &StackInfo) -> Self {
        Stack {
            number: s.number,
            position: s.position,
            size: s.size,
            below: s
                .below
                .iter()
                .map(|b| StackBelow {
                    number: b.number,
                    title: b.title.clone(),
                    is_draft: b.is_draft,
                    head_sha: b.head_sha.clone(),
                })
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
struct Messages {
    merge: MergeMessage,
    squash: MergeMessage,
}

/// Whether the worktree branch's tip differs from the PR's head: only for a
/// `local_branch` session. `tip` is the branch's tip read now
/// ([`local_branch_tip`]); the stored head (which only the poller moves) stands
/// in when it could not be read. The direction of the gap (commits not pushed,
/// or a branch behind the PR) is not told. Pure.
fn local_head_differs(session: &SessionRecord, tip: Option<&Sha>, pr_head: &Sha) -> bool {
    let SessionKind::LocalBranch { name } = &session.kind else {
        return false;
    };
    match tip {
        Some(tip) => tip != pr_head,
        // The stored head is the session's branch's: it says nothing of another branch the PR was
        // looked up for (Issue #1512), so the gap is not known.
        None if session.branch_pr_branch.as_ref().is_some_and(|b| b != name) => false,
        None => &session.head_sha != pr_head,
    }
}

/// The tip of a `local_branch` session's branch, read now the way the poller
/// reads it (`branch_sha`). `None` for a pull request session or when it cannot
/// be read.
async fn local_branch_tip(state: &AppState, session: &SessionRecord) -> Option<Sha> {
    let SessionKind::LocalBranch { name } = &session.kind else {
        return None;
    };
    // The branch the PR was looked up for: another one than the session's while a Develop clone has
    // checked out a different branch (Issue #1512; NULL is the session's own).
    let name = session.branch_pr_branch.as_ref().unwrap_or(name).clone();
    let repo_id = session.repo_id;
    crate::blocking(&state.service, move |service| {
        let repo = service
            .store()
            .get_repo(repo_id)?
            .ok_or(serpiff_core::Error::NotFound("repo", repo_id.0))?;
        serpiff_core::git::Repo::open(&repo.path)?.branch_sha(&name)
    })
    .await
    .ok()
}

/// Builds the response from a GitHub read and the PR's head. Pure.
fn merge_info(read: &MergeState, pr_head: &Sha, local_head_differs: bool) -> MergeInfo {
    MergeInfo {
        state: read.state,
        is_draft: read.is_draft,
        mergeable: read.mergeable.clone(),
        merge_state_status: read.merge_state_status.clone(),
        review_decision: read.review_decision.clone(),
        checks_state: read.checks_state.clone(),
        head_sha: pr_head.clone(),
        head_matches: read.head_sha == *pr_head,
        local_head_differs,
        base_ref_name: read.base_ref_name.clone(),
        can_update: read.viewer_can_update,
        methods: read.methods(),
        default_method: read.default_method(),
        messages: Messages {
            merge: read.merge_message.clone(),
            squash: read.squash_message.clone(),
        },
        delete_branch_on_merge: read.delete_branch_on_merge,
        can_merge: read.can_merge(),
        can_close: read.viewer_can_close,
        can_reopen: read.viewer_can_reopen,
        can_delete_branch: read.viewer_can_delete_head_ref,
        head_branch: read.head_ref.as_ref().map(|r| r.name.clone()),
        merge_queue: read.merge_queue,
        merge_commit_sha: read.merge_commit_sha.clone(),
        stack: read.stack.as_ref().map(Stack::from),
    }
}

/// Body of `POST /api/sessions/{id}/merge`.
#[derive(Debug, Deserialize)]
pub(crate) struct MergeBody {
    method: MergeMethod,
    /// The head the dialog showed ("Merges <sha>"). Required, but checked
    /// after the session kind (a `local_branch` is 404 whatever the body).
    #[serde(default)]
    head_sha: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    body: Option<String>,
}

/// Checks the input of `POST merge` and returns the `(title, body)` to send:
/// a squash or merge commit needs a title that is not only whitespace (400);
/// a rebase sends neither. Pure so it is unit-tested without a GitHub call.
fn commit_message_to_send(body: &MergeBody) -> Result<(Option<&str>, Option<&str>), ApiError> {
    if body.method == MergeMethod::Rebase {
        return Ok((None, None));
    }
    let title = body.title.as_deref().unwrap_or("");
    if title.trim().is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "a commit title is required for this merge method",
        ));
    }
    Ok((Some(title), body.body.as_deref()))
}

/// The head the reader was shown must be the PR's head now: a moved
/// head is 409 `head_moved` (like a Viewed mark against a moved head, §6),
/// without a GitHub call. A missing or malformed sha is 400. Pure.
fn check_shown_head(body: &MergeBody, pr_head: &Sha) -> Result<(), ApiError> {
    let shown = body
        .head_sha
        .as_deref()
        .and_then(|s| s.parse::<Sha>().ok())
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "head_sha must be the 40-character sha the dialog showed",
            )
        })?;
    if shown != *pr_head {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "the pull request's head moved since the dialog showed it",
        )
        .with_code("head_moved"));
    }
    Ok(())
}

/// Reads the merge box (always fresh), with the token it was read with.
async fn read_merge_state(
    state: &AppState,
    session: &SessionRecord,
    number: u64,
) -> Result<(String, MergeState), ApiError> {
    let (repo, token) = repo_and_token(state, session.repo_id).await?;
    let read = read_merge_state_with(state, &repo, &token, number).await?;
    Ok((token, read))
}

/// [`read_merge_state`] for a caller that already has the repo and token.
async fn read_merge_state_with(
    state: &AppState,
    repo: &RepoRecord,
    token: &str,
    number: u64,
) -> Result<MergeState, ApiError> {
    Ok(match &state.github_api_override {
        Some(o) => {
            github::merge_state_at(&o.graphql_url, token, &repo.owner, &repo.name, number).await?
        }
        None => github::merge_state(token, &repo.owner, &repo.name, number).await?,
    })
}

/// The `branch_pr` state a PR state and draft flag make.
fn branch_pr_state(new: PrState, is_draft: bool) -> BranchPrState {
    match new {
        PrState::Merged => BranchPrState::Merged,
        PrState::Closed => BranchPrState::Closed,
        PrState::Open if is_draft => BranchPrState::Draft,
        PrState::Open => BranchPrState::Open,
    }
}

/// Writes `new` to the session's `pr_state` (a `pull_request` session) or to
/// its `branch_pr` state (a `local_branch` one; `is_draft` tells open from
/// draft) and, if it changed, sends `session_updated`. A session that has
/// just become merged is never polled again, so its `poll_error` (which would
/// otherwise keep the header banner for good) is cleared first.
async fn record_state(
    state: &AppState,
    session: &SessionRecord,
    target: &PrTarget,
    new: PrState,
    is_draft: bool,
) {
    let id = session.id;
    let changed = match session.kind {
        SessionKind::PullRequest { .. } => crate::store_pr_state(state, id, new, is_draft).await,
        SessionKind::LocalBranch { .. } => {
            crate::store_branch_pr_state(state, id, target.number, branch_pr_state(new, is_draft))
                .await
        }
    };
    if changed {
        // A branch keeps being polled as a branch, so only a `pull_request`
        // session has its `poll_error` cleared.
        if new == PrState::Merged && matches!(session.kind, SessionKind::PullRequest { .. }) {
            crate::record_poll_error(state, id, None).await;
        }
        let _ = state.events.send(Event::SessionUpdated { session_id: id });
    }
}

/// For a `local_branch` session: GitHub's head of the PR is the truth, so
/// when it differs from the stored `branch_pr.head_sha` the row is brought up
/// to it (what the patrol writes too; §68) and `session_updated` is sent.
/// Returns the target with the head to answer with.
async fn sync_pr_head(
    state: &AppState,
    session: &SessionRecord,
    target: &PrTarget,
    github_head: &Sha,
) -> PrTarget {
    if matches!(session.kind, SessionKind::PullRequest { .. }) || *github_head == target.head_sha {
        return target.clone();
    }
    if crate::store_branch_pr_head(state, session.id, target.number, github_head.to_string()).await
    {
        let _ = state.events.send(Event::SessionUpdated {
            session_id: session.id,
        });
    }
    PrTarget {
        number: target.number,
        head_sha: github_head.clone(),
    }
}

/// The merge box to answer with when the read after a successful mutation
/// failed: the read from before the mutation, with what the mutation itself
/// reported put in (`state`, the merge commit), and for a deleted branch no
/// head ref. Pure so it is unit-tested without a GitHub call.
fn read_after_mutation(
    before: &MergeState,
    outcome: &MutationOutcome,
    branch_deleted: bool,
) -> MergeState {
    let mut read = before.clone();
    if let Some(s) = outcome.state {
        read.state = s;
    }
    if read.merge_commit_sha.is_none() {
        read.merge_commit_sha = outcome.merge_commit_sha.clone();
    }
    if branch_deleted {
        read.head_ref = None;
        read.viewer_can_delete_head_ref = false;
    }
    read
}

/// A merged pull request cannot be unmerged, so once the session's stored
/// state is `merged` the answer says merged even when GitHub's read, taken a
/// moment after the merge, still says open. `merge_commit_sha` stays as read.
fn with_stored_merged(mut read: MergeState, stored: Option<PrState>) -> MergeState {
    if stored == Some(PrState::Merged) {
        read.state = PrState::Merged;
    }
    read
}

/// The session's stored state of the PR as of now (after the state was
/// recorded): `pr_state`, or for a `local_branch` session the `branch_pr`
/// state as a [`PrState`].
async fn stored_state(state: &AppState, id: SessionId) -> Option<PrState> {
    let session = load_session(state, id).await.ok()?;
    match session.kind {
        SessionKind::PullRequest { .. } => session.pr_state,
        SessionKind::LocalBranch { .. } => session.branch_pr.map(|pr| match pr.state {
            BranchPrState::Open | BranchPrState::Draft => PrState::Open,
            BranchPrState::Closed => PrState::Closed,
            BranchPrState::Merged => PrState::Merged,
        }),
    }
}

/// The tail of every route. Reads, records the state, and builds the response.
/// A mutation that already succeeded on GitHub is never reported as a
/// failure: its own reported state is recorded first and wins over the read
/// after it (which can still be a moment stale and would turn merged back
/// into open); if that read fails the answer is built from the read before
/// the mutation ([`read_after_mutation`]).
async fn respond(
    state: &AppState,
    session: &SessionRecord,
    target: &PrTarget,
    mutation: Option<(&MergeState, MutationOutcome, bool)>,
    // The draft state a successful draft switch has just made, which a read a
    // moment after may not show yet.
    switched_draft: Option<bool>,
) -> Result<Json<MergeInfo>, ApiError> {
    if let Some((before, outcome, _)) = &mutation
        && let Some(new) = outcome.state
    {
        record_state(state, session, target, new, before.is_draft).await;
    }
    match read_merge_state(state, session, target.number).await {
        Ok((_token, mut read)) => {
            if let Some(d) = switched_draft {
                read.is_draft = d;
            }
            let target = &sync_pr_head(state, session, target, &read.head_sha).await;
            let tip = local_branch_tip(state, session).await;
            let differs = local_head_differs(session, tip.as_ref(), &target.head_sha);
            let reported = mutation
                .as_ref()
                .filter(|(_, outcome, _)| outcome.state.is_some());
            let read = match reported {
                // The mutation's own report decides the state.
                Some((_, outcome, _)) => read_after_mutation(&read, outcome, false),
                None => {
                    record_state(state, session, target, read.state, read.is_draft).await;
                    read
                }
            };
            let read = with_stored_merged(read, stored_state(state, session.id).await);
            Ok(Json(merge_info(&read, &target.head_sha, differs)))
        }
        Err(e) => {
            let Some((before, outcome, branch_deleted)) = mutation else {
                return Err(e);
            };
            tracing::warn!(
                error = %e.message(),
                session_id = session.id.0,
                "merge: the mutation succeeded but reading the merge box again failed; answering from the earlier read"
            );
            let target = &sync_pr_head(state, session, target, &before.head_sha).await;
            let tip = local_branch_tip(state, session).await;
            let differs = local_head_differs(session, tip.as_ref(), &target.head_sha);
            let read = read_after_mutation(before, &outcome, branch_deleted);
            if outcome.state.is_none() {
                // E.g. the draft switch: `before` already carries the new
                // `is_draft`, which the `branch_pr` state follows.
                record_state(state, session, target, read.state, read.is_draft).await;
            }
            let read = with_stored_merged(read, stored_state(state, session.id).await);
            Ok(Json(merge_info(&read, &target.head_sha, differs)))
        }
    }
}

/// `GET /api/sessions/{id}/merge`: never cached.
pub(crate) async fn get_merge(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<MergeInfo>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let target = pr_target(id, &session)?;
    respond(&state, &session, &target, None, None).await
}

/// `POST /api/sessions/{id}/merge`: merges through GitHub's asynchronous merge
/// API with `sha` = the PR's head ([`PrTarget`]), which the body's `head_sha` (what
/// the dialog showed) must equal, so a head the reader has not seen is never
/// merged. Waits for the result (docs/design.md §16 "stack の PR と非同期の
/// マージ").
pub(crate) async fn post_merge(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<MergeBody>,
) -> Result<Json<MergeInfo>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let target = pr_target(id, &session)?;
    let (title, commit_body) = commit_message_to_send(&body)?;
    check_shown_head(&body, &target.head_sha)?;

    let (repo, token) = repo_and_token(&state, session.repo_id).await?;
    let read = read_merge_state_with(&state, &repo, &token, target.number).await?;
    let outcome = match &state.github_api_override {
        Some(o) => {
            github::merge_pull_request_async_at(
                &o.base_url,
                &token,
                &repo.owner,
                &repo.name,
                target.number,
                body.method,
                &target.head_sha,
                title,
                commit_body,
                o.merge_wait,
            )
            .await?
        }
        None => {
            github::merge_pull_request_async(
                &token,
                &repo.owner,
                &repo.name,
                target.number,
                body.method,
                &target.head_sha,
                title,
                commit_body,
            )
            .await?
        }
    };
    let outcome = match outcome {
        MergeAsyncOutcome::Merged { sha } => MutationOutcome {
            state: Some(PrState::Merged),
            merge_commit_sha: sha,
        },
        // Queued, not merged: the state stays whatever GitHub reads.
        MergeAsyncOutcome::Enqueued => MutationOutcome::default(),
        MergeAsyncOutcome::Failed { message } => {
            return Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, message));
        }
        MergeAsyncOutcome::AlreadyInProgress => {
            return Err(ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "A merge of this pull request is already in progress on GitHub.",
            )
            .with_code("merge_in_progress"));
        }
        MergeAsyncOutcome::TimedOut => {
            return Err(ApiError::new(
                StatusCode::GATEWAY_TIMEOUT,
                "GitHub accepted the merge but has not finished it yet. Check again in a moment.",
            ));
        }
    };
    respond(
        &state,
        &session,
        &target,
        Some((&read, outcome, false)),
        None,
    )
    .await
}

/// `POST /api/sessions/{id}/close`.
pub(crate) async fn post_close(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<MergeInfo>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let target = pr_target(id, &session)?;

    let (token, read) = read_merge_state(&state, &session, target.number).await?;
    let outcome = match &state.github_api_override {
        Some(o) => github::close_pull_request_at(&o.graphql_url, &token, &read.node_id).await?,
        None => github::close_pull_request(&token, &read.node_id).await?,
    };
    respond(
        &state,
        &session,
        &target,
        Some((&read, outcome, false)),
        None,
    )
    .await
}

/// `POST /api/sessions/{id}/reopen`.
pub(crate) async fn post_reopen(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<MergeInfo>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let target = pr_target(id, &session)?;

    let (token, read) = read_merge_state(&state, &session, target.number).await?;
    let outcome = match &state.github_api_override {
        Some(o) => github::reopen_pull_request_at(&o.graphql_url, &token, &read.node_id).await?,
        None => github::reopen_pull_request(&token, &read.node_id).await?,
    };
    respond(
        &state,
        &session,
        &target,
        Some((&read, outcome, false)),
        None,
    )
    .await
}

/// `POST /api/sessions/{id}/ready`: `markPullRequestReadyForReview`
/// (docs/design.md §68). Usable on a `pull_request` session as well.
pub(crate) async fn post_ready(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<MergeInfo>, ApiError> {
    switch_draft(state, id, false).await
}

/// `POST /api/sessions/{id}/draft`: `convertPullRequestToDraft`.
pub(crate) async fn post_draft(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<MergeInfo>, ApiError> {
    switch_draft(state, id, true).await
}

/// The two draft ⇄ ready routes: GitHub's refusal is 422 with its first
/// message; a null node without an error (already a draft) is done. The
/// answer is the merge box read again; `before` carries the new `is_draft`
/// for the case where that read fails.
async fn switch_draft(
    state: AppState,
    id: i64,
    to_draft: bool,
) -> Result<Json<MergeInfo>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let target = pr_target(id, &session)?;

    let (token, mut read) = read_merge_state(&state, &session, target.number).await?;
    let outcome = match (&state.github_api_override, to_draft) {
        (Some(o), false) => {
            github::mark_pull_request_ready_at(&o.graphql_url, &token, &read.node_id).await?
        }
        (Some(o), true) => {
            github::convert_pull_request_to_draft_at(&o.graphql_url, &token, &read.node_id).await?
        }
        (None, false) => github::mark_pull_request_ready(&token, &read.node_id).await?,
        (None, true) => github::convert_pull_request_to_draft(&token, &read.node_id).await?,
    };
    read.is_draft = to_draft;
    respond(
        &state,
        &session,
        &target,
        Some((&read, outcome, false)),
        Some(to_draft),
    )
    .await
}

/// `POST /api/sessions/{id}/delete-branch`: deletes the freshly read
/// `headRef`; 404 when there is none (already deleted). The branch is deleted
/// even if it was pushed to since, as on GitHub's own page.
pub(crate) async fn post_delete_branch(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<MergeInfo>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let target = pr_target(id, &session)?;

    let (token, read) = read_merge_state(&state, &session, target.number).await?;
    let Some(head_ref) = &read.head_ref else {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "the head branch no longer exists",
        ));
    };
    let outcome = match &state.github_api_override {
        Some(o) => github::delete_ref_at(&o.graphql_url, &token, &head_ref.id).await?,
        None => github::delete_ref(&token, &head_ref.id).await?,
    };
    respond(
        &state,
        &session,
        &target,
        Some((&read, outcome, true)),
        None,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(method: MergeMethod, title: Option<&str>, text: Option<&str>) -> MergeBody {
        MergeBody {
            method,
            head_sha: None,
            title: title.map(str::to_string),
            body: text.map(str::to_string),
        }
    }

    #[test]
    fn the_shown_head_must_be_the_sessions_head() {
        let head: Sha = "a".repeat(40).parse().unwrap();
        let with = |sha: Option<&str>| MergeBody {
            head_sha: sha.map(str::to_string),
            ..body(MergeMethod::Rebase, None, None)
        };
        assert!(check_shown_head(&with(Some(&"a".repeat(40))), &head).is_ok());
        // Uppercase hex is the same sha.
        assert!(check_shown_head(&with(Some(&"A".repeat(40))), &head).is_ok());
        for bad in [None, Some("abc"), Some(&*"g".repeat(40))] {
            let err = check_shown_head(&with(bad), &head).unwrap_err();
            assert_eq!(err.status(), StatusCode::BAD_REQUEST, "{bad:?}");
        }
        let err = check_shown_head(&with(Some(&"b".repeat(40))), &head).unwrap_err();
        assert_eq!(err.status(), StatusCode::CONFLICT);
    }

    #[test]
    fn squash_and_merge_need_a_title_that_is_not_blank() {
        for method in [MergeMethod::Squash, MergeMethod::Merge] {
            for title in [None, Some(""), Some("  \n\t")] {
                let err = commit_message_to_send(&body(method, title, None))
                    .expect_err("blank title is refused");
                assert_eq!(err.status(), StatusCode::BAD_REQUEST);
            }
        }
    }

    #[test]
    fn a_title_and_body_are_sent_as_received() {
        let b = body(MergeMethod::Squash, Some(" T "), Some("B\n"));
        assert_eq!(
            commit_message_to_send(&b).unwrap(),
            (Some(" T "), Some("B\n"))
        );
        let b = body(MergeMethod::Merge, Some("T"), None);
        assert_eq!(commit_message_to_send(&b).unwrap(), (Some("T"), None));
    }

    #[test]
    fn rebase_sends_neither_and_needs_no_title() {
        let b = body(MergeMethod::Rebase, Some("T"), Some("B"));
        assert_eq!(commit_message_to_send(&b).unwrap(), (None, None));
        let b = body(MergeMethod::Rebase, None, None);
        assert_eq!(commit_message_to_send(&b).unwrap(), (None, None));
    }

    fn a_read() -> MergeState {
        MergeState {
            node_id: "PR_1".into(),
            state: PrState::Open,
            is_draft: false,
            mergeable: None,
            merge_state_status: None,
            review_decision: None,
            checks_state: None,
            head_sha: "a".repeat(40).parse().unwrap(),
            head_ref: Some(github::HeadRef {
                id: "REF_1".into(),
                name: "b".into(),
            }),
            merge_commit_sha: None,
            viewer_can_close: true,
            viewer_can_update: true,
            base_ref_name: "main".into(),
            viewer_can_reopen: false,
            viewer_can_delete_head_ref: true,
            merge_queue: false,
            merge_message: MergeMessage::default(),
            squash_message: MergeMessage::default(),
            merge_commit_allowed: true,
            squash_merge_allowed: true,
            rebase_merge_allowed: true,
            viewer_default_method: None,
            delete_branch_on_merge: false,
            viewer_permission: Some("ADMIN".into()),
            rule_allowed_methods: Vec::new(),
            requires_linear_history: false,
            stack: None,
        }
    }

    #[test]
    fn the_fallback_read_takes_the_state_and_merge_commit_the_mutation_reported() {
        let outcome = MutationOutcome {
            state: Some(PrState::Merged),
            merge_commit_sha: Some("abc".into()),
        };
        let read = read_after_mutation(&a_read(), &outcome, false);
        assert_eq!(read.state, PrState::Merged);
        assert_eq!(read.merge_commit_sha.as_deref(), Some("abc"));
        assert!(read.head_ref.is_some());
    }

    #[test]
    fn a_stale_read_after_the_mutation_does_not_turn_merged_back_into_open() {
        let outcome = MutationOutcome {
            state: Some(PrState::Merged),
            merge_commit_sha: Some("abc".into()),
        };
        // The read says open, without a merge commit.
        let read = read_after_mutation(&a_read(), &outcome, false);
        assert_eq!(read.state, PrState::Merged);
        assert_eq!(read.merge_commit_sha.as_deref(), Some("abc"));
        // A merge commit the read already has is kept.
        let mut fresh = a_read();
        fresh.merge_commit_sha = Some("def".into());
        assert_eq!(
            read_after_mutation(&fresh, &outcome, false)
                .merge_commit_sha
                .as_deref(),
            Some("def")
        );
    }

    #[test]
    fn the_fallback_read_after_a_branch_deletion_has_no_head_branch() {
        let read = read_after_mutation(&a_read(), &MutationOutcome::default(), true);
        assert_eq!(read.state, PrState::Open);
        assert!(read.head_ref.is_none());
        assert!(!read.viewer_can_delete_head_ref);
    }
}
