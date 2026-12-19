//! `/api/sessions/{id}/setup/*`: the repository's setup script in one session's
//! worktree (docs/design.md §39, Issue #416).

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use serde::Serialize;

use serpiff_core::store::{SessionId, SetupState, WorktreeMode};

use crate::error::{ApiError, AppPath};
use crate::routes::load_session;
use crate::setup_script::{StartError, StopKind, log_path, read_log_tail};
use crate::state::AppState;

/// The header [`run`] requires. `Run again` starts a process, so, like
/// `X-Serpiff-Storybook` (`routes::storybook`), `X-Serpiff-Suggestions` and the
/// other routes that start one, a plain `serpiffd serve` with no startup token
/// must not let any site reach it with a body-less `no-cors` `POST`: a header
/// outside the CORS-safelisted set forces a preflight this server never answers
/// with the `Access-Control-Allow-*` headers a browser would need (docs/design.md
/// §3「変えないもの」, §39). `cancel` only stops a process, so it needs none.
pub(crate) const SETUP_HEADER_NAME: &str = "x-serpiff-setup";
const SETUP_HEADER_VALUE: &str = "1";

/// 403 unless `headers` carries [`SETUP_HEADER_NAME`] set to exactly `1`.
fn require_header(headers: &HeaderMap) -> Result<(), ApiError> {
    let ok = headers
        .get(SETUP_HEADER_NAME)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == SETUP_HEADER_VALUE);
    if ok {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("missing or invalid {SETUP_HEADER_NAME} header"),
        ))
    }
}

/// Body of `GET .../setup/log` (and, without the log, of `run` and `cancel`).
#[derive(Debug, Serialize)]
pub(crate) struct SetupLogResponse {
    /// The last run's state; `null` when it never ran.
    setup: Option<SetupState>,
    /// The end of the log (at most 256 KiB), as text. Empty without a log.
    log: String,
    /// The log is longer than `log`: its beginning is left out.
    truncated: bool,
}

/// `{ "setup": ... }`, the body of `run` and `cancel`.
#[derive(Debug, Serialize)]
pub(crate) struct SetupStateResponse {
    setup: Option<SetupState>,
}

/// `GET /api/sessions/{id}/setup/log`: the end of the log and the state. The
/// web polls it while the run is going.
pub(crate) async fn log(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<SetupLogResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let path = log_path(&state.service.config().setup_logs_root, id);
    let (log, truncated) = read_log_tail(&path).await.map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("could not read the setup log: {e}"),
        )
    })?;
    Ok(Json(SetupLogResponse {
        setup: session.setup,
        log,
        truncated,
    }))
}

/// `POST /api/sessions/{id}/setup/run`: `Run again`. 202 with the `running`
/// state; 409 while a run is in progress or reserved (its worktree is being
/// made again), and 409 `worktree_preparing` / `worktree_unassigned` for a
/// session without a worktree (docs/design.md §42); 400 for an external worktree and for
/// a repository without a script; 403 without [`SETUP_HEADER_NAME`] (checked
/// first, so an unauthorized caller learns nothing about the session). The session's language servers are stopped
/// first (by the run), and start again with the next request after it.
pub(crate) async fn run(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<SetupStateResponse>), ApiError> {
    require_header(&headers)?;
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    if session.worktree_mode != WorktreeMode::Managed {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "the setup script runs in managed worktrees only",
        ));
    }
    let repo_id = session.repo_id;
    let repo = crate::blocking(&state.service, move |service| {
        service
            .store()
            .get_repo(repo_id)?
            .ok_or(serpiff_core::Error::NotFound("repo", repo_id.0))
    })
    .await?;
    if repo.setup_script.is_none() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "the repository has no setup script",
        ));
    }
    // A reservation (the worktree is being made again right now) counts: the
    // directory may not be there yet, and a refresh is already on it.
    if state.setup.is_running(id) {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "the setup script is already running",
        ));
    }
    // No slot yet (docs/design.md §42): nothing to run in. `code` tells the web
    // which of the two it is.
    if session.worktree_path.as_os_str().is_empty() {
        return Err(no_worktree(&state, id));
    }
    // Refresh makes it again; a run in a directory that is not there would only
    // fail to start.
    if !session.worktree_path.is_dir() {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "the session's worktree does not exist; refresh the session to make it again",
        ));
    }
    match state.setup.start(&state, &session, &repo).await {
        Ok(started) => Ok((
            StatusCode::ACCEPTED,
            Json(SetupStateResponse {
                setup: Some(started),
            }),
        )),
        // `Superseded` only comes from the start after a worktree was made
        // again; a manual run never gets it.
        Err(StartError::AlreadyRunning | StartError::Superseded) => Err(ApiError::new(
            StatusCode::CONFLICT,
            "the setup script is already running",
        )),
        Err(StartError::NoScript) => Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "the repository has no setup script",
        )),
        Err(StartError::Closed) => Err(ApiError::new(
            StatusCode::CONFLICT,
            "the session is being deleted",
        )),
        Err(StartError::NoWorktree) => Err(no_worktree(&state, id)),
        Err(StartError::Store(e)) => Err(e.into()),
    }
}

/// The 409 of a `Run` for a session that has no worktree (docs/design.md §42):
/// `code` is `worktree_preparing` while one is being assigned and
/// `worktree_unassigned` when it has none and none is under way.
fn no_worktree(state: &AppState, id: SessionId) -> ApiError {
    if state.service.is_assigning(id) {
        ApiError::new(
            StatusCode::CONFLICT,
            "the session's worktree is being prepared",
        )
        .with_code("worktree_preparing")
    } else {
        ApiError::new(
            StatusCode::CONFLICT,
            "the session has no worktree yet; open the session to get one",
        )
        .with_code("worktree_unassigned")
    }
}

/// `POST /api/sessions/{id}/setup/cancel`: kills the run's process tree and
/// answers once it has ended (`canceled`). Without a run it changes nothing
/// and answers the current state, so a Cancel that lost the race with the run's
/// own end is not an error.
pub(crate) async fn cancel(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<SetupStateResponse>, ApiError> {
    let id = SessionId(id);
    load_session(&state, id).await?;
    state.setup.stop(id, StopKind::Cancel).await;
    let session = load_session(&state, id).await?;
    Ok(Json(SetupStateResponse {
        setup: session.setup,
    }))
}
