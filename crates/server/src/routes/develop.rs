//! The Develop mode's routes (docs/design.md §59, Issue #1093):
//! `POST /api/repos/{id}/develop` creates (or adopts) a worktree and
//! `GET /api/develop/status` tells what each worktree's Claude is doing.
//! Deleting one is the ordinary `DELETE /api/sessions/{id}`.

use std::path::PathBuf;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use serpiff_core::github::PrState;
use serpiff_core::session::{
    DevelopMoveAction, DevelopMovePlan, DevelopNote, DevelopPrFacts, DevelopRequest, DevelopTarget,
    DevelopTargetKind, display_path,
};
use serpiff_core::store::{RepoId, SessionId, SessionKind, SessionRecord, WorktreeMode};

use crate::claude_chat::ChatActivity;
use crate::error::{ApiError, AppJson, AppPath, AppQuery};
use crate::routes::sessions::{
    allow_session_processes, fetch_pull_request, repo_token_and_pull_request,
    stop_session_processes,
};
use crate::state::{AppState, Event};
use crate::{blocking, blocking_core};

/// Body of `POST /api/repos/{id}/develop`: `name` + `branch` (+ `base_ref`)
/// for a new worktree, or `existing_path` for one that is already there.
#[derive(Debug, Deserialize)]
pub(crate) struct DevelopBody {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    base_ref: Option<String>,
    #[serde(default)]
    existing_path: Option<PathBuf>,
    /// `true`: the repository's own clone (the default-branch row, docs/design.md §59).
    #[serde(default)]
    clone: Option<bool>,
    /// A pull request of this repository (Issue #1129); `name` is then optional.
    #[serde(default)]
    pr_number: Option<u64>,
}

/// What a body asks for; a pull request is looked up (async) before it becomes a request.
enum Parsed {
    Request(DevelopRequest),
    PullRequest { number: u64, name: Option<String> },
}

impl DevelopBody {
    fn parse(self) -> Result<Parsed, ApiError> {
        if let DevelopBody {
            pr_number: Some(number),
            name,
            branch: None,
            base_ref: None,
            existing_path: None,
            clone: None,
        } = self
        {
            return Ok(Parsed::PullRequest { number, name });
        }
        self.into_request().map(Parsed::Request)
    }

    fn into_request(self) -> Result<DevelopRequest, ApiError> {
        match self {
            DevelopBody {
                existing_path: Some(path),
                name: None,
                branch: None,
                base_ref: None,
                clone: None,
                pr_number: None,
            } => Ok(DevelopRequest::Existing { path }),
            DevelopBody {
                existing_path: None,
                name: None,
                branch: None,
                base_ref: None,
                clone: Some(true),
                pr_number: None,
            } => Ok(DevelopRequest::Clone),
            DevelopBody {
                existing_path: None,
                name: Some(name),
                branch: Some(branch),
                base_ref,
                clone: None,
                pr_number: None,
            } => Ok(DevelopRequest::New {
                name,
                branch,
                base_ref,
            }),
            _ => Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "send either `name` and `branch` (and `base_ref`), `pr_number` (and `name`), `existing_path`, or `clone: true`",
            )),
        }
    }
}

/// The session (flattened, like `POST /api/sessions`) plus the lines to tell
/// the user.
#[derive(Debug, Serialize)]
pub(crate) struct DevelopResponse {
    #[serde(flatten)]
    record: SessionRecord,
    notes: Vec<DevelopNote>,
}

/// The pull request `number` as a Develop request: the head branch of an open pull request of
/// this repository (docs/design.md §59 "`#<番号>`"). A fork's head is 400 `fork_pull_request`, a
/// closed or merged one 400 `pull_request_closed`; a PR that does not exist is GitHub's 404.
async fn develop_pull_request(
    state: &AppState,
    repo_id: RepoId,
    number: u64,
) -> Result<serpiff_core::github::PullRequest, ApiError> {
    let pr = match fetch_pull_request(state, repo_id, number).await {
        Ok(pr) => pr,
        // GitHub's 404: the pull request is not there (a repository that is not registered is another 404,
        // without this code).
        Err(serpiff_core::Error::Github { status: 404, .. }) => {
            return Err(ApiError::new(
                StatusCode::NOT_FOUND,
                format!("pull request #{number} was not found"),
            )
            .with_code("pull_request_not_found"));
        }
        Err(e) => return Err(e.into()),
    };
    if pr.cross_repository {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!(
                "pull request #{number} is from a fork, so it has no branch in this repository"
            ),
        )
        .with_code("fork_pull_request"));
    }
    if !pr.open {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("pull request #{number} is closed"),
        )
        .with_code("pull_request_closed"));
    }
    Ok(pr)
}

/// Query of `GET /api/repos/{id}/develop/target`: `branch` or `pr`, and the `name` the worktree
/// would get (optional, as in `POST`).
#[derive(Debug, Deserialize)]
pub(crate) struct TargetQuery {
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    pr: Option<u64>,
    #[serde(default)]
    name: Option<String>,
}

/// The pull request of a [`TargetResponse`].
#[derive(Debug, Serialize)]
pub(crate) struct TargetPullRequest {
    number: u64,
    title: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct TargetResponse {
    #[serde(flatten)]
    target: DevelopTarget,
    pull_request: Option<TargetPullRequest>,
    /// The path the worktree would be made at is taken (false when the kind is `worktree`).
    path_exists: bool,
    /// The session of the branch (a `local_branch` one, in Review or in Develop) that makes a `POST` a 409 with
    /// `existing_session_id` (`null`: none, and for the kind `worktree`).
    existing_session_id: Option<i64>,
}

/// `GET /api/repos/{id}/develop/target?branch=<name>` / `?pr=<number>`: what the New worktree
/// dialog's `Branch` input would do (docs/design.md §59 "事前の判定"), from the refs at hand
/// (no fetch), and what a `POST` that follows would fail with beforehand: the path in the way
/// (§59 "作成を裏で進める"). `name` that is invalid in form is a 400, like
/// the `POST`'s (not checked for a `worktree`, which the `POST` adopts whatever `name` says).
pub(crate) async fn target(
    State(state): State<AppState>,
    AppPath(repo_id): AppPath<i64>,
    AppQuery(query): AppQuery<TargetQuery>,
) -> Result<Json<TargetResponse>, ApiError> {
    let repo_id = RepoId(repo_id);
    let name = query.name;
    let (branch, pull_request) = match (query.branch, query.pr) {
        (Some(branch), None) => (branch, None),
        (None, Some(number)) => {
            let pr = develop_pull_request(&state, repo_id, number).await?;
            (
                pr.head_ref.clone(),
                Some(TargetPullRequest {
                    number: pr.number,
                    title: pr.title,
                }),
            )
        }
        _ => {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "send either `branch` or `pr`",
            ));
        }
    };
    let target_branch = branch.clone();
    let mut target = blocking(&state.service, move |service| {
        service.develop_target(repo_id, &target_branch)
    })
    .await?;
    // A pull request's head is never a new branch: it is fetched from `origin`.
    if pull_request.is_some() && target.kind == DevelopTargetKind::New {
        target.kind = DevelopTargetKind::RemoteBranch;
    }
    let is_worktree = target.kind == DevelopTargetKind::Worktree;
    let path_exists = if is_worktree {
        false
    } else {
        let (branch, name) = (branch.clone(), name.clone());
        blocking(&state.service, move |service| {
            service.develop_path_exists(repo_id, &branch, name.as_deref())
        })
        .await?
    };
    // These two are hints for the dialog: a failure to read them is not the target's failure (the
    // POST checks again).
    let existing_session_id = if is_worktree {
        None
    } else {
        let branch = branch.clone();
        match blocking(&state.service, move |service| {
            service.develop_existing_branch_session(repo_id, &branch)
        })
        .await
        {
            Ok(id) => id.map(|id| id.0),
            Err(e) => {
                tracing::warn!(error = ?e, "develop target: could not look for a session of the branch");
                None
            }
        }
    };
    Ok(Json(TargetResponse {
        target,
        pull_request,
        path_exists,
        existing_session_id,
    }))
}

/// `POST /api/repos/{id}/develop`.
///
/// Everything after the body is read runs in a task of its own and the answer waits for its end
/// (§59 "作成を裏で進める"): a dropped connection drops this handler's future, and the work after
/// `git worktree add` (the PR's badge) must not be lost with it.
pub(crate) async fn create(
    State(state): State<AppState>,
    AppPath(repo_id): AppPath<i64>,
    AppJson(body): AppJson<DevelopBody>,
) -> Result<Json<DevelopResponse>, ApiError> {
    let repo_id = RepoId(repo_id);
    let parsed = body.parse()?;
    let task_state = state.clone();
    let task = tokio::spawn(async move { create_in_task(task_state, repo_id, parsed).await });
    match task.await {
        Ok(result) => result.map(Json),
        Err(join_err) => Err(ApiError::from(serpiff_core::Error::Internal(format!(
            "the creation task ended unexpectedly: {join_err}"
        )))),
    }
}

async fn create_in_task(
    state: AppState,
    repo_id: RepoId,
    parsed: Parsed,
) -> Result<DevelopResponse, ApiError> {
    let mut from_pr = None;
    let request = match parsed {
        Parsed::Request(request) => request,
        Parsed::PullRequest { number, name } => {
            let pr = develop_pull_request(&state, repo_id, number).await?;
            let request = DevelopRequest::PullRequest {
                name,
                head_ref: pr.head_ref.clone(),
                base: pr.base_ref.clone(),
            };
            from_pr = Some(pr);
            request
        }
    };
    let mut created = blocking(&state.service, move |service| {
        service.create_develop(repo_id, request)
    })
    .await?;
    let id: SessionId = created.record.id;
    if created.created {
        // A session made from a pull request starts with its badge (docs/design.md §59 "作るときに
        // PR の印も書く"); the response carries it, so no `session_updated` is sent (the new session
        // is not announced either). A failure only logs: the next lookup writes it.
        if let Some(pr) = from_pr {
            let branch = match &created.record.kind {
                SessionKind::LocalBranch { name } => Some(name.clone()),
                _ => None,
            };
            if let Some(branch) = branch {
                created.record.branch_pr =
                    write_branch_pr_of_creation(&state, repo_id, id, &branch, pr).await;
            }
        }
        // The same bookkeeping as `POST /api/sessions`; neither may fail the
        // creation.
        if let Err(e) = blocking(&state.service, move |service| {
            service.mark_viewed_patterns_pending_if_auto(id)
        })
        .await
        {
            tracing::warn!(error = ?e, session_id = id.0, "develop: failed to mark the Viewed patterns pending");
        }
    } else {
        // An existing session joined the list: other windows refetch it.
        let _ = state.events.send(Event::SessionUpdated { session_id: id });
    }
    Ok(DevelopResponse {
        record: created.record,
        notes: created.notes,
    })
}

/// Writes the badge of a session just made from the open pull request `pr`; returns what was
/// stored (`None` when nothing was: the head is the default branch, the default branch cannot be
/// told, or the write failed).
async fn write_branch_pr_of_creation(
    state: &AppState,
    repo_id: RepoId,
    id: SessionId,
    branch: &str,
    pr: serpiff_core::github::PullRequest,
) -> Option<serpiff_core::store::BranchPr> {
    let repo = match blocking(&state.service, move |service| {
        service.store().get_repo(repo_id)
    })
    .await
    {
        Ok(Some(repo)) => repo,
        Ok(None) => return None,
        Err(e) => {
            tracing::warn!(error = ?e, session_id = id.0, "develop: failed to read the repository for the PR badge");
            return None;
        }
    };
    // Unknown (the clone is missing) writes nothing, like the lookup of the badge does.
    let default_branch = crate::promotion::default_branch_of(&repo).await?;
    if branch == default_branch {
        return None;
    }
    let branch_pr = serpiff_core::store::BranchPr {
        number: pr.number,
        title: pr.title.clone(),
        state: pr.branch_pr_state(),
        head_sha: Some(pr.head_sha.to_string()),
    };
    let to_store = branch_pr.clone();
    match blocking(&state.service, move |service| {
        service.store().set_branch_pr(id, Some(&to_store))
    })
    .await
    {
        Ok(true) => Some(branch_pr),
        // Not written (a promotion got there first, say): the next lookup decides.
        Ok(false) => None,
        Err(e) => {
            tracing::warn!(error = ?e, session_id = id.0, "develop: failed to write the PR badge");
            None
        }
    }
}

/// One entry of `GET /api/develop/status`: a chat of a Develop session.
#[derive(Debug, Serialize)]
pub(crate) struct DevelopStatus {
    session_id: i64,
    chat_id: i64,
    /// The chat's name (empty until its first message names it).
    title: String,
    /// `null`: no `claude` process.
    claude: Option<ChatActivity>,
    /// The worktree is being removed in the background (docs/design.md §59 "削除を裏で進める").
    removing: bool,
}

/// `GET /api/develop/status`: the chats of the Develop worktrees and what
/// each one's `claude` is doing (docs/design.md §59 "画面"), for the list's
/// rows. Every saved chat is listed, by session and chat id, also one with no
/// process; a session with no chat row yet is not (the web lists it as one
/// row and connects without a `chat`).
pub(crate) async fn status(
    State(state): State<AppState>,
) -> Result<Json<Vec<DevelopStatus>>, ApiError> {
    let chats = blocking(&state.service, |service| {
        service.store().list_develop_claude_chats()
    })
    .await?;
    let list = chats
        .into_iter()
        // Only a session's chats are listed (a bot's are not in `list_develop_claude_chats`).
        .filter_map(|chat| {
            let session_id = chat.session_id()?;
            Some(DevelopStatus {
                session_id: session_id.0,
                chat_id: chat.id.0,
                title: chat.title.unwrap_or_default(),
                claude: state.claude_chat.activity(session_id, chat.id),
                removing: state.removing_sessions.contains(session_id),
            })
        })
        .collect();
    Ok(Json(list))
}

/// Body of `PUT /api/develop/order` (docs/design.md §59 "カードと並べ替え"): either `repo_ids` (the
/// repository cards' order) or `repo_id` with `session_ids` (that repository's worktree cards' order).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct OrderBody {
    #[serde(default)]
    repo_ids: Option<Vec<i64>>,
    #[serde(default)]
    repo_id: Option<i64>,
    #[serde(default)]
    session_ids: Option<Vec<i64>>,
}

/// `PUT /api/develop/order`: stores the order of the Develop list's cards as `develop_position`s
/// (0, 1, 2, ... in the order given). Ids that are unknown, belong to another repository or are the
/// default-branch row's are ignored; what is not named keeps its position. 204; 400 for a body that
/// is neither shape; 404 for a `repo_id` that does not exist. Not on the outward listener (docs/design.md §91).
pub(crate) async fn put_order(
    State(state): State<AppState>,
    AppJson(body): AppJson<OrderBody>,
) -> Result<StatusCode, ApiError> {
    match body {
        OrderBody {
            repo_ids: Some(ids),
            repo_id: None,
            session_ids: None,
        } => {
            blocking(&state.service, move |service| {
                let ids: Vec<RepoId> = ids.into_iter().map(RepoId).collect();
                service.store().set_repo_develop_order(&ids)
            })
            .await?;
        }
        OrderBody {
            repo_ids: None,
            repo_id: Some(repo_id),
            session_ids: Some(ids),
        } => {
            blocking(&state.service, move |service| {
                let ids: Vec<SessionId> = ids.into_iter().map(SessionId).collect();
                service.set_develop_session_order(RepoId(repo_id), &ids)
            })
            .await?;
        }
        _ => {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "the body is `{ \"repo_ids\": [...] }` or `{ \"repo_id\": N, \"session_ids\": [...] }`",
            ));
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

/// What GitHub says about a pull request session that is to move to the Develop mode: read fresh;
/// when GitHub cannot be reached, what the session stored (its head label and state), so a move
/// does not need the network when the session already knows. `None` when the session is not a
/// managed pull request (the answer does not depend on GitHub then).
async fn pr_facts(state: &AppState, id: SessionId) -> Result<Option<DevelopPrFacts>, ApiError> {
    let session = blocking(&state.service, move |service| {
        service
            .store()
            .get_session(id)?
            .ok_or(serpiff_core::Error::NotFound("session", id.0))
    })
    .await?;
    let SessionKind::PullRequest { number } = session.kind else {
        return Ok(None);
    };
    if session.develop || session.worktree_mode != WorktreeMode::Managed {
        return Ok(None);
    }
    match repo_token_and_pull_request(state, session.repo_id, number).await {
        Ok((_, _, pr)) => Ok(Some(DevelopPrFacts {
            head_label: pr.head_label,
            cross_repository: Some(pr.cross_repository),
            open: pr.open,
        })),
        Err(e) => match session.head_label {
            Some(head_label) => {
                tracing::warn!(error = %e, session_id = id.0, "develop: could not read the pull request; using the stored state");
                Ok(Some(DevelopPrFacts {
                    head_label,
                    cross_repository: None,
                    open: !matches!(session.pr_state, Some(PrState::Closed | PrState::Merged)),
                }))
            }
            None => Err(e.into()),
        },
    }
}

/// Body of `POST /api/sessions/{id}/develop`.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct MoveBody {
    /// The new worktree's directory name (only used when one is made).
    #[serde(default)]
    name: Option<String>,
}

/// `POST /api/sessions/{id}/develop`: moves a Review session to the Develop mode
/// (docs/design.md §59 "Review のセッションを Develop へ移す"). The same row gets a Develop
/// worktree (or an existing worktree of its branch is used), `develop = 1`, and the managed slot
/// goes back to the pool.
///
/// The refusals (a fork's PR, a closed PR, work in the slot, ...) are answered before anything is
/// stopped. A session that changes its cwd then has its processes stopped; they may be used again
/// afterwards, whether or not the move succeeded (the session stays).
pub(crate) async fn move_to_develop(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<MoveBody>,
) -> Result<Json<DevelopResponse>, ApiError> {
    let id = SessionId(id);
    let name = body.name;
    let facts = pr_facts(&state, id).await?;
    let (check_facts, check_name) = (facts.clone(), name.clone());
    // Before anything is stopped, like the delete's `check_develop_removable`: the name and a
    // directory in the way too.
    blocking(&state.service, move |service| {
        service.check_move_to_develop(id, check_name.as_deref(), check_facts.as_ref())
    })
    .await?;
    let stops = blocking(&state.service, move |service| {
        service.move_to_develop_changes_cwd(id)
    })
    .await?;
    if stops {
        stop_session_processes(&state, id).await;
    }
    let result = blocking_core(&state.service, move |service| {
        service.move_to_develop(id, name.as_deref(), facts.as_ref())
    })
    .await;
    // What a request made again while the processes were stopping, against the
    // worktree the session has just left (docs/design.md §72).
    if stops {
        state.call_marks.clear(id);
    }
    // A session that is gone stays refused, like after a deletion.
    if stops && !matches!(result, Err(serpiff_core::Error::NotFound("session", _))) {
        allow_session_processes(&state, id);
    }
    let created = result?;
    if stops {
        // A managed session is not trusted like a worktree of one's own (docs/design.md §8).
        state.lsp_trust_cache.lock().unwrap().remove(&id);
        // The last setup run was in the slot, not in the new worktree.
        crate::setup_script::remove_log(&state.service.config().setup_logs_root, id);
    }
    let _ = state.events.send(Event::SessionUpdated { session_id: id });
    Ok(Json(DevelopResponse {
        record: created.record,
        notes: created.notes,
    }))
}

/// Why moving is refused, in the body of [`MovePlanResponse`].
#[derive(Debug, Serialize)]
pub(crate) struct Refusal {
    code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    existing_session_id: Option<i64>,
    /// The worktree the refusal is about (`branch_in_slot`), and the same with the home as `~`.
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    display_path: Option<String>,
}

/// The answer of `GET /api/sessions/{id}/develop`.
#[derive(Debug, Serialize)]
pub(crate) struct MovePlanResponse {
    action: DevelopMoveAction,
    branch: Option<String>,
    /// `origin/<branch>`; `null` when the branch has no upstream.
    upstream: Option<String>,
    /// The worktree that is used instead of making one, and the same with the home as `~`.
    existing_worktree: Option<PathBuf>,
    existing_worktree_display: Option<String>,
    /// The default directory name of a new worktree.
    default_name: String,
    /// `<develop_worktree_root>/<repo name>` with the home as `~`; the new worktree goes
    /// under it.
    dest_dir_display: String,
    refusal: Option<Refusal>,
}

/// A reason the plan could not be made into a `Refusal`: only what the user can act on (a 4xx) is one;
/// a failure of ours (git, sqlite, io: a 5xx) is the request's error, so it is logged like any other.
fn refusal_of(e: serpiff_core::Error) -> Result<Refusal, ApiError> {
    let e = ApiError::from(e);
    if e.is_server_error() {
        return Err(e);
    }
    let paths = e.path_pair().map(|(p, d)| (p.to_string(), d.to_string()));
    Ok(Refusal {
        path: paths.as_ref().map(|(p, _)| p.clone()),
        display_path: paths.map(|(_, d)| d),
        code: e.code().unwrap_or("error"),
        message: e.message().to_string(),
        existing_session_id: e.existing_session_id(),
    })
}

/// `GET /api/sessions/{id}/develop`: what `POST` would do, for the dialog to show before it is
/// opened (docs/design.md §59 "Review のセッションを Develop へ移す"). Changes nothing. A reason to
/// refuse is not an error status but the `refusal`, so the dialog can show what it knows with it.
pub(crate) async fn move_plan(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<MovePlanResponse>, ApiError> {
    let id = SessionId(id);
    let facts = pr_facts(&state, id).await?;
    let (plan, dir) = blocking(&state.service, move |service| {
        let plan: DevelopMovePlan = service.develop_move_plan(id, facts.as_ref())?;
        let session = service
            .store()
            .get_session(id)?
            .ok_or(serpiff_core::Error::NotFound("session", id.0))?;
        let repo = service
            .store()
            .get_repo(session.repo_id)?
            .ok_or(serpiff_core::Error::NotFound("repo", session.repo_id.0))?;
        Ok((plan, service.develop_worktree_dir(&repo)))
    })
    .await?;
    let home = std::env::home_dir();
    let refusal = plan.refusal.map(refusal_of).transpose()?;
    Ok(Json(MovePlanResponse {
        action: plan.action,
        branch: plan.branch,
        upstream: plan.upstream,
        existing_worktree_display: plan
            .existing_worktree
            .as_deref()
            .map(|p| display_path(p, home.as_deref())),
        existing_worktree: plan.existing_worktree,
        default_name: plan.default_name,
        dest_dir_display: display_path(&dir, home.as_deref()),
        refusal,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_4xx_is_a_refusal_of_the_plan() {
        let refusal = refusal_of(serpiff_core::Error::DevelopConflict {
            code: "head_moved",
            message: "moved".to_string(),
            path: None,
            existing: None,
        })
        .unwrap();
        assert_eq!(refusal.code, "head_moved");
        // A failure of ours is the request's error, not something to show as a reason.
        assert!(refusal_of(serpiff_core::Error::Internal("boom".to_string())).is_err());
    }
}
