//! Checks (CI results) for a pull request's head commit — docs/design.md §29,
//! docs/github-api.md §10.
//!
//! Two reads, both GraphQL: the list (`statusCheckRollup.contexts`, check runs
//! and commit statuses mixed) and the annotations of the check runs that have
//! any. Everything that decides what the web shows — the six categories, the
//! order, whether a check run is a GitHub Actions job, the summary counts — is
//! a pure function here, unit-tested without a network. The fetchers come as
//! `xxx(...)` / `xxx_at(url, ...)` pairs like the rest of `github.rs`.
//!
//! The list query deliberately carries no steps, annotation bodies or output
//! text: with them a 119-check PR took 10 s and came back as a 502 (§29 "対象と
//! 取得", github-api.md §10).

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::git::Sha;
use crate::github::rest_state::{record_rate_limit, record_rate_limited};
use crate::github::{
    DEFAULT_API_BASE, DEFAULT_GRAPHQL_URL, GraphqlResponse, LFS_DOWNLOAD_TIMEOUT,
    MAX_GITHUB_ERROR_MESSAGE_LEN, github_error_message, graphql_at, http_client,
    read_bounded_error_body, strip_url, truncate,
};

/// The most annotations one `GET .../checks/annotations` returns; past it the
/// response is cut off with `truncated: true` (§29 "annotation").
pub const MAX_ANNOTATIONS: usize = 1000;

/// Upper bound on list pages (100 contexts each), a guard against a server
/// that never stops paging.
const MAX_LIST_PAGES: usize = 50;

/// How many check-run node ids go into one `nodes(ids:)` query (GraphQL's own
/// limit is 100).
const NODES_PER_QUERY: usize = 100;

// == Wire types =========================================================

/// The six classes a check falls into: they drive the order and the counts
/// (§29 "類").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckCategory {
    Failing,
    Pending,
    Cancelled,
    Success,
    Neutral,
    Skipped,
}

impl CheckCategory {
    /// Position in the list: failing first, skipped last.
    fn rank(self) -> u8 {
        match self {
            CheckCategory::Failing => 0,
            CheckCategory::Pending => 1,
            CheckCategory::Cancelled => 2,
            CheckCategory::Success => 3,
            CheckCategory::Neutral => 4,
            CheckCategory::Skipped => 5,
        }
    }
}

/// Count of items per [`CheckCategory`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct ChecksSummary {
    pub failing: u32,
    pub pending: u32,
    pub success: u32,
    pub neutral: u32,
    pub skipped: u32,
    pub cancelled: u32,
}

impl ChecksSummary {
    /// The mark the session list and the section header show (§29 "セッション
    /// 一覧の印"): any failing → failing, else any pending → pending, else any
    /// success → success, else neutral. Cancelled and skipped count for
    /// nothing, so a run with only cancelled checks is neutral.
    pub fn state(&self) -> ChecksState {
        if self.failing > 0 {
            ChecksState::Failing
        } else if self.pending > 0 {
            ChecksState::Pending
        } else if self.success > 0 {
            ChecksState::Success
        } else {
            ChecksState::Neutral
        }
    }

    fn add(&mut self, category: CheckCategory, n: u32) {
        let slot = match category {
            CheckCategory::Failing => &mut self.failing,
            CheckCategory::Pending => &mut self.pending,
            CheckCategory::Cancelled => &mut self.cancelled,
            CheckCategory::Success => &mut self.success,
            CheckCategory::Neutral => &mut self.neutral,
            CheckCategory::Skipped => &mut self.skipped,
        };
        *slot = slot.saturating_add(n);
    }
}

/// The overall Checks state of a commit as the session list marks it
/// (`sessions.checks_state`, schema v24, §29 "セッション一覧の印").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChecksState {
    Failing,
    Pending,
    Success,
    Neutral,
}

impl ChecksState {
    /// The text stored in `sessions.checks_state`.
    pub fn as_str(self) -> &'static str {
        match self {
            ChecksState::Failing => "failing",
            ChecksState::Pending => "pending",
            ChecksState::Success => "success",
            ChecksState::Neutral => "neutral",
        }
    }

    /// Parses the text of `sessions.checks_state`.
    pub fn parse(s: &str) -> Result<ChecksState> {
        match s {
            "failing" => Ok(ChecksState::Failing),
            "pending" => Ok(ChecksState::Pending),
            "success" => Ok(ChecksState::Success),
            "neutral" => Ok(ChecksState::Neutral),
            other => Err(Error::InvalidStoreData(format!(
                "unknown checks_state: {other:?}"
            ))),
        }
    }
}

/// Ids of the Actions run and job a check run is the job of — what
/// re-running and the job log need (§29).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct ActionsRef {
    pub run_id: u64,
    pub job_id: u64,
}

/// One row of the list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CheckItem {
    CheckRun {
        /// The check run's `databaseId` (the Actions job id when `actions` is
        /// set).
        id: u64,
        name: String,
        /// The workflow's name — only for an Actions job (`actions` is set),
        /// so that "workflow / name" is the display name exactly then.
        workflow: Option<String>,
        /// The event that started the workflow run — Actions jobs only.
        event: Option<String>,
        status: String,
        conclusion: Option<String>,
        category: CheckCategory,
        started_at: Option<String>,
        completed_at: Option<String>,
        details_url: Option<String>,
        required: bool,
        annotations_count: u32,
        actions: Option<ActionsRef>,
    },
    Status {
        context: String,
        state: String,
        category: CheckCategory,
        description: Option<String>,
        target_url: Option<String>,
        created_at: Option<String>,
        required: bool,
    },
}

impl CheckItem {
    pub fn category(&self) -> CheckCategory {
        match self {
            CheckItem::CheckRun { category, .. } | CheckItem::Status { category, .. } => *category,
        }
    }

    pub fn required(&self) -> bool {
        match self {
            CheckItem::CheckRun { required, .. } | CheckItem::Status { required, .. } => *required,
        }
    }

    /// `workflow / name` for an Actions job, `name` for any other check run,
    /// `context` for a status.
    pub fn display_name(&self) -> String {
        match self {
            CheckItem::CheckRun {
                name,
                workflow: Some(workflow),
                ..
            } => format!("{workflow} / {name}"),
            CheckItem::CheckRun { name, .. } => name.clone(),
            CheckItem::Status { context, .. } => context.clone(),
        }
    }
}

/// The core of the response of `GET /api/sessions/{id}/checks`; the route adds `poll_interval_secs`
/// (config) next to these fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChecksInfo {
    pub head_sha: Sha,
    pub summary: ChecksSummary,
    pub items: Vec<CheckItem>,
}

/// `failure` / `warning` / `notice`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AnnotationLevel {
    Failure,
    Warning,
    Notice,
}

/// One annotation of a check run. Lines are head-side (RIGHT) line numbers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CheckAnnotation {
    pub check_run_id: u64,
    pub check_name: String,
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub start_column: Option<u32>,
    pub end_column: Option<u32>,
    pub level: AnnotationLevel,
    pub title: Option<String>,
    pub message: String,
    pub raw_details: Option<String>,
}

/// Response of `GET /api/sessions/{id}/checks/annotations`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CheckAnnotationsInfo {
    pub head_sha: Sha,
    pub truncated: bool,
    pub annotations: Vec<CheckAnnotation>,
}

// == Pure functions =====================================================

/// Category of a check run from its `status` / `conclusion` (§29 "類").
pub fn check_run_category(status: &str, conclusion: Option<&str>) -> CheckCategory {
    if status != "COMPLETED" {
        return CheckCategory::Pending;
    }
    match conclusion {
        Some("SUCCESS") => CheckCategory::Success,
        Some("NEUTRAL" | "STALE") => CheckCategory::Neutral,
        Some("SKIPPED") => CheckCategory::Skipped,
        Some("CANCELLED") => CheckCategory::Cancelled,
        Some("FAILURE" | "TIMED_OUT" | "STARTUP_FAILURE" | "ACTION_REQUIRED") => {
            CheckCategory::Failing
        }
        _ => CheckCategory::Neutral,
    }
}

/// Category of a commit status from its `state`.
pub fn status_category(state: &str) -> CheckCategory {
    match state {
        "SUCCESS" => CheckCategory::Success,
        "FAILURE" | "ERROR" => CheckCategory::Failing,
        "PENDING" | "EXPECTED" => CheckCategory::Pending,
        _ => CheckCategory::Neutral,
    }
}

/// Whether a check run is a job of a GitHub Actions workflow run, and which.
///
/// True only when the check suite has a workflow run AND the `details_url`'s
/// path is `/{owner}/{repo}/actions/runs/{workflow_run_id}/job/{check_run_id}`.
/// `app.slug == "github-actions"` or the workflow run alone is not enough: a
/// check run made through the REST API from inside a workflow lands in the
/// same suite but has an external `details_url` and no job log or re-run
/// (docs/github-api.md §10). The host is not checked (GitHub Enterprise
/// Server); `owner`/`repo` compare case-insensitively; the query string, the
/// fragment and a trailing `/` are ignored.
pub fn actions_job(
    owner: &str,
    repo: &str,
    details_url: Option<&str>,
    workflow_run_id: Option<u64>,
    check_run_id: u64,
) -> Option<ActionsRef> {
    let run_id = workflow_run_id?;
    let path = url_path(details_url?)?;
    let segments: Vec<&str> = path.trim_matches('/').split('/').collect();
    let [
        url_owner,
        url_repo,
        "actions",
        "runs",
        url_run,
        "job",
        url_job,
    ] = segments[..]
    else {
        return None;
    };
    if !url_owner.eq_ignore_ascii_case(owner)
        || !url_repo.eq_ignore_ascii_case(repo)
        || url_run.parse::<u64>().ok()? != run_id
        || url_job.parse::<u64>().ok()? != check_run_id
    {
        return None;
    }
    Some(ActionsRef {
        run_id,
        job_id: check_run_id,
    })
}

/// The path of an absolute `http(s)://host/path?query#fragment` URL (without
/// query and fragment). `None` if it has no `scheme://host` part.
fn url_path(url: &str) -> Option<&str> {
    let after_scheme = url.split_once("://")?.1;
    let path_start = after_scheme.find('/')?;
    let path = &after_scheme[path_start..];
    let end = path.find(['?', '#']).unwrap_or(path.len());
    Some(&path[..end])
}

/// Counts items per category.
pub fn summarize(items: &[CheckItem]) -> ChecksSummary {
    let mut summary = ChecksSummary::default();
    for item in items {
        summary.add(item.category(), 1);
    }
    summary
}

/// Category of one `checkRunCountsByState` entry. Its `state` is the check
/// run's conclusion when it completed and its status otherwise, so the
/// not-completed statuses are pending and anything else goes through
/// [`check_run_category`] as a conclusion (`COMPLETED` without a conclusion
/// and `STALE` are neutral, an unknown value too).
///
/// Known gap: the list classifies by status first (any status other than
/// `COMPLETED` is pending), so an unknown not-completed status is Pending
/// there but Neutral here, as the counts cannot tell a status from a
/// conclusion. GitHub's current statuses are all listed above.
fn check_run_count_category(state: &str) -> CheckCategory {
    match state {
        "IN_PROGRESS" | "PENDING" | "QUEUED" | "WAITING" | "REQUESTED" => {
            check_run_category(state, None)
        }
        conclusion => check_run_category("COMPLETED", Some(conclusion)),
    }
}

/// The per-category counts from `checkRunCountsByState` and
/// `statusContextCountsByState` (`(state, count)` pairs), classified exactly
/// like the items of the list. A count of 0 is ignored.
pub fn summarize_counts(
    check_runs: &[(String, u32)],
    status_contexts: &[(String, u32)],
) -> ChecksSummary {
    let mut summary = ChecksSummary::default();
    for (state, n) in check_runs.iter().filter(|(_, n)| *n > 0) {
        summary.add(check_run_count_category(state), *n);
    }
    for (state, n) in status_contexts.iter().filter(|(_, n)| *n > 0) {
        summary.add(status_category(state), *n);
    }
    summary
}

/// Sort key: category order, required first, then the display name compared
/// case-insensitively (ties broken by the original string).
fn sort_key(
    category: CheckCategory,
    required: bool,
    display_name: &str,
) -> (u8, bool, String, String) {
    (
        category.rank(),
        !required,
        display_name.to_lowercase(),
        display_name.to_string(),
    )
}

/// The key items are sorted by (§29): failing → pending → cancelled →
/// success → neutral → skipped; within a category required first, then by
/// display name.
fn item_sort_key(item: &CheckItem) -> (u8, bool, String, String) {
    sort_key(item.category(), item.required(), &item.display_name())
}

// == GraphQL response shapes ============================================

#[derive(Debug, Deserialize)]
#[serde(tag = "__typename")]
enum RawContext {
    CheckRun(RawCheckRun),
    StatusContext(RawStatusContext),
    #[serde(other)]
    Other,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCheckRun {
    /// GraphQL node id — what `nodes(ids:)` takes for the annotations.
    id: String,
    database_id: Option<u64>,
    name: String,
    status: String,
    conclusion: Option<String>,
    started_at: Option<String>,
    completed_at: Option<String>,
    details_url: Option<String>,
    #[serde(default)]
    is_required: bool,
    annotations: Option<RawTotalCount>,
    check_suite: Option<RawCheckSuite>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTotalCount {
    total_count: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCheckSuite {
    workflow_run: Option<RawWorkflowRun>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawWorkflowRun {
    database_id: Option<u64>,
    event: Option<String>,
    workflow: Option<RawWorkflow>,
}

#[derive(Debug, Deserialize)]
struct RawWorkflow {
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawStatusContext {
    context: String,
    state: String,
    description: Option<String>,
    target_url: Option<String>,
    created_at: Option<String>,
    #[serde(default)]
    is_required: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPageInfo {
    has_next_page: bool,
    end_cursor: Option<String>,
}

/// A check run's node id plus the fields the annotations query needs.
struct CheckRunRef {
    node_id: String,
    database_id: u64,
    display_name: String,
}

/// One raw context converted: the wire item, plus (for a check run with
/// annotations) what the annotations query needs.
struct Converted {
    item: CheckItem,
    annotated: Option<CheckRunRef>,
}

fn convert(raw: RawContext, owner: &str, repo: &str) -> Option<Converted> {
    match raw {
        RawContext::Other => None,
        RawContext::StatusContext(s) => {
            let category = status_category(&s.state);
            Some(Converted {
                item: CheckItem::Status {
                    context: s.context,
                    state: s.state,
                    category,
                    description: s.description,
                    target_url: s.target_url,
                    created_at: s.created_at,
                    required: s.is_required,
                },
                annotated: None,
            })
        }
        RawContext::CheckRun(c) => {
            let database_id = c.database_id?;
            let workflow_run = c.check_suite.and_then(|s| s.workflow_run);
            let actions = actions_job(
                owner,
                repo,
                c.details_url.as_deref(),
                workflow_run.as_ref().and_then(|w| w.database_id),
                database_id,
            );
            let (workflow, event) = match (&actions, workflow_run) {
                (Some(_), Some(run)) => (run.workflow.map(|w| w.name), run.event),
                _ => (None, None),
            };
            let category = check_run_category(&c.status, c.conclusion.as_deref());
            let annotations_count = c.annotations.map_or(0, |a| a.total_count);
            let item = CheckItem::CheckRun {
                id: database_id,
                name: c.name,
                workflow,
                event,
                status: c.status,
                conclusion: c.conclusion,
                category,
                started_at: c.started_at,
                completed_at: c.completed_at,
                details_url: c.details_url,
                required: c.is_required,
                annotations_count,
                actions,
            };
            let annotated = (annotations_count > 0).then(|| CheckRunRef {
                node_id: c.id,
                database_id,
                display_name: item.display_name(),
            });
            Some(Converted { item, annotated })
        }
    }
}

fn malformed(e: impl std::fmt::Display) -> Error {
    Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {e}"),
    }
}

/// A response with no `data` at all but `errors` (a rate limit, a validation
/// failure, "Something went wrong") is a 502 with the first message, or a 403
/// if that error is `FORBIDDEN` ([`graphql_error`]). A
/// partial response (data present, some `errors`) is left to the caller,
/// which decides per error what is tolerable.
fn fail_if_no_data(response: &GraphqlResponse) -> Result<()> {
    match response.errors.first() {
        Some(e) if response.data.is_null() => Err(graphql_error(e)),
        _ => Ok(()),
    }
}

/// A GraphQL error as [`Error::Github`]: `type: "FORBIDDEN"` (a missing token
/// permission, which GraphQL reports with HTTP 200) is a 403 so the web can
/// hint at the permission; anything else is a 502.
fn graphql_error(e: &crate::github::GraphqlError) -> Error {
    if e.kind.as_deref() == Some("FORBIDDEN") {
        return Error::Github {
            status: 403,
            message: e.message.clone(),
        };
    }
    bad_gateway(&e.message)
}

fn bad_gateway(message: &str) -> Error {
    Error::Github {
        status: 502,
        message: message.to_string(),
    }
}

/// Fails with the first error's message if there is any error at all: 403 for
/// `FORBIDDEN`, 502 otherwise ([`graphql_error`]).
fn fail_on_any_error(response: &GraphqlResponse) -> Result<()> {
    match response.errors.first() {
        Some(e) => Err(graphql_error(e)),
        None => Ok(()),
    }
}

/// 404 for a null `repository` / `object`: the message of the error whose
/// path is `path` if there is one, else the first error's, else `fallback`.
/// A `FORBIDDEN` error is a 403 instead ([`graphql_error`]).
fn not_found(response: &GraphqlResponse, path: &[&str], fallback: &str) -> Error {
    let matching = response
        .errors
        .iter()
        .find(|e| e.path.iter().map(String::as_str).eq(path.iter().copied()));
    if let Some(e) = matching.or(response.errors.first())
        && e.kind.as_deref() == Some("FORBIDDEN")
    {
        return graphql_error(e);
    }
    Error::Github {
        status: 404,
        message: matching
            .or(response.errors.first())
            .map_or_else(|| fallback.to_string(), |e| e.message.clone()),
    }
}

/// One page of `statusCheckRollup.contexts`.
struct ContextsPage {
    contexts: Vec<RawContext>,
    next_cursor: Option<String>,
}

/// Pure: a page's [`GraphqlResponse`] to its contexts. A null
/// `statusCheckRollup` (no CI ran on the commit) is an empty page; a commit
/// serpiff cannot see (`repository` / `object` null) is a 404.
fn parse_contexts_page(response: &GraphqlResponse) -> Result<ContextsPage> {
    fail_if_no_data(response)?;
    let repository = response
        .data
        .get("repository")
        .filter(|v| !v.is_null())
        .ok_or_else(|| not_found(response, &["repository"], "repository not found"))?;
    let object = repository
        .get("object")
        .filter(|v| !v.is_null())
        .ok_or_else(|| not_found(response, &["repository", "object"], "commit not found"))?;
    // Past the 404s any remaining error is a field that failed (a null
    // `statusCheckRollup`, a context node dropped for `isRequired`): not
    // "no CI", so fail rather than show a silently incomplete list.
    fail_on_any_error(response)?;
    let Some(contexts) = object
        .get("statusCheckRollup")
        .filter(|v| !v.is_null())
        .and_then(|r| r.get("contexts"))
    else {
        return Ok(ContextsPage {
            contexts: Vec::new(),
            next_cursor: None,
        });
    };
    let nodes = contexts
        .get("nodes")
        .and_then(|n| n.as_array())
        .ok_or_else(|| malformed("missing contexts.nodes"))?;
    let contexts_parsed = nodes
        .iter()
        .filter(|n| !n.is_null())
        .map(|n| serde_json::from_value::<RawContext>(n.clone()).map_err(malformed))
        .collect::<Result<Vec<_>>>()?;
    let page_info: RawPageInfo = serde_json::from_value(
        contexts
            .get("pageInfo")
            .cloned()
            .ok_or_else(|| malformed("missing contexts.pageInfo"))?,
    )
    .map_err(malformed)?;
    Ok(ContextsPage {
        contexts: contexts_parsed,
        next_cursor: page_info
            .has_next_page
            .then_some(page_info.end_cursor)
            .flatten(),
    })
}

const CONTEXTS_QUERY: &str = r#"
query Checks($owner: String!, $name: String!, $sha: GitObjectID!, $pr: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $sha) {
      ... on Commit {
        statusCheckRollup {
          contexts(first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on CheckRun {
                id
                databaseId
                name
                status
                conclusion
                startedAt
                completedAt
                detailsUrl
                isRequired(pullRequestNumber: $pr)
                annotations { totalCount }
                checkSuite {
                  # app and runNumber are not read yet: fetched to match the
                  # list in docs/design.md §29 (later stages use them).
                  app { slug name }
                  workflowRun { databaseId runNumber event workflow { name } }
                }
              }
              ... on StatusContext {
                context
                state
                description
                targetUrl
                createdAt
                isRequired(pullRequestNumber: $pr)
              }
            }
          }
        }
      }
    }
  }
}
"#;

/// Every context of `head_sha`'s rollup, all pages, converted and sorted,
/// plus the annotation refs (in the same sorted order).
async fn fetch_all_at(
    graphql_url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    pull_number: u64,
    head_sha: &Sha,
) -> Result<(Vec<CheckItem>, Vec<CheckRunRef>)> {
    let mut converted: Vec<Converted> = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_LIST_PAGES {
        let response = graphql_at(
            graphql_url,
            token,
            CONTEXTS_QUERY,
            serde_json::json!({
                "owner": owner,
                "name": repo,
                "sha": head_sha.to_string(),
                "pr": pull_number,
                "cursor": cursor,
            }),
        )
        .await?;
        let page = parse_contexts_page(&response)?;
        converted.extend(
            page.contexts
                .into_iter()
                .filter_map(|raw| convert(raw, owner, repo)),
        );
        match page.next_cursor {
            // A cursor equal to the one just used would loop forever.
            Some(next) if cursor.as_ref() != Some(&next) => cursor = Some(next),
            _ => break,
        }
    }
    converted.sort_by_cached_key(|c| item_sort_key(&c.item));
    let mut items = Vec::with_capacity(converted.len());
    let mut refs = Vec::new();
    for c in converted {
        items.push(c.item);
        refs.extend(c.annotated);
    }
    Ok((items, refs))
}

/// The checks of `head_sha` of `owner/repo` as seen from pull request
/// `pull_number` (for `isRequired`), sorted, with the per-category counts.
pub async fn pull_request_checks(
    token: &str,
    owner: &str,
    repo: &str,
    pull_number: u64,
    head_sha: &Sha,
) -> Result<ChecksInfo> {
    pull_request_checks_at(
        DEFAULT_GRAPHQL_URL,
        token,
        owner,
        repo,
        pull_number,
        head_sha,
    )
    .await
}

/// Same as [`pull_request_checks`], against `graphql_url` (for a test server).
pub async fn pull_request_checks_at(
    graphql_url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    pull_number: u64,
    head_sha: &Sha,
) -> Result<ChecksInfo> {
    let (items, _) = fetch_all_at(graphql_url, token, owner, repo, pull_number, head_sha).await?;
    Ok(ChecksInfo {
        head_sha: head_sha.clone(),
        summary: summarize(&items),
        items,
    })
}

// == Counts of many commits (session list mark) ========================

/// How many commits one batched query asks about (§29 "セッション一覧の印").
const COMMITS_PER_QUERY: usize = 50;

/// One commit whose Checks state is wanted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitToCheck {
    pub owner: String,
    pub repo: String,
    pub sha: Sha,
}

const COUNTS_SELECTION: &str = "... on Commit { statusCheckRollup { contexts(first: 0) { \
     checkRunCountsByState { state count } statusContextCountsByState { state count } } } }";

/// One pull request whose mergeability is wanted (Issue #1202).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullToCheck {
    pub owner: String,
    pub repo: String,
    pub number: u64,
}

/// Whether a pull request conflicts with its base, as the session list marks
/// it (`sessions.conflict_state`, schema v28, §59 "コンフリクトの印").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConflictState {
    Conflicting,
    Mergeable,
}

impl ConflictState {
    /// The text stored in `sessions.conflict_state`.
    pub fn as_str(self) -> &'static str {
        match self {
            ConflictState::Conflicting => "conflicting",
            ConflictState::Mergeable => "mergeable",
        }
    }

    /// Parses the text of `sessions.conflict_state`.
    pub fn parse(s: &str) -> Result<ConflictState> {
        match s {
            "conflicting" => Ok(ConflictState::Conflicting),
            "mergeable" => Ok(ConflictState::Mergeable),
            other => Err(Error::InvalidStoreData(format!(
                "unknown conflict_state: {other:?}"
            ))),
        }
    }
}

/// Pure: GitHub's `PullRequest.mergeable` to a state. `UNKNOWN` (still being
/// computed) and any value not known yet is `None`: nothing is written.
pub fn conflict_state_of_mergeable(mergeable: &str) -> Option<ConflictState> {
    match mergeable {
        "CONFLICTING" => Some(ConflictState::Conflicting),
        "MERGEABLE" => Some(ConflictState::Mergeable),
        _ => None,
    }
}

const PULL_SELECTION: &str = "mergeable headRefOid";

/// What [`build_counts_query`] needs to read the answer back: the index of
/// the repository alias of each commit and of each pull request.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct QueryShape {
    commit_repo: Vec<usize>,
    pull_repo: Vec<usize>,
}

/// Groups `commits` and `pulls` by repository (case-insensitively) and returns
/// the query text, its variables, and the repository alias of each. Owner,
/// name, oid and pull number go in as variables, never into the text.
fn build_counts_query(
    commits: &[CommitToCheck],
    pulls: &[PullToCheck],
) -> (String, serde_json::Value, QueryShape) {
    let mut repos: Vec<(String, String)> = Vec::new();
    let mut index_of = |owner: &str, repo: &str| {
        let key = (owner.to_lowercase(), repo.to_lowercase());
        repos.iter().position(|r| *r == key).unwrap_or_else(|| {
            repos.push(key);
            repos.len() - 1
        })
    };
    let commit_repo: Vec<usize> = commits
        .iter()
        .map(|c| index_of(&c.owner, &c.repo))
        .collect();
    let pull_repo: Vec<usize> = pulls.iter().map(|p| index_of(&p.owner, &p.repo)).collect();
    let mut declarations = Vec::new();
    let mut variables = serde_json::Map::new();
    let mut body = String::new();
    for k in 0..repos.len() {
        let (owner, name) = match commit_repo.iter().position(|&r| r == k) {
            Some(first) => (&commits[first].owner, &commits[first].repo),
            None => {
                let first = pull_repo.iter().position(|&r| r == k).unwrap_or(0);
                (&pulls[first].owner, &pulls[first].repo)
            }
        };
        declarations.push(format!("$o{k}: String!, $n{k}: String!"));
        variables.insert(format!("o{k}"), owner.clone().into());
        variables.insert(format!("n{k}"), name.clone().into());
        body.push_str(&format!("r{k}: repository(owner: $o{k}, name: $n{k}) {{ "));
        for (i, _) in commit_repo.iter().enumerate().filter(|(_, r)| **r == k) {
            declarations.push(format!("$s{i}: GitObjectID!"));
            variables.insert(format!("s{i}"), commits[i].sha.to_string().into());
            body.push_str(&format!(
                "c{i}: object(oid: $s{i}) {{ {COUNTS_SELECTION} }} "
            ));
        }
        for (j, _) in pull_repo.iter().enumerate().filter(|(_, r)| **r == k) {
            declarations.push(format!("$m{j}: Int!"));
            variables.insert(format!("m{j}"), pulls[j].number.into());
            body.push_str(&format!(
                "p{j}: pullRequest(number: $m{j}) {{ {PULL_SELECTION} }} "
            ));
        }
        body.push_str("} ");
    }
    let query = format!("query Counts({}) {{ {}}}", declarations.join(", "), body);
    (
        query,
        serde_json::Value::Object(variables),
        QueryShape {
            commit_repo,
            pull_repo,
        },
    )
}

fn parse_count_pairs(v: Option<&serde_json::Value>) -> Option<Vec<(String, u32)>> {
    v?.as_array()?
        .iter()
        .map(|e| {
            let state = e.get("state")?.as_str()?.to_string();
            let count = u32::try_from(e.get("count")?.as_u64()?).ok()?;
            Some((state, count))
        })
        .collect()
}

/// One commit's node (`object`) to its state: `None` for a null `object` or a
/// malformed shape, neutral for a null `statusCheckRollup` (no CI at all).
fn parse_commit_node(node: Option<&serde_json::Value>) -> Option<ChecksState> {
    let object = node.filter(|v| v.is_object())?;
    let rollup = object.get("statusCheckRollup")?;
    if rollup.is_null() {
        return Some(ChecksState::Neutral);
    }
    let contexts = rollup.get("contexts")?;
    let runs = parse_count_pairs(contexts.get("checkRunCountsByState"))?;
    let statuses = parse_count_pairs(contexts.get("statusContextCountsByState"))?;
    Some(summarize_counts(&runs, &statuses).state())
}

/// One pull request's node (`pullRequest`) to its state and head: `None` for
/// a null node (the pull request is gone), a `mergeable` that says nothing
/// yet (`UNKNOWN`), or a missing / malformed `headRefOid`.
fn parse_pull_node(node: Option<&serde_json::Value>) -> Option<(ConflictState, Sha)> {
    let object = node.filter(|v| v.is_object())?;
    let state = conflict_state_of_mergeable(object.get("mergeable")?.as_str()?)?;
    let head = object.get("headRefOid")?.as_str()?.parse::<Sha>().ok()?;
    Some((state, head))
}

/// A batched response read back: one state per commit and one result per
/// pull request, each in the order asked.
type ParsedCounts = (Vec<Option<ChecksState>>, Vec<Option<(ConflictState, Sha)>>);

/// Pure: a batched response to one state per commit and one conflict result
/// per pull request (in `shape`'s order), or `Err(reason)` when nothing can be
/// read (no data, or an error without a path).
/// An item with an error on its own path, or under its repository, is `None`
/// (a field that failed must not read as "no CI" = neutral); an error without
/// a path makes every item `None`. Errors elsewhere are ignored.
fn parse_counts_response(
    response: &GraphqlResponse,
    shape: &QueryShape,
) -> std::result::Result<ParsedCounts, String> {
    if response.data.is_null() || response.errors.iter().any(|e| e.path.is_empty()) {
        // Prefer the error that is not about a path: it is the one that
        // failed the whole query.
        let error = response
            .errors
            .iter()
            .find(|e| e.path.is_empty())
            .or(response.errors.first());
        return Err(error.map_or_else(
            || "response without data".to_string(),
            |e| e.message.clone(),
        ));
    }
    let errored = |repo_alias: &str, item_alias: &str| {
        response.errors.iter().any(|e| {
            e.path.first().map(String::as_str) == Some(repo_alias)
                && e.path.get(1).is_none_or(|s| s == item_alias)
        })
    };
    let node = |repo_alias: &str, item_alias: &str| {
        response
            .data
            .get(repo_alias)
            .and_then(|r| r.get(item_alias))
    };
    let states = shape
        .commit_repo
        .iter()
        .enumerate()
        .map(|(i, &k)| {
            let (repo_alias, alias) = (format!("r{k}"), format!("c{i}"));
            if errored(&repo_alias, &alias) {
                return None;
            }
            parse_commit_node(node(&repo_alias, &alias))
        })
        .collect();
    let conflicts = shape
        .pull_repo
        .iter()
        .enumerate()
        .map(|(j, &k)| {
            let (repo_alias, alias) = (format!("r{k}"), format!("p{j}"));
            if errored(&repo_alias, &alias) {
                return None;
            }
            parse_pull_node(node(&repo_alias, &alias))
        })
        .collect();
    Ok((states, conflicts))
}

/// What [`checks_and_conflicts_at`] read: one state per commit (same order,
/// `None` for one that could not be read), for each pull request (same order)
/// its conflict state and the head it was read at (`None` for one that could
/// not be read or is still being computed) and, if a whole query failed (HTTP
/// or GraphQL error, no data), the first such failure's message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChecksAndConflicts {
    pub states: Vec<Option<ChecksState>>,
    pub conflicts: Vec<Option<(ConflictState, Sha)>>,
    pub failure: Option<String>,
}

/// The Checks state of each of `commits` and the `mergeable` and head of each
/// of `pulls`, read with as few GraphQL queries as possible (Issue #1202):
/// commits and pull requests together fill a query up to 50 items (commits
/// first), then the next one. A query that fails altogether gives `None` for
/// its items, so the caller writes nothing for them.
pub async fn checks_and_conflicts_at(
    graphql_url: &str,
    token: &str,
    commits: &[CommitToCheck],
    pulls: &[PullToCheck],
) -> ChecksAndConflicts {
    let (nc, np) = (commits.len(), pulls.len());
    let mut out = ChecksAndConflicts {
        states: Vec::with_capacity(nc),
        conflicts: Vec::with_capacity(np),
        failure: None,
    };
    for start in (0..nc + np).step_by(COMMITS_PER_QUERY) {
        let end = (start + COMMITS_PER_QUERY).min(nc + np);
        let chunk_commits = &commits[start.min(nc)..end.min(nc)];
        let chunk_pulls = &pulls[start.saturating_sub(nc).min(np)..end.saturating_sub(nc).min(np)];
        let (query, variables, shape) = build_counts_query(chunk_commits, chunk_pulls);
        let parsed = match graphql_at(graphql_url, token, &query, variables).await {
            Ok(response) => parse_counts_response(&response, &shape),
            Err(e) => Err(e.to_string()),
        };
        match parsed {
            Ok((states, conflicts)) => {
                out.states.extend(states);
                out.conflicts.extend(conflicts);
            }
            Err(message) => {
                out.failure.get_or_insert(message);
                out.states.extend(vec![None; chunk_commits.len()]);
                out.conflicts.extend(vec![None; chunk_pulls.len()]);
            }
        }
    }
    out
}

// == Annotations ========================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAnnotation {
    path: String,
    location: Option<RawLocation>,
    annotation_level: Option<String>,
    message: String,
    title: Option<String>,
    raw_details: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawLocation {
    start: Option<RawPosition>,
    end: Option<RawPosition>,
}

#[derive(Debug, Deserialize)]
struct RawPosition {
    line: Option<u32>,
    column: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAnnotations {
    page_info: RawPageInfo,
    nodes: Vec<Option<RawAnnotation>>,
}

fn annotation_level(raw: Option<&str>) -> AnnotationLevel {
    match raw {
        Some("FAILURE") => AnnotationLevel::Failure,
        Some("WARNING") => AnnotationLevel::Warning,
        _ => AnnotationLevel::Notice,
    }
}

fn convert_annotation(raw: RawAnnotation, check_run_id: u64, check_name: &str) -> CheckAnnotation {
    let location = raw.location;
    let start = location.as_ref().and_then(|l| l.start.as_ref());
    let end = location.as_ref().and_then(|l| l.end.as_ref());
    let start_line = start.and_then(|p| p.line).unwrap_or(1);
    let end_line = end.and_then(|p| p.line).unwrap_or(start_line);
    CheckAnnotation {
        check_run_id,
        check_name: check_name.to_string(),
        path: raw.path,
        start_line,
        end_line,
        start_column: start.and_then(|p| p.column),
        end_column: end.and_then(|p| p.column),
        level: annotation_level(raw.annotation_level.as_deref()),
        title: raw.title.filter(|t| !t.is_empty()),
        message: raw.message,
        raw_details: raw.raw_details.filter(|d| !d.is_empty()),
    }
}

const ANNOTATION_FIELDS: &str = r#"
  pageInfo { hasNextPage endCursor }
  nodes {
    path
    location { start { line column } end { line column } }
    annotationLevel
    message
    title
    rawDetails
  }
"#;

fn nodes_query() -> String {
    format!(
        "query CheckAnnotations($ids: [ID!]!) {{ nodes(ids: $ids) {{ __typename ... on CheckRun {{ databaseId name annotations(first: 100) {{ {ANNOTATION_FIELDS} }} }} }} }}"
    )
}

fn node_query() -> String {
    format!(
        "query CheckAnnotationsMore($id: ID!, $cursor: String) {{ node(id: $id) {{ __typename ... on CheckRun {{ databaseId annotations(first: 100, after: $cursor) {{ {ANNOTATION_FIELDS} }} }} }} }}"
    )
}

/// One check run's first page out of a `nodes(ids:)` response.
struct AnnotationPage {
    database_id: u64,
    annotations: RawAnnotations,
}

/// Pure: a `nodes(ids:)` response to its check runs' first pages.
fn parse_nodes_response(response: &GraphqlResponse) -> Result<Vec<AnnotationPage>> {
    fail_if_no_data(response)?;
    let nodes = response
        .data
        .get("nodes")
        .and_then(|n| n.as_array())
        .ok_or_else(|| malformed("missing nodes"))?;
    // The only tolerable error: an id that no longer resolves, which comes
    // back as a null node with an error at path ["nodes", <that index>]
    // (not a `FORBIDDEN` one, which is a 403).
    for error in &response.errors {
        let forbidden = error.kind.as_deref() == Some("FORBIDDEN");
        let skipped_null_node = match error.path.as_slice() {
            [head, index] if head == "nodes" && !forbidden => index
                .parse::<usize>()
                .ok()
                .and_then(|i| nodes.get(i))
                .is_some_and(|n| n.is_null()),
            _ => false,
        };
        if !skipped_null_node {
            return Err(graphql_error(error));
        }
    }
    let mut pages = Vec::new();
    for node in nodes.iter().filter(|n| !n.is_null()) {
        if let Some(page) = parse_annotation_node(node)? {
            pages.push(page);
        }
    }
    Ok(pages)
}

/// Pure: one `... on CheckRun` node. `None` for a node that is not a check
/// run (it has no `annotations`).
fn parse_annotation_node(node: &serde_json::Value) -> Result<Option<AnnotationPage>> {
    let Some(annotations) = node.get("annotations").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let database_id = node
        .get("databaseId")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| malformed("missing databaseId"))?;
    let annotations: RawAnnotations =
        serde_json::from_value(annotations.clone()).map_err(malformed)?;
    Ok(Some(AnnotationPage {
        database_id,
        annotations,
    }))
}

/// Every annotation of every check run of `head_sha` that has any, up to
/// [`MAX_ANNOTATIONS`] (then `truncated`). Check runs are visited in the
/// list's order, so a cut-off drops the least important ones.
pub async fn pull_request_check_annotations(
    token: &str,
    owner: &str,
    repo: &str,
    pull_number: u64,
    head_sha: &Sha,
) -> Result<CheckAnnotationsInfo> {
    pull_request_check_annotations_at(
        DEFAULT_GRAPHQL_URL,
        token,
        owner,
        repo,
        pull_number,
        head_sha,
    )
    .await
}

/// Same as [`pull_request_check_annotations`], against `graphql_url`.
pub async fn pull_request_check_annotations_at(
    graphql_url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    pull_number: u64,
    head_sha: &Sha,
) -> Result<CheckAnnotationsInfo> {
    let (_, refs) = fetch_all_at(graphql_url, token, owner, repo, pull_number, head_sha).await?;
    let names: HashMap<u64, &CheckRunRef> = refs.iter().map(|r| (r.database_id, r)).collect();

    let mut annotations: Vec<CheckAnnotation> = Vec::new();
    let mut truncated = false;
    let nodes_query = nodes_query();
    let node_query = node_query();

    'batches: for batch in refs.chunks(NODES_PER_QUERY) {
        if annotations.len() >= MAX_ANNOTATIONS {
            truncated = true;
            break;
        }
        let ids: Vec<&str> = batch.iter().map(|r| r.node_id.as_str()).collect();
        let response = graphql_at(
            graphql_url,
            token,
            &nodes_query,
            serde_json::json!({ "ids": ids }),
        )
        .await?;
        for page in parse_nodes_response(&response)? {
            let Some(check) = names.get(&page.database_id) else {
                continue;
            };
            let mut next = page.annotations.page_info;
            push_annotations(&mut annotations, page.annotations.nodes, check);
            while next.has_next_page {
                // No cursor to continue from: stop rather than refetch page 1.
                let Some(cursor) = next.end_cursor.clone() else {
                    truncated = true;
                    break;
                };
                if annotations.len() >= MAX_ANNOTATIONS {
                    truncated = true;
                    break 'batches;
                }
                let response = graphql_at(
                    graphql_url,
                    token,
                    &node_query,
                    serde_json::json!({ "id": check.node_id, "cursor": cursor }),
                )
                .await?;
                fail_on_any_error(&response)?;
                // A vanished node comes back with a NOT_FOUND error (a 502
                // above); a null or non-CheckRun node without one leaves the
                // rest unread, so the result is cut short.
                let Some(node) = response.data.get("node").filter(|v| !v.is_null()) else {
                    truncated = true;
                    break;
                };
                let Some(more) = parse_annotation_node(node)? else {
                    truncated = true;
                    break;
                };
                push_annotations(&mut annotations, more.annotations.nodes, check);
                next = more.annotations.page_info;
            }
        }
    }
    if annotations.len() > MAX_ANNOTATIONS {
        annotations.truncate(MAX_ANNOTATIONS);
        truncated = true;
    }
    Ok(CheckAnnotationsInfo {
        head_sha: head_sha.clone(),
        truncated,
        annotations,
    })
}

fn push_annotations(
    out: &mut Vec<CheckAnnotation>,
    nodes: Vec<Option<RawAnnotation>>,
    check: &CheckRunRef,
) {
    out.extend(
        nodes
            .into_iter()
            .flatten()
            .map(|raw| convert_annotation(raw, check.database_id, &check.display_name)),
    );
}

// == Detail (the check run dialog) ======================================

/// Upper bound on pages of a check run's `steps` (100 each), a guard against
/// a server that never stops paging. GitHub caps a job at 1000 steps.
const MAX_STEP_PAGES: usize = 10;

/// One step of an Actions job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CheckStep {
    pub number: u32,
    pub name: String,
    /// GraphQL `CheckStatusState` (upper case), as given.
    pub status: String,
    /// GraphQL `CheckConclusionState`, as given.
    pub conclusion: Option<String>,
    /// Same mapping as the list's check runs, so the web draws the same mark.
    pub category: CheckCategory,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
}

/// A check run's `output`, raw Markdown (the route renders it, §29 "詳細の
/// ダイアログ"). Absent entirely when title, summary and text are all empty.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CheckOutput {
    pub title: Option<String>,
    pub summary: Option<String>,
    pub text: Option<String>,
}

/// Core of the response of `GET /api/sessions/{id}/checks/runs/{check_run_id}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CheckRunDetail {
    /// `workflowRun.runAttempt`, only for an Actions job.
    pub attempt: Option<u64>,
    /// Empty unless the check run is an Actions job.
    pub steps: Vec<CheckStep>,
    pub annotations: Vec<CheckAnnotation>,
    pub annotations_truncated: bool,
    pub output: Option<CheckOutput>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDetailNode {
    database_id: Option<u64>,
    name: Option<String>,
    details_url: Option<String>,
    title: Option<String>,
    summary: Option<String>,
    text: Option<String>,
    steps: Option<RawSteps>,
    annotations: Option<RawAnnotations>,
    check_suite: Option<RawDetailSuite>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDetailSuite {
    workflow_run: Option<RawDetailRun>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDetailRun {
    database_id: Option<u64>,
    run_attempt: Option<u64>,
    workflow: Option<RawWorkflow>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSteps {
    page_info: RawPageInfo,
    nodes: Vec<Option<RawStep>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawStep {
    number: u32,
    name: String,
    status: String,
    conclusion: Option<String>,
    started_at: Option<String>,
    completed_at: Option<String>,
}

const STEP_FIELDS: &str = "pageInfo { hasNextPage endCursor } nodes { number name status conclusion startedAt completedAt }";

/// The detail query. The first page asks for the check run's own fields; a
/// continuation asks only for the connection(s) that still have pages. A
/// declared-but-unused variable is a GraphQL validation error, hence the
/// flags decide the declarations too.
fn detail_query(first: bool, steps: bool, annotations: bool) -> String {
    let mut declared = String::from("$id: ID!");
    let mut body = String::new();
    if first {
        body.push_str(
            "databaseId name detailsUrl title summary text checkSuite { workflowRun { databaseId runAttempt workflow { name } } } ",
        );
    }
    if steps {
        declared.push_str(", $stepsCursor: String");
        body.push_str(&format!(
            "steps(first: 100, after: $stepsCursor) {{ {STEP_FIELDS} }} "
        ));
    }
    if annotations {
        declared.push_str(", $cursor: String");
        body.push_str(&format!(
            "annotations(first: 100, after: $cursor) {{ {ANNOTATION_FIELDS} }} "
        ));
    }
    format!(
        "query CheckRunDetail({declared}) {{ node(id: $id) {{ __typename ... on CheckRun {{ {body}}} }} }}"
    )
}

/// Pure: a detail response's `node` as a [`RawDetailNode`]. A null node is a
/// 404 with the message of the error at `["node"]` (else the first error's);
/// a node that is not a check run (no `databaseId`) is a 404 too; any other
/// error is a 502. `first` is false for a continuation page, where a missing
/// node is a 502 (the check run was there a moment ago).
fn parse_detail_node(response: &GraphqlResponse, first: bool) -> Result<RawDetailNode> {
    fail_if_no_data(response)?;
    let Some(node) = response.data.get("node").filter(|v| !v.is_null()) else {
        return Err(if first {
            not_found(response, &["node"], "check run not found")
        } else {
            bad_gateway("check run disappeared while paging")
        });
    };
    fail_on_any_error(response)?;
    let raw: RawDetailNode = serde_json::from_value(node.clone()).map_err(malformed)?;
    if first && raw.database_id.is_none() {
        return Err(Error::Github {
            status: 404,
            message: "check run not found".to_string(),
        });
    }
    Ok(raw)
}

/// REST `GET {api_base}/repos/{owner}/{repo}/{path}` with the token; non-2xx
/// is [`Error::Github`] with GitHub's message (bounded).
async fn rest_get(
    client: &reqwest::Client,
    api_base: &str,
    token: &str,
    owner: &str,
    repo: &str,
    path: &str,
) -> Result<reqwest::Response> {
    let url = format!("{api_base}/repos/{owner}/{repo}/{path}");
    let mut response = client
        .get(&url)
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header(reqwest::header::USER_AGENT, "serpiff")
        .timeout(LFS_DOWNLOAD_TIMEOUT)
        .send()
        .await?;
    record_rate_limit(api_base, response.headers());
    let status = response.status();
    if !status.is_success() && !status.is_redirection() {
        return Err(github_error(api_base, &mut response).await);
    }
    Ok(response)
}

/// [`Error::Github`] for a non-success `response`: its status and GitHub's
/// `message` (bounded; the JSON error body's `message` value, not the whole
/// body).
async fn github_error(api_base: &str, response: &mut reqwest::Response) -> Error {
    let status = response.status().as_u16();
    let body = read_bounded_error_body(response).await;
    record_rate_limited(api_base, status, response.headers(), &body);
    let message = github_error_message(&body);
    let message = if message.trim().is_empty() {
        format!("GitHub returned HTTP {status}")
    } else {
        truncate(message, MAX_GITHUB_ERROR_MESSAGE_LEN)
    };
    Error::Github { status, message }
}

/// What to re-run (§29 "再実行"). Only GitHub Actions can be re-run with a
/// user token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RerunTarget {
    /// `POST actions/runs/{run_id}/rerun-failed-jobs`.
    FailedJobs { run_id: u64 },
    /// `POST actions/runs/{run_id}/rerun`.
    AllJobs { run_id: u64 },
    /// `POST actions/jobs/{job_id}/rerun`.
    Job { job_id: u64 },
}

impl RerunTarget {
    fn path(self) -> String {
        match self {
            Self::FailedJobs { run_id } => format!("actions/runs/{run_id}/rerun-failed-jobs"),
            Self::AllJobs { run_id } => format!("actions/runs/{run_id}/rerun"),
            Self::Job { job_id } => format!("actions/jobs/{job_id}/rerun"),
        }
    }
}

/// Re-runs Actions jobs. GitHub answers 201 with no useful body; a refusal
/// (403 "This workflow is already running", 404, ...) is [`Error::Github`]
/// with GitHub's own message.
pub async fn rerun(token: &str, owner: &str, repo: &str, target: RerunTarget) -> Result<()> {
    rerun_at(DEFAULT_API_BASE, token, owner, repo, target).await
}

/// Same as [`rerun`], against `api_base`.
pub async fn rerun_at(
    api_base: &str,
    token: &str,
    owner: &str,
    repo: &str,
    target: RerunTarget,
) -> Result<()> {
    let url = format!("{api_base}/repos/{owner}/{repo}/{}", target.path());
    let mut response = http_client()
        .post(&url)
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header(reqwest::header::USER_AGENT, "serpiff")
        .send()
        .await?;
    record_rate_limit(api_base, response.headers());
    if !response.status().is_success() {
        return Err(github_error(api_base, &mut response).await);
    }
    Ok(())
}

/// One check run's detail: steps, all annotations, output (§29 "詳細の
/// ダイアログ"). `check_run_id` is the `databaseId` the web has; the GraphQL
/// `node(id:)` wants the node id, which one REST call gives.
pub async fn check_run_detail(
    token: &str,
    owner: &str,
    repo: &str,
    check_run_id: u64,
) -> Result<CheckRunDetail> {
    check_run_detail_at(
        DEFAULT_API_BASE,
        DEFAULT_GRAPHQL_URL,
        token,
        owner,
        repo,
        check_run_id,
    )
    .await
}

/// Same as [`check_run_detail`], against `api_base` (REST) and `graphql_url`.
pub async fn check_run_detail_at(
    api_base: &str,
    graphql_url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    check_run_id: u64,
) -> Result<CheckRunDetail> {
    #[derive(Deserialize)]
    struct RestCheckRun {
        node_id: String,
    }
    let rest = rest_get(
        http_client(),
        api_base,
        token,
        owner,
        repo,
        &format!("check-runs/{check_run_id}"),
    )
    .await?;
    let node_id = rest.json::<RestCheckRun>().await?.node_id;

    let mut meta: Option<RawDetailNode> = None;
    let mut steps: Vec<RawStep> = Vec::new();
    let mut annotations: Vec<RawAnnotation> = Vec::new();
    let mut annotations_truncated = false;
    let (mut want_steps, mut want_annotations) = (true, true);
    let (mut steps_cursor, mut annotations_cursor): (Option<String>, Option<String>) = (None, None);
    let mut step_pages = 0;

    while want_steps || want_annotations {
        let first = meta.is_none();
        let query = detail_query(first, want_steps, want_annotations);
        let mut variables = serde_json::json!({ "id": node_id });
        if want_steps {
            variables["stepsCursor"] = serde_json::json!(steps_cursor);
        }
        if want_annotations {
            variables["cursor"] = serde_json::json!(annotations_cursor);
        }
        let response = graphql_at(graphql_url, token, &query, variables).await?;
        let mut node = parse_detail_node(&response, first)?;

        if want_steps {
            match node.steps.take() {
                Some(page) => {
                    step_pages += 1;
                    steps.extend(page.nodes.into_iter().flatten());
                    let next = page.page_info.end_cursor.filter(|c| {
                        page.page_info.has_next_page && steps_cursor.as_ref() != Some(c)
                    });
                    match next {
                        Some(cursor) if step_pages < MAX_STEP_PAGES => steps_cursor = Some(cursor),
                        _ => want_steps = false,
                    }
                }
                None => want_steps = false,
            }
        }
        if want_annotations {
            match node.annotations.take() {
                Some(page) => {
                    annotations.extend(page.nodes.into_iter().flatten());
                    if page.page_info.has_next_page {
                        let next = page
                            .page_info
                            .end_cursor
                            .filter(|c| annotations_cursor.as_ref() != Some(c));
                        match next {
                            Some(cursor) if annotations.len() < MAX_ANNOTATIONS => {
                                annotations_cursor = Some(cursor);
                            }
                            // Over the limit, or no cursor to continue from.
                            _ => {
                                annotations_truncated = true;
                                want_annotations = false;
                            }
                        }
                    } else {
                        want_annotations = false;
                    }
                }
                None => want_annotations = false,
            }
        }
        if first {
            meta = Some(node);
        }
    }
    if annotations.len() > MAX_ANNOTATIONS {
        annotations.truncate(MAX_ANNOTATIONS);
        annotations_truncated = true;
    }
    let meta = meta.ok_or_else(|| malformed("no check run"))?;
    Ok(build_detail(
        owner,
        repo,
        check_run_id,
        meta,
        steps,
        annotations,
        annotations_truncated,
    ))
}

/// Pure: assembles the response from what the pages gave. Whether the check
/// run is an Actions job (§29 "対象と取得") decides `attempt`, `steps` and
/// the `check_name` of every annotation (`workflow / name`, as in the list).
fn build_detail(
    owner: &str,
    repo: &str,
    check_run_id: u64,
    meta: RawDetailNode,
    steps: Vec<RawStep>,
    annotations: Vec<RawAnnotation>,
    annotations_truncated: bool,
) -> CheckRunDetail {
    let workflow_run = meta.check_suite.and_then(|s| s.workflow_run);
    let actions = actions_job(
        owner,
        repo,
        meta.details_url.as_deref(),
        workflow_run.as_ref().and_then(|w| w.database_id),
        check_run_id,
    );
    let name = meta.name.unwrap_or_default();
    let (attempt, workflow) = match (&actions, workflow_run) {
        (Some(_), Some(run)) => (run.run_attempt, run.workflow.map(|w| w.name)),
        _ => (None, None),
    };
    let check_name = match workflow {
        Some(workflow) => format!("{workflow} / {name}"),
        None => name,
    };
    let steps = if actions.is_some() {
        steps
            .into_iter()
            .map(|s| CheckStep {
                category: check_run_category(&s.status, s.conclusion.as_deref()),
                number: s.number,
                name: s.name,
                status: s.status,
                conclusion: s.conclusion,
                started_at: s.started_at,
                completed_at: s.completed_at,
            })
            .collect()
    } else {
        Vec::new()
    };
    let non_empty = |v: Option<String>| v.filter(|s| !s.is_empty());
    let (title, summary, text) = (
        non_empty(meta.title),
        non_empty(meta.summary),
        non_empty(meta.text),
    );
    let output = (title.is_some() || summary.is_some() || text.is_some()).then_some(CheckOutput {
        title,
        summary,
        text,
    });
    CheckRunDetail {
        attempt,
        steps,
        annotations: annotations
            .into_iter()
            .map(|raw| convert_annotation(raw, check_run_id, &check_name))
            .collect(),
        annotations_truncated,
        output,
    }
}

// == Job log ============================================================

/// The most log bytes kept; a longer log keeps its tail (§29 "ログ").
pub const MAX_LOG_BYTES: usize = 20 * 1024 * 1024;

/// What a log line is (§29 "ログ").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LogLineKind {
    Plain,
    Command,
    Error,
    Warning,
    Notice,
    GroupStart,
}

/// A run of text with one style. `fg` / `bold` are absent when unset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LogSegment {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fg: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
}

/// One displayed log line. `group` is the number of the (never nested) fold
/// the line is in or, for a `group_start`, opens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LogLine {
    pub kind: LogLineKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<usize>,
    pub segments: Vec<LogSegment>,
}

/// Response of `GET /api/sessions/{id}/checks/jobs/{job_id}/log`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct JobLog {
    /// False while the job has not finished: GitHub has no log to give yet.
    pub available: bool,
    /// True for a job that never ran (skipped, or cancelled before it
    /// started): it has no log and never will.
    pub never_ran: bool,
    pub truncated: bool,
    pub lines: Vec<LogLine>,
}

/// Length of a leading `YYYY-MM-DDTHH:MM:SS(.fraction)?Z ` timestamp.
fn timestamp_len(line: &str) -> Option<usize> {
    let b = line.as_bytes();
    let digits = |range: std::ops::Range<usize>| {
        b.get(range)
            .is_some_and(|s| s.iter().all(u8::is_ascii_digit))
    };
    let shape_ok = digits(0..4)
        && b.get(4) == Some(&b'-')
        && digits(5..7)
        && b.get(7) == Some(&b'-')
        && digits(8..10)
        && b.get(10) == Some(&b'T')
        && digits(11..13)
        && b.get(13) == Some(&b':')
        && digits(14..16)
        && b.get(16) == Some(&b':')
        && digits(17..19);
    if !shape_ok {
        return None;
    }
    let mut i = 19;
    if b.get(i) == Some(&b'.') {
        let start = i + 1;
        i = start;
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        if i == start {
            return None;
        }
    }
    (b.get(i) == Some(&b'Z') && b.get(i + 1) == Some(&b' ')).then_some(i + 2)
}

const FG_NAMES: [&str; 16] = [
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "bright-black",
    "bright-red",
    "bright-green",
    "bright-yellow",
    "bright-blue",
    "bright-magenta",
    "bright-cyan",
    "bright-white",
];

#[derive(Clone, Copy, PartialEq, Eq, Default)]
struct Style {
    fg: Option<&'static str>,
    bold: bool,
}

/// Applies one SGR sequence's parameters to `style`. Only reset, bold, bold
/// off and the 16 foreground colors count; `38;5;n` / `38;2;r;g;b` (and the
/// `48` forms) are skipped with their arguments, anything else is ignored.
fn apply_sgr(params: &str, style: &mut Style) {
    let params: Vec<&str> = params.split(';').collect();
    let mut i = 0;
    while i < params.len() {
        let p = params[i];
        i += 1;
        let Ok(n) = (if p.is_empty() {
            Ok(0)
        } else {
            p.parse::<u32>()
        }) else {
            continue;
        };
        match n {
            0 => *style = Style::default(),
            1 => style.bold = true,
            22 => style.bold = false,
            30..=37 => style.fg = Some(FG_NAMES[(n - 30) as usize]),
            90..=97 => style.fg = Some(FG_NAMES[(n - 90 + 8) as usize]),
            39 => style.fg = None,
            38 | 48 => match params.get(i).copied() {
                Some("5") => i += 2,
                Some("2") => i += 4,
                _ => {}
            },
            _ => {}
        }
    }
}

fn push_segment(segments: &mut Vec<LogSegment>, text: &mut String, style: Style) {
    if text.is_empty() {
        return;
    }
    let bold = style.bold.then_some(true);
    match segments.last_mut() {
        Some(last) if last.fg == style.fg && last.bold == bold => last.text.push_str(text),
        _ => segments.push(LogSegment {
            text: std::mem::take(text),
            fg: style.fg,
            bold,
        }),
    }
    text.clear();
}

/// Pure: one line's text to styled segments. State starts fresh on every
/// line. SGR is interpreted as in [`apply_sgr`]; every other escape sequence
/// is dropped.
fn parse_ansi(text: &str) -> Vec<LogSegment> {
    let mut segments = Vec::new();
    let mut style = Style::default();
    let mut current = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            current.push(c);
            continue;
        }
        match chars.next() {
            Some('[') => {
                let mut params = String::new();
                let mut final_byte = None;
                let mut intermediate = false;
                for c in chars.by_ref() {
                    match c {
                        '\u{30}'..='\u{3f}' if !intermediate => params.push(c),
                        '\u{20}'..='\u{2f}' => intermediate = true,
                        '\u{40}'..='\u{7e}' => {
                            final_byte = Some(c);
                            break;
                        }
                        // Malformed: stop and drop what was read.
                        _ => break,
                    }
                }
                if final_byte == Some('m') && !intermediate {
                    push_segment(&mut segments, &mut current, style);
                    apply_sgr(&params, &mut style);
                }
            }
            // OSC: up to BEL or ST (`ESC \`).
            Some(']') => {
                while let Some(c) = chars.next() {
                    if c == '\u{7}' {
                        break;
                    }
                    if c == '\u{1b}' {
                        if chars.peek() == Some(&'\\') {
                            chars.next();
                        }
                        break;
                    }
                }
            }
            // `ESC` + intermediates + final byte.
            Some(c) if ('\u{20}'..='\u{2f}').contains(&c) => {
                while let Some(&n) = chars.peek() {
                    chars.next();
                    if !('\u{20}'..='\u{2f}').contains(&n) {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    push_segment(&mut segments, &mut current, style);
    segments
}

/// Pure: a job log's text to lines (§29 "ログ"). The leading BOM and each
/// line's timestamp are dropped; `##[group]` opens a fold (never nested: a
/// new one closes the open one) and `##[endgroup]` closes it without a line;
/// `##[error|warning|notice]` and `[command]` / `##[command]` set the kind
/// and lose their marker; anything else is plain.
pub fn parse_log(text: &str) -> Vec<LogLine> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut raw: Vec<&str> = text.split('\n').collect();
    if raw.last() == Some(&"") {
        raw.pop();
    }
    let mut lines = Vec::with_capacity(raw.len());
    let mut next_group = 0;
    let mut open: Option<usize> = None;
    for line in raw {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let line = &line[timestamp_len(line).unwrap_or(0)..];
        if line.starts_with("##[endgroup]") {
            open = None;
            continue;
        }
        let (kind, body) = if let Some(rest) = line.strip_prefix("##[group]") {
            (LogLineKind::GroupStart, rest)
        } else if let Some(rest) = line.strip_prefix("##[error]") {
            (LogLineKind::Error, rest)
        } else if let Some(rest) = line.strip_prefix("##[warning]") {
            (LogLineKind::Warning, rest)
        } else if let Some(rest) = line.strip_prefix("##[notice]") {
            (LogLineKind::Notice, rest)
        } else if let Some(rest) = line
            .strip_prefix("##[command]")
            .or_else(|| line.strip_prefix("[command]"))
        {
            (LogLineKind::Command, rest)
        } else {
            (LogLineKind::Plain, line)
        };
        if kind == LogLineKind::GroupStart {
            open = Some(next_group);
            next_group += 1;
        }
        lines.push(LogLine {
            kind,
            group: open,
            segments: parse_ansi(body),
        });
    }
    lines
}

/// The client for the log request: redirects are NOT followed, so the
/// `Location` is seen here and fetched without the token (§29 "ログ").
fn no_redirect_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

/// Reads a body keeping its last `max` bytes: once the buffer passes
/// `2 * max` the front is dropped. The buffer holds at most `2 * max` plus a
/// chunk, but a `Vec` grows by doubling and never shrinks, so its capacity
/// can reach about `4 * max` (80 MB for the real limit). Returns the bytes,
/// whether any were dropped, and whether the kept part starts at a line start
/// (nothing dropped, or the last dropped byte was `\n`). Errors lose the
/// request URL (`strip_url`): this reads from a signed blob URL.
async fn read_tail(response: &mut reqwest::Response, max: usize) -> Result<(Vec<u8>, bool, bool)> {
    let mut buf: Vec<u8> = Vec::new();
    let mut truncated = false;
    let mut at_line_start = true;
    while let Some(chunk) = response.chunk().await.map_err(strip_url)? {
        buf.extend_from_slice(&chunk);
        if buf.len() > max.saturating_mul(2) {
            let cut = buf.len() - max;
            at_line_start = buf[cut - 1] == b'\n';
            buf.drain(..cut);
            truncated = true;
        }
    }
    if buf.len() > max {
        let cut = buf.len() - max;
        at_line_start = buf[cut - 1] == b'\n';
        buf.drain(..cut);
        truncated = true;
    }
    Ok((buf, truncated, at_line_start))
}

/// A job's log, split into lines (§29 "ログ"). A job that has not completed
/// has no log yet: `available: false`, and the logs endpoint is not called.
pub async fn job_log(token: &str, owner: &str, repo: &str, job_id: u64) -> Result<JobLog> {
    job_log_at(DEFAULT_API_BASE, token, owner, repo, job_id, MAX_LOG_BYTES).await
}

/// Same as [`job_log`], against `api_base`, keeping at most `max_bytes`.
pub async fn job_log_at(
    api_base: &str,
    token: &str,
    owner: &str,
    repo: &str,
    job_id: u64,
    max_bytes: usize,
) -> Result<JobLog> {
    #[derive(Deserialize)]
    struct RestJob {
        status: String,
        conclusion: Option<String>,
        runner_name: Option<String>,
    }
    let job = rest_get(
        http_client(),
        api_base,
        token,
        owner,
        repo,
        &format!("actions/jobs/{job_id}"),
    )
    .await?
    .json::<RestJob>()
    .await?;
    if job.status != "completed" {
        return Ok(JobLog {
            available: false,
            never_ran: false,
            truncated: false,
            lines: Vec::new(),
        });
    }
    // A job no runner ever picked up (skipped, or cancelled before it started)
    // has no log blob: the logs redirect leads to a 404.
    if job.conclusion.as_deref() == Some("skipped") || job.runner_name.is_none() {
        return Ok(JobLog {
            available: false,
            never_ran: true,
            truncated: false,
            lines: Vec::new(),
        });
    }

    let mut response = rest_get(
        no_redirect_client(),
        api_base,
        token,
        owner,
        repo,
        &format!("actions/jobs/{job_id}/logs"),
    )
    .await?;
    if response.status().is_redirection() {
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
            .ok_or_else(|| bad_gateway("the log redirect had no Location"))?;
        // The signed blob URL carries its own authorization and is not
        // GitHub: no `Authorization` header goes there, and nothing about the
        // URL goes into an error (docs/design.md §29 "ログ").
        let blob = http_client()
            .get(&location)
            .timeout(LFS_DOWNLOAD_TIMEOUT)
            .send()
            .await
            .map_err(strip_url)?;
        let status = blob.status();
        if !status.is_success() {
            // Always 502: a signed URL's 403 (expired, ...) is not a token
            // permission problem.
            return Err(Error::Github {
                status: 502,
                message: format!("the log download failed (HTTP {})", status.as_u16()),
            });
        }
        response = blob;
    }
    let (mut bytes, truncated, at_line_start) = read_tail(&mut response, max_bytes).await?;
    if truncated && !at_line_start {
        // Start at a line boundary, not in the middle of a line.
        if let Some(newline) = bytes.iter().position(|&b| b == b'\n') {
            bytes.drain(..=newline);
        }
    }
    Ok(JobLog {
        available: true,
        never_ran: false,
        truncated,
        lines: parse_log(&String::from_utf8_lossy(&bytes)),
    })
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use serde_json::json;

    use super::*;

    // -- session list mark -------------------------------------------------

    fn pairs(v: &[(&str, u32)]) -> Vec<(String, u32)> {
        v.iter().map(|(s, n)| (s.to_string(), *n)).collect()
    }

    #[test]
    fn summary_state_follows_the_section_icon_rule() {
        let s = |failing, pending, success, cancelled| ChecksSummary {
            failing,
            pending,
            success,
            cancelled,
            ..Default::default()
        };
        assert_eq!(s(1, 1, 1, 0).state(), ChecksState::Failing);
        assert_eq!(s(0, 1, 1, 0).state(), ChecksState::Pending);
        assert_eq!(s(0, 0, 1, 1).state(), ChecksState::Success);
        assert_eq!(s(0, 0, 0, 3).state(), ChecksState::Neutral);
        assert_eq!(ChecksSummary::default().state(), ChecksState::Neutral);
    }

    #[test]
    fn counts_classify_every_check_run_and_status_state() {
        use CheckCategory::*;
        for (state, want) in [
            ("ACTION_REQUIRED", Failing),
            ("CANCELLED", Cancelled),
            ("COMPLETED", Neutral),
            ("FAILURE", Failing),
            ("IN_PROGRESS", Pending),
            ("NEUTRAL", Neutral),
            ("PENDING", Pending),
            ("QUEUED", Pending),
            ("SKIPPED", Skipped),
            ("STALE", Neutral),
            ("STARTUP_FAILURE", Failing),
            ("SUCCESS", Success),
            ("TIMED_OUT", Failing),
            ("WAITING", Pending),
            ("REQUESTED", Pending),
            ("SOMETHING_NEW", Neutral),
        ] {
            assert_eq!(check_run_count_category(state), want, "check run {state}");
        }
        let mut one = ChecksSummary::default();
        one.add(Failing, 1);
        assert_eq!(summarize_counts(&pairs(&[("TIMED_OUT", 1)]), &[]), one);
        for (state, want) in [
            ("ERROR", Failing),
            ("EXPECTED", Pending),
            ("FAILURE", Failing),
            ("PENDING", Pending),
            ("SUCCESS", Success),
        ] {
            let mut expected = ChecksSummary::default();
            expected.add(want, 2);
            assert_eq!(
                summarize_counts(&[], &pairs(&[(state, 2)])),
                expected,
                "status {state}"
            );
        }
    }

    #[test]
    fn counts_ignore_zero_and_cancelled_alone_is_neutral() {
        let s = summarize_counts(
            &pairs(&[("FAILURE", 0), ("CANCELLED", 2), ("SKIPPED", 1)]),
            &pairs(&[("PENDING", 0)]),
        );
        assert_eq!(s.failing, 0);
        assert_eq!(s.cancelled, 2);
        assert_eq!(s.state(), ChecksState::Neutral);
        let mixed = summarize_counts(
            &pairs(&[("SUCCESS", 3), ("CANCELLED", 1)]),
            &pairs(&[("PENDING", 1)]),
        );
        assert_eq!(mixed.state(), ChecksState::Pending);
    }

    #[test]
    fn checks_state_text_round_trips() {
        for st in [
            ChecksState::Failing,
            ChecksState::Pending,
            ChecksState::Success,
            ChecksState::Neutral,
        ] {
            assert_eq!(ChecksState::parse(st.as_str()).unwrap(), st);
            assert_eq!(
                serde_json::to_value(st).unwrap(),
                serde_json::Value::String(st.as_str().to_string())
            );
        }
        assert!(ChecksState::parse("bogus").is_err());
    }

    fn commit(owner: &str, repo: &str, hex: char) -> CommitToCheck {
        CommitToCheck {
            owner: owner.into(),
            repo: repo.into(),
            sha: hex.to_string().repeat(40).parse().unwrap(),
        }
    }

    #[test]
    fn counts_query_groups_by_repository_and_uses_variables() {
        let commits = [
            commit("o", "a", '1'),
            commit("o", "b", '2'),
            commit("O", "A", '3'),
        ];
        let (query, vars, shape) = build_counts_query(&commits, &[]);
        assert_eq!(shape.commit_repo, vec![0, 1, 0]);
        assert!(query.contains("r0: repository(owner: $o0, name: $n0) { c0: object(oid: $s0)"));
        assert!(query.contains("c2: object(oid: $s2)"));
        assert!(query.contains("r1: repository(owner: $o1, name: $n1) { c1: object(oid: $s1)"));
        assert!(query.contains("$s1: GitObjectID!"));
        assert!(!query.contains(&"1".repeat(40)));
        assert_eq!(vars["o0"], "o");
        assert_eq!(vars["n1"], "b");
        assert_eq!(vars["s2"], "3".repeat(40));
    }

    fn shape_of(commit_repo: &[usize], pull_repo: &[usize]) -> QueryShape {
        QueryShape {
            commit_repo: commit_repo.to_vec(),
            pull_repo: pull_repo.to_vec(),
        }
    }

    fn pull(owner: &str, repo: &str, number: u64) -> PullToCheck {
        PullToCheck {
            owner: owner.into(),
            repo: repo.into(),
            number,
        }
    }

    fn counts_response(v: serde_json::Value) -> GraphqlResponse {
        serde_json::from_value(v).unwrap()
    }

    fn node(runs: serde_json::Value, statuses: serde_json::Value) -> serde_json::Value {
        json!({"statusCheckRollup": {"contexts": {
            "checkRunCountsByState": runs, "statusContextCountsByState": statuses}}})
    }

    #[test]
    fn counts_response_reads_each_commit() {
        let response = counts_response(json!({"data": {
            "r0": {
                "c0": node(json!([{"state": "SUCCESS", "count": 2}, {"state": "FAILURE", "count": 1}]), json!([])),
                "c2": node(json!([{"state": "CANCELLED", "count": 1}]), json!([])),
                "c3": {"statusCheckRollup": null},
                "c4": null,
                "c5": {"statusCheckRollup": {"contexts": {"nodes": []}}},
            },
            "r1": {"c1": node(json!([]), json!([{"state": "PENDING", "count": 1}]))},
        }}));
        let got = parse_counts_response(&response, &shape_of(&[0, 1, 0, 0, 0, 0], &[]))
            .unwrap()
            .0;
        assert_eq!(
            got,
            vec![
                Some(ChecksState::Failing),
                Some(ChecksState::Pending),
                Some(ChecksState::Neutral),
                Some(ChecksState::Neutral),
                None,
                None,
            ]
        );
    }

    #[test]
    fn counts_response_errors_never_read_as_neutral() {
        let data = json!({
            "r0": {"c0": {"statusCheckRollup": null}, "c1": node(json!([{"state": "SUCCESS", "count": 1}]), json!([]))},
            "r1": null,
        });
        // A failed field under c0 and a null repository.
        let response = counts_response(json!({"data": data, "errors": [
            {"message": "boom", "path": ["r0", "c0", "statusCheckRollup"]},
            {"message": "nf", "type": "NOT_FOUND", "path": ["r1"]},
        ]}));
        assert_eq!(
            parse_counts_response(&response, &shape_of(&[0, 0, 1], &[]))
                .unwrap()
                .0,
            vec![None, Some(ChecksState::Success), None]
        );
        // No data at all, or an error without a path: everything is None.
        let whole = counts_response(json!({"errors": [{"message": "bad"}]}));
        assert_eq!(
            parse_counts_response(&whole, &shape_of(&[0, 0], &[])).map(|r| r.0),
            Err("bad".to_string())
        );
        let pathless = counts_response(json!({"data": data, "errors": [{"message": "x"}]}));
        assert_eq!(
            parse_counts_response(&pathless, &shape_of(&[0, 0, 1], &[])).map(|r| r.0),
            Err("x".to_string())
        );
        // The path-less error wins over an earlier one with a path.
        let mixed = counts_response(json!({"data": data, "errors": [
            {"message": "field", "path": ["r0", "c0"]},
            {"message": "whole"},
        ]}));
        assert_eq!(
            parse_counts_response(&mixed, &shape_of(&[0, 0, 1], &[])).map(|r| r.0),
            Err("whole".to_string())
        );
    }

    #[tokio::test]
    async fn checks_and_conflicts_splits_commits_by_50_and_keeps_the_order() {
        let n = 120;
        let commits: Vec<CommitToCheck> = (0..n)
            .map(|i| CommitToCheck {
                owner: "o".into(),
                repo: "r".into(),
                sha: format!("{i:040x}").parse().unwrap(),
            })
            .collect();
        let all = |len: usize, state: &str| {
            let objects: serde_json::Map<String, serde_json::Value> = (0..len)
                .map(|i| {
                    (
                        format!("c{i}"),
                        node(json!([{"state": state, "count": 1}]), json!([])),
                    )
                })
                .collect();
            json!({"data": {"r0": objects}})
        };
        let (url, requests) = spawn_sequence_server(vec![
            all(50, "SUCCESS"),
            // The second query fails as a whole.
            json!({"errors": [{"message": "boom"}]}),
            all(20, "FAILURE"),
        ])
        .await;

        let got = checks_and_conflicts_at(&url, "tok", &commits, &[]).await;

        assert_eq!(got.states.len(), n);
        assert!(
            got.states[..50]
                .iter()
                .all(|s| *s == Some(ChecksState::Success))
        );
        assert!(got.states[50..100].iter().all(Option::is_none));
        assert!(
            got.states[100..]
                .iter()
                .all(|s| *s == Some(ChecksState::Failing))
        );
        assert_eq!(got.failure.as_deref(), Some("boom"));
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 3);
        // Owner, name and oid go in as variables, per chunk.
        let vars = &requests[1]["variables"];
        assert_eq!(vars["o0"], "o");
        assert_eq!(vars["n0"], "r");
        assert_eq!(vars["s0"], format!("{:040x}", 50));
        assert_eq!(vars["s49"], format!("{:040x}", 99));
        assert!(vars.get("s50").is_none());
        assert!(
            !requests[1]["query"]
                .as_str()
                .unwrap()
                .contains(&format!("{:040x}", 50))
        );
    }

    #[test]
    fn conflict_state_text_round_trips() {
        for st in [ConflictState::Conflicting, ConflictState::Mergeable] {
            assert_eq!(ConflictState::parse(st.as_str()).unwrap(), st);
            assert_eq!(
                serde_json::to_value(st).unwrap(),
                serde_json::Value::String(st.as_str().to_string())
            );
        }
        assert!(ConflictState::parse("unknown").is_err());
    }

    #[test]
    fn mergeable_text_maps_to_a_state_or_nothing() {
        assert_eq!(
            conflict_state_of_mergeable("CONFLICTING"),
            Some(ConflictState::Conflicting)
        );
        assert_eq!(
            conflict_state_of_mergeable("MERGEABLE"),
            Some(ConflictState::Mergeable)
        );
        assert_eq!(conflict_state_of_mergeable("UNKNOWN"), None);
        assert_eq!(conflict_state_of_mergeable("SOMETHING_NEW"), None);
        assert_eq!(conflict_state_of_mergeable(""), None);
    }

    #[test]
    fn counts_query_reads_pull_requests_with_int_variables() {
        let commits = [commit("o", "a", '1')];
        let pulls = [pull("o", "a", 7), pull("o", "b", 9)];
        let (query, vars, shape) = build_counts_query(&commits, &pulls);
        assert_eq!(shape.commit_repo, vec![0]);
        assert_eq!(shape.pull_repo, vec![0, 1]);
        assert!(query.contains("c0: object(oid: $s0)"));
        assert!(query.contains("p0: pullRequest(number: $m0) { mergeable headRefOid }"));
        assert!(
            query.contains("r1: repository(owner: $o1, name: $n1) { p1: pullRequest(number: $m1)")
        );
        assert!(query.contains("$m0: Int!"));
        assert!(query.contains("$m1: Int!"));
        assert_eq!(vars["m0"], 7);
        assert_eq!(vars["m1"], 9);
        assert!(!query.contains("(number: 7)"));
        // A repository only pull requests ask about is still declared.
        assert_eq!(vars["n1"], "b");
    }

    #[test]
    fn counts_response_reads_each_pull_request() {
        let head = "a".repeat(40);
        let response = counts_response(json!({"data": {
            "r0": {
                "p0": {"mergeable": "CONFLICTING", "headRefOid": head},
                "p1": {"mergeable": "MERGEABLE", "headRefOid": head},
                "p2": {"mergeable": "UNKNOWN", "headRefOid": head},
                "p3": null,
                "p4": {"mergeable": "MERGEABLE"},
                "p5": {"mergeable": "MERGEABLE", "headRefOid": "zz"},
                "p6": {"mergeable": "NEW_VALUE", "headRefOid": head},
            },
        }}));
        let (states, conflicts) =
            parse_counts_response(&response, &shape_of(&[], &[0; 7])).unwrap();
        assert!(states.is_empty());
        let sha: Sha = head.parse().unwrap();
        assert_eq!(
            conflicts,
            vec![
                Some((ConflictState::Conflicting, sha.clone())),
                Some((ConflictState::Mergeable, sha)),
                None,
                None,
                None,
                None,
                None,
            ]
        );
    }

    #[test]
    fn counts_response_pull_errors_follow_the_commit_rules() {
        let head = "b".repeat(40);
        let ok = json!({"mergeable": "CONFLICTING", "headRefOid": head});
        let data = json!({
            "r0": {"c0": {"statusCheckRollup": null}, "p0": ok, "p1": ok},
            "r1": null,
        });
        let response = counts_response(json!({"data": data, "errors": [
            {"message": "boom", "path": ["r0", "p0", "mergeable"]},
            {"message": "nf", "path": ["r1"]},
        ]}));
        let (states, conflicts) =
            parse_counts_response(&response, &shape_of(&[0], &[0, 0, 1])).unwrap();
        // The error on p0 does not touch the commit or p1.
        assert_eq!(states, vec![Some(ChecksState::Neutral)]);
        assert_eq!(conflicts.len(), 3);
        assert!(conflicts[0].is_none());
        assert!(conflicts[1].is_some());
        assert!(conflicts[2].is_none());
        // An error without a path fails the whole response.
        let pathless = counts_response(json!({"data": data, "errors": [{"message": "x"}]}));
        assert_eq!(
            parse_counts_response(&pathless, &shape_of(&[0], &[0, 0, 1])).map(|r| r.1),
            Err("x".to_string())
        );
    }

    #[tokio::test]
    async fn checks_and_conflicts_counts_commits_and_pulls_toward_50_per_query() {
        let commits: Vec<CommitToCheck> = (0..30)
            .map(|i| CommitToCheck {
                owner: "o".into(),
                repo: "r".into(),
                sha: format!("{i:040x}").parse().unwrap(),
            })
            .collect();
        let pulls: Vec<PullToCheck> = (0..30).map(|i| pull("o", "r", 100 + i)).collect();
        let head = "c".repeat(40);
        let commit_objects: serde_json::Map<String, serde_json::Value> = (0..30)
            .map(|i| {
                (
                    format!("c{i}"),
                    node(json!([{"state": "SUCCESS", "count": 1}]), json!([])),
                )
            })
            .collect();
        // Query 1: 30 commits and 20 pull requests; query 2: 10 pull requests.
        let first_pulls: serde_json::Map<String, serde_json::Value> = (0..20)
            .map(|j| {
                (
                    format!("p{j}"),
                    json!({"mergeable": "CONFLICTING", "headRefOid": head}),
                )
            })
            .collect();
        let mut first = commit_objects;
        first.extend(first_pulls);
        let second: serde_json::Map<String, serde_json::Value> = (0..10)
            .map(|j| {
                (
                    format!("p{j}"),
                    json!({"mergeable": "MERGEABLE", "headRefOid": head}),
                )
            })
            .collect();
        let (url, requests) = spawn_sequence_server(vec![
            json!({"data": {"r0": first}}),
            json!({"data": {"r0": second}}),
        ])
        .await;

        let got = checks_and_conflicts_at(&url, "tok", &commits, &pulls).await;

        assert_eq!(got.failure, None);
        assert_eq!(got.states.len(), 30);
        assert!(got.states.iter().all(|s| *s == Some(ChecksState::Success)));
        assert_eq!(got.conflicts.len(), 30);
        let state_at = |i: usize| got.conflicts[i].as_ref().map(|c| c.0);
        assert_eq!(state_at(19), Some(ConflictState::Conflicting));
        assert_eq!(state_at(20), Some(ConflictState::Mergeable));
        assert_eq!(state_at(29), Some(ConflictState::Mergeable));
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        // Pull numbers go in as numbers, per chunk.
        assert_eq!(requests[0]["variables"]["m0"], 100);
        assert_eq!(requests[0]["variables"]["m19"], 119);
        assert!(requests[0]["variables"].get("m20").is_none());
        assert_eq!(requests[1]["variables"]["m0"], 120);
        assert_eq!(requests[1]["variables"]["m9"], 129);
        assert!(requests[1]["variables"].get("s0").is_none());
    }

    #[tokio::test]
    async fn a_chunk_of_two_alternating_repositories_keeps_its_variables_straight() {
        // 60 commits alternate between o/a and p/b; the second query holds
        // the last 10, starting with an o/a one.
        let commits: Vec<CommitToCheck> = (0..60)
            .map(|i| CommitToCheck {
                owner: if i % 2 == 0 { "o" } else { "p" }.into(),
                repo: if i % 2 == 0 { "a" } else { "b" }.into(),
                sha: format!("{i:040x}").parse().unwrap(),
            })
            .collect();
        let (url, requests) = spawn_sequence_server(vec![
            json!({"data": {"r0": {}, "r1": {}}}),
            json!({"data": {"r0": {}, "r1": {}}}),
        ])
        .await;

        let got = checks_and_conflicts_at(&url, "tok", &commits, &[]).await;

        assert_eq!(got.states.len(), 60);
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        let vars = &requests[1]["variables"];
        assert_eq!(
            (vars["o0"].as_str(), vars["n0"].as_str()),
            (Some("o"), Some("a"))
        );
        assert_eq!(
            (vars["o1"].as_str(), vars["n1"].as_str()),
            (Some("p"), Some("b"))
        );
        // Chunk-local indexes: s0 is the 51st commit (o/a), s1 the 52nd (p/b).
        assert_eq!(vars["s0"], format!("{:040x}", 50));
        assert_eq!(vars["s1"], format!("{:040x}", 51));
        assert_eq!(vars["s9"], format!("{:040x}", 59));
        let query = requests[1]["query"].as_str().unwrap();
        let r1 = query.find("r1: repository").unwrap();
        for even in ["c0:", "c2:", "c8:"] {
            assert!(query.find(even).unwrap() < r1, "{even} belongs under r0");
        }
        for odd in ["c1:", "c3:", "c9:"] {
            assert!(query.find(odd).unwrap() > r1, "{odd} belongs under r1");
        }
    }

    // -- categories ------------------------------------------------------

    #[test]
    fn check_run_category_covers_every_value() {
        use CheckCategory::*;
        let completed = |c: &str| check_run_category("COMPLETED", Some(c));
        assert_eq!(completed("SUCCESS"), Success);
        assert_eq!(completed("NEUTRAL"), Neutral);
        assert_eq!(completed("STALE"), Neutral);
        assert_eq!(completed("SKIPPED"), Skipped);
        assert_eq!(completed("CANCELLED"), Cancelled);
        assert_eq!(completed("FAILURE"), Failing);
        assert_eq!(completed("TIMED_OUT"), Failing);
        assert_eq!(completed("STARTUP_FAILURE"), Failing);
        assert_eq!(completed("ACTION_REQUIRED"), Failing);
        assert_eq!(completed("SOMETHING_NEW"), Neutral);
        assert_eq!(check_run_category("COMPLETED", None), Neutral);
    }

    #[test]
    fn an_unfinished_check_run_is_pending_whatever_the_conclusion() {
        for status in ["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED"] {
            assert_eq!(check_run_category(status, None), CheckCategory::Pending);
            assert_eq!(
                check_run_category(status, Some("FAILURE")),
                CheckCategory::Pending
            );
        }
    }

    #[test]
    fn status_category_covers_every_value() {
        use CheckCategory::*;
        assert_eq!(status_category("SUCCESS"), Success);
        assert_eq!(status_category("FAILURE"), Failing);
        assert_eq!(status_category("ERROR"), Failing);
        assert_eq!(status_category("PENDING"), Pending);
        assert_eq!(status_category("EXPECTED"), Pending);
        assert_eq!(status_category("WHATEVER"), Neutral);
    }

    // -- Actions job detection --------------------------------------------

    const JOB_URL: &str = "https://github.com/Owner/Repo/actions/runs/100/job/200";

    #[test]
    fn actions_job_matches_the_run_and_job_path() {
        assert_eq!(
            actions_job("owner", "repo", Some(JOB_URL), Some(100), 200),
            Some(ActionsRef {
                run_id: 100,
                job_id: 200
            })
        );
    }

    #[test]
    fn actions_job_ignores_host_query_fragment_and_trailing_slash() {
        let ghes = "https://ghe.example.com/owner/repo/actions/runs/100/job/200/?pr=5#step:3:1";
        assert!(actions_job("OWNER", "REPO", Some(ghes), Some(100), 200).is_some());
    }

    #[test]
    fn actions_job_is_none_for_an_external_details_url() {
        // A check run made through the API from inside a workflow: it has a
        // workflow run but an external details URL.
        assert_eq!(
            actions_job(
                "owner",
                "repo",
                Some("https://ci.example.com/build/1"),
                Some(100),
                200
            ),
            None
        );
    }

    #[test]
    fn actions_job_is_none_when_run_or_job_id_differs() {
        assert_eq!(
            actions_job("owner", "repo", Some(JOB_URL), Some(101), 200),
            None
        );
        assert_eq!(
            actions_job("owner", "repo", Some(JOB_URL), Some(100), 201),
            None
        );
    }

    #[test]
    fn actions_job_is_none_without_a_workflow_run_or_url() {
        assert_eq!(actions_job("owner", "repo", Some(JOB_URL), None, 200), None);
        assert_eq!(actions_job("owner", "repo", None, Some(100), 200), None);
    }

    #[test]
    fn actions_job_is_none_for_another_repository_or_shape() {
        assert_eq!(
            actions_job("owner", "other", Some(JOB_URL), Some(100), 200),
            None
        );
        assert_eq!(
            actions_job("other", "repo", Some(JOB_URL), Some(100), 200),
            None
        );
        let not_a_job = "https://github.com/owner/repo/actions/runs/100";
        assert_eq!(
            actions_job("owner", "repo", Some(not_a_job), Some(100), 200),
            None
        );
        let longer = "https://github.com/owner/repo/actions/runs/100/job/200/extra";
        assert_eq!(
            actions_job("owner", "repo", Some(longer), Some(100), 200),
            None
        );
        assert_eq!(
            actions_job("owner", "repo", Some("not a url"), Some(100), 200),
            None
        );
    }

    // -- order and summary -------------------------------------------------

    fn run(name: &str, category: CheckCategory, required: bool) -> CheckItem {
        CheckItem::CheckRun {
            id: 1,
            name: name.to_string(),
            workflow: None,
            event: None,
            status: "COMPLETED".to_string(),
            conclusion: None,
            category,
            started_at: None,
            completed_at: None,
            details_url: None,
            required,
            annotations_count: 0,
            actions: None,
        }
    }

    fn status(context: &str, category: CheckCategory) -> CheckItem {
        CheckItem::Status {
            context: context.to_string(),
            state: "SUCCESS".to_string(),
            category,
            description: None,
            target_url: None,
            created_at: None,
            required: false,
        }
    }

    #[test]
    fn sort_orders_by_category_then_required_then_name() {
        use CheckCategory::*;
        let mut items = vec![
            run("zeta", Skipped, false),
            run("beta", Success, false),
            run("Alpha", Success, false),
            run("gamma", Success, true),
            status("ci/status", Failing),
            run("cancel", Cancelled, false),
            run("neutral", Neutral, false),
            run("wait", Pending, false),
            run("alpha", Success, false),
        ];
        items.sort_by_cached_key(item_sort_key);
        let names: Vec<String> = items.iter().map(CheckItem::display_name).collect();
        assert_eq!(
            names,
            [
                "ci/status",
                "wait",
                "cancel",
                "gamma",
                "Alpha",
                "alpha",
                "beta",
                "neutral",
                "zeta"
            ]
        );
    }

    #[test]
    fn display_name_is_workflow_slash_name_only_for_an_actions_job() {
        let mut job = run("build", CheckCategory::Success, false);
        if let CheckItem::CheckRun { workflow, .. } = &mut job {
            *workflow = Some("CI".to_string());
        }
        assert_eq!(job.display_name(), "CI / build");
        assert_eq!(
            run("build", CheckCategory::Success, false).display_name(),
            "build"
        );
        assert_eq!(status("ctx", CheckCategory::Success).display_name(), "ctx");
    }

    #[test]
    fn summarize_counts_every_category() {
        use CheckCategory::*;
        let items = vec![
            run("a", Failing, false),
            run("b", Failing, false),
            run("c", Pending, false),
            run("d", Success, false),
            status("e", Success),
            run("f", Neutral, false),
            run("g", Skipped, false),
            run("h", Cancelled, false),
        ];
        assert_eq!(
            summarize(&items),
            ChecksSummary {
                failing: 2,
                pending: 1,
                success: 2,
                neutral: 1,
                skipped: 1,
                cancelled: 1,
            }
        );
        assert_eq!(summarize(&[]), ChecksSummary::default());
    }

    #[test]
    fn wire_shape_is_snake_case_and_tagged() {
        let value = serde_json::to_value(status("ctx", CheckCategory::Pending)).unwrap();
        assert_eq!(value["type"], "status");
        assert_eq!(value["category"], "pending");
        assert_eq!(value["context"], "ctx");
        let value = serde_json::to_value(run("n", CheckCategory::Failing, true)).unwrap();
        assert_eq!(value["type"], "check_run");
        assert_eq!(value["annotations_count"], 0);
        assert!(value["actions"].is_null());
    }

    // -- fake GraphQL server ----------------------------------------------

    /// Serves `responses` one per connection, in order (the client sends
    /// `Connection: close`-style one request per connection since each
    /// response closes it), and records each request's JSON body.
    async fn spawn_sequence_server(
        responses: Vec<serde_json::Value>,
    ) -> (String, Arc<Mutex<Vec<serde_json::Value>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = requests.clone();
        tokio::spawn(async move {
            for response in responses {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let (header_end, content_length) = loop {
                    let n = match stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..pos]).to_lowercase();
                        let len = head
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:"))
                            .and_then(|v| v.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        break (pos + 4, len);
                    }
                };
                while buf.len() < header_end + content_length {
                    let n = match stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&chunk[..n]);
                }
                if let Ok(body) = serde_json::from_slice(&buf[header_end..]) {
                    recorded.lock().unwrap().push(body);
                }
                let body = response.to_string();
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(body.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });
        (format!("http://{addr}"), requests)
    }

    fn sha() -> Sha {
        "0123456789abcdef0123456789abcdef01234567".parse().unwrap()
    }

    fn contexts_response(nodes: serde_json::Value, next: Option<&str>) -> serde_json::Value {
        json!({ "data": { "repository": { "object": { "statusCheckRollup": { "contexts": {
            "pageInfo": { "hasNextPage": next.is_some(), "endCursor": next },
            "nodes": nodes
        } } } } } })
    }

    fn check_run_node(
        node_id: &str,
        database_id: u64,
        name: &str,
        conclusion: Option<&str>,
        annotations: u32,
        details_url: &str,
        workflow_run_id: Option<u64>,
    ) -> serde_json::Value {
        json!({
            "__typename": "CheckRun",
            "id": node_id,
            "databaseId": database_id,
            "name": name,
            "status": if conclusion.is_some() { "COMPLETED" } else { "IN_PROGRESS" },
            "conclusion": conclusion,
            "startedAt": "2026-10-03T00:00:00Z",
            "completedAt": null,
            "detailsUrl": details_url,
            "isRequired": database_id == 1,
            "annotations": { "totalCount": annotations },
            "checkSuite": {
                "app": { "slug": "github-actions", "name": "GitHub Actions" },
                "workflowRun": workflow_run_id.map(|id| json!({
                    "databaseId": id, "runNumber": 3, "event": "pull_request",
                    "workflow": { "name": "CI" }
                })),
            }
        })
    }

    #[tokio::test]
    async fn checks_list_follows_pages_and_builds_items() {
        let page1 = contexts_response(
            json!([
                check_run_node(
                    "CR_1",
                    1,
                    "build",
                    Some("SUCCESS"),
                    0,
                    "https://github.com/o/r/actions/runs/50/job/1",
                    Some(50)
                ),
                {
                    "__typename": "StatusContext", "context": "ci/legacy", "state": "FAILURE",
                    "description": "broken", "targetUrl": "https://ci.example.com/1",
                    "createdAt": "2026-10-03T00:00:00Z", "isRequired": false
                },
                { "__typename": "SomethingElse" }
            ]),
            Some("CURSOR1"),
        );
        let page2 = contexts_response(
            json!([
                // Made through the API from inside the workflow: workflowRun
                // present but an external details URL, so not an Actions job.
                check_run_node(
                    "CR_2",
                    2,
                    "lint",
                    None,
                    2,
                    "https://lint.example.com/x",
                    Some(50)
                ),
            ]),
            None,
        );
        let (url, requests) = spawn_sequence_server(vec![page1, page2]).await;

        let info = pull_request_checks_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .expect("checks");

        assert_eq!(info.summary.failing, 1);
        assert_eq!(info.summary.pending, 1);
        assert_eq!(info.summary.success, 1);
        let names: Vec<String> = info.items.iter().map(CheckItem::display_name).collect();
        assert_eq!(names, ["ci/legacy", "lint", "CI / build"]);
        match &info.items[2] {
            CheckItem::CheckRun {
                id,
                actions,
                workflow,
                event,
                required,
                ..
            } => {
                assert_eq!(*id, 1);
                assert_eq!(
                    *actions,
                    Some(ActionsRef {
                        run_id: 50,
                        job_id: 1
                    })
                );
                assert_eq!(workflow.as_deref(), Some("CI"));
                assert_eq!(event.as_deref(), Some("pull_request"));
                assert!(*required);
            }
            other => panic!("unexpected {other:?}"),
        }
        match &info.items[1] {
            CheckItem::CheckRun {
                actions,
                workflow,
                annotations_count,
                ..
            } => {
                assert_eq!(*actions, None);
                assert_eq!(*workflow, None);
                assert_eq!(*annotations_count, 2);
            }
            other => panic!("unexpected {other:?}"),
        }

        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests[0]["variables"]["cursor"].is_null());
        assert_eq!(requests[1]["variables"]["cursor"], "CURSOR1");
        assert_eq!(requests[0]["variables"]["pr"], 7);
        assert_eq!(requests[0]["variables"]["sha"], sha().to_string());
        let query = requests[0]["query"].as_str().unwrap();
        assert!(!query.contains("steps"));
        assert!(!query.contains("rawDetails"));
    }

    #[tokio::test]
    async fn a_null_status_check_rollup_is_an_empty_list() {
        let response =
            json!({ "data": { "repository": { "object": { "statusCheckRollup": null } } } });
        let (url, _) = spawn_sequence_server(vec![response]).await;
        let info = pull_request_checks_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .expect("checks");
        assert!(info.items.is_empty());
        assert_eq!(info.summary, ChecksSummary::default());
    }

    #[tokio::test]
    async fn a_missing_commit_is_not_found_and_graphql_errors_are_bad_gateway() {
        let response = json!({ "data": { "repository": { "object": null } } });
        let (url, _) = spawn_sequence_server(vec![response]).await;
        let err = pull_request_checks_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .unwrap_err();
        assert!(matches!(err, Error::Github { status: 404, .. }), "{err:?}");

        let response = json!({ "data": null, "errors": [{ "message": "boom", "path": [] }] });
        let (url, _) = spawn_sequence_server(vec![response]).await;
        let err = pull_request_checks_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .unwrap_err();
        match err {
            Error::Github { status, message } => {
                assert_eq!(status, 502);
                assert_eq!(message, "boom");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    fn annotation_node(path: &str, line: u32, level: &str) -> serde_json::Value {
        json!({
            "path": path,
            "location": { "start": { "line": line, "column": 2 }, "end": { "line": line + 1, "column": null } },
            "annotationLevel": level,
            "message": format!("msg at {path}:{line}"),
            "title": "",
            "rawDetails": "details"
        })
    }

    #[tokio::test]
    async fn annotations_batch_the_check_runs_and_follow_pages() {
        let list = contexts_response(
            json!([
                check_run_node(
                    "CR_1",
                    1,
                    "build",
                    Some("FAILURE"),
                    3,
                    "https://x.test/1",
                    None
                ),
                check_run_node(
                    "CR_2",
                    2,
                    "clean",
                    Some("SUCCESS"),
                    0,
                    "https://x.test/2",
                    None
                ),
                check_run_node(
                    "CR_3",
                    3,
                    "lint",
                    Some("SUCCESS"),
                    1,
                    "https://x.test/3",
                    None
                ),
            ]),
            None,
        );
        let nodes = json!({ "data": { "nodes": [
            { "__typename": "CheckRun", "databaseId": 1, "name": "build", "annotations": {
                "pageInfo": { "hasNextPage": true, "endCursor": "A1" },
                "nodes": [annotation_node("a.rs", 10, "FAILURE"), annotation_node("b.rs", 20, "WARNING")]
            } },
            { "__typename": "CheckRun", "databaseId": 3, "name": "lint", "annotations": {
                "pageInfo": { "hasNextPage": false, "endCursor": null },
                "nodes": [annotation_node(".github", 5, "WEIRD")]
            } }
        ] } });
        let more = json!({ "data": { "node": {
            "__typename": "CheckRun", "databaseId": 1, "annotations": {
                "pageInfo": { "hasNextPage": false, "endCursor": null },
                "nodes": [annotation_node("c.rs", 30, "NOTICE")]
            } } } });
        let (url, requests) = spawn_sequence_server(vec![list, nodes, more]).await;

        let info = pull_request_check_annotations_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .expect("annotations");

        assert!(!info.truncated);
        assert_eq!(info.head_sha, sha());
        let got: Vec<(u64, &str, &str, u32, AnnotationLevel)> = info
            .annotations
            .iter()
            .map(|a| {
                (
                    a.check_run_id,
                    a.check_name.as_str(),
                    a.path.as_str(),
                    a.start_line,
                    a.level,
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                (1, "build", "a.rs", 10, AnnotationLevel::Failure),
                (1, "build", "b.rs", 20, AnnotationLevel::Warning),
                (1, "build", "c.rs", 30, AnnotationLevel::Notice),
                (3, "lint", ".github", 5, AnnotationLevel::Notice),
            ]
        );
        let first = &info.annotations[0];
        assert_eq!(first.end_line, 11);
        assert_eq!(first.start_column, Some(2));
        assert_eq!(first.end_column, None);
        assert_eq!(first.title, None);
        assert_eq!(first.raw_details.as_deref(), Some("details"));

        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 3);
        // Only check runs with annotations are asked for, failing first.
        assert_eq!(requests[1]["variables"]["ids"], json!(["CR_1", "CR_3"]));
        assert_eq!(requests[2]["variables"]["id"], "CR_1");
        assert_eq!(requests[2]["variables"]["cursor"], "A1");
    }

    #[tokio::test]
    async fn annotations_stop_at_the_limit_and_say_so() {
        let list = contexts_response(
            json!([check_run_node(
                "CR_1",
                1,
                "build",
                Some("FAILURE"),
                1500,
                "https://x.test/1",
                None
            )]),
            None,
        );
        let page = |n: u32, next: Option<&str>| {
            let nodes: Vec<_> = (0..n)
                .map(|i| annotation_node("a.rs", i + 1, "FAILURE"))
                .collect();
            json!({ "data": { "nodes": [ { "__typename": "CheckRun", "databaseId": 1, "name": "build",
                "annotations": { "pageInfo": { "hasNextPage": next.is_some(), "endCursor": next }, "nodes": nodes } } ] } })
        };
        let more = |n: u32, next: Option<&str>| {
            let nodes: Vec<_> = (0..n)
                .map(|i| annotation_node("a.rs", i + 1, "FAILURE"))
                .collect();
            json!({ "data": { "node": { "__typename": "CheckRun", "databaseId": 1,
                "annotations": { "pageInfo": { "hasNextPage": next.is_some(), "endCursor": next }, "nodes": nodes } } } })
        };
        // 100 per page; the 11th page would be needed past 1000, and it
        // still has a next page, so the result is cut off.
        let mut responses = vec![list, page(100, Some("C1"))];
        for i in 1..10 {
            responses.push(more(100, Some(&format!("C{}", i + 1))));
        }
        let (url, requests) = spawn_sequence_server(responses).await;

        let info = pull_request_check_annotations_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .expect("annotations");

        assert_eq!(info.annotations.len(), MAX_ANNOTATIONS);
        assert!(info.truncated);
        // list + first page + 9 continuations; no request past the limit.
        assert_eq!(requests.lock().unwrap().len(), 11);
    }

    #[tokio::test]
    async fn a_null_repository_with_errors_is_not_found_with_the_github_message() {
        let response = json!({
            "data": { "repository": null },
            "errors": [{ "type": "NOT_FOUND", "path": ["repository"],
                "message": "Could not resolve to a Repository with the name 'o/r'." }]
        });
        let (url, _) = spawn_sequence_server(vec![response]).await;
        let err = pull_request_checks_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .unwrap_err();
        match err {
            Error::Github { status, message } => {
                assert_eq!(status, 404);
                assert!(message.starts_with("Could not resolve"), "{message}");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn the_list_stops_on_a_missing_or_repeated_cursor() {
        let node = |id: &str, n: u64| {
            check_run_node(id, n, "x", Some("SUCCESS"), 0, "https://x.test", None)
        };
        // hasNextPage with no endCursor: stop after one request.
        let mut page = contexts_response(json!([node("CR_1", 1)]), Some("X"));
        page["data"]["repository"]["object"]["statusCheckRollup"]["contexts"]["pageInfo"]["endCursor"] =
            serde_json::Value::Null;
        let (url, requests) = spawn_sequence_server(vec![page]).await;
        let info = pull_request_checks_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .expect("checks");
        assert_eq!(info.items.len(), 1);
        assert_eq!(requests.lock().unwrap().len(), 1);

        // The same cursor handed back: stop after the second request.
        let first = contexts_response(json!([node("CR_1", 1)]), Some("SAME"));
        let second = contexts_response(json!([node("CR_2", 2)]), Some("SAME"));
        let third = contexts_response(json!([node("CR_3", 3)]), Some("SAME"));
        let (url, requests) = spawn_sequence_server(vec![first, second, third]).await;
        let info = pull_request_checks_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .expect("checks");
        assert_eq!(info.items.len(), 2);
        assert_eq!(requests.lock().unwrap().len(), 2);
    }

    fn nodes_page(database_ids: &[u64], per_run: u32) -> serde_json::Value {
        let nodes: Vec<_> = database_ids
            .iter()
            .map(|id| {
                let ann: Vec<_> = (0..per_run)
                    .map(|i| annotation_node("a.rs", i + 1, "FAILURE"))
                    .collect();
                json!({ "__typename": "CheckRun", "databaseId": id, "name": "x", "annotations": {
                    "pageInfo": { "hasNextPage": false, "endCursor": null }, "nodes": ann } })
            })
            .collect();
        json!({ "data": { "nodes": nodes } })
    }

    fn many_runs(count: u64, annotations: u32) -> serde_json::Value {
        let nodes: Vec<_> = (1..=count)
            .map(|i| {
                check_run_node(
                    &format!("CR_{i}"),
                    i,
                    &format!("job{i:03}"),
                    Some("FAILURE"),
                    annotations,
                    "https://x.test",
                    None,
                )
            })
            .collect();
        contexts_response(json!(nodes), None)
    }

    #[tokio::test]
    async fn more_than_a_hundred_annotated_check_runs_are_asked_for_100_at_a_time() {
        let ids_a: Vec<u64> = (1..=100).collect();
        let (url, requests) = spawn_sequence_server(vec![
            many_runs(101, 1),
            nodes_page(&ids_a, 1),
            nodes_page(&[101], 1),
        ])
        .await;
        let info = pull_request_check_annotations_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .expect("annotations");
        assert_eq!(info.annotations.len(), 101);
        assert!(!info.truncated);
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 3);
        assert_eq!(
            requests[1]["variables"]["ids"].as_array().unwrap().len(),
            100
        );
        assert_eq!(requests[2]["variables"]["ids"], json!(["CR_101"]));
    }

    #[tokio::test]
    async fn the_limit_reached_at_a_batch_boundary_is_truncated_without_another_request() {
        let ids_a: Vec<u64> = (1..=100).collect();
        // 100 check runs x 10 annotations = exactly the limit; a second
        // batch is still waiting.
        let (url, requests) =
            spawn_sequence_server(vec![many_runs(101, 10), nodes_page(&ids_a, 10)]).await;
        let info = pull_request_check_annotations_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .expect("annotations");
        assert_eq!(info.annotations.len(), MAX_ANNOTATIONS);
        assert!(info.truncated);
        assert_eq!(requests.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_null_node_with_not_found_is_skipped_and_a_missing_cursor_stops_paging() {
        let list = contexts_response(
            json!([
                check_run_node("CR_1", 1, "a", Some("FAILURE"), 2, "https://x.test", None),
                check_run_node("CR_2", 2, "b", Some("FAILURE"), 1, "https://x.test", None),
            ]),
            None,
        );
        let nodes = json!({
            "data": { "nodes": [
                { "__typename": "CheckRun", "databaseId": 1, "name": "a", "annotations": {
                    "pageInfo": { "hasNextPage": true, "endCursor": null },
                    "nodes": [annotation_node("a.rs", 1, "FAILURE")] } },
                null
            ] },
            "errors": [{ "type": "NOT_FOUND", "path": ["nodes", 1], "message": "gone" }]
        });
        let (url, requests) = spawn_sequence_server(vec![list, nodes]).await;
        let info = pull_request_check_annotations_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .expect("annotations");
        assert_eq!(info.annotations.len(), 1);
        // Annotations are known to be missing (no cursor to continue from).
        assert!(info.truncated);
        // No continuation request without a cursor.
        assert_eq!(requests.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_field_error_in_a_list_with_data_is_bad_gateway_not_an_empty_list() {
        // statusCheckRollup nulled by a field error: not "no CI".
        let response = json!({
            "data": { "repository": { "object": { "statusCheckRollup": null } } },
            "errors": [{ "type": "INTERNAL", "path": ["repository", "object", "statusCheckRollup"], "message": "rollup failed" }]
        });
        let (url, _) = spawn_sequence_server(vec![response]).await;
        let err = pull_request_checks_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .unwrap_err();
        assert!(
            matches!(&err, Error::Github { status: 502, message } if message == "rollup failed"),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn the_list_stops_after_the_page_limit() {
        let responses: Vec<_> = (0..MAX_LIST_PAGES + 5)
            .map(|i| {
                let node = check_run_node(
                    &format!("CR_{i}"),
                    i as u64 + 1,
                    "x",
                    Some("SUCCESS"),
                    0,
                    "https://x.test",
                    None,
                );
                contexts_response(json!([node]), Some(&format!("C{i}")))
            })
            .collect();
        let (url, requests) = spawn_sequence_server(responses).await;
        let info = pull_request_checks_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .expect("checks");
        assert_eq!(info.items.len(), MAX_LIST_PAGES);
        assert_eq!(requests.lock().unwrap().len(), MAX_LIST_PAGES);
    }

    #[tokio::test]
    async fn not_found_prefers_the_error_for_its_own_path() {
        let response = json!({
            "data": { "repository": { "object": null } },
            "errors": [
                { "path": ["other"], "message": "unrelated" },
                { "path": ["repository", "object"], "message": "no such commit" }
            ]
        });
        let (url, _) = spawn_sequence_server(vec![response]).await;
        let err = pull_request_checks_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .unwrap_err();
        assert!(
            matches!(&err, Error::Github { status: 404, message } if message == "no such commit"),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn annotations_with_an_error_other_than_a_null_node_are_bad_gateway() {
        let list = contexts_response(
            json!([check_run_node(
                "CR_1",
                1,
                "a",
                Some("FAILURE"),
                1,
                "https://x.test",
                None
            )]),
            None,
        );
        // A field error on a node that is still there, and an error whose
        // path is not ["nodes", n] at all.
        for path in [
            json!(["nodes", 0, "annotations"]),
            json!(["viewer"]),
            json!(["nodes", 5]),
        ] {
            let nodes = json!({
                "data": { "nodes": [
                    { "__typename": "CheckRun", "databaseId": 1, "name": "a", "annotations": {
                        "pageInfo": { "hasNextPage": false, "endCursor": null },
                        "nodes": [annotation_node("a.rs", 1, "FAILURE")] } }
                ] },
                "errors": [{ "path": path, "message": "bad" }]
            });
            let (url, _) = spawn_sequence_server(vec![list.clone(), nodes]).await;
            let err = pull_request_check_annotations_at(&url, "tok", "o", "r", 7, &sha())
                .await
                .unwrap_err();
            assert!(
                matches!(err, Error::Github { status: 502, .. }),
                "{path}: {err:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_continuation_with_errors_is_bad_gateway() {
        let list = contexts_response(
            json!([check_run_node(
                "CR_1",
                1,
                "a",
                Some("FAILURE"),
                2,
                "https://x.test",
                None
            )]),
            None,
        );
        let nodes = json!({ "data": { "nodes": [
            { "__typename": "CheckRun", "databaseId": 1, "name": "a", "annotations": {
                "pageInfo": { "hasNextPage": true, "endCursor": "A1" },
                "nodes": [annotation_node("a.rs", 1, "FAILURE")] } }
        ] } });
        let more = json!({
            "data": { "node": null },
            "errors": [{ "type": "NOT_FOUND", "path": ["node"], "message": "gone" }]
        });
        let (url, _) = spawn_sequence_server(vec![list, nodes, more]).await;
        let err = pull_request_check_annotations_at(&url, "tok", "o", "r", 7, &sha())
            .await
            .unwrap_err();
        assert!(matches!(err, Error::Github { status: 502, .. }), "{err:?}");
    }

    // -- detail and log: fake HTTP server --------------------------------

    /// One canned HTTP reply.
    #[derive(Clone)]
    struct Reply {
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    fn reply(status: u16, body: impl Into<Vec<u8>>) -> Reply {
        Reply {
            status,
            headers: Vec::new(),
            body: body.into(),
        }
    }

    fn json_reply(value: serde_json::Value) -> Reply {
        reply(200, value.to_string())
    }

    fn redirect(location: &str) -> Reply {
        Reply {
            status: 302,
            headers: vec![("Location".to_string(), location.to_string())],
            body: Vec::new(),
        }
    }

    /// A request the fake server saw.
    #[derive(Debug, Clone)]
    struct Seen {
        method: String,
        path: String,
        headers: HashMap<String, String>,
        body: serde_json::Value,
    }

    async fn bind() -> (tokio::net::TcpListener, String) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let url = format!("http://{}", listener.local_addr().expect("addr"));
        (listener, url)
    }

    /// Serves `routes` (exact path to replies) on `listener`, one request per
    /// connection, until the test ends. A path with several replies gives
    /// them in order, the last one repeating; an unknown path is a 404.
    fn serve(
        listener: tokio::net::TcpListener,
        routes: Vec<(&'static str, Vec<Reply>)>,
    ) -> Arc<Mutex<Vec<Seen>>> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let seen = Arc::new(Mutex::new(Vec::new()));
        let recorded = seen.clone();
        let routes: Arc<Mutex<HashMap<&'static str, std::collections::VecDeque<Reply>>>> = Arc::new(
            Mutex::new(routes.into_iter().map(|(p, r)| (p, r.into())).collect()),
        );
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let recorded = recorded.clone();
                let routes = routes.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let (header_end, content_length) = loop {
                        let n = match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => n,
                        };
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&buf[..pos]).to_lowercase();
                            let len = head
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:"))
                                .and_then(|v| v.trim().parse::<usize>().ok())
                                .unwrap_or(0);
                            break (pos + 4, len);
                        }
                    };
                    while buf.len() < header_end + content_length {
                        let n = match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => n,
                        };
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                    let mut lines = head.lines();
                    let mut first = lines.next().unwrap_or_default().split(' ');
                    let method = first.next().unwrap_or_default().to_string();
                    let full_path = first.next().unwrap_or_default().to_string();
                    let path = full_path.split('?').next().unwrap_or_default().to_string();
                    let headers = lines
                        .filter_map(|l| l.split_once(':'))
                        .map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_string()))
                        .collect();
                    recorded.lock().unwrap().push(Seen {
                        method,
                        path: path.clone(),
                        headers,
                        body: serde_json::from_slice(&buf[header_end..]).unwrap_or_default(),
                    });
                    let reply = {
                        let mut routes = routes.lock().unwrap();
                        match routes.get_mut(path.as_str()) {
                            Some(queue) if queue.len() > 1 => queue.pop_front(),
                            Some(queue) => queue.front().cloned(),
                            None => None,
                        }
                    }
                    .unwrap_or_else(|| reply(404, "no route"));
                    let mut out = format!(
                        "HTTP/1.1 {} X\r\nContent-Length: {}\r\nConnection: close\r\n",
                        reply.status,
                        reply.body.len()
                    );
                    for (k, v) in &reply.headers {
                        out.push_str(&format!("{k}: {v}\r\n"));
                    }
                    out.push_str("\r\n");
                    let _ = stream.write_all(out.as_bytes()).await;
                    let _ = stream.write_all(&reply.body).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        seen
    }

    fn paths(seen: &Arc<Mutex<Vec<Seen>>>) -> Vec<String> {
        seen.lock()
            .unwrap()
            .iter()
            .map(|s| s.path.clone())
            .collect()
    }

    // -- detail ----------------------------------------------------------

    const DETAIL_JOB_URL: &str = "https://github.com/o/r/actions/runs/100/job/5";

    fn step_node(number: u32, status: &str, conclusion: Option<&str>) -> serde_json::Value {
        json!({ "number": number, "name": format!("step {number}"), "status": status,
            "conclusion": conclusion, "startedAt": "2026-10-02T19:06:31Z",
            "completedAt": null })
    }

    fn detail_response(
        details_url: &str,
        steps: (Vec<serde_json::Value>, Option<&str>),
        annotations: (Vec<serde_json::Value>, Option<&str>),
        output: (&str, &str, &str),
    ) -> serde_json::Value {
        let page = |(nodes, next): (Vec<serde_json::Value>, Option<&str>)| {
            json!({ "pageInfo": { "hasNextPage": next.is_some(), "endCursor": next },
                "nodes": nodes })
        };
        json!({ "data": { "node": {
            "__typename": "CheckRun", "databaseId": 5, "name": "build",
            "detailsUrl": details_url, "title": output.0, "summary": output.1, "text": output.2,
            "checkSuite": { "workflowRun": { "databaseId": 100, "runAttempt": 2,
                "workflow": { "name": "CI" } } },
            "steps": page(steps), "annotations": page(annotations)
        } } })
    }

    #[tokio::test]
    async fn the_detail_of_an_actions_job_follows_both_connections() {
        let (listener, url) = bind().await;
        let first = detail_response(
            DETAIL_JOB_URL,
            (
                vec![
                    step_node(1, "COMPLETED", Some("SUCCESS")),
                    step_node(2, "COMPLETED", Some("FAILURE")),
                ],
                Some("S1"),
            ),
            (vec![annotation_node("a.rs", 3, "FAILURE")], Some("A1")),
            ("", "", ""),
        );
        // The second page carries no check run fields, only what was asked.
        let second = json!({ "data": { "node": {
            "steps": { "pageInfo": { "hasNextPage": false, "endCursor": null },
                "nodes": [step_node(3, "IN_PROGRESS", None)] },
            "annotations": { "pageInfo": { "hasNextPage": false, "endCursor": null },
                "nodes": [annotation_node("b.rs", 4, "WARNING")] }
        } } });
        let seen = serve(
            listener,
            vec![
                (
                    "/repos/o/r/check-runs/5",
                    vec![json_reply(json!({ "node_id": "CR_5" }))],
                ),
                ("/graphql", vec![json_reply(first), json_reply(second)]),
            ],
        );
        let detail = check_run_detail_at(&url, &format!("{url}/graphql"), "tok", "o", "r", 5)
            .await
            .expect("detail");
        assert_eq!(detail.attempt, Some(2));
        assert_eq!(detail.steps.len(), 3);
        assert_eq!(detail.steps[0].category, CheckCategory::Success);
        assert_eq!(detail.steps[1].category, CheckCategory::Failing);
        assert_eq!(detail.steps[2].category, CheckCategory::Pending);
        assert_eq!(detail.steps[2].conclusion, None);
        assert_eq!(
            detail.steps[0].started_at.as_deref(),
            Some("2026-10-02T19:06:31Z")
        );
        assert_eq!(detail.annotations.len(), 2);
        assert!(detail.annotations.iter().all(|a| a.check_run_id == 5));
        assert!(
            detail
                .annotations
                .iter()
                .all(|a| a.check_name == "CI / build")
        );
        assert!(!detail.annotations_truncated);
        assert_eq!(detail.output, None, "empty strings are no output");

        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].method, "GET");
        assert_eq!(seen[0].headers["authorization"], "Bearer tok");
        let graphql: Vec<&Seen> = seen.iter().filter(|s| s.path == "/graphql").collect();
        assert_eq!(graphql.len(), 2);
        assert_eq!(graphql[0].body["variables"]["id"], "CR_5");
        assert_eq!(graphql[0].body["variables"]["stepsCursor"], json!(null));
        assert_eq!(graphql[1].body["variables"]["stepsCursor"], "S1");
        assert_eq!(graphql[1].body["variables"]["cursor"], "A1");
    }

    #[tokio::test]
    async fn a_continuation_asks_only_for_the_connection_that_has_more() {
        let (listener, url) = bind().await;
        let first = detail_response(
            DETAIL_JOB_URL,
            (vec![step_node(1, "COMPLETED", Some("SUCCESS"))], None),
            (vec![annotation_node("a.rs", 3, "FAILURE")], Some("A1")),
            ("T", "", "text"),
        );
        let second = json!({ "data": { "node": {
            "annotations": { "pageInfo": { "hasNextPage": false, "endCursor": null },
                "nodes": [annotation_node("b.rs", 4, "NOTICE")] }
        } } });
        let seen = serve(
            listener,
            vec![
                (
                    "/repos/o/r/check-runs/5",
                    vec![json_reply(json!({ "node_id": "CR_5" }))],
                ),
                ("/graphql", vec![json_reply(first), json_reply(second)]),
            ],
        );
        let detail = check_run_detail_at(&url, &format!("{url}/graphql"), "tok", "o", "r", 5)
            .await
            .expect("detail");
        assert_eq!(detail.steps.len(), 1);
        assert_eq!(detail.annotations.len(), 2);
        assert_eq!(
            detail.output,
            Some(CheckOutput {
                title: Some("T".to_string()),
                summary: None,
                text: Some("text".to_string()),
            })
        );
        let seen = seen.lock().unwrap();
        let graphql: Vec<&Seen> = seen.iter().filter(|s| s.path == "/graphql").collect();
        assert_eq!(graphql.len(), 2);
        let query = graphql[1].body["query"].as_str().unwrap();
        assert!(
            query.contains("annotations(") && !query.contains("steps("),
            "{query}"
        );
        assert!(!query.contains("databaseId"), "{query}");
        let vars = graphql[1].body["variables"].as_object().unwrap();
        assert!(vars.contains_key("cursor") && !vars.contains_key("stepsCursor"));
    }

    #[tokio::test]
    async fn a_check_run_that_is_not_an_actions_job_has_no_steps_attempt_or_workflow_name() {
        let (listener, url) = bind().await;
        // Same suite (it has a workflow run) but an external details URL.
        let response = detail_response(
            "https://ci.example/build/5",
            (vec![step_node(1, "COMPLETED", Some("SUCCESS"))], None),
            (vec![annotation_node("a.rs", 3, "FAILURE")], None),
            ("", "sum", ""),
        );
        serve(
            listener,
            vec![
                (
                    "/repos/o/r/check-runs/5",
                    vec![json_reply(json!({ "node_id": "CR_5" }))],
                ),
                ("/graphql", vec![json_reply(response)]),
            ],
        );
        let detail = check_run_detail_at(&url, &format!("{url}/graphql"), "tok", "o", "r", 5)
            .await
            .expect("detail");
        assert_eq!(detail.attempt, None);
        assert!(detail.steps.is_empty());
        assert_eq!(detail.annotations[0].check_name, "build");
        assert_eq!(
            detail.output.and_then(|o| o.summary).as_deref(),
            Some("sum")
        );
    }

    #[tokio::test]
    async fn detail_annotations_stop_at_the_limit_and_say_so() {
        let (listener, url) = bind().await;
        let page = |n: usize| {
            let nodes: Vec<serde_json::Value> = (0..100)
                .map(|i| annotation_node("a.rs", (n * 100 + i + 1) as u32, "NOTICE"))
                .collect();
            json!({ "data": { "node": {
                "databaseId": 5, "name": "build", "detailsUrl": "https://ci.example/5",
                "steps": { "pageInfo": { "hasNextPage": false, "endCursor": null }, "nodes": [] },
                "annotations": { "pageInfo": { "hasNextPage": true, "endCursor": format!("A{n}") },
                    "nodes": nodes }
            } } })
        };
        let mut graphql: Vec<Reply> = (0..12).map(|n| json_reply(page(n))).collect();
        // Continuations carry no steps; the same shape is fine for the fake.
        graphql.truncate(12);
        let seen = serve(
            listener,
            vec![
                (
                    "/repos/o/r/check-runs/5",
                    vec![json_reply(json!({ "node_id": "CR_5" }))],
                ),
                ("/graphql", graphql),
            ],
        );
        let detail = check_run_detail_at(&url, &format!("{url}/graphql"), "tok", "o", "r", 5)
            .await
            .expect("detail");
        assert_eq!(detail.annotations.len(), MAX_ANNOTATIONS);
        assert!(detail.annotations_truncated);
        assert_eq!(paths(&seen).iter().filter(|p| *p == "/graphql").count(), 10);
    }

    #[tokio::test]
    async fn a_repeated_cursor_stops_the_annotations_as_truncated() {
        let (listener, url) = bind().await;
        let page = json!({ "data": { "node": {
            "databaseId": 5, "name": "build", "detailsUrl": "https://ci.example/5",
            "steps": { "pageInfo": { "hasNextPage": false, "endCursor": null }, "nodes": [] },
            "annotations": { "pageInfo": { "hasNextPage": true, "endCursor": "SAME" },
                "nodes": [annotation_node("a.rs", 1, "NOTICE")] }
        } } });
        let seen = serve(
            listener,
            vec![
                (
                    "/repos/o/r/check-runs/5",
                    vec![json_reply(json!({ "node_id": "CR_5" }))],
                ),
                ("/graphql", vec![json_reply(page)]),
            ],
        );
        let detail = check_run_detail_at(&url, &format!("{url}/graphql"), "tok", "o", "r", 5)
            .await
            .expect("detail");
        assert!(detail.annotations_truncated);
        assert_eq!(detail.annotations.len(), 2);
        assert_eq!(paths(&seen).iter().filter(|p| *p == "/graphql").count(), 2);
    }

    #[tokio::test]
    async fn the_step_paging_has_a_limit() {
        let (listener, url) = bind().await;
        let page = |n: usize| {
            json!({ "data": { "node": {
                "databaseId": 5, "name": "build", "detailsUrl": DETAIL_JOB_URL,
                "checkSuite": { "workflowRun": { "databaseId": 100, "runAttempt": 1,
                    "workflow": { "name": "CI" } } },
                "steps": { "pageInfo": { "hasNextPage": true, "endCursor": format!("S{n}") },
                    "nodes": [step_node(n as u32, "COMPLETED", Some("SUCCESS"))] },
                "annotations": { "pageInfo": { "hasNextPage": false, "endCursor": null },
                    "nodes": [] }
            } } })
        };
        let graphql: Vec<Reply> = (0..30).map(|n| json_reply(page(n))).collect();
        let seen = serve(
            listener,
            vec![
                (
                    "/repos/o/r/check-runs/5",
                    vec![json_reply(json!({ "node_id": "CR_5" }))],
                ),
                ("/graphql", graphql),
            ],
        );
        let detail = check_run_detail_at(&url, &format!("{url}/graphql"), "tok", "o", "r", 5)
            .await
            .expect("detail");
        assert_eq!(detail.steps.len(), MAX_STEP_PAGES);
        assert_eq!(
            paths(&seen).iter().filter(|p| *p == "/graphql").count(),
            MAX_STEP_PAGES
        );
    }

    #[tokio::test]
    async fn a_null_node_is_not_found_with_the_github_message() {
        let (listener, url) = bind().await;
        let missing = json!({ "data": { "node": null },
            "errors": [{ "type": "NOT_FOUND", "path": ["node"], "message": "Could not resolve to a node" }] });
        serve(
            listener,
            vec![
                (
                    "/repos/o/r/check-runs/5",
                    vec![json_reply(json!({ "node_id": "CR_5" }))],
                ),
                ("/graphql", vec![json_reply(missing)]),
            ],
        );
        let err = check_run_detail_at(&url, &format!("{url}/graphql"), "tok", "o", "r", 5)
            .await
            .unwrap_err();
        match err {
            Error::Github { status, message } => {
                assert_eq!(status, 404);
                assert!(message.starts_with("Could not resolve"), "{message}");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn other_graphql_errors_are_bad_gateway() {
        // Each case on its own server.
        for (response, message) in [
            (
                json!({ "errors": [{ "message": "rate limited" }] }),
                "rate limited",
            ),
            (
                {
                    let mut r = detail_response(
                        DETAIL_JOB_URL,
                        (vec![], None),
                        (vec![], None),
                        ("", "", ""),
                    );
                    r["errors"] = json!([{ "message": "boom", "path": ["node", "steps"] }]);
                    r
                },
                "boom",
            ),
        ] {
            let (l, u) = bind().await;
            serve(
                l,
                vec![
                    (
                        "/repos/o/r/check-runs/5",
                        vec![json_reply(json!({ "node_id": "CR_5" }))],
                    ),
                    ("/graphql", vec![json_reply(response)]),
                ],
            );
            let err = check_run_detail_at(&u, &format!("{u}/graphql"), "tok", "o", "r", 5)
                .await
                .unwrap_err();
            match err {
                Error::Github { status, message: m } => {
                    assert_eq!(status, 502);
                    assert_eq!(m, message);
                }
                other => panic!("unexpected {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn a_rest_404_is_returned_as_it_is_without_asking_graphql() {
        let (listener, url) = bind().await;
        let seen = serve(
            listener,
            vec![(
                "/repos/o/r/check-runs/5",
                vec![reply(404, r#"{"message":"Not Found"}"#)],
            )],
        );
        let err = check_run_detail_at(&url, &format!("{url}/graphql"), "tok", "o", "r", 5)
            .await
            .unwrap_err();
        match err {
            Error::Github { status, message } => {
                assert_eq!(status, 404);
                assert!(message.contains("Not Found"), "{message}");
            }
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(paths(&seen), vec!["/repos/o/r/check-runs/5"]);
    }

    // -- job log: fetching -------------------------------------------------

    fn job_reply(status: &str) -> Reply {
        json_reply(
            json!({ "status": status, "conclusion": "success", "runner_name": "GitHub Actions 1" }),
        )
    }

    #[tokio::test]
    async fn a_job_that_never_ran_has_no_log_and_logs_is_not_asked() {
        for body in [
            json!({ "status": "completed", "conclusion": "skipped", "runner_name": null, "steps": [] }),
            json!({ "status": "completed", "conclusion": "skipped", "runner_name": "x" }),
            json!({ "status": "completed", "conclusion": "cancelled", "runner_name": null }),
        ] {
            let (listener, url) = bind().await;
            let seen = serve(
                listener,
                vec![
                    ("/repos/o/r/actions/jobs/9", vec![json_reply(body)]),
                    ("/repos/o/r/actions/jobs/9/logs", vec![reply(404, "x")]),
                ],
            );
            let log = job_log_at(&url, "tok", "o", "r", 9, MAX_LOG_BYTES)
                .await
                .expect("log");
            assert_eq!(
                log,
                JobLog {
                    available: false,
                    never_ran: true,
                    truncated: false,
                    lines: Vec::new()
                }
            );
            assert_eq!(paths(&seen), vec!["/repos/o/r/actions/jobs/9"]);
        }
    }

    #[tokio::test]
    async fn an_unfinished_job_has_no_log_and_logs_is_not_asked() {
        let (listener, url) = bind().await;
        let seen = serve(
            listener,
            vec![
                ("/repos/o/r/actions/jobs/9", vec![job_reply("in_progress")]),
                ("/repos/o/r/actions/jobs/9/logs", vec![reply(200, "x")]),
            ],
        );
        let log = job_log_at(&url, "tok", "o", "r", 9, MAX_LOG_BYTES)
            .await
            .expect("log");
        assert_eq!(
            log,
            JobLog {
                available: false,
                never_ran: false,
                truncated: false,
                lines: Vec::new()
            }
        );
        assert_eq!(paths(&seen), vec!["/repos/o/r/actions/jobs/9"]);
    }

    #[tokio::test]
    async fn a_redirect_is_followed_by_hand_without_the_token() {
        let (listener, url) = bind().await;
        let location = format!("{url}/blob/log?sig=SECRET");
        let seen = serve(
            listener,
            vec![
                ("/repos/o/r/actions/jobs/9", vec![job_reply("completed")]),
                ("/repos/o/r/actions/jobs/9/logs", vec![redirect(&location)]),
                (
                    "/blob/log",
                    vec![reply(
                        200,
                        "\u{feff}2026-10-02T19:06:31.6255133Z ##[group]Run x\r\n2026-10-02T19:06:32Z hi\n",
                    )],
                ),
            ],
        );
        let log = job_log_at(&url, "tok", "o", "r", 9, MAX_LOG_BYTES)
            .await
            .expect("log");
        assert!(log.available && !log.truncated);
        assert_eq!(log.lines.len(), 2);
        assert_eq!(log.lines[0].kind, LogLineKind::GroupStart);
        assert_eq!(log.lines[1].segments[0].text, "hi");
        let seen = seen.lock().unwrap();
        let logs = seen.iter().find(|s| s.path.ends_with("/logs")).unwrap();
        assert_eq!(logs.headers["authorization"], "Bearer tok");
        let blob = seen.iter().find(|s| s.path == "/blob/log").unwrap();
        assert!(
            !blob.headers.contains_key("authorization"),
            "{:?}",
            blob.headers
        );
    }

    #[tokio::test]
    async fn a_direct_2xx_is_the_log() {
        let (listener, url) = bind().await;
        serve(
            listener,
            vec![
                ("/repos/o/r/actions/jobs/9", vec![job_reply("completed")]),
                ("/repos/o/r/actions/jobs/9/logs", vec![reply(200, "a\nb\n")]),
            ],
        );
        let log = job_log_at(&url, "tok", "o", "r", 9, MAX_LOG_BYTES)
            .await
            .expect("log");
        assert_eq!(log.lines.len(), 2);
    }

    #[tokio::test]
    async fn a_log_over_the_limit_keeps_its_tail_from_a_line_start() {
        let (listener, url) = bind().await;
        let body: String = (0..50).map(|i| format!("line-{i:02}\n")).collect();
        serve(
            listener,
            vec![
                ("/repos/o/r/actions/jobs/9", vec![job_reply("completed")]),
                (
                    "/repos/o/r/actions/jobs/9/logs",
                    vec![reply(200, body.clone())],
                ),
            ],
        );
        let log = job_log_at(&url, "tok", "o", "r", 9, 100)
            .await
            .expect("log");
        assert!(log.truncated);
        assert!(
            log.lines.len() <= 12 && log.lines.len() >= 11,
            "{}",
            log.lines.len()
        );
        for line in &log.lines {
            let text = &line.segments[0].text;
            assert!(text.starts_with("line-") && text.len() == 7, "{text}");
        }
        assert_eq!(log.lines.last().unwrap().segments[0].text, "line-49");
    }

    #[tokio::test]
    async fn a_log_exactly_at_the_limit_is_not_truncated() {
        let (listener, url) = bind().await;
        serve(
            listener,
            vec![
                ("/repos/o/r/actions/jobs/9", vec![job_reply("completed")]),
                (
                    "/repos/o/r/actions/jobs/9/logs",
                    vec![reply(200, "abc\ndef\n")],
                ),
            ],
        );
        let log = job_log_at(&url, "tok", "o", "r", 9, 8).await.expect("log");
        assert!(!log.truncated);
        assert_eq!(log.lines.len(), 2);
    }

    #[tokio::test]
    async fn a_blob_error_does_not_mention_the_url() {
        let (listener, url) = bind().await;
        let location = format!("{url}/blob/log?sig=SECRET");
        serve(
            listener,
            vec![
                ("/repos/o/r/actions/jobs/9", vec![job_reply("completed")]),
                ("/repos/o/r/actions/jobs/9/logs", vec![redirect(&location)]),
                ("/blob/log", vec![reply(403, "denied")]),
            ],
        );
        let err = job_log_at(&url, "tok", "o", "r", 9, MAX_LOG_BYTES)
            .await
            .unwrap_err();
        let text = err.to_string();
        assert!(matches!(err, Error::Github { status: 502, .. }), "{text}");
        assert!(text.contains("HTTP 403"), "{text}");
        for leaked in ["SECRET", "/blob", "127.0.0.1"] {
            assert!(!text.contains(leaked), "{text}");
        }
    }

    fn now_secs() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
    }

    fn too_many(retry_after: &str) -> Reply {
        Reply {
            status: 429,
            headers: vec![("Retry-After".to_string(), retry_after.to_string())],
            body: b"{}".to_vec(),
        }
    }

    #[tokio::test]
    async fn a_rate_limited_checks_rest_call_pauses_the_base() {
        let (listener, url) = bind().await;
        serve(
            listener,
            vec![("/repos/o/r/actions/jobs/9", vec![too_many("90")])],
        );
        let before = now_secs();
        job_log_at(&url, "tok", "o", "r", 9, MAX_LOG_BYTES)
            .await
            .unwrap_err();
        let after = now_secs();
        let until = crate::github::rest_paused_until(&url, before).expect("paused");
        assert!((before + 90..=after + 90).contains(&until), "{until}");
    }

    #[tokio::test]
    async fn a_rate_limited_blob_does_not_pause_the_api_base() {
        let (listener, url) = bind().await;
        let location = format!("{url}/blob/log?sig=S");
        serve(
            listener,
            vec![
                ("/repos/o/r/actions/jobs/9", vec![job_reply("completed")]),
                ("/repos/o/r/actions/jobs/9/logs", vec![redirect(&location)]),
                ("/blob/log", vec![too_many("90")]),
            ],
        );
        job_log_at(&url, "tok", "o", "r", 9, MAX_LOG_BYTES)
            .await
            .unwrap_err();
        assert_eq!(crate::github::rest_paused_until(&url, now_secs()), None);
    }

    #[tokio::test]
    async fn a_blob_transport_error_does_not_mention_the_url() {
        let (listener, url) = bind().await;
        serve(
            listener,
            vec![
                ("/repos/o/r/actions/jobs/9", vec![job_reply("completed")]),
                (
                    "/repos/o/r/actions/jobs/9/logs",
                    vec![redirect("http://127.0.0.1:1/blob/log?sig=SECRET")],
                ),
            ],
        );
        let err = job_log_at(&url, "tok", "o", "r", 9, MAX_LOG_BYTES)
            .await
            .unwrap_err();
        let text = format!("{err} {err:?}");
        for leaked in ["SECRET", "/blob"] {
            assert!(!text.contains(leaked), "{text}");
        }
    }

    #[tokio::test]
    async fn the_logs_endpoint_error_is_returned_as_it_is() {
        let (listener, url) = bind().await;
        serve(
            listener,
            vec![
                ("/repos/o/r/actions/jobs/9", vec![job_reply("completed")]),
                (
                    "/repos/o/r/actions/jobs/9/logs",
                    vec![reply(410, "Logs expired")],
                ),
            ],
        );
        let err = job_log_at(&url, "tok", "o", "r", 9, MAX_LOG_BYTES)
            .await
            .unwrap_err();
        match err {
            Error::Github { status, message } => {
                assert_eq!(status, 410);
                assert_eq!(message, "Logs expired");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    // -- rerun -----------------------------------------------------------

    #[tokio::test]
    async fn each_rerun_kind_posts_to_its_path_with_the_token() {
        let cases = [
            (
                RerunTarget::FailedJobs { run_id: 7 },
                "/repos/o/r/actions/runs/7/rerun-failed-jobs",
            ),
            (
                RerunTarget::AllJobs { run_id: 7 },
                "/repos/o/r/actions/runs/7/rerun",
            ),
            (
                RerunTarget::Job { job_id: 9 },
                "/repos/o/r/actions/jobs/9/rerun",
            ),
        ];
        for (target, path) in cases {
            let (listener, url) = bind().await;
            let seen = serve(listener, vec![(path, vec![reply(201, "{}")])]);
            rerun_at(&url, "tok", "o", "r", target).await.expect("ok");
            let seen = seen.lock().unwrap();
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0].method, "POST");
            assert_eq!(seen[0].path, path);
            assert_eq!(seen[0].headers["authorization"], "Bearer tok");
        }
    }

    #[tokio::test]
    async fn a_rerun_refusal_is_the_github_message_and_status() {
        for (status, message) in [
            (403, "This workflow is already running"),
            (
                403,
                "The workflow run containing this job is already running",
            ),
            (404, "Not Found"),
        ] {
            let (listener, url) = bind().await;
            let body =
                json!({ "message": message, "documentation_url": "https://docs.github.com" });
            serve(
                listener,
                vec![(
                    "/repos/o/r/actions/runs/7/rerun",
                    vec![reply(status, body.to_string())],
                )],
            );
            let err = rerun_at(&url, "tok", "o", "r", RerunTarget::AllJobs { run_id: 7 })
                .await
                .unwrap_err();
            match err {
                Error::Github {
                    status: s,
                    message: m,
                } => {
                    assert_eq!(s, status);
                    assert_eq!(m, message);
                }
                other => panic!("unexpected {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn an_empty_error_body_names_the_status() {
        let (listener, url) = bind().await;
        serve(
            listener,
            vec![("/repos/o/r/actions/jobs/9/rerun", vec![reply(403, "")])],
        );
        let err = rerun_at(&url, "tok", "o", "r", RerunTarget::Job { job_id: 9 })
            .await
            .unwrap_err();
        assert!(
            matches!(&err, Error::Github { status: 403, message } if message == "GitHub returned HTTP 403"),
            "{err:?}"
        );
    }

    #[test]
    fn a_forbidden_graphql_error_is_a_403_and_others_stay_502() {
        let response = |kind: serde_json::Value| -> GraphqlResponse {
            serde_json::from_value(json!({ "data": null, "errors": [
                { "type": kind, "path": [], "message": "Resource not accessible" }
            ] }))
            .expect("response")
        };
        let err = fail_if_no_data(&response(json!("FORBIDDEN"))).unwrap_err();
        assert!(
            matches!(&err, Error::Github { status: 403, message } if message == "Resource not accessible"),
            "{err:?}"
        );
        let err = fail_on_any_error(&response(json!("FORBIDDEN"))).unwrap_err();
        assert!(matches!(err, Error::Github { status: 403, .. }));
        let err = fail_if_no_data(&response(json!("RATE_LIMITED"))).unwrap_err();
        assert!(matches!(err, Error::Github { status: 502, .. }));
        let err = fail_on_any_error(&response(json!(null))).unwrap_err();
        assert!(matches!(err, Error::Github { status: 502, .. }));
    }

    fn gql(value: serde_json::Value) -> GraphqlResponse {
        serde_json::from_value(value).expect("response")
    }

    fn err_of<T>(result: Result<T>) -> Error {
        match result {
            Err(e) => e,
            Ok(_) => panic!("expected an error"),
        }
    }

    fn is_403(err: &Error, expected: &str) -> bool {
        matches!(err, Error::Github { status: 403, message } if message == expected)
    }

    #[test]
    fn forbidden_in_a_partial_response_is_a_403() {
        // A null repository / commit with a FORBIDDEN error (g1).
        let response = gql(json!({ "data": { "repository": null }, "errors": [
            { "type": "FORBIDDEN", "path": ["repository"], "message": "Resource not accessible" }
        ] }));
        let err = err_of(parse_contexts_page(&response));
        assert!(is_403(&err, "Resource not accessible"), "{err:?}");
        let response = gql(
            json!({ "data": { "repository": { "object": null } }, "errors": [
            { "type": "NOT_FOUND", "path": ["repository", "object"], "message": "gone" }
        ] }),
        );
        let err = err_of(parse_contexts_page(&response));
        assert!(matches!(err, Error::Github { status: 404, .. }), "{err:?}");
        // A null statusCheckRollup with a FORBIDDEN error.
        let response = gql(json!({ "data": { "repository": { "object": {
            "statusCheckRollup": null } } }, "errors": [
            { "type": "FORBIDDEN", "path": ["repository", "object", "statusCheckRollup"],
              "message": "Resource not accessible" }
        ] }));
        let err = err_of(parse_contexts_page(&response));
        assert!(is_403(&err, "Resource not accessible"), "{err:?}");
        // A null detail node with FORBIDDEN.
        let response = gql(json!({ "data": { "node": null }, "errors": [
            { "type": "FORBIDDEN", "path": ["node"], "message": "nope" }
        ] }));
        let err = err_of(parse_detail_node(&response, true));
        assert!(is_403(&err, "nope"), "{err:?}");
    }

    #[test]
    fn a_forbidden_null_node_is_not_skipped_but_a_plain_one_is() {
        let response = |kind: &str| {
            gql(json!({ "data": { "nodes": [null] }, "errors": [
                { "type": kind, "path": ["nodes", 0], "message": "m" }
            ] }))
        };
        let err = parse_nodes_response(&response("FORBIDDEN"))
            .err()
            .expect("err");
        assert!(is_403(&err, "m"), "{err:?}");
        assert!(
            parse_nodes_response(&response("NOT_FOUND"))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn a_non_string_error_type_is_none() {
        let response = gql(json!({ "data": null, "errors": [
            { "type": 5, "message": "m" }, { "type": null, "message": "n" }, { "message": "o" }
        ] }));
        assert!(response.errors.iter().all(|e| e.kind.is_none()));
    }

    #[tokio::test]
    async fn a_rest_403_on_the_job_is_returned_with_its_message() {
        let (listener, url) = bind().await;
        serve(
            listener,
            vec![(
                "/repos/o/r/actions/jobs/9",
                vec![reply(403, r#"{"message":"Resource not accessible"}"#)],
            )],
        );
        let err = job_log_at(&url, "tok", "o", "r", 9, MAX_LOG_BYTES)
            .await
            .unwrap_err();
        assert!(is_403(&err, "Resource not accessible"), "{err:?}");
    }

    #[tokio::test]
    async fn a_rest_get_error_is_the_json_message_too() {
        let (listener, url) = bind().await;
        serve(
            listener,
            vec![(
                "/repos/o/r/actions/jobs/9",
                vec![reply(
                    404,
                    r#"{"message":"Not Found","documentation_url":"x"}"#,
                )],
            )],
        );
        let err = job_log_at(&url, "tok", "o", "r", 9, MAX_LOG_BYTES)
            .await
            .unwrap_err();
        match err {
            Error::Github { status, message } => {
                assert_eq!(status, 404);
                assert_eq!(message, "Not Found");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn github_error_message_falls_back_to_the_body() {
        assert_eq!(github_error_message(r#"{"message":"m"}"#), "m");
        assert_eq!(github_error_message("Logs expired"), "Logs expired");
        assert_eq!(github_error_message(r#"{"x":1}"#), r#"{"x":1}"#);
        assert_eq!(github_error_message(r#"{"message":3}"#), r#"{"message":3}"#);
    }

    #[tokio::test]
    async fn a_cut_exactly_at_a_line_start_keeps_the_whole_first_line() {
        let (listener, url) = bind().await;
        let body: String = (0..50).map(|i| format!("line-{i:02}\n")).collect();
        serve(
            listener,
            vec![
                ("/repos/o/r/actions/jobs/9", vec![job_reply("completed")]),
                ("/repos/o/r/actions/jobs/9/logs", vec![reply(200, body)]),
            ],
        );
        // 10 lines of 8 bytes: the kept part starts right after a newline.
        let log = job_log_at(&url, "tok", "o", "r", 9, 80).await.expect("log");
        assert!(log.truncated);
        assert_eq!(log.lines.len(), 10);
        assert_eq!(log.lines[0].segments[0].text, "line-40");
    }

    #[tokio::test]
    async fn a_cut_inside_a_multibyte_char_without_a_newline_does_not_panic() {
        let (listener, url) = bind().await;
        serve(
            listener,
            vec![
                ("/repos/o/r/actions/jobs/9", vec![job_reply("completed")]),
                (
                    "/repos/o/r/actions/jobs/9/logs",
                    vec![reply(200, "あ".repeat(10))],
                ),
            ],
        );
        // 30 bytes, keep 10: starts in the middle of a character.
        let log = job_log_at(&url, "tok", "o", "r", 9, 10).await.expect("log");
        assert!(log.truncated);
        assert_eq!(log.lines.len(), 1);
        let text = text_of(&log.lines[0]);
        assert!(
            text.starts_with('\u{fffd}') && text.ends_with('あ'),
            "{text}"
        );
    }

    // -- job log: parsing --------------------------------------------------

    fn text_of(line: &LogLine) -> String {
        line.segments.iter().map(|s| s.text.as_str()).collect()
    }

    fn seg(text: &str, fg: Option<&'static str>, bold: bool) -> LogSegment {
        LogSegment {
            text: text.to_string(),
            fg,
            bold: bold.then_some(true),
        }
    }

    #[test]
    fn the_bom_the_timestamp_and_the_cr_are_dropped() {
        let lines =
            parse_log("\u{feff}2026-10-02T19:06:31.6255133Z hello\r\n2026-10-02T19:06:32Z world\n");
        assert_eq!(lines.len(), 2);
        assert_eq!(text_of(&lines[0]), "hello");
        assert_eq!(text_of(&lines[1]), "world");
        assert_eq!(lines[0].kind, LogLineKind::Plain);
        assert_eq!(lines[0].group, None);
    }

    #[test]
    fn a_timestamp_of_the_wrong_shape_stays() {
        for line in [
            "2026-10-02 19:06:31Z x",
            "2026-10-02T19:06:31 x",
            "2026-10-02T19:06:31Zx",
            "2026-10-02T19:06:31.Z x",
            "26-10-02T19:06:31Z x",
            "x 2026-10-02T19:06:31Z y",
        ] {
            let lines = parse_log(line);
            assert_eq!(text_of(&lines[0]), line);
        }
    }

    #[test]
    fn empty_lines_stay_and_the_final_newline_makes_no_extra_line() {
        let lines = parse_log("a\n\nb\n");
        assert_eq!(lines.len(), 3);
        assert!(lines[1].segments.is_empty());
        assert!(parse_log("").is_empty());
        assert_eq!(parse_log("a").len(), 1);
    }

    #[test]
    fn groups_number_from_zero_and_never_nest() {
        let lines = parse_log(
            "before\n\
             2026-10-02T19:06:31.6255133Z ##[group]Run actions/checkout@v4\n\
             in 0\n\
             ##[endgroup]\n\
             between\n\
             ##[group]second\n\
             in 1\n\
             ##[group]third closes second\n\
             in 2\n\
             ##[endgroup]\n\
             after\n",
        );
        let shape: Vec<(LogLineKind, Option<usize>, String)> = lines
            .iter()
            .map(|l| (l.kind, l.group, text_of(l)))
            .collect();
        use LogLineKind::{GroupStart, Plain};
        assert_eq!(
            shape,
            vec![
                (Plain, None, "before".to_string()),
                (GroupStart, Some(0), "Run actions/checkout@v4".to_string()),
                (Plain, Some(0), "in 0".to_string()),
                (Plain, None, "between".to_string()),
                (GroupStart, Some(1), "second".to_string()),
                (Plain, Some(1), "in 1".to_string()),
                (GroupStart, Some(2), "third closes second".to_string()),
                (Plain, Some(2), "in 2".to_string()),
                (Plain, None, "after".to_string()),
            ]
        );
    }

    #[test]
    fn levels_commands_and_unknown_markers() {
        let lines = parse_log(
            "##[error]Process completed with exit code 1.\n\
             ##[warning]careful\n\
             ##[notice]fyi\n\
             [command]/usr/bin/git init\n\
             ##[command]echo hi\n\
             ##[debug]Evaluating: x\n\
             ##[section]Starting: Build\n",
        );
        let shape: Vec<(LogLineKind, String)> =
            lines.iter().map(|l| (l.kind, text_of(l))).collect();
        use LogLineKind::{Command, Error, Notice, Plain, Warning};
        assert_eq!(
            shape,
            vec![
                (Error, "Process completed with exit code 1.".to_string()),
                (Warning, "careful".to_string()),
                (Notice, "fyi".to_string()),
                (Command, "/usr/bin/git init".to_string()),
                (Command, "echo hi".to_string()),
                (Plain, "##[debug]Evaluating: x".to_string()),
                (Plain, "##[section]Starting: Build".to_string()),
            ]
        );
    }

    #[test]
    fn a_level_line_inside_a_group_carries_the_group() {
        let lines = parse_log("##[group]g\n##[error]bad\n");
        assert_eq!(lines[1].kind, LogLineKind::Error);
        assert_eq!(lines[1].group, Some(0));
    }

    #[test]
    fn sgr_colors_and_bold() {
        let lines = parse_log("\x1b[36;1mecho hi\x1b[0m tail\n\x1b[1;32mbold green\x1b[0m\n");
        assert_eq!(
            lines[0].segments,
            vec![
                seg("echo hi", Some("cyan"), true),
                seg(" tail", None, false)
            ]
        );
        assert_eq!(
            lines[1].segments,
            vec![seg("bold green", Some("green"), true)]
        );
    }

    #[test]
    fn sgr_bright_default_bold_off_and_empty_reset() {
        let lines = parse_log("\x1b[91mred\x1b[39m plain\x1b[1mB\x1b[22mb\x1b[97mw\x1b[m!\n");
        assert_eq!(
            lines[0].segments,
            vec![
                seg("red", Some("bright-red"), false),
                seg(" plain", None, false),
                seg("B", None, true),
                seg("b", None, false),
                seg("w", Some("bright-white"), false),
                seg("!", None, false),
            ]
        );
        let all: Vec<&str> = (0..8).map(|i| FG_NAMES[i]).collect();
        assert_eq!(
            all,
            [
                "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"
            ]
        );
        let lines = parse_log("\x1b[90mg\n");
        assert_eq!(lines[0].segments[0].fg, Some("bright-black"));
    }

    #[test]
    fn extended_colors_are_skipped_with_their_arguments() {
        let lines = parse_log(
            "\x1b[38;5;196mx\x1b[0m\x1b[38;2;1;2;3;1my\x1b[0m\x1b[48;5;2;31mz\x1b[0m\x1b[4;31mu\n",
        );
        assert_eq!(
            lines[0].segments,
            vec![
                seg("x", None, false),
                seg("y", None, true),
                seg("zu", Some("red"), false),
            ]
        );
    }

    #[test]
    fn a_broken_csi_does_not_panic_and_keeps_the_rest() {
        // A multibyte char right after `ESC [` ends the sequence (and is
        // dropped with it); a sequence cut by the end of the line is dropped.
        assert_eq!(text_of(&parse_log("a\x1b[é b\n")[0]), "a b");
        assert_eq!(text_of(&parse_log("a\x1b[1;3\n")[0]), "a");
        assert_eq!(text_of(&parse_log("a\x1b[\n")[0]), "a");
        assert_eq!(text_of(&parse_log("a\x1bあb\n")[0]), "ab");
        assert_eq!(text_of(&parse_log("a\x1b\n")[0]), "a");
        assert_eq!(text_of(&parse_log("\x1b[31;あm x\n")[0]), "m x");
    }

    #[test]
    fn other_escape_sequences_are_dropped() {
        let lines = parse_log("a\x1b[2Kb\x1b[1;1Hc\x1b]0;title\x07d\x1b(Be\x1b[?25lf\x1b\n");
        assert_eq!(text_of(&lines[0]), "abcdef");
        assert_eq!(lines[0].segments.len(), 1);
    }

    #[test]
    fn adjacent_segments_with_the_same_style_merge_and_state_resets_per_line() {
        let lines = parse_log("\x1b[31ma\x1b[31mb\x1b[1m\x1b[22mc\nnext\n");
        assert_eq!(lines[0].segments, vec![seg("abc", Some("red"), false)]);
        assert_eq!(lines[1].segments, vec![seg("next", None, false)]);
    }

    #[test]
    fn a_group_header_keeps_its_colors_and_the_wire_shape_omits_unset_fields() {
        let lines = parse_log("##[group]\x1b[36;1mRun\x1b[0m x\n");
        let value = serde_json::to_value(&lines[0]).unwrap();
        assert_eq!(
            value,
            json!({ "kind": "group_start", "group": 0, "segments": [
                { "text": "Run", "fg": "cyan", "bold": true },
                { "text": " x" }
            ] })
        );
        let plain = serde_json::to_value(&parse_log("x\n")[0]).unwrap();
        assert_eq!(
            plain,
            json!({ "kind": "plain", "segments": [{ "text": "x" }] })
        );
        let empty = serde_json::to_value(&parse_log("\n")[0]).unwrap();
        assert_eq!(empty, json!({ "kind": "plain", "segments": [] }));
    }
}
