//! `/api/chats` (docs/design.md §104): Claude chats that belong to no repository. The list, make,
//! rename, delete, open-the-folder, and the chat's own routes (the WebSocket and the conversations
//! of the folder). The WebSocket is the session chat's ([`super::claude_chat::serve_socket`]), as
//! a bot's is ([`super::bots`]).

use std::panic::AssertUnwindSafe;

use axum::Json;
use axum::extract::State;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::FutureExt;
use serde::{Deserialize, Serialize};

use serpiff_core::claude_chat::SessionSummary;
use serpiff_core::standalone::ChatDeleteNote;
use serpiff_core::store::{ChatOwner, ClaudeChatRecord, StandaloneId, StandaloneRecord};

use super::claude_chat::{require_startup_token, serve_socket};
use super::terminal::{CLOSE_SPAWN_FAILED, check_host_and_origin, close};
use crate::claude_chat::ChatActivity;
use crate::error::{ApiError, AppJson, AppPath};
use crate::state::AppState;

/// One chat of `GET /api/chats`.
#[derive(Debug, Serialize)]
pub(crate) struct ChatRow {
    id: i64,
    /// The chat's name: the owner's (a rename), else the first message's; empty until it has one.
    title: String,
    /// What the chat's `claude` is doing; `null`: no process (as `GET /api/develop/status`).
    claude: Option<ChatActivity>,
    /// When the owner last sent a message (or the chat was made); RFC 3339 (UTC).
    last_active_at: String,
    created_at: String,
}

fn row(state: &AppState, standalone: StandaloneRecord, chat: ClaudeChatRecord) -> ChatRow {
    let claude = state
        .claude_chat
        .activity(ChatOwner::Standalone(standalone.id), chat.id);
    ChatRow {
        id: standalone.id.0,
        title: standalone.display_title(&chat),
        claude,
        last_active_at: standalone.last_active_at,
        created_at: standalone.created_at,
    }
}

pub(super) fn no_such_chat() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "no such chat").with_code("no_such_chat")
}

/// `GET /api/chats`: every chat with what its conversation is doing, the latest message first.
pub(crate) async fn list(State(state): State<AppState>) -> Result<Json<Vec<ChatRow>>, ApiError> {
    let chats = crate::blocking(&state.service, |service| {
        service.store().list_standalone_chats()
    })
    .await?;
    Ok(Json(
        chats
            .into_iter()
            .map(|(standalone, chat)| row(&state, standalone, chat))
            .collect(),
    ))
}

/// `POST /api/chats`: makes the folder, the row and its chat (201), unless a chat that has no
/// conversation yet and still has its folder is there: nothing is made and that one is returned,
/// made the latest (200).
pub(crate) async fn create(
    State(state): State<AppState>,
) -> Result<(StatusCode, Json<ChatRow>), ApiError> {
    let home = state.claude_chat.home().map(|h| h.to_path_buf());
    let made = crate::blocking(&state.service, move |service| {
        service.create_standalone_chat(home.as_deref())
    })
    .await?;
    let status = if made.created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(row(&state, made.standalone, made.chat))))
}

/// Body of `PATCH /api/chats/{id}`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RenameBody {
    title: String,
}

/// `PATCH /api/chats/{id} { title }`: names the chat (1 to 64 characters, no control characters:
/// 400 `invalid_chat`). The row after.
pub(crate) async fn rename(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<RenameBody>,
) -> Result<Json<ChatRow>, ApiError> {
    let (standalone, chat) = crate::blocking(&state.service, move |service| {
        service.rename_standalone_chat(StandaloneId(id), &body.title)
    })
    .await?;
    Ok(Json(row(&state, standalone, chat)))
}

/// Response of `DELETE /api/chats/{id}`.
#[derive(Debug, Serialize)]
pub(crate) struct Deleted {
    /// What was kept although the chat is deleted, and why (the folder, the directory of the
    /// transcripts).
    notes: Vec<ChatDeleteNote>,
}

/// `DELETE /api/chats/{id}`: stops the conversation (the process is gone before anything else),
/// deletes the row and its chat, the folder (only a directory directly in the chats' root, not a
/// link, with `.serpiff-chat`) and the directory of Claude Code's transcripts of it. What cannot be
/// removed does not undo the deletion: it is told in `notes`.
pub(crate) async fn delete(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<Deleted>, ApiError> {
    let standalone = StandaloneId(id);
    let owner = ChatOwner::Standalone(standalone);
    crate::blocking(&state.service, move |s| {
        s.store().get_standalone(standalone)
    })
    .await?
    .ok_or_else(no_such_chat)?;
    // The teardown runs in a task of its own, as a session's does (docs/design.md §59): a dropped
    // connection drops this handler's future, and the deletion must not stop halfway.
    let task_state = state.clone();
    let task = tokio::spawn(async move {
        let run = async {
            // The process (and a commands fetch under way) is gone first, and nothing starts again.
            task_state
                .claude_chat
                .stop_session_closing(owner, Some(crate::claude_chat::CloseReason::Closed))
                .await;
            let home = task_state.claude_chat.home().map(|h| h.to_path_buf());
            crate::blocking(&task_state.service, move |s| {
                s.delete_standalone_chat(standalone, home.as_deref())
            })
            .await
        };
        match AssertUnwindSafe(run).catch_unwind().await {
            Ok(Ok(Some(notes))) => Ok(notes),
            Ok(Ok(None)) => {
                task_state.claude_chat.allow_session(owner);
                Err(no_such_chat())
            }
            Ok(Err(e)) => {
                task_state.claude_chat.allow_session(owner);
                Err(e)
            }
            Err(_) => {
                // A panic: the chat, if it is still there, must be usable again.
                task_state.claude_chat.allow_session(owner);
                Err(ApiError::from(serpiff_core::Error::Internal(
                    "the deletion task panicked".to_string(),
                )))
            }
        }
    });
    let notes = match task.await {
        Ok(result) => result?,
        Err(join_err) => {
            return Err(ApiError::from(serpiff_core::Error::Internal(format!(
                "the deletion task did not finish: {join_err}"
            ))));
        }
    };
    Ok(Json(Deleted { notes }))
}

/// `POST /api/chats/{id}/open-folder`: shows the folder in the file manager.
pub(crate) async fn open_folder(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<StatusCode, ApiError> {
    let standalone = StandaloneId(id);
    let dir = crate::blocking(&state.service, move |s| {
        let Some(record) = s.store().get_standalone(standalone)? else {
            return Err(serpiff_core::Error::NotFound("chat", standalone.0));
        };
        s.standalone_folder_location(standalone)?
            .ok_or_else(|| serpiff_core::Error::ChatFolderMissing(s.chat_dir(&record.folder)))
    })
    .await?;
    let command = state.service.folder_opener();
    let mut opener = tokio::process::Command::new(&command);
    // A name with a dot would be launched as a bundle or a document: show it in the file manager
    // instead (`open -R`).
    if dir
        .file_name()
        .is_some_and(|n| n.to_string_lossy().contains('.'))
    {
        opener.arg("-R");
    }
    let status = opener
        .arg(&dir)
        .kill_on_drop(true)
        .status()
        .await
        .map_err(|e| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("could not run `{command}`: {e}"),
            )
            .with_code("open_failed")
        })?;
    if !status.success() {
        return Err(ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("`{command}` failed: {status}"),
        )
        .with_code("open_failed"));
    }
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /api/chats/{id}/claude`: the WebSocket onto the chat (docs/design.md §104), the session
/// chat's, guarded the same way. A chat that is gone is refused after the upgrade with 1011 `The
/// chat was deleted`, not an HTTP 404: the web reads a refused upgrade as a dropped connection and
/// retries it for ever (docs/design.md §59). A folder that is missing is not refused here: the
/// chat's history shows, and the `start` answers `chat_folder_missing`. `chat` and `open` of the
/// query are not read (as a bot's).
pub(crate) async fn claude(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response, ApiError> {
    require_startup_token(&state)?;
    check_host_and_origin(&headers)?;
    let standalone = StandaloneId(id);
    let chat = crate::blocking(&state.service, move |service| {
        Ok(service
            .store()
            .default_standalone_claude_chat(standalone)?
            .map(|c| c.id))
    })
    .await?;
    let upgrade = upgrade.map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e.to_string()))?;
    Ok(upgrade
        .max_message_size(super::claude_chat::MAX_MESSAGE_BYTES)
        .max_frame_size(super::claude_chat::MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            match chat {
                Some(chat) => {
                    serve_socket(
                        socket,
                        state,
                        ChatOwner::Standalone(standalone),
                        chat,
                        false,
                        None,
                    )
                    .await
                }
                None => {
                    let mut socket = socket;
                    let _ = socket
                        .send(close(CLOSE_SPAWN_FAILED, "The chat was deleted"))
                        .await;
                }
            }
        })
        .into_response())
}

/// `GET /api/chats/{id}/claude/sessions`: the Claude Code conversations of the chat's folder, as
/// the session's list has them.
pub(crate) async fn sessions(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<Vec<SessionSummary>>, ApiError> {
    require_startup_token(&state)?;
    let standalone = StandaloneId(id);
    let found = crate::blocking(&state.service, move |service| {
        let Some(record) = service.store().get_standalone(standalone)? else {
            return Ok(None);
        };
        let chat = service.store().get_standalone_claude_chat(standalone)?;
        Ok(Some((service.chat_cwd(&record.folder), chat)))
    })
    .await?
    .ok_or_else(no_such_chat)?;
    let (dir, chat) = found;
    let hub = std::sync::Arc::clone(&state.claude_chat);
    let mut list = tokio::task::spawn_blocking(move || hub.list_sessions(&dir))
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    for summary in &mut list {
        summary.chat_id = chat
            .as_ref()
            .filter(|c| c.claude_session_id.as_deref() == Some(summary.session_id.as_str()))
            .map(|c| c.id.0);
    }
    Ok(Json(list))
}
