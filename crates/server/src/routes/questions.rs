//! `/api/sessions/{id}/questions...`: Question (Issue #774,
//! docs/design.md §41) — the list, asking, Cancel and deleting a thread.
//!
//! What runs and how lives in [`crate::questions`]; this module is the HTTP
//! shape: which checks come first, which status each failure gets, and the
//! JSON the web reads. Modelled on [`super::suggestions`].

use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use serde::{Deserialize, Serialize};

use serpiff_core::error::Error as CoreError;
use serpiff_core::git::Sha;
use serpiff_core::github::DiffSide;
use serpiff_core::questions::input::FILE_NOT_SENDABLE;
use serpiff_core::questions::{InvalidQuestion, MAX_QUESTION_BYTES, validate_question};
use serpiff_core::session::SuggestionDiff;
use serpiff_core::store::{
    NewQuestionThread, QuestionThreadRecord, QuestionTurnRecord, SessionId, SessionRecord,
};
use serpiff_core::suggestions::input::can_send_file;
use serpiff_core::suggestions::output::is_commentable_position;
use serpiff_core::suggestions::render::{self, Rendered};
use serpiff_core::suggestions::{Model, RunStatus};

use super::load_session;
use super::suggestions::require_header;
use crate::error::{ApiError, AppPath};
use crate::questions::{self as runtime, CancelOutcome};
use crate::state::AppState;

// == Wire shapes ===========================================================

/// One turn: a question and its answer.
#[derive(Debug, Serialize)]
pub(crate) struct TurnResponse {
    id: i64,
    question: String,
    /// The Markdown as the model wrote it; only for a `done` turn.
    answer: Option<String>,
    /// `answer` rendered through the suggestion sanitizer: nothing
    /// clickable, no images.
    answer_html: Option<String>,
    /// Whether the answer holds any URL: show "Contains link".
    contains_link: bool,
    model: Model,
    status: RunStatus,
    /// One line, for a `failed` turn.
    error: Option<String>,
    started_at: String,
    finished_at: Option<String>,
}

impl From<&QuestionTurnRecord> for TurnResponse {
    fn from(t: &QuestionTurnRecord) -> Self {
        let rendered = t.answer.as_deref().map(render::render);
        let contains_link = rendered.as_ref().is_some_and(|r| r.contains_link);
        TurnResponse {
            id: t.id,
            question: t.question.clone(),
            answer: t.answer.clone(),
            answer_html: rendered.map(|Rendered { html, .. }| html),
            contains_link,
            model: t.model,
            status: t.status,
            error: t.error.clone(),
            started_at: t.started_at.clone(),
            finished_at: t.finished_at.clone(),
        }
    }
}

/// One thread. `is_current` is whether `head_sha` **and** `merge_base_sha`
/// equal the session's: only then does `line` mean anything on the diff the
/// reader sees, and only then can the thread be asked about again.
#[derive(Debug, Serialize)]
pub(crate) struct ThreadResponse {
    id: i64,
    path: String,
    side: DiffSide,
    line: u32,
    start_line: Option<u32>,
    head_sha: Sha,
    merge_base_sha: Sha,
    is_current: bool,
    created_at: String,
    turns: Vec<TurnResponse>,
}

fn thread_response(session: &SessionRecord, t: &QuestionThreadRecord) -> ThreadResponse {
    ThreadResponse {
        id: t.id,
        path: t.path.clone(),
        side: t.side,
        line: t.line,
        start_line: t.start_line,
        head_sha: t.head_sha.clone(),
        merge_base_sha: t.merge_base_sha.clone(),
        is_current: is_current(session, t),
        created_at: t.created_at.clone(),
        turns: t.turns.iter().map(TurnResponse::from).collect(),
    }
}

fn is_current(session: &SessionRecord, thread: &QuestionThreadRecord) -> bool {
    thread.head_sha == session.head_sha && thread.merge_base_sha == session.merge_base_sha
}

/// `GET .../questions`.
#[derive(Debug, Serialize)]
pub(crate) struct QuestionsResponse {
    /// The turn being answered, if its task is alive.
    running_turn_id: Option<i64>,
    /// Every thread of the session, oldest first.
    threads: Vec<ThreadResponse>,
}

/// Body of `POST .../questions`.
#[derive(Debug, Deserialize)]
struct AskBody {
    path: String,
    side: DiffSide,
    line: u32,
    #[serde(default)]
    start_line: Option<u32>,
    head_sha: String,
    question: String,
    model: Model,
}

/// Body of `POST .../questions/{thread_id}/turns`.
#[derive(Debug, Deserialize)]
struct FollowUpBody {
    question: String,
    model: Model,
}

// == Helpers ===============================================================

fn bad_request(message: impl Into<String>) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, message)
}

fn parse_body<T: serde::de::DeserializeOwned>(body: &Bytes) -> Result<T, ApiError> {
    serde_json::from_slice(body).map_err(|e| bad_request(format!("invalid body: {e}")))
}

fn check_question(question: &str) -> Result<String, ApiError> {
    validate_question(question)
        .map(str::to_string)
        .map_err(|e| match e {
            InvalidQuestion::Empty => bad_request("question is required"),
            InvalidQuestion::TooLong => {
                bad_request(format!("question is over {MAX_QUESTION_BYTES} bytes"))
            }
        })
}

/// 400 unless the position can be asked about: the file is part of the diff
/// and can be sent (docs/design.md §41 "入力"), and `(side, line)` and
/// `start_line` are rows that accept a comment on it.
fn check_position(diff: &SuggestionDiff, body: &AskBody) -> Result<(), ApiError> {
    let file = diff
        .files
        .iter()
        .find(|f| f.path == body.path)
        .ok_or_else(|| bad_request("the file is not part of the session's diff"))?;
    if !can_send_file(file) {
        return Err(bad_request(FILE_NOT_SENDABLE));
    }
    if body.start_line.is_some_and(|s| s >= body.line) {
        return Err(bad_request("start_line must be before line"));
    }
    if !is_commentable_position(&file.rows, body.side, body.line, body.start_line) {
        return Err(bad_request(
            "the line (or the start of the range) is not a line that takes a comment",
        ));
    }
    Ok(())
}

// == Routes ================================================================

/// `GET /api/sessions/{id}/questions`.
pub(crate) async fn get_questions(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<QuestionsResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let mut threads =
        crate::blocking(&state.service, move |s| s.store().list_question_threads(id)).await?;

    // A row says `running`, but only a live task makes it so: one whose slot
    // is gone is closed as failed here and reported as the ended turn it now is.
    let orphans: Vec<i64> = threads
        .iter()
        .flat_map(|t| &t.turns)
        .filter(|t| t.status == RunStatus::Running)
        .map(|t| t.id)
        .collect();
    if !orphans.is_empty() && !state.questions.has_slot(id) {
        runtime::close_orphans(&state, id, orphans).await;
        threads =
            crate::blocking(&state.service, move |s| s.store().list_question_threads(id)).await?;
    }
    // The turn the slot is bound to, if its row is still `running`.
    let running_turn_id = state.questions.run_id(id).filter(|bound| {
        threads
            .iter()
            .flat_map(|t| &t.turns)
            .any(|t| t.id == *bound && t.status == RunStatus::Running)
    });
    Ok(Json(QuestionsResponse {
        running_turn_id,
        threads: threads
            .iter()
            .map(|t| thread_response(&session, t))
            .collect(),
    }))
}

/// `POST /api/sessions/{id}/questions`: 403 without the header (checked
/// first), then the body (400), the session (404), the head the reader sees
/// (409), the position (400), and 409 if a question is already running.
/// 202 `{ thread_id, turn_id }`; the turn goes on in the background and ends
/// with `questions_updated`.
pub(crate) async fn post_question(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    require_header(&headers)?;
    let body: AskBody = parse_body(&body)?;
    let question = check_question(&body.question)?;
    let seen_head: Sha = body
        .head_sha
        .parse()
        .map_err(|_| bad_request("head_sha is not a commit sha"))?;

    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    // Like a line comment (§16): the line numbers belong to the head the
    // reader was looking at.
    if seen_head != session.head_sha {
        return Err(CoreError::ViewedHeadMoved.into());
    }
    let diff = crate::blocking(&state.service, move |s| s.suggestion_diff(id)).await?;
    // The diff is read against the session's head as it is now; if it moved
    // since the check above, the position would be checked against rows the
    // reader never saw.
    if diff.head_sha != seen_head {
        return Err(CoreError::ViewedHeadMoved.into());
    }
    check_position(&diff, &body)?;

    let thread = NewQuestionThread {
        session_id: id,
        path: body.path,
        side: body.side,
        line: body.line,
        start_line: body.start_line,
        head_sha: diff.head_sha,
        merge_base_sha: diff.merge_base_sha,
    };
    let (thread_id, turn_id) =
        runtime::start_thread(&state, session, thread, question, body.model).await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(serde_json::json!({ "thread_id": thread_id, "turn_id": turn_id })),
    ))
}

/// `POST /api/sessions/{id}/questions/{thread_id}/turns`: the same order as
/// [`post_question`], with the thread (404) and its being current (409
/// `stale`) in place of the position.
pub(crate) async fn post_turn(
    State(state): State<AppState>,
    AppPath((id, thread_id)): AppPath<(i64, i64)>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    require_header(&headers)?;
    let body: FollowUpBody = parse_body(&body)?;
    let question = check_question(&body.question)?;

    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let thread = crate::blocking(&state.service, move |s| {
        s.store().get_question_thread(id, thread_id)
    })
    .await?
    .ok_or(CoreError::NotFound("question thread", thread_id))?;
    if !is_current(&session, &thread) {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "the thread was asked against an older head or base and cannot be continued",
        )
        .with_code("stale"));
    }
    let turn_id = runtime::start_turn(&state, session, thread_id, question, body.model).await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(serde_json::json!({ "turn_id": turn_id })),
    ))
}

/// `DELETE /api/sessions/{id}/questions/turns/{turn_id}`: cancels the turn in
/// flight (the process is killed). 204; 409 `already_finished`; 404.
pub(crate) async fn delete_turn(
    State(state): State<AppState>,
    AppPath((id, turn_id)): AppPath<(i64, i64)>,
) -> Result<StatusCode, ApiError> {
    let id = SessionId(id);
    load_session(&state, id).await?;
    match runtime::cancel_turn(&state, id, turn_id).await? {
        CancelOutcome::Canceled => Ok(StatusCode::NO_CONTENT),
        CancelOutcome::NotFound => Err(ApiError::new(StatusCode::NOT_FOUND, "no such turn")),
        CancelOutcome::AlreadyFinished => Err(ApiError::new(
            StatusCode::CONFLICT,
            "the turn had already finished",
        )
        .with_code("already_finished")),
    }
}

/// `DELETE /api/sessions/{id}/questions/{thread_id}`: deletes the thread,
/// stopping a turn of it that is running. 204; 404.
pub(crate) async fn delete_thread(
    State(state): State<AppState>,
    AppPath((id, thread_id)): AppPath<(i64, i64)>,
) -> Result<StatusCode, ApiError> {
    let id = SessionId(id);
    load_session(&state, id).await?;
    if runtime::delete_thread(&state, id, thread_id).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "no such question thread",
        ))
    }
}
