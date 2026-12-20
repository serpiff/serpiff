//! `/api/sessions/{id}/suggestions...`: Suggestions (Issue #347,
//! docs/design.md §24) — the list, starting and cancelling a run, the
//! decisions (Accept, Deny, Restore) and Accept all.
//!
//! What runs and how lives in [`crate::suggestions`]; this module is the
//! HTTP shape: which checks come first, which status each failure gets, and
//! the JSON the web reads.

use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use serde::{Deserialize, Serialize};

use serpiff_core::error::Error as CoreError;
use serpiff_core::git::Sha;
use serpiff_core::github::DiffSide;
use serpiff_core::store::{SessionId, SuggestionRecord, SuggestionRunRecord};
use serpiff_core::suggestions::render::{self, Rendered};
use serpiff_core::suggestions::{Model, Preset, RunStatus, SuggestionState};

use super::comments::PendingCommentResponse;
use super::{load_session, require_pull_request};
use crate::error::{ApiError, AppJson, AppPath};
use crate::state::AppState;
use crate::suggestions::{self as runtime, CancelOutcome, RunRequest};

/// A run starts a process, so `POST .../runs` needs this header — a
/// cross-origin page cannot send it without a preflight this server never
/// answers (same reasoning as `X-Serpiff-Storybook`, docs/design.md §21).
pub(crate) const SUGGESTIONS_HEADER_NAME: &str = "x-serpiff-suggestions";
const SUGGESTIONS_HEADER_VALUE: &str = "1";

/// The longest `custom_prompt`, in bytes (after trimming): the free-text limit Questions share (§41).
const MAX_CUSTOM_PROMPT_BYTES: usize = serpiff_core::suggestions::MAX_FREE_TEXT_BYTES;

// == Wire shapes ===========================================================

/// A run's record, as `GET` reports it.
#[derive(Debug, Serialize)]
pub(crate) struct RunResponse {
    id: i64,
    preset: Preset,
    /// Only for `custom`.
    custom_prompt: Option<String>,
    model: Model,
    status: RunStatus,
    /// One line, for a `failed` run.
    error: Option<String>,
    /// Comments the model wrote that were thrown away (docs/design.md §24
    /// "出力の照合"): "N dropped".
    dropped: u32,
    /// Paths that were not sent: "N files not sent".
    files_not_sent: Vec<String>,
    started_at: String,
    finished_at: Option<String>,
    /// The session's head when the run's diff was read.
    head_sha: Sha,
}

impl From<&SuggestionRunRecord> for RunResponse {
    fn from(r: &SuggestionRunRecord) -> Self {
        RunResponse {
            id: r.id,
            preset: r.preset,
            custom_prompt: r.custom_prompt.clone(),
            model: r.model,
            status: r.status,
            error: r.error.clone(),
            dropped: r.dropped,
            files_not_sent: r.files_not_sent.clone(),
            started_at: r.started_at.clone(),
            finished_at: r.finished_at.clone(),
            head_sha: r.head_sha.clone(),
        }
    }
}

/// The summary of the newest done run (docs/design.md §24
/// "サマリーのレポート").
#[derive(Debug, Serialize)]
pub(crate) struct SummaryResponse {
    run_id: i64,
    /// The Markdown as written (for Copy).
    text: String,
    /// Rendered through the suggestion sanitizer: nothing clickable, no
    /// images.
    html: String,
    contains_link: bool,
}

/// One suggestion. `head_sha` is the commit `line` refers to — the web
/// places it on the diff only when it equals the session's head, and lists
/// it as "at <sha7>" otherwise.
#[derive(Debug, Serialize)]
pub(crate) struct SuggestionResponse {
    id: i64,
    run_id: i64,
    path: String,
    side: DiffSide,
    line: u32,
    start_line: Option<u32>,
    /// The Markdown as the model wrote it (what Edit starts from).
    body: String,
    body_html: String,
    /// Whether the body holds any URL: show "Contains link".
    contains_link: bool,
    state: SuggestionState,
    head_sha: Sha,
    /// The merge-base of the run: what `left` line numbers refer to. A
    /// suggestion is current (placeable, acceptable) only when both this and
    /// `head_sha` equal the session's.
    merge_base_sha: Sha,
    decided_at: Option<String>,
    /// The GitHub comment node id, once accepted.
    accepted_comment_id: Option<String>,
}

impl From<&SuggestionRecord> for SuggestionResponse {
    fn from(s: &SuggestionRecord) -> Self {
        let Rendered {
            html,
            contains_link,
        } = render::render(&s.body);
        SuggestionResponse {
            id: s.id,
            run_id: s.run_id,
            path: s.path.clone(),
            side: s.side,
            line: s.line,
            start_line: s.start_line,
            body: s.body.clone(),
            body_html: html,
            contains_link,
            state: s.state,
            head_sha: s.head_sha.clone(),
            merge_base_sha: s.merge_base_sha.clone(),
            decided_at: s.decided_at.clone(),
            accepted_comment_id: s.accepted_comment_id.clone(),
        }
    }
}

/// `GET .../suggestions`.
#[derive(Debug, Serialize)]
pub(crate) struct SuggestionsResponse {
    /// The run in flight, if any.
    running: Option<RunResponse>,
    /// The newest run that has ended (done, failed or canceled).
    latest: Option<RunResponse>,
    /// The summary of the newest `done` run; `null` if it wrote none.
    summary: Option<SummaryResponse>,
    /// Every suggestion of the session — every run, every state — oldest
    /// run first, then by path and line.
    suggestions: Vec<SuggestionResponse>,
}

/// Body of `POST .../runs`.
#[derive(Debug, Deserialize)]
struct RunBody {
    preset: Preset,
    #[serde(default)]
    custom_prompt: Option<String>,
    model: Model,
    /// Leave out generated files and files matching the repository's Viewed
    /// patterns (docs/design.md §24 "入力", Issue #821). On when omitted.
    #[serde(default = "default_skip_unreviewed")]
    skip_unreviewed: bool,
}

fn default_skip_unreviewed() -> bool {
    true
}

/// What a suggestion can be set to by hand: never `accepted`.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum DecidableState {
    Open,
    Denied,
}

#[derive(Debug, Deserialize)]
pub(crate) struct PutStateBody {
    state: DecidableState,
}

/// Body of `POST .../accept` — the whole body is optional.
#[derive(Debug, Default, Deserialize)]
struct AcceptBody {
    #[serde(default)]
    body: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct AcceptedItem {
    id: i64,
    comment: PendingCommentResponse,
}

#[derive(Debug, Serialize)]
pub(crate) struct FailedItem {
    id: i64,
    error: String,
    /// The error's machine-readable code (`stale_head`, `not_open`,
    /// `github_head_mismatch`, `github_rejected`, ...), `null` if it has none.
    code: Option<&'static str>,
}

impl FailedItem {
    fn new(id: i64, e: &ApiError) -> Self {
        FailedItem {
            id,
            error: e.message().to_string(),
            code: e.code(),
        }
    }
}

/// `POST .../accept-all`.
#[derive(Debug, Serialize)]
pub(crate) struct AcceptAllResponse {
    accepted: Vec<AcceptedItem>,
    failed: Vec<FailedItem>,
}

// == Helpers ===============================================================

async fn load_suggestion(
    state: &AppState,
    session: SessionId,
    id: i64,
) -> Result<SuggestionRecord, ApiError> {
    crate::blocking(&state.service, move |service| {
        service
            .store()
            .get_suggestion(session, id)?
            .ok_or(CoreError::NotFound("suggestion", id))
    })
    .await
}

pub(crate) fn require_header(headers: &HeaderMap) -> Result<(), ApiError> {
    let ok = headers
        .get(SUGGESTIONS_HEADER_NAME)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == SUGGESTIONS_HEADER_VALUE);
    if ok {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("missing or invalid {SUGGESTIONS_HEADER_NAME} header"),
        ))
    }
}

// == Routes ================================================================

/// `GET /api/sessions/{id}/suggestions`.
pub(crate) async fn get_suggestions(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<SuggestionsResponse>, ApiError> {
    let id = SessionId(id);
    load_session(&state, id).await?;
    let (runs, suggestions) = crate::blocking(&state.service, move |service| {
        let store = service.store();
        Ok((store.list_suggestion_runs(id)?, store.list_suggestions(id)?))
    })
    .await?;

    // A row says `running`, but only a live task makes it so: one whose slot
    // is gone (its task died in a way nothing else closed) is closed as
    // failed here and reported as the ended run it now is.
    let orphans: Vec<i64> = runs
        .iter()
        .filter(|r| r.status == RunStatus::Running)
        .map(|r| r.id)
        .collect();
    let runs = if !orphans.is_empty() && !state.suggestions.slots.has_slot(id) {
        runtime::close_orphans(&state, id, orphans).await;
        crate::blocking(&state.service, move |service| {
            service.store().list_suggestion_runs(id)
        })
        .await?
    } else {
        runs
    };
    let running = runs
        .iter()
        .rfind(|r| r.status == RunStatus::Running)
        .map(RunResponse::from);
    let latest = runs
        .iter()
        .rfind(|r| r.status != RunStatus::Running)
        .map(RunResponse::from);
    let summary = runs
        .iter()
        .rfind(|r| r.status == RunStatus::Done)
        .filter(|r| !r.summary.trim().is_empty())
        .map(|r| {
            let rendered = render::render(&r.summary);
            SummaryResponse {
                run_id: r.id,
                text: r.summary.clone(),
                html: rendered.html,
                contains_link: rendered.contains_link,
            }
        });

    Ok(Json(SuggestionsResponse {
        running,
        latest,
        summary,
        suggestions: suggestions.iter().map(SuggestionResponse::from).collect(),
    }))
}

/// `POST /api/sessions/{id}/suggestions/runs`: 403 without the header
/// (checked first — nothing is learned about the session), then the body
/// (400), then the session (404), then 409 if a run is already in flight.
/// 202 `{ run_id }`; the run goes on in the background and ends with
/// `suggestions_updated`.
pub(crate) async fn post_run(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    require_header(&headers)?;
    let body: RunBody = serde_json::from_slice(&body)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, format!("invalid body: {e}")))?;
    let custom_prompt = match body.preset {
        Preset::Custom => {
            let text = body.custom_prompt.as_deref().unwrap_or("").trim();
            if text.is_empty() {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "custom_prompt is required for the custom preset",
                ));
            }
            if text.len() > MAX_CUSTOM_PROMPT_BYTES {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    format!("custom_prompt is over {MAX_CUSTOM_PROMPT_BYTES} bytes"),
                ));
            }
            Some(text.to_string())
        }
        _ => None,
    };

    let session = load_session(&state, SessionId(id)).await?;
    let run_id = runtime::start_run(
        &state,
        session,
        RunRequest {
            preset: body.preset,
            custom_prompt,
            model: body.model,
            skip_unreviewed: body.skip_unreviewed,
        },
    )
    .await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(serde_json::json!({ "run_id": run_id })),
    ))
}

/// `DELETE /api/sessions/{id}/suggestions/runs/{run_id}`: cancels the run in
/// flight (the process is killed). 204; 404 if it is not running.
pub(crate) async fn delete_run(
    State(state): State<AppState>,
    AppPath((id, run_id)): AppPath<(i64, i64)>,
) -> Result<StatusCode, ApiError> {
    let id = SessionId(id);
    load_session(&state, id).await?;
    match runtime::cancel_run(&state, id, run_id).await? {
        CancelOutcome::Canceled => Ok(StatusCode::NO_CONTENT),
        CancelOutcome::NotFound => Err(ApiError::new(StatusCode::NOT_FOUND, "no such run")),
        CancelOutcome::AlreadyFinished => Err(ApiError::new(
            StatusCode::CONFLICT,
            "the run had already finished",
        )
        .with_code("already_finished")),
    }
}

/// `PUT /api/sessions/{id}/suggestions/{suggestion_id}/state`: body
/// `{ state: open|denied }` → the suggestion. Deny keeps the row (Restore
/// sets it back to `open`); an accepted suggestion is 409, and so is an
/// attempt to set `accepted` by hand (not in `DecidableState`: 400).
pub(crate) async fn put_state(
    State(state): State<AppState>,
    AppPath((id, suggestion_id)): AppPath<(i64, i64)>,
    AppJson(body): AppJson<PutStateBody>,
) -> Result<Json<SuggestionResponse>, ApiError> {
    let id = SessionId(id);
    load_session(&state, id).await?;
    let current = load_suggestion(&state, id, suggestion_id).await?;
    if current.state == SuggestionState::Accepted {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "the suggestion was already accepted",
        ));
    }
    let target = match body.state {
        DecidableState::Open => SuggestionState::Open,
        DecidableState::Denied => SuggestionState::Denied,
    };
    let changed = crate::blocking(&state.service, move |service| {
        service.store().set_suggestion_state(suggestion_id, target)
    })
    .await?;
    if !changed {
        // Accepted between the read and the write.
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "the suggestion was already accepted",
        ));
    }
    let updated = load_suggestion(&state, id, suggestion_id).await?;
    runtime::notify(&state, id);
    Ok(Json(SuggestionResponse::from(&updated)))
}

/// `POST /api/sessions/{id}/suggestions/{suggestion_id}/accept`: body
/// `{ body? }` (the reader's edited text; empty is 400) → the new pending
/// comment. In order: `local_branch` 404; unknown suggestion 404; empty
/// `body` 400; already accepted 409; made against another head than the
/// session's 409; GitHub's head differs from the session's 409 and its
/// refusal of the line 422 — the same checks and mappings as
/// `POST /comments` (docs/design.md §16 "行コメント", §24 "Accept / Deny").
pub(crate) async fn accept(
    State(state): State<AppState>,
    AppPath((id, suggestion_id)): AppPath<(i64, i64)>,
    body: Bytes,
) -> Result<Json<PendingCommentResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = require_pull_request(id, &session.kind)?;
    let suggestion = load_suggestion(&state, id, suggestion_id).await?;

    let edited: AcceptBody = if body.is_empty() {
        AcceptBody::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, format!("invalid body: {e}")))?
    };
    let text = match &edited.body {
        Some(b) if b.trim().is_empty() => {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "a comment body is required",
            ));
        }
        Some(b) => b.clone(),
        None => suggestion.body.clone(),
    };

    runtime::check_acceptable(&session, &suggestion)?;
    let ctx = runtime::accept_context(&state, &session, number).await?;
    let comment = runtime::accept_with(&state, &ctx, id, &suggestion, &text, false).await?;
    runtime::notify(&state, id);
    Ok(Json(comment.into()))
}

/// `POST /api/sessions/{id}/suggestions/accept-all`: accepts every open
/// suggestion made against the session's current head, one at a time in id
/// order, and carries on past failures (docs/design.md §24). `local_branch`
/// is 404. GitHub is read once, up front: if its head already differs from
/// the session's, every candidate fails with that reason.
pub(crate) async fn accept_all(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<AcceptAllResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = require_pull_request(id, &session.kind)?;

    let mut candidates: Vec<SuggestionRecord> = crate::blocking(&state.service, move |service| {
        service.store().list_suggestions(id)
    })
    .await?
    .into_iter()
    .filter(|s| s.state == SuggestionState::Open && runtime::is_current(&session, s))
    .collect();
    candidates.sort_by_key(|s| s.id);

    let mut response = AcceptAllResponse {
        accepted: Vec::new(),
        failed: Vec::new(),
    };
    if candidates.is_empty() {
        return Ok(Json(response));
    }

    match runtime::accept_context(&state, &session, number).await {
        Err(e) => {
            response.failed = candidates
                .iter()
                .map(|s| FailedItem::new(s.id, &e))
                .collect();
        }
        Ok(ctx) => {
            for s in &candidates {
                match runtime::accept_with(&state, &ctx, id, s, &s.body, true).await {
                    Ok(comment) => response.accepted.push(AcceptedItem {
                        id: s.id,
                        comment: comment.into(),
                    }),
                    Err(e) => response.failed.push(FailedItem::new(s.id, &e)),
                }
            }
        }
    }
    runtime::notify(&state, id);
    Ok(Json(response))
}

/// The most ids one `deny-all` or `delete` may carry.
const MAX_DENY_ALL_IDS: usize = 1000;

/// Body of `POST .../deny-all`: the suggestions the reader is looking at.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DenyAllBody {
    ids: Vec<i64>,
}

/// Answer of `POST .../deny-all`.
#[derive(Debug, Serialize)]
pub(crate) struct DenyAllResponse {
    denied: Vec<i64>,
}

/// `POST /api/sessions/{id}/suggestions/deny-all`: denies, in one write, the
/// suggestions of this session that are in `ids` and still open. Ids that
/// are unknown, of another session or not open are skipped silently, and so
/// are suggestions being accepted right now (the accept lock is held across
/// the check and the write). More than
/// [`MAX_DENY_ALL_IDS`] ids is 400. Works for `local_branch` too. The list is
/// the caller's, not "everything open": a run that ended a moment ago must
/// not have its unseen suggestions denied (docs/design.md §24).
pub(crate) async fn deny_all(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<DenyAllBody>,
) -> Result<Json<DenyAllResponse>, ApiError> {
    let id = SessionId(id);
    load_session(&state, id).await?;
    if body.ids.len() > MAX_DENY_ALL_IDS {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("at most {MAX_DENY_ALL_IDS} ids"),
        ));
    }
    // The accept lock is held from the filtering to the write, so no Accept
    // can take its slot in between (it waits, and then reads the new state).
    let hub = std::sync::Arc::clone(&state.suggestions);
    let requested = body.ids;
    let denied = crate::blocking(&state.service, move |service| {
        hub.with_accepting(|accepting| {
            let ids: Vec<i64> = requested
                .into_iter()
                .filter(|i| !accepting.contains(i))
                .collect();
            service.store().deny_open_suggestions(id, &ids)
        })
    })
    .await?;
    if !denied.is_empty() {
        runtime::notify(&state, id);
    }
    Ok(Json(DenyAllResponse { denied }))
}

/// Body of `POST .../delete`: the denied suggestions the reader is looking at.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DeleteBody {
    ids: Vec<i64>,
}

/// Answer of `POST .../delete`.
#[derive(Debug, Serialize)]
pub(crate) struct DeleteResponse {
    deleted: Vec<i64>,
}

/// `POST /api/sessions/{id}/suggestions/delete`: deletes, in one write, the
/// suggestions of this session that are in `ids` and still denied. Ids that
/// are unknown, of another session or not denied are skipped silently, and
/// so are suggestions being accepted right now (an Accept from Denied is
/// posting them; the accept lock is held across the check and the write).
/// More than [`MAX_DENY_ALL_IDS`] ids is 400. Works for `local_branch` too.
/// A run's summary is not touched here.
pub(crate) async fn delete_denied(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<DeleteBody>,
) -> Result<Json<DeleteResponse>, ApiError> {
    let id = SessionId(id);
    load_session(&state, id).await?;
    if body.ids.len() > MAX_DENY_ALL_IDS {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("at most {MAX_DENY_ALL_IDS} ids"),
        ));
    }
    // The accept lock is held from the filtering to the write (as in
    // `deny_all`), so no Accept can take a slot for a suggestion in between.
    let hub = std::sync::Arc::clone(&state.suggestions);
    let requested = body.ids;
    let deleted = crate::blocking(&state.service, move |service| {
        hub.with_accepting(|accepting| {
            let ids: Vec<i64> = requested
                .into_iter()
                .filter(|i| !accepting.contains(i))
                .collect();
            service.store().delete_denied_suggestions(id, &ids)
        })
    })
    .await?;
    if !deleted.is_empty() {
        runtime::notify(&state, id);
    }
    Ok(Json(DeleteResponse { deleted }))
}

#[cfg(test)]
mod tests {
    use super::RunBody;

    #[test]
    fn skip_unreviewed_defaults_to_true_and_can_be_turned_off() {
        let omitted: RunBody =
            serde_json::from_str(r#"{"preset":"review_en","model":"opus"}"#).unwrap();
        assert!(omitted.skip_unreviewed);
        let off: RunBody = serde_json::from_str(
            r#"{"preset":"review_en","model":"opus","skip_unreviewed":false}"#,
        )
        .unwrap();
        assert!(!off.skip_unreviewed);
    }
}
