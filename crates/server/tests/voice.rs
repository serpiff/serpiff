//! The voice input's routes and hub (docs/design.md §82): the model download and its states,
//! the header the mutating routes require, the checks of the audio, the one-at-a-time queue,
//! cancelling, and the release of an idle model. No test touches the network or the real model:
//! the files come from a local server and the model is a fake.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::State;
use axum::http::{Request, StatusCode};
use futures_util::StreamExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tokio::sync::Notify;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;
use serpiff_i18n::Lang;
use serpiff_server::voice::{Loader, ModelFile, ModelPaths, Transcriber, VoiceHub};

/// What every status says the model is called (the server's constant: the web only shows it).
const MODEL_NAME: &str = "Whisper large-v3-turbo Q8_0";

const WAIT: Duration = Duration::from_secs(10);

fn config(w: &Path) -> Config {
    Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: w.to_path_buf(),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: w.join("lfs-cache"),
        cargo_target_root: w.join("cargo-target"),
        kotlin_lsp_root: w.join("kotlin-lsp"),
        swiftpm_scratch_root: w.join("swiftpm-scratch"),
        jdtls_data_root: w.join("jdtls"),
        roslyn_artifacts_root: w.join("csharp"),
        clangd_data_root: w.join("cpp"),
        xcode_data_root: w.join("xcode"),
        lsp_orphans_root: w.join("lsp-orphans"),
        setup_logs_root: w.join("setup-logs"),
        storybook_root: w.join("storybook"),
        bot_avatars_root: w.join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// A server for the model files: `GET /<name>`. Counts the requests, and while `gate` is set
/// holds every answer until it is notified.
/// The files by name.
type Served = Vec<(String, Vec<u8>)>;

#[derive(Clone)]
struct FileServer {
    files: Arc<Mutex<Served>>,
    hits: Arc<AtomicUsize>,
    hold: Arc<AtomicBool>,
    go: Arc<Notify>,
}

async fn serve_file(
    State(server): State<FileServer>,
    axum::extract::Path(name): axum::extract::Path<String>,
) -> (StatusCode, Vec<u8>) {
    server.hits.fetch_add(1, Ordering::SeqCst);
    while server.hold.load(Ordering::SeqCst) {
        tokio::time::timeout(Duration::from_millis(50), server.go.notified())
            .await
            .ok();
    }
    let found = server
        .files
        .lock()
        .unwrap()
        .iter()
        .find(|(n, _)| *n == name)
        .map(|(_, b)| b.clone());
    match found {
        Some(bytes) => (StatusCode::OK, bytes),
        None => (StatusCode::NOT_FOUND, Vec::new()),
    }
}

async fn start_server(files: Vec<(&str, Vec<u8>)>) -> (FileServer, String) {
    let server = FileServer {
        files: Arc::new(Mutex::new(
            files.into_iter().map(|(n, b)| (n.to_string(), b)).collect(),
        )),
        hits: Default::default(),
        hold: Default::default(),
        go: Default::default(),
    };
    let app = Router::new()
        .route("/{name}", axum::routing::get(serve_file))
        .with_state(server.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, app).await.ok();
    });
    (server, base)
}

const VAD_BYTES: &[u8] = b"vad-model-bytes";
const MODEL_BYTES: &[u8] = b"whisper-model-bytes-0123456789";

fn model_files(base: &str) -> Vec<ModelFile> {
    vec![
        ModelFile {
            name: "vad.bin".into(),
            url: format!("{base}/vad.bin"),
            size: VAD_BYTES.len() as u64,
            sha256: sha256_hex(VAD_BYTES),
        },
        ModelFile {
            name: "model.bin".into(),
            url: format!("{base}/model.bin"),
            size: MODEL_BYTES.len() as u64,
            sha256: sha256_hex(MODEL_BYTES),
        },
    ]
}

/// The fake model: its text says the language and the number of samples. While `hold` is set
/// it waits (until released or aborted), so a test can keep one transcription running.
#[derive(Default)]
struct Fake {
    hold: AtomicBool,
    started: AtomicUsize,
    running: AtomicUsize,
    max_running: AtomicUsize,
    loads: AtomicUsize,
    aborted: AtomicUsize,
}

struct FakeModel(Arc<Fake>);

impl Transcriber for FakeModel {
    fn transcribe(
        &self,
        samples: &[f32],
        language: Lang,
        abort: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<String, String> {
        let fake = &self.0;
        fake.started.fetch_add(1, Ordering::SeqCst);
        let now = fake.running.fetch_add(1, Ordering::SeqCst) + 1;
        fake.max_running.fetch_max(now, Ordering::SeqCst);
        let mut result = Ok(format!("{}:{}", language.code(), samples.len()));
        while fake.hold.load(Ordering::SeqCst) {
            if abort() {
                fake.aborted.fetch_add(1, Ordering::SeqCst);
                result = Err("aborted".to_string());
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        fake.running.fetch_sub(1, Ordering::SeqCst);
        result
    }
}

fn fake_loader(fake: &Arc<Fake>) -> Loader {
    let fake = Arc::clone(fake);
    Arc::new(move |_paths: &ModelPaths| {
        fake.loads.fetch_add(1, Ordering::SeqCst);
        Ok(Arc::new(FakeModel(Arc::clone(&fake))) as Arc<dyn Transcriber>)
    })
}

struct Ctx {
    router: Router,
    hub: Arc<VoiceHub>,
    fake: Arc<Fake>,
    server: FileServer,
    dir: std::path::PathBuf,
    service: Arc<SessionService>,
    _tmp: TempDir,
}

async fn ctx_with(idle: Duration, files: Vec<(&str, Vec<u8>)>) -> Ctx {
    let tmp = TempDir::new().unwrap();
    let (server, base) = start_server(files).await;
    let fake = Arc::new(Fake::default());
    let dir = tmp.path().join("whisper");
    let hub = Arc::new(VoiceHub::with_parts(
        dir.clone(),
        model_files(&base),
        fake_loader(&fake),
        idle,
    ));
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().unwrap(),
        config(tmp.path()),
    ));
    let router = serpiff_server::app_with_voice(Arc::clone(&service), Arc::clone(&hub));
    Ctx {
        router,
        hub,
        fake,
        server,
        dir,
        service,
        _tmp: tmp,
    }
}

async fn ctx() -> Ctx {
    ctx_with(
        Duration::from_secs(600),
        vec![
            ("vad.bin", VAD_BYTES.to_vec()),
            ("model.bin", MODEL_BYTES.to_vec()),
        ],
    )
    .await
}

const HEADER: (&str, &str) = ("x-serpiff-voice", "1");

fn request(method: &str, uri: &str, headers: &[(&str, &str)], body: Vec<u8>) -> Request<Body> {
    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    builder.body(Body::from(body)).unwrap()
}

async fn call(router: &Router, req: Request<Body>) -> (StatusCode, Value) {
    let response = router.clone().oneshot(req).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn get_status(router: &Router) -> Value {
    call(router, request("GET", "/api/voice/model", &[], vec![]))
        .await
        .1
}

async fn wait_for_state(router: &Router, state: &str) -> Value {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let status = get_status(router).await;
        if status["state"] == state {
            return status;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "never reached {state}: {status}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn transcribe_request(samples: usize) -> Request<Body> {
    request(
        "POST",
        "/api/voice/transcribe",
        &[HEADER, ("content-type", "application/octet-stream")],
        vec![0u8; samples * 2],
    )
}

async fn download(c: &Ctx) {
    let (status, _) = call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    wait_for_state(&c.router, "ready").await;
}

#[tokio::test]
async fn the_model_goes_from_absent_through_downloading_to_ready() {
    let c = ctx().await;
    let total = (VAD_BYTES.len() + MODEL_BYTES.len()) as u64;
    assert_eq!(
        get_status(&c.router).await,
        json!({"state": "absent", "total": total, "model": MODEL_NAME})
    );
    c.server.hold.store(true, Ordering::SeqCst);
    let (status, body) = call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({"state": "downloading", "received": 0, "total": total, "model": MODEL_NAME})
    );
    assert_eq!(get_status(&c.router).await["state"], "downloading");
    c.server.hold.store(false, Ordering::SeqCst);
    wait_for_state(&c.router, "ready").await;
    assert_eq!(std::fs::read(c.dir.join("vad.bin")).unwrap(), VAD_BYTES);
    assert_eq!(std::fs::read(c.dir.join("model.bin")).unwrap(), MODEL_BYTES);
    // No half-written file stays.
    let names: Vec<_> = std::fs::read_dir(&c.dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names.len(), 2, "{names:?}");
    // Already there: another POST starts nothing.
    let hits = c.server.hits.load(Ordering::SeqCst);
    let (_, body) = call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    assert_eq!(body["state"], "ready");
    assert_eq!(c.server.hits.load(Ordering::SeqCst), hits);
}

#[tokio::test]
async fn a_second_post_while_downloading_does_not_start_another() {
    let c = ctx().await;
    c.server.hold.store(true, Ordering::SeqCst);
    for _ in 0..3 {
        let (status, body) = call(
            &c.router,
            request("POST", "/api/voice/model", &[HEADER], vec![]),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["state"], "downloading");
    }
    c.server.hold.store(false, Ordering::SeqCst);
    wait_for_state(&c.router, "ready").await;
    // One request per file, not three downloads.
    assert_eq!(c.server.hits.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_wrong_checksum_fails_and_leaves_nothing() {
    let mut wrong = MODEL_BYTES.to_vec();
    wrong[0] ^= 1;
    let c = ctx_with(
        Duration::from_secs(600),
        vec![("vad.bin", VAD_BYTES.to_vec()), ("model.bin", wrong)],
    )
    .await;
    call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    let status = wait_for_state(&c.router, "failed").await;
    assert!(
        status["error"].as_str().unwrap().contains("checksum"),
        "{status}"
    );
    // The file that was right is kept; the wrong one is neither renamed into place nor left as
    // a half-written file.
    assert!(!c.dir.join("model.bin").exists());
    assert!(!c.dir.join("model.bin.part").exists());
    // `ready` needs both: the state stays failed on a read.
    assert_eq!(get_status(&c.router).await["state"], "failed");
}

#[tokio::test]
async fn a_wrong_size_fails_and_is_not_renamed() {
    let c = ctx_with(
        Duration::from_secs(600),
        vec![
            ("vad.bin", VAD_BYTES.to_vec()),
            ("model.bin", MODEL_BYTES[..5].to_vec()),
        ],
    )
    .await;
    call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    let status = wait_for_state(&c.router, "failed").await;
    assert!(
        status["error"].as_str().unwrap().contains("bytes"),
        "{status}"
    );
    assert!(!c.dir.join("model.bin").exists());
    assert!(!c.dir.join("model.bin.part").exists());
    // A later start tries again (and fails again, state back through downloading).
    let (_, body) = call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    assert!(["downloading", "failed"].contains(&body["state"].as_str().unwrap()));
}

#[tokio::test]
async fn a_missing_file_on_the_server_fails() {
    let c = ctx_with(
        Duration::from_secs(600),
        vec![("vad.bin", VAD_BYTES.to_vec())],
    )
    .await;
    call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    let status = wait_for_state(&c.router, "failed").await;
    assert!(
        status["error"].as_str().unwrap().contains("404"),
        "{status}"
    );
}

#[tokio::test]
async fn delete_cancels_a_download_and_removes_the_files() {
    let c = ctx().await;
    c.server.hold.store(true, Ordering::SeqCst);
    call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    let (status, body) = call(
        &c.router,
        request("DELETE", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["state"], "absent");
    c.server.hold.store(false, Ordering::SeqCst);
    // Give a (wrongly) surviving download the time to show itself.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(get_status(&c.router).await["state"], "absent");
    assert!(!c.dir.join("vad.bin").exists());
    assert!(!c.dir.join("model.bin").exists());

    // A downloaded model is deleted too, and the loaded one is freed.
    download(&c).await;
    let (status, _) = call(&c.router, transcribe_request(16_000)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(c.hub.is_loaded().await);
    let (_, body) = call(
        &c.router,
        request("DELETE", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    assert_eq!(body["state"], "absent");
    assert!(!c.hub.is_loaded().await);
    assert!(!c.dir.join("model.bin").exists());
    // Deleting nothing is fine.
    let (status, _) = call(
        &c.router,
        request("DELETE", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn the_mutating_routes_need_the_header() {
    let c = ctx().await;
    for (method, uri) in [
        ("POST", "/api/voice/model"),
        ("DELETE", "/api/voice/model"),
        ("POST", "/api/voice/transcribe"),
    ] {
        for headers in [vec![], vec![("x-serpiff-voice", "0")]] {
            let (status, body) = call(&c.router, request(method, uri, &headers, vec![0; 64])).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {uri}");
            assert!(body["error"].as_str().unwrap().contains("x-serpiff-voice"));
        }
    }
    // Nothing started.
    assert_eq!(c.server.hits.load(Ordering::SeqCst), 0);
    assert_eq!(get_status(&c.router).await["state"], "absent");
    // The reads need none.
    let (status, _) = call(&c.router, request("GET", "/api/voice/model", &[], vec![])).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn the_events_start_with_the_status_and_follow_it() {
    let c = ctx().await;
    let response = c
        .router
        .clone()
        .oneshot(request("GET", "/api/voice/model/events", &[], vec![]))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut stream = response.into_body().into_data_stream();
    let mut seen = String::new();
    call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    let deadline = tokio::time::Instant::now() + WAIT;
    while !seen.contains("\"ready\"") {
        let chunk = tokio::time::timeout_at(deadline, stream.next())
            .await
            .expect("no ready event")
            .expect("the stream ended")
            .unwrap();
        seen.push_str(&String::from_utf8_lossy(&chunk));
    }
    // The first event is the status when the stream is first read; the last is `ready`.
    assert!(seen.starts_with("event: status\ndata: {"), "{seen}");
    let last = seen.trim_end().rsplit("data: ").next().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(last).unwrap(),
        json!({"state": "ready", "model": MODEL_NAME})
    );
    assert!(seen.contains("\"downloading\""), "{seen}");
}

#[tokio::test]
async fn transcribe_checks_the_audio() {
    let c = ctx().await;
    download(&c).await;
    let post = |body: Vec<u8>| request("POST", "/api/voice/transcribe", &[HEADER], body);
    let (status, _) = call(&c.router, post(vec![])).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = call(&c.router, post(vec![0; 3201])).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = call(&c.router, post(vec![0; 190 * 32_000 + 2])).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    // Far over: stopped by the body limit, still a 413.
    let (status, _) = call(&c.router, post(vec![0; 190 * 32_000 + 4096])).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    // The longest allowed runs; under 0.1 second is an empty text without the model.
    let (status, body) = call(&c.router, post(vec![0; 190 * 32_000])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = call(&c.router, post(vec![0; 100])).await;
    assert_eq!((status, body), (StatusCode::OK, json!({"text": ""})));
}

#[tokio::test]
async fn transcribe_without_the_model_says_so() {
    let c = ctx().await;
    let (status, body) = call(&c.router, transcribe_request(16_000)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "voice_model_missing");
    assert_eq!(c.fake.loads.load(Ordering::SeqCst), 0);
    // While it downloads, too.
    c.server.hold.store(true, Ordering::SeqCst);
    call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    let (status, body) = call(&c.router, transcribe_request(16_000)).await;
    assert_eq!(
        (status, body["code"].as_str()),
        (StatusCode::CONFLICT, Some("voice_model_missing"))
    );
    c.server.hold.store(false, Ordering::SeqCst);
    wait_for_state(&c.router, "ready").await;
}

#[tokio::test]
async fn the_language_is_the_setting_or_the_display_language() {
    let c = ctx().await;
    download(&c).await;
    let patch = |value: Value| {
        let service = Arc::clone(&c.service);
        async move {
            let patch: serpiff_core::session::SettingsPatch =
                serde_json::from_value(value).unwrap();
            tokio::task::spawn_blocking(move || service.update_settings(patch).unwrap())
                .await
                .unwrap();
        }
    };
    patch(json!({"ui_language": "ja", "voice_language": "auto"})).await;
    let (_, body) = call(&c.router, transcribe_request(16_000)).await;
    assert_eq!(body, json!({"text": "ja:16000"}));
    patch(json!({"voice_language": "en"})).await;
    let (_, body) = call(&c.router, transcribe_request(8_000)).await;
    assert_eq!(body, json!({"text": "en:8000"}));
    patch(json!({"ui_language": "en", "voice_language": "ja"})).await;
    let (_, body) = call(&c.router, transcribe_request(16_000)).await;
    assert_eq!(body, json!({"text": "ja:16000"}));
    // The model was loaded once for all of them.
    assert_eq!(c.fake.loads.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn one_transcription_runs_at_a_time() {
    let c = ctx().await;
    download(&c).await;
    c.fake.hold.store(true, Ordering::SeqCst);
    let first = tokio::spawn({
        let router = c.router.clone();
        async move { call(&router, transcribe_request(16_000)).await }
    });
    wait_until(|| c.fake.started.load(Ordering::SeqCst) == 1).await;
    let second = tokio::spawn({
        let router = c.router.clone();
        async move { call(&router, transcribe_request(8_000)).await }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    // The second waits for the first.
    assert_eq!(c.fake.started.load(Ordering::SeqCst), 1);
    c.fake.hold.store(false, Ordering::SeqCst);
    // The language is the test machine's display language; the sample counts are what is fixed.
    let (status, body) = first.await.unwrap();
    assert_eq!(status, StatusCode::OK);
    assert!(body["text"].as_str().unwrap().ends_with(":16000"), "{body}");
    let (status, body) = second.await.unwrap();
    assert_eq!(status, StatusCode::OK);
    assert!(body["text"].as_str().unwrap().ends_with(":8000"), "{body}");
    assert_eq!(c.fake.max_running.load(Ordering::SeqCst), 1);
    assert_eq!(c.fake.started.load(Ordering::SeqCst), 2);
}

async fn wait_until(mut condition: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !condition() {
        assert!(tokio::time::Instant::now() < deadline, "timed out");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn a_dropped_request_stops_a_running_transcription_and_never_runs_a_queued_one() {
    let c = ctx().await;
    download(&c).await;
    c.fake.hold.store(true, Ordering::SeqCst);
    // The first runs; the web aborts it later.
    let first = tokio::spawn({
        let router = c.router.clone();
        async move { call(&router, transcribe_request(16_000)).await }
    });
    wait_until(|| c.fake.started.load(Ordering::SeqCst) == 1).await;
    // The second is queued behind it, and aborted while it waits.
    let second = tokio::spawn({
        let router = c.router.clone();
        async move { call(&router, transcribe_request(8_000)).await }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    second.abort();
    let _ = second.await;
    // A third that stays.
    c.fake.hold.store(true, Ordering::SeqCst);
    let third = tokio::spawn({
        let router = c.router.clone();
        async move { call(&router, transcribe_request(4_000)).await }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    // Aborting the first stops the model's work.
    first.abort();
    let _ = first.await;
    wait_until(|| c.fake.aborted.load(Ordering::SeqCst) == 1).await;
    // The third now runs (and is released); the second never did.
    wait_until(|| c.fake.started.load(Ordering::SeqCst) == 2).await;
    c.fake.hold.store(false, Ordering::SeqCst);
    let (status, body) = third.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["text"].as_str().unwrap().ends_with(":4000"), "{body}");
    assert_eq!(c.fake.started.load(Ordering::SeqCst), 2);
    assert_eq!(c.fake.max_running.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_transcription_waiting_when_the_model_is_deleted_never_runs() {
    let c = ctx().await;
    download(&c).await;
    c.fake.hold.store(true, Ordering::SeqCst);
    let running = tokio::spawn({
        let router = c.router.clone();
        async move { call(&router, transcribe_request(16_000)).await }
    });
    wait_until(|| c.fake.started.load(Ordering::SeqCst) == 1).await;
    let waiting = tokio::spawn({
        let router = c.router.clone();
        async move { call(&router, transcribe_request(8_000)).await }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    let (status, body) = call(
        &c.router,
        request("DELETE", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    assert_eq!(
        (status, body["state"].as_str()),
        (StatusCode::OK, Some("absent"))
    );
    c.fake.hold.store(false, Ordering::SeqCst);
    let (status, body) = waiting.await.unwrap();
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "voice_model_missing");
    // The one that was running was stopped by the delete: the same answer as the one that waited (the model is gone), not a cancel.
    let (status, body) = running.await.unwrap();
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "voice_model_missing");
    // Only the one that was running ever started, and the model was not loaded again.
    assert_eq!(c.fake.started.load(Ordering::SeqCst), 1);
    assert_eq!(c.fake.loads.load(Ordering::SeqCst), 1);
    assert!(!c.hub.is_loaded().await);
}

#[tokio::test]
async fn an_idle_model_is_released_and_loaded_again_when_needed() {
    let c = ctx_with(
        Duration::from_millis(150),
        vec![
            ("vad.bin", VAD_BYTES.to_vec()),
            ("model.bin", MODEL_BYTES.to_vec()),
        ],
    )
    .await;
    download(&c).await;
    assert!(
        !c.hub.is_loaded().await,
        "loaded only by the first transcription"
    );
    let (status, _) = call(&c.router, transcribe_request(16_000)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(c.hub.is_loaded().await);
    assert_eq!(c.fake.loads.load(Ordering::SeqCst), 1);
    // A transcription inside the time keeps it loaded past the first deadline.
    tokio::time::sleep(Duration::from_millis(100)).await;
    call(&c.router, transcribe_request(16_000)).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(c.hub.is_loaded().await);
    wait_until_async(|| async { !c.hub.is_loaded().await }).await;
    let (status, _) = call(&c.router, transcribe_request(16_000)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(c.fake.loads.load(Ordering::SeqCst), 2);
}

async fn wait_until_async<F: std::future::Future<Output = bool>>(mut condition: impl FnMut() -> F) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !condition().await {
        assert!(tokio::time::Instant::now() < deadline, "timed out");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn a_file_with_the_wrong_size_at_load_time_is_deleted() {
    let c = ctx().await;
    download(&c).await;
    // Changed behind our back (the status was `ready` when it was last published).
    std::fs::write(c.dir.join("model.bin"), b"short").unwrap();
    let (status, body) = call(&c.router, transcribe_request(16_000)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "voice_model_invalid");
    assert!(!c.dir.join("model.bin").exists());
    assert!(!c.dir.join("vad.bin").exists());
    assert_eq!(c.fake.loads.load(Ordering::SeqCst), 0);
    assert_eq!(get_status(&c.router).await["state"], "absent");
}

#[tokio::test]
async fn files_already_on_disk_make_a_new_hub_ready() {
    let c = ctx().await;
    download(&c).await;
    let again = VoiceHub::with_parts(
        c.dir.clone(),
        {
            let (_, base) = start_server(vec![]).await;
            model_files(&base)
        },
        fake_loader(&c.fake),
        Duration::from_secs(1),
    );
    assert_eq!(
        again.status().to_json(),
        json!({"state": "ready", "model": MODEL_NAME})
    );
}

/// The real model on a real recording (not run by default: it needs the 870MB model).
/// `SERPIFF_VOICE_MODEL_DIR` is a folder with `ggml-large-v3-turbo-q8_0.bin` and
/// `ggml-silero-v6.2.0.bin`; `SERPIFF_VOICE_WAVS` is a `:`-separated list of 16kHz mono s16 WAV
/// files; `SERPIFF_VOICE_LANG` is `ja` (default) or `en`. Prints each text and its time:
/// `cargo test -p serpiff-server --test voice real_model -- --ignored --nocapture`.
#[test]
#[ignore = "needs the real model"]
fn real_model_transcribes_recordings() {
    use serpiff_server::voice::{MODEL_NAME, VAD_NAME, WhisperTranscriber, pcm_s16le_to_f32};

    let dir =
        std::path::PathBuf::from(std::env::var("SERPIFF_VOICE_MODEL_DIR").expect("model dir"));
    let wavs = std::env::var("SERPIFF_VOICE_WAVS").expect("wav list");
    let language = if std::env::var("SERPIFF_VOICE_LANG").as_deref() == Ok("en") {
        Lang::En
    } else {
        Lang::Ja
    };
    let started = std::time::Instant::now();
    let model = WhisperTranscriber::load(&ModelPaths {
        model: dir.join(MODEL_NAME),
        vad: dir.join(VAD_NAME),
    })
    .expect("load");
    println!("load: {:?}", started.elapsed());
    for wav in wavs.split(':') {
        let bytes = std::fs::read(wav).expect("read wav");
        // The samples start after the "data" chunk header.
        let at = bytes
            .windows(4)
            .position(|w| w == b"data")
            .expect("data chunk")
            + 8;
        let samples = pcm_s16le_to_f32(&bytes[at..]);
        let started = std::time::Instant::now();
        let text = model
            .transcribe(&samples, language, Arc::new(|| false))
            .expect("transcribe");
        println!(
            "{wav}: {:.1}s of audio in {:?}\n{text}\n",
            samples.len() as f32 / 16_000.0,
            started.elapsed()
        );
        assert!(!text.is_empty());
    }
    // Ten seconds of silence: the VAD finds no speech, and no text comes (nothing is invented).
    let silence = model
        .transcribe(&vec![0.0; 10 * 16_000], language, Arc::new(|| false))
        .expect("silence");
    assert_eq!(silence, "");
    // An abort stops the run (here, one that is asked for from the start).
    let bytes = std::fs::read(wavs.split(':').next().unwrap()).unwrap();
    let at = bytes.windows(4).position(|w| w == b"data").unwrap() + 8;
    let started = std::time::Instant::now();
    let aborted = model.transcribe(&pcm_s16le_to_f32(&bytes[at..]), language, Arc::new(|| true));
    println!("abort: {aborted:?} after {:?}", started.elapsed());
    assert!(aborted.is_err());
}

/// A real socket with `axum::serve` (the router's `oneshot` has no connection to close): a client that drops its request while the
/// inference runs makes the server's handler future drop, which stops the inference.
#[tokio::test]
async fn dropping_the_request_over_a_real_connection_stops_the_inference() {
    let c = ctx().await;
    download(&c).await;
    c.fake.hold.store(true, Ordering::SeqCst);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "http://{}/api/voice/transcribe",
        listener.local_addr().unwrap()
    );
    let router = c.router.clone();
    tokio::spawn(async move {
        axum::serve(listener, router).await.ok();
    });
    // Keep-alive: the client's pool keeps the connection, as the browser's does.
    let client = reqwest::Client::new();
    let sent = tokio::spawn({
        let client = client.clone();
        async move {
            client
                .post(url)
                .header("x-serpiff-voice", "1")
                .header("content-type", "application/octet-stream")
                .body(vec![0u8; 32_000])
                .send()
                .await
        }
    });
    wait_until(|| c.fake.started.load(Ordering::SeqCst) == 1).await;
    // The `fetch` is aborted: the request future goes, and with it the connection that carried it.
    sent.abort();
    wait_until(|| c.fake.aborted.load(Ordering::SeqCst) == 1).await;
    wait_until(|| c.fake.running.load(Ordering::SeqCst) == 0).await;
}

async fn failing_loader_hub(c: &Ctx) -> Router {
    let loader: Loader = Arc::new(|_: &ModelPaths| Err("bad magic".to_string()));
    let hub = Arc::new(VoiceHub::with_parts(
        c.dir.clone(),
        c.hub.files_for_test(),
        loader,
        Duration::from_secs(600),
    ));
    serpiff_server::app_with_voice(Arc::clone(&c.service), hub)
}

#[tokio::test]
async fn a_model_that_does_not_load_and_whose_checksum_is_wrong_is_deleted_and_asked_for_again() {
    let c = ctx().await;
    download(&c).await;
    // The same size, other bytes.
    std::fs::write(c.dir.join("model.bin"), vec![b'x'; MODEL_BYTES.len()]).unwrap();
    let router = failing_loader_hub(&c).await;
    let (status, body) = call(&router, transcribe_request(16_000)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "voice_model_invalid");
    assert!(!c.dir.join("model.bin").exists());
    assert_eq!(get_status(&router).await["state"], "absent");
}

#[tokio::test]
async fn a_model_that_does_not_load_but_is_intact_is_kept_and_reported_as_an_error() {
    let c = ctx().await;
    download(&c).await;
    let router = failing_loader_hub(&c).await;
    let (status, body) = call(&router, transcribe_request(16_000)).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(body["error"].as_str().unwrap().contains("bad magic"));
    assert_eq!(std::fs::read(c.dir.join("model.bin")).unwrap(), MODEL_BYTES);
    assert_eq!(get_status(&router).await["state"], "ready");
}

#[tokio::test]
async fn only_old_half_written_files_are_removed() {
    let c = ctx().await;
    std::fs::create_dir_all(&c.dir).unwrap();
    std::fs::write(c.dir.join("model.bin.part"), b"half").unwrap();
    // Just written: maybe another process's download.
    c.hub.remove_stale_parts();
    assert!(c.dir.join("model.bin.part").exists());
    tokio::time::sleep(Duration::from_millis(30)).await;
    c.hub
        .remove_stale_parts_older_than(Duration::from_millis(10));
    assert!(!c.dir.join("model.bin.part").exists());
}

#[tokio::test]
async fn every_state_carries_the_models_display_name() {
    let c = ctx().await;
    assert_eq!(get_status(&c.router).await["model"], MODEL_NAME);
    assert_eq!(
        MODEL_NAME,
        serpiff_server::voice::MODEL_DISPLAY_NAME,
        "the test's copy follows the constant"
    );
    c.server.hold.store(true, Ordering::SeqCst);
    let (_, body) = call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    assert_eq!(body["model"], MODEL_NAME);
    let (_, body) = call(
        &c.router,
        request("DELETE", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    assert_eq!(body["model"], MODEL_NAME);
    c.server.hold.store(false, Ordering::SeqCst);
    download(&c).await;
    assert_eq!(get_status(&c.router).await["model"], MODEL_NAME);
    // The failed state too.
    c.server.files.lock().unwrap().clear();
    call(
        &c.router,
        request("DELETE", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    call(
        &c.router,
        request("POST", "/api/voice/model", &[HEADER], vec![]),
    )
    .await;
    let failed = wait_for_state(&c.router, "failed").await;
    assert_eq!(failed["model"], MODEL_NAME);
}
