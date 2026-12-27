//! JSON-RPC message framing and a minimal client for the LSP wire protocol.
//!
//! Framing (`Content-Length: N\r\n\r\n` + a JSON body) is two free
//! functions, `encode_frame` (a whole frame in one buffer) and [`read_frame`]
//! (generic over `AsyncBufRead`). Keeping the reader generic (rather than
//! tied to a child process's pipes) means the framing itself can be unit
//! tested by driving a [`tokio::io::duplex`] pair, without spawning gopls.
//!
//! [`Client`] is a small JSON-RPC 2.0 layer on top: a background task owns
//! the read half and demultiplexes incoming frames by `id`, and a second
//! task is the only writer, writing queued frames in order (docs/design.md
//! §8 "プロセス"). So many callers can share one `Client` (it's cheap to
//! `Clone`, all fields are `Arc`s or channel handles) and issue concurrent
//! requests without stepping on each other. We don't use an
//! existing LSP client crate (e.g. `async-lsp`) for this — the plan
//! deliberately keeps it small: three request methods, no dynamic
//! registration, no workspace edits.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio::sync::{mpsc, oneshot};

use crate::error::{Error, Result};

/// The largest `Content-Length` we'll believe. gopls never sends anything
/// remotely this large for the three methods this crate uses; a value past
/// this is treated as a protocol error rather than an invitation to
/// `vec![0u8; len]` an attacker- or bug-controlled amount of memory.
const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;

/// Encodes one JSON-RPC message as a whole LSP frame: a `Content-Length`
/// header followed by `value`'s compact JSON encoding, in one buffer.
/// `Content-Type` is never emitted — the spec makes it optional and gopls
/// doesn't require it.
fn encode_frame(value: &Value) -> Result<Vec<u8>> {
    let body = serde_json::to_vec(value)
        .map_err(|e| Error::Protocol(format!("failed to encode json-rpc message: {e}")))?;
    let header = format!("Content-Length: {}\r\n\r\n", body.len());
    let mut frame = Vec::with_capacity(header.len() + body.len());
    frame.extend_from_slice(header.as_bytes());
    frame.extend_from_slice(&body);
    Ok(frame)
}

/// Test helper: `encode_frame` + `write_encoded`, for driving a bare
/// `duplex` pair.
#[cfg(test)]
pub(crate) async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    value: &Value,
) -> Result<()> {
    let frame = encode_frame(value)?;
    write_encoded(writer, &frame).await
}

/// Writes one already-encoded frame (see `encode_frame`) and flushes.
///
/// Not cancel-safe, and doesn't need to be: [`Client`]'s writer task is the
/// only caller on a live connection, and nothing ever drops it mid-write
/// (callers hand it whole frames through a channel; docs/design.md §8
/// "プロセス").
async fn write_encoded<W: AsyncWrite + Unpin>(writer: &mut W, frame: &[u8]) -> Result<()> {
    writer.write_all(frame).await?;
    writer.flush().await?;
    Ok(())
}

/// Reads one JSON-RPC message off `reader`: a `Content-Length` header (any
/// other header, e.g. `Content-Type`, is skipped), a blank line, then
/// exactly that many bytes of JSON body.
///
/// Returns `Ok(None)` at a clean EOF exactly at a message boundary (the
/// peer closed the stream between messages, e.g. the process exited);
/// anything else missing or malformed — no `Content-Length`, a header
/// section cut off mid-line, a body shorter than declared — is
/// [`Error::Protocol`], since by then we're mid-frame and can't tell
/// whether the peer is just slow or genuinely gone.
pub(crate) async fn read_frame<R: AsyncBufRead + Unpin>(reader: &mut R) -> Result<Option<Value>> {
    let mut content_length: Option<usize> = None;
    let mut saw_any_header_bytes = false;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            if !saw_any_header_bytes {
                return Ok(None);
            }
            return Err(Error::Protocol(
                "unexpected eof while reading headers".into(),
            ));
        }
        saw_any_header_bytes = true;
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            break; // blank line: end of headers
        }
        // Header names are case-insensitive per RFC 2616 (which the LSP spec
        // defers to for framing); gopls always sends `Content-Length`, but a
        // future/other server sending `content-length` shouldn't be treated
        // as having sent no length at all.
        if let Some((name, value)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-length")
        {
            let value = value.trim();
            let len: usize = value
                .parse()
                .map_err(|_| Error::Protocol(format!("bad Content-Length: {value:?}")))?;
            if len > MAX_FRAME_BYTES {
                return Err(Error::Protocol(format!(
                    "Content-Length {len} exceeds the {MAX_FRAME_BYTES}-byte limit"
                )));
            }
            content_length = Some(len);
        }
        // any other header (Content-Type, ...) is ignored, per the plan.
    }
    let len =
        content_length.ok_or_else(|| Error::Protocol("missing Content-Length header".into()))?;
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body).await?;
    serde_json::from_slice(&body)
        .map(Some)
        .map_err(|e| Error::Protocol(format!("invalid json body: {e}")))
}

type PendingMap = Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value>>>>>;

/// What the writer task is asked to do, in order (docs/design.md §8
/// "プロセス").
enum WriteCmd {
    /// Write this whole frame. `done`, if present, is told how the write
    /// went; a caller that was dropped meanwhile just doesn't hear it.
    ///
    /// `skippable` marks a request frame: if its caller is already gone
    /// (`done`'s receiver dropped) before the write starts, the frame is not
    /// written, so a long-stuck stdin that recovers is not flooded with
    /// requests nobody waits for. Notifications (whose `didOpen` / `didClose`
    /// the caller has bookkeeping for) and replies are never skipped. A
    /// frame whose write has started is always finished.
    Frame {
        bytes: Vec<u8>,
        done: Option<oneshot::Sender<Result<()>>>,
        skippable: bool,
    },
    /// Drop the write half (Issue #246 re-review "a2'") after everything
    /// queued before this, then tell `done`.
    Close { done: oneshot::Sender<()> },
}

type WriteTx = mpsc::UnboundedSender<WriteCmd>;

/// A callback invoked, synchronously, for every notification (a message
/// with `method` and no `id`) the server sends. [`crate::server`] uses it for
/// the servers' readiness notifications (docs/design.md §8 "準備中") and for
/// `$/progress` (§8 "言語サーバーの進捗"), so this stays generic (method name + raw params) rather than special-
/// cased to that one method, matching [`dispatch`]'s own existing
/// `tracing::debug!` of every notification regardless of method.
pub(crate) type NotificationHandler = Arc<dyn Fn(&str, &Value) + Send + Sync>;

/// A JSON-RPC 2.0 connection over a spawned process's stdio pair (or, in
/// tests, any `AsyncRead`/`AsyncWrite` pair).
#[derive(Clone)]
pub(crate) struct Client {
    writer: WriteTx,
    pending: PendingMap,
    next_id: Arc<AtomicI64>,
    closed: Arc<AtomicBool>,
}

impl Client {
    /// Spawns two background tasks and returns a handle: the writer task,
    /// which owns `writer` and ends (closing stdin) once every clone of the
    /// returned `Client` is dropped, and the read loop, which holds only a
    /// weak sender to the writer so it doesn't keep it alive. The read
    /// loop runs until `reader` hits EOF or a framing error, at which point
    /// it marks the client closed and fails every request still waiting on
    /// a response. `on_notification`, if given, is delivered every
    /// server-initiated notification (see [`NotificationHandler`]'s own
    /// doc); every call site that doesn't care passes `None`.
    pub(crate) fn spawn_with_notify<R, W>(
        reader: R,
        writer: W,
        on_notification: Option<NotificationHandler>,
    ) -> Client
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (write_tx, write_rx) = mpsc::unbounded_channel();
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));
        tokio::spawn(write_loop(Box::new(writer), write_rx, closed.clone()));

        tokio::spawn(read_loop(
            BufReader::new(reader),
            write_tx.downgrade(),
            pending.clone(),
            closed.clone(),
            on_notification,
        ));

        Client {
            writer: write_tx,
            pending,
            next_id: Arc::new(AtomicI64::new(1)),
            closed,
        }
    }

    /// Sends a request and waits for its response.
    ///
    /// Returns [`Error::Protocol`] if the connection is already closed (or
    /// closes while waiting) rather than hanging forever; a caller wanting
    /// a bounded wait for a merely-slow response should wrap this in
    /// [`tokio::time::timeout`] itself (that's a policy decision —
    /// `request_timeout` — that belongs to `server.rs`, not here). Dropping
    /// the returned future early (exactly what a `tokio::time::timeout`
    /// does on elapse) is safe: the [`PendingGuard`] below removes this
    /// request's entry from `pending` on drop either way, so a timed-out
    /// request doesn't leave its `oneshot::Sender` sitting in the map
    /// forever waiting for a response that may never come.
    pub(crate) async fn request(&self, method: &str, params: Value) -> Result<Value> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(closed_error());
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        {
            // Insert and the closed check must happen under the same lock
            // acquisition as `read_loop`'s own shutdown (store `closed` +
            // drain `pending`): otherwise a request could observe
            // `closed == false` here, then insert *after* `read_loop` has
            // already drained, and sit forever waiting for a response that
            // will never come (nothing left to fail it) instead of erroring
            // out immediately.
            let mut pending = self.pending.lock().unwrap();
            if self.closed.load(Ordering::SeqCst) {
                return Err(closed_error());
            }
            pending.insert(id, tx);
        }
        let _guard = PendingGuard {
            id,
            pending: self.pending.clone(),
        };

        let message = json_rpc_message(Some(json!(id)), method, params);
        self.write(&message, true).await?;

        rx.await.unwrap_or_else(|_| Err(closed_error()))
    }

    /// Sends a notification (no response expected).
    pub(crate) async fn notify(&self, method: &str, params: Value) -> Result<()> {
        let message = json_rpc_message(None, method, params);
        self.write(&message, false).await
    }

    /// Whether the connection has closed (peer EOF or a framing error on
    /// the read side, or a failed write to the server's stdin). `server.rs`
    /// uses this after a `request`/`notify` failure to decide whether the
    /// whole session needs restarting, as
    /// opposed to e.g. a JSON-RPC error response, which doesn't mean the
    /// process died.
    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Hands the whole frame to the writer task and waits until it has been
    /// written. Dropping this future stops the waiting; the queued frame is
    /// still written in full, unless it is skippable (a request) and the
    /// writer hasn't started on it yet, in which case it isn't written at all.
    async fn write(&self, message: &Value, skippable: bool) -> Result<()> {
        let bytes = encode_frame(message)?;
        let (done, written) = oneshot::channel();
        self.writer
            .send(WriteCmd::Frame {
                bytes,
                done: Some(done),
                skippable,
            })
            .map_err(|_| closed_error())?;
        written.await.unwrap_or_else(|_| Err(closed_error()))
    }

    /// Closes the server's stdin by DROPPING the write half (Issue #246
    /// re-review "a2'") — `AsyncWriteExt::shutdown` on a tokio `ChildStdin`
    /// doesn't close the pipe, so the server would never see EOF. A
    /// language server reading EOF on stdin exits; for sourcekit-lsp that's
    /// also what takes its `swift-build`/`swift-frontend` children down
    /// (they run in process groups of their own, out of reach of a group
    /// kill — measured). Goes through the writer queue, so frames queued
    /// before it (an `exit`) are written first; returns once the write half
    /// is dropped. Every later write fails as a closed connection.
    pub(crate) async fn close_input(&self) {
        let (done, closed) = oneshot::channel();
        if self.writer.send(WriteCmd::Close { done }).is_ok() {
            let _ = closed.await;
        }
    }
}

/// Builds a JSON-RPC 2.0 message: `{"jsonrpc": "2.0", "id"?: id, "method":
/// method, "params"?: params}`. `id` is `None` for a notification, `Some`
/// for a request.
///
/// **`params` is omitted entirely — not sent as `"params": null` — when
/// `params` is [`Value::Null`].** Per the JSON-RPC 2.0 spec, `params` is an
/// OPTIONAL member; a method that takes none (`shutdown`, `exit`) should
/// simply not have the key at all. gopls tolerates `"params": null` fine,
/// but TypeScript 7's `tsc --lsp --stdio` does not: it rejects a
/// `params: null` `shutdown` *request* outright (`-32602 "expected no
/// params, got null"`) and silently ignores a `params: null` `exit`
/// *notification* — either way, every `shutdown_session` call
/// (`server.rs`) against it fell through to that function's 5-second
/// `child.wait()` timeout and a hard kill, on every stop/restart (a
/// push-follow restart, a session delete, the app quitting, or a restart
/// racing an in-flight startup holding `start_lock`) — all needlessly,
/// since [`crate::server`] already calls both with `Value::Null` for a
/// server that simply doesn't need any params.
fn json_rpc_message(id: Option<Value>, method: &str, params: Value) -> Value {
    let mut message = serde_json::Map::new();
    message.insert("jsonrpc".to_string(), json!("2.0"));
    if let Some(id) = id {
        message.insert("id".to_string(), id);
    }
    message.insert("method".to_string(), json!(method));
    if !params.is_null() {
        message.insert("params".to_string(), params);
    }
    Value::Object(message)
}

fn closed_error() -> Error {
    Error::Protocol("language server connection closed".into())
}

/// Removes its `id` from `pending` when dropped, whether that's because a
/// response arrived normally (in which case `dispatch` already removed it,
/// and this is a harmless no-op) or because the future awaiting the
/// response was dropped early — see [`Client::request`]'s doc comment.
struct PendingGuard {
    id: i64,
    pending: PendingMap,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.id);
    }
}

/// The only code that writes to the server's stdin: takes queued commands in
/// order, one whole frame at a time. After a failed write it marks the
/// connection closed (before reporting the failure) and stops for good
/// (dropping the receiver, so later sends and queued waiters see a closed
/// connection) rather than continue after a possibly half-written frame.
async fn write_loop(
    mut writer: Box<dyn AsyncWrite + Unpin + Send>,
    mut rx: mpsc::UnboundedReceiver<WriteCmd>,
    closed: Arc<AtomicBool>,
) {
    while let Some(cmd) = rx.recv().await {
        match cmd {
            WriteCmd::Frame {
                bytes,
                done,
                skippable,
            } => {
                if skippable && done.as_ref().is_some_and(|d| d.is_closed()) {
                    continue;
                }
                let outcome = write_encoded(&mut writer, &bytes).await;
                let failed = outcome.is_err();
                if failed {
                    // Before anyone is told about the failure: a caller that
                    // receives the `Err` (e.g. `server.rs`'s readiness
                    // request, which treats an error answer as "ready" only
                    // while `!is_closed()`) must always see `is_closed()`
                    // as true, or a dead connection looks alive for a moment.
                    // `pending` is still drained by the read loop when it
                    // ends.
                    closed.store(true, Ordering::SeqCst);
                }
                if let Some(done) = done {
                    let _ = done.send(outcome);
                } else if let Err(e) = &outcome {
                    tracing::warn!(error = %e, "lsp: failed to reply to server-initiated request");
                }
                if failed {
                    return;
                }
            }
            WriteCmd::Close { done } => {
                drop(writer);
                let _ = done.send(());
                return;
            }
        }
    }
}

/// Reads frames off `reader` until EOF or an error, dispatching each one;
/// on exit, fails every request still waiting in `pending` so no caller
/// hangs forever on a connection that's gone.
async fn read_loop<R: AsyncRead + Unpin>(
    mut reader: BufReader<R>,
    writer: mpsc::WeakUnboundedSender<WriteCmd>,
    pending: PendingMap,
    closed: Arc<AtomicBool>,
    on_notification: Option<NotificationHandler>,
) {
    loop {
        match read_frame(&mut reader).await {
            Ok(Some(message)) => dispatch(message, &writer, &pending, on_notification.as_ref()),
            Ok(None) => break,
            Err(e) => {
                tracing::warn!(error = %e, "lsp: connection read failed, closing");
                break;
            }
        }
    }
    // `closed` is set *and* `pending` drained under the same lock
    // acquisition as `Client::request`'s own closed-check-then-insert, so
    // the two can't interleave (see the comment there): either a request's
    // insert happens before this drain (and gets failed by it), or it
    // happens after (and its own re-check under the lock sees `closed` and
    // fails immediately instead of waiting out `request_timeout`).
    let mut pending = pending.lock().unwrap();
    closed.store(true, Ordering::SeqCst);
    for (_, tx) in pending.drain() {
        let _ = tx.send(Err(closed_error()));
    }
}

/// Routes one incoming JSON-RPC message: a response to one of our own
/// requests (has `id`, no `method`) completes that request's `oneshot`; a
/// notification (`method`, no `id`) is logged and discarded; a request
/// *from* the server (both `id` and `method`) gets a minimal reply so gopls
/// doesn't block waiting on us (we never initiate anything the server would
/// need to ask permission for, so a generic empty-ish answer is always
/// correct, not just convenient).
fn dispatch(
    message: Value,
    writer: &mpsc::WeakUnboundedSender<WriteCmd>,
    pending: &PendingMap,
    on_notification: Option<&NotificationHandler>,
) {
    let id = message.get("id").cloned();
    let method = message.get("method").and_then(Value::as_str);

    match (id, method) {
        (Some(id), Some(method)) => {
            let result = default_reply_for(method, message.get("params"));
            let response = json!({"jsonrpc": "2.0", "id": id, "result": result});
            // Queued, not awaited: waiting for the write here could stall
            // this read loop on a full stdin pipe. No reply once the writer
            // is gone (`close_input`, a failed write, or every `Client`
            // dropped).
            match encode_frame(&response) {
                Ok(bytes) => {
                    if let Some(tx) = writer.upgrade() {
                        let _ = tx.send(WriteCmd::Frame {
                            bytes,
                            done: None,
                            skippable: false,
                        });
                    }
                }
                Err(e) => {
                    tracing::warn!(error = %e, method, "lsp: failed to reply to server-initiated request");
                }
            }
        }
        (Some(id), None) => {
            let Some(id) = id.as_i64() else {
                tracing::warn!(?id, "lsp: response with non-integer id");
                return;
            };
            let Some(tx) = pending.lock().unwrap().remove(&id) else {
                return; // no one is waiting (already timed out, or a stray reply)
            };
            // Per docs/design.md §8 "エラー": a JSON-RPC error RESPONSE is
            // `Rejected`, not `Protocol` — the frame/message shape is
            // fine, gopls just said no to this specific request (e.g.
            // `prepareCallHierarchy` on a `type`: `"X is not a
            // function"`). Its `message` field is gopls' own reason;
            // falling back to the whole error object's JSON only if gopls
            // ever omits one (the JSON-RPC spec requires it, but nothing
            // stops a `message`-less response from existing in practice).
            let outcome = match message.get("error") {
                Some(error) => {
                    let msg = error
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .unwrap_or_else(|| error.to_string());
                    Err(Error::Rejected(msg))
                }
                None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
            };
            let _ = tx.send(outcome);
        }
        (None, Some(method)) => {
            tracing::debug!(method, params = ?message.get("params"), "lsp notification");
            if let Some(handler) = on_notification {
                handler(method, message.get("params").unwrap_or(&Value::Null));
            }
        }
        (None, None) => {
            tracing::warn!(?message, "lsp: message with neither id nor method");
        }
    }
}

/// A reasonable default reply to a request gopls initiated (we never send
/// any ourselves): `workspace/configuration` must return one result per
/// requested item, so that shape is matched; everything else (
/// `window/workDoneProgress/create`, `client/registerCapability`, ...) is
/// happy with a `null` result. This stays a blanket `null` reply rather than
/// growing per-method handling: this client never issues edits, commands,
/// or workspace changes of its own, so gopls has nothing to ask permission
/// for that would need a real answer (e.g. `workspace/applyEdit` can't fire
/// — there's nothing here that would ever trigger it).
fn default_reply_for(method: &str, params: Option<&Value>) -> Value {
    if method == "workspace/configuration" {
        let item_count = params
            .and_then(|p| p.get("items"))
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        Value::Array(vec![Value::Null; item_count])
    } else {
        Value::Null
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncWriteExt, duplex};

    #[test]
    fn default_reply_for_workspace_configuration_is_one_null_per_item() {
        // Roslyn asks for its Razor / HTML options right after `initialize`
        // (Issue #335): the answer is an array with as many `null`s as the
        // request has items.
        let params = json!({"items": [{"section": "a"}, {"section": "b"}, {"section": "c"}]});
        assert_eq!(
            default_reply_for("workspace/configuration", Some(&params)),
            json!([null, null, null])
        );
        assert_eq!(
            default_reply_for("workspace/configuration", Some(&json!({"items": []}))),
            json!([])
        );
        assert_eq!(
            default_reply_for("workspace/configuration", None),
            json!([])
        );
    }

    #[test]
    fn default_reply_for_any_other_server_request_is_null() {
        for method in [
            "window/workDoneProgress/create",
            "client/registerCapability",
            "workspace/applyEdit",
        ] {
            assert_eq!(
                default_reply_for(method, Some(&json!({}))),
                Value::Null,
                "{method}"
            );
        }
    }

    #[tokio::test]
    async fn write_then_read_frame_round_trips() {
        let (mut client, server) = duplex(4096);
        let mut server = BufReader::new(server);
        let value = json!({"jsonrpc": "2.0", "id": 1, "method": "foo"});
        write_frame(&mut client, &value).await.unwrap();
        let read = read_frame(&mut server).await.unwrap();
        assert_eq!(read, Some(value));
    }

    #[tokio::test]
    async fn read_frame_handles_a_split_delivery() {
        let (mut client, server) = duplex(4096);
        let mut server = BufReader::new(server);
        let body = br#"{"jsonrpc":"2.0","id":1,"method":"foo"}"#;
        let header = format!("Content-Length: {}\r\n\r\n", body.len());
        let whole = [header.as_bytes(), body].concat();

        // Deliver byte-by-byte-ish, well below any reasonable internal
        // buffer size, to exercise reassembly across many small reads.
        let read_task = tokio::spawn(async move { read_frame(&mut server).await });
        for chunk in whole.chunks(3) {
            client.write_all(chunk).await.unwrap();
            tokio::task::yield_now().await;
        }
        drop(client);

        let read = read_task.await.unwrap().unwrap();
        assert_eq!(read.unwrap()["method"], "foo");
    }

    #[tokio::test]
    async fn read_frame_handles_two_frames_delivered_in_one_write() {
        let (mut client, server) = duplex(4096);
        let mut server = BufReader::new(server);

        let mut whole = Vec::new();
        for method in ["a", "b"] {
            let body = serde_json::to_vec(&json!({"jsonrpc": "2.0", "method": method})).unwrap();
            whole.extend_from_slice(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes());
            whole.extend_from_slice(&body);
        }
        client.write_all(&whole).await.unwrap();
        drop(client);

        let first = read_frame(&mut server).await.unwrap().unwrap();
        let second = read_frame(&mut server).await.unwrap().unwrap();
        assert_eq!(first["method"], "a");
        assert_eq!(second["method"], "b");
    }

    #[tokio::test]
    async fn read_frame_at_clean_eof_between_messages_is_none() {
        let (client, server) = duplex(4096);
        let mut server = BufReader::new(server);
        drop(client); // EOF immediately, no partial header

        let read = read_frame(&mut server).await.unwrap();
        assert_eq!(read, None);
    }

    #[tokio::test]
    async fn read_frame_without_content_length_is_a_protocol_error() {
        let (mut client, server) = duplex(4096);
        let mut server = BufReader::new(server);
        client
            .write_all(b"Content-Type: application/json\r\n\r\n")
            .await
            .unwrap();
        drop(client);

        match read_frame(&mut server).await {
            Err(Error::Protocol(msg)) => {
                assert!(msg.contains("Content-Length"), "message was: {msg}")
            }
            other => panic!("expected Protocol error, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn read_frame_matches_content_length_case_insensitively() {
        let (mut client, server) = duplex(4096);
        let mut server = BufReader::new(server);
        let body = br#"{"jsonrpc":"2.0","method":"foo"}"#;
        client
            .write_all(format!("content-LENGTH: {}\r\n\r\n", body.len()).as_bytes())
            .await
            .unwrap();
        client.write_all(body).await.unwrap();
        drop(client);

        let read = read_frame(&mut server).await.unwrap().unwrap();
        assert_eq!(read["method"], "foo");
    }

    #[tokio::test]
    async fn read_frame_rejects_a_content_length_over_the_cap() {
        let (mut client, server) = duplex(4096);
        let mut server = BufReader::new(server);
        client
            .write_all(format!("Content-Length: {}\r\n\r\n", MAX_FRAME_BYTES + 1).as_bytes())
            .await
            .unwrap();
        drop(client);

        match read_frame(&mut server).await {
            Err(Error::Protocol(msg)) => assert!(msg.contains("exceeds"), "message was: {msg}"),
            other => panic!("expected Protocol error, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn read_frame_eof_mid_header_is_a_protocol_error() {
        let (mut client, server) = duplex(4096);
        let mut server = BufReader::new(server);
        client.write_all(b"Content-Length: 10").await.unwrap(); // no trailing newline/blank line
        drop(client);

        assert!(matches!(
            read_frame(&mut server).await,
            Err(Error::Protocol(_))
        ));
    }

    #[tokio::test]
    async fn client_request_completes_from_a_matching_response() {
        // Two independent pipes, matching how a real `Client` is wired to a
        // child process (stdin and stdout are separate pipes, not one
        // bidirectional stream): one carries the client's requests to a
        // fake "server", the other carries the fake server's responses back.
        let (req_client, mut req_server) = duplex(4096);
        let (mut resp_server, resp_client) = duplex(4096);
        let client = Client::spawn_with_notify(resp_client, req_client, None);

        let responder = tokio::spawn(async move {
            let mut reader = BufReader::new(&mut req_server);
            let request = read_frame(&mut reader).await.unwrap().unwrap();
            let id = request["id"].clone();
            let response = json!({"jsonrpc": "2.0", "id": id, "result": {"ok": true}});
            write_frame(&mut resp_server, &response).await.unwrap();
        });

        let result = client.request("ping", json!({})).await.unwrap();
        assert_eq!(result, json!({"ok": true}));
        responder.await.unwrap();
    }

    #[tokio::test]
    async fn client_request_completes_with_rejected_from_an_error_response() {
        // Per docs/design.md §8 "エラー": a JSON-RPC error response (the
        // frame and message shape are both perfectly valid) must surface
        // as `Error::Rejected`, carrying the error object's own `message`
        // — NOT `Error::Protocol`, which is for a malformed frame/shape,
        // not a semantic "no" from an otherwise healthy gopls.
        let (req_client, mut req_server) = duplex(4096);
        let (mut resp_server, resp_client) = duplex(4096);
        let client = Client::spawn_with_notify(resp_client, req_client, None);

        let responder = tokio::spawn(async move {
            let mut reader = BufReader::new(&mut req_server);
            let request = read_frame(&mut reader).await.unwrap().unwrap();
            let id = request["id"].clone();
            let response = json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {"code": -32602, "message": "Wide is not a function"},
            });
            write_frame(&mut resp_server, &response).await.unwrap();
        });

        match client
            .request("textDocument/prepareCallHierarchy", json!({}))
            .await
        {
            Err(Error::Rejected(msg)) => assert_eq!(msg, "Wide is not a function"),
            other => panic!("expected Rejected, got {other:?}"),
        }
        responder.await.unwrap();
    }

    #[tokio::test]
    async fn spawn_with_notify_invokes_the_handler_for_a_server_notification() {
        // Issue #164 review "b7": `Client::spawn_with_notify`'s own
        // `on_notification` callback, exercised end to end (a real frame
        // written on the read side) rather than only through
        // `server.rs`'s own higher-level `apply_server_status` tests. The
        // `resp_server`/`resp_client` pipe carries frames FROM the fake
        // server TO the client under test — same wiring as
        // `client_request_completes_from_a_matching_response`.
        let (req_client, _req_server) = duplex(4096);
        let (mut resp_server, resp_client) = duplex(4096);

        let received: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let received_for_handler = Arc::clone(&received);
        let handler: NotificationHandler = Arc::new(move |method: &str, params: &Value| {
            received_for_handler
                .lock()
                .unwrap()
                .push((method.to_string(), params.clone()));
        });
        let _client = Client::spawn_with_notify(resp_client, req_client, Some(handler));

        let notification = json!({
            "jsonrpc": "2.0",
            "method": "experimental/serverStatus",
            "params": {"health": "ok", "quiescent": true},
        });
        write_frame(&mut resp_server, &notification).await.unwrap();

        // The read loop processes frames on its own task; poll briefly
        // rather than assume it's already run by the time `write_frame`
        // returns.
        for _ in 0..200 {
            if !received.lock().unwrap().is_empty() {
                break;
            }
            tokio::task::yield_now().await;
        }

        let received = received.lock().unwrap();
        assert_eq!(received.len(), 1, "{received:?}");
        assert_eq!(received[0].0, "experimental/serverStatus");
        assert_eq!(received[0].1, json!({"health": "ok", "quiescent": true}));
    }

    #[tokio::test]
    async fn client_marks_closed_and_fails_pending_requests_on_eof() {
        let (server_side, client_reader) = duplex(4096);
        let client = Client::spawn_with_notify(client_reader, tokio::io::sink(), None);
        drop(server_side); // immediate EOF on the client's read side

        assert!(client.request("ping", json!({})).await.is_err());
        // Give the read loop a moment to notice EOF and flip the flag.
        for _ in 0..100 {
            if client.is_closed() {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(client.is_closed());
    }

    #[test]
    fn json_rpc_message_omits_params_key_entirely_for_a_null_request() {
        // Per this function's own doc: TypeScript 7's `tsc --lsp --stdio`
        // rejects `shutdown` with `"params": null` present (-32602), unlike
        // gopls, which merely tolerates it — the key must be absent, not
        // present-with-null.
        let message = json_rpc_message(Some(json!(1)), "shutdown", Value::Null);
        let obj = message.as_object().unwrap();
        assert!(!obj.contains_key("params"), "{message:?}");
        assert_eq!(obj["method"], "shutdown");
        assert_eq!(obj["id"], 1);
    }

    #[test]
    fn json_rpc_message_omits_params_key_entirely_for_a_null_notification() {
        // Same as above, for `exit` (a notification, no `id`) — `tsc`
        // silently ignores an `exit` carrying `"params": null`.
        let message = json_rpc_message(None, "exit", Value::Null);
        let obj = message.as_object().unwrap();
        assert!(!obj.contains_key("params"), "{message:?}");
        assert!(!obj.contains_key("id"), "{message:?}");
        assert_eq!(obj["method"], "exit");
    }

    #[test]
    fn json_rpc_message_keeps_a_non_null_params_value_including_an_empty_object() {
        // `initialized`'s params is `{}`, not absent — only a genuine
        // `Value::Null` triggers the omission, not merely an empty object.
        let message = json_rpc_message(None, "initialized", json!({}));
        assert_eq!(message["params"], json!({}));

        let message = json_rpc_message(Some(json!(2)), "textDocument/hover", json!({"x": 1}));
        assert_eq!(message["params"], json!({"x": 1}));
    }

    #[tokio::test]
    async fn client_request_and_notify_send_no_params_key_for_a_null_params_value() {
        // End-to-end through `Client::request`/`notify` (not just the
        // `json_rpc_message` unit above): the frame actually written over
        // the wire must have no `params` key at all.
        let (req_client, mut req_server) = duplex(4096);
        let (mut resp_server, resp_client) = duplex(4096);
        let client = Client::spawn_with_notify(resp_client, req_client, None);

        let responder = tokio::spawn(async move {
            let mut reader = BufReader::new(&mut req_server);
            let shutdown_request = read_frame(&mut reader).await.unwrap().unwrap();
            assert!(
                !shutdown_request.as_object().unwrap().contains_key("params"),
                "{shutdown_request:?}"
            );
            let id = shutdown_request["id"].clone();
            let response = json!({"jsonrpc": "2.0", "id": id, "result": Value::Null});
            write_frame(&mut resp_server, &response).await.unwrap();

            let exit_notification = read_frame(&mut reader).await.unwrap().unwrap();
            assert!(
                !exit_notification
                    .as_object()
                    .unwrap()
                    .contains_key("params"),
                "{exit_notification:?}"
            );
            assert_eq!(exit_notification["method"], "exit");
        });

        client.request("shutdown", Value::Null).await.unwrap();
        client.notify("exit", Value::Null).await.unwrap();
        responder.await.unwrap();
    }

    #[tokio::test]
    async fn a_request_dropped_by_an_outer_timeout_does_not_leak_its_pending_entry() {
        // A request whose write succeeds (there's room in the pipe buffer)
        // but whose response never comes — modeling a hung server.
        let (req_client, _req_server) = duplex(4096); // never read from
        let (_resp_server, resp_client) = duplex(4096); // never written to
        let client = Client::spawn_with_notify(resp_client, req_client, None);

        let outcome = tokio::time::timeout(
            std::time::Duration::from_millis(20),
            client.request("ping", json!({})),
        )
        .await;
        assert!(
            outcome.is_err(),
            "expected the outer timeout to win the race"
        );

        assert!(
            client.pending.lock().unwrap().is_empty(),
            "the request's entry should have been removed when its future was dropped, not left dangling"
        );
    }

    #[tokio::test]
    async fn a_request_dropped_mid_write_still_delivers_whole_frames() {
        let (req_client, mut req_server) = duplex(64);
        let (_resp_server, resp_client) = duplex(4096);
        let client = Client::spawn_with_notify(resp_client, req_client, None);

        let big = "x".repeat(50_000);
        let params = json!({"data": big});
        {
            // Nobody reads yet, so the 64-byte pipe leaves this pending.
            let fut = client.request("big", params.clone());
            tokio::pin!(fut);
            let polled = tokio::time::timeout(std::time::Duration::from_millis(30), &mut fut).await;
            assert!(polled.is_err(), "the write should still be in flight");
        } // dropped mid-write
        let notifier = {
            let client = client.clone();
            tokio::spawn(async move { client.notify("after", json!({"n": 1})).await })
        };

        let mut reader = BufReader::new(&mut req_server);
        let first = read_frame(&mut reader).await.unwrap().unwrap();
        assert_eq!(first["method"], "big");
        assert_eq!(first["params"], params);
        let second = read_frame(&mut reader).await.unwrap().unwrap();
        assert_eq!(second["method"], "after");
        assert_eq!(second["params"], json!({"n": 1}));
        notifier.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn replying_to_a_server_request_does_not_stall_the_read_loop() {
        // The peer never reads our stdin and the reply (100 nulls) is larger
        // than the pipe, so the writer task blocks on it; the read loop must
        // still go on to deliver the response to our own request.
        let (req_client, _req_server) = duplex(256);
        let (mut resp_server, resp_client) = duplex(65536);
        let client = Client::spawn_with_notify(resp_client, req_client, None);

        let requester = {
            let client = client.clone();
            tokio::spawn(async move { client.request("ping", json!({})).await })
        };
        for _ in 0..200 {
            if !client.pending.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(!client.pending.lock().unwrap().is_empty());

        let items: Vec<Value> = (0..100).map(|_| json!({"section": "x"})).collect();
        let server_request = json!({
            "jsonrpc": "2.0", "id": 77, "method": "workspace/configuration",
            "params": {"items": items},
        });
        write_frame(&mut resp_server, &server_request)
            .await
            .unwrap();
        let response = json!({"jsonrpc": "2.0", "id": 1, "result": {"ok": true}});
        write_frame(&mut resp_server, &response).await.unwrap();

        let result = tokio::time::timeout(std::time::Duration::from_secs(2), requester)
            .await
            .expect("the read loop stalled behind the blocked reply")
            .unwrap()
            .unwrap();
        assert_eq!(result, json!({"ok": true}));
    }

    #[tokio::test]
    async fn close_input_writes_earlier_frames_first_and_then_closes() {
        let (req_client, mut req_server) = duplex(64);
        let (_resp_server, resp_client) = duplex(4096);
        let client = Client::spawn_with_notify(resp_client, req_client, None);

        let params = json!({"data": "y".repeat(2_000)});
        // Queue the `exit` (still pending: nobody reads yet) before closing.
        let fut = client.notify("exit", params.clone());
        tokio::pin!(fut);
        assert!(
            tokio::time::timeout(std::time::Duration::ZERO, &mut fut)
                .await
                .is_err()
        );
        let closer = {
            let client = client.clone();
            tokio::spawn(async move { client.close_input().await })
        };

        let mut reader = BufReader::new(&mut req_server);
        let frame = read_frame(&mut reader).await.unwrap().unwrap();
        assert_eq!(frame["method"], "exit");
        assert_eq!(frame["params"], params);
        assert!(read_frame(&mut reader).await.unwrap().is_none(), "EOF");
        fut.await.unwrap();
        closer.await.unwrap();

        for result in [
            client.notify("late", json!({})).await.map(|_| ()),
            client.request("late", json!({})).await.map(|_| ()),
        ] {
            match result {
                Err(Error::Protocol(m)) => assert_eq!(m, "language server connection closed"),
                other => panic!("expected closed, got {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn sends_after_a_failed_write_are_a_closed_connection() {
        let (req_client, req_server) = duplex(4096);
        let (_resp_server, resp_client) = duplex(4096);
        let client = Client::spawn_with_notify(resp_client, req_client, None);
        drop(req_server); // the peer stops reading: writes now fail

        assert!(!client.is_closed());
        assert!(client.notify("first", json!({})).await.is_err());
        assert!(client.is_closed(), "a failed write marks the client closed");
        match client.notify("second", json!({})).await {
            Err(Error::Protocol(m)) => assert_eq!(m, "language server connection closed"),
            other => panic!("expected closed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_failed_request_write_is_seen_as_closed_when_the_caller_is_woken() {
        // Issue #640: tokio's oneshot calls the receiver's waker inside
        // `send`, so a waker that records `is_closed()` sees the state at
        // the very moment the failure is reported. It must already be true.
        struct Probe {
            client: Client,
            seen: Mutex<Option<bool>>,
        }
        impl std::task::Wake for Probe {
            fn wake(self: Arc<Self>) {
                self.wake_by_ref()
            }
            fn wake_by_ref(self: &Arc<Self>) {
                self.seen
                    .lock()
                    .unwrap()
                    .get_or_insert(self.client.is_closed());
            }
        }

        let (req_client, req_server) = duplex(4096);
        let (_resp_server, resp_client) = duplex(4096);
        let client = Client::spawn_with_notify(resp_client, req_client, None);
        drop(req_server); // the peer stops reading: writes now fail

        let probe = Arc::new(Probe {
            client: client.clone(),
            seen: Mutex::new(None),
        });
        let waker = std::task::Waker::from(Arc::clone(&probe));
        let mut cx = std::task::Context::from_waker(&waker);
        let mut request = Box::pin(client.request("foo", json!({})));
        assert!(request.as_mut().poll(&mut cx).is_pending());

        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while probe.seen.lock().unwrap().is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the caller was never woken");
        assert_eq!(
            *probe.seen.lock().unwrap(),
            Some(true),
            "the failure was reported before the client was marked closed"
        );
        assert!(request.await.is_err());
    }

    #[tokio::test]
    async fn a_request_dropped_before_its_write_starts_is_not_sent() {
        let (req_client, mut req_server) = duplex(64);
        let (_resp_server, resp_client) = duplex(4096);
        let client = Client::spawn_with_notify(resp_client, req_client, None);

        let zero = std::time::Duration::ZERO;
        // A notify the writer is stuck on (nobody reads yet).
        let blocker = client.notify("blocker", json!({"d": "z".repeat(2_000)}));
        tokio::pin!(blocker);
        assert!(tokio::time::timeout(zero, &mut blocker).await.is_err());
        // A request queued behind it, then abandoned.
        {
            let abandoned = client.request("abandoned", json!({}));
            tokio::pin!(abandoned);
            assert!(tokio::time::timeout(zero, &mut abandoned).await.is_err());
        }
        // A notification queued behind it is still sent.
        let after = client.notify("after", json!({}));
        tokio::pin!(after);
        assert!(tokio::time::timeout(zero, &mut after).await.is_err());

        let mut reader = BufReader::new(&mut req_server);
        assert_eq!(
            read_frame(&mut reader).await.unwrap().unwrap()["method"],
            "blocker"
        );
        assert_eq!(
            read_frame(&mut reader).await.unwrap().unwrap()["method"],
            "after"
        );
        blocker.await.unwrap();
        after.await.unwrap();
    }

    #[tokio::test]
    async fn senders_queued_behind_a_failed_write_get_a_closed_error() {
        let (req_client, req_server) = duplex(64);
        let (_resp_server, resp_client) = duplex(4096);
        let client = Client::spawn_with_notify(resp_client, req_client, None);

        let first = client.notify("first", json!({"d": "a".repeat(2_000)}));
        let second = client.notify("second", json!({}));
        tokio::pin!(first, second);
        let zero = std::time::Duration::ZERO;
        assert!(tokio::time::timeout(zero, &mut first).await.is_err());
        assert!(tokio::time::timeout(zero, &mut second).await.is_err());
        drop(req_server);

        let (a, b) = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            tokio::join!(first, second)
        })
        .await
        .expect("a queued sender hung");
        assert!(a.is_err());
        match b {
            Err(Error::Protocol(m)) => assert_eq!(m, "language server connection closed"),
            other => panic!("expected closed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn dropping_every_client_closes_the_servers_stdin() {
        let (req_client, mut req_server) = duplex(4096);
        let (_resp_server, resp_client) = duplex(4096);
        let client = Client::spawn_with_notify(resp_client, req_client, None);
        let clone = client.clone();
        drop(client);
        drop(clone);

        let mut reader = BufReader::new(&mut req_server);
        let eof = tokio::time::timeout(std::time::Duration::from_secs(2), read_frame(&mut reader))
            .await
            .expect("stdin was never closed");
        assert!(eof.unwrap().is_none());
    }

    #[tokio::test]
    async fn close_input_can_be_called_twice() {
        let (req_client, _req_server) = duplex(4096);
        let (_resp_server, resp_client) = duplex(4096);
        let client = Client::spawn_with_notify(resp_client, req_client, None);
        let both = async {
            client.close_input().await;
            client.close_input().await;
        };
        tokio::time::timeout(std::time::Duration::from_secs(2), both)
            .await
            .expect("close_input hung");
    }
}
