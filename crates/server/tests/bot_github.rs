//! Finding what happened on GitHub for the bots that asked (Issue #1350, docs/design.md §81):
//! the tick that rides on the review-request patrol, driven directly with a fake GitHub
//! (`AppState::github_api_override`). The delivery to a bot and the API are in
//! `tests/claude_chat.rs`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::{
    BotCreateOutcome, BotId, GithubEventKind, GithubRepos, GithubSettingsInput, NewRepo, RepoId,
    Store,
};
use serpiff_server::AppState;

/// What the fake GitHub answers.
#[derive(Default)]
struct Scenario {
    /// The nodes of the search of the owner's own pull requests, by repository (`o/r`).
    own: HashMap<String, Vec<Value>>,
    /// Makes the search's `issueCount` this instead of the number of nodes.
    own_count: Option<u64>,
    /// The `pullRequest` of the activity query, by number.
    activity: HashMap<u64, Value>,
    /// The search of the owner's own pull requests fails with this status.
    own_status: Option<u16>,
    /// The activity query fails.
    activity_fails: bool,
    /// The review-request search's rows: `(number, personal request time)` of `o/r`.
    review_rows: Vec<(u64, String)>,
}

struct Mock {
    url: String,
    scenario: Arc<Mutex<Scenario>>,
    bodies: Arc<Mutex<Vec<Value>>>,
}

impl Mock {
    async fn spawn() -> Mock {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let scenario: Arc<Mutex<Scenario>> = Default::default();
        let bodies: Arc<Mutex<Vec<Value>>> = Default::default();
        let (sc, bo) = (Arc::clone(&scenario), Arc::clone(&bodies));
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let (sc, bo) = (Arc::clone(&sc), Arc::clone(&bo));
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
                    bo.lock().unwrap().push(request.clone());
                    let (status, body) = answer(&sc.lock().unwrap(), &request);
                    let response = format!(
                        "HTTP/1.1 {status} status\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        Mock {
            url,
            scenario,
            bodies,
        }
    }

    fn scenario(&self) -> std::sync::MutexGuard<'_, Scenario> {
        self.scenario.lock().unwrap()
    }

    /// How many requests of the owner's own pull requests were made.
    fn own_searches(&self) -> usize {
        self.count(|r| {
            r["variables"]["q"]
                .as_str()
                .is_some_and(|q| q.contains("author:@me"))
        })
    }

    /// How many requests of a pull request's comments were made.
    fn activity_reads(&self) -> usize {
        self.count(|r| {
            r["query"]
                .as_str()
                .is_some_and(|q| q.contains("pullRequest(number"))
        })
    }

    fn all_requests(&self) -> usize {
        self.bodies.lock().unwrap().len()
    }

    fn count(&self, f: impl Fn(&Value) -> bool) -> usize {
        self.bodies.lock().unwrap().iter().filter(|r| f(r)).count()
    }
}

fn answer(sc: &Scenario, request: &Value) -> (u16, String) {
    let query = request["query"].as_str().unwrap_or_default();
    let vars = &request["variables"];
    if let Some(q) = vars["q"].as_str() {
        if let Some(status) = sc.own_status {
            return (status, r#"{"message":"boom"}"#.to_string());
        }
        let nodes: Vec<Value> = sc
            .own
            .iter()
            .filter(|(repo, _)| q.contains(&format!("repo:{repo}")))
            .flat_map(|(_, nodes)| nodes.clone())
            .collect();
        let count = sc.own_count.unwrap_or(nodes.len() as u64);
        return (
            200,
            json!({ "data": { "viewer": { "login": "me" },
                              "search": { "issueCount": count, "nodes": nodes } } })
            .to_string(),
        );
    }
    if query.contains("pullRequest(number") {
        if sc.activity_fails {
            return (502, r#"{"message":"bad gateway"}"#.to_string());
        }
        let number = vars["number"].as_u64().unwrap_or(0);
        let pr = sc.activity.get(&number).cloned().unwrap_or(Value::Null);
        return (
            200,
            json!({ "data": { "repository": { "pullRequest": pr } } }).to_string(),
        );
    }
    // The review-request search.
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
    (
        200,
        json!({ "data": { "viewer": { "login": "me" },
                          "r0": { "issueCount": nodes.len(), "nodes": nodes } } })
        .to_string(),
    )
}

struct Ctx {
    router: Router,
    state: AppState,
    service: Arc<SessionService>,
    mock: Mock,
    r: RepoId,
    s: RepoId,
    _dirs: Vec<TempDir>,
}

async fn build_ctx() -> Ctx {
    let mock = Mock::spawn().await;
    let worktrees = TempDir::new().unwrap();
    let store = Store::open_in_memory().unwrap();
    let mut ids = Vec::new();
    for name in ["r", "s"] {
        ids.push(
            store
                .insert_repo(&NewRepo {
                    path: worktrees.path().join(name),
                    owner: "o".to_string(),
                    name: name.to_string(),
                    worktree_root: None,
                })
                .unwrap(),
        );
    }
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
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, state) = serpiff_server::app_with_github_api_and_state(
        Arc::clone(&service),
        (mock.url.clone(), "tok".to_string()),
    );
    Ctx {
        router,
        state,
        service,
        mock,
        r: ids[0],
        s: ids[1],
        _dirs: vec![worktrees],
    }
}

/// What a bot wants of GitHub, as the dialog saves it.
struct Want {
    review: bool,
    failed: bool,
    passed: bool,
    comment: bool,
    repos: GithubRepos,
}

impl Want {
    fn nothing() -> Want {
        Want {
            review: false,
            failed: false,
            passed: false,
            comment: false,
            repos: GithubRepos::All,
        }
    }
}

impl Ctx {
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

    fn want(&self, bot: BotId, want: Want) {
        self.service
            .store()
            .set_github_settings(
                bot,
                &GithubSettingsInput {
                    review_requested: want.review,
                    ci_failed: want.failed,
                    ci_passed: want.passed,
                    comment: want.comment,
                    repos: want.repos,
                },
            )
            .unwrap()
            .unwrap();
    }

    async fn tick(&self) {
        serpiff_server::bot_github::tick(&self.state, None).await;
    }

    /// A tick after the patrol's search of review requests failed with `message`.
    async fn tick_after_failed_search(&self, message: &str) {
        serpiff_server::bot_github::tick(&self.state, Some(message.to_string())).await;
    }

    /// `(kind, number, key)` of what waits for `bot`.
    fn queued(&self, bot: BotId) -> Vec<(GithubEventKind, u64, String)> {
        self.service
            .store()
            .list_github_events(bot)
            .unwrap()
            .into_iter()
            .map(|r| (r.event.kind, r.event.number, r.event.key))
            .collect()
    }

    fn status(&self, bot: BotId) -> serpiff_server::bot_github::BotStatus {
        self.state.review_requests.github.status(bot)
    }

    fn set_own(&self, prs: Vec<Value>) {
        self.mock.scenario().own.insert("o/r".into(), prs);
    }
}

fn own_pr(number: u64, head: &str, rollup: Option<&str>, updated: &str) -> Value {
    json!({
        "number": number, "title": format!("PR {number}"),
        "url": format!("https://github.com/o/r/pull/{number}"),
        "updatedAt": updated, "headRefOid": head,
        "repository": { "name": "r", "owner": { "login": "o" } },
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

fn pr_activity(comments: Vec<Value>, reviews: Vec<Value>, threads: Vec<Value>) -> Value {
    json!({ "title": "Title from detail", "url": "https://github.com/o/r/pull/5",
            "comments": { "nodes": comments }, "reviews": { "nodes": reviews },
            "reviewThreads": { "nodes": threads } })
}

const H1: &str = "1111111111111111111111111111111111111111";
const H2: &str = "2222222222222222222222222222222222222222";

#[tokio::test]
async fn a_tick_with_no_bot_wanting_anything_calls_nothing_and_forgets_what_it_saw() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    ctx.want(
        bot,
        Want {
            failed: true,
            ..Want::nothing()
        },
    );
    // Nothing is wanted yet for anyone else: no call at all.
    let other = ctx.bot("Bob");
    ctx.want(other, Want::nothing());
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), &at(0))]);
    ctx.tick().await;
    assert_eq!(ctx.mock.own_searches(), 1);
    assert_eq!(ctx.service.store().list_pr_observations().unwrap().len(), 1);
    // Everything is turned off: no call, and the observation goes.
    ctx.want(bot, Want::nothing());
    ctx.tick().await;
    assert_eq!(ctx.mock.all_requests(), 1);
    assert!(
        ctx.service
            .store()
            .list_pr_observations()
            .unwrap()
            .is_empty()
    );
    assert_eq!(ctx.status(bot), Default::default());
}

#[tokio::test]
async fn ci_is_told_when_a_running_head_finishes_and_never_twice() {
    let ctx = build_ctx().await;
    let (failed, passed, neither) = (ctx.bot("Ann"), ctx.bot("Bob"), ctx.bot("Cat"));
    ctx.want(
        failed,
        Want {
            failed: true,
            ..Want::nothing()
        },
    );
    ctx.want(
        passed,
        Want {
            passed: true,
            ..Want::nothing()
        },
    );
    ctx.want(
        neither,
        Want {
            review: true,
            ..Want::nothing()
        },
    );
    ctx.set_own(vec![
        own_pr(5, H1, Some("PENDING"), &at(0)),
        // Seen only when it was over: not told.
        own_pr(6, H1, Some("FAILURE"), &at(0)),
    ]);
    ctx.tick().await;
    assert!(ctx.queued(failed).is_empty() && ctx.queued(passed).is_empty());
    // #5 fails; #6 stays as it was.
    ctx.set_own(vec![
        own_pr(5, H1, Some("FAILURE"), &at(0)),
        own_pr(6, H1, Some("FAILURE"), &at(0)),
    ]);
    ctx.tick().await;
    assert_eq!(
        ctx.queued(failed),
        vec![(
            GithubEventKind::CiFailed,
            5,
            format!("ci:o/r#5:{H1}:failed")
        )]
    );
    assert!(ctx.queued(passed).is_empty() && ctx.queued(neither).is_empty());
    // The same again, then a re-run of the same head that fails again: not twice.
    ctx.tick().await;
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), &at(0))]);
    ctx.tick().await;
    ctx.set_own(vec![own_pr(5, H1, Some("FAILURE"), &at(0))]);
    ctx.tick().await;
    assert_eq!(ctx.queued(failed).len(), 1);
    // A new head that is seen running and then passes is told to the one who wants passes.
    ctx.set_own(vec![own_pr(5, H2, Some("PENDING"), &at(0))]);
    ctx.tick().await;
    ctx.set_own(vec![own_pr(5, H2, Some("SUCCESS"), &at(0))]);
    ctx.tick().await;
    assert_eq!(
        ctx.queued(passed),
        vec![(
            GithubEventKind::CiPassed,
            5,
            format!("ci:o/r#5:{H2}:passed")
        )]
    );
    assert_eq!(ctx.queued(failed).len(), 1);
    // Nobody wants comments: no pull request's comments were read.
    assert_eq!(ctx.mock.activity_reads(), 0);
    let status = ctx.status(failed);
    assert!(status.checked_at.is_some() && status.error.is_none());
}

#[tokio::test]
async fn comments_are_read_only_when_updated_at_changed_and_the_owners_own_are_left() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    ctx.want(
        bot,
        Want {
            comment: true,
            ..Want::nothing()
        },
    );
    let reviews = vec![
        json!({ "id": "R-empty", "submittedAt": at(1), "url": "u", "body": "", "state": "COMMENTED",
                "author": { "login": "bob", "__typename": "User" } }),
        json!({ "id": "R-ok", "submittedAt": at(1), "url": "u", "body": "", "state": "APPROVED",
                "author": { "login": "bob", "__typename": "User" } }),
    ];
    let threads = vec![json!({ "comments": { "nodes": [
        { "id": "L1", "createdAt": at(1), "url": "u", "body": "line", "path": "a.rs",
          "author": { "login": "copilot", "__typename": "Bot" } }
    ] } })];
    ctx.mock.scenario().activity.insert(
        5,
        pr_activity(
            vec![
                // Written before the bot wanted comments.
                comment("C-old", "alice", &at(-2), "before"),
                // By the owner (the viewer is `me`).
                comment("C-mine", "ME", &at(1), "my own words"),
                comment("C-new", "alice", &at(1), "after"),
            ],
            reviews,
            threads,
        ),
    );
    ctx.set_own(vec![own_pr(5, H1, None, "2026-11-28T00:00:00Z")]);
    ctx.tick().await;
    // First seen: the detail is read once.
    assert_eq!(ctx.mock.activity_reads(), 1);
    let keys: Vec<String> = ctx.queued(bot).into_iter().map(|e| e.2).collect();
    assert_eq!(keys, vec!["C-new", "R-ok", "L1"]);
    let rows = ctx.service.store().list_github_events(bot).unwrap();
    assert!(rows[2].event.author_is_bot);
    assert_eq!(rows[2].event.path.as_deref(), Some("a.rs"));
    assert_eq!(rows[0].event.title, "Title from detail");
    // Nothing changed: no read, nothing new.
    ctx.tick().await;
    assert_eq!(ctx.mock.activity_reads(), 1);
    // `updatedAt` changed: read again, and what is queued already is not queued again.
    ctx.set_own(vec![own_pr(5, H1, None, "2026-11-28T01:00:00Z")]);
    ctx.mock.scenario().activity.insert(
        5,
        pr_activity(
            vec![
                comment("C-new", "alice", &at(1), "after"),
                comment("C-later", "carol", &at(2), "later"),
            ],
            vec![],
            vec![],
        ),
    );
    ctx.tick().await;
    assert_eq!(ctx.mock.activity_reads(), 2);
    assert_eq!(ctx.queued(bot).len(), 4);
    assert_eq!(ctx.queued(bot)[3].2, "C-later");
    // Given and deleted, it does not come back either.
    let ids: Vec<i64> = ctx
        .service
        .store()
        .list_github_events(bot)
        .unwrap()
        .iter()
        .map(|r| r.id)
        .collect();
    ctx.service.store().delete_github_events(&ids).unwrap();
    ctx.set_own(vec![own_pr(5, H1, None, "2026-11-28T02:00:00Z")]);
    ctx.tick().await;
    assert_eq!(ctx.mock.activity_reads(), 3);
    assert!(ctx.queued(bot).is_empty());
}

#[tokio::test]
async fn a_failed_read_is_tried_again_and_keeps_what_was_seen() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    ctx.want(
        bot,
        Want {
            failed: true,
            comment: true,
            ..Want::nothing()
        },
    );
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), "2026-11-28T00:00:00Z")]);
    ctx.mock.scenario().activity.insert(
        5,
        pr_activity(vec![comment("C1", "alice", &at(1), "hi")], vec![], vec![]),
    );
    ctx.mock.scenario().activity_fails = true;
    ctx.tick().await;
    // The comments could not be read: said, and read again at the next tick.
    let status = ctx.status(bot);
    assert!(
        status.error.is_some() && status.checked_at.is_none(),
        "{status:?}"
    );
    assert!(ctx.queued(bot).is_empty());
    ctx.mock.scenario().activity_fails = false;
    ctx.tick().await;
    assert_eq!(ctx.queued(bot).len(), 1);
    let status = ctx.status(bot);
    assert!(
        status.error.is_none() && status.checked_at.is_some(),
        "{status:?}"
    );
    // The search itself fails: the state stays, so the CI that finishes meanwhile is told once
    // it works again.
    ctx.mock.scenario().own_status = Some(500);
    ctx.set_own(vec![own_pr(5, H1, Some("FAILURE"), "2026-11-28T00:00:00Z")]);
    let before = status.checked_at.clone();
    ctx.tick().await;
    let failed = ctx.status(bot);
    assert!(failed.error.is_some());
    // The time of the last good look stays.
    assert_eq!(failed.checked_at, before);
    assert_eq!(ctx.service.store().list_pr_observations().unwrap().len(), 1);
    ctx.mock.scenario().own_status = None;
    ctx.tick().await;
    assert_eq!(ctx.queued(bot).len(), 2);
    assert_eq!(ctx.queued(bot)[1].0, GithubEventKind::CiFailed);
}

#[tokio::test]
async fn closed_pull_requests_are_forgotten_only_by_a_whole_search() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    ctx.want(
        bot,
        Want {
            failed: true,
            ..Want::nothing()
        },
    );
    ctx.set_own(vec![
        own_pr(5, H1, Some("PENDING"), &at(0)),
        own_pr(6, H1, Some("PENDING"), &at(0)),
    ]);
    ctx.tick().await;
    assert_eq!(ctx.service.store().list_pr_observations().unwrap().len(), 2);
    // #6 is gone, but the search says it did not show everything: kept.
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), &at(0))]);
    ctx.mock.scenario().own_count = Some(2);
    ctx.tick().await;
    assert_eq!(ctx.service.store().list_pr_observations().unwrap().len(), 2);
    ctx.mock.scenario().own_count = None;
    ctx.tick().await;
    let left = ctx.service.store().list_pr_observations().unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].number, 5);
    // A repository nobody asks about any more goes too.
    ctx.want(
        bot,
        Want {
            failed: true,
            repos: GithubRepos::Selected(vec![ctx.s]),
            ..Want::nothing()
        },
    );
    ctx.tick().await;
    assert!(
        ctx.service
            .store()
            .list_pr_observations()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn events_go_to_the_bots_that_want_that_kind_in_that_repo() {
    let ctx = build_ctx().await;
    let (all, only_s, later) = (ctx.bot("Ann"), ctx.bot("Bob"), ctx.bot("Cat"));
    let comments = |repos| Want {
        comment: true,
        repos,
        ..Want::nothing()
    };
    ctx.want(all, comments(GithubRepos::All));
    ctx.want(only_s, comments(GithubRepos::Selected(vec![ctx.s])));
    ctx.want(later, comments(GithubRepos::Selected(vec![ctx.r])));
    // Cat turned it on after the comment was written.
    ctx.service.store().set_github_since_for_test(
        later,
        GithubEventKind::Comment,
        "2999-01-01T00:00:00Z",
    );
    ctx.set_own(vec![own_pr(5, H1, None, "2026-11-28T00:00:00Z")]);
    ctx.mock.scenario().activity.insert(
        5,
        pr_activity(vec![comment("C1", "alice", &at(1), "hi")], vec![], vec![]),
    );
    ctx.tick().await;
    assert_eq!(ctx.queued(all).len(), 1);
    assert!(ctx.queued(only_s).is_empty());
    assert!(ctx.queued(later).is_empty());
    // Both repositories are searched together (one search for up to ten).
    assert_eq!(ctx.mock.own_searches(), 1);
}

#[tokio::test]
async fn review_requests_come_from_the_cached_search_without_another_call() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    let late = ctx.bot("Bob");
    let on = || Want {
        review: true,
        ..Want::nothing()
    };
    ctx.want(bot, on());
    ctx.want(late, on());
    // Bob turned it on after the request.
    ctx.service.store().set_github_since_for_test(
        late,
        GithubEventKind::ReviewRequested,
        "2999-01-01T00:00:00Z",
    );
    // No search yet: nothing to tell, nothing asked.
    ctx.tick().await;
    assert_eq!(ctx.mock.all_requests(), 0);
    ctx.mock.scenario().review_rows = vec![(9, at(1))];
    let response = ctx
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/review-requests?refresh=1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let calls = ctx.mock.all_requests();
    ctx.tick().await;
    ctx.tick().await;
    // The tick asked GitHub for nothing (the own-PR search is not needed for a review request).
    assert_eq!(ctx.mock.all_requests(), calls);
    let queued = ctx.queued(bot);
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].0, GithubEventKind::ReviewRequested);
    assert_eq!(queued[0].1, 9);
    assert!(queued[0].2.starts_with("review:o/r#9:"));
    assert!(ctx.queued(late).is_empty());
    let row = &ctx.service.store().list_github_events(bot).unwrap()[0];
    assert_eq!(row.event.title, "Review me 9");
    assert_eq!(row.event.url, "https://github.com/o/r/pull/9");
    assert_eq!(row.event.head.as_deref(), Some("c".repeat(40).as_str()));
    // The search knows the pull request's author (alice), not who asked: no `By:`.
    assert_eq!(row.event.author, None);
    let text =
        serpiff_core::bot::github_events_prompt("2026-11-28 14:05", std::slice::from_ref(row));
    assert!(text.contains("## Review requested · o/r#9\n"), "{text}");
    assert!(!text.contains("By:") && !text.contains("alice"), "{text}");
}

#[tokio::test]
async fn a_bot_deleted_before_a_tick_is_looked_for_no_more() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    ctx.want(
        bot,
        Want {
            failed: true,
            ..Want::nothing()
        },
    );
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), &at(0))]);
    ctx.tick().await;
    ctx.set_own(vec![own_pr(5, H1, Some("FAILURE"), &at(0))]);
    ctx.service.store().delete_bot(bot).unwrap();
    // The settings are gone with the bot: the tick finds nobody to look for.
    ctx.tick().await;
    assert!(
        ctx.service
            .store()
            .bots_with_github_events()
            .unwrap()
            .is_empty()
    );
    assert!(
        ctx.service
            .store()
            .list_pr_observations()
            .unwrap()
            .is_empty()
    );
}

fn ci_only() -> Want {
    Want {
        failed: true,
        passed: true,
        ..Want::nothing()
    }
}

#[tokio::test]
async fn ci_that_finished_within_a_tick_is_told_only_when_the_repo_was_watched_just_before() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    ctx.want(bot, ci_only());
    // The first tick after turning it on: a pull request first seen with its CI over is not told.
    ctx.set_own(vec![own_pr(5, H1, Some("FAILURE"), &at(0))]);
    ctx.tick().await;
    assert!(ctx.queued(bot).is_empty());
    // A new pull request whose CI finished before the next look, and a push that did: told.
    ctx.set_own(vec![
        own_pr(5, H2, Some("SUCCESS"), &at(0)),
        own_pr(6, H1, Some("FAILURE"), &at(0)),
    ]);
    ctx.tick().await;
    let kinds: Vec<(GithubEventKind, u64)> =
        ctx.queued(bot).into_iter().map(|e| (e.0, e.1)).collect();
    assert_eq!(
        kinds,
        vec![
            (GithubEventKind::CiPassed, 5),
            (GithubEventKind::CiFailed, 6)
        ]
    );
    // Again: the keys keep them from coming twice.
    ctx.tick().await;
    assert_eq!(ctx.queued(bot).len(), 2);
    // A gap in the watching (the app was stopped): a head first seen over is not told.
    ctx.state
        .review_requests
        .github
        .age_searches_for_test(std::time::Duration::from_secs(11 * 60));
    ctx.set_own(vec![
        own_pr(5, H2, Some("SUCCESS"), &at(0)),
        own_pr(6, H1, Some("FAILURE"), &at(0)),
        own_pr(7, H1, Some("FAILURE"), &at(0)),
    ]);
    ctx.tick().await;
    assert_eq!(ctx.queued(bot).len(), 2);
    // Watching again without a gap: the next one is told.
    ctx.set_own(vec![
        own_pr(5, H2, Some("SUCCESS"), &at(0)),
        own_pr(6, H1, Some("FAILURE"), &at(0)),
        own_pr(7, H1, Some("FAILURE"), &at(0)),
        own_pr(8, H1, Some("FAILURE"), &at(0)),
    ]);
    ctx.tick().await;
    assert_eq!(ctx.queued(bot).len(), 3);
    assert_eq!(ctx.queued(bot)[2].1, 8);
}

#[tokio::test]
async fn nothing_is_told_as_fast_ci_after_everything_was_turned_off() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    ctx.want(bot, ci_only());
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), &at(0))]);
    ctx.tick().await;
    // Off, a tick that forgets, then on again: no watching in between.
    ctx.want(bot, Want::nothing());
    ctx.tick().await;
    ctx.want(bot, ci_only());
    ctx.set_own(vec![own_pr(6, H1, Some("FAILURE"), &at(0))]);
    ctx.tick().await;
    assert!(ctx.queued(bot).is_empty());
}

#[tokio::test]
async fn a_comment_that_came_before_comments_were_turned_on_is_found_by_the_first_read_after() {
    let ctx = build_ctx().await;
    let ci = ctx.bot("Ann");
    ctx.want(ci, ci_only());
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), "2026-11-28T00:00:00Z")]);
    ctx.tick().await;
    // Nobody watched comments: none were read, and the time of the last read is still empty.
    assert_eq!(ctx.mock.activity_reads(), 0);
    let rows = ctx.service.store().list_pr_observations().unwrap();
    assert_eq!(rows[0].updated_at, "");
    // The pull request is not updated again, but a comment is there when comments are turned on.
    let reader = ctx.bot("Bob");
    ctx.want(
        reader,
        Want {
            comment: true,
            ..Want::nothing()
        },
    );
    ctx.mock.scenario().activity.insert(
        5,
        pr_activity(vec![comment("C1", "alice", &at(1), "hi")], vec![], vec![]),
    );
    ctx.tick().await;
    assert_eq!(ctx.mock.activity_reads(), 1);
    assert_eq!(ctx.queued(reader).len(), 1);
    ctx.tick().await;
    assert_eq!(ctx.mock.activity_reads(), 1);
}

#[tokio::test]
async fn a_renamed_repository_is_said_in_the_error_of_the_bots_that_look_at_it() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    let other = ctx.bot("Bob");
    ctx.want(bot, ci_only());
    ctx.want(
        other,
        Want {
            failed: true,
            repos: GithubRepos::Selected(vec![ctx.s]),
            ..Want::nothing()
        },
    );
    let mut renamed = own_pr(5, H1, Some("PENDING"), &at(0));
    renamed["repository"]["name"] = json!("renamed");
    ctx.set_own(vec![renamed]);
    ctx.tick().await;
    let status = ctx.status(bot);
    let error = status.error.expect("the mismatch is said");
    assert!(error.contains("o/renamed"), "{error}");
    // The searches worked: the time of the look moves although the mismatch is said.
    assert!(status.checked_at.is_some());
    // Nothing was kept.
    assert!(
        ctx.service
            .store()
            .list_pr_observations()
            .unwrap()
            .is_empty()
    );
}

/// A renamed repository does not make the repositories searched with it unseen: they are
/// cleaned up and watched without a gap, and the bots with a repository in the chunk are told
/// what GitHub answered with.
#[tokio::test]
async fn a_renamed_repository_does_not_make_the_rest_of_its_search_unseen() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    ctx.want(bot, ci_only());
    let mut renamed = own_pr(9, H1, Some("PENDING"), &at(0));
    renamed["repository"]["name"] = json!("renamed");
    ctx.set_own(vec![
        own_pr(5, H1, Some("PENDING"), &at(0)),
        own_pr(6, H1, Some("PENDING"), &at(0)),
    ]);
    ctx.mock.scenario().own.insert("o/s".into(), vec![renamed]);
    ctx.tick().await;
    let error = ctx.status(bot).error.expect("said");
    assert!(
        error.contains("o/renamed") && error.contains("not a registered repository"),
        "{error}"
    );
    assert_eq!(ctx.service.store().list_pr_observations().unwrap().len(), 2);
    // #6 closes: the search was whole for what it could match, so it is forgotten.
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), &at(0))]);
    ctx.tick().await;
    assert_eq!(ctx.service.store().list_pr_observations().unwrap().len(), 1);
    // And a new pull request whose CI finished at once is told: no gap in the watching.
    ctx.set_own(vec![
        own_pr(5, H1, Some("PENDING"), &at(0)),
        own_pr(7, H1, Some("FAILURE"), &at(0)),
    ]);
    ctx.tick().await;
    assert_eq!(ctx.queued(bot).len(), 1);
    assert_eq!(ctx.queued(bot)[0].1, 7);
}

#[tokio::test]
async fn a_renamed_repository_is_said_but_the_time_of_the_look_moves() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    ctx.want(
        bot,
        Want {
            failed: true,
            ..Want::nothing()
        },
    );
    ctx.set_own(vec![own_pr(5, H1, Some("PENDING"), "2026-11-28T00:00:00Z")]);
    ctx.tick().await;
    let first = ctx.status(bot);
    assert!(
        first.error.is_none() && first.checked_at.is_some(),
        "{first:?}"
    );
    // GitHub answers with a row of a repository under its new name.
    let mut renamed = own_pr(6, H1, Some("PENDING"), "2026-11-28T00:00:00Z");
    renamed["repository"] = json!({ "name": "new-name", "owner": { "login": "o" } });
    ctx.set_own(vec![
        own_pr(5, H1, Some("PENDING"), "2026-11-28T00:00:00Z"),
        renamed,
    ]);
    ctx.tick().await;
    let second = ctx.status(bot);
    assert!(
        second
            .error
            .as_deref()
            .is_some_and(|e| e.contains("o/new-name")),
        "{second:?}"
    );
    assert!(
        second.checked_at.is_some() && second.checked_at != first.checked_at,
        "{first:?} {second:?}"
    );
}

#[tokio::test]
async fn a_bot_waiting_only_for_review_requests_is_told_that_the_search_failed() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    let ci = ctx.bot("Bob");
    ctx.want(
        bot,
        Want {
            review: true,
            ..Want::nothing()
        },
    );
    ctx.want(ci, ci_only());
    ctx.tick().await;
    assert!(ctx.status(bot).checked_at.is_some());
    ctx.tick_after_failed_search("no GitHub token").await;
    let status = ctx.status(bot);
    assert_eq!(status.error.as_deref(), Some("no GitHub token"));
    // The time of the last good look stays.
    assert!(status.checked_at.is_some());
    // A bot that does not wait for review requests is not told of it.
    assert!(ctx.status(ci).error.is_none());
    ctx.tick().await;
    assert!(ctx.status(bot).error.is_none());
}

#[tokio::test]
async fn a_failed_search_before_any_good_one_leaves_no_time() {
    let ctx = build_ctx().await;
    let bot = ctx.bot("Ann");
    ctx.want(
        bot,
        Want {
            review: true,
            ..Want::nothing()
        },
    );
    ctx.tick_after_failed_search("no GitHub token").await;
    let status = ctx.status(bot);
    assert_eq!(status.error.as_deref(), Some("no GitHub token"));
    assert!(status.checked_at.is_none());
}
