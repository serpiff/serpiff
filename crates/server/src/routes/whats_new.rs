//! `GET /api/whats-new`: the version whose changelog the web shows once after an update
//! (docs/design.md §17 「更新の後の変更点の表示」).

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Serialize;

use crate::error::ApiError;
use crate::state::AppState;

#[derive(Debug, Serialize)]
struct WhatsNew {
    version: String,
}

/// 404 when not in the app (no hook: `serpiffd serve`). Otherwise the app's hook takes the
/// version out: 200 `{ "version" }` the first time, 204 after that (or when there is none).
pub(crate) async fn get(State(state): State<AppState>) -> Result<Response, ApiError> {
    let hook = state.whats_new.clone().ok_or_else(|| {
        ApiError::new(
            StatusCode::NOT_FOUND,
            "not running in the app: there is no update to show",
        )
    })?;
    Ok(match hook() {
        Some(version) => Json(WhatsNew { version }).into_response(),
        None => StatusCode::NO_CONTENT.into_response(),
    })
}
