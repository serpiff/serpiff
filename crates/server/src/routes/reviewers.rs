//! `GET`/`POST`/`DELETE /api/sessions/{id}/reviewers` and
//! `GET /api/sessions/{id}/reviewers/candidates`: the pull request's
//! reviewers, and adding, re-requesting and removing review requests —
//! docs/design.md §43, docs/github-api.md §16.
//!
//! Same flow as `routes::merge`: `load_session` → `pr_target` (no
//! PR target is 404 before any GitHub call) → the input → GitHub. Never
//! cached server-side. Not to be confused with §34's review-request chips
//! (`review_requests`), which are the requests made to the viewer.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use serpiff_core::github::{
    self, CandidateKind, Reviewer, ReviewerCandidate, ReviewerKind, ReviewerState, Reviewers,
};
use serpiff_core::store::{RECENT_REVIEWERS_KEPT, RecentReviewer, RepoRecord, SessionId};

use super::checks::checks_error;
use super::sessions::repo_and_token;
use super::{clean_names, load_session, pr_target};
use crate::error::{ApiError, AppJson, AppPath, AppQuery};
use crate::state::AppState;

/// Response of `POST`: the list as GitHub reports it after the request, plus
/// what GitHub silently left out (§43: people without access, the author).
#[derive(Debug, Serialize)]
pub(crate) struct RequestedReviewers {
    #[serde(flatten)]
    reviewers: ReviewersResponse,
    not_added: Vec<String>,
}

/// core's [`Reviewers`] plus the configured `poll_interval_secs` (like `routes::checks`): only the
/// web's timed re-read uses it (§43 「取り直し」), so it rides on every reviewers response.
#[derive(Debug, Serialize)]
pub(crate) struct ReviewersResponse {
    #[serde(flatten)]
    reviewers: Reviewers,
    poll_interval_secs: u64,
}

fn with_poll(state: &AppState, reviewers: Reviewers) -> ReviewersResponse {
    ReviewersResponse {
        reviewers,
        poll_interval_secs: state.service.config().poll_interval_secs,
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct Candidates {
    items: Vec<ReviewerCandidate>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CandidatesQuery {
    #[serde(default)]
    q: String,
}

/// Body of `POST` and `DELETE`: user logins and Teams as `org/slug`.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct ReviewersBody {
    #[serde(default)]
    users: Vec<String>,
    #[serde(default)]
    teams: Vec<String>,
}

/// Trims the names, drops blanks and repeats, and refuses (400) a body that
/// names nobody. A Team must be `org/slug` of the repository's own owner. Pure.
fn checked_body(body: ReviewersBody, owner: &str) -> Result<ReviewersBody, ApiError> {
    let users = clean_names(body.users);
    let teams = clean_names(body.teams);
    if users.is_empty() && teams.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "name at least one user or team",
        ));
    }
    if let Some(bad) = teams.iter().find(|t| {
        t.split_once('/')
            .is_none_or(|(o, s)| !o.eq_ignore_ascii_case(owner) || s.is_empty() || s.contains('/'))
    }) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("a team must be written {owner}/slug: {bad}"),
        ));
    }
    Ok(ReviewersBody { users, teams })
}

/// Refuses (400) a login that is a Bot among the current rows: GitHub's REST
/// removal cannot take a Bot off, and serpiff does not request one (§43).
fn refuse_bots(users: &[String], rows: &[Reviewer], verb: &str) -> Result<(), ApiError> {
    let bot = users.iter().find(|u| {
        rows.iter()
            .any(|r| r.kind == ReviewerKind::Bot && r.login.eq_ignore_ascii_case(u))
    });
    match bot {
        Some(login) => Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("bots can't be {verb} from serpiff: {login}"),
        )),
        None => Ok(()),
    }
}

async fn read_reviewers(
    state: &AppState,
    repo: &RepoRecord,
    token: &str,
    number: u64,
) -> Result<Reviewers, ApiError> {
    match &state.github_api_override {
        Some(o) => {
            github::pull_request_reviewers_at(
                &o.graphql_url,
                token,
                &repo.owner,
                &repo.name,
                number,
            )
            .await
        }
        None => github::pull_request_reviewers(token, &repo.owner, &repo.name, number).await,
    }
    .map_err(checks_error)
}

/// `GET /api/sessions/{id}/reviewers`.
pub(crate) async fn get_reviewers(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<ReviewersResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = pr_target(id, &session)?.number;
    let (repo, token) = repo_and_token(&state, session.repo_id)
        .await
        .map_err(checks_error)?;
    let reviewers = read_reviewers(&state, &repo, &token, number).await?;
    Ok(Json(with_poll(&state, reviewers)))
}

/// `GET /api/sessions/{id}/reviewers/candidates?q=`.
pub(crate) async fn get_candidates(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(query): AppQuery<CandidatesQuery>,
) -> Result<Json<Candidates>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = pr_target(id, &session)?.number;
    let (repo, token) = repo_and_token(&state, session.repo_id)
        .await
        .map_err(checks_error)?;
    // Recent only for an empty input (§43): read up to 20 so the exclusions
    // (author, already requested) still leave 5.
    let recent: Vec<ReviewerCandidate> = if query.q.trim().is_empty() {
        let (owner, name) = (repo.owner.clone(), repo.name.clone());
        crate::blocking(&state.service, move |service| {
            service
                .store()
                .list_recent_reviewers(&owner, &name, RECENT_REVIEWERS_KEPT)
        })
        .await
        .unwrap_or_else(|e| {
            tracing::warn!(error = ?e, "could not read the recent reviewers; leaving Recent out");
            Vec::new()
        })
        .into_iter()
        .map(|r| ReviewerCandidate {
            kind: r.kind,
            login: r.login,
            name: r.display_name,
            avatar_url: r.avatar_url,
            suggested_reason: None,
            recent: false,
        })
        .collect()
    } else {
        Vec::new()
    };
    let items = match &state.github_api_override {
        Some(o) => {
            github::reviewer_candidates_at(
                &o.graphql_url,
                &token,
                &repo.owner,
                &repo.name,
                number,
                &query.q,
                &recent,
            )
            .await
        }
        None => {
            github::reviewer_candidates(&token, &repo.owner, &repo.name, number, &query.q, &recent)
                .await
        }
    }
    .map_err(checks_error)?;
    Ok(Json(Candidates { items }))
}

/// `POST /api/sessions/{id}/reviewers`: adds (or re-requests) the reviewers,
/// then reads the list again and says which of them GitHub did not add.
pub(crate) async fn post_reviewers(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<ReviewersBody>,
) -> Result<Json<RequestedReviewers>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = pr_target(id, &session)?.number;
    let (repo, token) = repo_and_token(&state, session.repo_id)
        .await
        .map_err(checks_error)?;
    let body = checked_body(body, &repo.owner)?;

    let before = read_reviewers(&state, &repo, &token, number).await?;
    refuse_bots(&body.users, &before.reviewers, "requested")?;
    match &state.github_api_override {
        Some(o) => {
            github::request_reviews_at(
                &o.graphql_url,
                &token,
                &before.pr_node_id,
                &body.users,
                &body.teams,
            )
            .await
        }
        None => github::request_reviews(&token, &before.pr_node_id, &body.users, &body.teams).await,
    }
    .map_err(checks_error)?;

    let reviewers = read_reviewers(&state, &repo, &token, number).await?;
    let not_added = github::not_added(&body.users, &body.teams, &reviewers.reviewers);
    remember_reviewers(&state, &repo, &body, &reviewers.reviewers, &not_added).await;
    Ok(Json(RequestedReviewers {
        reviewers: with_poll(&state, reviewers),
        not_added,
    }))
}

/// The rows to remember after a request (§43 "直近に依頼した人"): the asked
/// users and Teams that are `Awaiting` in `rows`, with the row's name and
/// avatar: users first, then Teams, each in the order asked. A user matches
/// only a `User` row (a Bot of the same login is not recorded). Pure.
fn recent_to_record(body: &ReviewersBody, rows: &[Reviewer]) -> Vec<RecentReviewer> {
    let find = |team: bool, login: &str| {
        let want = if team {
            ReviewerKind::Team
        } else {
            ReviewerKind::User
        };
        rows.iter().find(|r| {
            r.state == ReviewerState::Awaiting
                && r.kind == want
                && r.login.eq_ignore_ascii_case(login)
        })
    };
    let users = body.users.iter().map(|u| (false, u));
    let teams = body.teams.iter().map(|t| (true, t));
    users
        .chain(teams)
        .filter_map(|(team, login)| {
            let row = find(team, login)?;
            Some(RecentReviewer {
                kind: if team {
                    CandidateKind::Team
                } else {
                    CandidateKind::User
                },
                login: row.login.clone(),
                display_name: row.name.clone(),
                avatar_url: row.avatar_url.clone(),
            })
        })
        .collect()
}

/// Records who was just requested, and forgets who GitHub did not add. The
/// request itself went through, so a store failure is only logged.
async fn remember_reviewers(
    state: &AppState,
    repo: &RepoRecord,
    body: &ReviewersBody,
    rows: &[Reviewer],
    not_added: &[String],
) {
    let record = recent_to_record(body, rows);
    let gone: Vec<(CandidateKind, String)> = not_added
        .iter()
        .map(|login| {
            let kind = if login.contains('/') {
                CandidateKind::Team
            } else {
                CandidateKind::User
            };
            (kind, login.clone())
        })
        .collect();
    let (owner, name) = (repo.owner.clone(), repo.name.clone());
    let result = crate::blocking(&state.service, move |service| {
        service
            .store()
            .record_recent_reviewers(&owner, &name, &record, &gone)
    })
    .await;
    if let Err(e) = result {
        tracing::warn!(error = ?e, "could not remember the requested reviewers");
    }
}

/// `DELETE /api/sessions/{id}/reviewers`: removes just those requests (REST),
/// then reads the list again.
pub(crate) async fn delete_reviewers(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<ReviewersBody>,
) -> Result<Json<ReviewersResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = pr_target(id, &session)?.number;
    let (repo, token) = repo_and_token(&state, session.repo_id)
        .await
        .map_err(checks_error)?;
    let body = checked_body(body, &repo.owner)?;

    let before = read_reviewers(&state, &repo, &token, number).await?;
    refuse_bots(&body.users, &before.reviewers, "removed")?;
    match &state.github_api_override {
        Some(o) => {
            github::remove_review_requests_at(
                &o.base_url,
                &token,
                &repo.owner,
                &repo.name,
                number,
                &body.users,
                &body.teams,
            )
            .await
        }
        None => {
            github::remove_review_requests(
                &token,
                &repo.owner,
                &repo.name,
                number,
                &body.users,
                &body.teams,
            )
            .await
        }
    }
    .map_err(checks_error)?;

    let reviewers = read_reviewers(&state, &repo, &token, number).await?;
    Ok(Json(with_poll(&state, reviewers)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(users: &[&str], teams: &[&str]) -> ReviewersBody {
        ReviewersBody {
            users: users.iter().map(|s| s.to_string()).collect(),
            teams: teams.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn an_empty_body_is_a_400() {
        for b in [body(&[], &[]), body(&[" "], &[""])] {
            assert_eq!(
                checked_body(b, "acme").unwrap_err().status(),
                StatusCode::BAD_REQUEST
            );
        }
    }

    #[test]
    fn a_team_not_written_owner_slug_is_a_400() {
        for t in ["core", "/core", "acme/", "other/core", "acme/a/b"] {
            assert_eq!(
                checked_body(body(&[], &[t]), "acme").unwrap_err().status(),
                StatusCode::BAD_REQUEST,
                "{t}"
            );
        }
    }

    #[test]
    fn names_are_trimmed_and_deduplicated() {
        let b = checked_body(body(&[" bob", "Bob", "amy"], &["ACME/core "]), "acme").unwrap();
        assert_eq!(b.users, ["bob", "amy"]);
        assert_eq!(b.teams, ["ACME/core"]);
    }
}
