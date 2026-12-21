//! `/api/remote/tailscale` (docs/design.md §91 「tailscale serve の実行」). The CLI is a shell
//! script written into a temp directory; the real `tailscale` is never run.
//!
//! Unix only: the fake CLI is a `#!/bin/sh` script made executable with a mode bit.
#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use serde_json::{Value, json};
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;
use serpiff_server::tailscale::TailscaleCli;

const HOST: &str = "mac.tail1234.ts.net";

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

const SCRIPT: &str = r#"#!/bin/sh
d=$(dirname "$0")
echo "$*" >> "$d/args.log"
echo "${TAILSCALE_BE_CLI-<unset>}" >> "$d/env.log"
case "$*" in
"status --json --peers=false") cat "$d/status.json" ;;
"serve status --json") cat "$d/serve.json" ;;
"serve --bg "*)
  if [ -f "$d/fail" ]; then echo "boom: serve failed" >&2; exit 1; fi
  cp "$d/after_bg.json" "$d/serve.json" ;;
"serve --https=443 --set-path=/ off")
  if [ -f "$d/fail" ]; then echo "boom: off failed" >&2; exit 1; fi
  if [ -f "$d/garbage_after_off" ]; then echo 'not json' > "$d/serve.json"; else echo '{}' > "$d/serve.json"; fi ;;
*) echo "unexpected: $*" >&2; exit 2 ;;
esac
"#;

struct Fake {
    dir: tempfile::TempDir,
}

impl Fake {
    fn new() -> Self {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("tailscale");
        std::fs::write(&cli, SCRIPT).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let fake = Fake { dir };
        fake.set(
            "status.json",
            &json!({
                "BackendState": "Running",
                "Self": {"DNSName": format!("{HOST}.")},
                "CertDomains": [HOST],
            }),
        );
        fake.set("serve.json", &json!({}));
        fake.set("after_bg.json", &serving(3940));
        fake
    }

    fn cli(&self) -> PathBuf {
        self.dir.path().join("tailscale")
    }

    fn set(&self, name: &str, value: &Value) {
        std::fs::write(self.dir.path().join(name), value.to_string()).unwrap();
    }

    fn fail(&self) {
        std::fs::write(self.dir.path().join("fail"), "").unwrap();
    }

    /// The `serve` / `serve ... off` calls made (the status reads left out).
    fn actions(&self) -> Vec<String> {
        let log = std::fs::read_to_string(self.dir.path().join("args.log")).unwrap_or_default();
        log.lines()
            .filter(|l| l.starts_with("serve ") && !l.starts_with("serve status"))
            .map(str::to_string)
            .collect()
    }
}

fn serving(port: u16) -> Value {
    json!({
        "TCP": {"443": {"HTTPS": true}},
        "Web": {format!("{HOST}:443"): {"Handlers": {"/": {"Proxy": format!("http://127.0.0.1:{port}")}}}},
    })
}

struct Env {
    main: Router,
    remote: Router,
}

fn env(cli: Option<&Path>) -> Env {
    env_with(TailscaleCli::fixed(cli.map(Path::to_path_buf)))
}

fn env_with(tailscale: TailscaleCli) -> Env {
    let tailscale = Arc::new(tailscale);
    let (main, remote, _state) = serpiff_server::app_with_tailscale(service(), tailscale);
    Env { main, remote }
}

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

async fn main_call(e: &Env, method: &str, uri: &str) -> (StatusCode, Value) {
    call(&e.main, method, uri, &[], None).await
}

async fn get(e: &Env) -> Value {
    let (status, body) = main_call(e, "GET", "/api/remote/tailscale").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

async fn saved_url(e: &Env) -> Value {
    main_call(e, "GET", "/api/remote/settings").await.1["url"].clone()
}

#[tokio::test]
async fn get_without_a_cli_is_not_found() {
    let e = env(None);
    let body = get(&e).await;
    assert_eq!(
        body,
        json!({"state": "not_found", "cli": null, "host": null, "url": null, "target": null, "message": null})
    );
    let e = env(Some(Path::new("/nonexistent/tailscale")));
    assert_eq!(get(&e).await["state"], "error");
}

#[tokio::test]
async fn get_reports_each_state() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));

    let body = get(&e).await;
    assert_eq!(body["state"], "off");
    assert_eq!(body["cli"], fake.cli().display().to_string());
    assert_eq!(body["host"], HOST);
    assert_eq!(body["url"], format!("https://{HOST}"));
    assert_eq!(body["target"], Value::Null);

    fake.set("serve.json", &serving(3940));
    assert_eq!(get(&e).await["state"], "serving");

    fake.set("serve.json", &serving(3000));
    let body = get(&e).await;
    assert_eq!(body["state"], "conflict");
    assert_eq!(body["target"], "http://127.0.0.1:3000");

    let mut funnel = serving(3940);
    funnel["AllowFunnel"] = json!({format!("{HOST}:443"): true});
    fake.set("serve.json", &funnel);
    assert_eq!(get(&e).await["state"], "funnel");

    fake.set("serve.json", &json!({}));
    fake.set(
        "status.json",
        &json!({"BackendState": "NeedsLogin", "Self": {"DNSName": format!("{HOST}.")}}),
    );
    let body = get(&e).await;
    assert_eq!(body["state"], "not_running");
    assert_eq!(body["message"], "NeedsLogin");

    fake.set(
        "status.json",
        &json!({"BackendState": "Running", "Self": {"DNSName": format!("{HOST}.")}, "CertDomains": null}),
    );
    assert_eq!(get(&e).await["state"], "no_https");

    // The port is the saved one: 3940 served, but the setting moved.
    fake.set(
        "status.json",
        &json!({"BackendState": "Running", "Self": {"DNSName": format!("{HOST}.")}, "CertDomains": [HOST]}),
    );
    fake.set("serve.json", &serving(3940));
    let (status, _) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"port": 3950})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(get(&e).await["state"], "conflict");
}

#[tokio::test]
async fn a_cli_that_fails_or_prints_garbage_is_an_error() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    std::fs::write(fake.dir.path().join("status.json"), "not json").unwrap();
    let body = get(&e).await;
    assert_eq!(body["state"], "error");
    assert!(body["message"].as_str().unwrap().contains("could not read"));
    // A CLI that exits 0 but prints a sentence (the app's GUI failing to start) shows the sentence.
    let gui = fake.dir.path().join("sh-gui");
    std::fs::write(
        &gui,
        "#!/bin/sh\necho 'The Tailscale GUI failed to start: Another instance is already running.'\n",
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&gui, std::fs::Permissions::from_mode(0o755)).unwrap();
    let body = get(&env(Some(&gui))).await;
    assert_eq!(body["state"], "error");
    let message = body["message"].as_str().unwrap();
    assert!(
        message.contains("could not read the output of tailscale"),
        "{message}"
    );
    assert!(
        message.contains("The Tailscale GUI failed to start"),
        "{message}"
    );
    // A non-zero exit carries stderr.
    let sh = fake.dir.path().join("sh-fail");
    std::fs::write(&sh, "#!/bin/sh\necho 'no daemon' >&2\nexit 1\n").unwrap();
    std::fs::set_permissions(&sh, std::fs::Permissions::from_mode(0o755)).unwrap();
    let e = env(Some(&sh));
    let body = get(&e).await;
    assert_eq!(body["state"], "error");
    assert_eq!(body["message"], "no daemon");
}

#[tokio::test]
async fn the_cli_is_run_with_tailscale_be_cli_set() {
    // The fake records what it sees, so the test's own environment must not already have it.
    assert!(
        std::env::var_os("TAILSCALE_BE_CLI").is_none(),
        "run the tests without TAILSCALE_BE_CLI set"
    );
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    get(&e).await;
    let log = std::fs::read_to_string(fake.dir.path().join("env.log")).unwrap();
    assert!(!log.is_empty());
    assert!(log.lines().all(|l| l == "1"), "{log}");
}

#[tokio::test]
async fn post_runs_serve_and_saves_the_url_when_empty() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    assert_eq!(saved_url(&e).await, Value::Null);
    let (status, body) = main_call(&e, "POST", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["state"], "serving");
    assert_eq!(body["url"], format!("https://{HOST}"));
    assert_eq!(fake.actions(), vec!["serve --bg 3940".to_string()]);
    assert_eq!(saved_url(&e).await, json!(format!("https://{HOST}")));
}

#[tokio::test]
async fn post_uses_the_saved_port_and_keeps_a_set_url() {
    let fake = Fake::new();
    fake.set("after_bg.json", &serving(3955));
    let e = env(Some(&fake.cli()));
    let (status, _) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"port": 3955, "url": "https://other.tail1234.ts.net"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = main_call(&e, "POST", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(fake.actions(), vec!["serve --bg 3955".to_string()]);
    assert_eq!(body["state"], "serving");
    // The detected URL is reported; the saved one is not overwritten.
    assert_eq!(body["url"], format!("https://{HOST}"));
    assert_eq!(saved_url(&e).await, json!("https://other.tail1234.ts.net"));
}

#[tokio::test]
async fn post_is_refused_unless_off() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    let mut funnel = json!({});
    funnel["AllowFunnel"] = json!({format!("{HOST}:443"): true});
    for serve in [serving(3940), serving(3000), funnel] {
        fake.set("serve.json", &serve);
        let (status, body) = main_call(&e, "POST", "/api/remote/tailscale/serve").await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "tailscale_not_ready");
    }
    fake.set("serve.json", &json!({}));
    fake.set(
        "status.json",
        &json!({"BackendState": "Stopped", "Self": {"DNSName": format!("{HOST}.")}}),
    );
    let (status, body) = main_call(&e, "POST", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(fake.actions().is_empty());
    // No CLI at all.
    let e = env(None);
    let (status, body) = main_call(&e, "POST", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "tailscale_not_ready");
}

#[tokio::test]
async fn post_and_delete_answer_502_when_the_cli_fails() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    fake.fail();
    let (status, body) = main_call(&e, "POST", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    assert_eq!(body["code"], "tailscale_failed");
    assert_eq!(body["error"], "boom: serve failed");
    assert_eq!(saved_url(&e).await, Value::Null);

    fake.set("serve.json", &serving(3940));
    let (status, body) = main_call(&e, "DELETE", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    assert_eq!(body["code"], "tailscale_failed");
    assert_eq!(body["error"], "boom: off failed");
}

#[tokio::test]
async fn delete_turns_only_slash_of_443_off_and_only_when_serving() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    let (status, body) = main_call(&e, "DELETE", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "tailscale_not_ready");
    fake.set("serve.json", &serving(3000));
    let (status, _) = main_call(&e, "DELETE", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(fake.actions().is_empty());

    fake.set("serve.json", &serving(3940));
    let (status, body) = main_call(&e, "DELETE", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["state"], "off");
    assert_eq!(
        fake.actions(),
        vec!["serve --https=443 --set-path=/ off".to_string()]
    );
}

#[tokio::test]
async fn two_posts_at_once_run_serve_once() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    let (a, b) = tokio::join!(
        main_call(&e, "POST", "/api/remote/tailscale/serve"),
        main_call(&e, "POST", "/api/remote/tailscale/serve"),
    );
    let mut statuses = [a.0, b.0];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::CONFLICT]);
    assert_eq!(fake.actions().len(), 1);
}

#[tokio::test]
async fn the_outward_listener_refuses_all_three_and_runs_nothing() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    let (status, issued) = main_call(&e, "POST", "/api/remote/pairing-code").await;
    assert_eq!(status, StatusCode::OK);
    let (status, paired) = call(
        &e.remote,
        "POST",
        "/api/remote/pair",
        &[("host", HOST), ("tailscale-user-login", "me@example.com")],
        Some(json!({"code": issued["code"], "device_name": "iPhone"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{paired}");
    let token = paired["token"].as_str().unwrap();
    let headers = [
        ("host", HOST),
        ("tailscale-user-login", "me@example.com"),
        ("x-serpiff-token", token),
    ];
    for (method, uri) in [
        ("GET", "/api/remote/tailscale"),
        ("POST", "/api/remote/tailscale/serve"),
        ("DELETE", "/api/remote/tailscale/serve"),
    ] {
        let (status, body) = call(&e.remote, method, uri, &headers, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {uri}: {body}");
        assert_eq!(body["code"], "remote_forbidden");
    }
    assert!(!fake.dir.path().join("args.log").exists());
}

#[tokio::test]
async fn a_cli_that_hangs_is_cut_off_as_an_error() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let cli = dir.path().join("tailscale");
    std::fs::write(&cli, "#!/bin/sh\nexec sleep 30\n").unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
    let e = env_with(TailscaleCli::fixed_with_timeout(
        Some(cli),
        std::time::Duration::from_millis(200),
    ));
    let started = std::time::Instant::now();
    let body = get(&e).await;
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert_eq!(body["state"], "error");
    assert!(body["message"].as_str().unwrap().contains("timed out"));
}

#[tokio::test]
async fn the_url_is_saved_only_when_the_reread_state_is_serving() {
    // `serve --bg` succeeds but the state read afterwards is a conflict, or unreadable.
    for after in [Some(serving(3000)), None] {
        let fake = Fake::new();
        match after {
            Some(v) => fake.set("after_bg.json", &v),
            None => std::fs::write(fake.dir.path().join("after_bg.json"), "not json").unwrap(),
        }
        let e = env(Some(&fake.cli()));
        let (status, body) = main_call(&e, "POST", "/api/remote/tailscale/serve").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_ne!(body["state"], "serving");
        assert_eq!(saved_url(&e).await, Value::Null, "{body}");
    }
}

#[tokio::test]
async fn post_with_a_saved_url_keeps_the_pairing_code_while_access_is_off() {
    // Access is off here (the default). `remote.update` re-applies the listener, which drops an
    // issued pairing code while access is off; with a URL already saved it is not called, so the
    // code still works.
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    let (status, _) = call(
        &e.main,
        "PUT",
        "/api/remote/settings",
        &[],
        Some(json!({"url": format!("https://{HOST}")})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, issued) = main_call(&e, "POST", "/api/remote/pairing-code").await;
    let (status, _) = main_call(&e, "POST", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::OK);
    let (_, paired) = call(
        &e.remote,
        "POST",
        "/api/remote/pair",
        &[("host", HOST), ("tailscale-user-login", "me@example.com")],
        Some(json!({"code": issued["code"], "device_name": "iPhone"})),
    )
    .await;
    assert!(paired["token"].is_string(), "{paired}");
}

const REMOTE_HEADERS: [(&str, &str); 2] =
    [("host", HOST), ("tailscale-user-login", "me@example.com")];

async fn issue_code(e: &Env) -> Value {
    let (status, issued) = main_call(e, "POST", "/api/remote/pairing-code").await;
    assert_eq!(status, StatusCode::OK, "{issued}");
    issued["code"].clone()
}

async fn pair_with(e: &Env, code: &Value) -> (StatusCode, Value) {
    call(
        &e.remote,
        "POST",
        "/api/remote/pair",
        &REMOTE_HEADERS,
        Some(json!({"code": code, "device_name": "iPhone"})),
    )
    .await
}

#[tokio::test]
async fn delete_drops_the_pairing_code_but_keeps_paired_devices() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    fake.set("serve.json", &serving(3940));

    // A device paired before stays after the stop.
    let (status, paired) = pair_with(&e, &issue_code(&e).await).await;
    assert_eq!(status, StatusCode::OK, "{paired}");
    let token = paired["token"].as_str().unwrap().to_string();

    let code = issue_code(&e).await;
    let (status, body) = main_call(&e, "DELETE", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = pair_with(&e, &code).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "invalid_pairing_code");
    // The stop also clears the state of the code.
    let (_, state) = main_call(&e, "GET", "/api/remote/pairing-code").await;
    assert_eq!(
        state,
        json!({"code": null, "state": "none", "device": null})
    );

    let (_, devices) = main_call(&e, "GET", "/api/remote/devices").await;
    assert_eq!(devices["devices"].as_array().unwrap().len(), 1, "{devices}");
    let headers = [
        REMOTE_HEADERS[0],
        REMOTE_HEADERS[1],
        ("x-serpiff-token", &token),
    ];
    let (status, _) = call(&e.remote, "GET", "/api/emojis", &headers, None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn delete_keeps_the_pairing_code_on_a_409() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    let code = issue_code(&e).await;
    let (status, _) = main_call(&e, "DELETE", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, body) = pair_with(&e, &code).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

#[tokio::test]
async fn delete_keeps_the_pairing_code_on_a_502() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    fake.set("serve.json", &serving(3940));
    let code = issue_code(&e).await;
    fake.fail();
    let (status, _) = main_call(&e, "DELETE", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    let (status, body) = pair_with(&e, &code).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

#[tokio::test]
async fn delete_drops_the_pairing_code_even_when_the_reread_is_an_error() {
    let fake = Fake::new();
    let e = env(Some(&fake.cli()));
    fake.set("serve.json", &serving(3940));
    std::fs::write(fake.dir.path().join("garbage_after_off"), "").unwrap();
    let code = issue_code(&e).await;
    let (status, body) = main_call(&e, "DELETE", "/api/remote/tailscale/serve").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["state"], "error", "{body}");
    let (status, body) = pair_with(&e, &code).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "invalid_pairing_code");
}
