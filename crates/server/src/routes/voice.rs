//! `/api/voice/*`: the chat composer's voice input (docs/design.md §82).
//!
//! - `GET /api/voice/model` — `{ "state": "absent" | "downloading" | "ready" | "failed", ... }`
//!   ([`ModelStatus`]).
//! - `POST /api/voice/model` — starts the download (a running one is not started again) and
//!   answers with the status. Needs [`VOICE_HEADER_NAME`].
//! - `DELETE /api/voice/model` — stops a download, frees the loaded model, deletes the files.
//!   Needs [`VOICE_HEADER_NAME`].
//! - `GET /api/voice/model/events` — the status as SSE: a `status` event now and at each change
//!   (progress at most every 250ms).
//! - `POST /api/voice/transcribe` — the body is 16kHz mono PCM, signed 16-bit little endian
//!   (`application/octet-stream`, at most [`MAX_PCM_BYTES`]); answers `{ "text": "..." }`.
//!   Needs [`VOICE_HEADER_NAME`].
//!
//! The mutating routes require a header outside the CORS-safelisted set, for the reason
//! `routes::lsp_install` gives: a plain `serpiffd serve` has no startup token, and a header like
//! this forces a cross-origin page through a preflight this server never answers.

use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use axum::extract::rejection::BytesRejection;
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use futures_util::{Stream, StreamExt};
use serde_json::json;
use tokio_stream::wrappers::WatchStream;

use crate::blocking;
use crate::error::ApiError;
use crate::state::AppState;
use crate::voice::{MAX_PCM_BYTES, ModelStatus, SAMPLE_RATE, TranscribeError, pcm_s16le_to_f32};

/// The header the mutating routes require, set to [`VOICE_HEADER_VALUE`]. `pub(crate)` so
/// `tests/voice.rs` can send it too.
pub(crate) const VOICE_HEADER_NAME: &str = "x-serpiff-voice";
const VOICE_HEADER_VALUE: &str = "1";

/// Under this many samples (0.1 seconds) there is nothing to transcribe: the answer is an empty
/// text without running the model.
const MIN_SAMPLES: usize = SAMPLE_RATE / 10;

fn require_voice_header(headers: &HeaderMap) -> Result<(), ApiError> {
    let ok = headers
        .get(VOICE_HEADER_NAME)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == VOICE_HEADER_VALUE);
    if ok {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("missing or invalid {VOICE_HEADER_NAME} header"),
        ))
    }
}

/// `GET /api/voice/model`.
pub(crate) async fn get_model(State(state): State<AppState>) -> Json<serde_json::Value> {
    Json(state.voice.status().to_json())
}

/// `POST /api/voice/model`.
pub(crate) async fn start_model(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_voice_header(&headers)?;
    Ok(Json(state.voice.start().await.to_json()))
}

/// `DELETE /api/voice/model`.
pub(crate) async fn delete_model(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_voice_header(&headers)?;
    state
        .voice
        .delete()
        .await
        .map(|status| Json(status.to_json()))
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))
}

/// `GET /api/voice/model/events`.
pub(crate) async fn model_events(
    State(state): State<AppState>,
) -> Sse<impl Stream<Item = Result<SseEvent, Infallible>>> {
    let statuses = WatchStream::new(state.voice.subscribe()).map(|status| {
        Ok(SseEvent::default()
            .event("status")
            .data(status.to_json().to_string()))
    });
    // Ends with the server, like every SSE stream here (see `AppState::shutdown`).
    let stream = statuses.take_until(state.shutdown.clone().cancelled_owned());
    Sse::new(stream).keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(15)))
}

/// Tells a transcription that nobody waits for it any more, when the handler's future is
/// dropped (the web aborted the `fetch`).
struct CancelOnDrop(Arc<AtomicBool>, tokio::task::JoinHandle<()>);

impl CancelOnDrop {
    /// Also raises the flag when the server shuts down (`shutdown`), so a running inference does not hold the exit.
    fn new(flag: Arc<AtomicBool>, shutdown: tokio_util::sync::CancellationToken) -> Self {
        let watcher = tokio::spawn({
            let flag = Arc::clone(&flag);
            async move {
                shutdown.cancelled().await;
                flag.store(true, Ordering::SeqCst);
            }
        });
        CancelOnDrop(flag, watcher)
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.1.abort();
        self.0.store(true, Ordering::SeqCst);
    }
}

/// `POST /api/voice/transcribe`.
pub(crate) async fn transcribe(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_voice_header(&headers)?;
    let body = body.map_err(|rejection| {
        ApiError::new(
            rejection.status(),
            format!("cannot read the audio: {}", rejection.body_text()),
        )
    })?;
    let samples = check_pcm(&body)?;
    if samples.len() < MIN_SAMPLES {
        return Ok(Json(json!({ "text": "" })));
    }
    // Not ready: say so now rather than after waiting in the queue.
    match state.voice.status() {
        ModelStatus::Ready => {}
        other => return Err(model_missing(&other)),
    }
    let language = blocking(&state.service, |service| service.settings())
        .await
        .map(|s| s.voice_language.resolve(s.language))?;
    let cancelled = Arc::new(AtomicBool::new(false));
    let _guard = CancelOnDrop::new(Arc::clone(&cancelled), state.shutdown.clone());
    let text = state
        .voice
        .transcribe(samples, language, cancelled)
        .await
        .map_err(transcribe_error)?;
    Ok(Json(json!({ "text": text })))
}

/// The samples of a request body: 400 for an empty or odd-length one, 413 for one longer than
/// [`MAX_PCM_BYTES`].
fn check_pcm(body: &[u8]) -> Result<Vec<f32>, ApiError> {
    if body.is_empty() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "the audio is empty"));
    }
    if body.len() > MAX_PCM_BYTES {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "the audio is longer than 3 minutes",
        ));
    }
    if !body.len().is_multiple_of(2) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "the audio must be 16-bit samples (an even number of bytes)",
        ));
    }
    Ok(pcm_s16le_to_f32(body))
}

fn model_missing(status: &ModelStatus) -> ApiError {
    let message = match status {
        ModelStatus::Downloading { .. } => "the voice model is still downloading",
        _ => "the voice model is not downloaded",
    };
    ApiError::new(StatusCode::CONFLICT, message).with_code("voice_model_missing")
}

fn transcribe_error(error: TranscribeError) -> ApiError {
    match error {
        TranscribeError::ModelMissing => model_missing(&ModelStatus::Absent { total: 0 }),
        TranscribeError::ModelInvalid(message) => {
            ApiError::new(StatusCode::CONFLICT, message).with_code("voice_model_invalid")
        }
        TranscribeError::Cancelled => {
            ApiError::new(StatusCode::CONFLICT, "the transcription was cancelled")
                .with_code("voice_cancelled")
        }
        TranscribeError::Failed(message) => {
            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, message)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_pcm_rejects_empty_odd_and_long_bodies() {
        assert_eq!(
            check_pcm(&[]).unwrap_err().status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            check_pcm(&[0, 0, 0]).unwrap_err().status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            check_pcm(&vec![0; MAX_PCM_BYTES + 2]).unwrap_err().status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert_eq!(check_pcm(&[0, 0x40, 0, 0xc0]).unwrap(), vec![0.5, -0.5]);
    }

    #[test]
    fn the_header_must_be_exactly_one() {
        let mut headers = HeaderMap::new();
        assert!(require_voice_header(&headers).is_err());
        headers.insert(VOICE_HEADER_NAME, "0".parse().unwrap());
        assert!(require_voice_header(&headers).is_err());
        headers.insert(VOICE_HEADER_NAME, "1".parse().unwrap());
        assert!(require_voice_header(&headers).is_ok());
    }
}
