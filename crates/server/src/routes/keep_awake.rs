//! `/api/keep-awake`: keeping the Mac awake (docs/design.md §86).
//!
//! - `GET` — `{ "on": bool }`.
//! - `PUT { "on": bool }` — answers `{ "on": bool }`; the same value as now does nothing. 500 when
//!   `caffeinate` cannot be started (the state stays off).
//!
//! Behind the consent gate like every other route (§22): it is used after the agreement.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::{ApiError, AppJson};
use crate::state::AppState;

#[derive(Deserialize)]
pub(super) struct Body {
    on: bool,
}

pub(super) async fn get(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "on": state.keep_awake.is_on() }))
}

pub(super) async fn put(
    State(state): State<AppState>,
    AppJson(body): AppJson<Body>,
) -> Result<Json<Value>, ApiError> {
    let on = state.keep_awake.set(body.on).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("could not keep the Mac awake: {e}"),
        )
    })?;
    Ok(Json(json!({ "on": on })))
}
