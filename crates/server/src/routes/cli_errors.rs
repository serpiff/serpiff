//! `POST` / `GET /api/cli-errors`: `serp` failures shown in the app window
//! (docs/design.md §32 "`--open` の失敗をアプリに出す").

use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, AppJson};
use crate::state::{AppState, CliError, CliErrors, MAX_FIELD_BYTES};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PostRequest {
    target: String,
    message: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct ListResponse {
    errors: Vec<CliError>,
}

/// 404 when not in the app (no hook: `serpiffd serve`).
fn app_only(state: &AppState) -> Result<Arc<CliErrors>, ApiError> {
    state.cli_errors.clone().ok_or_else(|| {
        ApiError::new(
            StatusCode::NOT_FOUND,
            "not running in the app: there is no window to show errors in",
        )
    })
}

/// Queues the failure (dropping the oldest beyond `CLI_ERRORS_MAX`), runs the
/// app's hook, answers 204.
pub(crate) async fn post(
    State(state): State<AppState>,
    AppJson(request): AppJson<PostRequest>,
) -> Result<StatusCode, ApiError> {
    let errors = app_only(&state)?;
    for (name, value) in [("target", &request.target), ("message", &request.message)] {
        if value.len() > MAX_FIELD_BYTES {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                format!("{name} is over {MAX_FIELD_BYTES} bytes"),
            ));
        }
    }
    errors.push(CliError {
        target: request.target,
        message: request.message,
    });
    Ok(StatusCode::NO_CONTENT)
}

/// Takes the queued failures (oldest first), leaving the queue empty.
pub(crate) async fn get(State(state): State<AppState>) -> Result<Json<ListResponse>, ApiError> {
    let errors = app_only(&state)?;
    let taken = std::mem::take(&mut *errors.queue.lock().unwrap_or_else(|e| e.into_inner()));
    Ok(Json(ListResponse {
        errors: taken.into(),
    }))
}
