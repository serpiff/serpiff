//! Remote access from a phone (docs/design.md §91): the outward router's allowlist, the device
//! tokens and pairing, the `*.ts.net` same-origin check, the settings API on the main router and
//! the listener itself.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use serde_json::{Value, json};
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::{RemoteSettings, Store};
use serpiff_server::AppState;

fn service() -> Arc<SessionService> {
    let w = std::env::temp_dir();
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: w.clone(),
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
        develop_worktree_root: PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    Arc::new(SessionService::new(
        Store::open_in_memory().unwrap(),
        config,
    ))
}

struct Env {
    main: Router,
    remote: Router,
    state: AppState,
}

fn env() -> Env {
    let (main, remote, state) = serpiff_server::app_with_remote(service());
    Env {
        main,
        remote,
        state,
    }
}

const HOST: &str = "mac.tail1234.ts.net";

/// A request as `tailscale serve` forwards it, unless `headers` change that.
async fn call(
    router: &Router,
    method: &str,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(uri);
    for (k, v) in headers {
        b = b.header(*k, *v);
    }
    let body = match body {
        Some(v) => {
            b = b.header("content-type", "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let response = router.clone().oneshot(b.body(body).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn ts_headers(token: Option<&str>) -> Vec<(&str, &str)> {
    let mut h = vec![("host", HOST), ("tailscale-user-login", "me@example.com")];
    if let Some(t) = token {
        h.push(("x-serpiff-token", t));
    }
    h
}

async fn remote(
    e: &Env,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    call(&e.remote, method, uri, &ts_headers(token), body).await
}

/// Pairs a device through the real flow and returns its token.
async fn pair(e: &Env, name: &str) -> String {
    let (status, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    assert_eq!(status, StatusCode::OK, "{issued}");
    let code = issued["code"].as_str().unwrap().to_string();
    let (status, body) = remote(
        e,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": code, "device_name": name})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["token"].as_str().unwrap().to_string()
}

fn is_forbidden(status: StatusCode, body: &Value) -> bool {
    status == StatusCode::FORBIDDEN && body["code"] == "remote_forbidden"
}

#[tokio::test]
async fn pairing_issues_a_working_token_and_the_code_is_used_up() {
    let e = env();
    let (status, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    assert_eq!(status, StatusCode::OK);
    let code = issued["code"].as_str().unwrap().to_string();
    assert_eq!(code.len(), 8);
    assert!(
        code.bytes()
            .all(|b| b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789".contains(&b))
    );
    assert!(issued["expires_at"].as_str().unwrap().ends_with('Z'));
    assert_eq!(issued["pair_url"], Value::Null);

    // Typed lowercase with a dash, as a person might.
    let typed = format!("{}-{}", &code[..4], &code[4..]).to_lowercase();
    let (status, body) = remote(
        &e,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": typed, "device_name": "iPhone"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let token = body["token"].as_str().unwrap().to_string();
    assert_eq!(token.len(), 64);

    assert_eq!(
        remote(&e, "GET", "/api/emojis", Some(&token), None).await.0,
        StatusCode::OK
    );
    // What the machine can do (docs/design.md §109) is served from outside too.
    let (status, features) = remote(&e, "GET", "/api/features", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK, "{features}");
    assert_eq!(features["keep_awake"], json!(!cfg!(windows)));

    // The database holds the hash, not the token.
    let devices = e.state.service.store().list_remote_devices().unwrap();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].name, "iPhone");
    assert!(
        e.state
            .service
            .store()
            .find_remote_device(&token)
            .unwrap()
            .is_none()
    );

    // One use only.
    let (status, body) = remote(
        &e,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": code, "device_name": "again"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid_pairing_code");
}

#[tokio::test]
async fn five_wrong_codes_invalidate_the_code() {
    let e = env();
    let (_, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    let code = issued["code"].as_str().unwrap().to_string();
    for _ in 0..5 {
        let (status, body) = remote(
            &e,
            "POST",
            "/api/remote/pair",
            None,
            Some(json!({"code": "WRONGCODE", "device_name": "x"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "invalid_pairing_code");
    }
    // The right code no longer works.
    let (status, _) = remote(
        &e,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": code, "device_name": "x"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        e.state
            .service
            .store()
            .list_remote_devices()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn four_wrong_codes_leave_the_code_alive() {
    let e = env();
    let (_, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    let code = issued["code"].as_str().unwrap().to_string();
    for _ in 0..4 {
        remote(
            &e,
            "POST",
            "/api/remote/pair",
            None,
            Some(json!({"code": "WRONGCODE", "device_name": "x"})),
        )
        .await;
    }
    let (status, _) = remote(
        &e,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": code})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // An empty device name falls back.
    assert_eq!(
        e.state.service.store().list_remote_devices().unwrap()[0].name,
        "Phone"
    );
}

#[tokio::test]
async fn deleting_the_pairing_code_invalidates_it_and_is_204_without_one() {
    let e = env();
    let (status, _) = call(&e.main, "DELETE", "/api/remote/pairing-code", &[], None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    let (status, _) = call(&e.main, "DELETE", "/api/remote/pairing-code", &[], None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, body) = remote(
        &e,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": issued["code"], "device_name": "x"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "invalid_pairing_code");
}

async fn code_state(e: &Env) -> Value {
    let (status, body) = call(&e.main, "GET", "/api/remote/pairing-code", &[], None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

async fn pair_with_code(e: &Env, code: &str, name: &str) -> (StatusCode, Value) {
    remote(
        e,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": code, "device_name": name})),
    )
    .await
}

#[tokio::test]
async fn the_pairing_code_state_follows_the_code() {
    let e = env();
    let none = json!({"code": null, "state": "none", "device": null});
    assert_eq!(code_state(&e).await, none);

    let (_, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    let code = issued["code"].as_str().unwrap().to_string();
    assert_eq!(
        code_state(&e).await,
        json!({"code": code, "state": "active", "device": null})
    );

    let (status, _) = pair_with_code(&e, &code, "iPhone").await;
    assert_eq!(status, StatusCode::OK);
    let id = e.state.service.store().list_remote_devices().unwrap()[0].id;
    assert_eq!(
        code_state(&e).await,
        json!({"code": code, "state": "used", "device": {"id": id, "name": "iPhone"}})
    );
    // Used up: a second pair with it is refused and does not change the result.
    let (status, body) = pair_with_code(&e, &code, "again").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "invalid_pairing_code");
    assert_eq!(code_state(&e).await["device"]["name"], "iPhone");

    // A new code clears the result.
    let (_, second) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    assert_eq!(
        code_state(&e).await,
        json!({"code": second["code"], "state": "active", "device": null})
    );

    // Cancel.
    call(&e.main, "DELETE", "/api/remote/pairing-code", &[], None).await;
    assert_eq!(code_state(&e).await, none);

    // Used, then cancel: also none.
    let (_, third) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    pair_with_code(&e, third["code"].as_str().unwrap(), "x").await;
    call(&e.main, "DELETE", "/api/remote/pairing-code", &[], None).await;
    assert_eq!(code_state(&e).await, none);
}

#[tokio::test]
async fn five_wrong_codes_make_the_state_none() {
    let e = env();
    call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    for _ in 0..5 {
        let (status, _) = pair_with_code(&e, "AAAAAAAA", "x").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    assert_eq!(code_state(&e).await["state"], "none");
}

#[tokio::test]
async fn turning_remote_access_off_makes_the_state_none() {
    let e = env();
    call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"enabled": false})),
    )
    .await;
    assert_eq!(code_state(&e).await["state"], "none");
}

#[tokio::test]
async fn a_new_code_replaces_the_old_one() {
    let e = env();
    let (_, first) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    let (_, second) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    let (status, _) = remote(
        &e,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": first["code"], "device_name": "x"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = remote(
        &e,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": second["code"], "device_name": "x"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn a_token_is_required_and_a_revoked_device_is_401() {
    let e = env();
    assert_eq!(
        remote(&e, "GET", "/api/emojis", None, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        remote(&e, "GET", "/api/emojis", Some("nope"), None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let token = pair(&e, "iPhone").await;
    // The query form (SSE, <img>) works too.
    assert_eq!(
        remote(&e, "GET", &format!("/api/emojis?token={token}"), None, None)
            .await
            .0,
        StatusCode::OK
    );
    let (_, list) = call(&e.main, "GET", "/api/remote/devices", &[], None).await;
    let id = list["devices"][0]["id"].as_i64().unwrap();
    assert!(list["devices"][0]["last_used_at"].is_string());
    let (status, _) = call(
        &e.main,
        "DELETE",
        &format!("/api/remote/devices/{id}"),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        remote(&e, "GET", "/api/emojis", Some(&token), None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (status, _) = call(
        &e.main,
        "DELETE",
        &format!("/api/remote/devices/{id}"),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn the_startup_token_is_not_a_device_token() {
    // The remote router never looks at `AppState::auth_token`; only paired devices pass.
    let e = env();
    assert_eq!(
        remote(&e, "GET", "/api/emojis", Some("startup-token"), None)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn a_request_without_tailscale_user_login_is_refused() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    let headers = [("host", HOST), ("x-serpiff-token", token.as_str())];
    let (status, _) = call(&e.remote, "GET", "/api/emojis", &headers, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Also for the pairing.
    let (_, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    let (status, _) = call(
        &e.remote,
        "POST",
        "/api/remote/pair",
        &[("host", HOST)],
        Some(json!({"code": issued["code"]})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Only the device paired at the top exists.
    assert_eq!(
        e.state.service.store().list_remote_devices().unwrap().len(),
        1
    );
}

#[tokio::test]
async fn the_host_must_be_a_tailnet_name() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    for host in [
        Some("127.0.0.1:3940"),
        Some("localhost"),
        Some("evil.example"),
        Some("mac.ts.net.evil.example"),
        None,
    ] {
        let mut headers = vec![
            ("tailscale-user-login", "me@example.com"),
            ("x-serpiff-token", token.as_str()),
        ];
        if let Some(host) = host {
            headers.push(("host", host));
        }
        let (status, _) = call(&e.remote, "GET", "/api/emojis", &headers, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{host:?}");
    }
    // The same-origin check comes before the token: no token, bad host is still 403, not 401.
    let (status, _) = call(
        &e.remote,
        "GET",
        "/api/emojis",
        &[("host", "localhost"), ("tailscale-user-login", "a")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // A port on a tailnet name is fine.
    let (status, _) = call(
        &e.remote,
        "GET",
        "/api/emojis",
        &[
            ("host", "mac.tail1234.ts.net:443"),
            ("tailscale-user-login", "a"),
            ("x-serpiff-token", &token),
        ],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn fetch_metadata_and_origin_are_checked() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    let base = |extra: (&'static str, &'static str)| {
        let mut h = ts_headers(Some(&token));
        h.push(extra);
        h
    };
    for site in ["cross-site", "same-site"] {
        let (status, _) = call(
            &e.remote,
            "GET",
            "/api/emojis",
            &base(("sec-fetch-site", site)),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{site}");
    }
    let (status, _) = call(
        &e.remote,
        "GET",
        "/api/emojis",
        &base(("sec-fetch-site", "same-origin")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // A mutation: the Origin must be https:// + Host. (Session 1 does not exist; what matters is
    // that the answer is not the origin check's 403.)
    let uri = "/api/sessions/1/refresh";
    let (status, body) = call(
        &e.remote,
        "POST",
        uri,
        &base(("origin", "https://evil.example")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "Origin does not match Host");
    let (status, body) = call(
        &e.remote,
        "POST",
        uri,
        &base(("origin", "http://mac.tail1234.ts.net")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "http is not https: {body}");
    let (status, _) = call(
        &e.remote,
        "POST",
        uri,
        &base(("origin", "https://mac.tail1234.ts.net")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // No Origin passes (a client that is not a browser).
    let (status, _) = remote(&e, "POST", uri, Some(&token), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn pairing_is_behind_the_same_origin_check() {
    let e = env();
    let (_, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    let mut headers = ts_headers(None);
    headers.push(("origin", "https://evil.example"));
    let (status, _) = call(
        &e.remote,
        "POST",
        "/api/remote/pair",
        &headers,
        Some(json!({"code": issued["code"]})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(
        e.state
            .service
            .store()
            .list_remote_devices()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn settings_say_remote_only_on_the_outward_listener() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    let (status, body) = remote(&e, "GET", "/api/settings", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["remote"], true);
    assert!(body.get("auto_view_generated").is_some());
    let (status, body) = call(&e.main, "GET", "/api/settings", &[], None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.get("remote").is_none());
    // The write is not served to a phone.
    let (status, body) = remote(
        &e,
        "PUT",
        "/api/settings",
        Some(&token),
        Some(json!({"auto_view_generated": true})),
    )
    .await;
    assert!(is_forbidden(status, &body));
}

#[tokio::test]
async fn management_is_on_the_main_router_only() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    for (method, uri) in [
        ("GET", "/api/remote/settings"),
        ("PUT", "/api/remote/settings"),
        ("GET", "/api/remote/pairing-code"),
        ("POST", "/api/remote/pairing-code"),
        ("DELETE", "/api/remote/pairing-code"),
        ("GET", "/api/remote/devices"),
        ("DELETE", "/api/remote/devices/1"),
    ] {
        let (status, body) = remote(&e, method, uri, Some(&token), Some(json!({}))).await;
        assert!(
            is_forbidden(status, &body),
            "{method} {uri}: {status} {body}"
        );
        // Unauthenticated: 401, not a hint that the route exists.
        assert_eq!(
            remote(&e, method, uri, None, None).await.0,
            StatusCode::UNAUTHORIZED,
            "{method} {uri}"
        );
    }
    // And the pairing route is not on the main router.
    let (status, _) = call(
        &e.main,
        "POST",
        "/api/remote/pair",
        &[],
        Some(json!({"code": "X"})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn dangerous_routes_are_remote_forbidden() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    for (method, uri) in [
        ("POST", "/api/sessions/1/claude/start"),
        ("GET", "/api/sessions/1/terminal"),
        ("POST", "/api/sessions/1/setup/run"),
        // The language servers' install and update stay closed (§96); the peek itself is served.
        ("GET", "/api/lsp/rust/install-plan"),
        ("POST", "/api/lsp/rust/install"),
        ("POST", "/api/lsp/rust/update"),
        ("GET", "/api/lsp/updates"),
        ("POST", "/api/lsp/updates/check"),
        ("DELETE", "/api/sessions/1"),
        ("POST", "/api/repos"),
        ("POST", "/api/repos/clone"),
        ("POST", "/api/sessions/1/merge"),
        ("POST", "/api/sessions/1/close"),
        ("POST", "/api/sessions/1/checks/rerun"),
        ("PUT", "/api/sessions/1/details/lock"),
        ("POST", "/api/sessions/1/develop"),
        ("GET", "/api/sessions/1/storybook/x"),
        ("PUT", "/api/keep-awake"),
        // Develop from the phone adds the chat's WebSocket and the reads (§98), not these.
        ("POST", "/api/sessions/1/claude/chats"),
        ("DELETE", "/api/sessions/1/claude/chats/1"),
        ("GET", "/api/claude/usage"),
        ("GET", "/api/develop/status/x"),
        // Reordering the Develop list is not done from outside (§59 "カードと並べ替え").
        ("PUT", "/api/develop/order"),
        ("PUT", "/api/sessions/1/claude"),
        // Standalone chats are not used from outside (§104).
        ("GET", "/api/chats"),
        ("POST", "/api/chats"),
        ("PATCH", "/api/chats/1"),
        ("DELETE", "/api/chats/1"),
        ("GET", "/api/chats/1/claude"),
        ("GET", "/api/chats/1/claude/sessions"),
        ("POST", "/api/chats/1/open-folder"),
        ("POST", "/api/open-requests"),
        ("POST", "/api/voice/transcribe"),
        ("GET", "/api/nonexistent"),
        // A wrong method on a route that is served for another method.
        ("DELETE", "/api/sessions/1/comments/5"),
        ("PUT", "/api/sessions"),
        ("POST", "/api/emojis"),
    ] {
        let (status, body) = remote(&e, method, uri, Some(&token), None).await;
        assert!(
            is_forbidden(status, &body),
            "{method} {uri}: {status} {body}"
        );
        // Behind the token: unauthenticated is 401.
        assert_eq!(
            remote(&e, method, uri, None, None).await.0,
            StatusCode::UNAUTHORIZED,
            "{method} {uri}"
        );
    }
}

/// The routes registered in `routes::router()`, read from its source (there is no way to ask a
/// `Router` for its paths).
fn main_router_paths() -> BTreeSet<String> {
    let source = include_str!("../src/routes/mod.rs");
    let body = &source[source.find("pub(crate) fn router()").unwrap()..];
    let body = &body[..body
        .find("/// The routes the outward listener serves")
        .unwrap()];
    let mut paths = BTreeSet::new();
    let mut rest = body;
    while let Some(i) = rest.find(".route(") {
        rest = &rest[i + ".route(".len()..];
        let rest_trim = rest.trim_start();
        if let Some(after) = rest_trim.strip_prefix('"') {
            let end = after.find('"').unwrap();
            paths.insert(after[..end].to_string());
        }
    }
    // `serpiff_core::server_file::CLI_ERRORS_PATH`, a constant.
    paths.insert(serpiff_core::server_file::CLI_ERRORS_PATH.to_string());
    paths.remove("/api/{*rest}");
    paths
}

/// The allowlist of docs/design.md §91, written out again here (not read from the router).
fn expected_allowlist() -> Vec<(&'static str, &'static [&'static str])> {
    vec![
        ("/api/sessions", &["GET", "POST"]),
        ("/api/repos/{id}/pulls", &["GET"]),
        ("/api/repos/{id}/pulls/search", &["GET"]),
        ("/api/repos/{id}/pulls/{number}", &["GET"]),
        ("/api/repos/{id}/labels", &["GET"]),
        ("/api/repos/{id}/users", &["GET"]),
        ("/api/sessions/{id}", &["GET"]),
        ("/api/sessions/{id}/files", &["GET"]),
        ("/api/sessions/{id}/progress", &["GET"]),
        ("/api/sessions/{id}/diff/{*path}", &["GET"]),
        ("/api/sessions/{id}/rendered/{*path}", &["GET"]),
        ("/api/sessions/{id}/since-viewed/{*path}", &["GET"]),
        ("/api/sessions/{id}/blob/{side}/{*path}", &["GET"]),
        ("/api/sessions/{id}/diffs", &["GET"]),
        ("/api/sessions/{id}/commits", &["GET"]),
        ("/api/sessions/{id}/commits/{sha}/files", &["GET"]),
        ("/api/sessions/{id}/commits/{sha}/diff/{*path}", &["GET"]),
        (
            "/api/sessions/{id}/commits/{sha}/rendered/{*path}",
            &["GET"],
        ),
        (
            "/api/sessions/{id}/commits/{sha}/blob/{side}/{*path}",
            &["GET"],
        ),
        ("/api/sessions/{id}/commits/{sha}/diffs", &["GET"]),
        ("/api/sessions/{id}/state/{*path}", &["PUT"]),
        ("/api/sessions/{id}/refresh", &["POST"]),
        ("/api/sessions/{id}/events", &["GET"]),
        ("/api/sessions/{id}/review", &["GET", "POST"]),
        ("/api/sessions/{id}/comments", &["GET", "POST"]),
        ("/api/sessions/{id}/comments/{comment_id}", &["PATCH"]),
        ("/api/sessions/{id}/threads", &["GET"]),
        ("/api/sessions/{id}/threads/{thread_id}/replies", &["POST"]),
        ("/api/sessions/{id}/threads/{thread_id}/resolved", &["PUT"]),
        (
            "/api/sessions/{id}/threads/{thread_id}/comments/{comment_id}",
            &["PATCH"],
        ),
        ("/api/sessions/{id}/conversation", &["GET"]),
        ("/api/sessions/{id}/conversation/comments", &["POST"]),
        (
            "/api/sessions/{id}/conversation/comments/{comment_id}",
            &["PATCH"],
        ),
        (
            "/api/sessions/{id}/conversation/reviews/{review_id}",
            &["PATCH"],
        ),
        ("/api/sessions/{id}/call-marks", &["GET"]),
        ("/api/sessions/{id}/lsp/status", &["GET"]),
        ("/api/sessions/{id}/lsp/hover", &["GET"]),
        ("/api/sessions/{id}/lsp/definition", &["GET"]),
        ("/api/sessions/{id}/lsp/implementation", &["GET"]),
        ("/api/sessions/{id}/lsp/calls", &["GET"]),
        ("/api/sessions/{id}/lsp/callers", &["GET"]),
        ("/api/sessions/{id}/lsp/usages", &["GET"]),
        ("/api/sessions/{id}/lsp/trust", &["POST"]),
        ("/api/sessions/{id}/source/{*path}", &["GET"]),
        ("/api/sessions/{id}/token-kind", &["GET"]),
        ("/api/lsp/{lang}/retry", &["POST"]),
        ("/api/sessions/{id}/lsp/{lang}/retry", &["POST"]),
        ("/api/sessions/{id}/checks", &["GET"]),
        ("/api/sessions/{id}/checks/annotations", &["GET"]),
        ("/api/sessions/{id}/checks/runs/{check_run_id}", &["GET"]),
        ("/api/sessions/{id}/checks/jobs/{job_id}/log", &["GET"]),
        ("/api/sessions/{id}/details", &["GET"]),
        ("/api/sessions/{id}/stack", &["GET"]),
        ("/api/sessions/{id}/reviewers", &["GET"]),
        ("/api/emojis", &["GET"]),
        ("/api/settings", &["GET"]),
        ("/api/language", &["GET"]),
        ("/api/features", &["GET"]),
        ("/api/consent", &["GET"]),
        ("/api/review-requests", &["GET"]),
        ("/api/repos", &["GET"]),
        // Develop from the phone (§98): served for a Develop session only.
        ("/api/develop/status", &["GET"]),
        ("/api/sessions/{id}/claude", &["GET"]),
        ("/api/sessions/{id}/claude/sessions", &["GET"]),
        ("/api/sessions/{id}/worktree-changes", &["POST"]),
        (
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/files",
            &["GET"],
        ),
        (
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/tree-files",
            &["GET"],
        ),
        (
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/diff/{*path}",
            &["GET"],
        ),
        (
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/rendered/{*path}",
            &["GET"],
        ),
        (
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/blob/{side}/{*path}",
            &["GET"],
        ),
        (
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/diffs",
            &["GET"],
        ),
    ]
}

fn concrete(path: &str) -> String {
    let mut out = String::new();
    let mut rest = path;
    while let Some(i) = rest.find('{') {
        out.push_str(&rest[..i]);
        let end = rest.find('}').unwrap();
        out.push_str(if rest[i..].starts_with("{*") {
            "a/b"
        } else {
            "1"
        });
        rest = &rest[end + 1..];
    }
    out.push_str(rest);
    out
}

#[tokio::test]
async fn the_outward_router_serves_exactly_the_allowlist() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    let allow = expected_allowlist();
    let mut paths = main_router_paths();
    assert!(paths.len() > 150, "the route scan found {}", paths.len());
    for (path, _) in &allow {
        paths.insert((*path).to_string());
    }
    for path in &paths {
        let uri = concrete(path);
        for method in ["GET", "POST", "PUT", "PATCH", "DELETE"] {
            let allowed = allow
                .iter()
                .any(|(p, methods)| p == path && methods.contains(&method));
            let (status, body) = remote(&e, method, &uri, Some(&token), Some(json!({}))).await;
            if allowed {
                assert!(
                    !is_forbidden(status, &body) && status != StatusCode::UNAUTHORIZED,
                    "{method} {path} should be served: {status} {body}"
                );
            } else {
                assert!(
                    is_forbidden(status, &body),
                    "{method} {path} should be remote_forbidden: {status} {body}"
                );
            }
        }
    }
}

#[tokio::test]
async fn settings_api_validates_and_reports() {
    let e = env();
    let (status, body) = call(&e.main, "GET", "/api/remote/settings", &[], None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["enabled"], false);
    assert_eq!(body["port"], 3940);
    assert_eq!(body["url"], Value::Null);
    assert_eq!(body["listening"], false);
    assert_eq!(body["listener_error"], Value::Null);

    for bad in [
        json!({"port": 80}),
        json!({"url": "http://mac.ts.net"}),
        json!({"url": "mac.ts.net"}),
        json!({"url": "https://example.com"}),
        json!({"url": "https://a@mac.tail1234.ts.net"}),
        json!({"url": "https://ts.net"}),
        json!({"bogus": 1}),
    ] {
        let (status, _) = call(&e.main, "PUT", "/api/remote/settings", &[], Some(bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    let (status, body) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"url": " https://mac.tail1234.ts.net/ ", "port": 4123})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["url"], "https://mac.tail1234.ts.net");
    assert_eq!(body["port"], 4123);
    assert_eq!(body["enabled"], false);

    let (_, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    assert_eq!(
        issued["pair_url"],
        format!(
            "https://mac.tail1234.ts.net/pair#code={}",
            issued["code"].as_str().unwrap()
        )
    );
    let (_, body) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"url": ""})),
    )
    .await;
    assert_eq!(body["url"], Value::Null);
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

#[tokio::test]
async fn the_listener_starts_stops_and_reports_a_taken_port() {
    let e = env();
    let store = e.state.service.store();
    store
        .set_remote_settings(&RemoteSettings {
            enabled: true,
            port: 0,
            url: None,
        })
        .unwrap();
    e.state.remote.apply(&e.state).await;
    let addr = e.state.remote.local_addr().expect("listening");
    assert!(addr.ip().is_loopback());
    let (_, status) = call(&e.main, "GET", "/api/remote/settings", &[], None).await;
    assert_eq!(status["listening"], true);

    // Over a real socket: no token is a 401, a loopback Host a 403, the SPA is served.
    let c = client();
    let api = format!("http://{addr}/api/emojis");
    let r = c
        .get(&api)
        .header("host", HOST)
        .header("tailscale-user-login", "me@example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 401);
    let r = c.get(&api).send().await.unwrap();
    assert_eq!(r.status(), 403);
    let r = c.get(format!("http://{addr}/")).send().await.unwrap();
    assert_eq!(r.status(), 200);

    // Disabling closes it, without a restart.
    store
        .set_remote_settings(&RemoteSettings {
            enabled: false,
            port: 0,
            url: None,
        })
        .unwrap();
    e.state.remote.apply(&e.state).await;
    assert!(e.state.remote.local_addr().is_none());
    // (Not checked over the socket: the OS may hand the freed port to another test's listener at once.)

    // A taken port: the error is reported and nothing listens.
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = taken.local_addr().unwrap().port();
    let (status, body) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"enabled": true, "port": port})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["listening"], false);
    assert!(
        body["listener_error"]
            .as_str()
            .unwrap()
            .contains(&port.to_string())
    );
    // The main router goes on.
    assert_eq!(
        call(&e.main, "GET", "/api/emojis", &[], None).await.0,
        StatusCode::OK
    );
    // A port that binds clears the error. (Port 0, written to the store directly: freeing `taken` and
    // binding it again would race other tests for the same port.)
    drop(taken);
    store
        .set_remote_settings(&RemoteSettings {
            enabled: true,
            port: 0,
            url: None,
        })
        .unwrap();
    e.state.remote.apply(&e.state).await;
    let (_, body) = call(&e.main, "GET", "/api/remote/settings", &[], None).await;
    assert_eq!(body["listening"], true, "{body}");
    assert_eq!(body["listener_error"], Value::Null);
    let (_, body) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"enabled": false})),
    )
    .await;
    assert_eq!(body["listening"], false);
}

/// A session row with made-up commits: enough for `GET .../events` to find it.
fn seed_session(e: &Env) -> i64 {
    use serpiff_core::store::{NewRepo, NewSession, SessionKind, WorktreeMode};
    let store = e.state.service.store();
    let repo_id = store
        .insert_repo(&NewRepo {
            path: PathBuf::from("/repo"),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .unwrap();
    let sha = |c: char| c.to_string().repeat(40).parse().unwrap();
    store
        .insert_session(&NewSession {
            repo_id,
            kind: SessionKind::PullRequest { number: 1 },
            title: None,
            base_ref: "origin/main".to_string(),
            head_sha: sha('a'),
            merge_base_sha: sha('b'),
            worktree_path: PathBuf::from("/worktrees/1"),
            worktree_mode: WorktreeMode::Managed,
        })
        .unwrap()
        .0
}

/// Like [`seed_session`], a Develop session (or a plain one) in its own repository, with no worktree yet.
fn seed_with_develop(e: &Env, develop: bool) -> i64 {
    use serpiff_core::store::{NewRepo, NewSession, SessionId, SessionKind, WorktreeMode};
    let store = e.state.service.store();
    let name = if develop { "dev" } else { "plain" };
    let repo_id = store
        .insert_repo(&NewRepo {
            path: PathBuf::from(format!("/repo-{name}")),
            owner: "o".to_string(),
            name: name.to_string(),
            worktree_root: None,
        })
        .unwrap();
    let sha = |c: char| c.to_string().repeat(40).parse().unwrap();
    let id = store
        .insert_session(&NewSession {
            repo_id,
            kind: SessionKind::PullRequest { number: 1 },
            title: None,
            base_ref: "origin/main".to_string(),
            head_sha: sha('a'),
            merge_base_sha: sha('b'),
            worktree_path: PathBuf::new(),
            worktree_mode: WorktreeMode::Managed,
        })
        .unwrap()
        .0;
    if develop {
        store.set_session_develop(SessionId(id), true).unwrap();
    }
    id
}

/// Starts the real listener on a free port and returns its address.
async fn listen(e: &Env) -> std::net::SocketAddr {
    let (status, body) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"enabled": true, "port": free_port()})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["listening"], true, "{body}");
    e.state.remote.local_addr().unwrap()
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// Opens `GET .../events` over a real connection as a paired device.
async fn open_events(addr: std::net::SocketAddr, id: i64, token: &str) -> reqwest::Response {
    let r = client()
        .get(format!("http://{addr}/api/sessions/{id}/events"))
        .header("host", HOST)
        .header("tailscale-user-login", "me@example.com")
        .header("x-serpiff-token", token)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    r
}

/// The stream ends (a clean end or an error), and does so soon.
async fn ends(mut r: reqwest::Response) {
    let waited = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while let Ok(Some(_)) = r.chunk().await {}
    })
    .await;
    assert!(waited.is_ok(), "the stream did not end");
}

#[tokio::test]
async fn disabling_ends_an_open_event_stream() {
    let e = env();
    let id = seed_session(&e);
    let token = pair(&e, "iPhone").await;
    let addr = listen(&e).await;
    let events = open_events(addr, id, &token).await;
    let (_, body) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"enabled": false})),
    )
    .await;
    assert_eq!(body["listening"], false);
    ends(events).await;
}

#[tokio::test]
async fn moving_the_port_ends_an_open_event_stream() {
    let e = env();
    let id = seed_session(&e);
    let token = pair(&e, "iPhone").await;
    let addr = listen(&e).await;
    let events = open_events(addr, id, &token).await;
    let (_, body) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"port": free_port()})),
    )
    .await;
    assert_eq!(body["listening"], true, "{body}");
    ends(events).await;
    e.state.remote.apply(&e.state).await;
}

#[tokio::test]
async fn revoking_a_device_ends_its_event_stream_and_only_its() {
    let e = env();
    let id = seed_session(&e);
    let token = pair(&e, "iPhone").await;
    let other = pair(&e, "iPad").await;
    let addr = listen(&e).await;
    let mine = open_events(addr, id, &token).await;
    let theirs = open_events(addr, id, &other).await;
    let (_, list) = call(&e.main, "GET", "/api/remote/devices", &[], None).await;
    let device = list["devices"][0]["id"].as_i64().unwrap();
    call(
        &e.main,
        "DELETE",
        &format!("/api/remote/devices/{device}"),
        &[],
        None,
    )
    .await;
    ends(mine).await;
    // The reconnect is a 401.
    let r = client()
        .get(format!("http://{addr}/api/sessions/{id}/events"))
        .header("host", HOST)
        .header("tailscale-user-login", "me@example.com")
        .header("x-serpiff-token", &token)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 401);
    // The other device's stream is still open.
    let mut theirs = theirs;
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(300), theirs.chunk())
            .await
            .is_err()
    );
    call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"enabled": false})),
    )
    .await;
}

#[tokio::test]
async fn disabling_drops_the_pairing_code() {
    let e = env();
    let (_, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    let (status, _) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"enabled": false})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = remote(
        &e,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": issued["code"]})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn the_host_must_match_the_saved_url_when_there_is_one() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"url": "https://Mac.Tail1234.ts.net"})),
    )
    .await;
    for (host, expected) in [
        ("mac.tail1234.ts.net", StatusCode::OK),
        ("MAC.tail1234.ts.net:443", StatusCode::OK),
        ("other.tail1234.ts.net", StatusCode::FORBIDDEN),
        // The saved URL does not switch the `*.ts.net` rule off.
        ("localhost", StatusCode::FORBIDDEN),
    ] {
        let (status, _) = call(
            &e.remote,
            "GET",
            "/api/emojis",
            &[
                ("host", host),
                ("tailscale-user-login", "a"),
                ("x-serpiff-token", &token),
            ],
            None,
        )
        .await;
        assert_eq!(status, expected, "{host}");
    }
}

#[tokio::test]
async fn a_wrong_method_on_the_pair_route_is_decided_after_the_token() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    assert_eq!(
        remote(&e, "GET", "/api/remote/pair", None, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (status, body) = remote(&e, "GET", "/api/remote/pair", Some(&token), None).await;
    assert!(is_forbidden(status, &body));
}

#[tokio::test]
async fn the_device_name_loses_control_characters() {
    let e = env();
    let (_, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    let (status, _) = remote(
        &e,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": issued["code"], "device_name": "  i\u{0}Ph\u{202E}o\u{200B}n\u{FEFF}e\u{7}\n "})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        e.state.service.store().list_remote_devices().unwrap()[0].name,
        "iPhone"
    );
}

#[tokio::test]
async fn pair_lookalikes_are_decided_by_the_token() {
    let e = env();
    for (method, uri) in [
        ("POST", "/api/remote/pair/"),
        ("HEAD", "/api/remote/pair"),
        ("GET", "/api/remote/pair"),
        ("POST", "/api/remote/pai%72"),
        ("POST", "/api/remote/pair/x"),
    ] {
        let (status, _) = remote(&e, method, uri, None, Some(json!({"code": "X"}))).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
    }
}

#[tokio::test]
async fn pairing_is_stopped_by_the_consent_gate() {
    let e = env();
    let mut state = e.state.clone();
    state.consent = Some(Arc::new(std::sync::atomic::AtomicBool::new(false)));
    let router = serpiff_server::remote::router(state);
    let (_, issued) = call(&e.main, "POST", "/api/remote/pairing-code", &[], None).await;
    let (status, body) = call(
        &router,
        "POST",
        "/api/remote/pair",
        &ts_headers(None),
        Some(json!({"code": issued["code"]})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "consent_required");
    assert!(
        e.state
            .service
            .store()
            .list_remote_devices()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn two_puts_at_once_keep_each_others_fields() {
    let e = env();
    let port = free_port();
    let a = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"port": port})),
    );
    let b = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"url": "https://mac.tail1234.ts.net"})),
    );
    let (ra, rb) = tokio::join!(a, b);
    assert_eq!(ra.0, StatusCode::OK);
    assert_eq!(rb.0, StatusCode::OK);
    let (_, body) = call(&e.main, "GET", "/api/remote/settings", &[], None).await;
    assert_eq!(body["port"], port);
    assert_eq!(body["url"], "https://mac.tail1234.ts.net");
}

#[tokio::test]
async fn a_revoked_device_is_cut_off_and_dropped_from_the_table() {
    // A request made after the revoke is a 401, and nothing is left in the table. (The race
    // between the lookup and the revoke itself, §91, is not reproduced here: it needs a hook
    // between the two lookups in `require_device_token`.)
    let e = env();
    let token = pair(&e, "iPhone").await;
    let (_, list) = call(&e.main, "GET", "/api/remote/devices", &[], None).await;
    let id = list["devices"][0]["id"].as_i64().unwrap();
    call(
        &e.main,
        "DELETE",
        &format!("/api/remote/devices/{id}"),
        &[],
        None,
    )
    .await;
    for _ in 0..5 {
        assert_eq!(
            remote(&e, "GET", "/api/emojis", Some(&token), None).await.0,
            StatusCode::UNAUTHORIZED
        );
    }
}

#[tokio::test]
async fn the_repository_list_is_trimmed_for_a_phone() {
    let e = env();
    let dir = tempfile::TempDir::new().unwrap();
    std::fs::create_dir_all(dir.path().join("clone/.git")).unwrap();
    e.state
        .service
        .store()
        .insert_repo(&serpiff_core::store::NewRepo {
            path: dir.path().join("clone"),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .unwrap();
    let token = pair(&e, "iPhone").await;

    let (status, body) = remote(&e, "GET", "/api/repos", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let repos = body.as_array().unwrap();
    assert_eq!(repos.len(), 1);
    let mut keys: Vec<&str> = repos[0]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "clone_branch",
            "clone_missing",
            "clone_session_id",
            "created_at",
            "develop_position",
            "id",
            "name",
            "owner"
        ]
    );
    assert_eq!(repos[0]["owner"], "o");
    assert_eq!(repos[0]["clone_missing"], false);
    // The Develop list's default-branch row (§98): no session yet, and no branch readable from this bare `.git` directory.
    assert!(repos[0]["clone_session_id"].is_null());
    // The Mac's own listing keeps everything.
    let (status, body) = call(&e.main, "GET", "/api/repos", &[], None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body[0].get("path").is_some());
    assert!(body[0].get("setup_script").is_some());
}

/// docs/design.md §93: the outward `POST /api/sessions` takes a PR session only, and the
/// preview of a PR is served.
#[tokio::test]
async fn outward_session_creation_is_for_pull_requests_only() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    let pr = json!({"type": "pull_request", "number": 1});
    let refused = [
        json!({"repo_id": 1, "kind": {"type": "local_branch", "name": "x"}}),
        json!({"repo_id": 1, "kind": pr, "external_worktree": "/tmp/x"}),
        json!({"repo_id": 1, "kind": pr, "base_ref": "origin/main"}),
    ];
    for body in refused {
        let (status, out) = remote(&e, "POST", "/api/sessions", Some(&token), Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{out}");
        assert!(out["error"].is_string(), "{out}");
        assert!(!is_forbidden(status, &out));
    }
    // Without a token it is 401.
    let (status, _) = remote(
        &e,
        "POST",
        "/api/sessions",
        None,
        Some(json!({"repo_id": 1, "kind": pr})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    // An explicit `base_ref: null` passes the check (404: no such repository).
    let (status, out) = remote(
        &e,
        "POST",
        "/api/sessions",
        Some(&token),
        Some(json!({"repo_id": 999, "kind": pr, "base_ref": null})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{out}");
    assert!(!is_forbidden(status, &out));
    // Nothing was created.
    let (status, list) = remote(&e, "GET", "/api/sessions", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list.as_array().map(Vec::len), Some(0), "{list}");
    // The preview is served (404: no such repository), not remote_forbidden.
    let (status, out) = remote(&e, "GET", "/api/repos/999/pulls/1", Some(&token), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{out}");
    assert!(!is_forbidden(status, &out));
}

/// The PR picker's four GETs (§93) reach their handlers; anything else on them is refused.
#[tokio::test]
async fn pr_picker_gets_are_served_and_other_methods_are_forbidden() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    for path in [
        "/api/repos/999/pulls",
        "/api/repos/999/pulls/search?q=foo",
        "/api/repos/999/labels?query=b",
        "/api/repos/999/users?role=assignable&query=a",
    ] {
        // 404: no such repository (the handler ran), not remote_forbidden.
        let (status, out) = remote(&e, "GET", path, Some(&token), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "GET {path}: {out}");
        assert!(!is_forbidden(status, &out), "GET {path}: {out}");
        let (status, _) = remote(&e, "GET", path, None, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "GET {path}");
        for method in ["POST", "PUT", "PATCH", "DELETE"] {
            let (status, out) = remote(&e, method, path, Some(&token), Some(json!({}))).await;
            assert!(
                is_forbidden(status, &out),
                "{method} {path}: {status} {out}"
            );
        }
    }
}

/// A GitHub API mock: path (without the query) -> body, 404 for anything else.
async fn spawn_github_mock(routes: Vec<(String, Value)>) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let routes: Arc<Vec<(String, Value)>> = Arc::new(routes);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let routes = Arc::clone(&routes);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let head = String::from_utf8_lossy(&buf).to_string();
                let target = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                let path = target.split('?').next().unwrap();
                let (status, body) = match routes.iter().find(|(p, _)| p == path) {
                    Some((_, b)) => (200, b.to_string()),
                    None => (404, r#"{"message":"Not Found"}"#.to_string()),
                };
                let response = format!(
                    "HTTP/1.1 {status} status\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    url
}

/// docs/design.md §93: over the outward listener a PR session is created and its PR previewed
/// (GitHub is a local mock, `origin` a local bare repository with `refs/pull/1/head`); the
/// creation assigns no worktree and ignores a client-sent `auto_requested_at`.
#[tokio::test]
async fn an_outward_pull_request_session_is_created_without_a_worktree() {
    use serpiff_core::store::NewRepo;
    use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

    let (local, _) = init_repo();
    write_file(local.path(), "a.txt", "hello\n");
    commit_all(local.path(), "init");
    let bare_dir = tempfile::TempDir::new().unwrap();
    let bare = bare_dir.path().join("upstream.git");
    run(
        bare_dir.path(),
        &[
            "clone",
            "-q",
            "--bare",
            local.path().to_str().unwrap(),
            bare.to_str().unwrap(),
        ],
    );
    run(&bare, &["update-ref", "refs/pull/1/head", "main"]);
    run(
        local.path(),
        &["remote", "add", "origin", bare.to_str().unwrap()],
    );
    run(local.path(), &["fetch", "-q", "origin"]);
    let sha = "a".repeat(40);
    let pull = json!({
        "number": 1, "title": "PR 1", "state": "open",
        "head": { "sha": sha, "ref": "pr-1",
                  "repo": { "full_name": "o/r", "private": false } },
        "base": { "sha": sha, "ref": "main",
                  "repo": { "full_name": "o/r", "private": false } },
    });
    let mock = spawn_github_mock(vec![("/repos/o/r/pulls/1".to_string(), pull)]).await;

    let worktrees = tempfile::TempDir::new().unwrap();
    let store = Store::open_in_memory().unwrap();
    let repo_id = store
        .insert_repo(&NewRepo {
            path: local.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .unwrap();
    let mut config = service().config().clone();
    config.worktree_root = worktrees.path().to_path_buf();
    let service = Arc::new(SessionService::new(store, config));
    let (main, remote_router, state) = serpiff_server::app_with_remote_and_github_api(
        Arc::clone(&service),
        (mock, "tok".to_string()),
    );
    let e = Env {
        main,
        remote: remote_router,
        state,
    };
    let token = pair(&e, "iPhone").await;

    let (status, pr) = remote(
        &e,
        "GET",
        &format!("/api/repos/{}/pulls/1", repo_id.0),
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{pr}");
    let mut keys: Vec<&str> = pr.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "base_ref",
            "cross_repository",
            "head_ref",
            "head_sha",
            "number",
            "title"
        ]
    );

    let body = json!({
        "repo_id": repo_id.0,
        "kind": {"type": "pull_request", "number": 1},
        "auto_requested_at": "2026-01-01T00:00:00Z",
    });
    let (status, created) = remote(
        &e,
        "POST",
        "/api/sessions",
        Some(&token),
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let id = created["id"].as_i64().unwrap();
    assert_eq!(created["worktree_path"], json!(""));
    assert_eq!(created["worktree_mode"], json!("managed"));
    assert_eq!(created["auto_requested_at"], Value::Null);

    let record = service
        .store()
        .get_session(serpiff_core::store::SessionId(id))
        .unwrap()
        .unwrap();
    assert!(record.worktree_path.as_os_str().is_empty());
    assert_eq!(record.auto_requested_at, None);
    // Never opened: `last_opened_at` is still the creation time (the column is not nullable).
    assert_eq!(record.last_opened_at, record.created_at);
    assert!(
        service
            .store()
            .managed_slot_of_session(record.id)
            .unwrap()
            .is_none()
    );

    let (status, dup) = remote(&e, "POST", "/api/sessions", Some(&token), Some(body)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{dup}");
    assert_eq!(dup["existing_session_id"], json!(id));

    // Opening it from the phone (`?open=1`, §96) starts the assignment of its worktree (§42): the
    // answer already says `preparing`, and a slot is taken.
    let (status, info) = remote(
        &e,
        "GET",
        &format!("/api/sessions/{id}?open=1"),
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info}");
    assert_eq!(info["worktree_status"], json!("preparing"), "{info}");
    let mut slot = None;
    for _ in 0..400 {
        slot = service.store().managed_slot_of_session(record.id).unwrap();
        if slot.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(slot.is_some(), "no slot was assigned after ?open=1");
}

#[tokio::test]
async fn the_peek_api_is_served() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    let id = seed_session(&e);
    let uri = |rest: &str| format!("/api/sessions/{id}/{rest}");
    let (status, body) = remote(&e, "GET", &uri("lsp/status"), Some(&token), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // The handler's own answer, whatever it is, but not `remote_forbidden`.
    for (method, path) in [
        ("GET", uri("token-kind?path=a.rs&line=1&character=0")),
        ("GET", uri("call-marks")),
        ("GET", uri("source/a.rs")),
        ("GET", uri("lsp/hover?path=a.rs&line=1&character=0")),
        ("POST", uri("lsp/rust/retry")),
    ] {
        let (status, body) = remote(&e, method, &path, Some(&token), None).await;
        assert!(
            !is_forbidden(status, &body),
            "{method} {path}: {status} {body}"
        );
    }
    let (status, body) = remote(&e, "POST", "/api/lsp/rust/retry", Some(&token), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
}

/// `lsp/trust` is the desktop's: without `X-Serpiff-Trust: 1` it is the handler's own 403 (not the
/// same-origin check's, not `remote_forbidden`); with it, the session becomes trusted.
#[tokio::test]
async fn an_outward_trust_needs_its_header_and_records_the_trust() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    let id = seed_session(&e);
    let uri = format!("/api/sessions/{id}/lsp/trust");
    let trusted = || {
        e.state
            .service
            .store()
            .get_session(serpiff_core::store::SessionId(id))
            .unwrap()
            .unwrap()
            .lsp_trusted
    };
    assert!(!trusted());
    let (status, body) = remote(&e, "POST", &uri, Some(&token), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(!is_forbidden(status, &body), "{body}");
    assert!(
        body["error"]
            .as_str()
            .or(body["message"].as_str())
            .is_some_and(|m| m.contains("x-serpiff-trust")),
        "{body}"
    );
    assert!(!trusted());
    let mut headers = ts_headers(Some(&token));
    headers.push(("x-serpiff-trust", "1"));
    let (status, body) = call(&e.remote, "POST", &uri, &headers, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    assert!(trusted());
}

/// `?open=1` on the outward listener is the desktop's: it touches the session (§42); a plain GET
/// does not.
#[tokio::test]
async fn an_outward_open_touches_the_session_and_a_plain_get_does_not() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    let id = seed_session(&e);
    let uri = format!("/api/sessions/{id}");
    let (status, before) = remote(&e, "GET", &uri, Some(&token), None).await;
    assert_eq!(status, StatusCode::OK, "{before}");
    tokio::time::sleep(Duration::from_millis(20)).await;
    let (_, plain) = remote(&e, "GET", &uri, Some(&token), None).await;
    assert_eq!(before["last_opened_at"], plain["last_opened_at"]);
    let (status, opened) = remote(&e, "GET", &format!("{uri}?open=1"), Some(&token), None).await;
    assert_eq!(status, StatusCode::OK, "{opened}");
    assert_ne!(
        before["last_opened_at"], opened["last_opened_at"],
        "{opened}"
    );
}

// == Develop from the phone (docs/design.md §98) =============================

/// Every request §98 adds to the allowlist, for session `id`.
fn develop_requests(id: i64) -> Vec<(&'static str, String)> {
    let w = format!("/api/sessions/{id}/worktree-changes");
    vec![
        ("GET", "/api/develop/status".to_string()),
        ("GET", format!("/api/sessions/{id}/claude/sessions")),
        ("GET", format!("/api/sessions/{id}/claude")),
        ("POST", w.clone()),
        ("GET", format!("{w}/aaa/bbb/files")),
        ("GET", format!("{w}/aaa/bbb/diff/a/b.rs")),
        ("GET", format!("{w}/aaa/bbb/diffs")),
        ("GET", format!("{w}/aaa/bbb/rendered/a/b.md")),
        ("GET", format!("{w}/aaa/bbb/blob/new/a/b.png")),
    ]
}

#[tokio::test]
async fn develop_routes_need_a_device_token_and_no_setting() {
    let e = env();
    let id = seed_with_develop(&e, true);
    let token = pair(&e, "iPhone").await;
    for (method, uri) in develop_requests(id) {
        // A paired device is past the gate without any setting (the snapshot routes then fail on
        // the missing repository, which is the route's own answer).
        let (status, body) = remote(&e, method, &uri, Some(&token), Some(json!({}))).await;
        assert_ne!(status, StatusCode::FORBIDDEN, "{method} {uri}: {body}");
        assert!(
            !is_forbidden(status, &body),
            "{method} {uri}: {status} {body}"
        );
        // Without the token: a 401.
        assert_eq!(
            remote(&e, method, &uri, None, Some(json!({}))).await.0,
            StatusCode::UNAUTHORIZED,
            "{method} {uri}"
        );
    }
}

#[tokio::test]
async fn there_is_no_develop_setting() {
    let e = env();
    let token = pair(&e, "iPhone").await;
    let (_, body) = call(&e.main, "GET", "/api/remote/settings", &[], None).await;
    assert!(body.get("develop").is_none(), "{body}");
    let (_, settings) = remote(&e, "GET", "/api/settings", Some(&token), None).await;
    assert_eq!(settings["remote"], true);
    assert!(settings.get("remote_develop").is_none(), "{settings}");
    let (status, _) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"develop": true})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn develop_routes_serve_a_develop_session_and_refuse_the_others() {
    let e = env();
    let dev = seed_with_develop(&e, true);
    let plain = seed_with_develop(&e, false);
    let token = pair(&e, "iPhone").await;
    let (status, body) = remote(&e, "GET", "/api/develop/status", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = remote(
        &e,
        "GET",
        &format!("/api/sessions/{dev}/claude/sessions"),
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!([]));
    // Past the gate (the snapshot itself needs a repository on disk).
    let (status, body) = remote(
        &e,
        "POST",
        &format!("/api/sessions/{dev}/worktree-changes"),
        Some(&token),
        Some(json!({})),
    )
    .await;
    assert!(!is_forbidden(status, &body), "{status} {body}");
    // The handlers read the id percent-decoded: the plain session reached by its id spelled as `%XX`
    // is refused as well.
    let encoded = plain
        .to_string()
        .chars()
        .map(|c| format!("%{:02X}", c as u32))
        .collect::<String>();
    for uri in [
        format!("/api/sessions/{encoded}/claude/sessions"),
        format!("/api/sessions/{encoded}/worktree-changes/a/b/files"),
    ] {
        let (status, body) = remote(&e, "GET", &uri, Some(&token), None).await;
        assert!(is_forbidden(status, &body), "{uri}: {status} {body}");
    }
    // An id that cannot be read is refused too (not passed on unchecked).
    for bad in ["%FF", "abc", "99999999999999999999"] {
        let uri = format!("/api/sessions/{bad}/claude/sessions");
        let (status, body) = remote(&e, "GET", &uri, Some(&token), None).await;
        assert!(is_forbidden(status, &body), "{uri}: {status} {body}");
    }
    // Every session-scoped request for the session that is not a Develop one is remote_forbidden.
    for (method, uri) in develop_requests(plain)
        .into_iter()
        .filter(|(_, uri)| uri.starts_with("/api/sessions/"))
    {
        let (status, body) = remote(&e, method, &uri, Some(&token), Some(json!({}))).await;
        assert!(
            is_forbidden(status, &body),
            "{method} {uri}: {status} {body}"
        );
    }
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// The upgrade request of the chat's WebSocket as the phone's browser sends it, unless the
/// arguments change that. `Err((status, body))` for a refused upgrade.
async fn open_chat(
    addr: std::net::SocketAddr,
    id: i64,
    token: Option<&str>,
    origin: Option<&str>,
) -> Result<Ws, (u16, Value)> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let query = token.map(|t| format!("?token={t}")).unwrap_or_default();
    let mut request = format!("ws://{addr}/api/sessions/{id}/claude{query}")
        .into_client_request()
        .unwrap();
    let headers = request.headers_mut();
    headers.insert("Host", HOST.parse().unwrap());
    headers.insert("Tailscale-User-Login", "me@example.com".parse().unwrap());
    if let Some(origin) = origin {
        headers.insert("Origin", origin.parse().unwrap());
    }
    match tokio_tungstenite::connect_async(request).await {
        Ok((ws, _)) => Ok(ws),
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            let body = response
                .body()
                .as_deref()
                .map(|b| serde_json::from_slice(b).unwrap_or_default())
                .unwrap_or_default();
            Err((response.status().as_u16(), body))
        }
        Err(other) => panic!("unexpected: {other}"),
    }
}

/// The close code the server ends `ws` with, soon.
async fn close_code(mut ws: Ws) -> u16 {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::Message;
    let waited = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(message) = ws.next().await {
            if let Ok(Message::Close(Some(frame))) = message {
                return Some(u16::from(frame.code));
            }
        }
        None
    })
    .await;
    waited
        .expect("the socket was not closed")
        .expect("a close frame")
}

const ORIGIN: &str = "https://mac.tail1234.ts.net";

#[tokio::test]
async fn the_chat_socket_needs_an_origin_and_a_device_token_but_no_startup_token() {
    let e = env();
    // No startup token on this server: the main listener would refuse the chat (`token_required`).
    assert!(e.state.auth_token.is_none());
    let id = seed_with_develop(&e, true);
    let token = pair(&e, "iPhone").await;
    let addr = listen(&e).await;

    // A WebSocket upgrade is a GET: its Origin is required (e3), and must match.
    let (status, _) = open_chat(addr, id, Some(&token), None).await.err().unwrap();
    assert_eq!(status, 403);
    let (status, _) = open_chat(addr, id, Some(&token), Some("https://evil.example"))
        .await
        .err()
        .unwrap();
    assert_eq!(status, 403);
    let (status, _) = open_chat(addr, id, Some(&token), Some("http://mac.tail1234.ts.net"))
        .await
        .err()
        .unwrap();
    assert_eq!(status, 403);
    // The device token is the authentication.
    let (status, _) = open_chat(addr, id, None, Some(ORIGIN)).await.err().unwrap();
    assert_eq!(status, 401);
    let (status, _) = open_chat(addr, id, Some("wrong"), Some(ORIGIN))
        .await
        .err()
        .unwrap();
    assert_eq!(status, 401);
    // A session that is not a Develop one.
    let plain = seed_with_develop(&e, false);
    let (status, body) = open_chat(addr, plain, Some(&token), Some(ORIGIN))
        .await
        .err()
        .unwrap();
    assert_eq!((status, &body["code"]), (403, &json!("remote_forbidden")));
    // Right: upgraded (101), with the device token alone.
    let ws = open_chat(addr, id, Some(&token), Some(ORIGIN))
        .await
        .map_err(|e| format!("{e:?}"))
        .expect("upgraded");
    drop(ws);
    call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"enabled": false})),
    )
    .await;
}

#[tokio::test]
async fn open_chat_sockets_are_closed_with_1008() {
    let e = env();
    let id = seed_with_develop(&e, true);
    let token = pair(&e, "iPhone").await;
    let other = pair(&e, "iPad").await;
    let addr = listen(&e).await;
    let put = |body: Value| call(&e.main, "PUT", "/api/remote/settings", &[], Some(body));

    // A device revoked: its socket only.
    let mine = open_chat(addr, id, Some(&token), Some(ORIGIN))
        .await
        .unwrap();
    let theirs = open_chat(addr, id, Some(&other), Some(ORIGIN))
        .await
        .unwrap();
    let (_, list) = call(&e.main, "GET", "/api/remote/devices", &[], None).await;
    let device = list["devices"][0]["id"].as_i64().unwrap();
    call(
        &e.main,
        "DELETE",
        &format!("/api/remote/devices/{device}"),
        &[],
        None,
    )
    .await;
    assert_eq!(close_code(mine).await, 1008);
    // The other device's socket is still open.
    let mut theirs = theirs;
    {
        use futures_util::StreamExt;
        assert!(
            tokio::time::timeout(Duration::from_millis(300), theirs.next())
                .await
                .is_err(),
            "the other device's socket was closed"
        );
    }

    // The listener closed.
    put(json!({"enabled": false})).await;
    assert_eq!(close_code(theirs).await, 1008);
}

#[test]
fn every_develop_route_is_in_the_allowlist() {
    // A route the gate guards but the allowlist does not have would be `remote_forbidden` anyway; one the
    // allowlist has for §98 but the gate does not know would be served without the gate.
    let allow = expected_allowlist();
    for (method, path) in serpiff_server::remote::DEVELOP_ROUTES {
        assert!(
            allow
                .iter()
                .any(|(p, methods)| p == path && methods.contains(method)),
            "{method} {path} is not in the allowlist"
        );
    }
    let source = include_str!("../src/routes/mod.rs");
    let body = &source[source.find("pub(crate) fn remote_router()").unwrap()..];
    for (_, path) in serpiff_server::remote::DEVELOP_ROUTES {
        assert!(
            body.contains(&format!("\"{path}\"")),
            "{path} is not routed"
        );
    }
    // And the other way: what the allowlist adds for §98 is what the gate guards.
    let section = &body[body.find("docs/design.md §98").unwrap()..];
    let section = &section[..section.find("\"/api/emojis\"").unwrap()];
    let routed = section.matches("\"/api/").count();
    assert_eq!(routed, serpiff_server::remote::DEVELOP_ROUTES.len());
}
