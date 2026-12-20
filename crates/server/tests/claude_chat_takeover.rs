//! Taking over the Claude chats' processes a pty host kept (docs/design.md §101, layer 2): two
//! hubs, one after the other, over the same host (a task of the test, on a socket, as in
//! `pty_host_socket.rs`), the first one letting go of it without stopping anything, the second
//! one finding the process and making the chat again from the host's log. The `claude` is a
//! fake (a shell script speaking stream-json).

#![cfg(target_os = "macos")]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use serpiff_core::claude_chat::ClientMessage;
use serpiff_core::config::{Config, SuggestionsConfig, TokenSource};
use serpiff_core::session::{CreateSession, SessionKind, SessionService};
use serpiff_core::store::{
    ChatId, ChatResume, ChatResumeKind, ChatResumeState, NewRepo, NewWorker, SessionId, Store,
    WorkerEnd,
};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};
use serpiff_server::ChatResumeControl;
use serpiff_server::claude_chat::{ChatActivity, ClaudeChatHub, Connection};
use serpiff_server::host_link::HostLink;
use serpiff_server::pty_host::daemon::{self, DaemonConfig};
use serpiff_server::pty_host::external::External;
use serpiff_server::pty_host::protocol::{PipeKind, PipeSpec};
use serpiff_server::pty_host::{HostClient, LogSource, PipeConn, PtyHost, ShellSpec};
use tempfile::TempDir;
use tokio::task::JoinHandle;

const TIMEOUT: Duration = Duration::from_secs(20);

/// A fake `claude`: records its pid and every line of its stdin; says `init` at once and then
/// answers by what the line has. `slowans` waits for the file `go` before it answers, `needperm`
/// asks for a permission, `bgwait` starts a background task that ends with `endtasks`, `silent` says
/// nothing, and the answer to a permission waits while the file `hold` is there. A user message's
/// line carries a random uuid, so a pattern has a letter g-z (not only `[0-9a-f-]`).
const FAKE: &str = r##"
D='@D@'
echo $$ > "$D/pid"
echo $$ >> "$D/pids"
sid=fake-session; [ -f "$D/sid" ] && sid=$(cat "$D/sid")
printf '%s\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"fake-model","permissionMode":"default","cwd":"/x"}'
result='{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":0.5,"result":"ok"}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$D/stdin"
  id=$(printf '%s' "$line" | sed 's/.*"request_id":"\([^"]*\)".*/\1/')
  case "$line" in
    *'"subtype":"initialize"'*)
      printf '%s\n' "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\",\"response\":{}}}" ;;
    *'"subtype":"set_'*|*'"subtype":"apply_flag_settings"'*)
      # Not answered while the file `holdctl` is there.
      [ -f "$D/holdctl" ] && continue
      printf '%s\n' "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\"}}" ;;
    *'"behavior"'*)
      while [ -f "$D/hold" ]; do sleep 0.1; done
      printf '%s\n' '{"type":"assistant","message":{"id":"mp","content":[{"type":"text","text":"permission handled"}]}}' "$result" ;;
    *needperm*)
      printf '%s\n' '{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},"description":"List","tool_use_id":"tu-1"}}' ;;
    *slowans*)
      while [ ! -f "$D/go" ]; do sleep 0.1; done
      printf '%s\n' '{"type":"assistant","message":{"id":"ms","content":[{"type":"text","text":"slow answer"}]}}' "$result"
      touch "$D/answered" ;;
    # A turn that fails for a reason only the user can fix, once the file `goauth` is there.
    *gateauth*)
      while [ ! -f "$D/goauth" ]; do sleep 0.1; done
      printf '%s\n' '{"type":"assistant","error":"authentication_failed","is_api_error_message":true,"message":{"model":"<synthetic>","content":[{"type":"text","text":"Not logged in"}]},"parent_tool_use_id":null}' \
        '{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","result":"Not logged in"}'
      touch "$D/authed" ;;
    # A task that runs until the file `endtasks` is there.
    *bgwait*)
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[{"id":"t1"}]}' "$result"
      ( while [ ! -f "$D/endtasks" ]; do sleep 0.1; done
        printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[]}' ) & ;;
    # A task that is not a sub-agent runs until the file `endbash` is there.
    *bgbash*)
      printf '%s\n' '{"type":"system","subtype":"task_started","task_id":"b1","tool_use_id":"tu-b","description":"sleep","task_type":"local_bash"}' "$result"
      ( while [ ! -f "$D/endbash" ]; do sleep 0.1; done
        printf '%s\n' '{"type":"system","subtype":"task_notification","task_id":"b1","status":"completed","summary":"done"}'
        touch "$D/bashended" ) & ;;
    # A request this server does not know, once the file `hook` is there.
    *latehook*)
      ( while [ ! -f "$D/hook" ]; do sleep 0.1; done
        printf '%s\n' '{"type":"control_request","request_id":"hook-1","request":{"subtype":"hook_callback"}}'
        touch "$D/hooked" ) & ;;
    # A change of model and mode `claude` makes by itself, once the file `gapinit` is there.
    *gapinit*)
      ( while [ ! -f "$D/gapinit" ]; do sleep 0.1; done
        printf '%s\n' '{"type":"system","subtype":"init","session_id":"fake-session","model":"fake-model-2","permissionMode":"plan","cwd":"/x"}' ) & ;;
    # Two turns' ends with their totals, once the files `gap1` and `gap2` are there.
    *gapcost*)
      ( while [ ! -f "$D/gap1" ]; do sleep 0.1; done
        printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":1.5,"result":"ok"}'
        while [ ! -f "$D/gap2" ]; do sleep 0.1; done
        printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":2.0,"result":"ok"}' ) & ;;
    # A message that streams in many partial lines, then the whole message, and the turn's end
    # once the file `go` is there.
    *streamy*)
      i=0
      while [ $i -lt 40 ]; do
        printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"}}}'
        i=$((i+1))
      done
      printf '%s\n' '{"type":"assistant","message":{"id":"mst","content":[{"type":"text","text":"streamed"}]}}'
      while [ ! -f "$D/go" ]; do sleep 0.1; done
      printf '%s\n' "$result" ;;
    *usageevt*)
      printf '%s\n' '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1795028400,"rateLimitType":"seven_day","unifiedWindows":{"seven_day":{"utilization":0.02,"resetsAt":1795028400,"status":"allowed"}}}}' ;;
    *silent*) ;;
    *)
      printf '%s\n' '{"type":"assistant","message":{"id":"mq","content":[{"type":"text","text":"quick answer"}]}}' "$result" ;;
  esac
done
# The end of stdin: a process that ignores it goes on while the file `ignoreeof` is there.
if [ -f "$D/ignoreeof" ]; then while :; do sleep 1; done; fi
touch "$D/eof"
"##;

fn config(worktrees: &Path, command: &str) -> Config {
    Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees.to_path_buf(),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees.join("lfs-cache"),
        cargo_target_root: worktrees.join("cargo-target"),
        kotlin_lsp_root: worktrees.join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees.join("swiftpm-scratch"),
        jdtls_data_root: worktrees.join("jdtls"),
        roslyn_artifacts_root: worktrees.join("csharp"),
        clangd_data_root: worktrees.join("cpp"),
        xcode_data_root: worktrees.join("xcode"),
        lsp_orphans_root: worktrees.join("lsp-orphans"),
        setup_logs_root: worktrees.join("setup-logs"),
        storybook_root: worktrees.join("storybook"),
        bot_avatars_root: worktrees.join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: SuggestionsConfig {
            command: command.to_string(),
            ..Default::default()
        },
    }
}

/// A short path: `sun_path` holds 103 bytes.
fn short_dir() -> TempDir {
    tempfile::Builder::new()
        .prefix("ct")
        .tempdir_in("/tmp")
        .unwrap()
}

/// The hosts this test started.
#[derive(Clone, Default)]
struct Hosts {
    started: Arc<AtomicUsize>,
    tasks: Arc<Mutex<Vec<JoinHandle<anyhow::Result<()>>>>>,
}

impl Hosts {
    fn spawn(&self, socket: &Path) {
        self.started.fetch_add(1, Ordering::SeqCst);
        let task = tokio::spawn(daemon::run(DaemonConfig {
            socket: socket.to_path_buf(),
            shell: ShellSpec::new("/bin/sh", &[]),
            idle_timeout: Duration::from_secs(600),
            app_version: "1.0.0".to_string(),
        }));
        self.tasks.lock().unwrap().push(task);
    }
}

/// One server's worth of everything that outlives a server: the host, the database, the
/// worktree, and the fake `claude`.
struct World {
    socket: PathBuf,
    hosts: Hosts,
    service: Arc<SessionService>,
    session: SessionId,
    chat: ChatId,
    worktree: PathBuf,
    scripts: TempDir,
    home: TempDir,
    command: String,
    _keep: Vec<TempDir>,
}

async fn world() -> World {
    let sock_dir = short_dir();
    let socket = daemon::socket_path(sock_dir.path());
    let scripts = TempDir::new().unwrap();
    let path = scripts.path().join("claude");
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\n{}\n",
            FAKE.replace("@D@", &scripts.path().display().to_string())
        ),
    )
    .unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let command = path.display().to_string();

    let (repo_dir, _repo) = init_repo();
    write_file(repo_dir.path(), "a.txt", "hello\n");
    commit_all(repo_dir.path(), "init");
    run(repo_dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(repo_dir.path(), "a.txt", "hello changed\n");
    commit_all(repo_dir.path(), "feature work");
    run(repo_dir.path(), &["checkout", "-q", "main"]);

    let worktrees = TempDir::new().unwrap();
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().unwrap(),
        config(worktrees.path(), &command),
    ));
    let repo_id = service
        .store()
        .insert_repo(&NewRepo {
            path: repo_dir.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .unwrap();
    let session = service
        .create_session(CreateSession {
            repo_id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .unwrap();
    let bots = TempDir::new().unwrap();
    service.set_bots_root(bots.path().canonicalize().unwrap());
    service.set_folder_opener("true".to_string());
    let for_assign = Arc::clone(&service);
    let id = session.id;
    tokio::task::spawn_blocking(move || for_assign.assign_managed_worktree(id))
        .await
        .unwrap()
        .unwrap();
    let session = service.store().get_session(session.id).unwrap().unwrap();
    let chat = service.store().default_claude_chat(session.id).unwrap().id;
    World {
        socket,
        hosts: Hosts::default(),
        service,
        session: session.id,
        chat,
        worktree: session.worktree_path,
        scripts,
        home: TempDir::new().unwrap(),
        command,
        _keep: vec![sock_dir, repo_dir, worktrees, bots],
    }
}

impl World {
    /// A way to the host, as a server's start makes one (the host is started if none listens).
    fn link(&self) -> Arc<HostLink> {
        let socket = self.socket.clone();
        let hosts = self.hosts.clone();
        HostLink::with_external(External::new(
            self.socket.clone(),
            "1.0.0",
            Box::new(move || {
                hosts.spawn(&socket);
                Ok(())
            }),
        ))
    }

    /// A server: a hub over a new connection to the host, which has been listed.
    async fn server(&self) -> (Arc<ClaudeChatHub>, Arc<HostLink>) {
        let link = self.link();
        let hub = Arc::new(
            ClaudeChatHub::with_options(
                Some(self.home.path().to_path_buf()),
                Duration::from_secs(2),
            )
            .with_link(Arc::clone(&link)),
        );
        hub.bind(&self.service);
        link.start().await;
        (hub, link)
    }

    fn recorded(&self, name: &str) -> String {
        std::fs::read_to_string(self.scripts.path().join(name)).unwrap_or_default()
    }

    fn pid(&self) -> u32 {
        self.recorded("pid").trim().parse().expect("the fake's pid")
    }

    fn exists(&self, name: &str) -> bool {
        self.scripts.path().join(name).exists()
    }

    fn touch(&self, name: &str) {
        std::fs::write(self.scripts.path().join(name), "").unwrap();
    }

    fn remove(&self, name: &str) {
        let _ = std::fs::remove_file(self.scripts.path().join(name));
    }

    /// The conversation's transcript, as Claude Code writes it: `(type, uuid, parent, text)`.
    fn write_chain(&self, id: &str, entries: &[(&str, &str, Option<&str>, &str)]) {
        let cwd = self.worktree.canonicalize().unwrap();
        let dir = serpiff_core::claude_chat::transcript::transcript_dir(self.home.path(), &cwd);
        std::fs::create_dir_all(&dir).unwrap();
        let body: String = entries
            .iter()
            .map(|(kind, uuid, parent, text)| {
                let message = if *kind == "user" {
                    json!({"role":"user","content":text})
                } else {
                    json!({"id":format!("m-{uuid}"),"content":[{"type":"text","text":text}]})
                };
                json!({"type":kind,"uuid":uuid,"parentUuid":parent,"cwd":cwd,"message":message})
                    .to_string()
                    + "\n"
            })
            .collect();
        std::fs::write(dir.join(format!("{id}.jsonl")), body).unwrap();
    }

    async fn open(&self, hub: &Arc<ClaudeChatHub>) -> Connection {
        hub.attach(self.session, self.chat, &self.worktree)
            .await
            .unwrap()
    }

    async fn say(&self, hub: &Arc<ClaudeChatHub>, conn: &Connection, message: ClientMessage) {
        hub.handle(self.session, self.chat, conn.id, message, &self.command)
            .await;
    }

    async fn start(&self, hub: &Arc<ClaudeChatHub>, conn: &mut Connection) {
        self.say(
            hub,
            conn,
            ClientMessage::Start {
                model: "opus".into(),
                mode: "default".into(),
                effort: "high".into(),
                resume: None,
            },
        )
        .await;
        read_until(conn, is("init")).await;
    }

    async fn send(&self, hub: &Arc<ClaudeChatHub>, conn: &Connection, text: &str) {
        self.say(
            hub,
            conn,
            ClientMessage::Send {
                text: text.into(),
                attachments: Vec::new(),
            },
        )
        .await;
        let needle = text.to_string();
        wait_for(&format!("the fake to get `{text}`"), || {
            self.recorded("stdin").contains(&needle)
        })
        .await;
    }

    fn activity(&self, hub: &Arc<ClaudeChatHub>) -> Option<ChatActivity> {
        hub.activity(self.session, self.chat)
    }
}

async fn next_event(conn: &mut Connection) -> Value {
    let text = tokio::time::timeout(TIMEOUT, conn.rx.recv())
        .await
        .expect("an event in time")
        .expect("the connection is open");
    serde_json::from_str(&text).unwrap()
}

async fn read_until(conn: &mut Connection, done: impl Fn(&Value) -> bool) -> Vec<Value> {
    let mut seen = Vec::new();
    loop {
        let event = next_event(conn).await;
        let stop = done(&event);
        seen.push(event);
        if stop {
            return seen;
        }
    }
}

fn is(kind: &'static str) -> impl Fn(&Value) -> bool {
    move |e| e["type"] == kind
}

fn kinds(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .map(|e| e["type"].as_str().unwrap_or_default().to_string())
        .collect()
}

/// The texts of the user's messages in `events`, the history's too.
fn user_texts(events: &[Value]) -> Vec<String> {
    let mut texts = Vec::new();
    for event in events {
        match event["type"].as_str() {
            Some("user") => texts.push(event["text"].as_str().unwrap().to_string()),
            Some("history") => {
                for inner in event["events"].as_array().unwrap() {
                    if inner["type"] == "user" {
                        texts.push(inner["text"].as_str().unwrap().to_string());
                    }
                }
            }
            _ => {}
        }
    }
    texts
}

fn assistant_texts(events: &[Value]) -> Vec<String> {
    let mut texts = Vec::new();
    let mut take = |event: &Value| {
        for block in event["content"].as_array().into_iter().flatten() {
            if let Some(text) = block["markdown"].as_str() {
                texts.push(text.to_string());
            }
        }
    };
    for event in events {
        match event["type"].as_str() {
            Some("assistant") => take(event),
            Some("history") => {
                for inner in event["events"].as_array().unwrap() {
                    if inner["type"] == "assistant" {
                        take(inner);
                    }
                }
            }
            _ => {}
        }
    }
    texts
}

fn process_alive(pid: u32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

async fn wait_until_dead(pid: u32) {
    tokio::time::timeout(TIMEOUT, async {
        while process_alive(pid) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("process {pid} is still alive"));
}

async fn wait_for(what: &str, cond: impl Fn() -> bool) {
    tokio::time::timeout(TIMEOUT, async {
        while !cond() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
}

/// Lets the first server go the way an update does: the processes stay in the host.
async fn let_go(hub: Arc<ClaudeChatHub>, link: Arc<HostLink>, conn: Connection) {
    let client = link.started().expect("the link is connected");
    // The host handles what was sent before in order: when it answers, the notes and trims the
    // hub sent are done.
    client.list_pipes().await.unwrap();
    assert!(hub.detach_host(), "the host is a process of its own");
    drop(conn);
    drop(hub);
    drop(link);
    wait_for("the connection to end", || client.is_dead()).await;
}

#[tokio::test]
async fn a_process_in_the_middle_of_an_answer_goes_on_in_the_next_server() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "slowans first").await;
    let pid = w.pid();
    // Claude Code has written what the conversation has so far, the message in flight too.
    let line = w
        .recorded("stdin")
        .lines()
        .find(|l| l.contains("slowans first"))
        .map(str::to_string)
        .unwrap();
    let uuid = serde_json::from_str::<Value>(&line).unwrap()["uuid"]
        .as_str()
        .unwrap()
        .to_string();
    w.write_chain(
        "fake-session",
        &[
            ("user", "u0", None, "earlier question"),
            ("assistant", "a0", Some("u0"), "earlier answer"),
            ("user", &uuid, Some("a0"), "slowans first"),
        ],
    );
    let_go(hub1, link1, c1).await;
    assert!(process_alive(pid), "the process stays in the host");

    let (hub2, _link2) = w.server().await;
    let taken = hub2.take_over(true).await;
    assert_eq!(taken, vec![(w.chat, "fake-session".to_string())]);
    assert_eq!(hub2.taken_over(), taken);
    assert!(hub2.own_pids().contains(&pid), "the same process");
    assert_eq!(w.activity(&hub2), Some(ChatActivity::Busy));
    assert_eq!(hub2.interrupted_chat_count(), 1);

    let mut c2 = w.open(&hub2).await;
    let events = read_until(&mut c2, is("replayed")).await;
    let replayed = events.last().unwrap();
    assert_eq!(replayed["running"], true);
    assert_eq!(replayed["busy"], true);
    assert_eq!(replayed["session_id"], "fake-session");
    assert_eq!(replayed["effort"], "high");
    // The earlier turns come from the transcript, the turn in flight from the host's log,
    // neither of them twice.
    assert_eq!(
        user_texts(&events),
        ["earlier question", "slowans first"],
        "{events:#?}"
    );
    assert_eq!(assistant_texts(&events), ["earlier answer"]);
    assert_eq!(kinds(&events).iter().filter(|k| *k == "init").count(), 1);

    // What it says now reaches the web, in order, once.
    w.touch("go");
    let rest = read_until(&mut c2, is("result")).await;
    assert_eq!(assistant_texts(&rest), ["slow answer"]);
    wait_for("the answer to end", || {
        w.activity(&hub2) != Some(ChatActivity::Busy)
    })
    .await;
    assert_eq!(w.pid(), pid, "the process was not started again");
    assert!(process_alive(pid));
    // And it answers to what is said to it from here on.
    w.send(&hub2, &c2, "after").await;
    let more = read_until(&mut c2, is("result")).await;
    assert_eq!(assistant_texts(&more), ["quick answer"]);
}

#[tokio::test]
async fn a_permission_that_waits_is_asked_again_and_its_answer_reaches_the_process() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "needperm").await;
    read_until(&mut c1, is("permission_request")).await;
    let pid = w.pid();
    let_go(hub1, link1, c1).await;

    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    assert_eq!(w.activity(&hub2), Some(ChatActivity::Permission));
    let mut c2 = w.open(&hub2).await;
    let events = read_until(&mut c2, is("replayed")).await;
    let request = events
        .iter()
        .find(|e| e["type"] == "permission_request")
        .expect("the request is asked again");
    assert_eq!(request["request_id"], "req-1");
    assert_eq!(request["tool_name"], "Bash");
    assert!(
        !kinds(&events).contains(&"permission_answered".to_string()),
        "nobody answered it"
    );

    w.say(
        &hub2,
        &c2,
        ClientMessage::Permission {
            request_id: "req-1".into(),
            allow: true,
            always: false,
            answers: None,
        },
    )
    .await;
    wait_for("the answer to reach the process", || {
        w.recorded("stdin").contains("\"behavior\":\"allow\"")
    })
    .await;
    let after = read_until(&mut c2, is("result")).await;
    assert!(kinds(&after).contains(&"permission_answered".to_string()));
    assert_eq!(assistant_texts(&after), ["permission handled"]);
    assert_eq!(w.pid(), pid);
}

#[tokio::test]
async fn a_permission_answered_before_the_server_went_is_shown_answered() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "needperm").await;
    read_until(&mut c1, is("permission_request")).await;
    // The process holds the rest of the turn back.
    w.touch("hold");
    w.say(
        &hub1,
        &c1,
        ClientMessage::Permission {
            request_id: "req-1".into(),
            allow: false,
            always: false,
            answers: None,
        },
    )
    .await;
    wait_for("the answer to reach the process", || {
        w.recorded("stdin").contains("\"behavior\":\"deny\"")
    })
    .await;
    let_go(hub1, link1, c1).await;

    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    // Nothing waits for an answer: the turn goes on.
    assert_eq!(w.activity(&hub2), Some(ChatActivity::Busy));
    let mut c2 = w.open(&hub2).await;
    let events = read_until(&mut c2, is("replayed")).await;
    let ks = kinds(&events);
    let request = ks.iter().position(|k| k == "permission_request").unwrap();
    let answered = ks.iter().position(|k| k == "permission_answered").unwrap();
    assert!(request < answered, "{ks:?}");
    assert_eq!(events[answered]["answer"], "denied");
    w.remove("hold");
    read_until(&mut c2, is("result")).await;
}

#[tokio::test]
async fn background_tasks_that_run_are_still_counted_and_their_end_is_seen() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "bgwait").await;
    read_until(&mut c1, is("result")).await;
    assert_eq!(w.activity(&hub1), Some(ChatActivity::Busy), "a task runs");
    let_go(hub1, link1, c1).await;

    // The `result` made the host's log start again; the line that counts the tasks stayed.
    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    assert_eq!(w.activity(&hub2), Some(ChatActivity::Busy));
    assert_eq!(hub2.interrupted_chat_count(), 1);
    let mut c2 = w.open(&hub2).await;
    let events = read_until(&mut c2, is("replayed")).await;
    // The answer ended: only the task keeps it busy.
    assert_eq!(events.last().unwrap()["busy"], false);

    w.touch("endtasks");
    wait_for("the tasks to end", || {
        w.activity(&hub2) != Some(ChatActivity::Busy)
    })
    .await;
}

#[tokio::test]
async fn the_log_starts_again_at_a_result_and_keeps_what_it_must() {
    let host = PtyHost::new(ShellSpec::new("/bin/sh", &[]));
    let w = world().await;
    let link = HostLink::with_host(Arc::clone(&host));
    let hub = Arc::new(
        ClaudeChatHub::with_options(Some(w.home.path().to_path_buf()), Duration::from_secs(2))
            .with_link(Arc::clone(&link)),
    );
    hub.bind(&w.service);
    let mut c = w.open(&hub).await;
    w.start(&hub, &mut c).await;
    let snapshot = || host.pipe_snapshots().remove(0);

    // A message that is sent in the middle of a turn stays when the turn's `result` comes: the
    // process may not have written it to its transcript yet.
    w.send(&hub, &c, "slowans one").await;
    w.say(
        &hub,
        &c,
        ClientMessage::Send {
            text: "silent two".into(),
            attachments: Vec::new(),
        },
    )
    .await;
    wait_for("the second message to be logged", || {
        snapshot().log.iter().any(|e| e.line.contains("silent two"))
    })
    .await;
    w.touch("go");
    read_until(&mut c, is("result")).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        snapshot().log.iter().any(|e| e.line.contains("silent two")),
        "kept"
    );
    // The next turn's `result` cuts it.
    w.send(&hub, &c, "quick one").await;
    read_until(&mut c, is("result")).await;
    wait_for("the log to be cut", || snapshot().log.len() == 1).await;
    let log = snapshot().log;
    assert_eq!(log[0].from, LogSource::Stdout);
    assert!(
        log[0].line.contains("\"subtype\":\"init\""),
        "the pinned init"
    );

    // One written after it stays (the numbers are the order the host got the lines in).
    w.remove("go");
    w.send(&hub, &c, "slowans three").await;
    let log = snapshot().log;
    assert_eq!(log.len(), 2, "{log:#?}");
    assert_eq!(log[1].from, LogSource::Server);
    let kept: Value = serde_json::from_str(&log[1].line).unwrap();
    assert_eq!(
        kept["serpiff"], "user",
        "the form the log keeps a message in"
    );
    assert_eq!(kept["text"], "slowans three");
    assert!(log[1].seq > log[0].seq);

    // Turn after turn, it does not grow.
    w.touch("go");
    read_until(&mut c, is("result")).await;
    for n in 0..4 {
        w.send(&hub, &c, &format!("quick {n}")).await;
        read_until(&mut c, is("result")).await;
    }
    wait_for("the log to be cut", || snapshot().log.len() == 1).await;
    drop(c);
}

#[tokio::test]
async fn the_note_has_what_the_output_does_not_and_a_request_id_is_not_used_twice() {
    let host = PtyHost::new(ShellSpec::new("/bin/sh", &[]));
    let w = world().await;
    let link = HostLink::with_host(Arc::clone(&host));
    let hub = Arc::new(
        ClaudeChatHub::with_options(Some(w.home.path().to_path_buf()), Duration::from_secs(2))
            .with_link(Arc::clone(&link)),
    );
    hub.bind(&w.service);
    let mut c = w.open(&hub).await;
    w.start(&hub, &mut c).await;
    let note = || host.pipe_snapshots().remove(0).note;
    wait_for("the first note", || note().is_some()).await;
    let first = note().unwrap();
    assert_eq!(first["chosen_model"], "opus");
    assert_eq!(first["effort"], "high");
    assert_eq!(first["mode"], "default");
    assert_eq!(first["next_request"], 0);

    w.say(
        &hub,
        &c,
        ClientMessage::SetModel {
            model: "sonnet".into(),
        },
    )
    .await;
    wait_for("the model to be noted", || {
        note().is_some_and(|n| n["chosen_model"] == "sonnet" && n["next_request"] == 1)
    })
    .await;
    w.say(
        &hub,
        &c,
        ClientMessage::SetEffort {
            effort: "low".into(),
        },
    )
    .await;
    wait_for("the effort to be noted", || {
        note().is_some_and(|n| n["effort"] == "low" && n["next_request"] == 2)
    })
    .await;
    drop(c);
}

#[tokio::test]
async fn what_the_user_chose_and_the_next_request_id_survive_the_server() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.say(
        &hub1,
        &c1,
        ClientMessage::SetModel {
            model: "sonnet".into(),
        },
    )
    .await;
    read_until(&mut c1, is("model")).await;
    // A turn ends: what the log kept of the request is gone, the note is all there is.
    w.send(&hub1, &c1, "quick").await;
    read_until(&mut c1, is("result")).await;
    w.send(&hub1, &c1, "slowans").await;
    let_go(hub1, link1, c1).await;

    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    let mut c2 = w.open(&hub2).await;
    let events = read_until(&mut c2, is("replayed")).await;
    assert_eq!(events.last().unwrap()["model"], "sonnet", "{events:#?}");
    assert_eq!(hub2.interrupted_chat_count(), 1);
    w.say(
        &hub2,
        &c2,
        ClientMessage::SetMode {
            mode: "plan".into(),
        },
    )
    .await;
    w.touch("go");
    wait_for("the request to reach the process", || {
        w.recorded("stdin").contains("set_permission_mode")
    })
    .await;
    let line = w
        .recorded("stdin")
        .lines()
        .find(|l| l.contains("set_permission_mode"))
        .map(str::to_string)
        .unwrap();
    let request: Value = serde_json::from_str(&line).unwrap();
    // `serpiff-1` was the model's.
    assert_eq!(request["request_id"], "serpiff-2", "{line}");
}

/// A process a test starts in the host by itself, as an earlier server would have.
struct Raw {
    name: &'static str,
    pid: u32,
    /// Whether the next server keeps it.
    kept: bool,
}

#[allow(clippy::too_many_arguments)]
async fn raw(
    client: &Arc<HostClient>,
    w: &World,
    name: &'static str,
    chat: ChatId,
    kind: PipeKind,
    cwd: &Path,
    script: Option<&str>,
    kept: bool,
) -> (Raw, PipeConn) {
    let (program, args) = match script {
        Some(script) => (
            "/bin/sh".to_string(),
            vec!["-c".to_string(), script.to_string()],
        ),
        None => (w.command.clone(), Vec::new()),
    };
    let (started, conn) = client
        .spawn_pipe(PipeSpec {
            chat,
            kind,
            program,
            args,
            cwd: cwd.to_path_buf(),
            env: vec![("PATH".into(), "/usr/bin:/bin".into())],
        })
        .await
        .unwrap();
    (
        Raw {
            name,
            pid: started.pid,
            kept,
        },
        conn,
    )
}

/// Processes of every kind a server finds in a host: one is to be kept, the others not.
async fn zoo(w: &World) -> Vec<Raw> {
    let store = w.service.store();
    let kept_chat = w.chat;
    let other_session = store.add_claude_chat(w.session).unwrap();
    let wrong_dir = store.add_claude_chat(w.session).unwrap();
    let ended = store.add_claude_chat(w.session).unwrap();
    let lossy = store.add_claude_chat(w.session).unwrap();
    let rewind = store.add_claude_chat(w.session).unwrap();
    let unattended = store.add_claude_chat(w.session).unwrap();
    for chat in [kept_chat, wrong_dir, ended, lossy, rewind, unattended] {
        store
            .set_claude_chat_session_id(chat, Some("fake-session"))
            .unwrap();
    }
    store
        .set_claude_chat_session_id(other_session, Some("another-session"))
        .unwrap();
    let elsewhere = TempDir::new().unwrap();
    let cwd = w.worktree.clone();

    let link = w.link();
    let client = link.client().await;
    let mut conns = Vec::new();
    let mut found = Vec::new();
    for (name, chat, kind, dir, script, kept) in [
        ("kept", kept_chat, PipeKind::Chat, &cwd, None, true),
        ("rewind", rewind, PipeKind::Rewind, &cwd, None, false),
        (
            "unattended",
            unattended,
            PipeKind::Unattended,
            &cwd,
            None,
            false,
        ),
        (
            "not in the database",
            ChatId(9999),
            PipeKind::Chat,
            &cwd,
            None,
            false,
        ),
        (
            "another conversation",
            other_session,
            PipeKind::Chat,
            &cwd,
            None,
            false,
        ),
        (
            "another directory",
            wrong_dir,
            PipeKind::Chat,
            &elsewhere.path().to_path_buf(),
            None,
            false,
        ),
        (
            "log over its size",
            lossy,
            PipeKind::Chat,
            &cwd,
            Some("head -c 9000000 /dev/zero | tr '\\0' a; echo; sleep 300"),
            false,
        ),
        (
            "ended",
            ended,
            PipeKind::Chat,
            &cwd,
            Some("sleep 0.5"),
            false,
        ),
    ] {
        let (one, conn) = raw(&client, w, name, chat, kind, dir, script, kept).await;
        found.push(one);
        conns.push(conn);
    }
    // The ended one has no one to tell it ended; the lossy one has been read.
    let ended_pid = found.iter().find(|r| r.name == "ended").unwrap().pid;
    let conn_of_ended = conns.pop().unwrap();
    drop(conn_of_ended);
    wait_until_dead(ended_pid).await;
    let listed = tokio::time::timeout(TIMEOUT, async {
        loop {
            let pipes = client.list_pipes().await.unwrap();
            if pipes.iter().any(|p| p.exited) && pipes.iter().any(|p| p.truncated) {
                return pipes;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the host's list");
    assert_eq!(listed.len(), 8, "{listed:#?}");
    // The first server goes without a word.
    drop(conns);
    drop(link);
    wait_for("the connection to end", || client.is_dead()).await;
    found
}

#[tokio::test]
async fn what_cannot_be_taken_over_is_stopped() {
    let w = world().await;
    let zoo = zoo(&w).await;
    let (hub, link) = w.server().await;
    let taken = hub.take_over(true).await;
    assert_eq!(taken, vec![(w.chat, "fake-session".to_string())]);
    for one in &zoo {
        if one.kept {
            assert!(process_alive(one.pid), "{} stays", one.name);
            assert!(hub.own_pids().contains(&one.pid));
        } else {
            wait_until_dead(one.pid).await;
        }
    }
    // The host holds nothing it has no one for.
    let client = link.client().await;
    let held = client.list_pipes().await.unwrap();
    assert_eq!(held.len(), 1, "{held:#?}");
    assert_eq!(held[0].pid, zoo.iter().find(|r| r.kept).unwrap().pid);
}

#[tokio::test]
async fn nothing_is_taken_over_without_the_consent() {
    let w = world().await;
    let zoo = zoo(&w).await;
    let (hub, link) = w.server().await;
    assert!(hub.take_over(false).await.is_empty());
    for one in &zoo {
        wait_until_dead(one.pid).await;
    }
    assert!(hub.own_pids().is_empty());
    let client = link.client().await;
    assert!(client.list_pipes().await.unwrap().is_empty());
}

#[tokio::test]
async fn a_process_the_server_has_no_use_for_after_the_connection_was_lost_is_stopped() {
    let w = world().await;
    let (hub, link) = w.server().await;
    let client = link.client().await;
    let (stray, _conn) = raw(
        &client,
        &w,
        "stray",
        ChatId(4242),
        PipeKind::Chat,
        &w.worktree,
        None,
        false,
    )
    .await;
    // The connection is lost (the host is told to forget the server).
    client.close();
    // The next operation connects again; the host is listed and none of it is the server's.
    let again = link.client().await;
    assert!(!Arc::ptr_eq(&client, &again));
    wait_until_dead(stray.pid).await;
    assert!(again.list_pipes().await.unwrap().is_empty());
    // What was listed the first time is for `take_over` only.
    assert!(hub.take_over(true).await.is_empty());
}

/// How many reports of an interrupted worker `bot` has.
fn lost_reports(w: &World, bot: &serpiff_core::store::BotRecord) -> usize {
    w.service
        .store()
        .list_worker_reports(bot.id)
        .unwrap()
        .iter()
        .filter(|r| r.end == Some(WorkerEnd::Interrupted))
        .count()
}

fn mark(chat: ChatId, session: &str) -> ChatResume {
    ChatResume {
        chat_id: chat,
        claude_session_id: session.to_string(),
        model: "opus".into(),
        mode: "default".into(),
        prompt: "go on".into(),
        kind: ChatResumeKind::Update,
        state: ChatResumeState::Answering,
        effort: "high".into(),
    }
}

#[tokio::test]
async fn a_chat_that_was_taken_over_is_not_resumed_and_one_that_was_not_is() {
    let w = world().await;
    // A second chat the first server has no process for, with a conversation to go on from.
    let other = w.service.store().add_claude_chat(w.session).unwrap();
    w.service
        .store()
        .set_claude_chat_session_id(other, Some("other-session"))
        .unwrap();
    w.write_chain(
        "other-session",
        &[
            ("user", "o0", None, "an older question"),
            ("assistant", "o1", Some("o0"), "an older answer"),
        ],
    );

    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "slowans first").await;
    let pid = w.pid();
    // Two bots' workers: one in the chat that goes on, one in a chat that is gone for good.
    let lost_chat = w.service.store().add_claude_chat(w.session).unwrap();
    let kept_bot = w.service.create_bot("Kay", "Keeps notes.").unwrap().bot;
    let lost_bot = w.service.create_bot("Lou", "Keeps notes.").unwrap().bot;
    for (bot, chat) in [(&kept_bot, w.chat), (&lost_bot, lost_chat)] {
        w.service
            .store()
            .arm_worker(&NewWorker {
                bot_id: bot.id,
                chat_id: chat,
                session_id: w.session,
                name: "w".into(),
                repo: "o/r".into(),
                branch: "b".into(),
                path: "/w".into(),
                ask: "x".into(),
            })
            .unwrap();
    }
    // The process the second chat gets says its own conversation.
    std::fs::write(w.scripts.path().join("sid"), "other-session").unwrap();
    // The update marked both chats (the way the app does before it restarts).
    w.service
        .store()
        .put_chat_resumes(&[mark(w.chat, "fake-session"), mark(other, "other-session")])
        .unwrap();
    let_go(hub1, link1, c1).await;

    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    let control = ChatResumeControl::new().with_retry_delay(Duration::from_millis(50));
    control.bind(Arc::clone(&w.service), Arc::clone(&hub2));
    let handles = control.resume_marked(true).await;
    // Only the chat that was not taken over is resumed; both marks were taken.
    assert_eq!(handles.len(), 1);
    for handle in handles {
        assert!(handle.await.unwrap(), "it was resumed");
    }
    assert!(
        w.service
            .store()
            .list_quit_chat_resumes()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        w.service
            .store()
            .take_update_chat_resumes(600)
            .unwrap()
            .len(),
        0
    );
    // The workers of the chats that do not go on are reported; the one of the chat taken over
    // is not over.
    assert_eq!(lost_reports(&w, &lost_bot), 1);
    assert_eq!(lost_reports(&w, &kept_bot), 0);
    assert!(process_alive(pid), "the one taken over was left alone");
    assert!(hub2.own_pids().contains(&pid));
    // The one that was resumed is a process of its own.
    assert_eq!(hub2.own_pids().len(), 2);
    w.touch("go");
}

#[tokio::test]
async fn a_worker_that_waited_for_its_parent_waits_again_after_the_takeover() {
    let w = world().await;
    let bot = w.service.create_bot("Ann", "Keeps notes.").unwrap().bot;
    w.service
        .store()
        .set_session_develop(w.session, true)
        .unwrap();
    let (hub1, link1) = w.server().await;
    // Longer than the test: the first server does not end the worker.
    hub1.set_worker_grace(Duration::from_secs(600));
    // A bot asks the chat to work, the way the REST start does.
    let (router, ..) = serpiff_server::app_with_claude_chat(
        Arc::clone(&w.service),
        Some("tok".to_string()),
        Arc::clone(&hub1),
    );
    let response = tower::ServiceExt::oneshot(
        router,
        axum::http::Request::builder()
            .method("POST")
            .uri(format!("/api/sessions/{}/claude/start", w.session.0))
            .header("x-serpiff-token", "tok")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({"text": "Work\nbgwait", "bot_id": bot.id.0}).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    wait_for("the fake to get it", || {
        w.recorded("stdin").contains("bgwait")
    })
    .await;
    w.touch("endtasks");
    wait_for("the task to end", || {
        w.activity(&hub1) != Some(ChatActivity::Busy)
    })
    .await;
    assert!(
        w.service
            .store()
            .list_worker_reports(bot.id)
            .unwrap()
            .is_empty()
    );
    let c1 = w.open(&hub1).await;
    let_go(hub1, link1, c1).await;

    let (hub2, _link2) = w.server().await;
    hub2.set_worker_grace(Duration::from_millis(500));
    let started = std::time::Instant::now();
    assert_eq!(hub2.take_over(true).await.len(), 1);
    assert!(
        w.service
            .store()
            .list_worker_reports(bot.id)
            .unwrap()
            .is_empty()
    );
    wait_for("the worker to finish", || {
        !w.service
            .store()
            .list_worker_reports(bot.id)
            .unwrap()
            .is_empty()
    })
    .await;
    assert!(
        started.elapsed() >= Duration::from_millis(400),
        "the wait started over"
    );
    assert_eq!(
        w.service.store().list_worker_reports(bot.id).unwrap()[0].end,
        Some(WorkerEnd::Finished)
    );
}

#[tokio::test]
async fn a_message_with_an_attachment_is_logged_without_its_contents() {
    let host = PtyHost::new(ShellSpec::new("/bin/sh", &[]));
    let w = world().await;
    let link = HostLink::with_host(Arc::clone(&host));
    let hub = Arc::new(
        ClaudeChatHub::with_options(Some(w.home.path().to_path_buf()), Duration::from_secs(2))
            .with_link(Arc::clone(&link)),
    );
    hub.bind(&w.service);
    let mut c = w.open(&hub).await;
    w.start(&hub, &mut c).await;
    // A hold keeps the turn open, so that the log has the message.
    use base64::Engine;
    let big = base64::engine::general_purpose::STANDARD.encode(vec![7u8; 600_000]);
    w.say(
        &hub,
        &c,
        ClientMessage::Send {
            text: "slowans look".into(),
            attachments: vec![
                serde_json::from_value(json!({
                    "name": "x.pdf", "media_type": "application/pdf", "data": big
                }))
                .unwrap(),
            ],
        },
    )
    .await;
    wait_for("the fake to get it", || {
        w.recorded("stdin").contains("slowans look")
    })
    .await;
    // The process got the whole line; the log has no more than a few hundred bytes of it.
    assert!(w.recorded("stdin").len() > 600_000);
    let log = host.pipe_snapshots().remove(0).log;
    let message = log
        .iter()
        .find(|e| e.from == LogSource::Server)
        .expect("the message is logged");
    assert!(message.line.len() < 2_000, "{} bytes", message.line.len());
    let kept: Value = serde_json::from_str(&message.line).unwrap();
    assert_eq!(kept["attachments"][0]["name"], "x.pdf");
    assert_eq!(kept["attachments"][0]["kind"], "pdf");
    w.touch("go");
    drop(c);
}

#[tokio::test]
async fn a_start_that_is_dropped_before_its_process_is_run_leaves_nothing_in_the_host() {
    let host = PtyHost::new(ShellSpec::new("/bin/sh", &[]));
    let w = world().await;
    let link = HostLink::with_host(Arc::clone(&host));
    let hub = Arc::new(
        ClaudeChatHub::with_options(Some(w.home.path().to_path_buf()), Duration::from_secs(2))
            .with_link(Arc::clone(&link)),
    );
    hub.bind(&w.service);
    let c = w.open(&hub).await;
    let reached = Arc::new(tokio::sync::Notify::new());
    let go = Arc::new(tokio::sync::Notify::new());
    hub.set_spawn_gate(Arc::clone(&reached), Arc::clone(&go));
    let task = tokio::spawn({
        let hub = Arc::clone(&hub);
        let (session, chat, id, command) = (w.session, w.chat, c.id, w.command.clone());
        async move {
            hub.handle(
                session,
                chat,
                id,
                ClientMessage::Start {
                    model: "opus".into(),
                    mode: "default".into(),
                    effort: "high".into(),
                    resume: None,
                },
                &command,
            )
            .await;
        }
    });
    // The host has started it, and the start waits.
    reached.notified().await;
    wait_for("the process", || !host.pipe_snapshots().is_empty()).await;
    let pid = host.pipe_snapshots()[0].pid;
    task.abort();
    // It is killed and its end is read, which is what lets the host drop it.
    wait_until_dead(pid).await;
    wait_for("the host to forget it", || host.pipe_snapshots().is_empty()).await;
    drop(c);
}

#[tokio::test]
async fn the_terminals_and_the_chats_share_the_host_and_both_come_back() {
    use serpiff_server::terminal::{Out, TerminalHub};

    let w = world().await;
    let link1 = w.link();
    let terminal1 = TerminalHub::with_link(Arc::clone(&link1));
    assert!(Arc::ptr_eq(&terminal1.link(), &link1));
    let hub1 = Arc::new(
        ClaudeChatHub::with_options(Some(w.home.path().to_path_buf()), Duration::from_secs(2))
            .with_link(Arc::clone(&link1)),
    );
    hub1.bind(&w.service);
    terminal1.start().await;
    assert!(terminal1.is_external());
    terminal1.layout(w.session).await.unwrap();
    let mut shell1 = terminal1
        .attach(w.session, "s1", &w.worktree)
        .await
        .unwrap();
    terminal1.input(w.session, "s1", shell1.id, b"echo marker42\n".to_vec());
    let mut seen = Vec::new();
    while !String::from_utf8_lossy(&seen).contains("marker42") {
        match tokio::time::timeout(TIMEOUT, shell1.recv()).await.unwrap() {
            Some(Out::Data(bytes)) => seen.extend(bytes),
            Some(Out::Replayed) => {}
            other => panic!("the shell's output, not {other:?}"),
        }
    }
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "slowans first").await;
    let pid = w.pid();
    // An update: both go without a stop.
    let client1 = link1.started().unwrap();
    client1.list_pipes().await.unwrap();
    assert!(hub1.detach_host());
    assert!(terminal1.detach_host());
    drop((shell1, c1, terminal1, hub1, link1));
    wait_for("the connection to end", || client1.is_dead()).await;

    let link2 = w.link();
    let terminal2 = TerminalHub::with_link(Arc::clone(&link2));
    let checked = Arc::new(AtomicUsize::new(0));
    {
        let checked = Arc::clone(&checked);
        terminal2.set_reconciler(move |_, _| {
            checked.fetch_add(1, Ordering::SeqCst);
            async { true }
        });
    }
    let hub2 = Arc::new(
        ClaudeChatHub::with_options(Some(w.home.path().to_path_buf()), Duration::from_secs(2))
            .with_link(Arc::clone(&link2)),
    );
    hub2.bind(&w.service);
    // One connection: the terminals' check runs in it, and the chats' processes are listed.
    terminal2.start().await;
    assert_eq!(checked.load(Ordering::SeqCst), 1);
    assert_eq!(hub2.take_over(true).await.len(), 1);
    assert!(hub2.own_pids().contains(&pid));
    let mut shell2 = terminal2
        .attach(w.session, "s1", &w.worktree)
        .await
        .unwrap();
    let mut seen = Vec::new();
    while !String::from_utf8_lossy(&seen).contains("marker42") {
        match tokio::time::timeout(TIMEOUT, shell2.recv()).await.unwrap() {
            Some(Out::Data(bytes)) => seen.extend(bytes),
            Some(Out::Replayed) => {}
            other => panic!("the shell's output, not {other:?}"),
        }
    }
    w.touch("go");
}

#[tokio::test]
async fn a_chat_that_was_made_before_the_take_over_is_not_given_the_process() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "slowans first").await;
    let pid = w.pid();
    let_go(hub1, link1, c1).await;

    let (hub2, _link2) = w.server().await;
    // Something attached first: the chat was made from the whole transcript.
    let _c2 = w.open(&hub2).await;
    assert!(hub2.take_over(true).await.is_empty());
    wait_until_dead(pid).await;
    assert!(hub2.taken_over().is_empty());
    assert!(hub2.own_pids().is_empty());
}

#[tokio::test]
async fn a_worker_whose_last_task_ended_while_no_server_was_there_still_finishes() {
    let w = world().await;
    let bot = w.service.create_bot("Ann", "Keeps notes.").unwrap().bot;
    w.service
        .store()
        .set_session_develop(w.session, true)
        .unwrap();
    let (hub1, link1) = w.server().await;
    hub1.set_worker_grace(Duration::from_secs(600));
    let (router, ..) = serpiff_server::app_with_claude_chat(
        Arc::clone(&w.service),
        Some("tok".to_string()),
        Arc::clone(&hub1),
    );
    let response = tower::ServiceExt::oneshot(
        router,
        axum::http::Request::builder()
            .method("POST")
            .uri(format!("/api/sessions/{}/claude/start", w.session.0))
            .header("x-serpiff-token", "tok")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({"text": "Work\nbgwait", "bot_id": bot.id.0}).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    wait_for("the fake to get it", || {
        w.recorded("stdin").contains("bgwait")
    })
    .await;
    // Not the end of the task yet: it is a task that runs when the server goes.
    wait_for("the task to be counted", || {
        w.activity(&hub1) == Some(ChatActivity::Busy)
    })
    .await;
    let c1 = w.open(&hub1).await;
    let_go(hub1, link1, c1).await;
    // The last task ends while no server is there: no `result` follows, and the note says no
    // wait is on.
    w.touch("endtasks");
    let (hub2, _link2) = w.server().await;
    hub2.set_worker_grace(Duration::from_millis(500));
    assert_eq!(hub2.take_over(true).await.len(), 1);
    wait_for("the worker to finish", || {
        !w.service
            .store()
            .list_worker_reports(bot.id)
            .unwrap()
            .is_empty()
    })
    .await;
    assert_eq!(
        w.service.store().list_worker_reports(bot.id).unwrap()[0].end,
        Some(WorkerEnd::Finished)
    );
}

#[tokio::test]
async fn a_task_that_is_not_a_sub_agent_does_not_become_one_after_the_log_was_cut() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    // `task_started` of a task of the shell, then the turn's `result`, which cuts the log.
    w.send(&hub1, &c1, "bgbash").await;
    read_until(&mut c1, is("result")).await;
    let_go(hub1, link1, c1).await;

    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    let mut c2 = w.open(&hub2).await;
    let mut events = read_until(&mut c2, is("replayed")).await;
    w.touch("endbash");
    wait_for("the task's end to be said", || {
        w.scripts.path().join("bashended").exists()
    })
    .await;
    w.send(&hub2, &c2, "quick").await;
    events.extend(read_until(&mut c2, is("result")).await);
    assert!(
        !kinds(&events).contains(&"task".to_string()),
        "no card of a sub-agent that is not there: {events:#?}"
    );
}

#[tokio::test]
async fn a_request_that_came_while_no_server_was_there_is_answered() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "latehook").await;
    let_go(hub1, link1, c1).await;
    w.touch("hook");
    wait_for("the request to be said", || {
        w.scripts.path().join("hooked").exists()
    })
    .await;

    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    wait_for("the answer to reach the process", || {
        let stdin = w.recorded("stdin");
        stdin.contains("\"request_id\":\"hook-1\"") && stdin.contains("unsupported")
    })
    .await;
    // Once: what is said after is read by the process after anything written before.
    let c2 = w.open(&hub2).await;
    w.send(&hub2, &c2, "tail").await;
    assert_eq!(w.recorded("stdin").matches("hook-1").count(), 1);
}

#[tokio::test]
async fn the_usage_a_log_says_is_not_taken_as_new() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "usageevt").await;
    wait_for("the usage to be taken", || {
        !hub1.usage().ordered().0.is_empty()
    })
    .await;
    let_go(hub1, link1, c1).await;

    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    assert!(hub2.usage().ordered().0.is_empty());
}

fn arm(w: &World, bot: &serpiff_core::store::BotRecord) {
    w.service
        .store()
        .arm_worker(&NewWorker {
            bot_id: bot.id,
            chat_id: w.chat,
            session_id: w.session,
            name: "w".into(),
            repo: "o/r".into(),
            branch: "b".into(),
            path: "/w".into(),
            ask: "x".into(),
        })
        .unwrap();
}

#[tokio::test]
async fn a_worker_whose_turn_ended_while_no_server_was_there_ends_at_once_with_its_report() {
    let w = world().await;
    let bot = w.service.create_bot("Ann", "Keeps notes.").unwrap().bot;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    arm(&w, &bot);
    w.send(&hub1, &c1, "slowans").await;
    let_go(hub1, link1, c1).await;
    w.touch("go");
    wait_for("the turn to end", || {
        w.scripts.path().join("answered").exists()
    })
    .await;

    let (hub2, _link2) = w.server().await;
    // Not the 60 seconds of a wait.
    hub2.set_worker_grace(Duration::from_secs(600));
    assert_eq!(hub2.take_over(true).await.len(), 1);
    let reports = w.service.store().list_worker_reports(bot.id).unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0].end, Some(WorkerEnd::Finished));
    assert_eq!(reports[0].last_message, "ok");
}

#[tokio::test]
async fn a_worker_whose_turn_failed_for_the_account_while_no_server_was_there_ends_and_its_process_stops()
 {
    let w = world().await;
    let bot = w.service.create_bot("Ann", "Keeps notes.").unwrap().bot;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    arm(&w, &bot);
    w.send(&hub1, &c1, "gateauth").await;
    let pid = w.pid();
    let_go(hub1, link1, c1).await;
    w.touch("goauth");
    wait_for("the turn to end", || {
        w.scripts.path().join("authed").exists()
    })
    .await;

    let (hub2, _link2) = w.server().await;
    hub2.set_worker_grace(Duration::from_secs(600));
    assert_eq!(hub2.take_over(true).await.len(), 1);
    let reports = w.service.store().list_worker_reports(bot.id).unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0].end, Some(WorkerEnd::Exited));
    assert_eq!(reports[0].reason.as_deref(), Some("account_error"));
    wait_until_dead(pid).await;
}

#[tokio::test]
async fn an_old_result_in_the_log_with_a_new_message_after_it_does_not_end_the_worker() {
    let w = world().await;
    let bot = w.service.create_bot("Ann", "Keeps notes.").unwrap().bot;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    // A request nobody answered keeps the log from being cut at the `result`.
    w.touch("holdctl");
    w.say(
        &hub1,
        &c1,
        ClientMessage::SetModel {
            model: "sonnet".into(),
        },
    )
    .await;
    wait_for("the request to reach the process", || {
        w.recorded("stdin").contains("set_model")
    })
    .await;
    w.send(&hub1, &c1, "quick").await;
    read_until(&mut c1, is("result")).await;
    arm(&w, &bot);
    w.send(&hub1, &c1, "slowans").await;
    let_go(hub1, link1, c1).await;

    let (hub2, _link2) = w.server().await;
    hub2.set_worker_grace(Duration::from_secs(600));
    assert_eq!(hub2.take_over(true).await.len(), 1);
    assert!(
        w.service
            .store()
            .list_worker_reports(bot.id)
            .unwrap()
            .is_empty()
    );
    assert_eq!(w.activity(&hub2), Some(ChatActivity::Busy));
    // The turn in flight ends it.
    w.touch("go");
    wait_for("the worker to finish", || {
        !w.service
            .store()
            .list_worker_reports(bot.id)
            .unwrap()
            .is_empty()
    })
    .await;
    assert_eq!(
        w.service.store().list_worker_reports(bot.id).unwrap()[0].end,
        Some(WorkerEnd::Finished)
    );
}

#[tokio::test]
async fn what_is_not_taken_over_in_time_is_stopped_and_resumed_by_its_mark() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "slowans").await;
    let pid = w.pid();
    w.write_chain(
        "fake-session",
        &[
            ("user", "u0", None, "earlier question"),
            ("assistant", "a0", Some("u0"), "earlier answer"),
        ],
    );
    w.service
        .store()
        .put_chat_resumes(&[mark(w.chat, "fake-session")])
        .unwrap();
    let_go(hub1, link1, c1).await;

    let (hub2, _link2) = w.server().await;
    hub2.set_take_over_limit(Duration::ZERO);
    assert!(hub2.take_over(true).await.is_empty());
    wait_until_dead(pid).await;
    assert!(hub2.own_pids().is_empty());
    let control = ChatResumeControl::new().with_retry_delay(Duration::from_millis(50));
    control.bind(Arc::clone(&w.service), Arc::clone(&hub2));
    let handles = control.resume_marked(true).await;
    assert_eq!(handles.len(), 1, "the mark is resumed");
    for handle in handles {
        assert!(handle.await.unwrap());
    }
    assert_eq!(hub2.own_pids().len(), 1);
}

#[tokio::test]
async fn of_two_processes_of_one_chat_the_newer_is_taken_over() {
    let w = world().await;
    w.service
        .store()
        .set_claude_chat_session_id(w.chat, Some("fake-session"))
        .unwrap();
    let link = w.link();
    let client = link.client().await;
    let (older, mut _c1) = raw(
        &client,
        &w,
        "older",
        w.chat,
        PipeKind::Chat,
        &w.worktree,
        None,
        false,
    )
    .await;
    let (newer, mut _c2) = raw(
        &client,
        &w,
        "newer",
        w.chat,
        PipeKind::Chat,
        &w.worktree,
        None,
        true,
    )
    .await;
    // Both said `init`.
    for conn in [&mut _c1, &mut _c2] {
        let first = tokio::time::timeout(TIMEOUT, conn.recv()).await.unwrap();
        assert!(matches!(
            first,
            Some(serpiff_server::pty_host::PipeOut::Stdout { .. })
        ));
    }
    drop((_c1, _c2));
    drop(link);
    wait_for("the connection to end", || client.is_dead()).await;

    let (hub, _link) = w.server().await;
    let taken = hub.take_over(true).await;
    assert_eq!(taken, vec![(w.chat, "fake-session".to_string())]);
    wait_until_dead(older.pid).await;
    assert!(process_alive(newer.pid));
    assert!(hub.own_pids().contains(&newer.pid));
}

/// The first server of a world ends the way the app's does (docs/design.md §101 「いつ残し、いつ
/// 止めるか」): `end(keep)`, then, as `serve_with` does after it, the host is told to end.
async fn end_server(hub: &Arc<ClaudeChatHub>, link: &Arc<HostLink>, keep: bool) -> Duration {
    let client = link.started().expect("the link is connected");
    let began = std::time::Instant::now();
    hub.end(keep).await;
    let took = began.elapsed();
    if !keep {
        client.notify(serpiff_server::pty_host::protocol::RequestBody::Shutdown);
        tokio::time::timeout(TIMEOUT, client.closed())
            .await
            .expect("the host ends");
    }
    took
}

#[tokio::test]
async fn an_update_keeps_the_chats_processes_but_not_a_scheduled_run() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "slowans keep").await;
    let kept = w.pid();
    // A scheduled run in another chat of the session.
    let other = w.service.store().add_claude_chat(w.session).unwrap();
    let run = serpiff_server::claude_chat::UnattendedRun::schedule(
        1,
        "2026-11-28 09:00".into(),
        true,
        "silent run".into(),
    );
    let run = hub1
        .begin_unattended(w.session, other, &w.worktree, &w.command, run)
        .await
        .map_err(|_| "refused")
        .unwrap();
    wait_for("the run's process", || {
        w.recorded("pids").lines().count() == 2
    })
    .await;
    let run_pid: u32 = w.recorded("pids").lines().nth(1).unwrap().parse().unwrap();
    assert_ne!(run_pid, kept);

    let took = end_server(&hub1, &link1, true).await;
    assert!(took < Duration::from_secs(2), "{took:?}");
    drop((run, c1, hub1, link1));
    wait_until_dead(run_pid).await;
    assert!(process_alive(kept), "the chat's process stays in the host");

    // The next server takes over the one that was kept, and only it.
    let (hub2, _link2) = w.server().await;
    let taken = hub2.take_over(true).await;
    assert_eq!(taken, vec![(w.chat, "fake-session".to_string())]);
    assert!(hub2.own_pids().contains(&kept));
    assert_eq!(w.activity(&hub2), Some(ChatActivity::Busy));
}

#[tokio::test]
async fn a_quit_stops_the_processes_within_the_grace_before_the_host_ends() {
    let w = world().await;
    let (hub, link) = w.server().await;
    let mut c = w.open(&hub).await;
    w.start(&hub, &mut c).await;
    let pid = w.pid();
    let took = end_server(&hub, &link, false).await;
    assert!(!process_alive(pid));
    // It ended by the end of its stdin, not by a kill.
    assert!(w.exists("eof"), "the process saw EOF");
    assert!(took < Duration::from_millis(1500), "{took:?}");
}

#[tokio::test]
async fn a_quit_kills_a_process_that_ignores_the_end_of_stdin_after_the_grace() {
    let w = world().await;
    w.touch("ignoreeof");
    let (hub, link) = w.server().await;
    let mut c = w.open(&hub).await;
    w.start(&hub, &mut c).await;
    let pid = w.pid();
    let took = end_server(&hub, &link, false).await;
    assert!(!process_alive(pid));
    assert!(!w.exists("eof"));
    // The hub's grace in these tests is 2 s.
    assert!(took >= Duration::from_millis(1800), "{took:?}");
    assert!(took < Duration::from_secs(4), "{took:?}");
    wait_for("the host's task to end", || {
        w.hosts
            .tasks
            .lock()
            .unwrap()
            .iter()
            .all(|t| t.is_finished())
    })
    .await;
}

#[tokio::test]
async fn an_update_stops_everything_when_the_processes_are_in_this_process() {
    let host = PtyHost::new(ShellSpec::new("/bin/sh", &[]));
    let w = world().await;
    let link = HostLink::with_host(Arc::clone(&host));
    let hub = Arc::new(
        ClaudeChatHub::with_options(Some(w.home.path().to_path_buf()), Duration::from_secs(2))
            .with_link(Arc::clone(&link)),
    );
    hub.bind(&w.service);
    let mut c = w.open(&hub).await;
    w.start(&hub, &mut c).await;
    let pid = w.pid();
    hub.end(true).await;
    assert!(!process_alive(pid));
}

#[tokio::test]
async fn a_kept_process_does_not_get_the_end_of_its_stdin_when_the_hub_is_dropped() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "slowans keep").await;
    let pid = w.pid();
    let client = link1.started().unwrap();
    hub1.end(true).await;
    // The chat was working when the server went and is kept: marked for the next start too.
    let marks = w.service.store().take_update_chat_resumes(600).unwrap();
    assert_eq!(marks.len(), 1, "{marks:?}");
    // What holds the chat (the readers, the stdin queue's task) lets go of it afterwards.
    drop((c1, hub1, link1));
    wait_for("the connection to end", || client.is_dead()).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(process_alive(pid));
    assert!(
        !w.exists("eof"),
        "the kept process was not told its stdin ended"
    );
    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
}

#[tokio::test]
async fn the_server_ends_the_chats_before_it_tells_the_host_to_end() {
    let w = world().await;
    let (hub, link) = w.server().await;
    let terminal = serpiff_server::terminal::TerminalHub::with_link(Arc::clone(&link));
    let mut c = w.open(&hub).await;
    w.start(&hub, &mut c).await;
    let pid = w.pid();
    serpiff_server::end_processes(
        &hub,
        &terminal,
        false,
        true,
        Some(std::time::Instant::now()),
    )
    .await;
    // It ended by the end of its stdin: the host's Shutdown (which kills at once) came after.
    assert!(w.exists("eof"));
    assert!(!process_alive(pid));
}

#[tokio::test]
async fn what_claude_changed_while_no_server_was_there_is_not_taken_back_by_the_note() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    // A turn ended, so the note has the mode and the total as of now.
    w.send(&hub1, &c1, "quick").await;
    read_until(&mut c1, is("result")).await;
    w.send(&hub1, &c1, "gapinit").await;
    let_go(hub1, link1, c1).await;
    w.touch("gapinit");
    // The line is in the host's log, after the note.
    tokio::time::sleep(Duration::from_millis(500)).await;

    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    let mut c2 = w.open(&hub2).await;
    let events = read_until(&mut c2, is("replayed")).await;
    let replayed = events.last().unwrap();
    assert_eq!(replayed["permission_mode"], "plan", "{replayed:#?}");
    assert_eq!(replayed["model"], "fake-model-2", "{replayed:#?}");
}

#[tokio::test]
async fn a_turn_that_ended_while_no_server_was_there_does_not_add_its_cost_to_the_next() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    // The total is 0.5 as of the note.
    w.send(&hub1, &c1, "quick").await;
    read_until(&mut c1, is("result")).await;
    w.send(&hub1, &c1, "gapcost").await;
    let_go(hub1, link1, c1).await;
    w.touch("gap1");
    tokio::time::sleep(Duration::from_millis(500)).await;

    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    let mut c2 = w.open(&hub2).await;
    read_until(&mut c2, is("replayed")).await;
    w.touch("gap2");
    let result = read_until(&mut c2, is("result")).await;
    let cost = result.last().unwrap()["cost_usd"].as_f64().unwrap();
    assert!((cost - 0.5).abs() < 1e-9, "{cost}");
}

#[tokio::test]
async fn a_worker_waiting_for_its_parent_ends_when_its_process_cannot_be_taken_over() {
    let w = world().await;
    let bot = w.service.create_bot("Ann", "Keeps notes.").unwrap().bot;
    w.service
        .store()
        .set_session_develop(w.session, true)
        .unwrap();
    let (hub1, link1) = w.server().await;
    hub1.set_worker_grace(Duration::from_secs(600));
    let (router, ..) = serpiff_server::app_with_claude_chat(
        Arc::clone(&w.service),
        Some("tok".to_string()),
        Arc::clone(&hub1),
    );
    let response = tower::ServiceExt::oneshot(
        router,
        axum::http::Request::builder()
            .method("POST")
            .uri(format!("/api/sessions/{}/claude/start", w.session.0))
            .header("x-serpiff-token", "tok")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({"text": "Work\nbgwait", "bot_id": bot.id.0}).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    wait_for("the fake to get it", || {
        w.recorded("stdin").contains("bgwait")
    })
    .await;
    w.touch("endtasks");
    wait_for("the task to end", || {
        w.activity(&hub1) != Some(ChatActivity::Busy)
    })
    .await;
    let pid = w.pid();
    let c1 = w.open(&hub1).await;
    let_go(hub1, link1, c1).await;
    // The conversation of the row is another one now: the process is not taken over.
    w.service
        .store()
        .set_claude_chat_session_id(w.chat, Some("another-session"))
        .unwrap();

    let (hub2, _link2) = w.server().await;
    assert!(hub2.take_over(true).await.is_empty());
    wait_until_dead(pid).await;
    wait_for("the worker to end", || {
        w.service
            .store()
            .list_worker_reports(bot.id)
            .unwrap()
            .first()
            .is_some_and(|r| r.end == Some(WorkerEnd::Finished))
    })
    .await;
}

#[tokio::test]
async fn a_takeover_that_is_cut_off_leaves_the_processes_in_the_host_for_the_next_server() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    let pid = w.pid();
    let_go(hub1, link1, c1).await;

    let (hub2, link2) = w.server().await;
    let cancel = tokio_util::sync::CancellationToken::new();
    cancel.cancel();
    assert!(hub2.take_over_until(true, &cancel).await.is_empty());
    assert!(process_alive(pid), "not forgotten");
    let client = link2.started().unwrap();
    assert_eq!(client.list_pipes().await.unwrap().len(), 1);
    drop((hub2, link2));
    wait_for("the connection to end", || client.is_dead()).await;

    let (hub3, _link3) = w.server().await;
    assert_eq!(hub3.take_over(true).await.len(), 1);
}

#[tokio::test]
async fn the_partial_messages_of_a_turn_leave_the_log_when_the_whole_message_comes() {
    let host = PtyHost::new(ShellSpec::new("/bin/sh", &[]));
    let w = world().await;
    let link = HostLink::with_host(Arc::clone(&host));
    let hub = Arc::new(
        ClaudeChatHub::with_options(Some(w.home.path().to_path_buf()), Duration::from_secs(2))
            .with_link(Arc::clone(&link)),
    );
    hub.bind(&w.service);
    let mut c = w.open(&hub).await;
    w.start(&hub, &mut c).await;
    let snapshot = || host.pipe_snapshots().remove(0);
    w.send(&hub, &c, "streamy").await;
    read_until(&mut c, is("assistant")).await;
    // The turn is still going (no `result`), and what is left of it is the whole message.
    wait_for("the partial lines to go", || {
        snapshot()
            .log
            .iter()
            .all(|e| !e.line.contains("stream_event"))
    })
    .await;
    let log = snapshot().log;
    assert!(
        log.iter().any(|e| e.line.contains("\"streamed\"")),
        "{log:#?}"
    );
    assert!(log.iter().any(|e| e.line.contains("\"subtype\":\"init\"")));
    assert!(log.iter().any(|e| e.from == LogSource::Server), "{log:#?}");
    w.touch("go");
    read_until(&mut c, is("result")).await;
    drop(c);
}

/// Sends `slowans one` and, in the middle of its turn, `silent two`, then lets the turn end:
/// the host's log keeps the `result` and the second message (a cut waits for the next turn).
async fn a_turn_with_a_message_in_the_middle(
    w: &World,
    hub: &Arc<ClaudeChatHub>,
    c: &mut Connection,
) {
    w.send(hub, c, "slowans one").await;
    w.say(
        hub,
        c,
        ClientMessage::Send {
            text: "silent two".into(),
            attachments: Vec::new(),
        },
    )
    .await;
    // The fake is in the turn and reads it after the turn: it is in the host's log meanwhile.
    tokio::time::sleep(Duration::from_millis(300)).await;
    w.touch("go");
    read_until(c, is("result")).await;
}

#[tokio::test]
async fn a_message_sent_in_the_middle_of_a_turn_is_still_kept_after_a_takeover() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    // Both messages are in the log when the next server takes the process over: the second
    // came while the first answered.
    w.send(&hub1, &c1, "slowans one").await;
    w.say(
        &hub1,
        &c1,
        ClientMessage::Send {
            text: "silent two".into(),
            attachments: Vec::new(),
        },
    )
    .await;
    // The fake is in the turn and reads it after the turn: it is in the host's log meanwhile.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let_go(hub1, link1, c1).await;

    let (hub2, link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    let mut c2 = w.open(&hub2).await;
    read_until(&mut c2, is("replayed")).await;
    w.touch("go");
    read_until(&mut c2, is("result")).await;
    let_go(hub2, link2, c2).await;

    // The `result` did not cut the second message from the log.
    let (hub3, _link3) = w.server().await;
    assert_eq!(hub3.take_over(true).await.len(), 1);
    let mut c3 = w.open(&hub3).await;
    let events = read_until(&mut c3, is("replayed")).await;
    assert!(
        user_texts(&events).contains(&"silent two".to_string()),
        "{events:#?}"
    );
}

#[tokio::test]
async fn a_result_the_note_was_made_after_tells_no_cost_when_it_is_played_back() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    a_turn_with_a_message_in_the_middle(&w, &hub1, &mut c1).await;
    let_go(hub1, link1, c1).await;

    let (hub2, _link2) = w.server().await;
    assert_eq!(hub2.take_over(true).await.len(), 1);
    let mut c2 = w.open(&hub2).await;
    let events = read_until(&mut c2, is("replayed")).await;
    let result = events
        .iter()
        .find(|e| e["type"] == "result")
        .unwrap_or_else(|| panic!("the result is in the log: {events:#?}"));
    assert!(result["cost_usd"].is_null(), "{result:#?}");
}

#[tokio::test]
async fn an_end_that_is_cut_off_still_keeps_the_marks_and_the_processes_that_stay() {
    let w = world().await;
    let (hub1, link1) = w.server().await;
    let mut c1 = w.open(&hub1).await;
    w.start(&hub1, &mut c1).await;
    w.send(&hub1, &c1, "slowans keep").await;
    let kept = w.pid();
    // A scheduled run whose process ignores the end of its stdin takes the whole grace to stop.
    w.touch("ignoreeof");
    let other = w.service.store().add_claude_chat(w.session).unwrap();
    let run = serpiff_server::claude_chat::UnattendedRun::schedule(
        1,
        "2026-11-28 09:00".into(),
        true,
        "silent run".into(),
    );
    let run = hub1
        .begin_unattended(w.session, other, &w.worktree, &w.command, run)
        .await
        .map_err(|_| "refused")
        .unwrap();
    let client = link1.started().unwrap();
    // The deadline comes before the stop of the run is done.
    let cut = tokio::time::timeout(Duration::from_millis(400), hub1.end(true)).await;
    assert!(cut.is_err(), "the end was cut off");
    assert!(hub1.detach_host());
    let marks = w.service.store().take_update_chat_resumes(600).unwrap();
    assert_eq!(
        marks.len(),
        1,
        "the mark was written before the stops: {marks:?}"
    );
    drop((run, c1, hub1, link1));
    wait_for("the connection to end", || client.is_dead()).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(process_alive(kept), "the chat's process stays");
    assert!(!w.exists("eof"), "and was not told its stdin ended");
}
