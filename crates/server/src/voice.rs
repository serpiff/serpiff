//! Voice input for the chat composer (docs/design.md §82): the Whisper model files and the
//! transcription.
//!
//! [`VoiceHub`] owns three things:
//!
//! - the model files under `<data>/whisper/` and their download (one at a time, in the
//!   background, so closing the page does not stop it); the status is published on a `watch`
//!   channel for `GET /api/voice/model/events`;
//! - the loaded model ([`Transcriber`]), loaded by the first transcription and dropped
//!   [`IDLE_RELEASE`] after the last one;
//! - the one-at-a-time queue of transcriptions.
//!
//! The model and the way to get it are injected ([`VoiceHub::with_parts`]): the tests use small
//! files from a local server and a fake [`Transcriber`], never the 870MB model.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use serpiff_i18n::Lang;

/// The samples of one request run through the model: 16kHz, mono.
pub const SAMPLE_RATE: usize = 16_000;

/// The longest recording the web sends (3 minutes, docs/design.md §82 「入力欄での操作」) plus
/// 10 seconds of slack, in bytes of s16le.
pub const MAX_PCM_BYTES: usize = 190 * SAMPLE_RATE * 2;

/// How long after the last transcription the model is released (docs/design.md §82 「モデル」).
pub const IDLE_RELEASE: Duration = Duration::from_secs(10 * 60);

/// How often the download publishes its progress at most.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

/// A download that receives nothing for this long fails.
const STALL_TIMEOUT: Duration = Duration::from_secs(60);

/// One file of the model set (docs/design.md §82 「モデル」).
#[derive(Debug, Clone)]
pub struct ModelFile {
    /// The name under `<data>/whisper/`.
    pub name: String,
    /// Where to get it: a Hugging Face commit, so the bytes are fixed.
    pub url: String,
    /// The exact size in bytes.
    pub size: u64,
    /// Lowercase hex sha256.
    pub sha256: String,
}

/// The Whisper model file's name.
pub const MODEL_NAME: &str = "ggml-large-v3-turbo-q8_0.bin";
/// The name the settings show for the model (next to [`MODEL_NAME`]: change both together, so the display never
/// says an old model).
pub const MODEL_DISPLAY_NAME: &str = "Whisper large-v3-turbo Q8_0";
/// The silero VAD model file's name.
pub const VAD_NAME: &str = "ggml-silero-v6.2.0.bin";

/// The files docs/design.md §82 「モデル」 pins, the VAD first (the small one fails fast).
pub fn pinned_files() -> Vec<ModelFile> {
    vec![
        ModelFile {
            name: VAD_NAME.to_string(),
            url: format!(
                "https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/{VAD_NAME}"
            ),
            size: 885_098,
            sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987".to_string(),
        },
        ModelFile {
            name: MODEL_NAME.to_string(),
            url: format!(
                "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/{MODEL_NAME}"
            ),
            size: 874_188_075,
            sha256: "317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1".to_string(),
        },
    ]
}

/// What `GET /api/voice/model` and its events report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ModelStatus {
    /// Not downloaded (or partly: both files must be there). `total` is what a download takes.
    Absent { total: u64 },
    /// A download is running. `received` counts the bytes of both files together.
    Downloading { received: u64, total: u64 },
    /// Both files are there, with their sizes.
    Ready,
    /// The last download failed. No half-written file is kept (a file that was fetched and
    /// verified stays, and the next download skips it).
    Failed { error: String },
}

impl ModelStatus {
    /// The status as the routes and the events send it: the state's own fields and `model`, the name to show
    /// ([`MODEL_DISPLAY_NAME`]), in every state.
    pub fn to_json(&self) -> serde_json::Value {
        let mut value = serde_json::to_value(self).unwrap_or_default();
        if let Some(map) = value.as_object_mut() {
            map.insert("model".to_string(), MODEL_DISPLAY_NAME.into());
        }
        value
    }
}

/// The two files a [`Transcriber`] is loaded from.
#[derive(Debug, Clone)]
pub struct ModelPaths {
    pub model: PathBuf,
    pub vad: PathBuf,
}

/// A loaded model.
pub trait Transcriber: Send + Sync {
    /// Turns 16kHz mono samples into text, in `language`. Returns early with an error once
    /// `abort()` is true.
    fn transcribe(
        &self,
        samples: &[f32],
        language: Lang,
        abort: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<String, String>;
}

/// Loads a model from files that have the right sizes.
pub type Loader = Arc<dyn Fn(&ModelPaths) -> Result<Arc<dyn Transcriber>, String> + Send + Sync>;

/// Why [`VoiceHub::transcribe`] did not give a text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranscribeError {
    /// The model is not downloaded (or a download is still running).
    ModelMissing,
    /// A file had the wrong size, and was deleted: download again.
    ModelInvalid(String),
    /// The request was dropped (the web aborted) before or while it ran.
    Cancelled,
    /// The model failed.
    Failed(String),
}

struct Download {
    id: u64,
    cancel: CancellationToken,
    handle: tokio::task::JoinHandle<()>,
}

#[derive(Default)]
struct Inner {
    download: Option<Download>,
    /// Why the last download failed; cleared by the next start, by a delete and when the files
    /// are all there.
    failed: Option<String>,
    next_id: u64,
}

#[derive(Default)]
struct Slot {
    loaded: Option<Arc<dyn Transcriber>>,
}

/// See the module doc.
pub struct VoiceHub {
    dir: PathBuf,
    files: Vec<ModelFile>,
    loader: Loader,
    idle: Duration,
    client: reqwest::Client,
    inner: Mutex<Inner>,
    /// Serializes `start` and `delete`.
    ops: tokio::sync::Mutex<()>,
    status: watch::Sender<ModelStatus>,
    /// The loaded model, held for a whole transcription: one at a time.
    slot: Arc<tokio::sync::Mutex<Slot>>,
    /// Bumped by each transcription; the idle release acts only if it is still the one it was
    /// started for.
    epoch: Arc<AtomicU64>,
    /// Bumped by a delete: a transcription that began before it stops.
    model_generation: Arc<AtomicU64>,
}

impl VoiceHub {
    /// The real files and the real model, under `dir` (`<data>/whisper`).
    pub fn new(dir: PathBuf) -> VoiceHub {
        VoiceHub::with_parts(dir, pinned_files(), whisper_loader(), IDLE_RELEASE)
    }

    /// A hub with its files, loader and idle time given: for tests.
    pub fn with_parts(
        dir: PathBuf,
        files: Vec<ModelFile>,
        loader: Loader,
        idle: Duration,
    ) -> VoiceHub {
        let total = files.iter().map(|f| f.size).sum();
        let initial = if files_present(&dir, &files) {
            ModelStatus::Ready
        } else {
            ModelStatus::Absent { total }
        };
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(30))
            .user_agent("serpiff")
            .build()
            .unwrap_or_default();
        VoiceHub {
            dir,
            files,
            loader,
            idle,
            client,
            inner: Mutex::new(Inner::default()),
            ops: tokio::sync::Mutex::new(()),
            status: watch::channel(initial).0,
            slot: Default::default(),
            epoch: Default::default(),
            model_generation: Default::default(),
        }
    }

    fn total(&self) -> u64 {
        self.files.iter().map(|f| f.size).sum()
    }

    /// The status now, from the download and the files.
    pub fn status(&self) -> ModelStatus {
        self.status.borrow().clone()
    }

    /// A receiver of the status, for the SSE.
    pub fn subscribe(&self) -> watch::Receiver<ModelStatus> {
        self.status.subscribe()
    }

    /// Recomputes the status from the state and the files, and publishes it. Not for progress
    /// (the download task publishes that itself).
    fn publish(&self) {
        let next = {
            let inner = self.inner.lock().unwrap();
            if inner.download.is_some() {
                // The task keeps its own progress; leave it.
                return;
            }
            if files_present(&self.dir, &self.files) {
                ModelStatus::Ready
            } else if let Some(error) = &inner.failed {
                ModelStatus::Failed {
                    error: error.clone(),
                }
            } else {
                ModelStatus::Absent {
                    total: self.total(),
                }
            }
        };
        self.status.send_replace(next);
    }

    /// Starts the download, unless one is running or the files are all there; either way answers
    /// with the status now.
    pub async fn start(self: &Arc<Self>) -> ModelStatus {
        let _op = self.ops.lock().await;
        {
            let mut inner = self.inner.lock().unwrap();
            if inner.download.is_none() && !files_present(&self.dir, &self.files) {
                inner.failed = None;
                inner.next_id += 1;
                let id = inner.next_id;
                let cancel = CancellationToken::new();
                let hub = Arc::clone(self);
                let task_cancel = cancel.clone();
                let handle = tokio::spawn(async move {
                    let result = hub.download_all(&task_cancel).await;
                    hub.finish_download(id, result, task_cancel.is_cancelled());
                });
                inner.download = Some(Download { id, cancel, handle });
                self.status.send_replace(ModelStatus::Downloading {
                    received: 0,
                    total: self.total(),
                });
            }
        }
        self.publish();
        self.status()
    }

    fn finish_download(&self, id: u64, result: Result<(), String>, cancelled: bool) {
        {
            let mut inner = self.inner.lock().unwrap();
            // A delete took the download out already: it publishes the end itself.
            if inner.download.as_ref().is_none_or(|d| d.id != id) {
                return;
            }
            inner.download = None;
            if let Err(error) = result
                && !cancelled
            {
                tracing::warn!(%error, "voice model download failed");
                inner.failed = Some(error);
            }
        }
        self.publish();
    }

    /// Stops a download, drops the loaded model and deletes the files.
    pub async fn delete(&self) -> Result<ModelStatus, String> {
        let _op = self.ops.lock().await;
        let download = self.inner.lock().unwrap().download.take();
        if let Some(download) = download {
            download.cancel.cancel();
            let _ = download.handle.await;
        }
        self.inner.lock().unwrap().failed = None;
        // A transcription in progress stops; the next one waits for the slot, then finds no
        // model.
        self.model_generation.fetch_add(1, Ordering::SeqCst);
        // The slot is held until the files are gone and the status is published: a transcription that comes right
        // after waits for it, then finds no model, instead of loading files that are being deleted.
        let mut slot = self.slot.lock().await;
        if let Some(loaded) = slot.loaded.take() {
            drop_in_background(loaded);
        }
        let dir = self.dir.clone();
        let names: Vec<String> = self.files.iter().map(|f| f.name.clone()).collect();
        let removed = tokio::task::spawn_blocking(move || remove_files(&dir, &names))
            .await
            .map_err(|e| e.to_string())?;
        self.publish();
        drop(slot);
        removed.map(|()| self.status())
    }

    /// Fetches every file that is not there yet. Progress counts the bytes of all files, a file
    /// already there counting whole.
    async fn download_all(&self, cancel: &CancellationToken) -> Result<(), String> {
        tokio::fs::create_dir_all(&self.dir)
            .await
            .map_err(|e| format!("cannot create {}: {e}", self.dir.display()))?;
        let total = self.total();
        let mut done_before = 0u64;
        let mut last_published = Instant::now() - PROGRESS_INTERVAL;
        for file in &self.files {
            if file_ok(&self.dir, file) {
                done_before += file.size;
                continue;
            }
            let part = self.dir.join(format!("{}.part", file.name));
            let result = self
                .download_one(file, &part, cancel, |received| {
                    if last_published.elapsed() >= PROGRESS_INTERVAL {
                        last_published = Instant::now();
                        self.status.send_replace(ModelStatus::Downloading {
                            received: done_before + received,
                            total,
                        });
                    }
                })
                .await;
            if let Err(error) = result {
                let _ = tokio::fs::remove_file(&part).await;
                return Err(error);
            }
            done_before += file.size;
            self.status.send_replace(ModelStatus::Downloading {
                received: done_before,
                total,
            });
        }
        Ok(())
    }

    /// Writes `file` to `part`, checks the size and the sha256, and renames it into place (the
    /// same shape as the LFS cache). Anything that does not match is an error and the caller
    /// removes `part`.
    async fn download_one(
        &self,
        file: &ModelFile,
        part: &Path,
        cancel: &CancellationToken,
        mut progress: impl FnMut(u64),
    ) -> Result<(), String> {
        use tokio::io::AsyncWriteExt;

        let mut response = tokio::select! {
            _ = cancel.cancelled() => return Err("cancelled".to_string()),
            response = tokio::time::timeout(STALL_TIMEOUT, self.client.get(&file.url).send()) => {
                response
                    .map_err(|_| format!("{}: no answer from the server", file.name))?
                    .map_err(|e| format!("{}: {}", file.name, error_chain(&e)))?
            }
        };
        if !response.status().is_success() {
            return Err(format!("{}: HTTP {}", file.name, response.status()));
        }
        let mut out = tokio::fs::File::create(part)
            .await
            .map_err(|e| format!("cannot write {}: {e}", part.display()))?;
        let mut hasher = Sha256::new();
        let mut received = 0u64;
        loop {
            let chunk = tokio::select! {
                _ = cancel.cancelled() => return Err("cancelled".to_string()),
                chunk = tokio::time::timeout(STALL_TIMEOUT, response.chunk()) => chunk,
            };
            let chunk = chunk
                .map_err(|_| format!("{}: the download stalled", file.name))?
                .map_err(|e| format!("{}: {}", file.name, error_chain(&e)))?;
            let Some(chunk) = chunk else { break };
            received += chunk.len() as u64;
            if received > file.size {
                return Err(format!("{}: larger than expected", file.name));
            }
            hasher.update(&chunk);
            out.write_all(&chunk)
                .await
                .map_err(|e| format!("cannot write {}: {e}", part.display()))?;
            progress(received);
        }
        out.flush()
            .await
            .map_err(|e| format!("cannot write {}: {e}", part.display()))?;
        drop(out);
        if received != file.size {
            return Err(format!(
                "{}: expected {} bytes, got {received}",
                file.name, file.size
            ));
        }
        let digest = hex(&hasher.finalize());
        if digest != file.sha256 {
            return Err(format!("{}: the checksum does not match", file.name));
        }
        tokio::fs::rename(part, self.dir.join(&file.name))
            .await
            .map_err(|e| format!("cannot move {} into place: {e}", file.name))
    }

    /// Turns `pcm` into text. One at a time: a second call waits for the first. `cancelled` is
    /// set by the caller when it stops caring; a call that has not begun then never runs, and
    /// one that runs stops.
    pub async fn transcribe(
        self: &Arc<Self>,
        pcm: Vec<f32>,
        language: Lang,
        cancelled: Arc<AtomicBool>,
    ) -> Result<String, TranscribeError> {
        // Its own task: if the caller is dropped, the queue slot and the model stay held until
        // the work has really stopped, so two never run at once.
        // The generation is read here, before queueing: a delete that comes while this waits
        // for the slot makes it stop (it asked for a model that is gone).
        let generation = self.model_generation.load(Ordering::SeqCst);
        let hub = Arc::clone(self);
        tokio::spawn(async move {
            hub.transcribe_queued(pcm, language, cancelled, generation)
                .await
        })
        .await
        .map_err(|e| TranscribeError::Failed(format!("the transcription task failed: {e}")))?
    }

    async fn transcribe_queued(
        self: Arc<Self>,
        pcm: Vec<f32>,
        language: Lang,
        cancelled: Arc<AtomicBool>,
        generation: u64,
    ) -> Result<String, TranscribeError> {
        let mut slot = self.slot.lock().await;
        if cancelled.load(Ordering::SeqCst) {
            return Err(TranscribeError::Cancelled);
        }
        if self.model_generation.load(Ordering::SeqCst) != generation {
            return Err(TranscribeError::ModelMissing);
        }
        let my_epoch = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
        let result = self
            .run(&mut slot, pcm, language, &cancelled, generation)
            .await;
        drop(slot);
        self.schedule_release(my_epoch);
        result
    }

    async fn run(
        &self,
        slot: &mut Slot,
        pcm: Vec<f32>,
        language: Lang,
        cancelled: &Arc<AtomicBool>,
        generation: u64,
    ) -> Result<String, TranscribeError> {
        let transcriber = match &slot.loaded {
            Some(t) => Arc::clone(t),
            None => {
                let paths = self.checked_paths().await?;
                let loader = Arc::clone(&self.loader);
                let loaded = tokio::task::spawn_blocking(move || loader(&paths))
                    .await
                    .map_err(|e| TranscribeError::Failed(e.to_string()))?;
                let loaded = match loaded {
                    Ok(loaded) => loaded,
                    Err(error) => return Err(self.invalid_model(&error).await),
                };
                if self.model_generation.load(Ordering::SeqCst) != generation {
                    // Deleted while it was loading: drop it off the runtime's threads.
                    drop_in_background(loaded);
                    return Err(TranscribeError::ModelMissing);
                }
                slot.loaded = Some(Arc::clone(&loaded));
                loaded
            }
        };
        if cancelled.load(Ordering::SeqCst) {
            return Err(TranscribeError::Cancelled);
        }
        let abort: Arc<dyn Fn() -> bool + Send + Sync> = {
            let cancelled = Arc::clone(cancelled);
            let model_generation = Arc::clone(&self.model_generation);
            Arc::new(move || {
                cancelled.load(Ordering::SeqCst)
                    || model_generation.load(Ordering::SeqCst) != generation
            })
        };
        let for_check = Arc::clone(&abort);
        let text =
            tokio::task::spawn_blocking(move || transcriber.transcribe(&pcm, language, abort))
                .await
                .map_err(|e| TranscribeError::Failed(e.to_string()))?;
        match text {
            Ok(text) => Ok(text),
            // A delete stopped it (the model it asked for is gone): the same answer as for one that waited for the slot.
            // Anything else that raised the abort is the caller's own cancel.
            Err(_) if self.model_generation.load(Ordering::SeqCst) != generation => {
                Err(TranscribeError::ModelMissing)
            }
            Err(_) if for_check() => Err(TranscribeError::Cancelled),
            Err(error) => Err(TranscribeError::Failed(error)),
        }
    }

    /// A model whose files have the right sizes but that does not load (a damaged file): the files are deleted and a new download is
    /// asked for, as for a wrong size.
    async fn invalid_model(&self, error: &str) -> TranscribeError {
        // A failure to load is not a damaged file by itself (memory that could not be allocated, say): the files are
        // deleted only when their sha256 no longer matches, and kept (an error, 500) when it does.
        let dir = self.dir.clone();
        let files = self.files.clone();
        let damaged =
            tokio::task::spawn_blocking(move || files.iter().any(|f| !file_hash_ok(&dir, f)))
                .await
                .unwrap_or(false);
        if !damaged {
            tracing::warn!(%error, "the voice model does not load, but its files are intact; keeping them");
            return TranscribeError::Failed(format!(
                "the voice model could not be loaded: {error}"
            ));
        }
        tracing::warn!(%error, "the voice model does not load and its files are damaged; deleting them");
        let dir = self.dir.clone();
        let names: Vec<String> = self.files.iter().map(|f| f.name.clone()).collect();
        let _ = tokio::task::spawn_blocking(move || remove_files(&dir, &names)).await;
        self.publish();
        TranscribeError::ModelInvalid(format!(
            "the voice model could not be loaded ({error}) and its file is damaged; it was deleted, download the model again"
        ))
    }

    /// The paths of the model files once their sizes are checked. A wrong size deletes the files
    /// and asks to download again; a missing file is the missing model.
    async fn checked_paths(&self) -> Result<ModelPaths, TranscribeError> {
        if self.inner.lock().unwrap().download.is_some() {
            return Err(TranscribeError::ModelMissing);
        }
        let dir = self.dir.clone();
        let files = self.files.clone();
        let checked = tokio::task::spawn_blocking(move || {
            let mut missing = false;
            let mut wrong = None;
            for file in &files {
                match std::fs::metadata(dir.join(&file.name)) {
                    Ok(m) if m.len() == file.size => {}
                    Ok(_) => wrong = Some(file.name.clone()),
                    Err(_) => missing = true,
                }
            }
            if let Some(name) = wrong {
                let names: Vec<String> = files.iter().map(|f| f.name.clone()).collect();
                let _ = remove_files(&dir, &names);
                return Err(TranscribeError::ModelInvalid(format!(
                    "{name} has the wrong size; it was deleted, download the model again"
                )));
            }
            if missing {
                return Err(TranscribeError::ModelMissing);
            }
            Ok(())
        })
        .await
        .map_err(|e| TranscribeError::Failed(e.to_string()))?;
        if let Err(e) = checked {
            self.publish();
            return Err(e);
        }
        // `files` is the VAD first and the model last, as in `pinned_files`.
        match (self.files.first(), self.files.last()) {
            (Some(vad), Some(model)) => Ok(ModelPaths {
                model: self.dir.join(&model.name),
                vad: self.dir.join(&vad.name),
            }),
            _ => Err(TranscribeError::ModelMissing),
        }
    }

    /// Drops the loaded model `idle` after the transcription that was number `my_epoch`, unless
    /// another has begun since.
    fn schedule_release(self: &Arc<Self>, my_epoch: u64) {
        let slot = Arc::clone(&self.slot);
        let epoch = Arc::clone(&self.epoch);
        let idle = self.idle;
        tokio::spawn(async move {
            tokio::time::sleep(idle).await;
            let mut slot = slot.lock().await;
            if epoch.load(Ordering::SeqCst) == my_epoch
                && let Some(loaded) = slot.loaded.take()
            {
                drop_in_background(loaded);
                tracing::info!("voice model released after being idle");
            }
        });
    }

    /// Removes half-written files an earlier run left (see [`STALE_PART_AGE`]). Called once when the server starts.
    pub fn remove_stale_parts(&self) {
        remove_stale_parts(&self.dir, STALE_PART_AGE);
    }

    /// Same with the age given (tests).
    #[doc(hidden)]
    pub fn remove_stale_parts_older_than(&self, age: Duration) {
        remove_stale_parts(&self.dir, age);
    }

    /// The model files this hub keeps (tests).
    #[doc(hidden)]
    pub fn files_for_test(&self) -> Vec<ModelFile> {
        self.files.clone()
    }

    /// Whether a model is loaded now (tests).
    #[doc(hidden)]
    pub async fn is_loaded(&self) -> bool {
        self.slot.lock().await.loaded.is_some()
    }
}

impl Default for VoiceHub {
    /// The real model under the data directory (`<data>/whisper`).
    fn default() -> Self {
        VoiceHub::new(serpiff_core::config::dirs().data.join("whisper"))
    }
}

/// Frees a model on a blocking thread: dropping a whisper.cpp context releases the GPU's memory
/// and can take a while.
fn drop_in_background(model: Arc<dyn Transcriber>) {
    tokio::task::spawn_blocking(move || drop(model));
}

/// An error and its sources, as one line (`reqwest` hides the cause behind "error sending request").
fn error_chain(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        text.push_str(": ");
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    text
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

fn file_ok(dir: &Path, file: &ModelFile) -> bool {
    std::fs::metadata(dir.join(&file.name)).is_ok_and(|m| m.is_file() && m.len() == file.size)
}

fn files_present(dir: &Path, files: &[ModelFile]) -> bool {
    files.iter().all(|f| file_ok(dir, f))
}

/// A `*.part` file not written to for this long is a leftover of a download that was cut off. A newer one may be another
/// process's download (the app and a `serpiffd serve` share the data directory), and is left alone.
const STALE_PART_AGE: Duration = Duration::from_secs(120);

/// Removes the `*.part` files of `dir` that are older than `age`.
fn remove_stale_parts(dir: &Path, age: Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().ends_with(".part") {
            continue;
        }
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|elapsed| elapsed >= age);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Whether the file is there with the right size and sha256 (reads all of it: for a file that failed to load, not for every request).
fn file_hash_ok(dir: &Path, file: &ModelFile) -> bool {
    use std::io::Read;
    let Ok(mut f) = std::fs::File::open(dir.join(&file.name)) else {
        return false;
    };
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    let mut size = 0u64;
    loop {
        match f.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                size += n as u64;
                hasher.update(&buf[..n]);
            }
            Err(_) => return false,
        }
    }
    size == file.size && hex(&hasher.finalize()) == file.sha256
}

/// Removes the files and any half-written ones; a file that is not there is fine.
fn remove_files(dir: &Path, names: &[String]) -> Result<(), String> {
    for name in names {
        for path in [dir.join(name), dir.join(format!("{name}.part"))] {
            match std::fs::remove_file(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("cannot delete {}: {e}", path.display())),
            }
        }
    }
    Ok(())
}

/// The samples of s16le bytes (the length must be even), as -1.0..1.0.
pub fn pcm_s16le_to_f32(bytes: &[u8]) -> Vec<f32> {
    let (pairs, _) = bytes.as_chunks::<2>();
    pairs
        .iter()
        .map(|b| i16::from_le_bytes(*b) as f32 / 32768.0)
        .collect()
}

// -- whisper.cpp -------------------------------------------------------------------------------

/// The loader of the real model (whisper.cpp through whisper-rs).
pub fn whisper_loader() -> Loader {
    Arc::new(|paths| WhisperTranscriber::load(paths).map(|t| Arc::new(t) as Arc<dyn Transcriber>))
}

/// whisper.cpp with the silero VAD (docs/design.md §82 「作りの分担」).
pub struct WhisperTranscriber {
    ctx: whisper_rs::WhisperContext,
    /// Held with the model (and freed with it). Detecting speech needs `&mut`.
    vad: Mutex<whisper_rs::WhisperVadContext>,
}

impl WhisperTranscriber {
    pub fn load(paths: &ModelPaths) -> Result<Self, String> {
        // whisper.cpp and ggml write to stderr by default: send it to tracing.
        whisper_rs::install_logging_hooks();
        let vad_path = paths
            .vad
            .to_str()
            .ok_or("the VAD model path is not UTF-8")?;
        // Flash attention on, as in whisper-cli 1.9.5, with which §82's evaluation ran.
        let mut context_params = whisper_rs::WhisperContextParameters::default();
        context_params.flash_attn(true);
        let ctx = whisper_rs::WhisperContext::new_with_params(&paths.model, context_params)
            .map_err(|e| format!("cannot load the voice model: {e}"))?;
        let vad = whisper_rs::WhisperVadContext::new(
            vad_path,
            whisper_rs::WhisperVadContextParams::default(),
        )
        .map_err(|e| format!("cannot load the VAD model: {e}"))?;
        Ok(Self {
            ctx,
            vad: Mutex::new(vad),
        })
    }

    /// The speech of `samples`, cut out by the VAD and joined (see [`join_speech`]); empty when
    /// there is none. whisper-rs's `WhisperState::full` does not run the VAD (whisper.cpp's
    /// `whisper_full` does, and whisper-rs calls `whisper_full_with_state`), so it is done here.
    fn speech_only(&self, samples: &[f32]) -> Result<Vec<f32>, String> {
        let segments = self
            .vad
            .lock()
            .unwrap()
            .segments_from_samples(whisper_rs::WhisperVadParams::new(), samples)
            .map_err(|e| format!("the VAD failed: {e}"))?;
        let spans: Vec<(f32, f32)> = segments.map(|s| (s.start, s.end)).collect();
        Ok(join_speech(samples, &spans, VAD_OVERLAP_SECONDS))
    }
}

/// `whisper_vad_params::samples_overlap` of the defaults (seconds).
const VAD_OVERLAP_SECONDS: f32 = 0.1;

/// The silence put between two speech segments (seconds), as whisper.cpp's `whisper_vad` does.
const VAD_GAP_SECONDS: f32 = 0.1;

/// whisper.cpp's `cs_to_samples`.
fn cs_to_samples(cs: f32) -> i64 {
    ((cs as f64) / 100.0 * SAMPLE_RATE as f64 + 0.5) as i64
}

/// The audio `whisper_vad` (whisper.cpp 1.8, `src/whisper.cpp`) hands to the decoder: each
/// speech span `(start, end)` in centiseconds, all but the last extended by `overlap` seconds
/// and clamped to the audio, joined with 0.1 seconds of silence between. Empty for no spans.
pub fn join_speech(samples: &[f32], spans: &[(f32, f32)], overlap: f32) -> Vec<f32> {
    if samples.is_empty() {
        return Vec::new();
    }
    let last_index = samples.len() as i64 - 1;
    let overlap_samples = (overlap * SAMPLE_RATE as f32) as i64;
    let gap_samples = (VAD_GAP_SECONDS * SAMPLE_RATE as f32) as usize;
    let mut out: Vec<f32> = Vec::new();
    for (i, &(start, end)) in spans.iter().enumerate() {
        let mut end = cs_to_samples(end);
        if i + 1 < spans.len() {
            end += overlap_samples;
        }
        let start = cs_to_samples(start).min(last_index);
        let end = end.min(last_index);
        if end <= start {
            continue;
        }
        out.extend_from_slice(&samples[start as usize..end as usize]);
        if i + 1 < spans.len() {
            out.resize(out.len() + gap_samples, 0.0);
        }
    }
    out
}

/// whisper.cpp's abort callback: `data` is the `Box<Arc<dyn Fn() -> bool>>` of `transcribe`.
unsafe extern "C" fn abort_trampoline(data: *mut std::ffi::c_void) -> bool {
    // SAFETY: see `transcribe`.
    let abort = unsafe { &*(data as *const Arc<dyn Fn() -> bool + Send + Sync>) };
    abort()
}

impl Transcriber for WhisperTranscriber {
    fn transcribe(
        &self,
        samples: &[f32],
        language: Lang,
        abort: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<String, String> {
        use whisper_rs::{FullParams, SamplingStrategy};

        let speech = self.speech_only(samples)?;
        if speech.is_empty() {
            return Ok(String::new());
        }
        let mut state = self
            .ctx
            .create_state()
            .map_err(|e| format!("cannot start the voice model: {e}"))?;
        // The same search as the evaluation of §82 (whisper-cli's defaults).
        let mut params = FullParams::new(SamplingStrategy::BeamSearch {
            beam_size: 5,
            patience: -1.0,
        });
        params.set_language(Some(language.code()));
        params.set_translate(false);
        // Timestamps on: without them whisper.cpp drops whole sentences of audio longer than 30
        // seconds (§82). The text is joined below without them.
        params.set_no_timestamps(false);
        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);
        params.set_n_threads(4);
        // The VAD was run above (`full` would not).
        params.enable_vad(false);
        // Not `set_abort_callback_safe`: in whisper-rs 0.16.0 its trampoline reads the boxed
        // closure as the closure itself, which crashes (SIGBUS) on the first call.
        let abort = Box::new(abort);
        // SAFETY: `abort` outlives `full`, the only place the callback is called from: inside
        // `full`, on this thread, between its encode and decode steps. The trampoline reads
        // it as the type it was made as.
        unsafe {
            params.set_abort_callback(Some(abort_trampoline));
            params.set_abort_callback_user_data(
                &*abort as *const Arc<dyn Fn() -> bool + Send + Sync> as *mut std::ffi::c_void,
            );
        }
        let full = state.full(params, &speech);
        drop(abort);
        full.map_err(|e| format!("the transcription failed: {e}"))?;
        let mut text = String::new();
        for segment in state.as_iter() {
            let piece = segment
                .to_str_lossy()
                .map_err(|e| format!("cannot read a segment: {e}"))?;
            text.push_str(&piece);
        }
        Ok(text.trim().to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn join_speech_joins_spans_with_overlap_and_silence() {
        // 5 seconds of a ramp: sample i = i.
        let samples: Vec<f32> = (0..5 * SAMPLE_RATE).map(|i| i as f32).collect();
        // Spans 0.5-1.0 s and 2.0-2.5 s (centiseconds).
        let out = join_speech(&samples, &[(50.0, 100.0), (200.0, 250.0)], 0.1);
        // First: 0.5..1.1 s (overlap), 0.1 s silence, last: 2.0..2.5 s (no overlap).
        let first = (0.6 * 16_000.0) as usize;
        let gap = 1_600;
        let last = 8_000;
        assert_eq!(out.len(), first + gap + last);
        assert_eq!(out[0], 8_000.0);
        assert_eq!(out[first - 1], 17_599.0);
        assert!(out[first..first + gap].iter().all(|&x| x == 0.0));
        assert_eq!(out[first + gap], 32_000.0);
    }

    #[test]
    fn join_speech_of_no_spans_or_spans_past_the_end_is_empty() {
        let samples = vec![0.5f32; 16_000];
        assert!(join_speech(&samples, &[], 0.1).is_empty());
        assert!(join_speech(&samples, &[(500.0, 600.0)], 0.1).is_empty());
        assert!(join_speech(&[], &[(0.0, 10.0)], 0.1).is_empty());
        // A span reaching past the end is cut to it.
        let out = join_speech(&samples, &[(50.0, 900.0)], 0.1);
        assert_eq!(out.len(), 15_999 - 8_000);
    }

    #[test]
    fn error_chain_follows_the_sources() {
        #[derive(Debug)]
        struct Inner;
        impl std::fmt::Display for Inner {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("inner")
            }
        }
        impl std::error::Error for Inner {}
        #[derive(Debug)]
        struct Outer(Inner);
        impl std::fmt::Display for Outer {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("outer")
            }
        }
        impl std::error::Error for Outer {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                Some(&self.0)
            }
        }
        assert_eq!(error_chain(&Outer(Inner)), "outer: inner");
    }
}
