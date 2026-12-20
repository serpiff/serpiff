//! Web Push to the paired phones (Issue #1441, docs/design.md §97): the API of the outward
//! listener, the delivery (a local server stands in for the delivery service, and decrypts what
//! it was sent with the phone's key), and the tick of §81 that tells the phones, driven directly
//! with a fake GitHub (`AppState::github_api_override`).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use jiff::{SignedDuration, Timestamp};
use p256::elliptic_curve::sec1::ToEncodedPoint as _;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::{
    BotCreateOutcome, BotId, GithubEventKind, GithubRepos, GithubSettingsInput, NewRepo,
    NewSession, PushKinds, RemoteSettings, RepoId, SessionKind, Store, WorktreeMode,
};
use serpiff_server::AppState;

// -- the delivery service --------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Captured {
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

/// A delivery service that records what it is sent and answers 201 unless told otherwise.
struct PushService {
    url: String,
    seen: Arc<Mutex<Vec<Captured>>>,
    /// `(status, body)` by request path.
    answers: Arc<Mutex<HashMap<String, (u16, String)>>>,
}

impl PushService {
    async fn spawn() -> PushService {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen: Arc<Mutex<Vec<Captured>>> = Default::default();
        let answers: Arc<Mutex<HashMap<String, (u16, String)>>> = Default::default();
        let (se, an) = (Arc::clone(&seen), Arc::clone(&answers));
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let (se, an) = (Arc::clone(&se), Arc::clone(&an));
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let head_end = loop {
                        if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break at + 4;
                        }
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    };
                    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                    let mut lines = head.lines();
                    let path = lines
                        .next()
                        .and_then(|l| l.split(' ').nth(1))
                        .unwrap_or("")
                        .to_string();
                    let headers: HashMap<String, String> = lines
                        .filter_map(|l| l.split_once(':'))
                        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
                        .collect();
                    let length: usize = headers
                        .get("content-length")
                        .and_then(|v| v.parse().ok())
                        .unwrap_or(0);
                    while buf.len() < head_end + length {
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                    let (status, text) = an
                        .lock()
                        .unwrap()
                        .get(&path)
                        .cloned()
                        .unwrap_or((201, String::new()));
                    se.lock().unwrap().push(Captured {
                        path,
                        headers,
                        body: buf[head_end..head_end + length].to_vec(),
                    });
                    let response = format!(
                        "HTTP/1.1 {status} status\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                        text.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        PushService { url, seen, answers }
    }

    fn seen(&self) -> Vec<Captured> {
        self.seen.lock().unwrap().clone()
    }

    fn answer(&self, path: &str, status: u16, body: &str) {
        self.answers
            .lock()
            .unwrap()
            .insert(path.to_string(), (status, body.to_string()));
    }
}

// -- a fake GitHub (the same shapes as tests/bot_github.rs) ----------------------------------

#[derive(Default)]
struct Scenario {
    own: HashMap<String, Vec<Value>>,
    activity: HashMap<u64, Value>,
    review_rows: Vec<(u64, String)>,
    /// The read of a pull request's comments fails.
    activity_fails: bool,
}

struct GithubMock {
    url: String,
    scenario: Arc<Mutex<Scenario>>,
    requests: Arc<Mutex<usize>>,
}

impl GithubMock {
    async fn spawn() -> GithubMock {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let scenario: Arc<Mutex<Scenario>> = Default::default();
        let requests: Arc<Mutex<usize>> = Default::default();
        let (sc, rq) = (Arc::clone(&scenario), Arc::clone(&requests));
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let (sc, rq) = (Arc::clone(&sc), Arc::clone(&rq));
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let head_end = loop {
                        if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break at + 4;
                        }
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    };
                    let head = String::from_utf8_lossy(&buf[..head_end]).to_lowercase();
                    let length: usize = head
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length:"))
                        .and_then(|v| v.trim().parse().ok())
                        .unwrap_or(0);
                    while buf.len() < head_end + length {
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                    let request: Value =
                        serde_json::from_slice(&buf[head_end..head_end + length]).unwrap();
                    *rq.lock().unwrap() += 1;
                    let body = answer(&sc.lock().unwrap(), &request);
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        GithubMock {
            url,
            scenario,
            requests,
        }
    }

    fn scenario(&self) -> std::sync::MutexGuard<'_, Scenario> {
        self.scenario.lock().unwrap()
    }

    fn requests(&self) -> usize {
        *self.requests.lock().unwrap()
    }
}

fn answer(sc: &Scenario, request: &Value) -> String {
    let query = request["query"].as_str().unwrap_or_default();
    let vars = &request["variables"];
    if let Some(q) = vars["q"].as_str() {
        let nodes: Vec<Value> = sc
            .own
            .iter()
            .filter(|(repo, _)| q.contains(&format!("repo:{repo}")))
            .flat_map(|(_, nodes)| nodes.clone())
            .collect();
        return json!({ "data": { "viewer": { "login": "me" },
                                 "search": { "issueCount": nodes.len(), "nodes": nodes } } })
        .to_string();
    }
    if query.contains("pullRequest(number") {
        if sc.activity_fails {
            return json!({ "errors": [{ "message": "boom" }] }).to_string();
        }
        let number = vars["number"].as_u64().unwrap_or(0);
        let pr = sc.activity.get(&number).cloned().unwrap_or(Value::Null);
        return json!({ "data": { "repository": { "pullRequest": pr } } }).to_string();
    }
    let nodes: Vec<Value> = sc
        .review_rows
        .iter()
        .map(|(number, at)| {
            json!({
                "number": number, "title": format!("Review me {number}"), "isDraft": false,
                "updatedAt": "2026-10-11T00:00:00Z", "author": { "login": "alice", "avatarUrl": "" },
                "createdAt": "2026-10-01T00:00:00Z", "isCrossRepository": false,
                "headRefOid": "c".repeat(40),
                "timelineItems": { "nodes": [{
                    "createdAt": at,
                    "requestedReviewer": { "__typename": "User", "login": "me" },
                }] },
                "repository": { "owner": { "login": "o" }, "name": "r" },
            })
        })
        .collect();
    json!({ "data": { "viewer": { "login": "me" },
                      "r0": { "issueCount": nodes.len(), "nodes": nodes } } })
    .to_string()
}

fn own_pr(number: u64, head: &str, rollup: Option<&str>, updated: &str) -> Value {
    own_pr_in("r", number, head, rollup, updated)
}

fn own_pr_in(repo: &str, number: u64, head: &str, rollup: Option<&str>, updated: &str) -> Value {
    json!({
        "number": number, "title": format!("PR {number}"),
        "url": format!("https://github.com/o/{repo}/pull/{number}"),
        "updatedAt": updated, "headRefOid": head,
        "repository": { "name": repo, "owner": { "login": "o" } },
        "commits": { "nodes": [ { "commit": { "statusCheckRollup": rollup.map(|s| json!({ "state": s })) } } ] },
    })
}

fn at(offset_hours: i64) -> String {
    (Timestamp::now() + SignedDuration::from_hours(offset_hours)).to_string()
}

fn comment(id: &str, who: &str, when: &str, body: &str) -> Value {
    json!({ "id": id, "createdAt": when, "url": format!("https://x/{id}"), "body": body,
            "author": { "login": who, "__typename": "User" } })
}

fn pr_activity(comments: Vec<Value>, threads: Vec<Value>) -> Value {
    json!({ "title": "PR 5", "url": "https://github.com/o/r/pull/5",
            "comments": { "nodes": comments }, "reviews": { "nodes": [] },
            "reviewThreads": { "nodes": threads } })
}

const H1: &str = "1111111111111111111111111111111111111111";
const H2: &str = "2222222222222222222222222222222222222222";

// -- the test bench ----------------------------------------------------------------------------

struct Ctx {
    main: Router,
    remote: Router,
    state: AppState,
    service: Arc<SessionService>,
    github: GithubMock,
    push: PushService,
    r: RepoId,
    _dirs: Vec<TempDir>,
}

/// `allow_local`: the test-only switch that lets the endpoints be the local server (without it
/// the allowlist of the delivery services is in force, as in production).
async fn build_ctx(allow_local: bool) -> Ctx {
    let github = GithubMock::spawn().await;
    let push = PushService::spawn().await;
    let worktrees = TempDir::new().unwrap();
    let store = Store::open_in_memory().unwrap();
    let r = store
        .insert_repo(&NewRepo {
            path: worktrees.path().join("r"),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .unwrap();
    store
        .insert_repo(&NewRepo {
            path: worktrees.path().join("s"),
            owner: "o".to_string(),
            name: "s".to_string(),
            worktree_root: None,
        })
        .unwrap();
    // The language of the notifications does not depend on the machine the tests run on.
    store.set_setting("ui_language", "en").unwrap();
    let w = worktrees.path();
    let config = Config {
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
        develop_worktree_root: PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (main, remote, state) = serpiff_server::app_with_remote_and_github_api(
        Arc::clone(&service),
        (github.url.clone(), "tok".to_string()),
    );
    if allow_local {
        state.remote.push.allow_any_endpoint_for_test();
    }
    Ctx {
        main,
        remote,
        state,
        service,
        github,
        push,
        r,
        _dirs: vec![worktrees],
    }
}

const HOST: &str = "mac.tail1234.ts.net";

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

/// A paired phone with the keys its browser would have made for a subscription.
struct Phone {
    token: String,
    id: i64,
    secret: p256::SecretKey,
    auth: [u8; 16],
}

impl Phone {
    fn p256dh(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.secret.public_key().to_encoded_point(false).as_bytes())
    }

    /// The body of `PUT /api/remote/push` that subscribes.
    fn put_body(&self, endpoint: &str, kinds: Option<Value>) -> Value {
        let mut body = json!({ "subscription": {
            "endpoint": endpoint,
            "keys": { "p256dh": self.p256dh(), "auth": URL_SAFE_NO_PAD.encode(self.auth) },
        } });
        if let Some(kinds) = kinds {
            body["kinds"] = kinds;
        }
        body
    }

    /// What was sent to this phone, decrypted with its key.
    fn read(&self, captured: &Captured) -> Value {
        let auth = web_push_native::Auth::clone_from_slice(&self.auth);
        let plain = web_push_native::decrypt(captured.body.clone(), &self.secret, &auth)
            .expect("the payload decrypts with the phone's key");
        serde_json::from_slice(&plain).unwrap()
    }
}

impl Ctx {
    async fn pair(&self, name: &str) -> Phone {
        let (_, issued) = call(&self.main, "POST", "/api/remote/pairing-code", &[], None).await;
        let (status, body) = call(
            &self.remote,
            "POST",
            "/api/remote/pair",
            &[("host", HOST), ("tailscale-user-login", "me@example.com")],
            Some(json!({"code": issued["code"], "device_name": name})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let id = self
            .service
            .store()
            .list_remote_devices()
            .unwrap()
            .into_iter()
            .find(|d| d.name == name)
            .unwrap()
            .id;
        let mut secret = [0u8; 32];
        getrandom::fill(&mut secret).unwrap();
        let mut auth = [0u8; 16];
        getrandom::fill(&mut auth).unwrap();
        Phone {
            token: body["token"].as_str().unwrap().to_string(),
            id,
            secret: p256::SecretKey::from_slice(&secret).unwrap(),
            auth,
        }
    }

    async fn api(
        &self,
        phone: &Phone,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        call(
            &self.remote,
            method,
            uri,
            &[
                ("host", HOST),
                ("tailscale-user-login", "me@example.com"),
                ("x-serpiff-token", &phone.token),
            ],
            body,
        )
        .await
    }

    /// Subscribes the phone to the local delivery service (the path is per phone) with the
    /// default kinds, as the API does.
    async fn subscribe(&self, phone: &Phone) -> String {
        let path = format!("/push/{}", phone.id);
        let endpoint = format!("{}{path}", self.push.url);
        let (status, body) = self
            .api(
                phone,
                "PUT",
                "/api/remote/push",
                Some(phone.put_body(&endpoint, None)),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        path
    }

    fn enable_remote(&self, enabled: bool) {
        self.service
            .store()
            .set_remote_settings(&RemoteSettings {
                enabled,
                port: 3940,
                url: None,
            })
            .unwrap();
    }

    /// A tick, and the end of the sending it started (which runs apart from it).
    async fn tick(&self) {
        serpiff_server::bot_github::tick(&self.state, None).await;
        self.state
            .review_requests
            .github
            .wait_for_pushes_for_test()
            .await;
    }

    fn bot(&self, name: &str) -> BotId {
        match self
            .service
            .store()
            .create_bot(name, &name.to_ascii_lowercase())
            .unwrap()
        {
            BotCreateOutcome::Created { bot, .. } => bot.id,
            other => panic!("{other:?}"),
        }
    }

    fn bot_wants(&self, bot: BotId, input: GithubSettingsInput) {
        self.service
            .store()
            .set_github_settings(bot, &input)
            .unwrap()
            .unwrap();
    }

    fn set_own_in(&self, repo: &str, prs: Vec<Value>) {
        self.github.scenario().own.insert(format!("o/{repo}"), prs);
    }

    fn set_own(&self, prs: Vec<Value>) {
        self.github.scenario().own.insert("o/r".into(), prs);
    }

    fn pr_session(&self, number: u64) -> i64 {
        let sha = |c: char| c.to_string().repeat(40).parse().unwrap();
        self.service
            .store()
            .insert_session(&NewSession {
                repo_id: self.r,
                kind: SessionKind::PullRequest { number },
                title: None,
                base_ref: "origin/main".to_string(),
                head_sha: sha('a'),
                merge_base_sha: sha('b'),
                worktree_path: PathBuf::from(format!("/worktrees/{number}")),
                worktree_mode: WorktreeMode::Managed,
            })
            .unwrap()
            .0
    }
}

// -- the API -----------------------------------------------------------------------------------

#[tokio::test]
async fn an_endpoint_outside_the_allowlist_is_a_400_and_the_vapid_key_is_made_once() {
    let ctx = build_ctx(false).await;
    let phone = ctx.pair("iPhone").await;

    let (status, first) = ctx.api(&phone, "GET", "/api/remote/push", None).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["subscribed"], false);
    assert_eq!(first["error"], Value::Null);
    assert_eq!(
        first["kinds"],
        json!({"review_requested": true, "ci_failed": true, "ci_passed": false, "comment": true})
    );
    let key = first["vapid_public_key"].as_str().unwrap();
    // The uncompressed point, base64url without padding.
    assert_eq!(URL_SAFE_NO_PAD.decode(key).unwrap().len(), 65);
    let stored = ctx
        .service
        .store()
        .get_setting("vapid_private_key")
        .unwrap();
    assert!(stored.is_some());
    let (_, second) = ctx.api(&phone, "GET", "/api/remote/push", None).await;
    assert_eq!(second["vapid_public_key"], first["vapid_public_key"]);
    assert_eq!(
        ctx.service
            .store()
            .get_setting("vapid_private_key")
            .unwrap(),
        stored
    );

    // The local server, a LAN address, plain http, a port and user info are all refused.
    for endpoint in [
        format!("{}/push/1", ctx.push.url),
        "https://192.168.0.5/x".to_string(),
        "http://web.push.apple.com/x".to_string(),
        "https://web.push.apple.com:8443/x".to_string(),
        "https://user@web.push.apple.com/x".to_string(),
        "https://evil.example/web.push.apple.com".to_string(),
    ] {
        let (status, body) = ctx
            .api(
                &phone,
                "PUT",
                "/api/remote/push",
                Some(phone.put_body(&endpoint, None)),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{endpoint}: {body}");
        assert_eq!(body["code"], "invalid_endpoint");
    }
    assert!(ctx.service.store().push_targets().unwrap().is_empty());

    // A delivery service's endpoint is taken; keys that are not keys are not.
    let apple = "https://web.push.apple.com/abc";
    let mut bad = phone.put_body(apple, None);
    bad["subscription"]["keys"]["auth"] = json!("c2hvcnQ");
    let (status, body) = ctx.api(&phone, "PUT", "/api/remote/push", Some(bad)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "invalid_subscription");
    let (status, body) = ctx
        .api(
            &phone,
            "PUT",
            "/api/remote/push",
            Some(phone.put_body(apple, None)),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["subscribed"], true);
    assert_eq!(body["vapid_public_key"], first["vapid_public_key"]);
}

#[tokio::test]
async fn a_device_reaches_only_its_own_push_and_the_mac_has_no_way_to_write_it() {
    let ctx = build_ctx(true).await;
    let (a, b) = (ctx.pair("iPhone").await, ctx.pair("Pixel").await);
    // No token: 401. The Mac's own router has no such route (a subscription is made on the phone).
    let (status, _) = call(
        &ctx.remote,
        "GET",
        "/api/remote/push",
        &[("host", HOST), ("tailscale-user-login", "me@example.com")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    for (method, uri) in [
        ("PUT", "/api/remote/push"),
        ("DELETE", "/api/remote/push"),
        ("POST", "/api/remote/push/test"),
    ] {
        let (status, _) = call(
            &ctx.main,
            method,
            uri,
            &[],
            Some(json!({"subscription": null})),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {uri}");
    }

    ctx.subscribe(&a).await;
    let (_, mine) = ctx.api(&a, "GET", "/api/remote/push", None).await;
    let (_, theirs) = ctx.api(&b, "GET", "/api/remote/push", None).await;
    assert_eq!(mine["subscribed"], true);
    assert_eq!(theirs["subscribed"], false);

    // Changing kinds only (no subscription) touches the caller's row alone.
    let kinds =
        json!({"review_requested": false, "ci_failed": true, "ci_passed": true, "comment": false});
    let (status, body) = ctx
        .api(
            &a,
            "PUT",
            "/api/remote/push",
            Some(json!({"subscription": null, "kinds": kinds})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["subscribed"], true);
    assert_eq!(body["kinds"], kinds);
    let (_, theirs) = ctx.api(&b, "GET", "/api/remote/push", None).await;
    assert_eq!(theirs["kinds"]["review_requested"], true);

    // B deleting its own does not touch A's.
    let (status, _) = ctx.api(&b, "DELETE", "/api/remote/push", None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, mine) = ctx.api(&a, "GET", "/api/remote/push", None).await;
    assert_eq!(mine["subscribed"], true);

    // The Mac's list of devices says who is subscribed.
    let (_, list) = call(&ctx.main, "GET", "/api/remote/devices", &[], None).await;
    let push_of = |name: &str| -> Value {
        list["devices"]
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["name"] == name)
            .unwrap()["push"]
            .clone()
    };
    assert_eq!(
        push_of("iPhone"),
        json!({"subscribed": true, "error": null, "error_at": null})
    );
    assert_eq!(push_of("Pixel")["subscribed"], false);

    // Revoking a device takes its subscription and its keys with it.
    ctx.service.store().remember_push_key(a.id, "k").unwrap();
    let (status, _) = call(
        &ctx.main,
        "DELETE",
        &format!("/api/remote/devices/{}", a.id),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(ctx.service.store().push_targets().unwrap().is_empty());
    assert!(!ctx.service.store().remember_push_key(a.id, "k").unwrap());
}

#[tokio::test]
async fn the_test_notification_is_encrypted_for_the_phone_and_signed_with_vapid() {
    let ctx = build_ctx(true).await;
    let phone = ctx.pair("iPhone").await;
    // Without a subscription there is nothing to send to.
    let (status, body) = ctx.api(&phone, "POST", "/api/remote/push/test", None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "not_subscribed");

    let path = ctx.subscribe(&phone).await;
    let (status, body) = ctx.api(&phone, "POST", "/api/remote/push/test", None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({"ok": true, "status": 201}));

    let seen = ctx.push.seen();
    assert_eq!(seen.len(), 1);
    let sent = &seen[0];
    assert_eq!(sent.path, path);
    assert_eq!(sent.headers["ttl"], "86400");
    assert_eq!(sent.headers["urgency"], "normal");
    assert_eq!(sent.headers["content-encoding"], "aes128gcm");
    assert_eq!(
        phone.read(sent),
        json!({"title": "serpiff", "body": "This is a test notification", "url": "/", "tag": "serpiff-test"})
    );

    // Authorization: vapid t=<jwt>, k=<the public key the web got from GET>.
    let (_, info) = ctx.api(&phone, "GET", "/api/remote/push", None).await;
    let auth = sent.headers["authorization"]
        .strip_prefix("vapid t=")
        .unwrap();
    let (jwt, k) = auth.split_once(", k=").unwrap();
    assert_eq!(k, info["vapid_public_key"].as_str().unwrap());
    let parts: Vec<&str> = jwt.split('.').collect();
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
    assert_eq!(claims["aud"], ctx.push.url);
    assert_eq!(claims["sub"], "https://serpiff.com");
    let exp = claims["exp"].as_i64().unwrap();
    let now = Timestamp::now().as_second();
    assert!(
        (now + 11 * 3600..=now + 13 * 3600).contains(&exp),
        "{exp} vs {now}"
    );
    use p256::ecdsa::signature::Verifier as _;
    let key =
        p256::ecdsa::VerifyingKey::from_sec1_bytes(&URL_SAFE_NO_PAD.decode(k).unwrap()).unwrap();
    let sig =
        p256::ecdsa::Signature::from_slice(&URL_SAFE_NO_PAD.decode(parts[2]).unwrap()).unwrap();
    key.verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig)
        .unwrap();

    // A failure is a 502 with the service's status and the start of its answer; the error stays
    // on the device's row, and the subscription too.
    ctx.push.answer(&path, 503, "try later");
    let (status, body) = ctx.api(&phone, "POST", "/api/remote/push/test", None).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    assert_eq!(
        (body["status"].clone(), body["body"].clone()),
        (json!(503), json!("try later"))
    );
    assert_eq!(body["code"], "push_failed");
    let row = &ctx.service.store().list_remote_devices().unwrap()[0];
    assert!(row.push.subscribed);
    assert_eq!(row.push.error.as_deref(), Some("503 try later"));
    assert!(row.push.error_at.is_some());
    // A good one clears it.
    ctx.push.answer(&path, 201, "");
    ctx.api(&phone, "POST", "/api/remote/push/test", None).await;
    assert_eq!(
        ctx.service.store().list_remote_devices().unwrap()[0]
            .push
            .error,
        None
    );

    // 410: the subscription is dropped, the row and the error stay.
    ctx.push.answer(&path, 410, "gone");
    let (status, body) = ctx.api(&phone, "POST", "/api/remote/push/test", None).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    assert_eq!(body["status"], 410);
    let row = &ctx.service.store().list_remote_devices().unwrap()[0];
    assert!(!row.push.subscribed);
    assert_eq!(row.push.error.as_deref(), Some("410 gone"));
    let (_, info) = ctx.api(&phone, "GET", "/api/remote/push", None).await;
    assert_eq!(info["subscribed"], false);
}

// -- the tick ----------------------------------------------------------------------------------

#[tokio::test]
async fn a_ci_failure_is_sent_once_to_a_phone_with_the_session_or_the_pr_url() {
    let ctx = build_ctx(true).await;
    ctx.enable_remote(true);
    let phone = ctx.pair("iPhone").await;
    let path = ctx.subscribe(&phone).await;

    // Running, then failed.
    ctx.set_own(vec![
        own_pr(5, H1, Some("PENDING"), &at(0)),
        own_pr(6, H1, Some("PENDING"), &at(0)),
    ]);
    ctx.tick().await;
    assert!(ctx.push.seen().is_empty());
    // #6 passes (not one of the default kinds), #5 fails.
    ctx.set_own(vec![
        own_pr(5, H1, Some("FAILURE"), &at(0)),
        own_pr(6, H1, Some("SUCCESS"), &at(0)),
    ]);
    ctx.tick().await;
    ctx.tick().await;
    let seen = ctx.push.seen();
    assert_eq!(seen.len(), 1, "{seen:?}");
    assert_eq!(seen[0].path, path);
    assert_eq!(
        phone.read(&seen[0]),
        json!({
            "title": "CI failed · o/r#5",
            "body": "PR 5",
            "url": "/?pr=https%3A%2F%2Fgithub%2Ecom%2Fo%2Fr%2Fpull%2F5",
            "tag": format!("ci:o/r#5:{H1}:failed"),
        })
    );

    // With a session of the pull request, the notification opens it (the smallest id).
    let first = ctx.pr_session(5);
    ctx.set_own(vec![own_pr(5, H2, Some("PENDING"), &at(0))]);
    ctx.tick().await;
    ctx.set_own(vec![own_pr(5, H2, Some("ERROR"), &at(0))]);
    ctx.tick().await;
    let seen = ctx.push.seen();
    assert_eq!(seen.len(), 2);
    assert_eq!(phone.read(&seen[1])["url"], format!("/?session={first}"));
}

#[tokio::test]
async fn at_most_five_notifications_a_tick_with_the_fifth_summing_up_the_rest() {
    for (count, expected_more) in [(5usize, None), (7, Some(3usize))] {
        let ctx = build_ctx(true).await;
        ctx.enable_remote(true);
        let phone = ctx.pair("iPhone").await;
        ctx.subscribe(&phone).await;
        ctx.service
            .store()
            .set_setting("ui_language", "ja")
            .unwrap();
        let comments: Vec<Value> = (1..=count)
            .map(|i| comment(&format!("C{i}"), "alice", &at(1), &format!("note {i}")))
            .collect();
        ctx.github
            .scenario()
            .activity
            .insert(5, pr_activity(comments, vec![]));
        ctx.set_own(vec![own_pr(5, H1, None, "2026-12-01T00:00:00Z")]);
        ctx.tick().await;
        let seen = ctx.push.seen();
        assert_eq!(seen.len(), 5, "{count}");
        let payloads: Vec<Value> = seen.iter().map(|c| phone.read(c)).collect();
        assert_eq!(payloads[0]["title"], "コメント · o/r#5");
        assert_eq!(payloads[0]["body"], "alice: note 1");
        match expected_more {
            None => assert_eq!(payloads[4]["body"], "alice: note 5"),
            Some(n) => {
                assert_eq!(payloads[3]["body"], "alice: note 4");
                assert_eq!(payloads[4]["title"], "serpiff");
                assert_eq!(payloads[4]["body"], format!("ほか{n}件"));
            }
        }
        // Nothing more is sent for the same comments, not even the ones that were summed up.
        ctx.set_own(vec![own_pr(5, H1, None, "2026-12-01T01:00:00Z")]);
        ctx.tick().await;
        assert_eq!(ctx.push.seen().len(), 5);
    }
}

#[tokio::test]
async fn the_judgement_is_the_bots_own_not_the_owners_not_older_than_the_kind() {
    let ctx = build_ctx(true).await;
    ctx.enable_remote(true);
    let phone = ctx.pair("iPhone").await;
    ctx.subscribe(&phone).await;
    let threads = vec![json!({ "comments": { "nodes": [
        { "id": "L1", "createdAt": at(1), "url": "u", "body": "line", "path": "a.rs",
          "author": { "login": "copilot", "__typename": "Bot" } }
    ] } })];
    ctx.github.scenario().activity.insert(
        5,
        pr_activity(
            vec![
                comment("C-old", "alice", &at(-2), "before"),
                comment("C-mine", "ME", &at(1), "my own words"),
                comment("C-new", "alice", &at(1), "after"),
            ],
            threads,
        ),
    );
    ctx.set_own(vec![own_pr(5, H1, None, "2026-12-01T00:00:00Z")]);
    ctx.tick().await;
    let bodies: Vec<String> = ctx
        .push
        .seen()
        .iter()
        .map(|c| phone.read(c)["body"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(bodies, vec!["alice: after", "copilot (bot): line"]);

    // A kind that is off is not sent: turn comments off and a new one comes.
    let off =
        json!({"review_requested": true, "ci_failed": true, "ci_passed": false, "comment": false});
    ctx.api(
        &phone,
        "PUT",
        "/api/remote/push",
        Some(json!({"subscription": null, "kinds": off})),
    )
    .await;
    ctx.github.scenario().activity.insert(
        5,
        pr_activity(vec![comment("C-later", "carol", &at(2), "later")], vec![]),
    );
    ctx.set_own(vec![own_pr(5, H1, None, "2026-12-01T02:00:00Z")]);
    ctx.tick().await;
    assert_eq!(ctx.push.seen().len(), 2);
}

#[tokio::test]
async fn a_review_request_is_sent_from_the_patrols_search_without_asking_github_again() {
    let ctx = build_ctx(true).await;
    ctx.enable_remote(true);
    let phone = ctx.pair("iPhone").await;
    ctx.subscribe(&phone).await;
    // Only review requests: the other kinds need the search of the owner's own pull requests.
    let only =
        json!({"review_requested": true, "ci_failed": false, "ci_passed": false, "comment": false});
    ctx.api(
        &phone,
        "PUT",
        "/api/remote/push",
        Some(json!({"subscription": null, "kinds": only})),
    )
    .await;
    ctx.github.scenario().review_rows = vec![(9, at(1))];
    let (status, _) = call(
        &ctx.main,
        "GET",
        "/api/review-requests?refresh=1",
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let bot = ctx.bot("Ann");
    ctx.bot_wants(
        bot,
        GithubSettingsInput {
            review_requested: true,
            ci_failed: false,
            ci_passed: false,
            comment: false,
            repos: GithubRepos::All,
        },
    );
    let calls = ctx.github.requests();
    ctx.tick().await;
    ctx.tick().await;
    assert_eq!(ctx.github.requests(), calls);
    let seen = ctx.push.seen();
    assert_eq!(seen.len(), 1);
    let payload = phone.read(&seen[0]);
    assert_eq!(payload["title"], "Review requested · o/r#9");
    // The search knows the pull request's author: the phone is told who it is from.
    assert_eq!(payload["body"], "Review me 9\nfrom alice");
    // The bot's event is as it was: no author (§81).
    let queued = ctx.service.store().list_github_events(bot).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].event.author, None);
    assert!(
        payload["tag"]
            .as_str()
            .unwrap()
            .starts_with("review:o/r#9:")
    );
}

#[tokio::test]
async fn nothing_is_sent_and_github_is_not_asked_while_remote_access_is_off() {
    let ctx = build_ctx(true).await;
    let phone = ctx.pair("iPhone").await;
    ctx.subscribe(&phone).await;
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), &at(0))]);
    // Off (the default): no call at all.
    ctx.tick().await;
    ctx.set_own(vec![own_pr(5, H1, Some("FAILURE"), &at(0))]);
    ctx.tick().await;
    assert_eq!(ctx.github.requests(), 0);
    assert!(ctx.push.seen().is_empty());

    // On: the failure that came while it was off is not known (it was never seen running), and
    // the next one is sent.
    ctx.enable_remote(true);
    ctx.tick().await;
    assert!(ctx.github.requests() > 0);
    ctx.set_own(vec![own_pr(5, H2, Some("PENDING"), &at(0))]);
    ctx.tick().await;
    ctx.set_own(vec![own_pr(5, H2, Some("FAILURE"), &at(0))]);
    ctx.tick().await;
    assert_eq!(ctx.push.seen().len(), 1);

    // Every kind off, and no bot: no call.
    let calls = ctx.github.requests();
    let off = json!({"review_requested": false, "ci_failed": false, "ci_passed": false, "comment": false});
    ctx.api(
        &phone,
        "PUT",
        "/api/remote/push",
        Some(json!({"subscription": null, "kinds": off})),
    )
    .await;
    ctx.tick().await;
    assert_eq!(ctx.github.requests(), calls);
}

#[tokio::test]
async fn a_gone_subscription_is_dropped_and_a_failure_is_not_tried_again() {
    let ctx = build_ctx(true).await;
    ctx.enable_remote(true);
    let (a, b) = (ctx.pair("iPhone").await, ctx.pair("Pixel").await);
    let path_a = ctx.subscribe(&a).await;
    let path_b = ctx.subscribe(&b).await;
    ctx.push.answer(&path_a, 410, "expired");
    ctx.push.answer(&path_b, 503, "busy");
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), &at(0))]);
    ctx.tick().await;
    ctx.set_own(vec![own_pr(5, H1, Some("FAILURE"), &at(0))]);
    ctx.tick().await;
    assert_eq!(ctx.push.seen().len(), 2);

    let store = ctx.service.store();
    let a_row = store.get_device_push(a.id).unwrap().unwrap();
    assert_eq!(a_row.subscription, None);
    assert_eq!(a_row.error.as_deref(), Some("410 expired"));
    let b_row = store.get_device_push(b.id).unwrap().unwrap();
    assert!(b_row.subscription.is_some());
    assert_eq!(b_row.error.as_deref(), Some("503 busy"));
    // The phone reads the error through its own GET (it must not put a dropped subscription back).
    let (status, got) = ctx.api(&a, "GET", "/api/remote/push", None).await;
    assert_eq!(status, StatusCode::OK, "{got}");
    assert_eq!(got["subscribed"], false);
    assert_eq!(got["error"], "410 expired");
    let (_, got) = ctx.api(&b, "GET", "/api/remote/push", None).await;
    assert_eq!(got["error"], "503 busy");

    // Neither is tried again for the same event.
    ctx.tick().await;
    ctx.tick().await;
    assert_eq!(ctx.push.seen().len(), 2);
    // The one that failed is told of the next event, and a delivery clears its error.
    ctx.push.answer(&path_b, 201, "");
    ctx.set_own(vec![own_pr(5, H2, Some("PENDING"), &at(0))]);
    ctx.tick().await;
    ctx.set_own(vec![own_pr(5, H2, Some("FAILURE"), &at(0))]);
    ctx.tick().await;
    assert_eq!(ctx.push.seen().len(), 3);
    assert_eq!(store.get_device_push(b.id).unwrap().unwrap().error, None);
}

#[tokio::test]
async fn a_phone_beside_a_bot_changes_neither_what_the_bot_is_given_nor_its_status() {
    let ctx = build_ctx(true).await;
    ctx.enable_remote(true);
    let phone = ctx.pair("iPhone").await;
    ctx.subscribe(&phone).await;
    // The bot looks at `o/r` only; the phone at every repository.
    let bot = ctx.bot("Ann");
    ctx.bot_wants(
        bot,
        GithubSettingsInput {
            review_requested: false,
            ci_failed: true,
            ci_passed: false,
            comment: false,
            repos: GithubRepos::Selected(vec![ctx.r]),
        },
    );
    ctx.set_own_in("r", vec![own_pr_in("r", 5, H1, Some("PENDING"), &at(0))]);
    ctx.set_own_in("s", vec![own_pr_in("s", 7, H1, Some("PENDING"), &at(0))]);
    ctx.tick().await;
    ctx.set_own_in("r", vec![own_pr_in("r", 5, H1, Some("FAILURE"), &at(0))]);
    ctx.set_own_in("s", vec![own_pr_in("s", 7, H1, Some("FAILURE"), &at(0))]);
    ctx.tick().await;

    let queued: Vec<(GithubEventKind, u64)> = ctx
        .service
        .store()
        .list_github_events(bot)
        .unwrap()
        .into_iter()
        .map(|r| (r.event.kind, r.event.number))
        .collect();
    assert_eq!(queued, vec![(GithubEventKind::CiFailed, 5)]);
    let status = ctx.state.review_requests.github.status(bot);
    assert!(status.checked_at.is_some() && status.error.is_none());
    // The phone was told of both.
    let titles: Vec<String> = ctx
        .push
        .seen()
        .iter()
        .map(|c| phone.read(c)["title"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(titles.len(), 2);
    assert!(titles.contains(&"CI failed · o/r#5".to_string()));
    assert!(titles.contains(&"CI failed · o/s#7".to_string()));
}

#[tokio::test]
async fn a_failed_comment_read_for_a_phone_does_not_make_a_bot_s_status_an_error() {
    let ctx = build_ctx(true).await;
    ctx.enable_remote(true);
    let phone = ctx.pair("iPhone").await;
    ctx.subscribe(&phone).await;
    // The phone looks at comments (its defaults); the bot at CI only.
    let bot = ctx.bot("Ann");
    ctx.bot_wants(
        bot,
        GithubSettingsInput {
            review_requested: false,
            ci_failed: true,
            ci_passed: false,
            comment: false,
            repos: GithubRepos::All,
        },
    );
    ctx.github.scenario().activity_fails = true;
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), "2026-12-01T00:00:00Z")]);
    ctx.tick().await;
    let status = ctx.state.review_requests.github.status(bot);
    assert!(status.checked_at.is_some(), "{status:?}");
    assert_eq!(status.error, None);
}

#[tokio::test]
async fn subscribing_again_starts_the_kinds_from_now_and_old_events_are_not_sent() {
    let ctx = build_ctx(true).await;
    ctx.enable_remote(true);
    let phone = ctx.pair("iPhone").await;
    ctx.subscribe(&phone).await;
    let old = at(-5);
    ctx.service
        .store()
        .set_push_since_for_test(phone.id, GithubEventKind::Comment, &old);
    // Unsubscribed for a while; a comment came in between.
    let (status, _) = ctx.api(&phone, "DELETE", "/api/remote/push", None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    ctx.subscribe(&phone).await;
    let since = ctx.service.store().push_targets().unwrap()[0]
        .settings
        .comment_since
        .clone()
        .unwrap();
    assert!(since > old, "{since} vs {old}");
    ctx.github.scenario().activity.insert(
        5,
        pr_activity(vec![comment("C1", "alice", &at(-1), "while away")], vec![]),
    );
    ctx.set_own(vec![own_pr(5, H1, None, "2026-12-01T00:00:00Z")]);
    ctx.tick().await;
    assert!(ctx.push.seen().is_empty());
}

#[tokio::test]
async fn the_keys_are_forgotten_after_30_days_by_the_tick() {
    let ctx = build_ctx(true).await;
    ctx.enable_remote(true);
    let phone = ctx.pair("iPhone").await;
    ctx.subscribe(&phone).await;
    let store = ctx.service.store();
    assert!(store.remember_push_key(phone.id, "old").unwrap());
    store.age_push_keys_for_test();
    assert!(store.remember_push_key(phone.id, "fresh").unwrap());
    ctx.set_own(vec![own_pr(5, H1, None, "2026-12-01T00:00:00Z")]);
    ctx.tick().await;
    // "old" was forgotten (so it is new again), "fresh" is still remembered.
    assert!(store.remember_push_key(phone.id, "old").unwrap());
    assert!(!store.remember_push_key(phone.id, "fresh").unwrap());
}

#[tokio::test]
async fn a_410_in_the_middle_of_a_tick_stops_the_rest_for_that_phone_only() {
    let ctx = build_ctx(true).await;
    ctx.enable_remote(true);
    let (a, b) = (ctx.pair("iPhone").await, ctx.pair("Pixel").await);
    let path_a = ctx.subscribe(&a).await;
    let path_b = ctx.subscribe(&b).await;
    ctx.push.answer(&path_a, 410, "expired");
    let comments: Vec<Value> = (1..=3)
        .map(|i| comment(&format!("C{i}"), "alice", &at(1), "x"))
        .collect();
    ctx.github
        .scenario()
        .activity
        .insert(5, pr_activity(comments, vec![]));
    ctx.set_own(vec![own_pr(5, H1, None, "2026-12-01T00:00:00Z")]);
    ctx.tick().await;
    let seen = ctx.push.seen();
    assert_eq!(seen.iter().filter(|c| c.path == path_a).count(), 1);
    assert_eq!(seen.iter().filter(|c| c.path == path_b).count(), 3);
    assert_eq!(
        ctx.service
            .store()
            .get_device_push(a.id)
            .unwrap()
            .unwrap()
            .subscription,
        None
    );
}

#[tokio::test]
async fn kinds_alone_cannot_be_saved_without_a_subscription() {
    let ctx = build_ctx(true).await;
    let phone = ctx.pair("iPhone").await;
    let kinds =
        json!({"review_requested": true, "ci_failed": true, "ci_passed": true, "comment": true});
    let (status, body) = ctx
        .api(
            &phone,
            "PUT",
            "/api/remote/push",
            Some(json!({"subscription": null, "kinds": kinds})),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "not_subscribed");
    let (_, info) = ctx.api(&phone, "GET", "/api/remote/push", None).await;
    assert_eq!(info["kinds"]["ci_passed"], false);
    // The browser's own JSON carries `expirationTime`.
    let mut with = phone.put_body(&format!("{}/push/{}", ctx.push.url, phone.id), None);
    with["subscription"]["expirationTime"] = Value::Null;
    let (status, body) = ctx.api(&phone, "PUT", "/api/remote/push", Some(with)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // Another unknown field is still refused.
    let mut other = phone.put_body(&format!("{}/push/{}", ctx.push.url, phone.id), None);
    other["subscription"]["extra"] = json!(1);
    let (status, _) = ctx
        .api(&phone, "PUT", "/api/remote/push", Some(other))
        .await;
    assert!(status.is_client_error());
}

#[test]
fn the_kinds_default_is_the_documented_one() {
    assert_eq!(
        PushKinds::DEFAULT,
        PushKinds {
            review_requested: true,
            ci_failed: true,
            ci_passed: false,
            comment: true
        }
    );
}
