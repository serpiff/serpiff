//! `GET /api/sessions/{id}/terminal` (docs/design.md §27, Issues #415 and
//! #959): a WebSocket onto one of the session's shells (`?shell=`), and
//! `GET` / `PUT /api/sessions/{id}/terminals`, the tabs and panes the shells
//! are arranged in (those two start no shell, so they need no startup token
//! beyond what `/api` asks).
//!
//! The route starts a shell, so it is stricter than the rest of `/api/*`:
//! it is refused outright unless the server has a startup token, and it
//! checks `Host` (DNS rebinding) and `Origin` (Cross-Site WebSocket
//! Hijacking — a browser's WebSocket handshake gets no CORS preflight, so the
//! `X-Serpiff-*` header scheme does not protect it) itself. The token is
//! checked by `auth::require_token`, from `?token=`, before this runs.

use axum::extract::State;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};

use serpiff_core::session::WorktreeStatus;
use serpiff_core::store::SessionId;

use crate::blocking;
use crate::error::{ApiError, AppJson, AppPath, AppQuery};
use crate::same_origin::is_loopback_host;
use crate::slot_assignment::{WaitFailed, wait_for_worktree};
use crate::state::AppState;
use crate::terminal::{AttachError, LayoutError, Out, ShellState};
use crate::terminal_layout::{Layout, valid_id};

/// WebSocket close code for "another connection took this terminal over".
pub(super) const CLOSE_REPLACED: u16 = 4001;
/// WebSocket close code (RFC 6455 "going away").
pub(super) const CLOSE_GOING_AWAY: u16 = 1001;
/// The shell could not be started.
pub(super) const CLOSE_SPAWN_FAILED: u16 = 1011;

/// A control message from the web (a text frame).
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Control {
    Resize { cols: u16, rows: u16 },
    Restart,
}

/// Query of the terminal route. `shell` is the shell id in the session's
/// layout (docs/design.md §27 "タブと分割"). `open=1` marks a connection the user asked for
/// (a click): it touches the session and starts a worktree assignment when the
/// session has none. Without it (the web's automatic reconnects) a connection
/// only waits (docs/design.md §42).
#[derive(Debug, Default, Deserialize)]
pub(crate) struct TerminalQuery {
    #[serde(default)]
    shell: Option<String>,
    #[serde(default)]
    open: Option<String>,
}

pub(crate) async fn terminal(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<TerminalQuery>,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response, ApiError> {
    if state.auth_token.is_none() {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "the terminal needs a startup token (start with `serve --token`)",
        )
        .with_code("token_required"));
    }
    check_host_and_origin(&headers)?;
    let shell = q
        .shell
        .filter(|shell| valid_id(shell))
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "`shell` is missing or malformed"))?;

    let id = SessionId(id);
    let (status, _) =
        blocking(&state.service, move |service| service.worktree_location(id)).await?;
    if status == WorktreeStatus::Missing {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "the session's worktree is missing",
        ));
    }
    // No shell is started outside the layout (the web reads it first).
    if !state.terminal.has_shell(id, &shell).await {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "the shell is not in the terminal layout",
        ));
    }
    // A session still getting its worktree (docs/design.md §42) is waited
    // for after the upgrade, where the web can be told; the directory is read
    // there.
    let upgrade = upgrade.map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e.to_string()))?;
    Ok(upgrade
        .on_upgrade(move |socket| {
            serve_socket(socket, state, id, shell, q.open.as_deref() == Some("1"))
        })
        .into_response())
}

/// `Host`'s host name must be loopback (any port), and `Origin` must be
/// exactly `http://` + `Host` — a request without an `Origin` is refused too.
pub(super) fn check_host_and_origin(headers: &HeaderMap) -> Result<(), ApiError> {
    let forbidden = |message: &str| ApiError::new(StatusCode::FORBIDDEN, message);
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| forbidden("missing Host header"))?;
    if !is_loopback_host(host) {
        return Err(forbidden("Host is not a loopback address"));
    }
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| forbidden("missing Origin header"))?;
    if origin != format!("http://{host}") {
        return Err(forbidden("Origin does not match Host"));
    }
    Ok(())
}

/// How many times the connection tries again when the session's worktree
/// changes between reading its directory and starting the shell in it (the
/// session lost its slot meanwhile, docs/design.md §42).
const ATTACH_ATTEMPTS: usize = 3;

/// Why [`connect`] has no connection.
enum NotConnected {
    /// Close the socket with this frame.
    Close(Message),
    /// The client is gone: nothing to send.
    Gone,
}

/// Takes in what the client sends while the connection waits for its
/// worktree: the last `resize` is kept for after the attach, other input is
/// dropped, and a close (or a broken socket) is `false`.
fn absorb(message: Option<Result<Message, axum::Error>>, size: &mut Option<(u16, u16)>) -> bool {
    match message {
        Some(Ok(Message::Text(text))) => {
            if let Ok(Control::Resize { cols, rows }) = serde_json::from_str(&text)
                && cols > 0
                && rows > 0
            {
                *size = Some((cols, rows));
            }
            true
        }
        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => false,
        Some(Ok(_)) => true,
    }
}

/// [`wait_for_worktree`] while reading the socket, so a client that goes away
/// ends the wait (and a dead connection starts nothing). `Gone` also when it
/// had already closed before the wait began.
async fn wait_polling(
    sink: &mut (impl SinkExt<Message> + Unpin),
    state: &AppState,
    stream: &mut (impl futures_util::Stream<Item = Result<Message, axum::Error>> + Unpin),
    id: SessionId,
    opened: bool,
    size: &mut Option<(u16, u16)>,
) -> Result<std::path::PathBuf, NotConnected> {
    use futures_util::FutureExt;
    // What the client already sent or closed, before anything is started.
    while let Some(message) = stream.next().now_or_never() {
        if !absorb(message, size) {
            return Err(NotConnected::Gone);
        }
    }
    // Told the first time the wait sees the worktree being prepared, whenever
    // that is (the assignment may begin only after the socket, §42).
    let (preparing_tx, mut preparing_rx) = tokio::sync::oneshot::channel();
    let wait = wait_for_worktree(state, id, opened, Some(preparing_tx));
    tokio::pin!(wait);
    let mut told = false;
    let waited = loop {
        tokio::select! {
            result = &mut wait => break result,
            tell = &mut preparing_rx, if !told => {
                told = true;
                if tell.is_ok() {
                    let _ = sink
                        .send(Message::Text(
                            serde_json::json!({ "type": "preparing" }).to_string().into(),
                        ))
                        .await;
                }
            }
            message = stream.next() => {
                if !absorb(message, size) {
                    return Err(NotConnected::Gone);
                }
            }
        }
    };
    let closed = |reason: &str| NotConnected::Close(close(CLOSE_SPAWN_FAILED, reason));
    waited.map_err(|e| match e {
        WaitFailed::Shutdown => {
            NotConnected::Close(close(CLOSE_GOING_AWAY, "server shutting down"))
        }
        WaitFailed::TimedOut => closed("Preparing the worktree took too long"),
        WaitFailed::Failed(why) => closed(&format!("Could not prepare the worktree: {why}")),
        WaitFailed::NoWorktree => closed("The session has no worktree"),
        WaitFailed::Missing => closed("The session's worktree is missing"),
        WaitFailed::Other(why) => closed(&why),
    })
}

/// The connection to the session's terminal, once the session has a
/// worktree. While it is being assigned the socket is told
/// (`{"type":"preparing"}`, ignored by a web that does not know it) and the
/// wait goes on until it ends. `open` (`?open=1`, the user's own connect)
/// touches the session and starts the assignment; without it the connection
/// waits for one under way (or, for an unassigned session, for one to begin
/// for a few seconds) and starts none (§42).
async fn connect(
    sink: &mut (impl SinkExt<Message> + Unpin),
    stream: &mut (impl futures_util::Stream<Item = Result<Message, axum::Error>> + Unpin),
    state: &AppState,
    id: SessionId,
    shell: &str,
    open: bool,
) -> Result<(crate::terminal::Connection, Option<(u16, u16)>), NotConnected> {
    let location = |state: &AppState| {
        let service = std::sync::Arc::clone(&state.service);
        async move { crate::blocking_core(&service, move |service| service.worktree_location(id)).await }
    };
    let mut size = None;
    for _ in 0..ATTACH_ATTEMPTS {
        // The user's own connect: counts as opening the session (so it is not
        // the least recently opened one) and starts the assignment it needs.
        if open && let Err(e) = crate::slot_assignment::touch_and_info(state, id).await {
            return Err(NotConnected::Close(close(
                CLOSE_SPAWN_FAILED,
                &e.to_string(),
            )));
        }
        // A session that has its worktree attaches at once, with whatever
        // the client already sent left in the socket for the loop; only a
        // wait reads (and drops) the client's input.
        let cwd = match location(state).await {
            Ok((WorktreeStatus::Ok | WorktreeStatus::Stale, path)) => path,
            _ => wait_polling(sink, state, stream, id, open, &mut size).await?,
        };
        let conn = match state.terminal.attach(id, shell, &cwd).await {
            Ok(conn) => conn,
            // Taken out of the layout (or the layout dropped) since the
            // upgrade; not retried by the web by itself.
            Err(AttachError::NotInLayout) => {
                return Err(NotConnected::Close(close(
                    CLOSE_SPAWN_FAILED,
                    "The terminal was closed",
                )));
            }
            Err(e) => {
                tracing::warn!(error = %e, session_id = id.0, "failed to start the terminal shell");
                return Err(NotConnected::Close(close(
                    CLOSE_SPAWN_FAILED,
                    &format!("failed to start the shell: {e}"),
                )));
            }
        };
        // The session may have lost its slot between reading the directory
        // and the shell starting in it: that shell is in someone else's
        // checkout, so it goes and the wait starts over.
        match location(state).await {
            Ok((WorktreeStatus::Ok | WorktreeStatus::Stale, now)) if now == cwd => {
                return Ok((conn, size));
            }
            _ => {
                state.terminal.detach(&conn);
                state.terminal.discard_shell(id, shell, &conn).await;
            }
        }
    }
    Err(NotConnected::Close(close(
        CLOSE_SPAWN_FAILED,
        "The session's worktree kept changing",
    )))
}

async fn serve_socket(
    socket: WebSocket,
    state: AppState,
    id: SessionId,
    shell: String,
    open: bool,
) {
    let (mut sink, mut stream) = socket.split();
    let (mut conn, size) = match connect(&mut sink, &mut stream, &state, id, &shell, open).await {
        Ok(connected) => connected,
        Err(NotConnected::Close(frame)) => {
            let _ = sink.send(frame).await;
            return;
        }
        Err(NotConnected::Gone) => return,
    };
    if let Some((cols, rows)) = size {
        state.terminal.resize(id, &shell, conn.id, cols, rows);
    }

    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => {
                let _ = sink.send(close(CLOSE_GOING_AWAY, "server shutting down")).await;
                break;
            }
            out = conn.recv() => {
                let message = match out {
                    Some(Out::Data(bytes)) => Message::Binary(bytes.into()),
                    Some(Out::Replayed) => Message::Text(
                        serde_json::json!({ "type": "replayed" }).to_string().into(),
                    ),
                    Some(Out::Exited { code }) => Message::Text(
                        serde_json::json!({ "type": "exited", "code": code }).to_string().into(),
                    ),
                    // Either a newer connection took over or the terminal was
                    // stopped (session deleted).
                    None => {
                        let close = if conn.was_replaced() {
                            close(CLOSE_REPLACED, "replaced by another connection")
                        } else if conn.was_released() {
                            // Not retried by the web by itself (1011): a
                            // reconnect would take a worktree back from
                            // someone else.
                            close(CLOSE_SPAWN_FAILED, "The worktree was given to another session")
                        } else {
                            close(CLOSE_GOING_AWAY, "terminal stopped")
                        };
                        let _ = sink.send(close).await;
                        break;
                    }
                };
                if sink.send(message).await.is_err() {
                    break;
                }
            }
            message = stream.next() => match message {
                Some(Ok(Message::Binary(bytes))) => {
                    state.terminal.input(id, &shell, conn.id, bytes.to_vec());
                }
                Some(Ok(Message::Text(text))) => match serde_json::from_str::<Control>(&text) {
                    Ok(Control::Resize { cols, rows }) if cols > 0 && rows > 0 => {
                        state.terminal.resize(id, &shell, conn.id, cols, rows);
                    }
                    Ok(Control::Restart) => {
                        if let Err(e) = state.terminal.restart(id, &shell, conn.id).await {
                            tracing::warn!(error = %e, session_id = id.0, "failed to restart the terminal shell");
                            let _ = sink
                                .send(close(
                                    CLOSE_SPAWN_FAILED,
                                    &format!("failed to start the shell: {e}"),
                                ))
                                .await;
                            break;
                        }
                    }
                    Ok(Control::Resize { .. }) | Err(_) => {
                        tracing::debug!(session_id = id.0, "ignoring an invalid terminal control message");
                    }
                },
                // axum answers pings itself.
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
            },
        }
    }
    state.terminal.detach(&conn);
}

/// The body of `GET /api/sessions/{id}/terminals`.
#[derive(Debug, Serialize)]
pub(crate) struct TerminalsResponse {
    layout: Layout,
    shells: std::collections::BTreeMap<String, ShellStatus>,
}

#[derive(Debug, Serialize)]
pub(crate) struct ShellStatus {
    state: ShellState,
}

/// 404 for a session that does not exist.
async fn require_session(state: &AppState, id: SessionId) -> Result<(), ApiError> {
    super::load_session(state, id).await?;
    Ok(())
}

fn layout_error(e: LayoutError) -> ApiError {
    match e {
        LayoutError::Refused => ApiError::new(
            StatusCode::CONFLICT,
            "the session's terminal is being stopped",
        ),
        LayoutError::Invalid(why) => ApiError::new(StatusCode::BAD_REQUEST, why),
        LayoutError::Unavailable => ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "the terminal host is not available",
        ),
    }
}

pub(crate) async fn get_terminals(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<axum::Json<TerminalsResponse>, ApiError> {
    let id = SessionId(id);
    require_session(&state, id).await?;
    let (layout, states) = state.terminal.layout(id).await.map_err(layout_error)?;
    let shells = states
        .into_iter()
        .map(|(shell, state)| (shell, ShellStatus { state }))
        .collect();
    Ok(axum::Json(TerminalsResponse { layout, shells }))
}

pub(crate) async fn put_terminals(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(layout): AppJson<Layout>,
) -> Result<StatusCode, ApiError> {
    let id = SessionId(id);
    require_session(&state, id).await?;
    state
        .terminal
        .put_layout(id, layout)
        .await
        .map_err(layout_error)?;
    Ok(StatusCode::NO_CONTENT)
}

/// A close frame's payload is at most 125 bytes (2 for the code), and a longer
/// reason makes the peer fail the frame as a protocol error and see no code at
/// all; spawn errors carry paths, so the reason is cut on a character boundary.
pub(super) fn close(code: u16, reason: &str) -> Message {
    let mut end = reason.len().min(123);
    while !reason.is_char_boundary(end) {
        end -= 1;
    }
    Message::Close(Some(CloseFrame {
        code,
        reason: reason[..end].to_string().into(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reason(message: Message) -> String {
        match message {
            Message::Close(Some(frame)) => frame.reason.to_string(),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn close_reason_is_cut_within_the_frame_limit_on_a_char_boundary() {
        assert_eq!(reason(close(1011, "short")), "short");
        let ascii = "a".repeat(200);
        assert_eq!(reason(close(1011, &ascii)).len(), 123);
        // 3-byte characters: 123 is a boundary; 122 + 1 would split one.
        let wide = "あ".repeat(100);
        assert_eq!(reason(close(1011, &wide)).len(), 123);
        let offset = format!("a{}", "あ".repeat(100));
        let cut = reason(close(1011, &offset));
        assert_eq!(cut.len(), 121);
        assert!(offset.starts_with(&cut));
    }
}
