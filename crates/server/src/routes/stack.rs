//! `GET /api/sessions/{id}/stack`: the stacked pull request the session's PR is
//! in, every entry of it (docs/design.md §74, docs/github-api.md §17).
//!
//! Same flow as `routes::details`: `load_session` → `pr_target` (no PR target
//! is 404 before any GitHub call) → one GraphQL read. Never cached, and nothing
//! is written to the store (unlike `GET merge`, which saves `pr_state`).

use axum::Json;
use axum::extract::State;
use serde::Serialize;

use serpiff_core::github::{self, PrStack};

use super::checks::checks_error;
use super::details::{graphql_url, target};
use crate::error::{ApiError, AppPath};
use crate::state::AppState;

#[derive(Debug, Serialize)]
pub(crate) struct StackResponse {
    stack: Option<PrStack>,
    poll_interval_secs: u64,
}

/// `GET /api/sessions/{id}/stack`.
pub(crate) async fn get_stack(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<StackResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let stack =
        github::pull_request_stack_at(graphql_url(&state), &token, &repo.owner, &repo.name, number)
            .await
            .map_err(checks_error)?;
    Ok(Json(StackResponse {
        stack,
        poll_interval_secs: state.service.config().poll_interval_secs,
    }))
}
