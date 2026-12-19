//! `GET /api/sessions/{id}/checks`, `GET /api/sessions/{id}/checks/annotations`,
//! `GET /api/sessions/{id}/checks/runs/{check_run_id}`,
//! `GET /api/sessions/{id}/checks/jobs/{job_id}/log`,
//! `POST /api/sessions/{id}/checks/rerun`: the CI results (check
//! runs and commit statuses) of the session's head commit, the annotations of
//! its check runs, one check run's detail, an Actions job's log and the
//! re-run of Actions jobs — docs/design.md §29.
//!
//! Same flow as `routes::comments`: `load_session` → `pr_target`
//! (a session with no pull request target is a 404 before any GitHub call) →
//! `sessions::repo_and_token` (shared with the other routes). Never cached
//! server-side. The commit asked about is the PR's head as the session knows it
//! (`pr_target`: the session's `head_sha`, or `branch_pr.head_sha` for a
//! `local_branch` session), not the PR's latest, so the results match the
//! diff on screen.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use serpiff_core::checks::{
    self, CheckAnnotation, CheckAnnotationsInfo, CheckOutput, CheckRunDetail, CheckStep,
    ChecksInfo, JobLog, RerunTarget,
};
use serpiff_core::markdown::{self, Rendered};
use serpiff_core::store::{SessionId, SessionKind};

use super::sessions::repo_and_token;
use super::{load_session, pr_target};
use crate::blocking_core;
use crate::error::{ApiError, AppJson, AppPath};
use crate::state::{AppState, Event};

/// The `GET /api/sessions/{id}/checks` response: core's [`ChecksInfo`] plus the configured
/// `poll_interval_secs`. Only the web's checks refetch (while a check is pending, §29 "取り直し")
/// uses it, so it rides on this response rather than needing a separate fetch; it is not part of
/// core's `ChecksInfo`.
#[derive(Serialize)]
pub(crate) struct ChecksResponse {
    #[serde(flatten)]
    info: ChecksInfo,
    poll_interval_secs: u64,
}

/// `GET /api/sessions/{id}/checks`.
pub(crate) async fn get_checks(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<ChecksResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let pr = pr_target(id, &session)?;
    let (repo, token) = repo_and_token(&state, session.repo_id).await?;
    let info = match &state.github_api_override {
        Some(o) => {
            checks::pull_request_checks_at(
                &o.graphql_url,
                &token,
                &repo.owner,
                &repo.name,
                pr.number,
                &pr.head_sha,
            )
            .await
        }
        None => {
            checks::pull_request_checks(&token, &repo.owner, &repo.name, pr.number, &pr.head_sha)
                .await
        }
    }
    .map_err(checks_error)?;
    // Keep the session list's mark in step with the section (§29 "セッション
    // 一覧の印"); only for an open PR, like the poller. A failed write does
    // not fail the read.
    if session.checks_mark_sha().is_some() {
        let checks_state = info.summary.state();
        let sha = info.head_sha.to_string();
        let is_branch = matches!(session.kind, SessionKind::LocalBranch { .. });
        match blocking_core(&state.service, move |s| {
            // A branch session's mark is against the PR's head
            // (`branch_pr_head_sha`), a `pull_request` session's against its
            // own `head_sha` (as the poller does, §29).
            if is_branch {
                s.store().set_branch_checks_state(id, checks_state, &sha)
            } else {
                s.store().set_checks_state(id, checks_state, &sha)
            }
        })
        .await
        {
            Ok(true) => {
                let _ = state.events.send(Event::SessionUpdated { session_id: id });
            }
            Ok(false) => {}
            Err(e) => tracing::debug!(error = %e, "checks: could not store the checks mark"),
        }
    }
    Ok(Json(ChecksResponse {
        info,
        poll_interval_secs: state.service.config().poll_interval_secs,
    }))
}

/// `GET /api/sessions/{id}/checks/annotations`.
pub(crate) async fn get_check_annotations(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<CheckAnnotationsInfo>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let pr = pr_target(id, &session)?;
    let (repo, token) = repo_and_token(&state, session.repo_id).await?;
    let info = checks::pull_request_check_annotations(
        &token,
        &repo.owner,
        &repo.name,
        pr.number,
        &pr.head_sha,
    )
    .await
    .map_err(checks_error)?;
    Ok(Json(info))
}

/// A check run's `output` with `summary` / `text` rendered through
/// `serpiff_core::markdown::render` (the sanitizer drops `<script>` etc.), as
/// `comments.rs` renders thread bodies.
#[derive(Serialize)]
pub(crate) struct CheckOutputResponse {
    title: Option<String>,
    summary_rendered: Option<Rendered>,
    text_rendered: Option<Rendered>,
}

impl From<CheckOutput> for CheckOutputResponse {
    fn from(output: CheckOutput) -> Self {
        Self {
            title: output.title,
            summary_rendered: output.summary.as_deref().map(markdown::render),
            text_rendered: output.text.as_deref().map(markdown::render),
        }
    }
}

/// The `GET .../checks/runs/{check_run_id}` response: core's
/// [`CheckRunDetail`] with the output rendered.
#[derive(Serialize)]
pub(crate) struct CheckRunDetailResponse {
    attempt: Option<u64>,
    steps: Vec<CheckStep>,
    annotations: Vec<CheckAnnotation>,
    annotations_truncated: bool,
    output: Option<CheckOutputResponse>,
}

impl From<CheckRunDetail> for CheckRunDetailResponse {
    fn from(detail: CheckRunDetail) -> Self {
        Self {
            attempt: detail.attempt,
            steps: detail.steps,
            annotations: detail.annotations,
            annotations_truncated: detail.annotations_truncated,
            output: detail.output.map(Into::into),
        }
    }
}

/// `GET /api/sessions/{id}/checks/runs/{check_run_id}`.
pub(crate) async fn get_check_run(
    State(state): State<AppState>,
    AppPath((id, check_run_id)): AppPath<(i64, u64)>,
) -> Result<Json<CheckRunDetailResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    pr_target(id, &session)?;
    let (repo, token) = repo_and_token(&state, session.repo_id).await?;
    let detail = checks::check_run_detail(&token, &repo.owner, &repo.name, check_run_id)
        .await
        .map_err(checks_error)?;
    Ok(Json(detail.into()))
}

/// `GET /api/sessions/{id}/checks/jobs/{job_id}/log`.
pub(crate) async fn get_job_log(
    State(state): State<AppState>,
    AppPath((id, job_id)): AppPath<(i64, u64)>,
) -> Result<Json<JobLog>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    pr_target(id, &session)?;
    let (repo, token) = repo_and_token(&state, session.repo_id).await?;
    let log = checks::job_log(&token, &repo.owner, &repo.name, job_id)
        .await
        .map_err(checks_error)?;
    Ok(Json(log))
}

/// Which re-run a `POST .../checks/rerun` asks for.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RerunKind {
    Failed,
    All,
    Job,
}

/// The `POST .../checks/rerun` body. The id the kind does not use is ignored.
#[derive(Debug, Deserialize)]
pub(crate) struct RerunBody {
    kind: RerunKind,
    run_id: Option<u64>,
    job_id: Option<u64>,
}

/// Checks the kind / id combination: `failed` and `all` need `run_id`, `job`
/// needs `job_id` (400 otherwise).
fn rerun_target(body: &RerunBody) -> Result<RerunTarget, ApiError> {
    let missing = |name: &str| {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("{name} is required for this kind"),
        )
    };
    match body.kind {
        RerunKind::Failed => body
            .run_id
            .map(|run_id| RerunTarget::FailedJobs { run_id })
            .ok_or_else(|| missing("run_id")),
        RerunKind::All => body
            .run_id
            .map(|run_id| RerunTarget::AllJobs { run_id })
            .ok_or_else(|| missing("run_id")),
        RerunKind::Job => body
            .job_id
            .map(|job_id| RerunTarget::Job { job_id })
            .ok_or_else(|| missing("job_id")),
    }
}

/// GitHub refusing a request (401, 403 e.g. "This workflow is already running"
/// or a missing permission, 404, 422) reaches the web with the same status and
/// GitHub's message as it is; the shared `From<Error>` would make a 401/403 a
/// 502 and prefix a 404, and the web's permission hint and polling stop depend
/// on the real status. GitHub's text stays as it is; the two refusals the web
/// must tell apart carry a `code` instead of the web reading the English
/// (§44): `rate_limited` (GitHub answers a secondary rate limit with a 403 too,
/// which is not a permission problem) and `already_running` (a 403 for a re-run
/// whose target is going now; it means that only here, on the re-run's 403, and is not the
/// `already_running` of a Questions 409, which comes by another route). Anything else follows the
/// shared mapping.
pub(super) fn checks_error(err: serpiff_core::Error) -> ApiError {
    match err {
        serpiff_core::Error::Github { status, message }
            if matches!(status, 401 | 403 | 404 | 422) =>
        {
            let lower = message.to_lowercase();
            let code = if lower.contains("rate limit") {
                Some("rate_limited")
            } else if status == 403 && lower.contains("already running") {
                Some("already_running")
            } else {
                None
            };
            let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
            let error = ApiError::new(status, message);
            match code {
                Some(code) => error.with_code(code),
                None => error,
            }
        }
        other => other.into(),
    }
}

/// `POST /api/sessions/{id}/checks/rerun`.
pub(crate) async fn post_rerun(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<RerunBody>,
) -> Result<StatusCode, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    pr_target(id, &session)?;
    let target = rerun_target(&body)?;
    let (repo, token) = repo_and_token(&state, session.repo_id).await?;
    checks::rerun(&token, &repo.owner, &repo.name, target)
        .await
        .map_err(checks_error)?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::response::IntoResponse;
    use serpiff_core::checks::ChecksSummary;

    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    /// `poll_interval_secs` sits next to core's fields in one flat object (§29 "取り直し").
    #[test]
    fn the_response_flattens_poll_interval_secs_next_to_the_checks_info() {
        let response = ChecksResponse {
            info: ChecksInfo {
                head_sha: SHA.parse().expect("sha"),
                summary: ChecksSummary::default(),
                items: Vec::new(),
            },
            poll_interval_secs: 60,
        };
        let value = serde_json::to_value(&response).expect("serialize");
        assert_eq!(value["poll_interval_secs"], 60);
        assert_eq!(value["head_sha"], SHA);
        assert_eq!(value["items"], serde_json::json!([]));
        assert_eq!(value["summary"]["failing"], 0);
    }

    /// The output's Markdown is rendered in the route; an absent half stays null, and a script
    /// does not survive.
    #[test]
    fn the_detail_response_renders_the_output_and_keeps_the_rest() {
        let detail = CheckRunDetail {
            attempt: Some(2),
            steps: Vec::new(),
            annotations: Vec::new(),
            annotations_truncated: false,
            output: Some(CheckOutput {
                title: Some("T".to_string()),
                summary: Some("**bold**<script>alert(1)</script>".to_string()),
                text: None,
            }),
        };
        let value = serde_json::to_value(CheckRunDetailResponse::from(detail)).expect("serialize");
        assert_eq!(value["attempt"], 2);
        assert_eq!(value["annotations_truncated"], false);
        assert_eq!(value["output"]["title"], "T");
        assert!(value["output"]["text_rendered"].is_null());
        let rendered = value["output"]["summary_rendered"].to_string();
        assert!(rendered.contains("bold</strong>"), "{rendered}");
        assert!(!rendered.contains("<script"), "{rendered}");

        let none = CheckRunDetail {
            attempt: None,
            steps: Vec::new(),
            annotations: Vec::new(),
            annotations_truncated: false,
            output: None,
        };
        let value = serde_json::to_value(CheckRunDetailResponse::from(none)).expect("serialize");
        assert!(value["output"].is_null());
        assert!(value["attempt"].is_null());
    }

    fn body(json: &str) -> RerunBody {
        serde_json::from_str(json).expect("body")
    }

    #[test]
    fn rerun_kinds_need_their_id_and_ignore_the_other() {
        assert_eq!(
            rerun_target(&body(r#"{"kind":"failed","run_id":5}"#)).unwrap(),
            RerunTarget::FailedJobs { run_id: 5 }
        );
        assert_eq!(
            rerun_target(&body(r#"{"kind":"all","run_id":5,"job_id":6}"#)).unwrap(),
            RerunTarget::AllJobs { run_id: 5 }
        );
        assert_eq!(
            rerun_target(&body(r#"{"kind":"job","run_id":5,"job_id":6}"#)).unwrap(),
            RerunTarget::Job { job_id: 6 }
        );
        for json in [
            r#"{"kind":"failed"}"#,
            r#"{"kind":"all","job_id":6}"#,
            r#"{"kind":"job","run_id":5}"#,
        ] {
            let err = rerun_target(&body(json)).unwrap_err();
            assert_eq!(
                err.into_response().status(),
                StatusCode::BAD_REQUEST,
                "{json}"
            );
        }
    }

    #[test]
    fn an_unknown_rerun_kind_does_not_parse() {
        assert!(serde_json::from_str::<RerunBody>(r#"{"kind":"nope"}"#).is_err());
    }

    #[tokio::test]
    async fn a_github_refusal_keeps_its_status_and_message() {
        for (status, expected) in [
            (401, StatusCode::UNAUTHORIZED),
            (403, StatusCode::FORBIDDEN),
            (404, StatusCode::NOT_FOUND),
            (422, StatusCode::UNPROCESSABLE_ENTITY),
        ] {
            let response = checks_error(serpiff_core::Error::Github {
                status,
                message: "This workflow is already running".to_string(),
            })
            .into_response();
            assert_eq!(response.status(), expected);
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(value["error"], "This workflow is already running");
        }
        let other = checks_error(serpiff_core::Error::Github {
            status: 500,
            message: "boom".to_string(),
        });
        assert_eq!(other.into_response().status(), StatusCode::BAD_GATEWAY);
    }

    #[tokio::test]
    async fn a_rate_limit_and_an_already_running_refusal_carry_a_code() {
        async fn code_of(status: u16, message: &str) -> serde_json::Value {
            let response = checks_error(serpiff_core::Error::Github {
                status,
                message: message.to_string(),
            })
            .into_response();
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            value["code"].clone()
        }
        assert_eq!(
            code_of(403, "API rate limit exceeded for user").await,
            "rate_limited"
        );
        assert_eq!(
            code_of(403, "You have exceeded a secondary Rate Limit").await,
            "rate_limited"
        );
        assert_eq!(
            code_of(403, "This workflow is already running").await,
            "already_running"
        );
        assert_eq!(
            code_of(403, "Resource not accessible by integration").await,
            serde_json::Value::Null
        );
        // "already running" is a 403 only.
        assert_eq!(
            code_of(422, "This workflow is already running").await,
            serde_json::Value::Null
        );
    }
}
