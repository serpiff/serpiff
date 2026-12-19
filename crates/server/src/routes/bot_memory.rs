//! `/api/bots/{id}/memory` (docs/design.md §84): the files of a bot's memory (`SOUL.md`,
//! `MEMORY.md`, `memory/**.md`) to see and change from the screen, the versions kept before each
//! change, and the daily tidy-up. Like the bot's conversation routes they need the startup
//! token; they are not on `serp` and not open to the bot itself.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use serde_json::json;

use serpiff_core::bot_memory::{Entry, MemoryChange, MemoryRestore};
use serpiff_core::bot_tidy::Removed;
use serpiff_core::schedule::system_zone;
use serpiff_core::store::{BotId, TidyState};

use super::bots::no_such_bot;
use super::claude_chat::require_startup_token;
use crate::bot_tidy::{Start, local_date};
use crate::error::{ApiError, AppJson, AppPath};
use crate::state::AppState;

/// One file of `GET /api/bots/{id}/memory`.
#[derive(Debug, Serialize)]
pub(crate) struct FileView {
    path: String,
    /// The text; `null` for a link and for a file that is over 256KB or not text.
    content: Option<String>,
    /// SHA-256 of the content (lowercase hex), what `base` of a save or delete is. `""` when
    /// there is no content.
    hash: String,
    too_large: bool,
    link: bool,
}

/// The tidy-up's state.
#[derive(Debug, Serialize)]
pub(crate) struct TidyView {
    enabled: bool,
    /// UTC; when the last tidy-up ended.
    last_at: Option<String>,
    /// `tidied`, `no_change`, `discarded` or `failed`.
    last_outcome: Option<String>,
    /// What went wrong when it failed.
    error: Option<String>,
    running: bool,
    /// Turned off by 5 failures in a row (not by hand); the bot has its mark until it is seen.
    /// Turning it on or off, and a success, make it false.
    off_by_failures: bool,
}

fn tidy_view(state: &AppState, bot: BotId, tidy: TidyState) -> TidyView {
    TidyView {
        enabled: tidy.enabled,
        last_at: tidy.last_at,
        last_outcome: tidy.last_outcome,
        error: tidy.error,
        running: state.claude_chat.tidies.is_running(bot),
        off_by_failures: tidy.off_by_failures,
    }
}

/// Response of `GET /api/bots/{id}/memory`.
#[derive(Debug, Serialize)]
pub(crate) struct MemoryView {
    files: Vec<FileView>,
    tidy: TidyView,
}

/// `GET /api/bots/{id}/memory`: the files, and the tidy-up's state. A folder that is missing is
/// 409 `bot_folder_missing`.
pub(crate) async fn get(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<MemoryView>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let (files, tidy) = crate::blocking(&state.service, move |s| {
        let Some(files) = s.memory_files(bot)? else {
            return Ok(None);
        };
        Ok(Some((files, s.store().get_tidy_state(bot)?)))
    })
    .await?
    .ok_or_else(no_such_bot)?;
    let files = files
        .into_iter()
        .map(|f| match f.entry {
            Entry::Text(text) => FileView {
                path: f.path,
                hash: serpiff_core::bot_memory::hash_text(&text),
                content: Some(text),
                too_large: false,
                link: false,
            },
            Entry::Link => FileView {
                path: f.path,
                content: None,
                hash: String::new(),
                too_large: false,
                link: true,
            },
            Entry::TooLarge | Entry::Other => FileView {
                path: f.path,
                content: None,
                hash: String::new(),
                too_large: true,
                link: false,
            },
        })
        .collect();
    Ok(Json(MemoryView {
        files,
        tidy: tidy_view(&state, bot, tidy),
    }))
}

/// Body of `PUT /api/bots/{id}/memory/file`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SaveBody {
    path: String,
    content: String,
    /// The hash of the content that was shown (`""` for a file that was not there).
    base: String,
}

/// Body of `DELETE /api/bots/{id}/memory/file`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DeleteBody {
    path: String,
    base: String,
}

fn invalid_path(message: String) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, message).with_code("invalid_memory_path")
}

/// 413 `memory_too_large`: the files are too big to keep a version of (over 4MB as JSON), so
/// nothing was done (docs/design.md §84).
fn version_too_large() -> ApiError {
    ApiError::new(
        StatusCode::PAYLOAD_TOO_LARGE,
        "the files of memory are too big to keep a version of; make them smaller in the folder",
    )
    .with_code("memory_too_large")
}

/// The answer to a save or a delete that found the file changed: 409 `memory_changed` with what
/// is there now.
fn changed(content: Option<String>, hash: String) -> Response {
    (
        StatusCode::CONFLICT,
        Json(json!({
            "error": "the file changed on disk since it was shown",
            "code": "memory_changed",
            "content": content,
            "hash": hash,
        })),
    )
        .into_response()
}

/// `PUT /api/bots/{id}/memory/file { path, content, base }` → `{ hash }`. 400 `invalid_memory_path`,
/// 409 `memory_changed` (`content`, `hash`), 409 `bot_folder_missing`. A version is stored first.
pub(crate) async fn save(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<SaveBody>,
) -> Result<Response, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let change = crate::blocking(&state.service, move |s| {
        s.memory_save(bot, &body.path, &body.content, &body.base)
    })
    .await?;
    match change {
        MemoryChange::NoSuchBot => Err(no_such_bot()),
        MemoryChange::Invalid(message) => Err(invalid_path(message)),
        MemoryChange::Changed { content, hash } => Ok(changed(content, hash)),
        MemoryChange::VersionTooLarge => Err(version_too_large()),
        MemoryChange::Done { hash } => Ok(Json(json!({ "hash": hash })).into_response()),
    }
}

/// `DELETE /api/bots/{id}/memory/file { path, base }` → 204. Only a file under `memory/`.
pub(crate) async fn delete(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<DeleteBody>,
) -> Result<Response, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let change = crate::blocking(&state.service, move |s| {
        s.memory_delete(bot, &body.path, &body.base)
    })
    .await?;
    match change {
        MemoryChange::NoSuchBot => Err(no_such_bot()),
        MemoryChange::Invalid(message) => Err(invalid_path(message)),
        MemoryChange::Changed { content, hash } => Ok(changed(content, hash)),
        MemoryChange::VersionTooLarge => Err(version_too_large()),
        MemoryChange::Done { .. } => Ok(StatusCode::NO_CONTENT.into_response()),
    }
}

/// Body of `PUT /api/bots/{id}/memory/tidy`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TidyBody {
    enabled: bool,
}

/// `PUT /api/bots/{id}/memory/tidy { enabled }`: turns the daily tidy-up on or off (turning it
/// on forgets the failures that turned it off). Answers with the tidy-up's state.
pub(crate) async fn set_tidy(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<TidyBody>,
) -> Result<Json<TidyView>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let tidy = crate::blocking(&state.service, move |s| {
        if !s.store().set_tidy_enabled(bot, body.enabled)? {
            return Ok(None);
        }
        Ok(Some(s.store().get_tidy_state(bot)?))
    })
    .await?
    .ok_or_else(no_such_bot)?;
    Ok(Json(tidy_view(&state, bot, tidy)))
}

/// `POST /api/bots/{id}/memory/tidy`: tidies now, also when memory has not changed. Answers once
/// the run has started (`{ started: true }`); 409 `memory_tidying` while one is running, 409
/// `bot_folder_missing`. The result is in `GET .../memory`'s `tidy` and in the versions.
pub(crate) async fn tidy_now(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let today = local_date(&system_zone(), Timestamp::now());
    // In a task of its own: a client that goes away must not stop a run that is beginning.
    let (service, hub) = (
        std::sync::Arc::clone(&state.service),
        std::sync::Arc::clone(&state.claude_chat),
    );
    let started =
        tokio::spawn(async move { crate::bot_tidy::start(&service, &hub, bot, today, true).await })
            .await
            .map_err(|e| {
                ApiError::from(serpiff_core::Error::Internal(format!(
                    "the tidy-up did not start: {e}"
                )))
            })??;
    match started {
        Start::Started => Ok(Json(json!({ "started": true }))),
        Start::Running | Start::Skipped => Err(ApiError::new(
            StatusCode::CONFLICT,
            "a tidy-up of this memory is running",
        )
        .with_code("memory_tidying")),
        Start::NoSuchBot => Err(no_such_bot()),
    }
}

/// One version of `GET /api/bots/{id}/memory/versions`.
#[derive(Debug, Serialize)]
pub(crate) struct VersionView {
    id: i64,
    /// `tidy`, `edit`, `delete` or `restore`.
    kind: &'static str,
    /// UTC; when the operation was done.
    at: String,
    /// The file an edit or a delete was about.
    path: Option<String>,
    /// A tidy-up's lines before and after (non-blank lines).
    lines_before: Option<i64>,
    lines_after: Option<i64>,
    /// A tidy-up's removed lines and why; empty for the others.
    removed: Vec<Removed>,
    /// Memory is not what the operation left: restoring this version also drops what was done
    /// after it.
    changed_since: bool,
}

/// `GET /api/bots/{id}/memory/versions`: the newest 30, newest first.
pub(crate) async fn versions(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<Vec<VersionView>>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let list = crate::blocking(&state.service, move |s| s.memory_versions(bot))
        .await?
        .ok_or_else(no_such_bot)?;
    Ok(Json(
        list.into_iter()
            .map(|v| VersionView {
                id: v.record.id,
                kind: v.record.kind.as_str(),
                at: v.record.at,
                path: v.record.path,
                lines_before: v.record.lines_before,
                lines_after: v.record.lines_after,
                removed: v
                    .record
                    .removed_json
                    .and_then(|j| serde_json::from_str(&j).ok())
                    .unwrap_or_default(),
                changed_since: v.changed_since,
            })
            .collect(),
    ))
}

/// `POST /api/bots/{id}/memory/versions/{vid}/restore` → `{ version, changed_since }`: puts back
/// the files of that version (what memory was before its operation). A version of what memory is
/// now is stored first (`version`), so the restore can be undone; `changed_since`: memory had
/// changed after that operation, and those changes are gone too; `skipped`: paths that were not
/// put back because a link, a file too large or not text, or a folder is there now.
/// 404 `no_such_version`, 413 `memory_too_large`.
pub(crate) async fn restore(
    State(state): State<AppState>,
    AppPath((id, vid)): AppPath<(i64, i64)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let done = crate::blocking(&state.service, move |s| s.memory_restore(bot, vid)).await?;
    match done {
        MemoryRestore::NoSuchBot => Err(no_such_bot()),
        MemoryRestore::NoSuchVersion => {
            Err(ApiError::new(StatusCode::NOT_FOUND, "no such version")
                .with_code("no_such_version"))
        }
        MemoryRestore::VersionTooLarge => Err(version_too_large()),
        MemoryRestore::Done {
            version,
            changed_since,
            skipped,
        } => Ok(Json(
            json!({ "version": version, "changed_since": changed_since, "skipped": skipped }),
        )),
    }
}
