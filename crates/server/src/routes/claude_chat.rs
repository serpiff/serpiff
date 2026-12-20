//! `GET /api/sessions/{id}/claude` (a WebSocket onto one of the session's
//! Claude chats) and `GET /api/sessions/{id}/claude/sessions` (docs/design.md
//! §47, Issue #960), `POST /api/sessions/{id}/claude/chats` and
//! `DELETE /api/sessions/{id}/claude/chats/{chat}` (docs/design.md §59,
//! Issue #1123), `POST /api/sessions/{id}/claude/start` (docs/design.md §65),
//! and `GET /api/claude/usage` (the plan's usage windows, docs/design.md §60).
//!
//! The WebSocket can make `claude` run any tool in the worktree, so it is
//! guarded like the terminal's (docs/design.md §27 "セキュリティ"): refused
//! unless the server has a startup token, with `Host` / `Origin` checked here
//! ([`super::terminal::check_host_and_origin`]). The token itself is checked by
//! `auth::require_token`. The list shows the first prompts of the user's
//! transcripts, so it needs the startup token too.
//!
//! Served from the outward listener too (docs/design.md §98), where none of that is asked for:
//! the listener's own layers (`Host`, an `Origin` that matches, the device token and a Develop
//! session) stand in for it, and the socket is closed when the device or the listener goes
//! ([`crate::remote::RemoteSocketCancel`]).

use axum::Json;
use axum::extract::State;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};

use serpiff_core::claude_chat::{ClientMessage, ServerEvent, SessionSummary};
use serpiff_core::session::WorktreeStatus;
use serpiff_core::store::{
    BotId, ChatCloseOutcome, ChatId, ChatOwner, NewWorker, SessionId, StandaloneId,
};
use serpiff_core::timestamp::format_rfc3339;

use super::terminal::{
    CLOSE_GOING_AWAY, CLOSE_REPLACED, CLOSE_SPAWN_FAILED, check_host_and_origin, close,
};
use crate::claude_chat::CloseReason;
use crate::error::{ApiError, AppJson, AppPath, AppQuery};
use crate::remote::{RemoteListener, RemoteSocketCancel};
use crate::slot_assignment::{WaitFailed, wait_for_worktree};
use crate::state::AppState;

/// "Try again later": the connection did not keep up with the events.
const CLOSE_LAGGED: u16 = 1013;
/// "Try again later": the worktree could not be read just now.
const CLOSE_TRY_AGAIN: u16 = 1013;
/// "Policy violation": the outward connection's device or listener is gone
/// (docs/design.md §98).
const CLOSE_POLICY: u16 = 1008;

/// Query of the chat route. `open=1` marks a connection the user asked for (a
/// click): it touches the session and starts a worktree assignment when the
/// session has none, like the terminal's (docs/design.md §42 "割り当て").
/// Without it a connection only waits.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct ChatQuery {
    #[serde(default)]
    open: Option<String>,
    /// The chat to connect to; without it the session's default chat
    /// (docs/design.md §59).
    #[serde(default)]
    chat: Option<i64>,
}

fn no_such_chat() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "no such chat in this session").with_code("no_such_chat")
}

/// The chat to use: `chat` when given (it must be one of `session`'s), else
/// the session's default chat, made if the session has none yet. `None`: a
/// chat that is closed or not this session's.
async fn resolve_chat(
    state: &AppState,
    session: SessionId,
    chat: Option<i64>,
) -> Result<Option<ChatId>, ApiError> {
    crate::blocking(&state.service, move |service| match chat {
        Some(chat) => Ok(service
            .store()
            .get_claude_chat(ChatId(chat))?
            .filter(|record| record.session_id() == Some(session))
            .map(|record| record.id)),
        None => Ok(Some(service.store().default_claude_chat(session)?.id)),
    })
    .await
}

pub(super) fn require_startup_token(state: &AppState) -> Result<(), ApiError> {
    if state.auth_token.is_none() {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "the Claude chat needs a startup token (start with `serve --token`)",
        )
        .with_code("token_required"));
    }
    Ok(())
}

pub(crate) async fn claude(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<ChatQuery>,
    remote: Option<axum::Extension<RemoteListener>>,
    cancel: Option<axum::Extension<RemoteSocketCancel>>,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response, ApiError> {
    // Outward (docs/design.md §98): the listener's layers did the checks (§91 e1-e3 with the
    // `Origin` required, the device token), so the startup token and the loopback `Host` are
    // not asked for.
    let cancel = match (remote, cancel) {
        (None, _) => {
            require_startup_token(&state)?;
            check_host_and_origin(&headers)?;
            None
        }
        // The gate that makes the cancel token is part of the outward router: its absence is
        // a bug, and the socket is refused rather than left to run unclosable.
        (Some(_), None) => {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "this API is not available over remote access",
            )
            .with_code("remote_forbidden"));
        }
        (Some(_), Some(axum::Extension(cancel))) => Some(cancel),
    };

    let id = SessionId(id);
    let (status, _) =
        crate::blocking(&state.service, move |service| service.worktree_location(id)).await?;
    if status == WorktreeStatus::Missing {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "the session's worktree is missing",
        ));
    }
    let chat = resolve_chat(&state, id, q.chat).await?;
    let upgrade = upgrade.map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e.to_string()))?;
    // Attachments travel as base64 in a `send` (docs/design.md §63): the
    // 30 MB of them become 40 MB, plus the text.
    Ok(upgrade
        .max_message_size(message_limit(cancel.is_some()))
        .max_frame_size(message_limit(cancel.is_some()))
        .on_upgrade(move |socket| async move {
            match chat {
                Some(chat) => {
                    serve_socket(
                        socket,
                        state,
                        ChatOwner::Session(id),
                        chat,
                        q.open.as_deref() == Some("1"),
                        cancel,
                    )
                    .await
                }
                // Refused after the upgrade, not with an HTTP 404: the web would
                // read a refused upgrade as a dropped connection and retry it
                // for ever. 1011 is not retried (docs/design.md §59).
                None => {
                    let mut socket = socket;
                    let _ = socket
                        .send(close(CLOSE_SPAWN_FAILED, "The chat was closed"))
                        .await;
                }
            }
        })
        .into_response())
}

/// The largest WebSocket message of this endpoint (axum's default is 64 MiB
/// for a message, 16 MiB for a frame).
pub(super) const MAX_MESSAGE_BYTES: usize = 48 * 1024 * 1024;

/// The largest message of an outward connection (docs/design.md §98): attachments, the only
/// thing that needs tens of MB, are refused there, so text is all it carries.
const REMOTE_MAX_MESSAGE_BYTES: usize = 1024 * 1024;

/// The WebSocket message limit of a connection: narrower for one on the outward listener.
fn message_limit(remote: bool) -> usize {
    if remote {
        REMOTE_MAX_MESSAGE_BYTES
    } else {
        MAX_MESSAGE_BYTES
    }
}

pub(crate) async fn sessions(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    remote: Option<axum::Extension<RemoteListener>>,
) -> Result<Json<Vec<SessionSummary>>, ApiError> {
    // Outward: the device token and the Develop gate stand in for the startup token (§98).
    if remote.is_none() {
        require_startup_token(&state)?;
    }
    let id = SessionId(id);
    let (status, path) =
        crate::blocking(&state.service, move |service| service.worktree_location(id)).await?;
    match status {
        WorktreeStatus::Missing => Err(ApiError::new(
            StatusCode::CONFLICT,
            "the session's worktree is missing",
        )),
        // No worktree yet: no Claude Code session ran in it.
        WorktreeStatus::Unassigned | WorktreeStatus::Preparing => Ok(Json(Vec::new())),
        WorktreeStatus::Ok | WorktreeStatus::Stale => {
            let hub = std::sync::Arc::clone(&state.claude_chat);
            let mut list = tokio::task::spawn_blocking(move || hub.list_sessions(&path))
                .await
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            // The chat that has each conversation (docs/design.md §59).
            let chats = crate::blocking(&state.service, move |service| {
                service.store().list_claude_chats(id)
            })
            .await?;
            for summary in &mut list {
                summary.chat_id = chats
                    .iter()
                    .find(|c| c.claude_session_id.as_deref() == Some(summary.session_id.as_str()))
                    .map(|c| c.id.0);
            }
            Ok(Json(list))
        }
    }
}

/// Body of `POST /api/sessions/{id}/claude/start` (docs/design.md §65).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct StartBody {
    text: String,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    mode: Option<String>,
    /// Docs/design.md §47 "エフォート" (Issue #1345); `medium` when left out.
    #[serde(default)]
    effort: Option<String>,
    /// The bot that asks for this work (docs/design.md §80): `serp` sends the `SERPIFF_BOT_ID` it
    /// finds in its environment. The chat is then the bot's worker: when it stops, the bot is
    /// given its last message. An id that is no bot's is ignored, and said in `notes`.
    #[serde(default)]
    bot_id: Option<i64>,
}

/// Response of `POST /api/sessions/{id}/claude/start`: what `init` said, and `notes` (left out
/// when empty) for what was not done as asked.
#[derive(Debug, Serialize)]
pub(crate) struct StartResponse {
    #[serde(flatten)]
    started: crate::claude_chat::Started,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    notes: Vec<String>,
}

/// `POST /api/sessions/{id}/claude/start`: begins a new conversation in a
/// Develop worktree and sends its first message, as the WebSocket's `start`
/// and `send` would, then answers with what `init` said (docs/design.md §65).
/// It runs any tool in the worktree like the WebSocket, so it needs the
/// startup token too.
pub(crate) async fn start(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<StartBody>,
) -> Result<Json<StartResponse>, ApiError> {
    require_startup_token(&state)?;
    let id = SessionId(id);
    let record = crate::blocking(&state.service, move |service| {
        service.store().get_session(id)
    })
    .await?
    .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "no such session"))?;
    if !record.develop {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "only a Develop session can start a Claude conversation this way",
        )
        .with_code("not_develop"));
    }
    let (status, cwd) =
        crate::blocking(&state.service, move |service| service.worktree_location(id)).await?;
    match status {
        WorktreeStatus::Ok | WorktreeStatus::Stale => {}
        WorktreeStatus::Missing => {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "the session's worktree is missing",
            ));
        }
        WorktreeStatus::Unassigned | WorktreeStatus::Preparing => {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "the session has no worktree yet",
            ));
        }
    }
    let command = state.service.config().suggestions.command.clone();
    // The session's default chat (docs/design.md §59).
    let chat = resolve_chat(&state, id, None)
        .await?
        .ok_or_else(no_such_chat)?;
    let model = body.model.unwrap_or_else(|| "opus".to_string());
    let mode = body.mode.unwrap_or_else(|| "auto".to_string());
    let effort = body
        .effort
        .unwrap_or_else(|| serpiff_core::claude_chat::DEFAULT_EFFORT.to_string());
    // A bot that asks for the work is told when it stops (docs/design.md §80).
    let mut notes = Vec::new();
    let mut text = body.text;
    let worker = match body.bot_id {
        Some(bot_id) => {
            let repo_id = record.repo_id;
            let found = crate::blocking(&state.service, move |service| {
                let store = service.store();
                let Some(bot) = store.get_bot(BotId(bot_id))? else {
                    return Ok(None);
                };
                let repo = store
                    .get_repo(repo_id)?
                    .map(|r| format!("{}/{}", r.owner, r.name))
                    .unwrap_or_default();
                Ok(Some((bot, repo)))
            })
            .await?;
            match found {
                Some((bot, repo)) => {
                    let branch = match &record.kind {
                        serpiff_core::store::SessionKind::LocalBranch { name } => name.clone(),
                        serpiff_core::store::SessionKind::PullRequest { number } => {
                            format!("#{number}")
                        }
                    };
                    let name = cwd.file_name().map_or_else(
                        || cwd.display().to_string(),
                        |n| n.to_string_lossy().into_owned(),
                    );
                    let worker = NewWorker {
                        bot_id: bot.id,
                        chat_id: chat,
                        session_id: id,
                        name,
                        repo,
                        branch,
                        path: cwd.display().to_string(),
                        ask: text.clone(),
                    };
                    text.push_str(&serpiff_core::bot::worker_start_note(&bot.name));
                    Some(worker)
                }
                None => {
                    notes.push(format!(
                        "bot_id {bot_id} is not a bot (it may have been deleted): nobody will be told when this stops"
                    ));
                    None
                }
            }
        }
        None => None,
    };
    let result = match worker {
        Some(worker) => {
            state
                .claude_chat
                .start_and_send_worker(id, chat, &cwd, &command, text, model, mode, effort, worker)
                .await
        }
        None => {
            state
                .claude_chat
                .start_and_send(id, chat, &cwd, &command, text, model, mode, effort)
                .await
        }
    };
    let started = result.map_err(|failure| {
        ApiError::new(
            StatusCode::from_u16(failure.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            failure.message,
        )
        .with_code(failure.code)
    })?;
    Ok(Json(StartResponse { started, notes }))
}

/// Response of `POST /api/sessions/{id}/claude/chats`.
#[derive(Debug, Serialize)]
pub(crate) struct CreatedChat {
    chat_id: i64,
}

/// `POST /api/sessions/{id}/claude/chats`: adds a chat to the session
/// (docs/design.md §59). A session with no chat yet gets its default chat
/// first, so the new one is never the default. Needs the startup token like the WebSocket it
/// leads to.
pub(crate) async fn create_chat(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<CreatedChat>, ApiError> {
    require_startup_token(&state)?;
    let id = SessionId(id);
    let chat = crate::blocking(&state.service, move |service| {
        service
            .store()
            .get_session(id)?
            .ok_or(serpiff_core::Error::NotFound("session", id.0))?;
        service.store().add_claude_chat(id)
    })
    .await?;
    Ok(Json(CreatedChat { chat_id: chat.0 }))
}

/// `DELETE /api/sessions/{id}/claude/chats/{chat}` (docs/design.md §59): with
/// other chats left, stops the chat's process and removes it; the session's
/// last chat stays and only its conversation ends (like a `stop`; the
/// connection is told `forgotten`). A chat of another session is a 404.
pub(crate) async fn delete_chat(
    State(state): State<AppState>,
    AppPath((id, chat)): AppPath<(i64, i64)>,
) -> Result<StatusCode, ApiError> {
    require_startup_token(&state)?;
    let (id, chat) = (SessionId(id), ChatId(chat));
    let closed = crate::blocking(&state.service, move |service| {
        service.store().close_claude_chat(id, chat)
    })
    .await?;
    match closed {
        ChatCloseOutcome::NoSuchChat => Err(no_such_chat()),
        ChatCloseOutcome::Ended => {
            state.claude_chat.end_conversation(id, chat).await;
            Ok(StatusCode::NO_CONTENT)
        }
        ChatCloseOutcome::Deleted => {
            state.claude_chat.stop_chat(id, chat).await;
            Ok(StatusCode::NO_CONTENT)
        }
    }
}

/// How many times the connection tries again when the session's worktree
/// changes between reading its directory and attaching to it (the session
/// lost its slot meanwhile, docs/design.md §42).
const ATTACH_ATTEMPTS: usize = 3;

/// Where `owner`'s chat runs now compared with `cwd`.
enum Worktree {
    Same,
    /// Read fine, but it is elsewhere (or gone): the session lost its slot, or the bot was deleted.
    Moved,
    /// Reading it failed (a passing database error, ...): nothing is known.
    Unknown,
    /// A bot that is there, whose folder is now read at another path than the connection's:
    /// the bots' root could not be resolved at the attach and can now. The connection is to be
    /// made again (1013), not closed as a deleted bot.
    Changed,
}

async fn is_worktree(state: &AppState, owner: ChatOwner, cwd: &std::path::Path) -> Worktree {
    let service = std::sync::Arc::clone(&state.service);
    match owner {
        ChatOwner::Session(id) => {
            match crate::blocking_core(&service, move |service| service.worktree_location(id)).await
            {
                Ok((WorktreeStatus::Ok | WorktreeStatus::Stale, now)) if now == cwd => {
                    Worktree::Same
                }
                Ok(_) => Worktree::Moved,
                Err(_) => Worktree::Unknown,
            }
        }
        // A bot's folder never changes hands: it is the same while the bot is there. The path
        // read now differs from the connection's only when the root could not be resolved at the
        // attach (it keeps the first real path it found, so the disk of a link going away later
        // changes nothing): then the connection is made again.
        ChatOwner::Bot(bot) => match bot_cwd(state, bot).await {
            Ok(Some(now)) if now == cwd => Worktree::Same,
            Ok(Some(_)) => Worktree::Changed,
            Ok(None) => Worktree::Moved,
            Err(_) => Worktree::Unknown,
        },
        // A standalone chat's folder is a bot's the same way (docs/design.md §104).
        ChatOwner::Standalone(id) => match standalone_cwd(state, id).await {
            Ok(Some(now)) if now == cwd => Worktree::Same,
            Ok(Some(_)) => Worktree::Changed,
            Ok(None) => Worktree::Moved,
            Err(_) => Worktree::Unknown,
        },
    }
}

/// The folder of standalone chat `id`, whether or not it exists on disk (a missing folder is told
/// by the `start`, `chat_folder_missing`, so that the chat's history can still be read); `None` for
/// a chat that is gone (docs/design.md §104).
async fn standalone_cwd(
    state: &AppState,
    id: StandaloneId,
) -> serpiff_core::Result<Option<std::path::PathBuf>> {
    crate::blocking_core(&state.service, move |service| {
        Ok(service
            .store()
            .get_standalone(id)?
            .map(|record| service.chat_cwd(&record.folder)))
    })
    .await
}

/// The folder of bot `bot`, whether or not it exists on disk (a missing folder is told by the
/// `start`, `bot_folder_missing`, so that the chat's history can still be read); `None` for a
/// bot that is gone.
async fn bot_cwd(state: &AppState, bot: BotId) -> serpiff_core::Result<Option<std::path::PathBuf>> {
    crate::blocking_core(&state.service, move |service| {
        Ok(service
            .store()
            .get_bot(bot)?
            .map(|record| service.bot_cwd(&record.folder)))
    })
    .await
}

/// The attachment to the chat of `owner`, once it has somewhere to run. A session still getting
/// its worktree is waited for (it is the terminal's connection that starts the assignment,
/// docs/design.md §42). The worktree is read again after the attach: a chat started in a
/// directory that went to another session meanwhile is stopped and the wait starts over. A bot has
/// its folder at once (docs/design.md §76).
///
/// For an outward connection (`remote`) only the wait for the worktree is raced against the end
/// of the connection's device, listener or setting; once attached, an end that has come is
/// noticed at once and the attachment is detached, so no subscriber is left in the hub.
async fn connect(
    state: &AppState,
    owner: ChatOwner,
    chat: ChatId,
    open: bool,
    remote: &Option<RemoteSocketCancel>,
) -> Result<(crate::claude_chat::Connection, std::path::PathBuf), Message> {
    for _ in 0..ATTACH_ATTEMPTS {
        let cwd = match owner {
            ChatOwner::Session(id) => {
                // The user's own connect counts as opening the session and starts the
                // assignment it needs.
                if open && let Err(e) = crate::slot_assignment::touch_and_info(state, id).await {
                    return Err(close(CLOSE_SPAWN_FAILED, &e.to_string()));
                }
                let waited = tokio::select! {
                    biased;
                    () = state.shutdown.cancelled() => {
                        return Err(close(CLOSE_GOING_AWAY, "server shutting down"));
                    }
                    () = remote_ended(remote) => return Err(remote_closed(state)),
                    waited = wait_for_worktree(state, id, open, None) => waited,
                };
                match waited {
                    Ok(cwd) => cwd,
                    Err(failed) => {
                        return Err(match failed {
                            WaitFailed::Shutdown => close(CLOSE_GOING_AWAY, "server shutting down"),
                            WaitFailed::TimedOut => {
                                close(CLOSE_SPAWN_FAILED, "Preparing the worktree took too long")
                            }
                            WaitFailed::Failed(why) => close(
                                CLOSE_SPAWN_FAILED,
                                &format!("Could not prepare the worktree: {why}"),
                            ),
                            WaitFailed::NoWorktree => {
                                close(CLOSE_SPAWN_FAILED, "The session has no worktree")
                            }
                            WaitFailed::Missing => {
                                close(CLOSE_SPAWN_FAILED, "The session's worktree is missing")
                            }
                            WaitFailed::Other(why) => close(CLOSE_SPAWN_FAILED, &why),
                        });
                    }
                }
            }
            ChatOwner::Bot(bot) => match bot_cwd(state, bot).await {
                Ok(Some(cwd)) => cwd,
                // Not retried by the web (1011): the bot is gone.
                Ok(None) => return Err(close(CLOSE_SPAWN_FAILED, "The bot was deleted")),
                Err(e) => {
                    tracing::warn!(error = %e, bot_id = bot.0, "failed to read the bot");
                    return Err(close(CLOSE_TRY_AGAIN, "Could not read the bot"));
                }
            },
            ChatOwner::Standalone(id) => match standalone_cwd(state, id).await {
                Ok(Some(cwd)) => cwd,
                // Not retried by the web (1011): the chat is gone.
                Ok(None) => return Err(close(CLOSE_SPAWN_FAILED, "The chat was deleted")),
                Err(e) => {
                    tracing::warn!(error = %e, standalone_id = id.0, "failed to read the chat");
                    return Err(close(CLOSE_TRY_AGAIN, "Could not read the chat"));
                }
            },
        };
        // An end that came during the wait: not attached at all, which would close the desktop's
        // subscriber (Replaced) for nothing.
        if remote.as_ref().is_some_and(|r| r.is_cancelled()) {
            return Err(remote_closed(state));
        }
        let conn = match state.claude_chat.attach(owner, chat, &cwd).await {
            Ok(conn) => conn,
            Err(e) if e.downcast_ref::<crate::claude_chat::ChatClosed>().is_some() => {
                // A standalone chat is never closed but by its deletion (docs/design.md §104).
                return Err(close(
                    CLOSE_SPAWN_FAILED,
                    if matches!(owner, ChatOwner::Standalone(_)) {
                        "The chat was deleted"
                    } else {
                        "The chat was closed"
                    },
                ));
            }
            Err(e) => {
                tracing::warn!(error = %e, ?owner, "failed to attach the Claude chat");
                return Err(close(CLOSE_SPAWN_FAILED, &format!("failed to attach: {e}")));
            }
        };
        if remote.as_ref().is_some_and(|r| r.is_cancelled()) {
            state.claude_chat.detach(owner, chat, conn.id);
            return Err(remote_closed(state));
        }
        match is_worktree(state, owner, &cwd).await {
            Worktree::Same => return Ok((conn, cwd)),
            // Attached at a path that is not the real one any more: again, at the new one.
            Worktree::Changed => {
                state.claude_chat.detach(owner, chat, conn.id);
            }
            Worktree::Moved => {
                state.claude_chat.detach(owner, chat, conn.id);
                match owner {
                    ChatOwner::Bot(_) => {
                        return Err(close(CLOSE_SPAWN_FAILED, "The bot was deleted"));
                    }
                    ChatOwner::Standalone(_) => {
                        return Err(close(CLOSE_SPAWN_FAILED, "The chat was deleted"));
                    }
                    ChatOwner::Session(_) => {}
                }
                state.claude_chat.discard_session(owner).await;
            }
            // Not known to be wrong: the chat is left as it is.
            Worktree::Unknown => {
                state.claude_chat.detach(owner, chat, conn.id);
                return Err(close(
                    CLOSE_TRY_AGAIN,
                    match owner {
                        ChatOwner::Session(_) => "Could not read the session's worktree",
                        ChatOwner::Bot(_) => "Could not read the bot",
                        ChatOwner::Standalone(_) => "Could not read the chat",
                    },
                ));
            }
        }
    }
    Err(close(
        CLOSE_SPAWN_FAILED,
        match owner {
            ChatOwner::Session(_) => "The session's worktree kept changing",
            ChatOwner::Bot(_) => "The bot kept changing",
            ChatOwner::Standalone(_) => "The chat kept changing",
        },
    ))
}

/// The close frame of an outward connection whose end has come: 1008, or 1001 when the whole
/// server is going down (which cancels the listener's token as well).
fn remote_closed(state: &AppState) -> Message {
    if state.shutdown.is_cancelled() {
        close(CLOSE_GOING_AWAY, "server shutting down")
    } else {
        close(CLOSE_POLICY, "remote access ended")
    }
}

/// The error event of a message the outward connection may not send (docs/design.md §98).
fn remote_refusal(message: &str) -> Message {
    let error = ServerEvent::Error {
        status: 403,
        code: "remote_forbidden".to_string(),
        message: message.to_string(),
    };
    let json = serde_json::to_string(&error).expect("an event serializes");
    Message::Text(json.into())
}

/// What an outward connection may not send (docs/design.md §98): rewinding (§61), and
/// attachments (§63). The connection stays open.
fn remote_refused(message: &ClientMessage) -> Option<&'static str> {
    match message {
        ClientMessage::RewindPreview { .. } | ClientMessage::Rewind { .. } => {
            Some("Rewinding is not available over remote access.")
        }
        ClientMessage::Send { attachments, .. } if !attachments.is_empty() => {
            Some("Attachments are not available over remote access.")
        }
        _ => None,
    }
}

/// Resolves when an outward connection's device or listener is gone; never for a
/// connection from the main listener.
async fn remote_ended(remote: &Option<RemoteSocketCancel>) {
    match remote {
        Some(remote) => remote.cancelled().await,
        None => std::future::pending().await,
    }
}

/// The WebSocket loop of a chat of `owner` (a session's, or a bot's, docs/design.md §76).
/// `remote` is set for a connection that came in on the outward listener (docs/design.md §98):
/// what it may send is narrower, and it is closed (1008; the chat itself runs on, as when the
/// desktop's connection closes) when its device is revoked, or the listener closes.
pub(super) async fn serve_socket(
    socket: WebSocket,
    state: AppState,
    owner: ChatOwner,
    chat: ChatId,
    open: bool,
    remote: Option<RemoteSocketCancel>,
) {
    let (mut sink, mut stream) = socket.split();
    // Waiting for the worktree (a session still getting one) can take long: `connect` ends an
    // outward connection meanwhile too.
    let connected = connect(&state, owner, chat, open, &remote).await;
    let (mut conn, cwd) = match connected {
        Ok(connected) => connected,
        Err(frame) => {
            let _ = sink.send(frame).await;
            return;
        }
    };
    let command = state.service.config().suggestions.command.clone();

    loop {
        tokio::select! {
            // Not `biased`: while the chat's output keeps coming, the client's messages (Stop,
            // interrupt, a permission's answer) must still be read. The server's own shutdown
            // cancels the listener's token too, but `remote_closed` picks 1001 when the
            // shutdown is cancelled, so whichever branch wins, it is told as going away.
            _ = state.shutdown.cancelled() => {
                let _ = sink.send(close(CLOSE_GOING_AWAY, "server shutting down")).await;
                break;
            }
            () = remote_ended(&remote) => {
                let _ = sink.send(remote_closed(&state)).await;
                break;
            }
            out = conn.rx.recv() => match out {
                Some(json) => {
                    if sink.send(Message::Text(json.into())).await.is_err() {
                        break;
                    }
                }
                // Either a newer connection took over or the chat was stopped.
                None => {
                    let frame = match conn.close_reason() {
                        Some(CloseReason::Replaced) => {
                            close(CLOSE_REPLACED, "replaced by another connection")
                        }
                        // Not retried by the web by itself (1011): a reconnect
                        // would take a worktree back from someone else.
                        Some(CloseReason::Released) => {
                            close(CLOSE_SPAWN_FAILED, "The worktree was given to another session")
                        }
                        // Not retried by the web by itself either (1011): the
                        // chat is gone (docs/design.md §59).
                        Some(CloseReason::Closed) => close(
                            CLOSE_SPAWN_FAILED,
                            if matches!(owner, ChatOwner::Standalone(_)) {
                                "The chat was deleted"
                            } else {
                                "The chat was closed"
                            },
                        ),
                        Some(CloseReason::Lagged) => close(CLOSE_LAGGED, "too slow"),
                        None => close(CLOSE_GOING_AWAY, "chat stopped"),
                    };
                    let _ = sink.send(frame).await;
                    break;
                }
            },
            message = stream.next() => match message {
                Some(Ok(Message::Text(text))) => {
                    // A `send` with attachments is tens of MB: the text is
                    // dropped before the hub works on what was parsed from it.
                    let parsed = serde_json::from_str::<ClientMessage>(&text);
                    drop(text);
                    match parsed {
                        Ok(message) => {
                            if remote.is_some()
                                && let Some(why) = remote_refused(&message)
                            {
                                if sink.send(remote_refusal(why)).await.is_err() {
                                    break;
                                }
                                continue;
                            }
                            // A bot or a chat whose folder is not there has no commands: nothing is
                            // started for them (the chat's history can still be read).
                            if matches!(message, ClientMessage::ListCommands)
                                && matches!(owner, ChatOwner::Bot(_) | ChatOwner::Standalone(_))
                            {
                                let here = crate::blocking_core(&state.service, move |s| {
                                    match owner {
                                        ChatOwner::Bot(bot) => s.bot_folder_location(bot),
                                        ChatOwner::Standalone(id) => {
                                            s.standalone_folder_location(id)
                                        }
                                        ChatOwner::Session(_) => Ok(None),
                                    }
                                })
                                .await;
                                if !matches!(here, Ok(Some(_))) {
                                    let none = ServerEvent::Commands { commands: None };
                                    let json = serde_json::to_string(&none)
                                        .expect("an event serializes");
                                    if sink.send(Message::Text(json.into())).await.is_err() {
                                        break;
                                    }
                                    continue;
                                }
                            }
                            // A process starts in the directory read at the
                            // attach: it must still be the session's.
                            if matches!(
                                message,
                                ClientMessage::Start { .. } | ClientMessage::ListCommands
                            ) {
                                match is_worktree(&state, owner, &cwd).await {
                                    Worktree::Same => {}
                                    // Reconnect (1013): a bot's chat made at a path that is now
                                    // another would be taken for stale at the next attach and
                                    // its running conversation discarded.
                                    Worktree::Changed => {
                                        // A start carries the reader's first message: it is
                                        // refused with an error first (as `worktree_unreadable`
                                        // is), so the web puts the text back in the box.
                                        if matches!(message, ClientMessage::Start { .. }) {
                                            let error = ServerEvent::Error {
                                                status: 503,
                                                code: "worktree_unreadable".to_string(),
                                                message: match owner {
                                                    ChatOwner::Standalone(_) => {
                                                        "The chat's folder is now read at another path."
                                                    }
                                                    _ => "The bot's folder is now read at another path.",
                                                }
                                                .to_string(),
                                            };
                                            let json = serde_json::to_string(&error)
                                                .expect("an event serializes");
                                            if sink.send(Message::Text(json.into())).await.is_err()
                                            {
                                                break;
                                            }
                                        }
                                        let _ = sink
                                            .send(close(
                                                CLOSE_TRY_AGAIN,
                                                match owner {
                                                    ChatOwner::Standalone(_) => {
                                                        "The chat's folder is now read at another path"
                                                    }
                                                    _ => "The bot's folder is now read at another path",
                                                },
                                            ))
                                            .await;
                                        break;
                                    }
                                    // No commands of a worktree that is not the
                                    // session's (docs/design.md §73); the
                                    // connection stays.
                                    Worktree::Moved | Worktree::Unknown
                                        if matches!(message, ClientMessage::ListCommands) =>
                                    {
                                        let none = ServerEvent::Commands { commands: None };
                                        let json = serde_json::to_string(&none)
                                            .expect("an event serializes");
                                        if sink.send(Message::Text(json.into())).await.is_err() {
                                            break;
                                        }
                                        continue;
                                    }
                                    Worktree::Moved => {
                                        let _ = sink
                                            .send(close(
                                                CLOSE_SPAWN_FAILED,
                                                match owner {
                                                    ChatOwner::Session(_) => "The worktree changed",
                                                    ChatOwner::Bot(_) => "The bot was deleted",
                                                    ChatOwner::Standalone(_) => "The chat was deleted",
                                                },
                                            ))
                                            .await;
                                        break;
                                    }
                                    // Only this start is refused; the connection
                                    // stays.
                                    Worktree::Unknown => {
                                        let error = ServerEvent::Error {
                                            status: 503,
                                            code: "worktree_unreadable".to_string(),
                                            message: "Could not read the session's worktree."
                                                .to_string(),
                                        };
                                        let json = serde_json::to_string(&error)
                                            .expect("an event serializes");
                                        if sink.send(Message::Text(json.into())).await.is_err() {
                                            break;
                                        }
                                        continue;
                                    }
                                }
                            }
                            // A standalone chat has one conversation for good: there is no
                            // "new conversation" (docs/design.md §104), so `stop`, which ends
                            // it, is refused. The connection stays.
                            if matches!(
                                (owner, &message),
                                (ChatOwner::Standalone(_), ClientMessage::Stop)
                            ) {
                                let error = ServerEvent::Error {
                                    status: 400,
                                    code: "invalid_chat".to_string(),
                                    message: "A chat has one conversation; start another chat instead."
                                        .to_string(),
                                };
                                let json =
                                    serde_json::to_string(&error).expect("an event serializes");
                                if sink.send(Message::Text(json.into())).await.is_err() {
                                    break;
                                }
                                continue;
                            }
                            state.claude_chat.handle(owner, chat, conn.id, message, &command).await;
                        }
                        Err(_) => {
                            tracing::debug!(?owner, "ignoring an invalid Claude chat message");
                        }
                    }
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Binary(_))) => {}
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
            },
        }
    }
    state.claude_chat.detach(owner, chat, conn.id);
}

/// Response of `GET /api/claude/usage` (docs/design.md §60).
#[derive(Debug, Serialize)]
pub(crate) struct UsageResponse {
    windows: Vec<UsageWindowJson>,
    /// RFC 3339 (UTC); `null` until something arrived.
    received_at: Option<String>,
}

#[derive(Debug, Serialize)]
struct UsageWindowJson {
    key: String,
    utilization: f64,
    resets_at: String,
    status: String,
}

/// `GET /api/claude/usage`: the plan's usage windows last seen in a Claude
/// chat's `rate_limit_event`. Whether one has been reset is for the web to
/// tell (against its clock).
pub(crate) async fn usage(State(state): State<AppState>) -> Json<UsageResponse> {
    let (windows, received_at) = state.claude_chat.usage().ordered();
    Json(UsageResponse {
        windows: windows
            .into_iter()
            .map(|w| UsageWindowJson {
                key: w.key,
                utilization: w.utilization,
                resets_at: format_rfc3339(w.resets_at),
                status: w.status,
            })
            .collect(),
        received_at: received_at.map(format_rfc3339),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_outward_connection_may_not_rewind_or_attach() {
        let parse = |json: &str| serde_json::from_str::<ClientMessage>(json).unwrap();
        for json in [
            r#"{"type":"rewind_preview","user_message_id":"u"}"#,
            r#"{"type":"rewind","user_message_id":"u","files":true}"#,
            r#"{"type":"send","text":"x","attachments":[{"name":"a.png","media_type":"image/png","data":"AAAA"}]}"#,
        ] {
            assert!(remote_refused(&parse(json)).is_some(), "{json}");
        }
        for json in [
            r#"{"type":"send","text":"x"}"#,
            r#"{"type":"stop"}"#,
            r#"{"type":"permission","request_id":"r","allow":true}"#,
        ] {
            assert!(remote_refused(&parse(json)).is_none(), "{json}");
        }
    }

    #[test]
    fn an_outward_connection_has_a_small_message_limit() {
        assert_eq!(message_limit(false), MAX_MESSAGE_BYTES);
        assert_eq!(message_limit(true), 1024 * 1024);
    }
}
