//! `GET /api/sessions/{id}/details`, `POST`/`DELETE .../details/assignees`,
//! `POST`/`DELETE .../details/labels`, `PUT .../details/milestone`,
//! `PUT .../details/subscription`, `PUT .../details/lock` and
//! `GET .../details/candidates?kind=&q=`: the Details panel's Assignees,
//! Labels, Milestone, Development, Notifications, Participants and Lock
//! conversation — docs/design.md §54 and §56, docs/github-api.md §19 and §21.
//!
//! Same flow as `routes::reviewers`: `load_session` → `pr_target`
//! (no PR target is 404 before any GitHub call) → the input → GitHub →
//! the list read again. Never cached server-side.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use serpiff_core::config::TokenSource;
use serpiff_core::github::{
    self, Assignee, Details, DetailsLabel, DetailsMilestone, NewLabel, ProjectCandidate,
    ProjectsDetails, ScopeError,
};
use serpiff_core::store::{RepoRecord, SessionId};

use super::checks::checks_error;
use super::sessions::repo_and_token;
use super::{clean_names, load_session, pr_target};
use crate::error::{ApiError, AppJson, AppPath, AppQuery};
use crate::state::AppState;

/// core's [`Details`] plus the configured `poll_interval_secs` (only the web's
/// timed re-read uses it, §54 「取り直し」).
#[derive(Debug, Serialize)]
pub(crate) struct DetailsResponse {
    #[serde(flatten)]
    details: Details,
    poll_interval_secs: u64,
}

/// Response of `POST assignees`: the list after the request, plus the logins
/// GitHub silently left out.
#[derive(Debug, Serialize)]
pub(crate) struct AssignedDetails {
    #[serde(flatten)]
    details: DetailsResponse,
    not_added: Vec<String>,
}

fn with_poll(state: &AppState, details: Details) -> DetailsResponse {
    DetailsResponse {
        details,
        poll_interval_secs: state.service.config().poll_interval_secs,
    }
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct LoginsBody {
    #[serde(default)]
    logins: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct NamesBody {
    #[serde(default)]
    names: Vec<String>,
}

/// Body of `POST labels`: existing labels by `names`, new ones in `create`
/// (§54 「ラベルを作る」). Both may be omitted, but not both empty.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct AddLabelsBody {
    #[serde(default)]
    names: Vec<String>,
    #[serde(default)]
    create: Vec<NewLabelBody>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct NewLabelBody {
    name: String,
    color: String,
}

/// Body of `PUT milestone`. `number` must be present: `null` clears.
#[derive(Debug, Deserialize)]
pub(crate) struct MilestoneBody {
    number: serde_json::Value,
}

/// Trims, drops blanks and case-insensitive repeats, and refuses (400) an
/// empty result. Pure.
fn checked_names(list: Vec<String>, what: &str) -> Result<Vec<String>, ApiError> {
    let out = clean_names(list);
    if out.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("name at least one {what}"),
        ));
    }
    Ok(out)
}

/// The labels to add: `names` as [`clean_names`] leaves them, and `create` with
/// names trimmed, blank ones and case-insensitive repeats dropped (colors go to
/// GitHub as they are). Nothing at all is 400. Pure.
fn checked_additions(body: AddLabelsBody) -> Result<(Vec<String>, Vec<NewLabel>), ApiError> {
    let names = clean_names(body.names);
    let mut seen = std::collections::HashSet::new();
    let create: Vec<NewLabel> = body
        .create
        .into_iter()
        .filter_map(|l| {
            let name = l.name.trim().to_string();
            (!name.is_empty() && seen.insert(name.to_lowercase())).then(|| NewLabel {
                name,
                color: l.color.trim().to_string(),
            })
        })
        .collect();
    if names.is_empty() && create.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "name at least one label",
        ));
    }
    Ok((names, create))
}

/// `null` clears the milestone, a positive integer sets it; anything else is 400. Pure.
fn checked_milestone(value: &serde_json::Value) -> Result<Option<u64>, ApiError> {
    match value {
        serde_json::Value::Null => Ok(None),
        v => match v.as_u64() {
            Some(n) if n > 0 && n <= i32::MAX as u64 => Ok(Some(n)),
            _ => Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "number must be a milestone number or null",
            )),
        },
    }
}

/// The session's PR number, repository and token.
pub(super) async fn target(
    state: &AppState,
    id: i64,
) -> Result<(u64, RepoRecord, String), ApiError> {
    let id = SessionId(id);
    let session = load_session(state, id).await?;
    let number = pr_target(id, &session)?.number;
    let (repo, token) = repo_and_token(state, session.repo_id)
        .await
        .map_err(checks_error)?;
    Ok((number, repo, token))
}

/// The GraphQL URL to use: the test mock's, or GitHub's.
pub(super) fn graphql_url(state: &AppState) -> &str {
    match &state.github_api_override {
        Some(o) => &o.graphql_url,
        None => github::DEFAULT_GRAPHQL_URL,
    }
}

async fn read_details(
    state: &AppState,
    repo: &RepoRecord,
    token: &str,
    number: u64,
) -> Result<Details, ApiError> {
    github::pull_request_details_at(graphql_url(state), token, &repo.owner, &repo.name, number)
        .await
        .map_err(checks_error)
}

/// `GET /api/sessions/{id}/details`.
pub(crate) async fn get_details(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<DetailsResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let details = read_details(&state, &repo, &token, number).await?;
    Ok(Json(with_poll(&state, details)))
}

/// `POST /api/sessions/{id}/details/assignees`.
pub(crate) async fn post_assignees(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<LoginsBody>,
) -> Result<Json<AssignedDetails>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let logins = checked_names(body.logins, "login")?;
    github::change_assignees_at(
        graphql_url(&state),
        &token,
        &repo.owner,
        &repo.name,
        number,
        &logins,
        true,
    )
    .await
    .map_err(checks_error)?;
    let details = read_details(&state, &repo, &token, number).await?;
    let not_added = github::assignees_not_added(&logins, &details.assignees);
    Ok(Json(AssignedDetails {
        details: with_poll(&state, details),
        not_added,
    }))
}

/// `DELETE /api/sessions/{id}/details/assignees`.
pub(crate) async fn delete_assignees(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<LoginsBody>,
) -> Result<Json<DetailsResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let logins = checked_names(body.logins, "login")?;
    github::change_assignees_at(
        graphql_url(&state),
        &token,
        &repo.owner,
        &repo.name,
        number,
        &logins,
        false,
    )
    .await
    .map_err(checks_error)?;
    let details = read_details(&state, &repo, &token, number).await?;
    Ok(Json(with_poll(&state, details)))
}

/// `POST /api/sessions/{id}/details/labels`.
pub(crate) async fn post_labels(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<AddLabelsBody>,
) -> Result<Json<DetailsResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let (names, create) = checked_additions(body)?;
    github::add_labels_at(
        graphql_url(&state),
        &token,
        &repo.owner,
        &repo.name,
        number,
        &names,
        &create,
    )
    .await
    .map_err(checks_error)?;
    let details = read_details(&state, &repo, &token, number).await?;
    Ok(Json(with_poll(&state, details)))
}

/// `DELETE /api/sessions/{id}/details/labels`.
pub(crate) async fn delete_labels(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<NamesBody>,
) -> Result<Json<DetailsResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let names = checked_names(body.names, "label")?;
    github::remove_labels_at(
        graphql_url(&state),
        &token,
        &repo.owner,
        &repo.name,
        number,
        &names,
    )
    .await
    .map_err(checks_error)?;
    let details = read_details(&state, &repo, &token, number).await?;
    Ok(Json(with_poll(&state, details)))
}

/// `PUT /api/sessions/{id}/details/milestone`.
pub(crate) async fn put_milestone(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<MilestoneBody>,
) -> Result<Json<DetailsResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let milestone = checked_milestone(&body.number)?;
    github::set_milestone_at(
        graphql_url(&state),
        &token,
        &repo.owner,
        &repo.name,
        number,
        milestone,
    )
    .await
    .map_err(checks_error)?;
    let details = read_details(&state, &repo, &token, number).await?;
    Ok(Json(with_poll(&state, details)))
}

/// Body of `PUT subscription`: only `subscribed` and `unsubscribed` (an
/// `ignored` can't be set per pull request, §21).
#[derive(Debug, Deserialize)]
pub(crate) struct SubscriptionBody {
    state: String,
}

/// Body of `PUT lock`. `reason` is validated whatever `locked` is (an unknown
/// one is a 400) but not sent when unlocking.
#[derive(Debug, Deserialize)]
pub(crate) struct LockBody {
    locked: bool,
    reason: Option<String>,
}

/// `PUT /api/sessions/{id}/details/subscription`.
pub(crate) async fn put_subscription(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<SubscriptionBody>,
) -> Result<Json<DetailsResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let subscribe = match body.state.as_str() {
        "subscribed" => true,
        "unsubscribed" => false,
        _ => {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "state must be subscribed or unsubscribed",
            ));
        }
    };
    github::update_subscription_at(
        graphql_url(&state),
        &token,
        &repo.owner,
        &repo.name,
        number,
        subscribe,
    )
    .await
    .map_err(|e| notifications_error(&state, e))?;
    let details = read_details(&state, &repo, &token, number).await?;
    Ok(Json(with_poll(&state, details)))
}

/// `PUT /api/sessions/{id}/details/lock`.
pub(crate) async fn put_lock(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<LockBody>,
) -> Result<Json<DetailsResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let reason = match body.reason.as_deref() {
        None => None,
        Some("off_topic") => Some(github::LockReason::OffTopic),
        Some("too_heated") => Some(github::LockReason::TooHeated),
        Some("resolved") => Some(github::LockReason::Resolved),
        Some("spam") => Some(github::LockReason::Spam),
        Some(_) => {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "reason must be off_topic, too_heated, resolved, spam or null",
            ));
        }
    };
    github::set_lock_at(
        graphql_url(&state),
        &token,
        &repo.owner,
        &repo.name,
        number,
        body.locked,
        reason,
    )
    .await
    .map_err(checks_error)?;
    let details = read_details(&state, &repo, &token, number).await?;
    Ok(Json(with_poll(&state, details)))
}

#[derive(Debug, Deserialize)]
pub(crate) struct CandidatesQuery {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    q: String,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum CandidateItems {
    Assignees(Vec<Assignee>),
    Labels(Vec<DetailsLabel>),
    Milestones(Vec<DetailsMilestone>),
    Projects(Vec<ProjectCandidate>),
}

#[derive(Debug, Serialize)]
pub(crate) struct Candidates {
    items: CandidateItems,
}

/// `GET /api/sessions/{id}/details/candidates?kind=&q=`.
pub(crate) async fn get_candidates(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(query): AppQuery<CandidatesQuery>,
) -> Result<Json<Candidates>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let (url, owner, name, q) = (graphql_url(&state), &repo.owner, &repo.name, &query.q);
    let items = match query.kind.as_str() {
        "assignees" => CandidateItems::Assignees(
            github::assignee_candidates_at(url, &token, owner, name, number, q)
                .await
                .map_err(checks_error)?,
        ),
        "labels" => CandidateItems::Labels(
            github::label_candidates_at(url, &token, owner, name, number, q)
                .await
                .map_err(checks_error)?,
        ),
        "milestones" => CandidateItems::Milestones(
            github::milestone_candidates_at(url, &token, owner, name, number, q)
                .await
                .map_err(checks_error)?,
        ),
        "projects" => CandidateItems::Projects(
            github::project_candidates_at(url, &token, owner, name, number, q)
                .await
                .map_err(|e| projects_error(&state, e))?,
        ),
        other => {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                format!("kind must be assignees, labels, milestones or projects: {other}"),
            ));
        }
    };
    Ok(Json(Candidates { items }))
}

// ---- Projects (§55) ----

/// core's [`ProjectsDetails`] plus the configured `poll_interval_secs` and
/// where the token came from (the web names the fix by it, §55).
#[derive(Debug, Serialize)]
pub(crate) struct ProjectsResponse {
    #[serde(flatten)]
    projects: ProjectsDetails,
    poll_interval_secs: u64,
    token_source: TokenSource,
}

/// A missing `project` scope is a 403 `project_scope` (not the plain 403 that
/// stops the web's polling); anything else maps like the other Details routes.
fn projects_error(state: &AppState, err: ScopeError) -> ApiError {
    scope_error(state, err, "project", "project_scope")
}

/// Same for the subscription (§56): `notifications_scope`.
fn notifications_error(state: &AppState, err: ScopeError) -> ApiError {
    scope_error(state, err, "notifications", "notifications_scope")
}

fn scope_error(state: &AppState, err: ScopeError, scope: &str, code: &'static str) -> ApiError {
    match err {
        ScopeError::Scope => ApiError::new(
            StatusCode::FORBIDDEN,
            format!("the GitHub token lacks the {scope} scope"),
        )
        .with_code(code)
        .with_token_source(state.service.config().github_token),
        ScopeError::Other(e) => checks_error(e),
    }
}

async fn read_projects(
    state: &AppState,
    repo: &RepoRecord,
    token: &str,
    number: u64,
) -> Result<Json<ProjectsResponse>, ApiError> {
    let projects = github::pull_request_projects_at(
        graphql_url(state),
        token,
        &repo.owner,
        &repo.name,
        number,
    )
    .await
    .map_err(checks_error)?;
    let config = state.service.config();
    Ok(Json(ProjectsResponse {
        projects,
        poll_interval_secs: config.poll_interval_secs,
        token_source: config.github_token,
    }))
}

/// Trims and drops blanks and exact repeats (node ids are case-sensitive, so
/// not [`clean_names`]); an empty result is 400. Pure.
fn checked_ids(list: Vec<String>, what: &str) -> Result<Vec<String>, ApiError> {
    let mut out: Vec<String> = Vec::new();
    for id in list {
        let id = id.trim();
        if !id.is_empty() && !out.iter().any(|o| o == id) {
            out.push(id.to_string());
        }
    }
    if out.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("name at least one {what}"),
        ));
    }
    Ok(out)
}

fn required_id(value: String, what: &str) -> Result<String, ApiError> {
    let value = value.trim().to_string();
    if value.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("{what} must not be empty"),
        ));
    }
    Ok(value)
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct ProjectIdsBody {
    #[serde(default)]
    project_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ProjectItemRef {
    project_id: String,
    item_id: String,
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct ProjectItemsBody {
    #[serde(default)]
    items: Vec<ProjectItemRef>,
}

/// Body of `PUT projects/status`. `option_id` must be present: `null` clears.
#[derive(Debug, Deserialize)]
pub(crate) struct ProjectStatusBody {
    project_id: String,
    item_id: String,
    field_id: String,
    option_id: serde_json::Value,
}

/// `GET /api/sessions/{id}/details/projects`.
pub(crate) async fn get_projects(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<ProjectsResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    read_projects(&state, &repo, &token, number).await
}

/// `POST /api/sessions/{id}/details/projects`.
pub(crate) async fn post_projects(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<ProjectIdsBody>,
) -> Result<Json<ProjectsResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let ids = checked_ids(body.project_ids, "project")?;
    github::add_to_projects_at(
        graphql_url(&state),
        &token,
        &repo.owner,
        &repo.name,
        number,
        &ids,
    )
    .await
    .map_err(|e| projects_error(&state, e))?;
    read_projects(&state, &repo, &token, number).await
}

/// `DELETE /api/sessions/{id}/details/projects`.
pub(crate) async fn delete_projects(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<ProjectItemsBody>,
) -> Result<Json<ProjectsResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let mut items: Vec<(String, String)> = Vec::new();
    for i in body.items {
        // Blank ids are dropped like in `checked_ids`; nothing left is a 400.
        let pair = (
            i.project_id.trim().to_string(),
            i.item_id.trim().to_string(),
        );
        if !pair.0.is_empty() && !pair.1.is_empty() && !items.contains(&pair) {
            items.push(pair);
        }
    }
    if items.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "name at least one item",
        ));
    }
    github::remove_from_projects_at(graphql_url(&state), &token, &items)
        .await
        .map_err(|e| projects_error(&state, e))?;
    read_projects(&state, &repo, &token, number).await
}

/// `PUT /api/sessions/{id}/details/projects/status`.
pub(crate) async fn put_project_status(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<ProjectStatusBody>,
) -> Result<Json<ProjectsResponse>, ApiError> {
    let (number, repo, token) = target(&state, id).await?;
    let project_id = required_id(body.project_id, "project_id")?;
    let item_id = required_id(body.item_id, "item_id")?;
    let field_id = required_id(body.field_id, "field_id")?;
    let option_id = match body.option_id {
        serde_json::Value::Null => None,
        serde_json::Value::String(o) => Some(required_id(o, "option_id")?),
        _ => {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "option_id must be an option id or null",
            ));
        }
    };
    github::set_project_status_at(
        graphql_url(&state),
        &token,
        &project_id,
        &item_id,
        &field_id,
        option_id.as_deref(),
    )
    .await
    .map_err(|e| projects_error(&state, e))?;
    read_projects(&state, &repo, &token, number).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn empty_names_are_a_400_and_repeats_collapse() {
        for list in [vec![], vec![" ".to_string()]] {
            assert_eq!(
                checked_names(list, "login").unwrap_err().status(),
                StatusCode::BAD_REQUEST
            );
        }
        let got = checked_names(vec![" Bug".into(), "bug".into(), "docs".into()], "label");
        assert_eq!(got.unwrap(), ["Bug", "docs"]);
    }

    #[test]
    fn additions_need_a_name_or_a_new_label() {
        let body = |v: serde_json::Value| serde_json::from_value::<AddLabelsBody>(v).unwrap();
        for v in [
            json!({}),
            json!({ "names": [" "] }),
            json!({ "create": [{ "name": "  ", "color": "ededed" }] }),
        ] {
            assert_eq!(
                checked_additions(body(v)).unwrap_err().status(),
                StatusCode::BAD_REQUEST
            );
        }
        let (names, create) = checked_additions(body(json!({
            "names": ["bug"],
            "create": [
                { "name": " New ", "color": " ededed " },
                { "name": "new", "color": "000000" },
            ],
        })))
        .unwrap();
        assert_eq!(names, ["bug"]);
        assert_eq!(
            create,
            [NewLabel {
                name: "New".into(),
                color: "ededed".into()
            }]
        );
        assert!(
            checked_additions(body(json!({ "create": [{ "name": "x", "color": "1" }] }))).is_ok()
        );
    }

    #[test]
    fn milestone_number_is_null_or_a_positive_integer() {
        assert_eq!(checked_milestone(&json!(null)).unwrap(), None);
        assert_eq!(checked_milestone(&json!(3)).unwrap(), Some(3));
        for bad in [json!(0), json!(-1), json!("3"), json!(1.5)] {
            assert!(checked_milestone(&bad).is_err(), "{bad}");
        }
    }
}
