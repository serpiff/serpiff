//! The messages of [`protocol`](super::protocol) on a byte stream, for the
//! Unix domain socket between the server and a pty host in another process
//! (docs/design.md §99).
//!
//! A frame is a `u32` length (big endian, of what follows), a one byte kind and
//! a body:
//!
//! | kind | body |
//! |------|------|
//! | 1 request | JSON [`Request`] |
//! | 2 request with bytes | `u32` JSON length, JSON [`Request`] whose `data` is empty, the input bytes |
//! | 3 message | JSON [`HostMessage`] |
//! | 4 message with bytes | `u32` JSON length, JSON [`HostMessage`] whose `bytes` is empty, the output bytes |
//! | 0x10 hello | JSON [`Hello`] |
//! | 0x11 hello reply | JSON [`HelloReply`] |
//! | 0x12 shutdown | empty |
//! | 0x13 confirm | JSON [`Confirm`] |
//!
//! Input and output are the bulk of what is sent, so they travel as raw bytes
//! and not as a JSON array of numbers.
//!
//! The four frames from 0x10 on (hello, hello reply, shutdown, confirm) are the
//! exchange of versions and of identity (docs/design.md §99 "版の交わし",
//! "接続を許す相手"). Their shape is fixed for good: it does not change when
//! [`PROTOCOL_VERSION`] does (unknown JSON fields are ignored, and a field is
//! only ever added), so a server and a host of different versions can still
//! tell each other apart and the server can end the old host. That includes
//! the `nonce` of [`HelloReply`], which the server returns in a [`Confirm`]
//! (the order is: hello, reply, confirm, and only then anything else, shutdown
//! included).

use std::io;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc::unbounded_channel;
use tokio_util::sync::CancellationToken;

use super::protocol::{ConnEvent, ConnEventBody, HostMessage, Request, RequestBody};
use super::transport::{ClientEnd, HostEnd};

/// The largest frame accepted (what a WebSocket message can hold is below it).
pub const MAX_FRAME: usize = 128 * 1024 * 1024;

const KIND_REQUEST: u8 = 1;
const KIND_REQUEST_BYTES: u8 = 2;
const KIND_MESSAGE: u8 = 3;
const KIND_MESSAGE_BYTES: u8 = 4;
const KIND_HELLO: u8 = 0x10;
const KIND_HELLO_REPLY: u8 = 0x11;
const KIND_SHUTDOWN: u8 = 0x12;
const KIND_CONFIRM: u8 = 0x13;

/// The first frame the server sends.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hello {
    pub protocol: u32,
    pub app_version: String,
}

/// The host's answer to a [`Hello`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HelloReply {
    pub protocol: u32,
    pub app_version: String,
    /// How many shells the host holds (what an update would end).
    pub shells: u64,
    /// Random, for the server to send back in a [`Confirm`]: the host then
    /// looks at who is at the other end of the socket once more, when the
    /// one that knows the nonce writes (see [`peer`](super::peer)).
    #[serde(default)]
    pub nonce: String,
}

/// The server's second frame: the nonce of the [`HelloReply`], sent back. The
/// host accepts nothing but a hello and this before it, and no connection
/// replaces another before this.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Confirm {
    pub nonce: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Frame {
    Hello(Hello),
    HelloReply(HelloReply),
    Confirm(Confirm),
    /// Stop every shell and end the host.
    Shutdown,
    Request(Request),
    Message(HostMessage),
}

fn invalid(why: impl Into<Box<dyn std::error::Error + Send + Sync>>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, why)
}

fn json<T: Serialize>(value: &T) -> io::Result<Vec<u8>> {
    serde_json::to_vec(value).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))
}

fn finish(kind: u8, json: &[u8], bytes: Option<&[u8]>) -> io::Result<Vec<u8>> {
    let body = match bytes {
        Some(bytes) => 4 + json.len() + bytes.len(),
        None => json.len(),
    };
    let len = 1 + body;
    if len > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the frame is too large",
        ));
    }
    let mut out = Vec::with_capacity(4 + len);
    out.extend_from_slice(&(len as u32).to_be_bytes());
    out.push(kind);
    if let Some(bytes) = bytes {
        out.extend_from_slice(&(json.len() as u32).to_be_bytes());
        out.extend_from_slice(json);
        out.extend_from_slice(bytes);
    } else {
        out.extend_from_slice(json);
    }
    Ok(out)
}

/// Splits the body of a frame with bytes into the JSON and the bytes.
fn split_bytes(body: &[u8]) -> io::Result<(&[u8], &[u8])> {
    let (len, rest) = body
        .split_first_chunk::<4>()
        .ok_or_else(|| invalid("a frame with bytes is too short"))?;
    let len = u32::from_be_bytes(*len) as usize;
    if len > rest.len() {
        return Err(invalid("the JSON of a frame is longer than the frame"));
    }
    Ok(rest.split_at(len))
}

impl Frame {
    /// The frame as it goes on the stream, length included.
    pub fn encode(&self) -> io::Result<Vec<u8>> {
        match self {
            Frame::Hello(hello) => finish(KIND_HELLO, &json(hello)?, None),
            Frame::HelloReply(reply) => finish(KIND_HELLO_REPLY, &json(reply)?, None),
            Frame::Confirm(confirm) => finish(KIND_CONFIRM, &json(confirm)?, None),
            Frame::Shutdown => finish(KIND_SHUTDOWN, &[], None),
            Frame::Request(Request {
                id,
                body:
                    RequestBody::Input {
                        session,
                        shell,
                        conn,
                        data,
                    },
            }) => {
                let head = Request {
                    id: *id,
                    body: RequestBody::Input {
                        session: *session,
                        shell: shell.clone(),
                        conn: *conn,
                        data: Vec::new(),
                    },
                };
                finish(KIND_REQUEST_BYTES, &json(&head)?, Some(data))
            }
            Frame::Request(request) => finish(KIND_REQUEST, &json(request)?, None),
            Frame::Message(HostMessage::Event(ConnEvent {
                conn,
                body: ConnEventBody::Data { bytes },
            })) => {
                let head = HostMessage::Event(ConnEvent {
                    conn: *conn,
                    body: ConnEventBody::Data { bytes: Vec::new() },
                });
                finish(KIND_MESSAGE_BYTES, &json(&head)?, Some(bytes))
            }
            Frame::Message(message) => finish(KIND_MESSAGE, &json(message)?, None),
        }
    }

    /// The frame of `kind` with `body` (what follows the kind byte).
    pub fn decode(kind: u8, body: &[u8]) -> io::Result<Frame> {
        match kind {
            KIND_HELLO => Ok(Frame::Hello(serde_json::from_slice(body).map_err(invalid)?)),
            KIND_HELLO_REPLY => Ok(Frame::HelloReply(
                serde_json::from_slice(body).map_err(invalid)?,
            )),
            KIND_CONFIRM => Ok(Frame::Confirm(
                serde_json::from_slice(body).map_err(invalid)?,
            )),
            KIND_SHUTDOWN => Ok(Frame::Shutdown),
            KIND_REQUEST => Ok(Frame::Request(
                serde_json::from_slice(body).map_err(invalid)?,
            )),
            KIND_REQUEST_BYTES => {
                let (head, bytes) = split_bytes(body)?;
                let mut request: Request = serde_json::from_slice(head).map_err(invalid)?;
                match &mut request.body {
                    RequestBody::Input { data, .. } => *data = bytes.to_vec(),
                    _ => return Err(invalid("a request with bytes that is not an input")),
                }
                Ok(Frame::Request(request))
            }
            KIND_MESSAGE => Ok(Frame::Message(
                serde_json::from_slice(body).map_err(invalid)?,
            )),
            KIND_MESSAGE_BYTES => {
                let (head, bytes) = split_bytes(body)?;
                let mut message: HostMessage = serde_json::from_slice(head).map_err(invalid)?;
                match &mut message {
                    HostMessage::Event(ConnEvent {
                        body: ConnEventBody::Data { bytes: data },
                        ..
                    }) => *data = bytes.to_vec(),
                    _ => return Err(invalid("a message with bytes that is not output")),
                }
                Ok(Frame::Message(message))
            }
            other => Err(invalid(format!("unknown frame kind {other}"))),
        }
    }
}

/// The next frame. Any error (also the end of the stream, in the middle of a
/// frame or between two) means the connection is over.
pub async fn read_frame<R: AsyncRead + Unpin>(read: &mut R) -> io::Result<Frame> {
    let mut len = [0u8; 4];
    read.read_exact(&mut len).await?;
    let len = u32::from_be_bytes(len) as usize;
    if len == 0 || len > MAX_FRAME {
        return Err(invalid(format!("bad frame length {len}")));
    }
    let mut frame = vec![0u8; len];
    read.read_exact(&mut frame).await?;
    Frame::decode(frame[0], &frame[1..])
}

pub async fn write_frame<W: AsyncWrite + Unpin>(write: &mut W, frame: &Frame) -> io::Result<()> {
    write.write_all(&frame.encode()?).await
}

/// The server's end of a connection to a host: the requests sent into the
/// returned [`ClientEnd`] go on `write`, the host's messages read from `read`
/// come out of it. When either direction ends (or `close` is cancelled,
/// which [`HostClient`](super::HostClient) does when it gives up on the host)
/// the other follows and the stream is closed.
pub fn client_end<R, W>(mut read: R, mut write: W) -> ClientEnd
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (request_tx, mut request_rx) = unbounded_channel::<Request>();
    let (message_tx, message_rx) = unbounded_channel::<HostMessage>();
    let close = CancellationToken::new();
    let reading = close.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = reading.cancelled() => break,
                frame = read_frame(&mut read) => match frame {
                    Ok(Frame::Message(message)) => {
                        if message_tx.send(message).is_err() {
                            break;
                        }
                    }
                    Ok(_) => tracing::debug!("the pty host sent a frame that is not a message"),
                    Err(e) => {
                        tracing::debug!(error = %e, "the pty host connection ended");
                        break;
                    }
                },
            }
        }
        reading.cancel();
    });
    let writing = close.clone();
    tokio::spawn(async move {
        loop {
            // Biased: once the connection is closed from this side nothing queued behind it is
            // written (a closed client lets go of the host so that it keeps what it holds).
            tokio::select! {
                biased;
                _ = writing.cancelled() => break,
                request = request_rx.recv() => {
                    let Some(request) = request else { break };
                    let frame = match request.body {
                        RequestBody::Shutdown => Frame::Shutdown,
                        _ => Frame::Request(request),
                    };
                    match frame.encode() {
                        Ok(bytes) => {
                            if let Err(e) = write.write_all(&bytes).await {
                                tracing::debug!(error = %e, "writing to the pty host failed");
                                break;
                            }
                        }
                        // Only this frame is lost (too large).
                        Err(e) => tracing::warn!(error = %e, "a request to the pty host was dropped"),
                    }
                }
            }
        }
        writing.cancel();
        let _ = write.shutdown().await;
    });
    ClientEnd {
        tx: request_tx,
        rx: message_rx,
        close,
    }
}

/// The host's end of a connection from the server. `on_shutdown` runs when the
/// server sends [`Frame::Shutdown`] (reading stops then). `close` ends the
/// connection from outside (another connection took over); it is also
/// cancelled when the stream ends.
pub fn host_end<R, W>(
    mut read: R,
    mut write: W,
    close: CancellationToken,
    on_shutdown: impl FnOnce() + Send + 'static,
) -> HostEnd
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (request_tx, request_rx) = unbounded_channel::<Request>();
    let (message_tx, mut message_rx) = unbounded_channel::<HostMessage>();
    let reading = close.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = reading.cancelled() => break,
                frame = read_frame(&mut read) => match frame {
                    Ok(Frame::Request(request)) => {
                        if request_tx.send(request).is_err() {
                            break;
                        }
                    }
                    Ok(Frame::Shutdown) => {
                        on_shutdown();
                        break;
                    }
                    Ok(_) => tracing::debug!("the server sent a frame that is not a request"),
                    Err(e) => {
                        tracing::debug!(error = %e, "the server's connection ended");
                        break;
                    }
                },
            }
        }
        // Closes the request queue: the host's `serve` ends.
        drop(request_tx);
        reading.cancel();
    });
    let writing = close.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = writing.cancelled() => break,
                message = message_rx.recv() => {
                    let Some(message) = message else { break };
                    match Frame::Message(message).encode() {
                        Ok(bytes) => {
                            if let Err(e) = write.write_all(&bytes).await {
                                tracing::debug!(error = %e, "writing to the server failed");
                                break;
                            }
                        }
                        Err(e) => tracing::warn!(error = %e, "a message to the server was dropped"),
                    }
                }
            }
        }
        writing.cancel();
        let _ = write.shutdown().await;
    });
    HostEnd {
        rx: request_rx,
        tx: message_tx,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pty_host::protocol::{
        PipeInfo, PipeKind, PipeLogForm, PipeSpec, Response, ResponseBody,
    };
    use serpiff_core::store::{ChatId, SessionId};

    async fn round_trip(frame: Frame) -> Frame {
        let (mut a, mut b) = tokio::io::duplex(1 << 20);
        write_frame(&mut a, &frame).await.unwrap();
        read_frame(&mut b).await.unwrap()
    }

    #[tokio::test]
    async fn every_kind_of_frame_survives_the_stream() {
        let frames = [
            Frame::Hello(Hello {
                protocol: 1,
                app_version: "0.4.17".into(),
            }),
            Frame::HelloReply(HelloReply {
                protocol: 1,
                app_version: "0.4.17".into(),
                shells: 3,
                nonce: "ab12".into(),
            }),
            Frame::Confirm(Confirm {
                nonce: "ab12".into(),
            }),
            Frame::Shutdown,
            Frame::Request(Request {
                id: 5,
                body: RequestBody::GetLayout {
                    session: SessionId(2),
                },
            }),
            Frame::Request(Request {
                id: 0,
                body: RequestBody::Input {
                    session: SessionId(2),
                    shell: "s1".into(),
                    conn: 9,
                    data: (0..=255u8).collect(),
                },
            }),
            Frame::Message(HostMessage::Response(Response {
                id: 5,
                body: ResponseBody::Unit,
            })),
            Frame::Message(HostMessage::Event(ConnEvent {
                conn: 9,
                body: ConnEventBody::Data {
                    bytes: vec![0, 255, 10, 13],
                },
            })),
            Frame::Message(HostMessage::Event(ConnEvent {
                conn: 9,
                body: ConnEventBody::Replayed,
            })),
            Frame::Request(Request {
                id: 6,
                body: RequestBody::SpawnPipe {
                    spec: PipeSpec {
                        chat: ChatId(3),
                        kind: PipeKind::Rewind,
                        program: "claude".into(),
                        args: vec!["-p".into()],
                        cwd: "/work".into(),
                        env: vec![("PATH".into(), "/usr/bin".into())],
                    },
                },
            }),
            Frame::Request(Request {
                id: 0,
                body: RequestBody::PipeWrite {
                    proc: 4,
                    line: "{\"type\":\"user\"}".into(),
                    log: PipeLogForm::As("kept".into()),
                },
            }),
            Frame::Request(Request {
                id: 0,
                body: RequestBody::PipeWrite {
                    proc: 4,
                    line: "x".into(),
                    log: PipeLogForm::Skip,
                },
            }),
            Frame::Request(Request {
                id: 0,
                body: RequestBody::PipeCloseStdin { proc: 4 },
            }),
            Frame::Request(Request {
                id: 0,
                body: RequestBody::PipeKill { proc: 4 },
            }),
            Frame::Request(Request {
                id: 0,
                body: RequestBody::PipeTrim {
                    proc: 4,
                    before: 10,
                    pin: vec![2, 5],
                },
            }),
            Frame::Request(Request {
                id: 0,
                body: RequestBody::PipeDropRange {
                    proc: 4,
                    from: 3,
                    to: 8,
                },
            }),
            Frame::Request(Request {
                id: 0,
                body: RequestBody::PipeNote {
                    proc: 4,
                    note: serde_json::json!({"model": "m", "next": 3}),
                },
            }),
            Frame::Message(HostMessage::Response(Response {
                id: 6,
                body: ResponseBody::PipeSpawned {
                    proc: 4,
                    pid: 123,
                    conn: 9,
                },
            })),
            Frame::Message(HostMessage::Response(Response {
                id: 6,
                body: ResponseBody::PipeSpawnFailed {
                    why: "no".into(),
                    not_found: true,
                },
            })),
            Frame::Message(HostMessage::Event(ConnEvent {
                conn: 9,
                body: ConnEventBody::PipeStdout {
                    seq: 8,
                    line: "{\"a\":1}\n日本語".into(),
                },
            })),
            Frame::Message(HostMessage::Event(ConnEvent {
                conn: 9,
                body: ConnEventBody::PipeStderr {
                    line: "warn".into(),
                },
            })),
            Frame::Message(HostMessage::Event(ConnEvent {
                conn: 9,
                body: ConnEventBody::PipeExited {
                    code: None,
                    signal: Some(9),
                    error: Some("why".into()),
                },
            })),
            Frame::Request(Request {
                id: 7,
                body: RequestBody::ListPipes,
            }),
            Frame::Request(Request {
                id: 8,
                body: RequestBody::AttachPipe { proc: 4 },
            }),
            Frame::Request(Request {
                id: 9,
                body: RequestBody::PipeForget { proc: 4 },
            }),
            Frame::Message(HostMessage::Response(Response {
                id: 7,
                body: ResponseBody::Pipes {
                    pipes: vec![PipeInfo {
                        proc: 4,
                        chat: ChatId(3),
                        kind: PipeKind::Unattended,
                        pid: 55,
                        cwd: "/work".into(),
                        truncated: true,
                        exited: false,
                        worker_grace: true,
                    }],
                },
            })),
            Frame::Message(HostMessage::Response(Response {
                id: 8,
                body: ResponseBody::PipeAttached {
                    conn: 11,
                    note: Some(serde_json::json!({"chosen_model": "m"})),
                    truncated: false,
                },
            })),
            Frame::Message(HostMessage::Event(ConnEvent {
                conn: 11,
                body: ConnEventBody::PipeWritten {
                    seq: 3,
                    line: "{\"serpiff\":\"user\"}".into(),
                },
            })),
            Frame::Message(HostMessage::Event(ConnEvent {
                conn: 11,
                body: ConnEventBody::PipeReplayed,
            })),
        ];
        for frame in frames {
            assert_eq!(round_trip(frame.clone()).await, frame);
        }
    }

    #[test]
    fn output_and_input_are_not_json_arrays() {
        let frame = Frame::Message(HostMessage::Event(ConnEvent {
            conn: 1,
            body: ConnEventBody::Data {
                bytes: vec![200; 1000],
            },
        }));
        let bytes = frame.encode().unwrap();
        assert!(bytes.len() < 1100, "{} bytes", bytes.len());
        assert_eq!(bytes[4], KIND_MESSAGE_BYTES);
    }

    #[test]
    fn the_exchange_of_versions_ignores_what_it_does_not_know() {
        let frame = Frame::decode(
            KIND_HELLO_REPLY,
            br#"{"protocol":9,"app_version":"9.0.0","shells":2,"something_new":true}"#,
        )
        .unwrap();
        assert_eq!(
            frame,
            Frame::HelloReply(HelloReply {
                protocol: 9,
                app_version: "9.0.0".into(),
                shells: 2,
                nonce: String::new()
            })
        );
    }

    #[tokio::test]
    async fn bad_frames_are_errors() {
        for bytes in [
            vec![0, 0, 0, 0],
            vec![0, 0, 0, 2, 99, 0],
            vec![0xff, 0xff, 0xff, 0xff, 1],
            vec![0, 0, 0, 3, KIND_REQUEST, b'{', b'}'],
            vec![0, 0, 0, 1],
        ] {
            let mut slice = bytes.as_slice();
            assert!(read_frame(&mut slice).await.is_err(), "{bytes:?}");
        }
        // Bytes that follow a request which is not an input.
        let head = serde_json::to_vec(&Request {
            id: 1,
            body: RequestBody::StopAll,
        })
        .unwrap();
        let mut body = (head.len() as u32).to_be_bytes().to_vec();
        body.extend_from_slice(&head);
        assert!(Frame::decode(KIND_REQUEST_BYTES, &body).is_err());
    }
}
