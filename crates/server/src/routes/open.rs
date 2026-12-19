//! `POST /api/open-requests`, `GET /api/open-requests/{id}`, `GET /api/open`:
//! the CLI's requests to open a session in the app window (docs/design.md §7
//! "セッションを開く間の表示", §30 "`--open`").

use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::Serialize;

use serpiff_core::store::{RepoId, SessionId};

use crate::error::{ApiError, AppJson, AppPath};
use crate::open_requests::{OpenRequestBody, accept};
use crate::state::{AppState, MAX_FIELD_BYTES, OpenMode, OpenRequests, OpenResult};

#[derive(Debug, Serialize)]
pub(crate) struct AcceptedResponse {
    id: u64,
}

#[derive(Debug, Serialize)]
pub(crate) struct OpenResponse {
    opening: bool,
    /// The modes of the running requests, each once (Review before Develop);
    /// `opening` is whether this is not empty.
    opening_modes: Vec<OpenMode>,
    session_id: Option<SessionId>,
    /// The id of the request `session_id` came from (what `POST
    /// /api/open-requests` answered as `id`).
    seq: Option<u64>,
    /// The mode of that request; `null` until one has succeeded.
    mode: Option<OpenMode>,
    /// Set when that request was a Develop open of a PR with no Develop
    /// session: the window opens the `New worktree` dialog for it (docs/design.md
    /// §37 "Review と Develop のどちらで開くか"). `session_id` is `null` then.
    develop_pr: Option<DevelopPr>,
}

#[derive(Debug, Serialize)]
pub(crate) struct DevelopPr {
    repo_id: RepoId,
    number: u64,
}

/// 404 when there is no window (`serpiffd serve`: no hook).
fn app_only(state: &AppState) -> Result<Arc<OpenRequests>, ApiError> {
    state.open_session.clone().ok_or_else(|| {
        ApiError::new(
            StatusCode::NOT_FOUND,
            "not running in the app: there is no window to open",
        )
    })
}

/// Accepts the request: answers `202 { id }` at once and leaves the rest to
/// a task of the server, which runs whether or not the client stays
/// connected (`crate::open_requests`). Runs the app's hook for the
/// acceptance. 400 (nothing accepted, no hook) when `target` is over 8 KiB, a
/// path in the body is not absolute, or `mode: develop` comes with `create:
/// true` (docs/design.md §62).
pub(crate) async fn post(
    State(state): State<AppState>,
    AppJson(body): AppJson<OpenRequestBody>,
) -> Result<(StatusCode, Json<AcceptedResponse>), ApiError> {
    let requests = app_only(&state)?;
    if body.target.len() > MAX_FIELD_BYTES {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("target is over {MAX_FIELD_BYTES} bytes"),
        ));
    }
    if let Err(message) = body.validate() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, message));
    }
    let id = accept(state, &requests, body);
    Ok((StatusCode::ACCEPTED, Json(AcceptedResponse { id })))
}

/// The state of one request. 404 for an unknown id or one dropped after the
/// 20 newest finished.
pub(crate) async fn get_one(
    State(state): State<AppState>,
    AppPath(id): AppPath<u64>,
) -> Result<Json<OpenResult>, ApiError> {
    let requests = app_only(&state)?;
    requests.result(id).map(Json).ok_or_else(|| {
        ApiError::new(
            StatusCode::NOT_FOUND,
            format!("open request {id} not found"),
        )
    })
}

/// What the window needs: whether a request is running, and the session of
/// the last one that succeeded with that request's number (`seq`) and mode
/// (and `develop_pr`, when that request was a Develop open that left the
/// dialog to the window).
/// Reading does not empty it: a new success replaces it, a failure leaves it,
/// and all three are `null` until one has succeeded.
pub(crate) async fn get(State(state): State<AppState>) -> Result<Json<OpenResponse>, ApiError> {
    let requests = app_only(&state)?;
    let (opening_modes, last) = requests.current();
    Ok(Json(OpenResponse {
        opening: !opening_modes.is_empty(),
        opening_modes,
        session_id: last.and_then(|l| l.session_id),
        seq: last.map(|l| l.seq),
        mode: last.map(|l| l.mode),
        develop_pr: last
            .and_then(|l| l.develop_pr)
            .map(|(repo_id, number)| DevelopPr { repo_id, number }),
    }))
}
