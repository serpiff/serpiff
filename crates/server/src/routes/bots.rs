//! `/api/bots` (docs/design.md §76): bots are Claude chats that belong to a folder, not to a
//! worktree. The list, make, rename, delete, open-the-folder, and the chat's own routes (the
//! WebSocket, the conversations of the folder, a new chat). The WebSocket is the session chat's
//! ([`super::claude_chat::serve_socket`]).

use std::panic::AssertUnwindSafe;

use axum::Json;
use axum::extract::State;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::FutureExt;
use serde::{Deserialize, Serialize};

use serpiff_core::bot::{self, BotNote, FolderKept};
use serpiff_core::claude_chat::SessionSummary;
use serpiff_core::session::display_path;
use serpiff_core::store::{
    BotId, BotRecord, BotScheduleSummary, ChatCloseOutcome, ChatOwner, ClaudeChatRecord,
};

use super::claude_chat::{require_startup_token, serve_socket};
use super::terminal::{CLOSE_SPAWN_FAILED, check_host_and_origin, close};
use crate::claude_chat::ChatActivity;
use crate::error::{ApiError, AppJson, AppPath, AppQuery};
use crate::state::AppState;

/// One bot of `GET /api/bots`.
#[derive(Debug, Serialize)]
pub(crate) struct BotRow {
    id: i64,
    name: String,
    /// The folder's name under the bots' root (never changed by a rename).
    folder: String,
    /// The folder's path as shown (`~/serpiff/bots/<folder>`).
    display: String,
    created_at: String,
    /// The bot's chat; `null` only for a row that lost it.
    chat_id: Option<i64>,
    /// The chat's name (empty until its first message names it).
    title: String,
    /// What the bot's `claude` is doing; `null`: no process (as `GET /api/develop/status`).
    claude: Option<ChatActivity>,
    /// A scheduled run failed, or a schedule was turned off, and the owner has not seen it
    /// (docs/design.md §77).
    schedule_alert: bool,
    /// How many schedules the bot has.
    schedules: i64,
    /// The preset picture (docs/design.md §88); `null`: the default (also for a name this build does
    /// not know).
    icon: Option<String>,
    /// The tile's colour; `null`: the default.
    color: Option<String>,
    /// When the own image was put (the `?v=` of its URL); `null`: none.
    avatar: Option<String>,
}

fn row(
    state: &AppState,
    bot: BotRecord,
    chat: Option<ClaudeChatRecord>,
    schedules: BotScheduleSummary,
) -> BotRow {
    let display = display_path(
        &state.service.bot_dir(&bot.folder),
        std::env::home_dir().as_deref(),
    );
    let claude = chat
        .as_ref()
        .and_then(|c| state.claude_chat.activity(ChatOwner::Bot(bot.id), c.id));
    BotRow {
        id: bot.id.0,
        name: bot.name,
        folder: bot.folder,
        display,
        created_at: bot.created_at,
        chat_id: chat.as_ref().map(|c| c.id.0),
        title: chat.and_then(|c| c.title).unwrap_or_default(),
        claude,
        schedule_alert: schedules.alert,
        schedules: schedules.schedules,
        icon: bot::known_icon(bot.icon.as_deref()).map(str::to_string),
        color: bot::known_color(bot.color.as_deref()).map(str::to_string),
        avatar: bot.avatar_at,
    }
}

/// `GET /api/bots`: every bot with what its conversation is doing.
pub(crate) async fn list(State(state): State<AppState>) -> Result<Json<Vec<BotRow>>, ApiError> {
    let bots = crate::blocking(&state.service, |service| {
        let store = service.store();
        let summaries = store.bot_schedule_summaries()?;
        store
            .list_bots()?
            .into_iter()
            .map(|bot| {
                let chat = store.get_bot_claude_chat(bot.id)?;
                let summary = summaries.get(&bot.id).copied().unwrap_or_default();
                Ok((bot, chat, summary))
            })
            .collect::<serpiff_core::Result<Vec<_>>>()
    })
    .await?;
    Ok(Json(
        bots.into_iter()
            .map(|(bot, chat, summary)| row(&state, bot, chat, summary))
            .collect(),
    ))
}

/// Body of `POST /api/bots`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CreateBody {
    name: String,
    purpose: String,
    /// A preset picture (docs/design.md §88); absent or `null`: the default.
    #[serde(default)]
    icon: Option<String>,
    /// A tile colour; absent or `null`: the default.
    #[serde(default)]
    color: Option<String>,
}

/// Response of `POST /api/bots`.
#[derive(Debug, Serialize)]
pub(crate) struct Created {
    #[serde(flatten)]
    bot: BotRow,
    /// `folder_adopted` when an existing folder of serpiff's was taken over.
    notes: Vec<BotNote>,
}

/// `POST /api/bots { name, purpose }`: makes the folder, the row and its chat.
pub(crate) async fn create(
    State(state): State<AppState>,
    AppJson(body): AppJson<CreateBody>,
) -> Result<Json<Created>, ApiError> {
    let made = crate::blocking(&state.service, move |service| {
        let made = service.create_bot_with(
            &body.name,
            &body.purpose,
            body.icon.as_deref(),
            body.color.as_deref(),
        )?;
        let chat = service.store().get_claude_chat(made.chat)?;
        Ok((made, chat))
    })
    .await?;
    let (made, chat) = made;
    Ok(Json(Created {
        bot: row(&state, made.bot, chat, BotScheduleSummary::default()),
        notes: made.notes,
    }))
}

/// Body of `PATCH /api/bots/{id}` (docs/design.md §76, §88). A field that is not in the body is left
/// as it is; `null` for `icon` / `color` goes back to the default.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct UpdateBody {
    #[serde(default, deserialize_with = "super::repos::present")]
    name: Option<Option<String>>,
    #[serde(default, deserialize_with = "super::repos::present")]
    icon: Option<Option<String>>,
    #[serde(default, deserialize_with = "super::repos::present")]
    color: Option<Option<String>>,
}

/// The row of `bot` after a change, with its chat and schedules.
fn updated_row(
    state: &AppState,
    bot: BotRecord,
    service: &serpiff_core::session::SessionService,
) -> serpiff_core::Result<BotRow> {
    let chat = service.store().get_bot_claude_chat(bot.id)?;
    let summary = service
        .store()
        .bot_schedule_summaries()?
        .get(&bot.id)
        .copied()
        .unwrap_or_default();
    Ok(row(state, bot, chat, summary))
}

/// `PATCH /api/bots/{id} { name?, icon?, color? }`: changes the display name and the picture
/// (never the folder). None of the three: 400 `invalid_bot`.
pub(crate) async fn rename(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<UpdateBody>,
) -> Result<Json<BotRow>, ApiError> {
    // `name: null` has nothing to go back to.
    let name = match body.name {
        None => None,
        Some(Some(name)) => Some(name),
        Some(None) => {
            return Err(ApiError::from(serpiff_core::Error::InvalidBot(
                "the name cannot be null".into(),
            )));
        }
    };
    if name.is_none() && body.icon.is_none() && body.color.is_none() {
        return Err(ApiError::from(serpiff_core::Error::InvalidBot(
            "the body needs a name, an icon or a color".into(),
        )));
    }
    let task_state = state.clone();
    let row = crate::blocking(&state.service, move |service| {
        let bot = service.update_bot(
            BotId(id),
            name.as_deref(),
            body.icon.as_ref().map(|i| i.as_deref()),
            body.color.as_ref().map(|c| c.as_deref()),
        )?;
        updated_row(&task_state, bot, service)
    })
    .await?;
    Ok(Json(row))
}

/// The token is needed for the avatar routes (the own image is read by `<img>`, with `?token=`).
fn avatar_token(state: &AppState) -> Result<(), ApiError> {
    if state.auth_token.is_none() {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "a bot's image needs a startup token (start with `serve --token`)",
        )
        .with_code("token_required"));
    }
    Ok(())
}

fn invalid_avatar(message: impl Into<String>) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, message).with_code("invalid_avatar")
}

/// `PUT /api/bots/{id}/avatar`: the body is a PNG (docs/design.md §88): at most 256 KiB, with the
/// PNG signature. The image is not decoded.
pub(crate) async fn put_avatar(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    body: axum::body::Body,
) -> Result<Json<BotRow>, ApiError> {
    avatar_token(&state)?;
    let bytes = axum::body::to_bytes(body, bot::MAX_AVATAR_BYTES + 1)
        .await
        .map_err(|_| {
            invalid_avatar(format!(
                "the image must be at most {} KiB",
                bot::MAX_AVATAR_BYTES / 1024
            ))
        })?;
    bot::validate_avatar(&bytes).map_err(invalid_avatar)?;
    let task_state = state.clone();
    let row = crate::blocking(&state.service, move |service| {
        match service.put_bot_avatar(BotId(id), &bytes)? {
            Some(bot) => Ok(Some(updated_row(&task_state, bot, service)?)),
            None => Ok(None),
        }
    })
    .await?
    .ok_or_else(no_such_bot)?;
    Ok(Json(row))
}

/// `DELETE /api/bots/{id}/avatar`: takes the own image away; 204 also when there was none.
pub(crate) async fn delete_avatar(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<StatusCode, ApiError> {
    avatar_token(&state)?;
    crate::blocking(&state.service, move |service| {
        service.delete_bot_avatar(BotId(id))
    })
    .await?
    .ok_or_else(no_such_bot)?;
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /api/bots/{id}/avatar`: the own image, as a blob is answered (ETag, 304, `nosniff`, the
/// sandbox CSP, `no-cache`). 404 `no_avatar` when there is none.
pub(crate) async fn get_avatar(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    avatar_token(&state)?;
    let found = crate::blocking(&state.service, move |service| {
        service.read_bot_avatar(BotId(id))
    })
    .await?
    .ok_or_else(no_such_bot)?;
    let bytes = found.ok_or_else(|| {
        ApiError::new(StatusCode::NOT_FOUND, "the bot has no image").with_code("no_avatar")
    })?;
    Ok(super::sessions::bytes_response(
        bytes,
        "image/png",
        &headers,
    ))
}

/// Query of `DELETE /api/bots/{id}`.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct DeleteQuery {
    /// `1`: the folder goes too (only a folder of ours: see [`serpiff_core::bot::remove_folder`]).
    #[serde(default)]
    remove_folder: Option<String>,
}

/// Response of `DELETE /api/bots/{id}`.
#[derive(Debug, Serialize)]
pub(crate) struct Deleted {
    /// Why the folder was kept although it was asked to go (the bot is deleted all the same).
    notes: Vec<FolderKept>,
}

pub(super) fn no_such_bot() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "no such bot").with_code("no_such_bot")
}

/// `DELETE /api/bots/{id}?remove_folder=1`: stops the conversation (the process is gone before
/// anything else), deletes the row and its chat, and with `remove_folder=1` the folder when it is
/// directly in the bots' root, not a link, and has serpiff's mark. A folder that is not removed
/// does not undo the deletion: it is told in `notes`.
pub(crate) async fn delete(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<DeleteQuery>,
) -> Result<Json<Deleted>, ApiError> {
    let bot = BotId(id);
    let owner = ChatOwner::Bot(bot);
    let remove = q.remove_folder.as_deref() == Some("1");
    crate::blocking(&state.service, move |s| s.store().get_bot(bot))
        .await?
        .ok_or_else(no_such_bot)?;
    // The teardown runs in a task of its own, as a session's does (docs/design.md §59): a dropped
    // connection drops this handler's future, and the deletion must not stop halfway.
    let task_state = state.clone();
    let task = tokio::spawn(async move {
        let run = async {
            // The process (and a commands fetch under way) is gone first, and nothing starts again;
            // the row and the folder go together under the bots' lock. A tidy-up of its memory
            // is stopped too, and writes nothing (docs/design.md §84).
            task_state.claude_chat.tidies.cancel_and_refuse(bot);
            task_state
                .claude_chat
                .stop_session_closing(owner, Some(crate::claude_chat::CloseReason::Closed))
                .await;
            crate::blocking(&task_state.service, move |s| s.delete_bot(bot, remove)).await
        };
        match AssertUnwindSafe(run).catch_unwind().await {
            Ok(Ok(Some(kept))) => Ok(kept),
            Ok(Ok(None)) => {
                task_state.claude_chat.allow_session(owner);
                task_state.claude_chat.tidies.allow(bot);
                Err(no_such_bot())
            }
            Ok(Err(e)) => {
                task_state.claude_chat.allow_session(owner);
                task_state.claude_chat.tidies.allow(bot);
                Err(e)
            }
            Err(_) => {
                // A panic: the bot, if it is still there, must be usable again.
                task_state.claude_chat.allow_session(owner);
                task_state.claude_chat.tidies.allow(bot);
                Err(ApiError::from(serpiff_core::Error::Internal(
                    "the deletion task panicked".to_string(),
                )))
            }
        }
    });
    let kept = match task.await {
        Ok(result) => result?,
        Err(join_err) => {
            return Err(ApiError::from(serpiff_core::Error::Internal(format!(
                "the deletion task did not finish: {join_err}"
            ))));
        }
    };
    Ok(Json(Deleted {
        notes: kept.into_iter().collect(),
    }))
}

/// `POST /api/bots/{id}/open-folder`: shows the folder in the file manager.
pub(crate) async fn open_folder(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<StatusCode, ApiError> {
    let bot = BotId(id);
    let (dir, folder) = crate::blocking(&state.service, move |s| {
        let Some(record) = s.store().get_bot(bot)? else {
            return Err(serpiff_core::Error::NotFound("bot", bot.0));
        };
        let dir = s
            .bot_folder_location(bot)?
            .ok_or_else(|| serpiff_core::Error::BotFolderMissing(s.bot_dir(&record.folder)))?;
        Ok((dir, record.folder))
    })
    .await?;
    let command = state.service.folder_opener();
    let mut opener = tokio::process::Command::new(&command);
    // A name with a dot would be launched as a bundle or a document: show it in the file manager
    // instead (`open -R`).
    if folder.contains('.') {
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

/// `GET /api/bots/{id}/claude`: the WebSocket onto the bot's chat (docs/design.md §76), the
/// session chat's, guarded the same way. A bot that is gone, or a chat that is not its own, is
/// refused after the upgrade with 1011, not an HTTP 404: the web reads a refused upgrade as a
/// dropped connection and retries it for ever (docs/design.md §59). A folder that is missing is
/// not refused here: the chat's history shows, and the `start` answers `bot_folder_missing`.
pub(crate) async fn claude(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response, ApiError> {
    require_startup_token(&state)?;
    check_host_and_origin(&headers)?;
    let bot = BotId(id);
    let chat = crate::blocking(&state.service, move |service| {
        if service.store().get_bot(bot)?.is_none() {
            return Ok(None);
        }
        Ok(Some(service.store().default_bot_claude_chat(bot)?.id))
    })
    .await?;
    let upgrade = upgrade.map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e.to_string()))?;
    Ok(upgrade
        .max_message_size(super::claude_chat::MAX_MESSAGE_BYTES)
        .max_frame_size(super::claude_chat::MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            match chat {
                Some(chat) => {
                    serve_socket(socket, state, ChatOwner::Bot(bot), chat, false, None).await
                }
                None => {
                    let mut socket = socket;
                    let _ = socket
                        .send(close(CLOSE_SPAWN_FAILED, "The bot was deleted"))
                        .await;
                }
            }
        })
        .into_response())
}

/// `GET /api/bots/{id}/claude/sessions`: the Claude Code conversations of the bot's folder, as
/// the session's list has them.
pub(crate) async fn sessions(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<Vec<SessionSummary>>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let found = crate::blocking(&state.service, move |service| {
        let Some(record) = service.store().get_bot(bot)? else {
            return Ok(None);
        };
        let chat = service.store().get_bot_claude_chat(bot)?;
        Ok(Some((service.bot_cwd(&record.folder), chat)))
    })
    .await?
    .ok_or_else(no_such_bot)?;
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

/// `DELETE /api/bots/{id}/claude`: a new chat, for a row with no connection (the WebSocket's
/// `stop` does the same): the conversation is ended, the folder and the memory stay. The bot's
/// one chat row is kept, as the last chat of a session is (docs/design.md §59).
pub(crate) async fn new_chat(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<StatusCode, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let owner = ChatOwner::Bot(bot);
    let closed = crate::blocking(&state.service, move |service| {
        if service.store().get_bot(bot)?.is_none() {
            return Ok(None);
        }
        let chat = service.store().default_bot_claude_chat(bot)?;
        let outcome = service.store().close_claude_chat(owner, chat.id)?;
        Ok(Some((chat.id, outcome)))
    })
    .await?
    .ok_or_else(no_such_bot)?;
    let (chat, outcome) = closed;
    match outcome {
        ChatCloseOutcome::NoSuchChat => Err(no_such_bot()),
        // A bot has one chat, so it is always this.
        ChatCloseOutcome::Ended | ChatCloseOutcome::Deleted => {
            state.claude_chat.end_conversation(owner, chat).await;
            Ok(StatusCode::NO_CONTENT)
        }
    }
}
