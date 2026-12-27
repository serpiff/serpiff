//! `/api/repos` handlers.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use serpiff_core::github::{
    self, PullRequest, PullRequestListAuthor, PullRequestListLabel, PullRequestListState,
    PullRequestReviewDecision, PullRequestSummary, RepoLabel, RepoUser, RepoUserRole,
};
use serpiff_core::session::{self, GitToplevel};
use serpiff_core::store::{
    RepoId, RepoRecord, ReviewRequestMark, SessionKind, SessionRecord, Store,
};
use serpiff_core::timestamp::{is_at_or_after, parse_rfc3339_nanos};

use crate::clone_job::{CloneStatus, StartError};
use crate::error::{ApiError, AppJson, AppPath, AppQuery};
use crate::publish_refresh;
use crate::review_request_poller::CachedSearch;
use crate::routes::sessions::{
    cleanup_storybook_after_delete, fetch_pull_request, refresh_session, repo_and_token,
    teardown_session,
};
use crate::state::AppState;
use crate::{blocking, blocking_core};

/// Body of `POST /api/repos`.
#[derive(Debug, Deserialize)]
pub(crate) struct CreateRepoBody {
    /// Path to the local clone to register.
    pub path: PathBuf,
    /// Per-repository override of the configured worktree root.
    #[serde(default)]
    pub worktree_root: Option<PathBuf>,
}

/// Wire shape of a repo in `GET`/`POST /api/repos` responses: the stored
/// [`RepoRecord`] (flattened, so the JSON stays one flat object — same
/// convention as [`serpiff_core::session::SessionInfo`]) plus
/// `effective_worktree_root`, which isn't itself stored anywhere — it's
/// [`SessionService::effective_worktree_root`]'s per-request result
/// (`record.worktree_root` if set, else the server-wide config default) —
/// so the new-session form can show where a managed worktree will actually
/// be created without having to create a session first.
///
/// [`SessionService::effective_worktree_root`]: serpiff_core::session::SessionService::effective_worktree_root
#[derive(Debug, Serialize)]
pub(crate) struct RepoResponse {
    #[serde(flatten)]
    pub record: RepoRecord,
    pub effective_worktree_root: PathBuf,
    /// Where this repository's Develop worktrees go
    /// (`<develop_worktree_root>/<name>`, docs/design.md §59), and the same
    /// with the home directory as `~`, for display.
    pub develop_worktree_dir: PathBuf,
    pub develop_worktree_dir_display: String,
    /// `<path>/.git` does not exist: the clone was moved or deleted
    /// (docs/design.md §1 "clone の付け替え"). One `stat`, so it is checked
    /// on every listing.
    pub clone_missing: bool,
    /// `path` with the home directory shown as `~`, for the UI (the same
    /// string a 409 `clone_missing` body carries).
    pub display_path: String,
    /// The base a branch session gets when `base_ref` is omitted
    /// (docs/design.md §1 "ブランチのセッションの base の既定"): what the
    /// clone's `refs/remotes/origin/HEAD` points at, else `origin/main`.
    pub default_base_ref: String,
    /// Whether `default_base_ref` came from `origin/HEAD` or is the fallback.
    pub default_base_ref_source: session::DefaultBaseSource,
    /// The branch the clone has checked out now (`null`: detached, or unreadable), read from
    /// `HEAD` without a git process; the Develop list's default-branch row (docs/design.md §59).
    pub clone_branch: Option<String>,
    /// The session of the clone's path that is in the Develop list (`null`: none), matched with
    /// the server's path normalisation (symlinks), so the web does not compare paths itself.
    pub clone_session_id: Option<i64>,
}

impl RepoResponse {
    fn new(service: &session::SessionService, record: RepoRecord) -> Self {
        let clone_missing = session::clone_git_dir_missing(&record.path);
        // One local `git rev-parse` per repo; none for a missing clone.
        let default_base = if clone_missing {
            session::DefaultBaseRef::fallback()
        } else {
            session::default_base_ref(&record.path)
        };
        let develop_dir = service.develop_worktree_dir(&record);
        RepoResponse {
            effective_worktree_root: service.effective_worktree_root(&record),
            develop_worktree_dir_display: session::display_path(
                &develop_dir,
                std::env::home_dir().as_deref(),
            ),
            develop_worktree_dir: develop_dir,
            clone_missing,
            clone_session_id: service.clone_develop_session_id(&record).map(|id| id.0),
            clone_branch: if clone_missing {
                None
            } else {
                session::clone_checked_out_branch(&record.path)
            },
            default_base_ref: default_base.ref_name,
            default_base_ref_source: default_base.source,
            display_path: session::display_path(&record.path, std::env::home_dir().as_deref()),
            record,
        }
    }
}

/// Body of `PATCH /api/repos/{id}`. A field that is not in the body is left as it is.
#[derive(Debug, Deserialize)]
pub(crate) struct PatchRepoBody {
    /// The setup script (docs/design.md §39): a string sets it, `null` clears it.
    #[serde(default, deserialize_with = "present")]
    pub setup_script: Option<Option<String>>,
}

/// Deserializes a field that is in the body, `null` included, as `Some(..)`
/// (with `#[serde(default)]`, a missing field stays `None`).
pub(super) fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

/// `PATCH /api/repos/{id}`: updates the repository's settings and answers the
/// repository as `GET /api/repos` lists it. Today that is the setup script
/// (docs/design.md §39): an empty (or blank) string is the same as `null`,
/// "no script". Existing sessions are not run again.
pub(crate) async fn patch(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<PatchRepoBody>,
) -> Result<Json<RepoResponse>, ApiError> {
    let repo_id = RepoId(id);
    let response = blocking(&state.service, move |service| {
        if let Some(script) = body.setup_script {
            service
                .store()
                .set_repo_setup_script(repo_id, script.as_deref())?;
        }
        let record = service
            .store()
            .get_repo(repo_id)?
            .ok_or(serpiff_core::Error::NotFound("repo", id))?;
        Ok(RepoResponse::new(service, record))
    })
    .await?;
    Ok(Json(response))
}

/// `DELETE /api/repos/:id`: deletes the repository and, one by one through
/// the same teardown as `DELETE /api/sessions/:id`, its sessions
/// (docs/design.md §1 "リポジトリの削除"). A failure part-way returns the
/// error: sessions already torn down stay gone, the repo row stays, and a
/// second delete resumes. The local clone is never touched.
///
/// Ends with one info line of per-stage timings, failure included. A delete
/// that finds the repo already gone (404) is not a failure: it logs nothing
/// if this request tore nothing down, else the line with outcome "gone"
/// (docs/design.md §1).
///
/// The Storybook cache cleanup runs once, after the sessions are gone but
/// BEFORE the repo row is deleted: `cleanup_storybook_builds` walks
/// `list_repos`, so after the row is gone this repo's
/// `<storybook_root>/<id>/` would never be visited. With no sessions left
/// nothing in it is referenced, so it is emptied (builds in flight stay
/// protected as usual).
pub(crate) async fn delete(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<StatusCode, ApiError> {
    let repo_id = RepoId(id);
    let started = Instant::now();
    let mut timings = DeleteTimings::default();
    let mut cleaned_any = false;
    let result = delete_repo_and_sessions(&state, repo_id, &mut cleaned_any, &mut timings).await;
    // On success the cleanup already ran inside, before the row was
    // deleted. After a part-way failure, the sessions already torn down may
    // have been the last references to some cached builds.
    if cleaned_any && result.is_err() {
        let t = Instant::now();
        cleanup_storybook_after_delete(&state, None).await;
        timings.storybook += t.elapsed();
    }
    // The repo was already gone (a repeated delete): the web treats the 404
    // as a success, so it is never logged as a failure. With nothing torn
    // down by this request there is nothing to time either.
    let gone = matches!(result, Err(serpiff_core::Error::NotFound("repo", _)));
    if !(gone && timings.sessions == 0) {
        timings.log(id, &result, started.elapsed());
    }
    result?;
    Ok(StatusCode::NO_CONTENT)
}

/// Where the time of one `DELETE /api/repos/:id` went, summed over every
/// round (docs/design.md §1 "リポジトリの削除" の「所要時間のログ」).
#[derive(Default)]
struct DeleteTimings {
    rounds: usize,
    /// Sessions `teardown_session` was tried on, including the one that
    /// failed part-way; those skipped as already gone are not counted.
    sessions: usize,
    /// Sum of every `teardown_session` call.
    teardown: Duration,
    /// The slowest single `teardown_session`: session id and its time.
    slowest: Option<(i64, Duration)>,
    storybook: Duration,
    delete_repo: Duration,
}

impl DeleteTimings {
    fn record_teardown(&mut self, session_id: i64, elapsed: Duration) {
        self.sessions += 1;
        self.teardown += elapsed;
        if self.slowest.is_none_or(|(_, slowest)| elapsed > slowest) {
            self.slowest = Some((session_id, elapsed));
        }
    }

    /// One info line, success or failure alike: a failed or retried delete
    /// is just as worth knowing the slow part of. Durations are in
    /// milliseconds. `slowest_session` and its time are left out when no
    /// session was torn down, and `error` when the delete succeeded (an
    /// `Option` field is left out when `None`). `total_ms` also covers
    /// listing the sessions of every round, so it is more than the stages.
    fn log(&self, repo_id: i64, result: &serpiff_core::Result<()>, total: Duration) {
        let slowest_session = self.slowest.map(|(id, _)| id);
        let slowest_session_ms = self.slowest.map(|(_, d)| d.as_millis() as u64);
        let gone = matches!(result, Err(serpiff_core::Error::NotFound("repo", _)));
        let error = result
            .as_ref()
            .err()
            .filter(|_| !gone)
            .map(tracing::field::display);
        let (outcome, message) = match result {
            Ok(()) => ("ok", "deleted repository"),
            Err(_) if gone => ("gone", "repository was already gone"),
            Err(_) => ("error", "deleting a repository failed"),
        };
        tracing::info!(
            repo_id,
            outcome,
            error,
            rounds = self.rounds,
            sessions = self.sessions,
            teardown_ms = self.teardown.as_millis() as u64,
            slowest_session,
            slowest_session_ms,
            storybook_ms = self.storybook.as_millis() as u64,
            delete_repo_ms = self.delete_repo.as_millis() as u64,
            total_ms = total.as_millis() as u64,
            "{message}"
        );
    }
}

/// How many list-sessions / tear-down / delete-row rounds to try before
/// giving up: a session created while the repo is being deleted makes the
/// row delete refuse, and the next round picks it up.
const DELETE_REPO_ROUNDS: usize = 3;

async fn delete_repo_and_sessions(
    state: &AppState,
    repo_id: RepoId,
    cleaned_any: &mut bool,
    timings: &mut DeleteTimings,
) -> serpiff_core::Result<()> {
    let id = repo_id.0;
    for _ in 0..DELETE_REPO_ROUNDS {
        timings.rounds += 1;
        let sessions = blocking_core(&state.service, move |service| {
            service
                .store()
                .get_repo(repo_id)?
                .ok_or(serpiff_core::Error::NotFound("repo", id))?;
            service.list_sessions_for_repo(repo_id)
        })
        .await?;
        for session in sessions {
            let t = Instant::now();
            let torn = teardown_session(state, session.id).await;
            let elapsed = t.elapsed();
            match torn {
                // A concurrent DELETE of this session got there first: the
                // time is still spent here, but it is not a torn-down session.
                Err(serpiff_core::Error::NotFound("session", _)) => timings.teardown += elapsed,
                other => {
                    timings.record_teardown(session.id.0, elapsed);
                    other?
                }
            }
            *cleaned_any = true;
        }
        // Before the row goes: `cleanup_storybook_builds` walks
        // `list_repos`, so afterwards this repo's `<storybook_root>/<id>/`
        // would never be visited. With no sessions left nothing in it is
        // referenced (builds in flight stay protected as usual); the
        // now-empty directory itself is removed by `delete_repo`.
        let t = Instant::now();
        cleanup_storybook_after_delete(state, None).await;
        timings.storybook += t.elapsed();
        let t = Instant::now();
        let deleted =
            blocking_core(&state.service, move |service| service.delete_repo(repo_id)).await;
        timings.delete_repo += t.elapsed();
        match deleted {
            Err(serpiff_core::Error::RepoHasSessions(_)) => continue,
            other => return other,
        }
    }
    Err(serpiff_core::Error::RepoHasSessions(id))
}

/// `GET /api/repos`: all registered repositories.
pub(crate) async fn list(
    State(state): State<AppState>,
) -> Result<Json<Vec<RepoResponse>>, ApiError> {
    let repos = blocking(&state.service, |service| {
        let records = service.store().list_repos()?;
        Ok(records
            .into_iter()
            .map(|record| RepoResponse::new(service, record))
            .collect())
    })
    .await?;
    Ok(Json(repos))
}

/// What the outward listener's `GET /api/repos` says of a repository (docs/design.md §91): only what the Review screen reads
/// (the session list's groups and labels) and the Develop list's default-branch row (§98). No path, setup script or worktree root;
/// `clone_missing` is one `stat`, `clone_branch` reads `HEAD` (only a reftable clone, whose `HEAD` is `refs/heads/.invalid`, is asked of git, one `symbolic-ref`, as `GET /api/repos`
/// of the Mac's listener does) and `clone_session_id` the session table.
#[derive(Debug, Serialize)]
pub(crate) struct RemoteRepoResponse {
    id: RepoId,
    owner: String,
    name: String,
    created_at: String,
    clone_missing: bool,
    /// As in [`RepoResponse`]: the Develop list tells the default-branch row's session from the worktrees' (§98: a row with no session is not shown from outside).
    clone_branch: Option<String>,
    clone_session_id: Option<i64>,
    /// The repository card's position in the Develop list (§59 "カードと並べ替え"): the outside shows the same order.
    develop_position: Option<i64>,
}

/// `GET /api/repos` on the outward listener: [`RemoteRepoResponse`] for each registered repository.
pub(crate) async fn list_remote(
    State(state): State<AppState>,
) -> Result<Json<Vec<RemoteRepoResponse>>, ApiError> {
    let repos = blocking(&state.service, |service| {
        Ok(service
            .store()
            .list_repos()?
            .into_iter()
            .map(|r| {
                let clone_missing = session::clone_git_dir_missing(&r.path);
                RemoteRepoResponse {
                    clone_session_id: service.clone_develop_session_id(&r).map(|id| id.0),
                    clone_branch: if clone_missing {
                        None
                    } else {
                        session::clone_checked_out_branch(&r.path)
                    },
                    id: r.id,
                    owner: r.owner,
                    name: r.name,
                    created_at: r.created_at,
                    clone_missing,
                    develop_position: r.develop_position,
                }
            })
            .collect())
    })
    .await?;
    Ok(Json(repos))
}

/// `POST /api/repos`: registers a local clone, deriving its GitHub
/// `owner`/`name` from the `origin` remote.
pub(crate) async fn create(
    State(state): State<AppState>,
    AppJson(body): AppJson<CreateRepoBody>,
) -> Result<Json<RepoResponse>, ApiError> {
    let response = blocking(&state.service, move |service| {
        let record = service.register_repo(&body.path, body.worktree_root)?;
        Ok(RepoResponse::new(service, record))
    })
    .await?;
    Ok(Json(response))
}

/// The header [`clone_start`] requires: it writes to the disk and uses the
/// network, so, like `X-Serpiff-Setup` (`routes::session_setup`), a site must
/// not be able to start it with a body-less `no-cors` `POST` (docs/design.md
/// §3「変えないもの」, §39, §78).
pub(crate) const CLONE_HEADER_NAME: &str = "x-serpiff-clone";

/// Body of `POST /api/repos/clone`.
#[derive(Debug, Deserialize)]
pub(crate) struct CloneRepoBody {
    /// What the user typed (docs/design.md §78 "受け付ける形").
    pub url: String,
    /// The folder to clone into; the clone is `<parent>/<name>`.
    pub parent: PathBuf,
}

/// `{ "job": ... }`, the body of `POST /api/repos/clone`.
#[derive(Debug, Serialize)]
pub(crate) struct CloneStartResponse {
    job: u64,
}

/// Rejects (403) a request without [`CLONE_HEADER_NAME`] set to `1`. An
/// extractor of its own, placed before the body's, so a request without the
/// header is refused whatever its body is.
pub(crate) struct RequireCloneHeader;

impl<S: Send + Sync> axum::extract::FromRequestParts<S> for RequireCloneHeader {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _: &S,
    ) -> Result<Self, ApiError> {
        let ok = parts
            .headers
            .get(CLONE_HEADER_NAME)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v == "1");
        if ok {
            Ok(RequireCloneHeader)
        } else {
            Err(ApiError::new(
                StatusCode::FORBIDDEN,
                format!("missing or invalid {CLONE_HEADER_NAME} header"),
            ))
        }
    }
}

/// `POST /api/repos/clone`: starts cloning a GitHub repository into
/// `<parent>/<name>` and registering it (docs/design.md §78). The folder is
/// made here, atomically ([`crate::clone_job::CloneHub::start`]).
pub(crate) async fn clone_start(
    State(state): State<AppState>,
    _: RequireCloneHeader,
    AppJson(body): AppJson<CloneRepoBody>,
) -> Result<Json<CloneStartResponse>, ApiError> {
    let target = serpiff_core::clone::parse_clone_input(&body.url)?;
    if !body.parent.is_absolute() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("parent must be an absolute path: {}", body.parent.display()),
        ));
    }
    let parent = body.parent;
    if !tokio::fs::metadata(&parent).await.is_ok_and(|m| m.is_dir()) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("parent is not a directory: {}", parent.display()),
        ));
    }
    // docs/design.md §78: a clone is the user's, not serpiff's. Compared as
    // it will be made (links followed), both ways: inside a managed folder, or
    // around one (cloning `noi/serpiff` into `~` would make `~/serpiff`, where
    // the managed folders are, the user's clone).
    let name = target.remote.name.clone();
    if let Some(root) = managed_root_overlapping(&state, &parent, &name).await {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!(
                "the clone would be inside, or contain, a folder serpiff manages ({}); choose another folder",
                root.display()
            ),
        ));
    }
    let dest = parent.join(&name);
    let job = state
        .clones
        .start(Arc::clone(&state.service), target.url, parent, name)
        .map_err(|e| match e {
            StartError::PathExists => ApiError::new(
                StatusCode::CONFLICT,
                format!("path already exists: {}", dest.display()),
            )
            .with_code("path_exists")
            .with_path(
                dest.to_string_lossy().into_owned(),
                session::display_path(&dest, std::env::home_dir().as_deref()),
            ),
            StartError::Closed => {
                ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "the server is stopping")
            }
            StartError::Io(e) => ApiError::new(
                StatusCode::BAD_REQUEST,
                format!("could not make {}: {e}", dest.display()),
            ),
        })?;
    Ok(Json(CloneStartResponse { job }))
}

/// A folder serpiff keeps its own data in (managed worktrees, a repository's
/// own worktree root, Develop worktrees, the bots' folders) that holds, or is
/// held by, `<parent>/<name>`, if any.
async fn managed_root_overlapping(
    state: &AppState,
    parent: &std::path::Path,
    name: &str,
) -> Option<PathBuf> {
    let config = state.service.config();
    let mut roots = vec![
        config.worktree_root.clone(),
        config.develop_worktree_root.clone(),
        state.service.bots_root(),
    ];
    if let Ok(repos) = blocking(&state.service, |service| service.store().list_repos()).await {
        roots.extend(repos.into_iter().filter_map(|r| r.worktree_root));
    }
    let dest = parent.join(name);
    tokio::task::spawn_blocking(move || {
        let dest = comparable(&dest);
        roots
            .into_iter()
            // An empty or relative root says nothing (`starts_with("")` is
            // always true).
            .filter(|root| root.is_absolute())
            .find(|root| {
                let resolved = comparable(root);
                dest.starts_with(&resolved) || resolved.starts_with(&dest)
            })
    })
    .await
    .ok()
    .flatten()
}

/// `path` as it can be compared with another: links followed as far as the
/// path exists (the deepest existing folder is canonicalized and the rest
/// appended), and, where the file system ignores case by default (macOS,
/// Windows), lower-cased.
fn comparable(path: &std::path::Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut existing = path;
    let mut resolved = loop {
        // Without the `\\?\` prefix on Windows.
        if existing.exists() {
            break serpiff_core::resolve::canon(existing);
        }
        match (existing.parent(), existing.file_name()) {
            (Some(up), Some(leaf)) => {
                rest.push(leaf.to_os_string());
                existing = up;
            }
            _ => break existing.to_path_buf(),
        }
    };
    for leaf in rest.into_iter().rev() {
        resolved.push(leaf);
    }
    if cfg!(any(target_os = "macos", windows)) {
        resolved = PathBuf::from(resolved.to_string_lossy().to_ascii_lowercase());
    }
    resolved
}

/// `GET /api/repos/clone/{job}`: where the job is.
pub(crate) async fn clone_status(
    State(state): State<AppState>,
    AppPath(job): AppPath<u64>,
) -> Result<Json<CloneStatus>, ApiError> {
    state.clones.get(job).map(Json).ok_or_else(clone_not_found)
}

/// `POST /api/repos/clone/{job}/cancel`: stops the job and removes the folder
/// it made; answers with the job's state.
pub(crate) async fn clone_cancel(
    State(state): State<AppState>,
    AppPath(job): AppPath<u64>,
) -> Result<Json<CloneStatus>, ApiError> {
    state
        .clones
        .cancel(job)
        .await
        .map(Json)
        .ok_or_else(clone_not_found)
}

fn clone_not_found() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "clone job not found")
}

/// Body of `POST /api/repos/{id}/relocate`.
#[derive(Debug, Deserialize)]
pub(crate) struct RelocateRepoBody {
    /// Path to the clone the repository now lives in.
    pub path: PathBuf,
}

/// `POST /api/repos/{id}/relocate`: points a repository whose clone is
/// missing at another clone (docs/design.md §1 "clone の付け替え").
///
/// The row is updated (and `git worktree repair` run) by
/// [`SessionService::relocate_repo`](session::SessionService::relocate_repo).
/// Managed worktrees the new clone does not list are then cleaned up one by
/// one: the session's language servers first, then the directory. Those
/// failures are only warnings: the row is already updated and the next
/// relocation attempt is refused, so an error here could not be retried.
/// The same goes for resetting the sessions' failed language servers.
pub(crate) async fn relocate(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<RelocateRepoBody>,
) -> Result<Json<RepoResponse>, ApiError> {
    let repo_id = RepoId(id);
    let relocated = blocking_core(&state.service, move |service| {
        service.relocate_repo(repo_id, &body.path)
    })
    .await?;
    let mut removed_ids = Vec::new();
    for session_id in relocated.stale_sessions {
        // Same order as `teardown_session`: whatever has the directory open
        // goes first.
        state.setup.stop_session(session_id).await;
        // Before the servers stop (docs/design.md §72).
        state.call_marks.clear(session_id);
        state.lsp.stop(session_id).await;
        state.suggestions.slots.cancel_session(session_id);
        state.questions.cancel_session(session_id);
        state.terminal.stop_session(session_id).await;
        let removed = blocking_core(&state.service, move |service| {
            service.remove_stale_managed_worktree(session_id)
        })
        .await;
        // The session stays, so its terminal must be usable again, whether
        // or not the removal worked.
        state.terminal.allow_session(session_id);
        state.setup.allow_session(session_id);
        match removed {
            Ok(true) => removed_ids.push(session_id),
            Ok(false) => {}
            Err(e) => tracing::warn!(
                session_id = session_id.0,
                error = %e,
                "could not remove a managed worktree left over from the old clone"
            ),
        }
    }
    if !removed_ids.is_empty() {
        // Behind the response: a PR session's refresh fetches. A failure
        // leaves the worktree missing until the next manual refresh.
        let state = state.clone();
        tokio::spawn(async move {
            for session_id in removed_ids {
                match refresh_session(&state, session_id).await {
                    Ok(outcome) => publish_refresh(&state, session_id, &outcome).await,
                    Err(e) => tracing::warn!(
                        session_id = session_id.0,
                        error = ?e,
                        "could not recreate a managed worktree after relocating the clone"
                    ),
                }
            }
        });
    }
    // Only the language servers that FAILED (while the clone was gone) are
    // brought back; healthy ones keep running and are not re-indexed. The
    // row is already updated, so a failed listing is a warning, not an error
    // (retrying would answer `clone_not_missing`).
    match blocking_core(&state.service, move |service| {
        service.list_sessions_for_repo(repo_id)
    })
    .await
    {
        Ok(sessions) => {
            for session in sessions {
                state.lsp.restart_failed(session.id);
                state.call_marks.clear(session.id);
            }
        }
        Err(e) => tracing::warn!(
            repo_id = repo_id.0,
            error = ?e,
            "could not list the sessions to reset failed language servers after relocating the clone"
        ),
    }
    let record = relocated.repo;
    let response = blocking(&state.service, move |service| {
        Ok(RepoResponse::new(service, record))
    })
    .await?;
    Ok(Json(response))
}

/// `GET /api/repos/{id}/pulls/{number}`: a preview of one pull request (as
/// reported by GitHub right now), for the new-session form to show before
/// the user actually creates the PR session — same GitHub token
/// source/error mapping as `POST /api/sessions`' own base-ref
/// auto-detection (401 unauthenticated, 502 upstream failure), just without
/// creating anything.
pub(crate) async fn pull_request_preview(
    State(state): State<AppState>,
    AppPath((repo_id, number)): AppPath<(i64, u64)>,
) -> Result<Json<PullRequest>, ApiError> {
    let pr = fetch_pull_request(&state, RepoId(repo_id), number).await?;
    Ok(Json(pr))
}

/// `GET /api/repos/{id}/worktrees`: existing worktrees of the repo to
/// suggest as an `Existing path` (docs/design.md §1 「既存 worktree の提案」,
/// §3). 404 for an unknown repo.
pub(crate) async fn worktrees(
    State(state): State<AppState>,
    AppPath(repo_id): AppPath<i64>,
) -> Result<Json<Vec<session::WorktreeSuggestion>>, ApiError> {
    let list = blocking(&state.service, move |service| {
        service.suggest_worktrees(RepoId(repo_id))
    })
    .await?;
    Ok(Json(list))
}

/// `GET /api/repos/{id}/branches`: the branch picker's list (docs/design.md
/// §1 「ブランチピッカー」, §3). 404 for an unknown repo.
pub(crate) async fn branches(
    State(state): State<AppState>,
    AppPath(repo_id): AppPath<i64>,
) -> Result<Json<session::BranchPicker>, ApiError> {
    let picker = blocking(&state.service, move |service| {
        service.branch_picker(RepoId(repo_id))
    })
    .await?;
    Ok(Json(picker))
}

/// One entry of `GET /api/repos/{id}/pulls`'s `review_requested`/`yours`/`assigned`
/// arrays — [`PullRequestSummary`] plus `session_id`, the one field only
/// serpiff's own store (not GitHub) can answer.
#[derive(Debug, Serialize)]
pub(crate) struct PullRequestPickerEntry {
    pub number: u64,
    pub title: String,
    pub draft: bool,
    pub updated_at: String,
    pub author: Option<PullRequestListAuthor>,
    /// The id of an existing session in this repo already tracking this PR
    /// number, or `null` — resolved from the store, not GitHub (see
    /// [`pull_requests`]'s own doc). Lets the new-session form open an
    /// existing session instead of creating a duplicate one.
    pub session_id: Option<i64>,
    /// Issue #432: what the picker's two-line row shows besides the title
    /// (docs/design.md §1「PR の検索」).
    pub state: PullRequestListState,
    /// The first 10 labels.
    pub labels: Vec<PullRequestListLabel>,
    pub labels_total: u32,
    pub review_decision: Option<PullRequestReviewDecision>,
}

impl PullRequestPickerEntry {
    /// The row for `pr`, joined against `sessions` like [`pull_requests`]'s
    /// `session_id` (shared with [`search_pull_requests`]).
    fn new(sessions: &[SessionRecord], repo_id: RepoId, pr: PullRequestSummary) -> Self {
        PullRequestPickerEntry {
            session_id: session_id_for_pr(sessions, repo_id, pr.number),
            number: pr.number,
            title: pr.title,
            draft: pr.draft,
            updated_at: pr.updated_at,
            author: pr.author,
            state: pr.state,
            labels: pr.labels,
            labels_total: pr.labels_total,
            review_decision: pr.review_decision,
        }
    }
}

/// `GET /api/repos/{id}/pulls`'s response: the three groups docs/design.md §1
/// "新規セッションフォーム" describes — PRs with a review requested from the
/// viewer, PRs authored by them, and PRs assigned to them.
/// A PR appearing in more than one group is left in each (never
/// deduplicated). The new-session form shows them as three separate
/// sections.
#[derive(Debug, Serialize)]
pub(crate) struct PullRequestPickerResponse {
    pub review_requested: Vec<PullRequestPickerEntry>,
    /// GitHub's total match count for `review_requested` — [`github::PullRequestPickerLists::review_requested_total`],
    /// unaffected by GitHub's own `first: 20` cap. Greater than
    /// `review_requested.len()` exactly when the list was truncated, which
    /// the new-session form reads off this to say so on the section label
    /// (docs/design.md §1) rather than silently showing a partial list.
    pub review_requested_total: u32,
    pub yours: Vec<PullRequestPickerEntry>,
    /// Same as [`review_requested_total`](Self::review_requested_total), for
    /// `yours`.
    pub yours_total: u32,
    pub assigned: Vec<PullRequestPickerEntry>,
    /// Same as [`review_requested_total`](Self::review_requested_total), for
    /// `assigned` (docs/design.md §1 "Assigned").
    pub assigned_total: u32,
}

/// `GET /api/repos/{id}/pulls`: the new-session form's PR picker (Issue
/// #81) — two GitHub searches (review requested / authored by the viewer)
/// fetched together as one GraphQL round trip
/// ([`github::pull_request_picker`]), joined against this repo's own
/// sessions so each row can say "open" instead of "create" when one already
/// tracks that PR number.
///
/// Named `pulls`, the plural of [`pull_request_preview`]'s own
/// `/pulls/{number}` (not `pull-requests`, this route's original name until
/// review) — every other path segment in the router is a single unhyphenated
/// word, and this is a list sibling of that existing route rather than an
/// unrelated concept needing its own name.
///
/// The `session_id` join is a single [`serpiff_core::store::Store::list_sessions`]
/// call, entirely local — no second GitHub round trip, and no per-PR lookup:
/// every session in the store is fetched once and matched by
/// `(repo_id, PullRequest { number })` in memory. That one store read is the
/// same cost regardless of how many PRs GitHub returned; the join itself
/// (`session_id_for_pr` called once per PR) is `O(sessions × PRs)`, cheap at
/// the sizes either side realistically reaches (at most `first: 20` PRs, and
/// a handful of sessions per repo in practice) but not literally free of
/// PR count the way the store read is.
///
/// Errors map the same way [`pull_request_preview`] and `POST /api/sessions`'s
/// base-ref auto-detection do (401 unauthenticated, 502 upstream failure) —
/// this never creates anything, so there is no local fallback to prefer over
/// surfacing the failure.
pub(crate) async fn pull_requests(
    State(state): State<AppState>,
    AppPath(repo_id): AppPath<i64>,
) -> Result<Json<PullRequestPickerResponse>, ApiError> {
    let repo_id = RepoId(repo_id);
    let (repo, token) = repo_and_token(&state, repo_id).await?;
    let lists = github::pull_request_picker(&token, &repo.owner, &repo.name).await?;

    let sessions = blocking(&state.service, |service| service.store().list_sessions()).await?;
    // Issue #797: PRs reviewed from serpiff in the last 10 minutes leave the
    // review-requested list (GitHub's search lags); `yours` / `assigned` stay.
    let (review_requested, review_requested_total) = crate::recent_reviews::hide_from_picker(
        &state.recent_reviews,
        (&repo.owner, &repo.name),
        lists.review_requested,
        lists.review_requested_total,
        std::time::Instant::now(),
        |pr| pr.number,
    );
    let into_entry = |pr: PullRequestSummary| PullRequestPickerEntry::new(&sessions, repo_id, pr);

    Ok(Json(PullRequestPickerResponse {
        review_requested: review_requested.into_iter().map(into_entry).collect(),
        review_requested_total,
        yours: lists.yours.into_iter().map(into_entry).collect(),
        yours_total: lists.yours_total,
        assigned: lists.assigned.into_iter().map(into_entry).collect(),
        assigned_total: lists.assigned_total,
    }))
}

/// Query of `GET /api/repos/{id}/pulls/search`.
#[derive(Debug, Deserialize)]
pub(crate) struct PullRequestSearchQueryParams {
    /// The user's search string; empty or absent is fine.
    #[serde(default)]
    pub q: String,
    /// The previous page's `end_cursor`.
    #[serde(default)]
    pub after: Option<String>,
}

/// `GET /api/repos/{id}/pulls/search`'s response.
#[derive(Debug, Serialize)]
pub(crate) struct PullRequestSearchResponse {
    pub items: Vec<PullRequestPickerEntry>,
    /// GitHub's `issueCount` (it serves at most the first 1000).
    pub total: u32,
    /// For the next page; `null` on the last.
    pub end_cursor: Option<String>,
    /// The tokens of `q` the server dropped to keep the scope
    /// (docs/design.md §1「範囲はサーバーが固定する」).
    pub ignored: Vec<String>,
}

/// `GET /api/repos/{id}/pulls/search?q=&after=`: the PR picker's search
/// (Issue #432, docs/design.md §1「PR の検索」). `q` is scoped to this repo's
/// PRs by [`github::build_pull_request_search_query`]; rows and the
/// `session_id` join are [`pull_requests`]'s. Unlike `/pulls`, the 10-minute
/// exclusion of reviewed PRs (Issue #797) is not applied — it is specific to
/// the review-requested list. Errors map like [`pull_requests`] (404 / 401 /
/// 502). `/pulls/search` and `/pulls/{number}` do not collide: axum prefers
/// the static segment.
pub(crate) async fn search_pull_requests(
    State(state): State<AppState>,
    AppPath(repo_id): AppPath<i64>,
    AppQuery(params): AppQuery<PullRequestSearchQueryParams>,
) -> Result<Json<PullRequestSearchResponse>, ApiError> {
    let repo_id = RepoId(repo_id);
    let (repo, token) = repo_and_token(&state, repo_id).await?;
    let built = github::build_pull_request_search_query(&repo.owner, &repo.name, &params.q);
    // An empty `after=` is no cursor.
    let after = params.after.as_deref().filter(|a| !a.is_empty());
    let page = match &state.github_api_override {
        Some(o) => {
            github::search_pull_requests_at(&o.graphql_url, &token, &built.query, after).await?
        }
        None => github::search_pull_requests(&token, &built.query, after).await?,
    };

    let sessions = blocking(&state.service, |service| service.store().list_sessions()).await?;
    Ok(Json(PullRequestSearchResponse {
        items: page
            .items
            .into_iter()
            .map(|pr| PullRequestPickerEntry::new(&sessions, repo_id, pr))
            .collect(),
        total: page.total,
        end_cursor: page.end_cursor,
        ignored: built.ignored,
    }))
}

/// Query of `GET /api/repos/{id}/labels`.
#[derive(Debug, Deserialize)]
pub(crate) struct LabelsQueryParams {
    #[serde(default)]
    pub query: String,
}

/// `GET /api/repos/{id}/labels?query=`: the Label filter's candidates
/// (Issue #432): `{ labels: [{ name, color, description }] }`, at most 50.
pub(crate) async fn repo_labels(
    State(state): State<AppState>,
    AppPath(repo_id): AppPath<i64>,
    AppQuery(params): AppQuery<LabelsQueryParams>,
) -> Result<Json<LabelsResponse>, ApiError> {
    let (repo, token) = repo_and_token(&state, RepoId(repo_id)).await?;
    let labels = match &state.github_api_override {
        Some(o) => {
            github::repository_labels_at(
                &o.graphql_url,
                &token,
                &repo.owner,
                &repo.name,
                &params.query,
            )
            .await?
        }
        None => github::repository_labels(&token, &repo.owner, &repo.name, &params.query).await?,
    };
    Ok(Json(LabelsResponse { labels }))
}

#[derive(Debug, Serialize)]
pub(crate) struct LabelsResponse {
    pub labels: Vec<RepoLabel>,
}

/// Query of `GET /api/repos/{id}/users`.
#[derive(Debug, Deserialize)]
pub(crate) struct UsersQueryParams {
    /// Missing or unknown is a 400 from [`AppQuery`].
    pub role: RepoUserRole,
    #[serde(default)]
    pub query: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct UsersResponse {
    pub users: Vec<RepoUser>,
}

/// `GET /api/repos/{id}/users?role=mentionable|assignable&query=`: the
/// Author / Assignee filters' candidates (Issue #432): `{ users: [{ login,
/// name, avatar_url }] }`, at most 20. The `role` check comes before the repo
/// lookup (a bad `role` is a 400 even for an unknown repo).
pub(crate) async fn repo_users(
    State(state): State<AppState>,
    AppPath(repo_id): AppPath<i64>,
    AppQuery(params): AppQuery<UsersQueryParams>,
) -> Result<Json<UsersResponse>, ApiError> {
    let (repo, token) = repo_and_token(&state, RepoId(repo_id)).await?;
    let role = params.role;
    let users = match &state.github_api_override {
        Some(o) => {
            github::repository_users_at(
                &o.graphql_url,
                &token,
                &repo.owner,
                &repo.name,
                role,
                &params.query,
            )
            .await?
        }
        None => {
            github::repository_users(&token, &repo.owner, &repo.name, role, &params.query).await?
        }
    };
    Ok(Json(UsersResponse { users }))
}

/// One row of `GET /api/review-requests` (docs/design.md §34): a PR with a
/// review requested from the viewer, in a registered repo.
#[derive(Debug, Serialize)]
pub(crate) struct ReviewRequestEntry {
    pub repo_id: i64,
    pub owner: String,
    pub name: String,
    pub number: u64,
    pub title: String,
    pub draft: bool,
    pub updated_at: String,
    pub author: Option<PullRequestListAuthor>,
    /// Same join as [`PullRequestPickerEntry::session_id`].
    pub session_id: Option<i64>,
    /// When the review was (last) requested of the viewer (RFC 3339, GitHub's
    /// own string; docs/design.md §34 「Dismiss と新規」).
    pub requested_at: String,
    /// Not dismissed and not yet seen (no seen mark and no session at or
    /// after `requested_at`).
    pub new: bool,
    /// Dismissed as of this `requested_at` or later (a re-request undoes it).
    pub dismissed: bool,
}

/// `GET /api/review-requests`'s response.
#[derive(Debug, Serialize)]
pub(crate) struct ReviewRequestsResponse {
    pub items: Vec<ReviewRequestEntry>,
    /// The sum of every search's `issueCount` — more than `items.len()` when
    /// a search was cut at `first: 50`, and also when rows for unregistered
    /// repos were dropped.
    pub total: u32,
}

/// Query of `GET /api/review-requests`.
#[derive(Debug, Deserialize)]
pub(crate) struct ReviewRequestsQuery {
    /// `1` (or `true`): search GitHub now instead of answering from the
    /// patrol's last result (docs/design.md §45).
    #[serde(default)]
    pub refresh: Option<String>,
}

/// `GET /api/review-requests`: the header chip's list (docs/design.md §34) —
/// open PRs with a review requested from the viewer across ALL registered
/// repos. Answered from the last search of the server's patrol
/// ([`crate::review_request_poller`], docs/design.md §45), which is one GraphQL
/// round trip ([`github::review_requests`], sharing the picker's search terms
/// and row interpretation); `session_id` / `new` / `dismissed` / the sent-review
/// exclusion are worked out again for every answer ([`review_requests_response`]).
///
/// `?refresh=1` searches now (joining a search under way), and so does a
/// request when nothing was searched yet, or when a repository was registered
/// since the last search (its rows would be missing for up to two minutes
/// otherwise). A failing search is the error of `refresh=1` and of the first
/// search (401 / 502, like [`pull_requests`]); any other request answers with
/// the last result. With no registered repo GitHub is not called (and no token
/// is needed).
pub(crate) async fn review_requests(
    State(state): State<AppState>,
    AppQuery(query): AppQuery<ReviewRequestsQuery>,
) -> Result<Json<ReviewRequestsResponse>, ApiError> {
    let refresh = matches!(query.refresh.as_deref(), Some("1" | "true"));
    review_requests_inner(state, refresh).await
}

/// `GET /api/review-requests` on the outward listener (docs/design.md §91): `?refresh=1` is
/// ignored, so a phone cannot make the server search GitHub on demand.
pub(crate) async fn review_requests_plain(
    State(state): State<AppState>,
) -> Result<Json<ReviewRequestsResponse>, ApiError> {
    review_requests_inner(state, false).await
}

async fn review_requests_inner(
    state: AppState,
    refresh: bool,
) -> Result<Json<ReviewRequestsResponse>, ApiError> {
    let repos = blocking(&state.service, |service| service.store().list_repos()).await?;
    if repos.is_empty() {
        return Ok(Json(ReviewRequestsResponse {
            items: Vec::new(),
            total: 0,
        }));
    }
    let search = match state.review_requests.latest() {
        Some(last) if !refresh => {
            let unsearched = repos.iter().any(|r| !last.covers(&r.owner, &r.name));
            // Once per set of repositories: when GitHub is down, the patrol's
            // next search is the retry, not every request.
            let pairs: Vec<(String, String)> = repos
                .iter()
                .map(|r| (r.owner.clone(), r.name.clone()))
                .collect();
            if unsearched && state.review_requests.first_try_for(&pairs) {
                match crate::review_request_poller::search_and_follow(&state).await {
                    Ok(fresh) => fresh,
                    Err(e) => {
                        tracing::warn!(error = %e.message(), "searching the review requests of a newly registered repository failed; answering with the last result");
                        last
                    }
                }
            } else {
                last
            }
        }
        last => {
            // Nothing to answer with and GitHub just failed: the same error,
            // not another call every time the web asks (every 30 seconds).
            if !refresh
                && last.is_none()
                && let Some(error) = state
                    .review_requests
                    .recent_failure(std::time::Instant::now())
            {
                return Err(error);
            }
            crate::review_request_poller::search_and_follow(&state).await?
        }
    };
    Ok(Json(review_requests_response(&state, &search).await?))
}

/// The answer to `GET /api/review-requests` for `search`, as of now. A row is
/// attributed to the repository registered NOW under its `owner/name`
/// ([`resolve_review_request_repo`]; the search's `repo_index` points into the
/// repositories as they were then, so it is read as an `owner/name`); a row of
/// a repository removed since is left out.
async fn review_requests_response(
    state: &AppState,
    search: &CachedSearch,
) -> Result<ReviewRequestsResponse, ApiError> {
    // Read when the answer is made (not when the search ran), like
    // `pull_requests` reads the store after its GitHub call.
    let (repos, sessions, marks) = blocking(&state.service, |service| {
        Ok((
            service.store().list_repos()?,
            service.store().list_sessions()?,
            service.store().list_review_request_marks()?,
        ))
    })
    .await?;
    // The first registered repository of each row's `owner/name`.
    let mut rows: Vec<(usize, github::ReviewRequestRow)> = search
        .result
        .items
        .iter()
        .filter_map(|row| {
            let (owner, name) = search.row_repo(row.repo_index)?;
            let index = repos.iter().position(|r| {
                r.owner.eq_ignore_ascii_case(owner) && r.name.eq_ignore_ascii_case(name)
            })?;
            Some((index, row.clone()))
        })
        .collect();
    // Issue #797: drop the PRs reviewed from serpiff at or after their request
    // (GitHub's search lags). After the sweep of the search, so the marks of
    // these PRs survive until the search stops listing them.
    let total = crate::recent_reviews::retain_unanswered(
        &state.recent_reviews,
        &mut rows,
        search.result.total,
        std::time::Instant::now(),
        |(index, row)| {
            let repo = &repos[*index];
            (
                repo.owner.clone(),
                repo.name.clone(),
                row.pull_request.number,
                row.requested_at.clone(),
            )
        },
    );
    let items = rows
        .into_iter()
        .map(|(index, row)| {
            let (repo, session_id) =
                resolve_review_request_repo(&repos, &sessions, index, row.pull_request.number);
            let pr = row.pull_request;
            let (new, dismissed) = review_request_flags(
                &marks,
                &sessions,
                &repos,
                (&repo.owner, &repo.name),
                pr.number,
                &row.requested_at,
            );
            ReviewRequestEntry {
                repo_id: repo.id.0,
                owner: repo.owner.clone(),
                name: repo.name.clone(),
                session_id,
                number: pr.number,
                title: pr.title,
                draft: pr.draft,
                updated_at: pr.updated_at,
                author: pr.author,
                requested_at: row.requested_at,
                new,
                dismissed,
            }
        })
        .collect();
    Ok(ReviewRequestsResponse { items, total })
}

/// `(new, dismissed)` of one review request (docs/design.md §34 「Dismiss と
/// 新規」). `dismissed`: the mark's `dismissed_requested_at` is at or after
/// `requested_at`. `new`: not dismissed, the mark's `seen_requested_at` is
/// not at or after `requested_at`, and none of the PR's sessions — in ANY
/// repo registered under the same `owner/name` — was created at or after
/// `requested_at`. Instants are compared parsed ([`is_at_or_after`]); an
/// unparsable stored value counts as absent, so the request shows as new.
pub(crate) fn review_request_flags(
    marks: &[ReviewRequestMark],
    sessions: &[SessionRecord],
    repos: &[RepoRecord],
    (owner, name): (&str, &str),
    number: u64,
    requested_at: &str,
) -> (bool, bool) {
    let mark = marks.iter().find(|m| {
        m.number == number
            && m.owner.eq_ignore_ascii_case(owner)
            && m.name.eq_ignore_ascii_case(name)
    });
    let at_or_after =
        |stored: Option<&String>| stored.is_some_and(|v| is_at_or_after(v, requested_at));
    let dismissed = at_or_after(mark.and_then(|m| m.dismissed_requested_at.as_ref()));
    if dismissed {
        return (false, true);
    }
    let seen = at_or_after(mark.and_then(|m| m.seen_requested_at.as_ref()));
    let has_later_session = || {
        sessions.iter().any(|s| {
            matches!(&s.kind, SessionKind::PullRequest { number: n } if *n == number)
                // Made by itself and not opened yet (docs/design.md §45): not
                // one the reader made after the request.
                && s.auto_requested_at.is_none()
                && repos.iter().any(|r| {
                    r.id == s.repo_id
                        && r.owner.eq_ignore_ascii_case(owner)
                        && r.name.eq_ignore_ascii_case(name)
                })
                && is_at_or_after(&s.created_at, requested_at)
        })
    };
    (!seen && !has_later_session(), false)
}

/// Sweeps the marks of PRs that dropped out of the search (docs/design.md §34
/// 「記録」の掃除): only when the fetch was not `truncated`, only for the
/// `searched` `owner/name`s (a repo whose registration was removed keeps its
/// marks), and only marks last written before `fetch_started`. Returns how
/// many were deleted.
pub(crate) fn sweep_review_request_marks(
    store: &Store,
    searched: &[(String, String)],
    present: &[(String, String, u64)],
    truncated: bool,
    fetch_started: &str,
) -> serpiff_core::Result<usize> {
    if truncated {
        return Ok(0);
    }
    store.prune_review_request_marks(searched, present, fetch_started)
}

/// A review-request mark's key and `requested_at`, checked: `owner` / `name`
/// non-blank, `number` positive, `requested_at` an RFC 3339 timestamp. The
/// stored `requested_at` stays the string the client sent.
fn validate_review_request_mark(
    owner: &str,
    name: &str,
    number: i64,
    requested_at: &str,
) -> Result<(String, String, u64), ApiError> {
    let bad = |message: &str| ApiError::new(StatusCode::BAD_REQUEST, message);
    let (owner, name) = (owner.trim(), name.trim());
    if owner.is_empty() || name.is_empty() {
        return Err(bad("`owner` and `name` must not be empty"));
    }
    if number <= 0 {
        return Err(bad("`number` must be positive"));
    }
    if parse_rfc3339_nanos(requested_at).is_none() {
        return Err(bad("`requested_at` must be an RFC 3339 timestamp"));
    }
    Ok((owner.to_string(), name.to_string(), number as u64))
}

/// One item of `POST /api/review-requests/seen`.
#[derive(Debug, Deserialize)]
pub(crate) struct SeenReviewRequest {
    pub owner: String,
    pub name: String,
    pub number: i64,
    pub requested_at: String,
}

/// Body of `POST /api/review-requests/seen`.
#[derive(Debug, Deserialize)]
pub(crate) struct SeenReviewRequestsBody {
    pub items: Vec<SeenReviewRequest>,
}

/// `POST /api/review-requests/seen`: records that the reader has seen these
/// requests as of their `requested_at` (docs/design.md §34 「Dismiss と新規」).
/// GitHub is not called. Any invalid item is a 400 and nothing is written.
pub(crate) async fn mark_review_requests_seen(
    State(state): State<AppState>,
    AppJson(body): AppJson<SeenReviewRequestsBody>,
) -> Result<StatusCode, ApiError> {
    let items = body
        .items
        .iter()
        .map(|i| {
            let (owner, name, number) =
                validate_review_request_mark(&i.owner, &i.name, i.number, &i.requested_at)?;
            Ok((owner, name, number, i.requested_at.clone()))
        })
        .collect::<Result<Vec<_>, ApiError>>()?;
    blocking(&state.service, move |service| {
        service.store().mark_review_requests_seen(&items)
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Body of `PUT /api/review-requests/dismissed`.
#[derive(Debug, Deserialize)]
pub(crate) struct DismissReviewRequestBody {
    pub owner: String,
    pub name: String,
    pub number: i64,
    pub requested_at: String,
    pub dismissed: bool,
}

/// `PUT /api/review-requests/dismissed`: dismisses (`dismissed: true`) or
/// restores one request as of `requested_at` (docs/design.md §34 「Dismiss と
/// 新規」). GitHub is not called.
pub(crate) async fn set_review_request_dismissed(
    State(state): State<AppState>,
    AppJson(body): AppJson<DismissReviewRequestBody>,
) -> Result<StatusCode, ApiError> {
    let (owner, name, number) =
        validate_review_request_mark(&body.owner, &body.name, body.number, &body.requested_at)?;
    blocking(&state.service, move |service| {
        service.store().set_review_request_dismissed(
            &owner,
            &name,
            number,
            &body.requested_at,
            body.dismissed,
        )
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The repo (and `session_id`) a review-request row is attributed to. The
/// same GitHub repo can be registered from several clones; the search runs
/// once, and the row at `repo_index` (the first match) goes to the repo
/// among all same-`owner/name` ones (case-insensitive) that has a session for
/// the PR — the lowest session id if several — else the lowest repo id
/// (docs/design.md §34). `repo_index` must index `repos`.
fn resolve_review_request_repo<'a>(
    repos: &'a [RepoRecord],
    sessions: &[SessionRecord],
    repo_index: usize,
    number: u64,
) -> (&'a RepoRecord, Option<i64>) {
    let first = &repos[repo_index];
    let same: Vec<&RepoRecord> = repos
        .iter()
        .filter(|r| {
            r.owner.eq_ignore_ascii_case(&first.owner) && r.name.eq_ignore_ascii_case(&first.name)
        })
        .collect();
    let best_session = same
        .iter()
        .filter_map(|r| session_id_for_pr(sessions, r.id, number).map(|sid| (sid, *r)))
        .min_by_key(|(sid, _)| *sid);
    match best_session {
        Some((sid, repo)) => (repo, Some(sid)),
        None => (
            same.into_iter().min_by_key(|r| r.id.0).unwrap_or(first),
            None,
        ),
    }
}

/// Query of `GET /api/repos/{id}/branch-pull`.
#[derive(Debug, Deserialize)]
pub(crate) struct BranchPullQuery {
    /// The branch name; missing or blank is a 400.
    pub branch: Option<String>,
}

/// `GET /api/repos/{id}/branch-pull`'s response: `pull_request` is always
/// present, `null` when the branch has no open pull request.
#[derive(Debug, Serialize)]
pub(crate) struct BranchPullResponse {
    pub pull_request: Option<BranchPullEntry>,
}

/// The `{ number, title, session_id }` of [`BranchPullResponse::pull_request`].
/// `session_id` is always serialized (`null`, not omitted, when no session of
/// the repository tracks the pull request), like [`PullRequestPickerEntry`].
#[derive(Debug, Serialize)]
pub(crate) struct BranchPullEntry {
    pub number: u64,
    pub title: String,
    /// The session already tracking this pull request, if any.
    pub session_id: Option<i64>,
}

/// A branch's open pull request as [`open_pull_request_of_branch`] finds it.
/// Used by [`branch_pull`] (which adds the session id and returns it) and by
/// `POST /api/open-requests` (which only uses the number).
#[derive(Debug)]
pub(crate) struct BranchPullRequest {
    pub number: u64,
    pub title: String,
}

/// `GET /api/repos/{id}/branch-pull?branch=<name>`: the open pull request of
/// a branch, for `serp session add <path>` (docs/design.md §32 "パスのとき PR
/// があれば PR のセッション", §3) and for the new-session form's hint when the
/// Target is a local branch (§1 "PR のあるブランチの提案", Issue #461). Found
/// the same way the poller's promotion detection does
/// ([`github::find_open_pull_request_for_branch`], highest number when
/// several). `session_id` is joined with [`session_id_for_pr`], the same
/// match [`pull_requests`] uses; the sessions are only read when a pull
/// request was found. `branch` missing/blank is 400 (checked first);
/// otherwise errors map like [`pull_requests`] (404 / 401 / 502).
pub(crate) async fn branch_pull(
    State(state): State<AppState>,
    AppPath(repo_id): AppPath<i64>,
    AppQuery(query): AppQuery<BranchPullQuery>,
) -> Result<Json<BranchPullResponse>, ApiError> {
    let branch = query.branch.as_deref().map(str::trim).unwrap_or_default();
    if branch.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "`branch` query parameter is required",
        ));
    }
    let repo_id = RepoId(repo_id);
    let Some(pr) = open_pull_request_of_branch(&state, repo_id, branch).await? else {
        return Ok(Json(BranchPullResponse { pull_request: None }));
    };
    let sessions = blocking(&state.service, |service| service.store().list_sessions()).await?;
    Ok(Json(BranchPullResponse {
        pull_request: Some(BranchPullEntry {
            session_id: session_id_for_pr(&sessions, repo_id, pr.number),
            number: pr.number,
            title: pr.title,
        }),
    }))
}

/// The lookup behind [`branch_pull`], also run by `POST /api/open-requests`
/// for a path target. Errors map like [`pull_requests`] (404 / 401 / 502).
pub(crate) async fn open_pull_request_of_branch(
    state: &AppState,
    repo_id: RepoId,
    branch: &str,
) -> Result<Option<BranchPullRequest>, ApiError> {
    let (repo, token) = repo_and_token(state, repo_id).await?;
    let pr = match &state.github_api_override {
        Some(o) => {
            github::find_open_pull_request_for_branch_at(
                &o.base_url,
                &token,
                &repo.owner,
                &repo.name,
                branch,
            )
            .await?
        }
        None => {
            github::find_open_pull_request_for_branch(&token, &repo.owner, &repo.name, branch)
                .await?
        }
    };
    Ok(pr.map(|pr| BranchPullRequest {
        number: pr.number,
        title: pr.title,
    }))
}

/// The id of an existing session in `repo_id` already tracking pull request
/// `number`, or `None` — the "session_id" half of [`pull_requests`]'s join
/// (see its own doc), split out as a pure function over an already-fetched
/// `sessions` list so it's unit-testable without a real GitHub call (only
/// this module's own tests need a store, and they build one in-memory). A
/// `local_branch` session never matches (its
/// `kind` isn't `SessionKind::PullRequest`), so this only ever needs to
/// check `repo_id` and the PR number.
///
/// `min_by_key(|s| s.id.0)`, not the first match `list_sessions()` happens
/// to return: `Store::list_sessions` has no `ORDER BY`, so its row order
/// isn't guaranteed, and `Store::find_session_by_kind` (the one other place
/// "the session for this repo+kind" is resolved) breaks that same
/// theoretical tie by lowest id (`ORDER BY id LIMIT 1`) — this matches that
/// convention rather than picking arbitrarily. In practice
/// `SessionAlreadyExists` keeps a repo from ever holding two sessions for
/// the same PR number at once, so there is no real tie to break today.
fn session_id_for_pr(sessions: &[SessionRecord], repo_id: RepoId, number: u64) -> Option<i64> {
    sessions
        .iter()
        .filter(|s| {
            s.repo_id == repo_id
                && matches!(&s.kind, SessionKind::PullRequest { number: n } if *n == number)
        })
        .min_by_key(|s| s.id.0)
        .map(|s| s.id.0)
}

/// Query of `GET /api/git-toplevel`.
#[derive(Debug, Deserialize)]
pub(crate) struct GitToplevelQuery {
    /// Absolute path of the directory to check.
    pub path: PathBuf,
}

/// `GET /api/git-toplevel?path=<absolute>`: the check run right after the
/// web UI's native directory picker returns (docs/design.md §17 「IPC」).
/// Nothing is registered or created. A relative path is 400; a path that is
/// missing or not in a git work tree is a 200 with `toplevel: null`.
pub(crate) async fn git_toplevel(
    State(state): State<AppState>,
    AppQuery(query): AppQuery<GitToplevelQuery>,
) -> Result<Json<GitToplevel>, ApiError> {
    let result = blocking(&state.service, move |_service| {
        session::git_toplevel(&query.path)
    })
    .await?;
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serpiff_core::git::Sha;
    use serpiff_core::store::{NewRepo, NewSession, Store, WorktreeMode};

    use super::*;

    /// Windows (and macOS) ignore case, and the path has no `\\?\` prefix.
    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn comparable_ignores_case_and_has_no_verbatim_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("MixedCase");
        std::fs::create_dir(&sub).unwrap();
        let a = comparable(&sub);
        let b = comparable(&dir.path().join("MIXEDcase").join("New"));
        assert!(!a.to_string_lossy().starts_with("\\\\?\\"));
        assert_eq!(a.join("new"), b);
    }

    #[test]
    fn delete_timings_sum_and_keep_the_slowest_teardown() {
        let mut t = DeleteTimings::default();
        assert!(t.slowest.is_none());
        t.record_teardown(7, Duration::from_millis(30));
        t.record_teardown(8, Duration::from_millis(90));
        t.record_teardown(9, Duration::from_millis(50));
        assert_eq!(t.sessions, 3);
        assert_eq!(t.teardown, Duration::from_millis(170));
        assert_eq!(t.slowest, Some((8, Duration::from_millis(90))));
    }

    fn sha(hex_prefix: &str) -> Sha {
        format!("{hex_prefix:0<40}")
            .parse()
            .expect("valid test sha")
    }

    /// A throwaway, in-memory `Store` (never touches disk) with two repos
    /// and, in the first, one `pull_request` session (#7) and one
    /// `local_branch` session — enough to exercise every branch of
    /// `session_id_for_pr` without a real GitHub call or SQLite file.
    struct Fixture {
        store: Store,
        repo_a: RepoId,
        repo_b: RepoId,
        pr7_session_id: i64,
    }

    fn fixture() -> Fixture {
        let store = Store::open_in_memory().expect("open in-memory store");
        let repo_a = store
            .insert_repo(&NewRepo {
                path: PathBuf::from("/a"),
                owner: "o".to_string(),
                name: "a".to_string(),
                worktree_root: None,
            })
            .expect("insert repo a");
        let repo_b = store
            .insert_repo(&NewRepo {
                path: PathBuf::from("/b"),
                owner: "o".to_string(),
                name: "b".to_string(),
                worktree_root: None,
            })
            .expect("insert repo b");
        let pr7_session_id = store
            .insert_session(&NewSession {
                repo_id: repo_a,
                kind: SessionKind::PullRequest { number: 7 },
                title: None,
                base_ref: "origin/main".to_string(),
                head_sha: sha("1"),
                merge_base_sha: sha("0"),
                worktree_path: PathBuf::from("/wt/7"),
                worktree_mode: WorktreeMode::Managed,
            })
            .expect("insert pr session")
            .0;
        store
            .insert_session(&NewSession {
                repo_id: repo_a,
                kind: SessionKind::LocalBranch {
                    name: "feature".to_string(),
                },
                title: None,
                base_ref: "origin/main".to_string(),
                head_sha: sha("2"),
                merge_base_sha: sha("0"),
                worktree_path: PathBuf::from("/wt/feature"),
                worktree_mode: WorktreeMode::Managed,
            })
            .expect("insert branch session");
        Fixture {
            store,
            repo_a,
            repo_b,
            pr7_session_id,
        }
    }

    #[test]
    fn resolve_review_request_repo_prefers_the_repo_with_a_session_then_lowest_id() {
        let f = fixture();
        let records = |ids: &[(RepoId, &str, &str)]| -> Vec<RepoRecord> {
            ids.iter()
                .map(|(id, o, n)| {
                    let mut r = f.store.get_repo(*id).expect("get").expect("repo");
                    r.owner = o.to_string();
                    r.name = n.to_string();
                    r
                })
                .collect()
        };
        // repo_b is registered first in the slice but has no session; repo_a
        // (same owner/name up to case) tracks PR 7.
        let repos = records(&[(f.repo_b, "o", "x"), (f.repo_a, "O", "X")]);
        let sessions = f.store.list_sessions().expect("list");
        let (repo, sid) = resolve_review_request_repo(&repos, &sessions, 0, 7);
        assert_eq!((repo.id, sid), (f.repo_a, Some(f.pr7_session_id)));
        // No session for PR 8: the lowest repo id wins.
        let (repo, sid) = resolve_review_request_repo(&repos, &sessions, 1, 8);
        assert_eq!((repo.id, sid), (f.repo_a.min(f.repo_b), None));
        // A different owner/name is never merged in.
        let repos = records(&[(f.repo_b, "o", "x"), (f.repo_a, "o", "y")]);
        let (repo, sid) = resolve_review_request_repo(&repos, &sessions, 0, 7);
        assert_eq!((repo.id, sid), (f.repo_b, None));
    }

    fn mark(number: u64, seen: Option<&str>, dismissed: Option<&str>) -> ReviewRequestMark {
        ReviewRequestMark {
            owner: "o".to_string(),
            name: "x".to_string(),
            number,
            seen_requested_at: seen.map(str::to_string),
            dismissed_requested_at: dismissed.map(str::to_string),
            auto_created_requested_at: None,
        }
    }

    /// The fixture's repos relabelled `o/x` (repo_a, session for PR 7) and
    /// `O/X` (repo_b, none), plus the sessions.
    fn same_slug_repos(f: &Fixture) -> (Vec<RepoRecord>, Vec<SessionRecord>) {
        let repos = [f.repo_a, f.repo_b]
            .iter()
            .zip([("o", "x"), ("O", "X")])
            .map(|(id, (o, n))| {
                let mut r = f.store.get_repo(*id).expect("get").expect("repo");
                r.owner = o.to_string();
                r.name = n.to_string();
                r
            })
            .collect();
        (repos, f.store.list_sessions().expect("list"))
    }

    #[test]
    fn flags_are_new_without_any_record() {
        let f = fixture();
        let (repos, _) = same_slug_repos(&f);
        // PR 99 has no session and no mark.
        assert_eq!(
            review_request_flags(&[], &[], &repos, ("o", "x"), 99, "2026-10-08T12:00:00Z"),
            (true, false)
        );
    }

    #[test]
    fn flags_seen_and_dismissed_compare_instants() {
        let f = fixture();
        let (repos, _) = same_slug_repos(&f);
        let at = "2026-10-08T12:00:00Z";
        let flags = |m: ReviewRequestMark, requested_at: &str| {
            review_request_flags(&[m], &[], &repos, ("O", "X"), 5, requested_at)
        };
        // Seen at the same instant (written with a fraction and an offset).
        assert_eq!(
            flags(mark(5, Some("2026-10-08T21:00:00.0+09:00"), None), at),
            (false, false)
        );
        // `.123Z` is after `Z` as an instant although it sorts before as text.
        assert_eq!(
            flags(mark(5, Some("2026-10-08T12:00:00.123Z"), None), at),
            (false, false)
        );
        assert_eq!(
            flags(mark(5, Some(at), None), "2026-10-08T12:00:00.123Z"),
            (true, false)
        );
        // A re-request (later requested_at) is new again and undoes a dismissal.
        assert_eq!(flags(mark(5, Some(at), Some(at)), at), (false, true));
        assert_eq!(
            flags(mark(5, Some(at), Some(at)), "2026-10-09T00:00:00Z"),
            (true, false)
        );
        // Dismissed wins over everything: not new.
        assert_eq!(flags(mark(5, None, Some(at)), at), (false, true));
        // An unreadable record counts as absent.
        assert_eq!(
            flags(mark(5, Some("garbage"), Some("garbage")), at),
            (true, false)
        );
        // Another PR's or repo's mark does not apply.
        assert_eq!(
            review_request_flags(&[mark(6, Some(at), None)], &[], &repos, ("o", "x"), 5, at),
            (true, false)
        );
        let mut other_repo = mark(5, Some(at), None);
        other_repo.name = "y".to_string();
        assert_eq!(
            review_request_flags(&[other_repo], &[], &repos, ("o", "x"), 5, at),
            (true, false)
        );
    }

    #[test]
    fn flags_a_session_created_since_the_request_is_not_new() {
        let f = fixture();
        let (repos, sessions) = same_slug_repos(&f);
        let at = "2026-10-08T12:00:00Z";
        let mut sessions = sessions;
        let pr7 = |sessions: &[SessionRecord]| {
            review_request_flags(&[], sessions, &repos, ("o", "x"), 7, at)
        };
        // Created after the request (in repo_a; asked for as repo_b's O/X).
        for s in &mut sessions {
            s.created_at = "2026-10-08T12:00:00.123Z".to_string();
        }
        assert_eq!(pr7(&sessions), (false, false));
        // Created before the request: still new (a re-request after the
        // session was made).
        for s in &mut sessions {
            s.created_at = "2026-10-08T11:59:59.999Z".to_string();
        }
        assert_eq!(pr7(&sessions), (true, false));
        // A local-branch session never counts, nor another PR number.
        for s in &mut sessions {
            s.created_at = "2027-01-01T00:00:00Z".to_string();
        }
        assert_eq!(
            review_request_flags(&[], &sessions, &repos, ("o", "x"), 8, at),
            (true, false)
        );
        // A session of a different owner/name does not count.
        assert_eq!(
            review_request_flags(&[], &sessions, &repos, ("o", "other"), 7, at),
            (true, false)
        );
    }

    #[test]
    fn flags_an_unopened_auto_created_session_does_not_count_as_made_after_the_request() {
        // docs/design.md §34 「新規」, §45: until it is opened it stays new.
        let f = fixture();
        let (repos, mut sessions) = same_slug_repos(&f);
        let at = "2026-10-08T12:00:00Z";
        for s in &mut sessions {
            s.created_at = "2026-10-08T12:00:00.123Z".to_string();
        }
        let pr7 = |sessions: &[SessionRecord]| {
            review_request_flags(&[], sessions, &repos, ("o", "x"), 7, at)
        };
        assert_eq!(pr7(&sessions), (false, false));
        for s in &mut sessions {
            s.auto_requested_at = Some(at.to_string());
        }
        assert_eq!(pr7(&sessions), (true, false), "auto-created, not opened");
        // Opened: the field is cleared (and the mark made seen), no longer new.
        for s in &mut sessions {
            s.auto_requested_at = None;
        }
        assert_eq!(pr7(&sessions), (false, false));
    }

    #[test]
    fn flags_use_the_stored_session_created_at_format() {
        // The real `NOW_SQL` string, through a real store.
        let f = fixture();
        let (repos, sessions) = same_slug_repos(&f);
        let created = sessions
            .iter()
            .find(|s| s.id.0 == f.pr7_session_id)
            .expect("session")
            .created_at
            .clone();
        let before = "2000-01-01T00:00:00Z";
        let after = "2999-01-01T00:00:00Z";
        assert_eq!(
            review_request_flags(&[], &sessions, &repos, ("o", "x"), 7, before),
            (false, false),
            "created {created}"
        );
        assert_eq!(
            review_request_flags(&[], &sessions, &repos, ("o", "x"), 7, after),
            (true, false)
        );
    }

    fn rr_result(rows: &[(usize, u64)], truncated: bool) -> github::ReviewRequests {
        github::ReviewRequests {
            items: rows
                .iter()
                .map(|(repo_index, number)| github::ReviewRequestRow {
                    repo_index: *repo_index,
                    requested_at: "2026-10-08T12:00:00Z".to_string(),
                    personal_requested_at: None,
                    is_cross_repository: false,
                    head_sha: None,
                    base_ref_name: None,
                    pull_request: PullRequestSummary {
                        number: *number,
                        title: "t".to_string(),
                        draft: false,
                        updated_at: "2026-10-08T12:00:00Z".to_string(),
                        author: None,
                        state: github::PullRequestListState::Open,
                        labels: Vec::new(),
                        labels_total: 0,
                        review_decision: None,
                    },
                })
                .collect(),
            total: rows.len() as u32,
            truncated,
        }
    }

    const FAR_FUTURE: &str = "9999-01-01T00:00:00.000Z";

    fn seed_marks(store: &Store) {
        let at = "2026-10-08T12:00:00Z".to_string();
        let item = |o: &str, n: &str, num: u64| (o.to_string(), n.to_string(), num, at.clone());
        store
            .mark_review_requests_seen(&[
                item("o", "a", 1),
                item("o", "a", 2),
                item("o", "b", 1),
                item("removed", "repo", 1),
            ])
            .expect("seed");
    }

    #[test]
    fn sweep_deletes_only_missing_prs_of_searched_repos() {
        let store = Store::open_in_memory().expect("store");
        seed_marks(&store);
        let searched = vec![
            ("O".to_string(), "A".to_string()),
            ("o".to_string(), "b".to_string()),
        ];
        // PR a#1 is still requested; a#2 and b#1 are gone; the unregistered
        // repo's mark is left alone.
        let result = rr_result(&[(0, 1)], false);
        let deleted = sweep_review_request_marks(
            &store,
            &searched,
            &crate::review_request_poller::present_rows(&searched, &result),
            result.truncated,
            FAR_FUTURE,
        )
        .expect("sweep");
        assert_eq!(deleted, 2);
        let left: Vec<_> = store
            .list_review_request_marks()
            .expect("list")
            .into_iter()
            .map(|m| (m.owner, m.name, m.number))
            .collect();
        assert_eq!(
            left,
            vec![
                ("o".to_string(), "a".to_string(), 1),
                ("removed".to_string(), "repo".to_string(), 1)
            ]
        );
    }

    #[test]
    fn sweep_does_nothing_when_the_search_was_cut() {
        let store = Store::open_in_memory().expect("store");
        seed_marks(&store);
        let searched = vec![("o".to_string(), "a".to_string())];
        let result = rr_result(&[], true);
        let deleted = sweep_review_request_marks(
            &store,
            &searched,
            &crate::review_request_poller::present_rows(&searched, &result),
            result.truncated,
            FAR_FUTURE,
        )
        .expect("sweep");
        assert_eq!(deleted, 0);
        assert_eq!(store.list_review_request_marks().expect("list").len(), 4);
    }

    #[test]
    fn session_id_for_pr_finds_a_tracked_pull_request() {
        let f = fixture();
        let sessions = f.store.list_sessions().expect("list sessions");
        assert_eq!(
            session_id_for_pr(&sessions, f.repo_a, 7),
            Some(f.pr7_session_id)
        );
    }

    #[test]
    fn session_id_for_pr_is_none_for_an_untracked_number() {
        let f = fixture();
        let sessions = f.store.list_sessions().expect("list sessions");
        assert_eq!(session_id_for_pr(&sessions, f.repo_a, 999), None);
    }

    #[test]
    fn session_id_for_pr_never_crosses_repos() {
        // The same PR number, tracked in repo_a, must not match repo_b.
        let f = fixture();
        let sessions = f.store.list_sessions().expect("list sessions");
        assert_eq!(session_id_for_pr(&sessions, f.repo_b, 7), None);
    }

    #[test]
    fn session_id_for_pr_ignores_a_local_branch_session() {
        let f = fixture();
        let sessions = f.store.list_sessions().expect("list sessions");
        // No `pull_request` session tracks number 0 anywhere — the
        // `local_branch` session in the fixture must never match.
        assert_eq!(session_id_for_pr(&sessions, f.repo_a, 0), None);
    }

    #[test]
    fn session_id_for_pr_breaks_a_tie_by_lowest_id() {
        // No `UNIQUE` constraint backs (repo_id, kind, pr_number) at the
        // store level (`Store::find_session_by_kind`'s own doc) — this
        // exercises the case (unreachable through the app itself, which
        // checks `SessionAlreadyExists` before inserting) where two
        // sessions somehow exist for the same repo+PR, and confirms the
        // tie breaks the same way `find_session_by_kind` does: lowest id,
        // not whichever happens to come first in the slice.
        let f = fixture();
        let dup_id = f
            .store
            .insert_session(&NewSession {
                repo_id: f.repo_a,
                kind: SessionKind::PullRequest { number: 7 },
                title: None,
                base_ref: "origin/main".to_string(),
                head_sha: sha("3"),
                merge_base_sha: sha("0"),
                worktree_path: PathBuf::from("/wt/7-dup"),
                worktree_mode: WorktreeMode::Managed,
            })
            .expect("insert duplicate pr session")
            .0;
        assert!(
            dup_id > f.pr7_session_id,
            "the duplicate must sort after the fixture's own PR session"
        );

        let mut sessions = f.store.list_sessions().expect("list sessions");
        // Deliberately reversed, so this doesn't just happen to pass because
        // the store returns rows in insertion order.
        sessions.reverse();

        assert_eq!(
            session_id_for_pr(&sessions, f.repo_a, 7),
            Some(f.pr7_session_id)
        );
    }
}
