//! `GET` / `POST` / `DELETE /api/consent` (docs/design.md §22 「使用許諾契約書と
//! プライバシーポリシーへの同意」).

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::consent::current_versions;
use serpiff_core::session::{SessionService, SettingsPatch};
use serpiff_core::store::Store;
use serpiff_i18n::UiLanguage;

fn config(dir: &TempDir) -> Config {
    Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: dir.path().to_path_buf(),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: dir.path().join("lfs-cache"),
        cargo_target_root: dir.path().join("cargo-target"),
        kotlin_lsp_root: dir.path().join("kotlin-lsp"),
        swiftpm_scratch_root: dir.path().join("swiftpm-scratch"),
        jdtls_data_root: dir.path().join("jdtls"),
        roslyn_artifacts_root: dir.path().join("csharp"),
        clangd_data_root: dir.path().join("cpp"),
        xcode_data_root: dir.path().join("xcode"),
        lsp_orphans_root: dir.path().join("lsp-orphans"),
        setup_logs_root: dir.path().join("setup-logs"),
        storybook_root: dir.path().join("storybook"),
        bot_avatars_root: dir.path().join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    }
}

fn router(dir: &TempDir) -> Router {
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().expect("store"),
        config(dir),
    ));
    serpiff_server::app(service).0
}

async fn call(router: &Router, method: &str, body: Option<Value>) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri("/api/consent");
    let body = match body {
        Some(v) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(serde_json::to_vec(&v).unwrap())
        }
        None => Body::empty(),
    };
    let response = router
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn consent_is_required_until_the_current_versions_are_posted() {
    let dir = TempDir::new().unwrap();
    let router = router(&dir);
    let v = current_versions();

    let (status, body) = call(&router, "GET", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["required"], true);
    assert_eq!(body["eula_version"], v.eula);
    assert_eq!(body["privacy_version"], v.privacy);
    assert_eq!(body["accepted"], Value::Null);

    let post = json!({ "eula_version": v.eula, "privacy_version": v.privacy });
    let (status, body) = call(&router, "POST", Some(post)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["required"], false);
    assert_eq!(body["accepted"]["eula_version"], v.eula);
    assert!(
        body["accepted"]["accepted_at"]
            .as_str()
            .unwrap()
            .ends_with('Z')
    );

    let (_, body) = call(&router, "GET", None).await;
    assert_eq!(body["required"], false);
}

#[tokio::test]
async fn a_stale_version_is_a_409_and_records_nothing() {
    let dir = TempDir::new().unwrap();
    let router = router(&dir);
    let v = current_versions();

    let stale = json!({ "eula_version": v.eula + 1, "privacy_version": v.privacy });
    let (status, body) = call(&router, "POST", Some(stale)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "stale_version");

    let (_, body) = call(&router, "GET", None).await;
    assert_eq!(body["required"], true);
}

#[tokio::test]
async fn a_stale_privacy_version_alone_is_a_409() {
    let dir = TempDir::new().unwrap();
    let router = router(&dir);
    let v = current_versions();
    let stale = json!({ "eula_version": v.eula, "privacy_version": v.privacy + 1 });
    let (status, body) = call(&router, "POST", Some(stale)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "stale_version");
}

#[tokio::test]
async fn a_malformed_body_is_a_4xx() {
    let dir = TempDir::new().unwrap();
    let router = router(&dir);
    for body in [
        json!({}),
        json!({ "eula_version": 1 }),
        json!({ "eula_version": "1", "privacy_version": "1" }),
        json!({ "eula_version": -1, "privacy_version": 1 }),
    ] {
        let (status, _) = call(&router, "POST", Some(body)).await;
        assert!(status.is_client_error(), "{status}");
    }
    let (_, body) = call(&router, "GET", None).await;
    assert_eq!(body["required"], true);
}

// Stage 2: the gate (docs/design.md §22 「止め方」).

fn gated_router(dir: &TempDir, token: Option<&str>, seed: Option<&str>) -> Router {
    let store = Store::open_in_memory().expect("store");
    if let Some(raw) = seed {
        store
            .set_setting(serpiff_core::store::SETTING_CONSENT, raw)
            .unwrap();
    }
    let service = Arc::new(SessionService::new(store, config(dir)));
    serpiff_server::app_with_consent_gate(service, token.map(str::to_string)).0
}

async fn get(router: &Router, uri: &str, token: Option<&str>) -> (StatusCode, Value) {
    request(router, "GET", uri, token).await
}

async fn request(
    router: &Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(token) = token {
        builder = builder.header("x-serpiff-token", token);
    }
    let response = router
        .clone()
        .oneshot(builder.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn get_raw(router: &Router, uri: &str) -> (StatusCode, String) {
    let response = router
        .clone()
        .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

#[tokio::test]
async fn the_api_is_refused_until_consent_is_posted() {
    let dir = TempDir::new().unwrap();
    let router = gated_router(&dir, None, None);

    // The stream and the shell are refused before their handlers run, session or not.
    for uri in [
        "/api/repos",
        "/api/sessions",
        "/api/settings",
        "/api/sessions/1/events",
        "/api/sessions/1/terminal",
    ] {
        let (status, body) = get(&router, uri, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{uri}");
        assert_eq!(body["code"], "consent_required", "{uri}");
    }
    // A wrong method on a real path is gated like the token check.
    let (status, body) = request(&router, "PUT", "/api/repos", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "consent_required");

    // The consent route itself and the static files stay open.
    let (status, body) = call(&router, "GET", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["required"], true);
    for uri in [
        "/",
        "/legal.html",
        "/third-party-licenses.html",
        "/third-party-licenses.ja.html",
    ] {
        let (status, body) = get_raw(&router, uri).await;
        assert_ne!(status, StatusCode::FORBIDDEN, "{uri}");
        assert!(!body.contains("consent_required"), "{uri}");
    }

    let v = current_versions();
    let post = json!({ "eula_version": v.eula, "privacy_version": v.privacy });
    let (status, _) = call(&router, "POST", Some(post)).await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = get(&router, "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn a_stale_post_keeps_the_gate_closed() {
    let dir = TempDir::new().unwrap();
    let router = gated_router(&dir, None, None);
    let v = current_versions();
    let stale = json!({ "eula_version": v.eula + 1, "privacy_version": v.privacy });
    let (status, _) = call(&router, "POST", Some(stale)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = get(&router, "/api/repos", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn an_old_version_record_still_refuses() {
    let dir = TempDir::new().unwrap();
    // Versions below the current ones (they start at 1).
    let old = r#"[{"eula_version":0,"privacy_version":0,"accepted_at":"2026-01-01T00:00:00Z"}]"#;
    let router = gated_router(&dir, None, Some(old));
    let (status, body) = get(&router, "/api/repos", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "consent_required");
}

#[tokio::test]
async fn a_current_record_at_startup_opens_the_gate() {
    let dir = TempDir::new().unwrap();
    let v = current_versions();
    let raw = format!(
        r#"[{{"eula_version":{},"privacy_version":{},"accepted_at":"2026-01-01T00:00:00Z"}}]"#,
        v.eula, v.privacy
    );
    let router = gated_router(&dir, None, Some(&raw));
    let (status, _) = get(&router, "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn the_startup_token_is_checked_before_consent() {
    let dir = TempDir::new().unwrap();
    let router = gated_router(&dir, Some("secret"), None);
    for (method, uri) in [("GET", "/api/repos"), ("PUT", "/api/repos")] {
        let (status, _) = request(&router, method, uri, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
    }
    let (status, _) = request(&router, "GET", "/api/consent", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, body) = get(&router, "/api/repos", Some("secret")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "consent_required");
}

#[tokio::test]
async fn entries_for_tests_do_not_require_consent() {
    let dir = TempDir::new().unwrap();
    let router = router(&dir);
    let (status, _) = get(&router, "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);
}

// The first-run onboarding (docs/design.md §22 「初回起動の案内」).

fn post_body() -> Value {
    let v = current_versions();
    json!({ "eula_version": v.eula, "privacy_version": v.privacy })
}

async fn onboarding(router: &Router, method: &str) -> (StatusCode, Value) {
    request(router, method, "/api/onboarding", None).await
}

#[tokio::test]
async fn delete_withdraws_the_agreement_and_closes_the_gate() {
    let dir = TempDir::new().unwrap();
    let router = gated_router(&dir, None, None);
    let (status, _) = call(&router, "POST", Some(post_body())).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = get(&router, "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = call(&router, "DELETE", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["required"], true);
    assert_eq!(body["accepted"], Value::Null);
    let (_, body) = call(&router, "GET", None).await;
    assert_eq!(body["required"], true);
    assert_eq!(body["accepted"], Value::Null);

    let (status, body) = get(&router, "/api/repos", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "consent_required");
    // The guide resumes at the agreement, not at the welcome.
    let (_, body) = onboarding(&router, "GET").await;
    assert_eq!(body, json!({ "required": true, "step": "setup" }));

    // Agreeing again opens the gate.
    let (status, body) = call(&router, "POST", Some(post_body())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["required"], false);
    let (status, _) = get(&router, "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn posting_the_same_versions_twice_records_once_and_keeps_the_gate_open() {
    let dir = TempDir::new().unwrap();
    let store = Store::open_in_memory().unwrap();
    let service = Arc::new(SessionService::new(store, config(&dir)));
    let router = serpiff_server::app_with_consent_gate(Arc::clone(&service), None).0;
    let records = || {
        let raw = service
            .store()
            .get_setting(serpiff_core::store::SETTING_CONSENT)
            .unwrap()
            .unwrap();
        serde_json::from_str::<Vec<Value>>(&raw).unwrap()
    };

    let (status, first) = call(&router, "POST", Some(post_body())).await;
    assert_eq!(status, StatusCode::OK);
    let started = service
        .store()
        .get_setting(serpiff_core::store::SETTING_ONBOARDING)
        .unwrap();
    assert!(started.is_some());
    let (status, second) = call(&router, "POST", Some(post_body())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(first, second);
    assert_eq!(records().len(), 1);
    // The onboarding record is the one the first post wrote, and the gate is open.
    assert_eq!(
        service
            .store()
            .get_setting(serpiff_core::store::SETTING_ONBOARDING)
            .unwrap(),
        started
    );
    let (status, _) = get(&router, "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);

    // After a withdrawal the same versions are recorded again.
    let (_, body) = call(&router, "DELETE", None).await;
    assert_eq!(body["required"], true);
    let (status, body) = call(&router, "POST", Some(post_body())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["required"], false);
    assert_eq!(records().len(), 2);
    let (status, _) = get(&router, "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn delete_without_a_record_is_a_no_op() {
    let dir = TempDir::new().unwrap();
    let router = gated_router(&dir, None, None);
    let (status, body) = call(&router, "DELETE", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["required"], true);
}

#[tokio::test]
async fn onboarding_goes_from_welcome_to_setup_to_done() {
    let dir = TempDir::new().unwrap();
    let router = router(&dir);

    let (status, body) = onboarding(&router, "GET").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "required": true, "step": "welcome" }));

    let (status, _) = call(&router, "POST", Some(post_body())).await;
    assert_eq!(status, StatusCode::OK);
    let (_, body) = onboarding(&router, "GET").await;
    assert_eq!(body, json!({ "required": true, "step": "setup" }));

    let (status, body) = onboarding(&router, "POST").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["required"], false);
    let (_, body) = onboarding(&router, "GET").await;
    assert_eq!(body["required"], false);
}

#[tokio::test]
async fn someone_with_an_earlier_consent_is_not_onboarded() {
    let dir = TempDir::new().unwrap();
    let v = current_versions();
    let raw = format!(
        r#"[{{"eula_version":{},"privacy_version":{},"accepted_at":"2026-01-01T00:00:00Z"}}]"#,
        v.eula, v.privacy
    );
    let router = gated_router(&dir, None, Some(&raw));
    let (status, body) = onboarding(&router, "GET").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["required"], false);
}

#[tokio::test]
async fn onboarding_is_outside_the_consent_gate_but_not_the_token() {
    let dir = TempDir::new().unwrap();
    let router = gated_router(&dir, Some("secret"), None);
    let (status, _) = request(&router, "GET", "/api/onboarding", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    for method in ["GET", "POST"] {
        let (status, body) = request(&router, method, "/api/onboarding", Some("secret")).await;
        assert_eq!(status, StatusCode::OK, "{method}");
        assert_ne!(body["code"], "consent_required");
    }
}

#[tokio::test]
async fn language_is_outside_the_consent_gate_but_not_the_token() {
    let dir = TempDir::new().unwrap();
    let router = gated_router(&dir, Some("secret"), None);
    let (status, _) = request(&router, "GET", "/api/language", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, body) = request(&router, "GET", "/api/language", Some("secret")).await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(body["code"], "consent_required");
    assert!(["en", "ja"].contains(&body["language"].as_str().unwrap()));
}

#[tokio::test]
async fn language_matches_the_settings_language_before_consent() {
    for setting in [UiLanguage::Ja, UiLanguage::En, UiLanguage::Auto] {
        let dir = TempDir::new().unwrap();
        let service = Arc::new(SessionService::new(
            Store::open_in_memory().expect("store"),
            config(&dir),
        ));
        service
            .update_settings(SettingsPatch {
                ui_language: Some(setting),
                ..Default::default()
            })
            .unwrap();
        let expected = serde_json::to_value(service.settings().unwrap().language).unwrap();
        let router = serpiff_server::app_with_consent_gate(service, None).0;
        let (status, body) = get(&router, "/api/language", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, json!({ "language": expected }));
        // Another path is still gated, so this ran with the gate on.
        let (status, _) = get(&router, "/api/settings", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn only_the_exact_language_path_is_outside_the_gate() {
    let dir = TempDir::new().unwrap();
    let router = gated_router(&dir, Some("secret"), None);
    let (status, body) = get(&router, "/api/languages", Some("secret")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "consent_required");
    // Read-only: other methods reach the router and are refused as such, not by the gate.
    let (status, _) = request(&router, "POST", "/api/language", Some("secret")).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
}

#[tokio::test]
async fn a_renewed_consent_does_not_restart_the_onboarding() {
    let dir = TempDir::new().unwrap();
    let store = Store::open_in_memory().unwrap();
    // An older version's record, no onboarding record.
    store
        .set_setting(
            serpiff_core::store::SETTING_CONSENT,
            r#"[{"eula_version":0,"privacy_version":0,"accepted_at":"2026-01-01T00:00:00Z"}]"#,
        )
        .unwrap();
    let service = Arc::new(SessionService::new(store, config(&dir)));
    let router = serpiff_server::app_with_consent_gate(Arc::clone(&service), None).0;

    let (status, _) = call(&router, "POST", Some(post_body())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        service
            .store()
            .get_setting(serpiff_core::store::SETTING_ONBOARDING)
            .unwrap(),
        None
    );
    let (_, body) = onboarding(&router, "GET").await;
    assert_eq!(body["required"], false);
}

#[tokio::test]
async fn registered_repositories_without_consent_mean_no_onboarding() {
    let dir = TempDir::new().unwrap();
    let store = Store::open_in_memory().unwrap();
    store
        .insert_repo(&serpiff_core::store::NewRepo {
            path: "/repo".into(),
            owner: "o".into(),
            name: "r".into(),
            worktree_root: None,
        })
        .unwrap();
    let service = Arc::new(SessionService::new(store, config(&dir)));
    let router = serpiff_server::app_with_consent_gate(Arc::clone(&service), None).0;

    // Only the consent screen is shown to them, and agreeing starts no onboarding.
    let (_, body) = onboarding(&router, "GET").await;
    assert_eq!(body["required"], false);
    let (status, _) = call(&router, "POST", Some(post_body())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        service
            .store()
            .get_setting(serpiff_core::store::SETTING_ONBOARDING)
            .unwrap(),
        None
    );
    let (_, body) = onboarding(&router, "GET").await;
    assert_eq!(body["required"], false);
}

#[tokio::test]
async fn the_first_consent_writes_started_at_once() {
    let dir = TempDir::new().unwrap();
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().unwrap(),
        config(&dir),
    ));
    let router = serpiff_server::app_with_consent_gate(Arc::clone(&service), None).0;
    let read = || -> Value {
        let raw = service
            .store()
            .get_setting(serpiff_core::store::SETTING_ONBOARDING)
            .unwrap()
            .expect("onboarding record");
        serde_json::from_str(&raw).unwrap()
    };

    call(&router, "POST", Some(post_body())).await;
    let first = read();
    assert!(first["started_at"].as_str().unwrap().ends_with('Z'));
    assert_eq!(first["completed_at"], Value::Null);

    // A second consent leaves it alone.
    call(&router, "POST", Some(post_body())).await;
    assert_eq!(read(), first);
}

#[tokio::test]
async fn a_stale_post_does_not_start_the_onboarding() {
    let dir = TempDir::new().unwrap();
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().unwrap(),
        config(&dir),
    ));
    let router = serpiff_server::app_with_consent_gate(Arc::clone(&service), None).0;
    let v = current_versions();
    let stale = json!({ "eula_version": v.eula + 1, "privacy_version": v.privacy });
    let (status, _) = call(&router, "POST", Some(stale)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(
        service
            .store()
            .get_setting(serpiff_core::store::SETTING_ONBOARDING)
            .unwrap(),
        None
    );
}

#[tokio::test]
async fn an_unreadable_consent_value_counts_as_the_first_consent() {
    let dir = TempDir::new().unwrap();
    let store = Store::open_in_memory().unwrap();
    store
        .set_setting(serpiff_core::store::SETTING_CONSENT, "{")
        .unwrap();
    let service = Arc::new(SessionService::new(store, config(&dir)));
    let router = serpiff_server::app_with_consent_gate(Arc::clone(&service), None).0;
    let (status, _) = call(&router, "POST", Some(post_body())).await;
    assert_eq!(status, StatusCode::OK);
    let raw = service
        .store()
        .get_setting(serpiff_core::store::SETTING_ONBOARDING)
        .unwrap()
        .expect("onboarding record");
    let record: Value = serde_json::from_str(&raw).unwrap();
    assert!(record["started_at"].as_str().unwrap().ends_with('Z'));
}

// A retry after `started_at` was written but no consent was: still the first
// consent, `started_at` is kept, and before the retry it is "required, welcome".
#[tokio::test]
async fn started_at_without_consent_is_welcome_and_a_retry_keeps_it() {
    let dir = TempDir::new().unwrap();
    let store = Store::open_in_memory().unwrap();
    let started = r#"{"started_at":"2026-01-01T00:00:00Z","completed_at":null}"#;
    store
        .set_setting(serpiff_core::store::SETTING_ONBOARDING, started)
        .unwrap();
    let service = Arc::new(SessionService::new(store, config(&dir)));
    let router = serpiff_server::app_with_consent_gate(Arc::clone(&service), None).0;

    let (_, body) = onboarding(&router, "GET").await;
    assert_eq!(body, json!({ "required": true, "step": "welcome" }));

    let (status, _) = call(&router, "POST", Some(post_body())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        service
            .store()
            .get_setting(serpiff_core::store::SETTING_ONBOARDING)
            .unwrap()
            .as_deref(),
        Some(started)
    );
    let (_, body) = onboarding(&router, "GET").await;
    assert_eq!(body, json!({ "required": true, "step": "setup" }));
}
