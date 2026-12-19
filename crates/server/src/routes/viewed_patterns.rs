//! The Viewed patterns routes (Issue #773, docs/design.md §40 "API"): the
//! repository's settings, the files the patterns match, marking them Viewed in
//! one go, and clearing the "run at creation" mark.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use serpiff_core::git::Sha;
use serpiff_core::session::ViewedPatternMatches;
use serpiff_core::store::{RepoId, RepoSettings, RepoSettingsPatch, SessionId};

use crate::blocking;
use crate::error::{ApiError, AppJson, AppPath, AppQuery};
use crate::state::{AppState, Event};

/// `GET /api/repos/:id/settings`.
pub(crate) async fn get_repo_settings(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<RepoSettings>, ApiError> {
    let id = RepoId(id);
    let settings = blocking(&state.service, move |service| service.repo_settings(id)).await?;
    Ok(Json(settings))
}

/// `PUT /api/repos/:id/settings`: a partial update (an absent field is left
/// alone; an unknown one is rejected); answers with the settings as they are
/// afterwards. A wrong pattern is 400 `invalid_pattern` with its `line`, and
/// nothing is written.
pub(crate) async fn put_repo_settings(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(patch): AppJson<RepoSettingsPatch>,
) -> Result<Json<RepoSettings>, ApiError> {
    let id = RepoId(id);
    let after = blocking(&state.service, move |service| {
        service.update_repo_settings(id, patch)
    })
    .await?;
    Ok(Json(after))
}

/// Query of [`matches`].
#[derive(Debug, Deserialize)]
pub(crate) struct MatchesQuery {
    /// Patterns to judge by instead of the saved ones (a draft being edited).
    #[serde(default)]
    patterns: Option<String>,
}

/// `GET /api/sessions/:id/viewed-patterns/matches[?patterns=]`.
pub(crate) async fn matches(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<MatchesQuery>,
) -> Result<Json<ViewedPatternMatches>, ApiError> {
    let id = SessionId(id);
    let found = blocking(&state.service, move |service| {
        service.viewed_pattern_matches(id, q.patterns.as_deref())
    })
    .await?;
    Ok(Json(found))
}

/// Body of [`mark`].
#[derive(Debug, Deserialize)]
pub(crate) struct MarkBody {
    /// The files to mark: the list the confirmation showed.
    paths: Vec<String>,
    /// The head the list was made at; a different current head is
    /// `409 head_moved` and nothing is written.
    expected_head: String,
}

/// Response of [`mark`].
#[derive(Debug, Serialize)]
pub(crate) struct MarkResponse {
    /// The paths that were written.
    marked: Vec<String>,
}

/// `POST /api/sessions/:id/viewed-patterns/mark`: marks the files Viewed under
/// one lock with one diff (docs/design.md §40 "Viewed の付け方"). GitHub's
/// Viewed sync is requested once at the end, when any file's Viewed flipped
/// (like `PUT state`), also when a later file failed after earlier ones were
/// written. Like `PUT state` it sends no SSE event: the web that ran it
/// refetches the files itself.
pub(crate) async fn mark(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<MarkBody>,
) -> Result<Json<MarkResponse>, ApiError> {
    let id = SessionId(id);
    let expected_head: Sha = body.expected_head.parse()?;
    let (outcome, error) = crate::blocking_core(&state.service, move |service| {
        Ok(service.mark_viewed_by_patterns(id, &body.paths, &expected_head))
    })
    .await?;
    if outcome.viewed_changed {
        state.request_github_sync(id).await;
    }
    if let Some(error) = error {
        return Err(error.into());
    }
    Ok(Json(MarkResponse {
        marked: outcome.marked,
    }))
}

/// `POST /api/sessions/:id/viewed-patterns/pending/clear`: 204, also when the
/// mark was not set.
pub(crate) async fn clear_pending(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<StatusCode, ApiError> {
    let id = SessionId(id);
    let changed = blocking(&state.service, move |service| {
        service.clear_viewed_patterns_pending(id)
    })
    .await?;
    if changed {
        let _ = state.events.send(Event::SessionUpdated { session_id: id });
    }
    Ok(StatusCode::NO_CONTENT)
}
