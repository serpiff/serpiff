//! End-to-end tests: the built `serp` binary against an in-process
//! `serpiff-server`, with `SERPIFF_HOME` pointing at a temp directory and
//! passed to the child process only (the real `~/.local/state/serpiff` is
//! never touched).

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::server_file::{self, ServerFile, ServerKind};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};
use serpiff_i18n::{Lang, Message, UiLanguage};
use serpiff_server::{OpenSessionHook, ServeOptions};

fn config(dir: &Path) -> Config {
    Config {
        port: 3939,
        poll_interval_secs: 0,
        worktree_root: dir.join("worktrees"),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: dir.join("lfs-cache"),
        cargo_target_root: dir.join("cargo-target"),
        kotlin_lsp_root: dir.join("kotlin-lsp"),
        swiftpm_scratch_root: dir.join("swiftpm-scratch"),
        jdtls_data_root: dir.join("jdtls"),
        roslyn_artifacts_root: dir.join("csharp"),
        clangd_data_root: dir.join("cpp"),
        xcode_data_root: dir.join("xcode"),
        lsp_orphans_root: dir.join("lsp-orphans"),
        setup_logs_root: dir.join("setup-logs"),
        storybook_root: dir.join("storybook"),
        bot_avatars_root: dir.join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: dir.join("develop"),
        suggestions: Default::default(),
    }
}

/// A serpiff server on its own thread + runtime, with `SERPIFF_HOME`
/// layout: `<home>/state/server.json`.
struct Harness {
    home: TempDir,
    shutdown: CancellationToken,
    thread: Option<std::thread::JoinHandle<()>>,
    /// How many times the app's open hook ran.
    opened: Arc<AtomicUsize>,
    /// The `seq` of `GET /api/open` the test last saw, like the window's
    /// remembered number: a session counts as a switch only when it comes with
    /// a `seq` different from this one.
    seen_seq: Mutex<Option<u64>>,
}

impl Harness {
    fn start(kind: ServerKind, token: Option<&str>) -> Harness {
        Harness::start_with(kind, token, true)
    }

    /// `consented`: whether the EULA and the privacy policy are already agreed to in the
    /// server's DB (docs/design.md §22 「止め方」: otherwise every `/api/*` is refused).
    fn start_with(kind: ServerKind, token: Option<&str>, consented: bool) -> Harness {
        Harness::start_in(kind, token, consented, UiLanguage::En)
    }

    /// A server whose `ui_language` is `ja`, so `server.json` says Japanese (docs/design.md §44
    /// 「`serp` の文言」). The others use `en` so the English the tests compare does not depend
    /// on the language of the OS the tests run on.
    fn start_ja() -> Harness {
        Harness::start_in(ServerKind::Serve, None, true, UiLanguage::Ja)
    }

    fn start_in(
        kind: ServerKind,
        token: Option<&str>,
        consented: bool,
        language: UiLanguage,
    ) -> Harness {
        Harness::start_full(kind, token, consented, language, None)
    }

    /// A server that runs `claude` as the fake script `claude_script` (the Claude chat starts
    /// `suggestions.command`), with a startup token as the chat needs one (docs/design.md §65).
    #[cfg(unix)]
    fn start_claude(claude_script: &Path) -> Harness {
        Harness::start_full(
            ServerKind::Serve,
            Some("tok"),
            true,
            UiLanguage::En,
            Some(claude_script.display().to_string()),
        )
    }

    fn start_full(
        kind: ServerKind,
        token: Option<&str>,
        consented: bool,
        language: UiLanguage,
        claude_command: Option<String>,
    ) -> Harness {
        let home = TempDir::new().unwrap();
        let state = home.path().join("state");
        let server_file_path = state.join("server.json");
        let opened = Arc::new(AtomicUsize::new(0));
        let hook: Option<OpenSessionHook> = (kind == ServerKind::App).then(|| {
            let opened = Arc::clone(&opened);
            Arc::new(move || {
                opened.fetch_add(1, Ordering::SeqCst);
            }) as OpenSessionHook
        });
        let (tx, rx) = std::sync::mpsc::channel::<(SocketAddr, CancellationToken)>();
        let mut cfg = config(home.path());
        if let Some(command) = claude_command {
            cfg.suggestions.command = command;
        }
        let store = home.path().join("data/serpiff.db");
        std::fs::create_dir_all(store.parent().unwrap()).unwrap();
        {
            let db = serpiff_core::store::Store::open(&store).unwrap();
            db.set_ui_language(language).unwrap();
        }
        if consented {
            let versions = serpiff_core::consent::current_versions();
            let db = serpiff_core::store::Store::open(&store).unwrap();
            serpiff_core::consent::accept(&db, versions, versions, 0)
                .unwrap()
                .unwrap();
        }
        let auth_token = token.map(str::to_string);
        let thread = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .unwrap();
            let result = rt.block_on(serpiff_server::serve_with(
                cfg,
                store,
                ServeOptions {
                    port: 0,
                    open: false,
                    auth_token,
                    kind,
                    // The server runs inside this test process, so the
                    // `pid` it writes is alive for the CLI's check.
                    server_file: Some(server_file_path),
                    open_session: hook,
                    cli_errors: (kind == ServerKind::App)
                        .then(|| Arc::new(|| {}) as serpiff_server::CliErrorsHook),
                    whats_new: None,
                    language: None,
                    language_control: None,
                    zoom_control: None,
                    local_storage_control: None,
                    app_prefs_control: None,
                    app_windows_control: None,
                    chat_resume_control: None,
                    keep_terminals: None,
                    shutdown: None,
                    external_opens: None,
                    pty_host_dir: None,
                },
                move |addr, _storybook, shutdown| {
                    let _ = tx.send((addr, shutdown));
                },
            ));
            result.expect("serve_with");
        });
        let (_addr, shutdown) = rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap();
        Harness {
            home,
            shutdown,
            thread: Some(thread),
            opened,
            seen_seq: Mutex::new(None),
        }
    }

    fn server_file(&self) -> PathBuf {
        self.home.path().join("state/server.json")
    }

    fn serp(&self, cwd: &Path, args: &[&str]) -> Output {
        serp_in(self.home.path(), cwd, args)
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.shutdown.cancel();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn serp_in(home: &Path, cwd: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_serp"))
        .args(args)
        .current_dir(cwd)
        .env("SERPIFF_HOME", home)
        .env("SERPIFF_NO_AUTOSTART", "1")
        // A bot's chat running `cargo test` hands this down (docs/design.md §80).
        .env_remove("SERPIFF_BOT_ID")
        .output()
        .unwrap()
}

fn stdout(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).to_string()
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).to_string()
}

/// A repo with `main` and a `feature` branch and a fake GitHub origin.
fn clone_with_feature() -> (TempDir, PathBuf) {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.txt", "hello\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.txt", "changed\n");
    commit_all(dir.path(), "work");
    run(dir.path(), &["checkout", "-q", "main"]);
    let path = plain_canon(dir.path());
    (dir, path)
}

#[test]
fn the_harness_servers_write_their_ui_language_to_server_json() {
    let en = Harness::start(ServerKind::Serve, None);
    let ja = Harness::start_ja();
    let language = |h: &Harness| {
        server_file::read(&h.server_file())
            .unwrap()
            .unwrap()
            .language
    };
    assert_eq!(language(&en), serpiff_i18n::Lang::En);
    assert_eq!(language(&ja), serpiff_i18n::Lang::Ja);
}

/// `session status --json` names the language `serp` speaks (docs/design.md §30, §44), so the
/// Claude Code mod can write its messages in it.
#[test]
fn session_status_json_names_the_language_of_a_japanese_server() {
    let h = Harness::start_ja();
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let out = h.serp(&clone, &["session", "add", "main...feature"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let out = h.serp(&clone, &["session", "status", "feature", "--json"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let json = json_out(&out);
    assert_eq!(json["language"], "ja", "{json}");
    assert!(json["session_id"].is_i64(), "{json}");
}

/// docs/design.md §44 「`serp` の文言」: with a `server.json` that says `ja`, the reports and the
/// failures after it are Japanese (the others in this file run against an `en` server).
#[test]
fn serp_speaks_the_language_server_json_names() {
    let h = Harness::start_ja();
    let (_keep, clone) = clone_with_feature();

    let out = h.serp(&clone, &["repo", "add"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stdout(&out).contains("o/rを登録しました（ID"),
        "{}",
        stdout(&out)
    );
    let out = h.serp(&clone, &["repo", "add"]);
    assert!(
        stdout(&out).contains("o/rは登録済みです"),
        "{}",
        stdout(&out)
    );

    let out = h.serp(&clone, &["session", "add", "main...feature"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stdout(&out).contains("を作成しました：ブランチfeature（o/r）"),
        "{}",
        stdout(&out)
    );
    let out = h.serp(&clone, &["session", "add", "other...feature"]);
    assert!(stdout(&out).contains("は作成済みです"), "{}", stdout(&out));
    assert!(
        stderr(&out).contains("既存のセッションは`other`ではなく`main`と比べています"),
        "{}",
        stderr(&out)
    );

    // A failure after `server.json` was read.
    let out = h.serp(&clone, &["session", "remove", "nope"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("o/rにブランチnopeのセッションがありません"),
        "{}",
        stderr(&out)
    );
    let out = h.serp(&clone, &["repo", "remove", "r"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("--forceを付けてもう一度実行してください"),
        "{}",
        stderr(&out)
    );

    let out = h.serp(&clone, &["session", "remove", "feature"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stdout(&out).contains("を削除しました：ブランチfeature"),
        "{}",
        stdout(&out)
    );

    // The version check reads the same file.
    set_api(&h, Some(serpiff_core::server_file::SERP_API + 1));
    let out = h.serp(&clone, &["repo", "list"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(stderr(&out).contains("が一致しません"), "{}", stderr(&out));

    // `--json` and the table are not translated.
    set_api(&h, Some(serpiff_core::server_file::SERP_API));
    let out = h.serp(&clone, &["repo", "list"]);
    assert!(stdout(&out).starts_with("ID"), "{}", stdout(&out));
}

#[test]
fn no_server_file_exits_3() {
    let home = TempDir::new().unwrap();
    let out = serp_in(home.path(), home.path(), &["repo", "list"]);
    assert_eq!(out.status.code(), Some(3), "{}", stderr(&out));
    // No `server.json`: the OS's language (docs/design.md §44 「`serp` の文言」).
    assert_eq!(
        stderr(&out).trim(),
        Message::SerpNotRunningDisabled.format(Lang::from_os(), &[])
    );
}

#[cfg(unix)]
#[test]
fn dead_pid_and_unreachable_port_exit_3() {
    let home = TempDir::new().unwrap();
    let mut child = Command::new("true").spawn().unwrap();
    let dead = child.id();
    child.wait().unwrap();
    let path = home.path().join("state/server.json");
    let file = |pid: u32, port: u16| ServerFile {
        pid,
        kind: ServerKind::Serve,
        port,
        token: None,
        version: "0".into(),
        api: Some(serpiff_core::server_file::SERP_API),
        language: serpiff_i18n::Lang::En,
    };
    server_file::write(&path, &file(dead, 1)).unwrap();
    let out = serp_in(home.path(), home.path(), &["repo", "list"]);
    assert_eq!(out.status.code(), Some(3), "dead pid: {}", stderr(&out));

    // A live pid (the test process) with nothing listening on the port.
    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    server_file::write(&path, &file(std::process::id(), port)).unwrap();
    let out = serp_in(home.path(), home.path(), &["repo", "list"]);
    assert_eq!(out.status.code(), Some(3), "no listener: {}", stderr(&out));
}

#[test]
fn wrong_token_exits_3() {
    let h = Harness::start(ServerKind::Serve, Some("secret"));
    let mut file = server_file::read(&h.server_file()).unwrap().unwrap();
    file.token = Some("wrong".into());
    server_file::write(&h.server_file(), &file).unwrap();
    let out = h.serp(h.home.path(), &["repo", "list"]);
    assert_eq!(out.status.code(), Some(3), "{}", stderr(&out));
}

#[test]
fn usage_errors_exit_2() {
    let home = TempDir::new().unwrap();
    // The removed --base flag, even with no server running.
    let out = serp_in(
        home.path(),
        home.path(),
        &["session", "add", "feature", "--base", "main"],
    );
    assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
    // `..` (two dots) points at `...`; a base is only for `session add`;
    // `--type pr` takes no `...`.
    let out = serp_in(home.path(), home.path(), &["session", "add", "main..feat"]);
    assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
    assert!(stderr(&out).contains("..."), "{}", stderr(&out));
    assert!(stderr(&out).contains("Usage:"), "{}", stderr(&out));
    let cases: [&[&str]; 5] = [
        &["session", "open", "main...feat"],
        &["session", "refresh", "main...feat", "--type", "branch"],
        &["session", "remove", "main...feat"],
        &["session", "add", "main...feat", "--type", "pr"],
        &["session", "add", "main...", "--type", "branch"],
    ];
    for args in cases {
        let out = serp_in(home.path(), home.path(), args);
        assert_eq!(out.status.code(), Some(2), "{args:?}: {}", stderr(&out));
    }
    // A malformed PR target / id is a usage error without a server too.
    let cases: [&[&str]; 4] = [
        &["session", "add", "x#y"],
        &["session", "add", "abc", "--type", "pr"],
        &["session", "open", "x#y"],
        &["session", "remove", "abc", "--type", "id"],
    ];
    for args in cases {
        let out = serp_in(home.path(), home.path(), args);
        assert_eq!(out.status.code(), Some(2), "{args:?}: {}", stderr(&out));
    }
    // `:` starts a reserved --worktree value; only `:managed` exists.
    let out = serp_in(
        home.path(),
        home.path(),
        &["session", "add", "feature", "--worktree", ":foo"],
    );
    assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
    assert!(stderr(&out).contains("./:foo"), "{}", stderr(&out));
    let out = serp_in(
        home.path(),
        home.path(),
        &["session", "add", "feature", "--worktree", ""],
    );
    assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
    // clap: unknown --type value.
    let out = serp_in(
        home.path(),
        home.path(),
        &["session", "add", "1", "--type", "id"],
    );
    assert_eq!(out.status.code(), Some(2));
}

#[test]
fn repo_add_twice_list_json_and_remove() {
    let h = Harness::start(ServerKind::Serve, Some("tok"));
    let (_keep, clone) = clone_with_feature();

    let out = h.serp(&clone, &["repo", "add"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(stdout(&out).contains("Registered o/r"), "{}", stdout(&out));

    // Second time, through a relative path from the parent: still success.
    let parent = clone.parent().unwrap();
    let name = clone.file_name().unwrap().to_str().unwrap();
    let out = h.serp(parent, &["repo", "add", name]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stdout(&out).contains("Already registered"),
        "{}",
        stdout(&out)
    );

    let out = h.serp(&clone, &["repo", "list", "--json"]);
    assert_eq!(out.status.code(), Some(0));
    let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let rows = json.as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["owner"], "o");
    assert_eq!(rows[0]["name"], "r");
    assert!(rows[0]["effective_worktree_root"].is_string());

    let out = h.serp(&clone, &["repo", "list"]);
    assert!(stdout(&out).starts_with("ID"), "{}", stdout(&out));

    let out = h.serp(&clone, &["repo", "remove", "r"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let out = h.serp(&clone, &["repo", "remove", "r"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(stderr(&out).contains("serp repo add"), "{}", stderr(&out));
}

#[test]
fn branch_session_lifecycle_and_repo_remove_needs_force() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));

    let out = h.serp(&clone, &["session", "add", "main...feature"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(stdout(&out).contains("Created session"), "{}", stdout(&out));

    // Again: success; --open on an app server hands the request to the
    // server, and --json polls it for the session.
    let out = h.serp(
        &clone,
        &[
            "session", "add", "feature", "--type", "branch", "--open", "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    // A different base than the existing session's: success, with a note.
    assert!(!stderr(&out).contains("note:"), "{}", stderr(&out));
    let out2 = h.serp(&clone, &["session", "add", "other...feature"]);
    assert_eq!(out2.status.code(), Some(0), "{}", stderr(&out2));
    assert!(
        stderr(&out2).contains("existing session compares against"),
        "{}",
        stderr(&out2)
    );
    let same = h.serp(&clone, &["session", "add", "main...feature"]);
    assert!(!stderr(&same).contains("note:"), "{}", stderr(&same));
    let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let id = json["id"].as_i64().unwrap();
    assert_eq!(json["kind"]["name"], "feature");
    // The `GET /api/sessions/{id}` shape (SessionInfo), as for a new session.
    assert!(json["worktree_status"].is_string());
    // The request was accepted and finished: two calls of the hook, and the
    // window is told to switch (once per `seq`; the server keeps it).
    wait_open_hooks(&h, 2);
    assert_eq!(new_open_session(&h), Some(id));
    assert_eq!(new_open_session(&h), None);
    assert_eq!(open_state(&h)["session_id"], id);

    let out = h.serp(&clone, &["session", "list", "--json"]);
    let rows: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 1);
    let out = h.serp(&clone, &["session", "list", "--repo", "o/r"]);
    let text = stdout(&out);
    assert!(text.starts_with("ID"), "{text}");
    assert!(
        text.contains("o/r") && text.contains("branch feature"),
        "{text}"
    );
    let out = h.serp(&clone, &["session", "list", "--repo", "nope"]);
    assert_eq!(out.status.code(), Some(1));

    // open / refresh by branch and by id.
    let out = h.serp(&clone, &["session", "open", "feature", "--type", "branch"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    // `session open` does not wait: the server finds the session.
    assert!(
        stdout(&out).contains("Opening in serpiff"),
        "{}",
        stdout(&out)
    );
    assert_eq!(idle_open_session(&h), Some(id));
    wait_open_hooks(&h, 4);
    let out = h.serp(
        &clone,
        &["session", "refresh", &id.to_string(), "--type", "id"],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    // Without --type, `feature` reads as a branch.
    let out = h.serp(&clone, &["session", "open", "feature"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(idle_open_session(&h), Some(id));
    // A session that is not there: `serp` has already exited 0, the server
    // fails the request and queues the dialog (once).
    let out = h.serp(&clone, &["session", "open", "nope", "--type", "branch"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(idle_open_session(&h), None);
    let out = h.serp(&clone, &["session", "open", "99999", "--type", "id"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(idle_open_session(&h), None);
    let errors = taken_cli_errors(&h);
    assert_eq!(errors.len(), 2, "{errors:?}");
    assert_eq!(errors[0]["target"], "nope");
    assert!(
        errors[0]["message"]
            .as_str()
            .unwrap()
            .contains("named by the PR number"),
        "{errors:?}"
    );
    assert_eq!(errors[1]["target"], "99999");
    assert_eq!(errors[1]["message"], "no session with id 99999");

    // repo remove refuses while a session exists, unless --force.
    let out = h.serp(&clone, &["repo", "remove", "o/r"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(stderr(&out).contains("--force"), "{}", stderr(&out));
    let out = h.serp(&clone, &["session", "remove", "feature"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let out = h.serp(&clone, &["repo", "remove", "o/r"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
}

#[test]
fn branch_session_uses_the_existing_worktree_unless_managed() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    let wt_dir = TempDir::new().unwrap();
    let wt = wt_dir.path().join("wt");
    run(
        &clone,
        &["worktree", "add", "-q", wt.to_str().unwrap(), "feature"],
    );
    let wt = plain_canon(&wt);
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));

    // --worktree :managed wins over the existing worktree.
    let out = h.serp(
        &clone,
        &[
            "session",
            "add",
            "main...feature",
            "--worktree",
            ":managed",
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        !stderr(&out).contains("Using the existing"),
        "{}",
        stderr(&out)
    );
    let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(json["worktree_mode"], "managed", "{json}");
    let out = h.serp(&clone, &["session", "remove", "feature"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));

    // Omitted: the worktree of the branch is used, and said on stderr only.
    let out = h.serp(&clone, &["session", "add", "main...feature", "--json"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("Using the existing worktree of feature:"),
        "{}",
        stderr(&out)
    );
    let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(json["worktree_mode"], "external", "{json}");
    assert_eq!(
        plain_canon(Path::new(json["worktree_path"].as_str().unwrap())),
        wt,
        "{json}"
    );

    // An existing session is returned as is, without the line, whatever
    // --worktree says.
    for extra in [
        &[][..],
        &["--worktree", ":managed"],
        &["--worktree", "/nonexistent"],
    ] {
        let mut args = vec!["session", "add", "main...feature", "--json"];
        args.extend_from_slice(extra);
        let out = h.serp(&clone, &args);
        assert_eq!(out.status.code(), Some(0), "{args:?}: {}", stderr(&out));
        assert!(
            !stderr(&out).contains("Using the existing"),
            "{}",
            stderr(&out)
        );
        let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(json["worktree_mode"], "external", "{json}");
    }
    let out = h.serp(&clone, &["session", "remove", "feature"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));

    // The clone itself is used when it has the branch checked out.
    run(
        &clone,
        &["worktree", "remove", "--force", wt.to_str().unwrap()],
    );
    run(&clone, &["checkout", "-q", "feature"]);
    let out = h.serp(&clone, &["session", "add", "main...feature", "--json"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("Using the existing worktree of feature:"),
        "{}",
        stderr(&out)
    );
    let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        plain_canon(Path::new(json["worktree_path"].as_str().unwrap())),
        clone,
        "{json}"
    );
    // The hint also shows for remove.
    let out = h.serp(&clone, &["session", "remove", "nope", "--type", "branch"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains("named by the PR number"),
        "{}",
        stderr(&out)
    );
}

#[test]
fn repo_remove_force_deletes_sessions_and_unregistered_cwd_is_an_error() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();

    // Not registered yet: the cwd inference points at `serp repo add`.
    let out = h.serp(&clone, &["session", "add", "main...feature"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(stderr(&out).contains("serp repo add"), "{}", stderr(&out));

    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let out = h.serp(&clone, &["session", "add", "main...feature"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let out = h.serp(&clone, &["repo", "remove", "o/r", "--force"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let out = h.serp(&clone, &["session", "list", "--json"]);
    let rows: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert!(rows.as_array().unwrap().is_empty());
}

// ---- shell completion (docs/design.md §31) ----

/// One candidate of a fish completion: the value and its description.
type Candidate = (String, Option<String>);

/// Keeps git from looking above `cwd`'s parent, so a temp directory inside
/// some work tree does not look like a repository.
fn git_ceiling(cwd: &Path) -> PathBuf {
    let cwd = plain_canon(cwd);
    cwd.parent().map(Path::to_path_buf).unwrap_or(cwd)
}

/// What the fish completer prints for `serp <words> <current>`: the way a
/// shell calls it, `_SERP_COMPLETE=fish serp -- serp <words> <current>`.
/// `autostart` leaves serp's own "do not launch the app" switch off. The
/// test binary is not inside an installed app, so it could not launch one
/// anyway: that completion never starts the app is a property of the code's
/// structure (it only calls `connect_with`), and these runs only check that
/// stderr stays empty.
fn complete_raw(home: &Path, cwd: &Path, words: &[&str], autostart: bool) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_serp"));
    cmd.args(["--", "serp"])
        .args(words)
        .current_dir(cwd)
        .env("SERPIFF_HOME", home)
        .env("GIT_CEILING_DIRECTORIES", git_ceiling(cwd))
        .env("_SERP_COMPLETE", "fish");
    if !autostart {
        cmd.env("SERPIFF_NO_AUTOSTART", "1");
    }
    cmd.output().unwrap()
}

fn complete_in(home: &Path, cwd: &Path, words: &[&str]) -> Vec<Candidate> {
    let out = complete_raw(home, cwd, words, false);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(stderr(&out), "", "completion must not print to stderr");
    stdout(&out)
        .lines()
        .map(|l| match l.split_once('\t') {
            Some((v, d)) => (v.to_string(), Some(d.to_string())),
            None => (l.to_string(), None),
        })
        .collect()
}

fn names(c: &[Candidate]) -> Vec<&str> {
    c.iter().map(|(v, _)| v.as_str()).collect()
}

fn help_of<'a>(c: &'a [Candidate], value: &str) -> &'a str {
    c.iter()
        .find(|(v, _)| v == value)
        .unwrap_or_else(|| panic!("no candidate {value:?} in {c:?}"))
        .1
        .as_deref()
        .unwrap_or("")
}

impl Harness {
    fn complete(&self, cwd: &Path, words: &[&str]) -> Vec<Candidate> {
        complete_in(self.home.path(), cwd, words)
    }

    /// Adds a repo row directly (no clone needed), returning its id.
    fn insert_repo(&self, path: &str, owner: &str, name: &str) -> i64 {
        let store =
            serpiff_core::store::Store::open(&self.home.path().join("data/serpiff.db")).unwrap();
        store
            .insert_repo(&serpiff_core::store::NewRepo {
                path: PathBuf::from(path),
                owner: owner.into(),
                name: name.into(),
                worktree_root: None,
            })
            .unwrap()
            .0
    }

    /// Adds a session row directly: a PR needs GitHub to be created through
    /// the API.
    fn insert_session(
        &self,
        repo_id: i64,
        kind: serpiff_core::store::SessionKind,
        title: Option<&str>,
    ) -> i64 {
        self.insert_session_at(repo_id, kind, title, Path::new("/nonexistent/worktree"))
    }

    /// [`Self::insert_session`] with an Existing path.
    fn insert_session_at(
        &self,
        repo_id: i64,
        kind: serpiff_core::store::SessionKind,
        title: Option<&str>,
        worktree: &Path,
    ) -> i64 {
        let store =
            serpiff_core::store::Store::open(&self.home.path().join("data/serpiff.db")).unwrap();
        let sha: serpiff_core::git::Sha = "a".repeat(40).parse().unwrap();
        store
            .insert_session(&serpiff_core::store::NewSession {
                repo_id: serpiff_core::store::RepoId(repo_id),
                kind,
                title: title.map(str::to_string),
                base_ref: "main".into(),
                head_sha: sha.clone(),
                merge_base_sha: sha,
                worktree_path: worktree.to_path_buf(),
                worktree_mode: serpiff_core::store::WorktreeMode::External,
            })
            .unwrap()
            .0
    }
}

fn pr_kind(number: u64) -> serpiff_core::store::SessionKind {
    serpiff_core::store::SessionKind::PullRequest { number }
}

fn branch_kind(name: &str) -> serpiff_core::store::SessionKind {
    serpiff_core::store::SessionKind::LocalBranch { name: name.into() }
}

#[test]
fn completion_scripts_load_for_each_shell() {
    let home = TempDir::new().unwrap();
    for shell in ["bash", "zsh", "fish", "powershell", "elvish"] {
        let out = serp_in(home.path(), home.path(), &["completion", shell]);
        assert_eq!(out.status.code(), Some(0), "{shell}: {}", stderr(&out));
        assert!(
            stdout(&out).contains("_SERP_COMPLETE"),
            "{shell}: {}",
            stdout(&out)
        );
        assert_eq!(stderr(&out), "", "{shell}");
    }
    // No server was needed, and nothing was written to the state directory.
    assert!(!home.path().join("state/server.json").exists());
    let out = serp_in(home.path(), home.path(), &["completion", "nushell"]);
    assert_eq!(out.status.code(), Some(2));
}

#[test]
fn completes_subcommands_and_type_values_without_a_server() {
    let home = TempDir::new().unwrap();
    let top = complete_in(home.path(), home.path(), &[""]);
    for name in ["repo", "session", "completion"] {
        assert!(names(&top).contains(&name), "{top:?}");
    }
    let sub = complete_in(home.path(), home.path(), &["session", ""]);
    assert!(
        ["add", "list", "open", "refresh", "remove", "url", "status"]
            .iter()
            .all(|n| names(&sub).contains(n)),
        "{sub:?}"
    );
    let ty = complete_in(home.path(), home.path(), &["session", "open", "--type", ""]);
    assert_eq!(names(&ty), ["pr", "branch", "id"]);
    let ty = complete_in(home.path(), home.path(), &["session", "add", "--type", ""]);
    assert_eq!(names(&ty), ["pr", "branch"]);
    let ty = complete_in(home.path(), home.path(), &["session", "add", "--type", "b"]);
    assert_eq!(names(&ty), ["branch"]);
}

#[test]
fn without_a_server_there_are_no_server_candidates_and_no_noise() {
    let home = TempDir::new().unwrap();
    let (_keep, clone) = clone_with_feature();
    for words in [
        &["repo", "remove", ""][..],
        &["session", "list", "--repo", ""],
        &["session", "open", ""],
        &["session", "remove", "--type", "id", ""],
    ] {
        // Also without serp's "do not launch" switch; stderr must stay empty.
        let out = complete_raw(home.path(), &clone, words, true);
        assert_eq!(out.status.code(), Some(0), "{words:?}");
        assert_eq!(stderr(&out), "", "{words:?}");
        let out = stdout(&out);
        // Only flags (and nothing from a server) are offered.
        assert!(out.lines().all(|l| l.starts_with('-')), "{words:?}: {out}");
    }
    assert!(!home.path().join("state/server.json").exists());
}

#[test]
fn branch_candidates_for_add_come_from_git_without_a_server() {
    let home = TempDir::new().unwrap();
    let (_keep, clone) = clone_with_feature();
    let c = complete_in(home.path(), &clone, &["session", "add", ""]);
    let branches: Vec<&str> = names(&c)
        .into_iter()
        .filter(|n| !n.starts_with('-'))
        .collect();
    // Most recently committed first.
    assert_eq!(branches, ["feature", "main"], "{c:?}");
    let c = complete_in(home.path(), &clone, &["session", "add", "fe"]);
    assert_eq!(names(&c), ["feature"]);
    let c = complete_in(home.path(), &clone, &["session", "add", "main..."]);
    assert_eq!(names(&c), ["main...feature"]);
    let c = complete_in(home.path(), &clone, &["session", "add", "main...fe"]);
    assert_eq!(names(&c), ["main...feature"]);
    // `--type pr` and no repository at all: nothing.
    let c = complete_in(home.path(), &clone, &["session", "add", "--type", "pr", ""]);
    assert!(names(&c).iter().all(|n| n.starts_with('-')), "{c:?}");
    let c = complete_in(home.path(), home.path(), &["session", "add", ""]);
    assert!(names(&c).iter().all(|n| n.starts_with('-')), "{c:?}");
    // -C in both spellings, relative to the process's directory.
    let parent = clone.parent().unwrap();
    let dir = clone.file_name().unwrap().to_str().unwrap();
    let c = complete_in(home.path(), parent, &["-C", dir, "session", "add", "fe"]);
    assert_eq!(names(&c), ["feature"]);
    let spelled = format!("-C{dir}");
    let c = complete_in(home.path(), parent, &["session", "add", &spelled, "fe"]);
    assert_eq!(names(&c), ["feature"]);
}

#[test]
fn repo_candidates_use_owner_only_when_names_collide() {
    let h = Harness::start(ServerKind::Serve, None);
    h.insert_repo("/nonexistent/a", "noi", "serpiff");
    h.insert_repo("/nonexistent/b", "noi", "x");
    h.insert_repo("/nonexistent/c", "other", "x");
    let c = h.complete(h.home.path(), &["repo", "remove", ""]);
    let c: Vec<Candidate> = c.into_iter().filter(|(v, _)| !v.starts_with('-')).collect();
    assert_eq!(names(&c), ["serpiff", "noi/x", "other/x"]);
    assert_eq!(help_of(&c, "serpiff"), "/nonexistent/a");
    assert_eq!(help_of(&c, "other/x"), "/nonexistent/c");
    let c = h.complete(h.home.path(), &["session", "list", "--repo", "no"]);
    assert_eq!(names(&c), ["noi/x"]);
    let c = h.complete(h.home.path(), &["session", "list", "--repo=s"]);
    assert_eq!(names(&c), ["--repo=serpiff"]);
}

#[test]
fn session_candidates_inside_a_clone_and_with_dash_c() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let other = h.insert_repo("/nonexistent/other", "p", "elsewhere");
    let repo_id = {
        let out = h.serp(&clone, &["repo", "list", "--json"]);
        let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        json[0]["id"].as_i64().unwrap()
    };
    let pr12 = h.insert_session(repo_id, pr_kind(12), Some("Fix the thing"));
    let pr7 = h.insert_session(repo_id, pr_kind(7), None);
    let br = h.insert_session(repo_id, branch_kind("feat/x"), None);
    h.insert_session(other, pr_kind(99), Some("Elsewhere"));

    let only = |c: Vec<Candidate>| -> Vec<Candidate> {
        c.into_iter().filter(|(v, _)| !v.starts_with('-')).collect()
    };
    for cmd in ["open", "refresh", "remove", "url", "status"] {
        let c = only(h.complete(&clone, &["session", cmd, ""]));
        assert_eq!(names(&c), ["12", "7", "feat/x"], "{cmd}: {c:?}");
        assert_eq!(help_of(&c, "12"), "Fix the thing");
        assert!(help_of(&c, "feat/x").contains("main"));
    }
    let c = only(h.complete(&clone, &["session", "open", "1"]));
    assert_eq!(names(&c), ["12"]);
    let c = only(h.complete(&clone, &["session", "open", "--type", "pr", ""]));
    assert_eq!(names(&c), ["12", "7"]);
    let c = only(h.complete(&clone, &["session", "open", "--type=branch", ""]));
    assert_eq!(names(&c), ["feat/x"]);
    let c = only(h.complete(&clone, &["session", "open", "--type", "id", ""]));
    assert_eq!(
        names(&c),
        [pr12.to_string(), pr7.to_string(), br.to_string()]
    );
    assert_eq!(help_of(&c, &pr12.to_string()), "#12 Fix the thing");
    assert_eq!(help_of(&c, &pr7.to_string()), "#7");
    assert_eq!(help_of(&c, &br.to_string()), "feat/x");

    // From outside, `-C` points at the clone (both spellings, last wins).
    let c = only(h.complete(
        h.home.path(),
        &["-C", clone.to_str().unwrap(), "session", "open", ""],
    ));
    assert_eq!(names(&c), ["12", "7", "feat/x"]);
    let spelled = format!("-C{}", clone.display());
    let c = only(h.complete(h.home.path(), &["session", "open", &spelled, ""]));
    assert_eq!(names(&c), ["12", "7", "feat/x"]);
    let c = only(h.complete(
        &clone,
        &[
            "-C",
            "/nonexistent",
            "-C",
            clone.to_str().unwrap(),
            "session",
            "open",
            "",
        ],
    ));
    assert_eq!(names(&c), ["12", "7", "feat/x"]);

    // bash passes every word and the cursor's index: words after the cursor
    // (`--type id`, `-C <other>`) do not count yet.
    let bash = |words: &[&str], index: usize| -> Vec<String> {
        let out = Command::new(env!("CARGO_BIN_EXE_serp"))
            .args(["--", "serp"])
            .args(words)
            .current_dir(&clone)
            .env("SERPIFF_HOME", h.home.path())
            .env("_SERP_COMPLETE", "bash")
            .env("_CLAP_COMPLETE_INDEX", index.to_string())
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(0));
        assert_eq!(stderr(&out), "");
        stdout(&out)
            .lines()
            .filter(|l| !l.starts_with('-'))
            .map(str::to_string)
            .collect()
    };
    let words = ["session", "open", "", "--type", "id", "-C", "/nonexistent"];
    assert_eq!(bash(&words, 3), ["12", "7", "feat/x"]);
    // The same line with the cursor at the end does see them.
    let words = ["session", "open", "--type", "id", ""];
    assert_eq!(bash(&words, 5).len(), 3);
}

#[test]
fn session_candidates_outside_a_clone_are_repo_qualified_prs() {
    let h = Harness::start(ServerKind::Serve, None);
    let a = h.insert_repo("/nonexistent/a", "noi", "serpiff");
    let b = h.insert_repo("/nonexistent/b", "noi", "x");
    let c = h.insert_repo("/nonexistent/c", "other", "x");
    h.insert_session(a, pr_kind(12), Some("Fix"));
    let a_branch = h.insert_session(a, branch_kind("feat/x"), None);
    h.insert_session(b, pr_kind(3), None);
    h.insert_session(c, pr_kind(3), Some("Other three"));

    let only = |v: Vec<Candidate>| -> Vec<Candidate> {
        v.into_iter().filter(|(v, _)| !v.starts_with('-')).collect()
    };
    let got = only(h.complete(h.home.path(), &["session", "open", ""]));
    assert_eq!(names(&got), ["serpiff#12", "noi/x#3", "other/x#3"]);
    assert_eq!(help_of(&got, "serpiff#12"), "Fix");
    assert_eq!(help_of(&got, "other/x#3"), "Other three");
    let got = only(h.complete(h.home.path(), &["session", "open", "oth"]));
    assert_eq!(names(&got), ["other/x#3"]);
    // Branches cannot be named without a repository.
    let got = only(h.complete(h.home.path(), &["session", "open", "--type", "branch", ""]));
    assert!(got.is_empty(), "{got:?}");
    // Ids are global.
    let got = only(h.complete(h.home.path(), &["session", "open", "--type", "id", ""]));
    assert_eq!(got.len(), 4);
    assert!(help_of(&got, &a_branch.to_string()).starts_with("serpiff "));
}

#[test]
fn a_server_that_never_answers_is_given_up_on_quickly() {
    let home = TempDir::new().unwrap();
    // A listener that accepts and then says nothing.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let accepted = std::thread::spawn(move || {
        let mut held = Vec::new();
        while let Ok((stream, _)) = listener.accept() {
            held.push(stream);
            if held.len() >= 4 {
                break;
            }
        }
        std::thread::sleep(std::time::Duration::from_secs(3));
    });
    server_file::write(
        &home.path().join("state/server.json"),
        &ServerFile {
            pid: std::process::id(),
            kind: ServerKind::Serve,
            port,
            token: None,
            version: "0".into(),
            api: Some(serpiff_core::server_file::SERP_API),
            language: serpiff_i18n::Lang::En,
        },
    )
    .unwrap();
    let start = std::time::Instant::now();
    let out = complete_raw(home.path(), home.path(), &["session", "open", ""], false);
    assert!(
        start.elapsed() < std::time::Duration::from_secs(2),
        "took {:?}",
        start.elapsed()
    );
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(stderr(&out), "");
    assert!(
        stdout(&out).lines().all(|l| l.starts_with('-')),
        "{}",
        stdout(&out)
    );
    drop(accepted);
}

/// Reads `GET /api/open`: `{ opening, session_id, seq }`. The server keeps
/// the last successful request's session, so reading does not empty it.
fn open_state(h: &Harness) -> serde_json::Value {
    let file = std::fs::read_to_string(h.server_file()).unwrap();
    let port = serde_json::from_str::<serde_json::Value>(&file).unwrap()["port"]
        .as_u64()
        .unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let body: serde_json::Value = rt.block_on(async {
        reqwest::get(format!("http://127.0.0.1:{port}/api/open"))
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    });
    body
}

/// The session the app would switch to now (`GET /api/open`): `Some` only
/// when its `seq` is not the one seen by the previous call, `None` for a
/// session already applied (or none yet).
fn new_open_session(h: &Harness) -> Option<i64> {
    let state = open_state(h);
    let seq = state["seq"].as_u64();
    let mut seen = h.seen_seq.lock().unwrap();
    if seq.is_none() || seq == *seen {
        return None;
    }
    *seen = seq;
    state["session_id"].as_i64()
}

/// Waits until the server has no open request running, then returns the
/// session the app would have switched to, as [`new_open_session`]. The
/// request outlives `serp`.
fn idle_open_session(h: &Harness) -> Option<i64> {
    for _ in 0..500 {
        if open_state(h)["opening"] == false {
            return new_open_session(h);
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    panic!("the open request never ended");
}

/// Waits until the app's open hook has run at least `n` times (it runs after
/// the state it announces is written, so the count can trail it briefly).
fn wait_open_hooks(h: &Harness, n: usize) {
    for _ in 0..500 {
        if h.opened.load(Ordering::SeqCst) >= n {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    panic!(
        "the open hook ran {} times, not {n}",
        h.opened.load(Ordering::SeqCst)
    );
}

/// Takes the failures the app would have shown (`GET /api/cli-errors`).
fn taken_cli_errors(h: &Harness) -> Vec<serde_json::Value> {
    taken_cli_errors_with(h, None)
}

/// [`taken_cli_errors`] for a server with a startup token.
fn taken_cli_errors_with(h: &Harness, token: Option<&str>) -> Vec<serde_json::Value> {
    let file = std::fs::read_to_string(h.server_file()).unwrap();
    let port = serde_json::from_str::<serde_json::Value>(&file).unwrap()["port"]
        .as_u64()
        .unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let body: serde_json::Value = rt.block_on(async {
        let mut req = reqwest::Client::new().get(format!("http://127.0.0.1:{port}/api/cli-errors"));
        if let Some(token) = token {
            req = req.header("x-serpiff-token", token);
        }
        req.send().await.unwrap().json().await.unwrap()
    });
    body["errors"].as_array().unwrap().clone()
}

/// `path` with the separators of this OS: `serp` prints the paths it makes with `Path::join`.
fn native(path: &str) -> String {
    path.replace('/', std::path::MAIN_SEPARATOR_STR)
}

/// `canonicalize` without the `\\?\` prefix Windows adds, for passing on.
fn plain_canon(path: &Path) -> PathBuf {
    let p = std::fs::canonicalize(path).unwrap();
    match p.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(rest) if !rest.starts_with("UNC") => PathBuf::from(rest),
        _ => p,
    }
}

fn json_out(o: &Output) -> serde_json::Value {
    serde_json::from_slice(&o.stdout).unwrap_or_else(|e| panic!("{e}: {}", stderr(o)))
}

#[test]
fn a_path_target_registers_the_clone_and_finds_its_worktree_session() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    // The default base of a path session is `origin/main`.
    run(&clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    let wt_dir = TempDir::new().unwrap();
    let wt = wt_dir.path().join("wt");
    run(
        &clone,
        &["worktree", "add", "-q", wt.to_str().unwrap(), "feature"],
    );
    let wt = plain_canon(&wt);
    let elsewhere = TempDir::new().unwrap();

    // Unregistered: the original clone is registered (said on stderr), and
    // the worktree becomes an Existing path branch session.
    let out = h.serp(
        elsewhere.path(),
        &[
            "session",
            "add",
            wt.to_str().unwrap(),
            "--type",
            "branch",
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("Registered o/r: "),
        "{}",
        stderr(&out)
    );
    let json = json_out(&out);
    assert_eq!(json["worktree_mode"], "external", "{json}");
    assert_eq!(json["kind"]["name"], "feature", "{json}");
    assert_eq!(
        plain_canon(Path::new(json["worktree_path"].as_str().unwrap())),
        wt
    );
    let id = json["id"].as_i64().unwrap();
    let repos = json_out(&h.serp(&clone, &["repo", "list", "--json"]));
    assert_eq!(repos.as_array().unwrap().len(), 1, "{repos}");

    // Again, by a relative path (-C), a subdirectory, and `.`: the same
    // session, and nothing registered again.
    std::fs::create_dir(wt.join("sub")).unwrap();
    for (dir, target) in [
        (&wt_dir.path().to_path_buf(), "./wt"),
        (&wt.join("sub"), "."),
    ] {
        let out = h.serp(dir, &["session", "add", target, "--json"]);
        assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
        assert!(!stderr(&out).contains("Registered"), "{}", stderr(&out));
        assert_eq!(json_out(&out)["id"].as_i64(), Some(id));
    }
    let out = h.serp(
        elsewhere.path(),
        &["-C", wt.to_str().unwrap(), "session", "open", "."],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(idle_open_session(&h), Some(id));

    // refresh / remove find it too; once removed, open does not create one.
    let out = h.serp(
        elsewhere.path(),
        &["session", "refresh", wt.to_str().unwrap()],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let out = h.serp(
        elsewhere.path(),
        &["session", "remove", wt.to_str().unwrap()],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let out = h.serp(elsewhere.path(), &["session", "open", wt.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(idle_open_session(&h), None);
    let errors = taken_cli_errors(&h);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert!(
        errors[0]["message"]
            .as_str()
            .unwrap()
            .contains("no session for the worktree"),
        "{errors:?}"
    );

    // --worktree :managed wins over the path.
    let out = h.serp(
        elsewhere.path(),
        &[
            "session",
            "add",
            wt.to_str().unwrap(),
            "--worktree",
            ":managed",
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(json_out(&out)["worktree_mode"], "managed");
    // That managed session is found by its branch name from the path.
    let out = h.serp(
        elsewhere.path(),
        &["session", "add", wt.to_str().unwrap(), "--json"],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(stderr(&out).is_empty(), "{}", stderr(&out));
    assert_eq!(json_out(&out)["worktree_mode"], "managed");
}

#[test]
fn a_path_that_is_not_a_worktree_on_a_branch_fails() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    let plain = TempDir::new().unwrap();
    let out = h.serp(&clone, &["session", "add", plain.path().to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains("not inside a git worktree"),
        "{}",
        stderr(&out)
    );

    run(&clone, &["checkout", "-q", "--detach"]);
    let out = h.serp(&clone, &["session", "add", "."]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains("not on a branch (detached HEAD)"),
        "{}",
        stderr(&out)
    );
    // Not registered either: nothing was done before the check.
    let repos = json_out(&h.serp(&clone, &["repo", "list", "--json"]));
    assert!(repos.as_array().unwrap().is_empty(), "{repos}");
}

#[test]
fn open_failures_reach_the_app_once_and_only_serp_queues_local_ones() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    run(&clone, &["checkout", "-q", "--detach"]);

    // A failure `serp` finds itself, before any request: it queues the
    // dialog (the target as given); no request was made, so no hook ran.
    let out = h.serp(&clone, &["session", "add", ".", "--open"]);
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(h.opened.load(Ordering::SeqCst), 0);
    // Without `--open`, nothing is sent.
    let out2 = h.serp(&clone, &["session", "add", "./"]);
    assert_eq!(out2.status.code(), Some(1));
    // A usage error (exit 2) is not sent.
    let out3 = h.serp(&clone, &["session", "open", "a..b"]);
    assert_eq!(out3.status.code(), Some(2));
    let errors = taken_cli_errors(&h);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0]["target"], ".");
    assert_eq!(
        errors[0]["message"].as_str().unwrap(),
        stderr(&out).trim_end()
    );

    // A failure of the server's own work: `--json` reports it with exit 1,
    // and the dialog is the server's (exactly one, not a second from `serp`).
    let out = h.serp(&clone, &["session", "add", "nope#1", "--open", "--json"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains("is not registered"),
        "{}",
        stderr(&out)
    );
    assert_eq!(stdout(&out), "");
    let errors = taken_cli_errors(&h);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0]["target"], "nope#1");
    assert_eq!(
        errors[0]["message"].as_str().unwrap(),
        stderr(&out).trim_end()
    );
    assert_eq!(idle_open_session(&h), None);

    // Without `--json`, `serp` is gone before the server fails; the dialog
    // is still queued by the server.
    let out = h.serp(&clone, &["session", "add", "nope#1", "--open"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(idle_open_session(&h), None);
    let errors = taken_cli_errors(&h);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0]["target"], "nope#1");
}

#[test]
fn add_open_returns_at_once_and_the_server_finishes_it() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));

    let out = h.serp(&clone, &["session", "add", "main...feature", "--open"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim_end(), "Opening in serpiff…");
    // The session is made and the window told, whether or not serp waited.
    let id = idle_open_session(&h).expect("the session to switch to");
    let rows = json_out(&h.serp(&clone, &["session", "list", "--json"]));
    assert_eq!(rows.as_array().unwrap().len(), 1, "{rows}");
    assert_eq!(rows[0]["id"].as_i64(), Some(id));
    assert!(taken_cli_errors(&h).is_empty());
}

#[test]
fn open_failures_are_not_sent_by_serve() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    run(&clone, &["checkout", "-q", "--detach"]);
    // The server answers 404 to the post (and to the opening before it, which
    // is ignored); the original failure stays as is.
    let out = h.serp(&clone, &["session", "add", ".", "--open"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(stderr(&out).contains("detached HEAD"), "{}", stderr(&out));
}

#[test]
fn a_path_session_uses_the_branch_even_when_a_tag_has_its_name() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    run(&clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    run(&clone, &["tag", "feature", "main"]);
    let wt_dir = TempDir::new().unwrap();
    let wt = wt_dir.path().join("wt");
    run(
        &clone,
        &["worktree", "add", "-q", wt.to_str().unwrap(), "-b", "other"],
    );
    // Point it at `feature` (checked out nowhere) while a tag has that name.
    run(&wt, &["symbolic-ref", "HEAD", "refs/heads/feature"]);
    let wt = plain_canon(&wt);
    let out = h.serp(
        &clone,
        &[
            "session",
            "add",
            wt.to_str().unwrap(),
            "--type",
            "branch",
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(json_out(&out)["kind"]["name"], "feature");
}

#[test]
fn an_explicit_worktree_beats_the_path_and_a_bare_repo_is_an_error() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    run(&clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    let wt_dir = TempDir::new().unwrap();
    let wt = wt_dir.path().join("wt");
    run(
        &clone,
        &["worktree", "add", "-q", wt.to_str().unwrap(), "feature"],
    );
    let wt = plain_canon(&wt);
    let other = wt_dir.path().join("second");
    run(
        &clone,
        &[
            "worktree",
            "add",
            "-q",
            other.to_str().unwrap(),
            "-b",
            "second",
        ],
    );
    let other = plain_canon(&other);

    // --worktree <path> wins over the target's own worktree.
    let out = h.serp(
        &other,
        &[
            "session",
            "add",
            wt.to_str().unwrap(),
            "--worktree",
            other.to_str().unwrap(),
            "--type",
            "branch",
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let json = json_out(&out);
    assert_eq!(json["worktree_mode"], "external", "{json}");
    assert_eq!(
        plain_canon(Path::new(json["worktree_path"].as_str().unwrap())),
        other
    );

    // A worktree of a bare repository has no clone to register.
    let bare = wt_dir.path().join("bare.git");
    run(
        wt_dir.path(),
        &[
            "clone",
            "-q",
            "--bare",
            clone.to_str().unwrap(),
            bare.to_str().unwrap(),
        ],
    );
    let cwd = plain_canon(wt_dir.path());
    let bwt = wt_dir.path().join("bwt");
    run(
        &bare,
        &["worktree", "add", "-q", bwt.to_str().unwrap(), "feature"],
    );
    let h2 = Harness::start(ServerKind::App, None);
    let out = h2.serp(&cwd, &["session", "add", bwt.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("no `.git` of a clone"),
        "{}",
        stderr(&out)
    );
    let repos = json_out(&h2.serp(&cwd, &["repo", "list", "--json"]));
    assert!(repos.as_array().unwrap().is_empty(), "{repos}");
}

#[test]
fn forwarded_open_failures_are_cut_to_8_kib() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    // Multibyte, so the cut must land on a character boundary.
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let long = "あ".repeat(4000);
    let out = h.serp(&clone, &["session", "open", &long, "--type", "branch"]);
    // serp cuts the target it sends; the server cuts the message it queues.
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(idle_open_session(&h), None);
    let errors = taken_cli_errors(&h);
    assert_eq!(errors.len(), 1, "{errors:?}");
    for key in ["target", "message"] {
        let value = errors[0][key].as_str().unwrap();
        assert!(
            value.len() <= 8192 && value.len() > 8192 - 3,
            "{key}: {}",
            value.len()
        );
    }
}

/// Two worktrees of one clone, `feature` and `topic`, for the PR lookup tests.
fn two_worktrees(clone: &Path) -> (TempDir, PathBuf, PathBuf) {
    run(clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    let dir = TempDir::new().unwrap();
    let feature = dir.path().join("feature-wt");
    let topic = dir.path().join("topic-wt");
    run(
        clone,
        &[
            "worktree",
            "add",
            "-q",
            feature.to_str().unwrap(),
            "feature",
        ],
    );
    run(
        clone,
        &[
            "worktree",
            "add",
            "-q",
            topic.to_str().unwrap(),
            "-b",
            "topic",
        ],
    );
    (dir, plain_canon(&feature), plain_canon(&topic))
}

#[test]
fn a_path_whose_pull_request_cannot_be_looked_up_falls_back_to_the_branch() {
    // Without a token the lookup is a 401 (the harness uses `TokenSource::Env`).
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    let (_wts, feature, topic) = two_worktrees(&clone);
    let elsewhere = TempDir::new().unwrap();

    // `--type branch` never asks: no note.
    let out = h.serp(
        elsewhere.path(),
        &[
            "session",
            "add",
            feature.to_str().unwrap(),
            "--type",
            "branch",
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(!stderr(&out).contains("note:"), "{}", stderr(&out));
    assert_eq!(json_out(&out)["kind"]["name"], "feature");

    // `--type pr` fails when it cannot ask (exit 1), and creates nothing.
    let out = h.serp(
        elsewhere.path(),
        &["session", "add", topic.to_str().unwrap(), "--type", "pr"],
    );
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("could not look up the pull request of topic"),
        "{}",
        stderr(&out)
    );
    let list = json_out(&h.serp(&clone, &["session", "list", "--json"]));
    assert_eq!(list.as_array().unwrap().len(), 1, "{list}");

    // Without `--type`: a note, then the branch session.
    let out = h.serp(
        elsewhere.path(),
        &["session", "add", topic.to_str().unwrap(), "--json"],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("note: could not look up the pull request of topic (")
            && stderr(&out).contains("); creating a branch session"),
        "{}",
        stderr(&out)
    );
    let json = json_out(&out);
    assert_eq!(json["kind"]["name"], "topic");
    // The default is the worktree itself as an Existing path.
    assert_eq!(json["worktree_mode"], "external", "{json}");
    assert_eq!(
        plain_canon(Path::new(json["worktree_path"].as_str().unwrap())),
        topic
    );
}

#[test]
fn a_path_opens_its_existing_pull_request_session_without_asking() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    let (_wts, feature, _topic) = two_worktrees(&clone);
    let elsewhere = TempDir::new().unwrap();
    // Register the clone, then give the `feature` worktree a PR session.
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let repos = json_out(&h.serp(&clone, &["repo", "list", "--json"]));
    let repo_id = repos[0]["id"].as_i64().unwrap();
    let pr = h.insert_session_at(repo_id, pr_kind(7), Some("Seven"), &feature);

    // Found by its worktree: no lookup (no note, whatever the token), and the
    // output names the PR. `--type pr` finds it too.
    for extra in [&[][..], &["--type", "pr"][..]] {
        let mut args = vec!["session", "add", feature.to_str().unwrap()];
        args.extend_from_slice(extra);
        let out = h.serp(elsewhere.path(), &args);
        assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
        assert!(stderr(&out).is_empty(), "{}", stderr(&out));
        assert_eq!(
            stdout(&out).trim(),
            format!("Already exists: session {pr}: PR #7 in o/r")
        );
    }

    // `--type branch` skips the PR session and makes a branch session, again
    // without asking.
    let out = h.serp(
        elsewhere.path(),
        &[
            "session",
            "add",
            feature.to_str().unwrap(),
            "--type",
            "branch",
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(stderr(&out).is_empty(), "{}", stderr(&out));
    let json = json_out(&out);
    assert_eq!(json["kind"]["name"], "feature", "{json}");
    assert_ne!(json["id"].as_i64(), Some(pr));
}

#[test]
fn serp_says_to_agree_in_the_app_while_consent_is_missing() {
    // docs/design.md §22 「止め方」: `consent_required` ends in exit 1 with the instruction.
    let h = Harness::start_with(ServerKind::App, None, false);
    let cwd = TempDir::new().unwrap();
    let out = h.serp(cwd.path(), &["repo", "list"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(
        stderr(&out)
            .contains("Agree to the License Agreement and the Privacy Policy in the serpiff app"),
        "{}",
        stderr(&out)
    );
}

#[test]
fn add_open_json_sends_the_resolved_target_and_prints_the_session() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    run(&clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    let wt_dir = TempDir::new().unwrap();
    let wt = wt_dir.path().join("wt");
    run(
        &clone,
        &["worktree", "add", "-q", wt.to_str().unwrap(), "feature"],
    );
    let wt = plain_canon(&wt);
    let elsewhere = TempDir::new().unwrap();

    // A path of an unregistered clone: registered by the server, said on
    // stderr only; stdout is the session alone.
    let out = h.serp(
        elsewhere.path(),
        &[
            "session",
            "add",
            wt.to_str().unwrap(),
            "--type",
            "branch",
            "--open",
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("Registered o/r: "),
        "{}",
        stderr(&out)
    );
    assert!(!stdout(&out).contains("Registered"), "{}", stdout(&out));
    let json = json_out(&out);
    assert_eq!(json["worktree_mode"], "external", "{json}");
    assert!(json["worktree_status"].is_string());
    let id = json["id"].as_i64().unwrap();
    assert_eq!(idle_open_session(&h), Some(id));

    // `--worktree :managed` wins over the path (a new session for the PR-less
    // branch is not made: the existing one is found, so use a new branch).
    run(&clone, &["branch", "topic"]);
    let out = h.serp(
        elsewhere.path(),
        &[
            "-C",
            clone.to_str().unwrap(),
            "session",
            "add",
            "main...topic",
            "--worktree",
            ":managed",
            "--open",
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(json_out(&out)["worktree_mode"], "managed");
    assert_eq!(stderr(&out), "");

    // A relative `--worktree` reaches the server as an absolute path.
    run(&clone, &["branch", "rel"]);
    let rel = clone.join("relwt");
    run(
        &clone,
        &["worktree", "add", "-q", rel.to_str().unwrap(), "-f", "rel"],
    );
    let out = h.serp(
        elsewhere.path(),
        &[
            "-C",
            clone.to_str().unwrap(),
            "session",
            "add",
            "main...rel",
            "--worktree",
            "relwt",
            "--open",
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let json = json_out(&out);
    assert_eq!(json["worktree_mode"], "external", "{json}");
    assert_eq!(
        plain_canon(Path::new(json["worktree_path"].as_str().unwrap())),
        plain_canon(&rel)
    );
    assert_eq!(stderr(&out), "");
}

#[test]
fn a_long_local_failure_is_cut_to_8_kib_by_serp() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    let long = format!("./{}", "あ".repeat(4000));
    let out = h.serp(&clone, &["session", "add", &long, "--open"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(stderr(&out).len() > 8192, "message not long enough");
    let errors = taken_cli_errors(&h);
    assert_eq!(errors.len(), 1, "{errors:?}");
    for key in ["target", "message"] {
        let value = errors[0][key].as_str().unwrap();
        assert!(
            value.len() <= 8192 && value.len() > 8192 - 3,
            "{key}: {}",
            value.len()
        );
    }
}

/// Marks `file` of a session Viewed (`PUT /api/sessions/{id}/state/{path}`).
fn mark_viewed(h: &Harness, session: i64, file: &str) {
    let text = std::fs::read_to_string(h.server_file()).unwrap();
    let port = serde_json::from_str::<serde_json::Value>(&text).unwrap()["port"]
        .as_u64()
        .unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let resp = reqwest::Client::new()
            .put(format!(
                "http://127.0.0.1:{port}/api/sessions/{session}/state/{file}"
            ))
            .json(&serde_json::json!({ "viewed": true }))
            .send()
            .await
            .unwrap();
        assert!(resp.status().is_success(), "{}", resp.status());
    });
}

/// `session status` (docs/design.md §30, Issue #624): the three human forms,
/// `--json` as the progress response, a path target, not found (1), and no
/// `GET /api/sessions/{id}` (so `last_opened_at` stays).
#[test]
fn session_status_prints_progress_without_touching_the_session() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    // `two` changes two plain files; `same` has no change from `main`.
    run(&clone, &["checkout", "-q", "-b", "two", "main"]);
    write_file(&clone, "a.txt", "two\n");
    write_file(&clone, "b.txt", "two\n");
    commit_all(&clone, "two files");
    run(&clone, &["branch", "same", "main"]);
    run(&clone, &["checkout", "-q", "main"]);
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let mut ids = std::collections::HashMap::new();
    for branch in ["two", "same"] {
        let out = h.serp(
            &clone,
            &["session", "add", &format!("main...{branch}"), "--json"],
        );
        assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
        ids.insert(branch, json_out(&out)["id"].as_i64().unwrap());
    }

    let status = |args: &[&str]| {
        let mut full = vec!["session", "status"];
        full.extend_from_slice(args);
        h.serp(&clone, &full)
    };
    let last_opened = || {
        let rows = json_out(&h.serp(&clone, &["session", "list", "--json"]));
        rows.as_array()
            .unwrap()
            .iter()
            .map(|r| r["last_opened_at"].clone())
            .collect::<Vec<_>>()
    };
    let before = last_opened();
    std::thread::sleep(std::time::Duration::from_millis(50));

    let out = status(&["two", "--type", "branch"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(stdout(&out), "two  0/2 (0/2) viewed\n");
    mark_viewed(&h, ids["two"], "a.txt");
    assert_eq!(stdout(&status(&["two"])), "two  1/2 (1/2) viewed\n");
    mark_viewed(&h, ids["two"], "b.txt");
    assert_eq!(stdout(&status(&["two"])), "two  2/2 (2/2) viewed\n");
    assert_eq!(stdout(&status(&["same"])), "same  no changes\n");

    // `--json` is the progress response plus `language`; `--type id` finds it too.
    let out = status(&[&ids["two"].to_string(), "--type", "id", "--json"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let json = json_out(&out);
    assert_eq!(json["session_id"], ids["two"], "{json}");
    assert_eq!(json["kind"]["type"], "local_branch", "{json}");
    assert_eq!(
        (json["total"].clone(), json["viewed"].clone()),
        (2.into(), 2.into())
    );
    assert_eq!(
        (json["files_total"].clone(), json["files_viewed"].clone()),
        (2.into(), 2.into())
    );
    assert!(json["head_sha"].is_string(), "{json}");
    // On top of the progress response: the language `serp` speaks (§30, §44).
    assert_eq!(json["language"], "en", "{json}");

    // Not found: 1. A base in <target> is a usage error (2).
    let out = status(&["nope"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    let out = status(&["main...two"]);
    assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));

    assert_eq!(last_opened(), before, "status must not touch the sessions");
}

#[test]
fn session_status_finds_a_worktree_path_and_does_not_register_a_repo() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    run(&clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    let wt_dir = TempDir::new().unwrap();
    let wt = wt_dir.path().join("wt");
    run(
        &clone,
        &["worktree", "add", "-q", wt.to_str().unwrap(), "feature"],
    );
    let wt = plain_canon(&wt);
    let elsewhere = TempDir::new().unwrap();

    // The repo is not registered: not found, and still not registered.
    let out = h.serp(
        elsewhere.path(),
        &["session", "status", wt.to_str().unwrap()],
    );
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    let repos = json_out(&h.serp(&clone, &["repo", "list", "--json"]));
    assert_eq!(repos.as_array().unwrap().len(), 0, "{repos}");

    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let out = h.serp(
        elsewhere.path(),
        &["session", "add", wt.to_str().unwrap(), "--type", "branch"],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let out = h.serp(
        elsewhere.path(),
        &["session", "status", wt.to_str().unwrap()],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(stdout(&out), "feature  0/1 (0/1) viewed\n");
}

/// Not running: 3, and nothing is started. The plain message (without the
/// "turned off by SERPIFF_NO_AUTOSTART" note) shows the autostart path is not
/// even consulted.
#[test]
fn session_status_does_not_start_serpiff() {
    let home = TempDir::new().unwrap();
    let out = serp_in(home.path(), home.path(), &["session", "status", "1"]);
    assert_eq!(out.status.code(), Some(3), "{}", stderr(&out));
    assert!(
        !stderr(&out).contains(&Message::SerpStartStarting.format(Lang::from_os(), &[])),
        "{}",
        stderr(&out)
    );
    assert_eq!(
        stderr(&out).trim(),
        Message::SerpNotRunning.format(Lang::from_os(), &[])
    );
}

// docs/design.md §30 「`serp` とサーバーの版の食い違い」

/// Rewrites the `api` in the running server's `server.json`.
fn set_api(h: &Harness, api: Option<u32>) {
    let mut file = server_file::read(&h.server_file()).unwrap().unwrap();
    file.api = api;
    server_file::write(&h.server_file(), &file).unwrap();
}

#[test]
fn a_different_api_is_refused_before_any_request() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    let mine = serpiff_core::server_file::SERP_API;
    set_api(&h, Some(mine + 998));
    let out = h.serp(&clone, &["repo", "add"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(
        stderr(&out).starts_with(&format!(
            "serp (API {mine}) does not match the running serpiff (API {}).",
            mine + 998
        )),
        "{}",
        stderr(&out)
    );
    assert_eq!(stdout(&out), "");
    // Nothing was sent: the repo is not registered.
    set_api(&h, Some(mine));
    let rows = json_out(&h.serp(&clone, &["repo", "list", "--json"]));
    assert_eq!(rows.as_array().unwrap().len(), 0, "{rows}");
}

#[test]
fn a_server_without_api_is_older_than_serp() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    set_api(&h, None);
    let out = h.serp(&clone, &["repo", "add"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(
        stderr(&out).starts_with("The running serpiff is older than this serp."),
        "{}",
        stderr(&out)
    );
    set_api(&h, Some(serpiff_core::server_file::SERP_API));
    let rows = json_out(&h.serp(&clone, &["repo", "list", "--json"]));
    assert_eq!(rows.as_array().unwrap().len(), 0, "{rows}");
}

#[test]
fn session_status_is_refused_too() {
    // `session status` connects without starting the app, but is checked the
    // same way.
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    set_api(&h, None);
    let out = h.serp(&clone, &["session", "status", clone.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(
        stderr(&out).starts_with("The running serpiff is older than this serp."),
        "{}",
        stderr(&out)
    );
    assert_eq!(stdout(&out), "");
}

#[test]
fn the_api_refusal_of_open_is_shown_in_the_app() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    set_api(&h, None);
    let out = h.serp(&clone, &["session", "open", "feature"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    let out2 = h.serp(&clone, &["session", "add", "feature", "--open"]);
    assert_eq!(out2.status.code(), Some(1), "{}", stderr(&out2));
    let out3 = h.serp(&clone, &["session", "add", "feature", "--open", "--json"]);
    assert_eq!(out3.status.code(), Some(1), "{}", stderr(&out3));
    let errors = taken_cli_errors(&h);
    assert_eq!(errors.len(), 3, "{errors:?}");
    for (error, out) in errors.iter().zip([&out, &out2, &out3]) {
        assert_eq!(error["message"].as_str().unwrap(), stderr(out).trim_end());
        assert!(
            error["message"]
                .as_str()
                .unwrap()
                .starts_with("The running serpiff is older than this serp.")
        );
    }
    assert_eq!(errors[0]["target"], "feature");
    // Nothing was registered or opened.
    assert_eq!(h.opened.load(Ordering::SeqCst), 0);
    // A command without `--open` is not sent.
    let out4 = h.serp(&clone, &["repo", "list"]);
    assert_eq!(out4.status.code(), Some(1));
    assert!(taken_cli_errors(&h).is_empty());
}

// `serve` has no `/api/cli-errors` (404), so only the refusal itself is
// observable there: exit 1, the message, and nothing opened.
#[test]
fn serve_refuses_a_different_api_for_open_too() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    set_api(&h, Some(serpiff_core::server_file::SERP_API + 998));
    let out = h.serp(&clone, &["session", "open", "feature"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(stderr(&out).contains("does not match"), "{}", stderr(&out));
    assert_eq!(h.opened.load(Ordering::SeqCst), 0);
}

#[test]
fn completion_offers_nothing_for_a_different_api() {
    let h = Harness::start(ServerKind::Serve, None);
    h.insert_repo("/x/alpha", "o", "alpha");
    let (_keep, clone) = clone_with_feature();
    let words = ["repo", "remove", ""];
    let c = h.complete(&clone, &words);
    assert!(names(&c).contains(&"alpha"), "{c:?}");
    for api in [None, Some(serpiff_core::server_file::SERP_API + 998)] {
        set_api(&h, api);
        // `complete_in` also asserts that stderr stays empty.
        let c = h.complete(&clone, &words);
        assert!(!names(&c).contains(&"alpha"), "{api:?}: {c:?}");
    }
}

// ---- serp worktree (docs/design.md §62) ----

/// A linked worktree of `clone` at `<parent>/<name>` on `branch` (created with `-b` when `new`).
fn linked_worktree(clone: &Path, parent: &Path, name: &str, branch: &str, new: bool) -> PathBuf {
    let path = parent.join(name);
    let path_str = path.to_str().unwrap();
    if new {
        run(
            clone,
            &["worktree", "add", "-q", "-b", branch, path_str, "main"],
        );
    } else {
        run(clone, &["worktree", "add", "-q", path_str, branch]);
    }
    plain_canon(&path)
}

fn clone_dir_name(clone: &Path) -> String {
    clone.file_name().unwrap().to_string_lossy().into_owned()
}

#[test]
fn worktree_add_list_and_remove() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let clone_name = clone_dir_name(&clone);

    // The repository's own clone is the first row, with no session yet.
    let out = h.serp(&clone, &["worktree", "list"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let lines: Vec<String> = stdout(&out).lines().map(str::to_string).collect();
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(lines[0].starts_with("ID  REPO  NAME"), "{}", lines[0]);
    assert!(
        lines[1].starts_with(&format!("-   o/r   {clone_name}")),
        "{}",
        lines[1]
    );
    // `--json` has the sessions only: none yet.
    assert_eq!(
        json_out(&h.serp(&clone, &["worktree", "list", "--json"])),
        serde_json::json!([])
    );

    // A new worktree: the name comes from the branch. `--base main` needs no fetch.
    let out = h.serp(
        &clone,
        &["worktree", "add", "noi/fix-login", "--base", "main"],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(stderr(&out).trim_end(), "Creating the worktree…");
    let created = stdout(&out);
    let dest = h.home.path().join("develop/r/noi-fix-login");
    assert!(
        created.starts_with("Created worktree noi-fix-login (noi/fix-login): ")
            && created
                .trim_end()
                .ends_with(&native("develop/r/noi-fix-login")),
        "{created}"
    );
    assert!(dest.join("a.txt").exists());

    // The list: the clone's row first, then the worktree; `--json` is the session as is.
    let out = h.serp(&clone, &["worktree", "list"]);
    let text = stdout(&out);
    let rows: Vec<&str> = text.lines().skip(1).collect();
    assert_eq!(rows.len(), 2, "{text}");
    assert!(rows[0].contains(&clone_name), "{text}");
    assert!(
        rows[1].contains("noi-fix-login") && rows[1].contains("noi/fix-login"),
        "{text}"
    );
    let json = json_out(&h.serp(&clone, &["worktree", "list", "--json", "--repo", "r"]));
    assert_eq!(json.as_array().unwrap().len(), 1, "{json}");
    assert_eq!(json[0]["develop"], true);
    assert_eq!(json[0]["kind"]["name"], "noi/fix-login");

    // The branch is already in a worktree: it is the one used (Issue #1129), not a failure.
    let out = h.serp(
        &clone,
        &["worktree", "add", "noi/fix-login", "--base", "main"],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stdout(&out).starts_with("Already exists: worktree noi-fix-login (noi/fix-login): "),
        "{}",
        stdout(&out)
    );
    // The name is already taken.
    let out = h.serp(
        &clone,
        &[
            "worktree",
            "add",
            "other",
            "--name",
            "noi-fix-login",
            "--base",
            "main",
        ],
    );
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains(&native("develop/r/noi-fix-login already exists")),
        "{}",
        stderr(&out)
    );

    // The clone itself is not removed.
    let out = h.serp(&clone, &["worktree", "remove", "main"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains("cannot be removed"),
        "{}",
        stderr(&out)
    );

    // An uncommitted file: refused, and `--force` goes on.
    write_file(&dest, "scratch.txt", "x\n");
    let out = h.serp(&clone, &["worktree", "remove", "noi-fix-login"]);
    assert_eq!(out.status.code(), Some(1));
    let err = stderr(&out);
    assert!(
        err.contains("has uncommitted changes") && err.contains("--force"),
        "{err}"
    );
    assert!(dest.exists());
    let out = h.serp(&clone, &["worktree", "remove", "noi/fix-login", "--force"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(
        stdout(&out).trim_end(),
        "Removed worktree noi-fix-login (noi/fix-login)"
    );
    assert!(!dest.exists());
    // Its commits are in `main`, so the branch went with it.
    let branches = Command::new("git")
        .args(["branch", "--list", "noi/fix-login"])
        .current_dir(&clone)
        .output()
        .unwrap();
    assert!(stdout(&branches).trim().is_empty(), "{}", stdout(&branches));

    // An empty `--name` is a usage error.
    let out = h.serp(&clone, &["worktree", "add", "x", "--name", ""]);
    assert_eq!(out.status.code(), Some(2));
    // `--base` and `--name` are for a new branch.
    let out = h.serp(&clone, &["worktree", "add", "./x", "--base", "main"]);
    assert_eq!(out.status.code(), Some(2));
}

// Issue #1129: `worktree add <branch>` is decided by the server like the screen's Branch input.
#[test]
fn worktree_add_a_branch_that_exists() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    run(&clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    // A fetch of `origin` fails at once (the note is said), instead of reaching for the network.
    run(
        &clone,
        &["remote", "set-url", "origin", "/nonexistent/origin.git"],
    );

    // A local branch: a worktree is made from it (no `--base`, no new branch).
    let out = h.serp(&clone, &["worktree", "add", "feature"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stdout(&out).starts_with("Created worktree feature (feature): "),
        "{}",
        stdout(&out)
    );
    let dest = h.home.path().join("develop/r/feature");
    assert_eq!(
        std::fs::read_to_string(dest.join("a.txt")).unwrap(),
        "changed\n"
    );

    // A branch that is only at `origin/`: made from it, and it tracks the branch itself.
    run(
        &clone,
        &["update-ref", "refs/remotes/origin/remote-only", "feature"],
    );
    let out = h.serp(&clone, &["worktree", "add", "remote-only"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    // The fetch failed: the note is said, and the worktree is made from the ref at hand.
    assert!(
        stderr(&out).contains("origin/remote-only"),
        "{}",
        stderr(&out)
    );
    assert!(
        stdout(&out).starts_with("Created worktree remote-only (remote-only): "),
        "{}",
        stdout(&out)
    );
    assert!(h.home.path().join("develop/r/remote-only/a.txt").exists());

    // The branch is in a worktree (not made by serpiff) with no session: it is adopted, which
    // reads like `worktree add <path>`; the second time it is already there.
    let parent = TempDir::new().unwrap();
    let wt = linked_worktree(&clone, parent.path(), "plain-wt", "plain", true);
    for expected in [
        "Added worktree plain-wt (plain): ",
        "Already exists: worktree plain-wt (plain): ",
    ] {
        let out = h.serp(&clone, &["worktree", "add", "plain"]);
        assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
        assert!(stdout(&out).starts_with(expected), "{}", stdout(&out));
        assert!(stdout(&out).trim_end().ends_with(wt.to_str().unwrap()));
        // Nothing was fetched or made: no progress line.
        assert!(
            !stderr(&out).contains("Creating the worktree"),
            "{}",
            stderr(&out)
        );
    }
    // `--base` is not used for a branch that exists, and `--name` not for its worktree: said once.
    let out = h.serp(
        &clone,
        &["worktree", "add", "plain", "--base", "main", "--name", "x"],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let err = stderr(&out);
    assert!(
        err.contains("note: --base is not used") && err.contains("note: --name is not used"),
        "{err}"
    );
    let out = h.serp(
        &clone,
        &["worktree", "add", "plain", "--base", "main", "--json"],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(!stderr(&out).contains("note:"), "{}", stderr(&out));
    // The worktree of the branch the server made is the one used, not a failure.
    let out = h.serp(&clone, &["worktree", "add", "feature"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stdout(&out).starts_with("Already exists: worktree feature (feature): "),
        "{}",
        stdout(&out)
    );
}

#[test]
fn worktree_add_a_path_and_find_targets_by_path() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    // The default base of an adopted worktree's session.
    run(&clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let parent = TempDir::new().unwrap();
    let wt = linked_worktree(&clone, parent.path(), "feat-wt", "feature", false);
    let other = linked_worktree(&clone, parent.path(), "plain", "plain", true);

    // An existing worktree is added, and adding it again succeeds.
    let out = h.serp(&wt, &["worktree", "add", "."]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stdout(&out).starts_with("Added worktree feat-wt (feature): "),
        "{}",
        stdout(&out)
    );
    let out = h.serp(&clone, &["worktree", "add", wt.to_str().unwrap(), "--json"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(json_out(&out)["develop"], true);
    let out = h.serp(&clone, &["worktree", "add", wt.to_str().unwrap()]);
    assert!(
        stdout(&out).starts_with("Already exists: worktree feat-wt (feature): "),
        "{}",
        stdout(&out)
    );

    // A worktree that is not in the Develop list is not added by `remove`.
    let out = h.serp(&other, &["worktree", "remove"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains("is not in the Develop list. Add it with `serp worktree add "),
        "{}",
        stderr(&out)
    );
    let out = h.serp(&clone, &["worktree", "remove", "nope"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains("no worktree or branch `nope`"),
        "{}",
        stderr(&out)
    );

    // Without a target, the worktree of the current directory (also from a directory inside).
    std::fs::create_dir(wt.join("sub")).unwrap();
    let out = h.serp(&wt.join("sub"), &["worktree", "remove"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(
        stdout(&out).trim_end(),
        "Removed worktree feat-wt (feature)"
    );
    // An added worktree keeps its folder and its branch.
    assert!(
        stderr(&out).contains("note: only the session was removed"),
        "{}",
        stderr(&out)
    );
    assert!(wt.join("a.txt").exists());

    // The clone's own path is the default-branch row (made with `clone: true`).
    let out = h.serp(&clone, &["worktree", "add", "."]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stdout(&out).starts_with("Added worktree "),
        "{}",
        stdout(&out)
    );
    let rows = json_out(&h.serp(&clone, &["worktree", "list", "--json"]));
    assert_eq!(rows.as_array().unwrap().len(), 1, "{rows}");
    let out = h.serp(&clone, &["worktree", "add", "."]);
    assert!(
        stdout(&out).starts_with("Already exists: "),
        "{}",
        stdout(&out)
    );
}

#[test]
fn worktree_add_a_path_of_an_unregistered_repository_is_an_error() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    let parent = TempDir::new().unwrap();
    let wt = linked_worktree(&clone, parent.path(), "feat-wt", "feature", false);
    let out = h.serp(&wt, &["worktree", "add", "."]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains("is not in a registered repository. Run `serp repo add`"),
        "{}",
        stderr(&out)
    );
}

#[test]
fn worktree_remove_explains_a_locked_worktree_and_commits_in_no_branch() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let out = h.serp(&clone, &["worktree", "add", "noi/lock", "--base", "main"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let dest = h.home.path().join("develop/r/noi-lock");

    // Locked: not even `--force` removes it; the sentence says how to unlock.
    run(&clone, &["worktree", "lock", dest.to_str().unwrap()]);
    for args in [
        &["worktree", "remove", "noi-lock"][..],
        &["worktree", "remove", "noi-lock", "--force"][..],
    ] {
        let out = h.serp(&clone, args);
        assert_eq!(out.status.code(), Some(1));
        assert!(
            stderr(&out).contains("git worktree unlock "),
            "{}",
            stderr(&out)
        );
        assert!(dest.exists());
    }
    run(&clone, &["worktree", "unlock", dest.to_str().unwrap()]);

    // A detached HEAD with a commit that is in no branch.
    run(&dest, &["checkout", "-q", "--detach"]);
    write_file(&dest, "n.txt", "x\n");
    commit_all(&dest, "detached work");
    let out = h.serp(&clone, &["worktree", "remove", "noi-lock"]);
    assert_eq!(out.status.code(), Some(1));
    let err = stderr(&out);
    assert!(
        err.contains("commits that are in no branch") && err.contains("--force"),
        "{err}"
    );
    assert!(dest.exists());
    let out = h.serp(&clone, &["worktree", "remove", "noi-lock", "--force"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(!dest.exists());
}

#[test]
fn worktree_names_in_two_repositories_are_told_apart() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_k1, r) = clone_with_feature();
    let (_k2, s) = clone_with_feature();
    run(
        &s,
        &["remote", "set-url", "origin", "git@github.com:o/s.git"],
    );
    for clone in [&r, &s] {
        assert_eq!(h.serp(clone, &["repo", "add"]).status.code(), Some(0));
        let out = h.serp(clone, &["worktree", "add", "noi/fix", "--base", "main"]);
        assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    }
    let nowhere = h.home.path();

    // Nothing to go by: the candidates, by `<owner/name>/<name>`.
    let out = h.serp(nowhere, &["worktree", "remove", "noi-fix"]);
    assert_eq!(out.status.code(), Some(1));
    let err = stderr(&out);
    assert!(
        err.contains("matches more than one worktree; use --repo:"),
        "{err}"
    );
    assert!(
        err.contains("o/r/noi-fix") && err.contains("o/s/noi-fix"),
        "{err}"
    );
    assert!(h.home.path().join("develop/r/noi-fix").exists());
    assert!(h.home.path().join("develop/s/noi-fix").exists());

    // A path names its worktree; `--repo` of another repository is told, not "not in the list".
    let in_r = h.home.path().join("develop/r/noi-fix");
    let out = h.serp(
        nowhere,
        &["worktree", "remove", in_r.to_str().unwrap(), "--repo", "s"],
    );
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains("is a worktree of o/r, not of s"),
        "{}",
        stderr(&out)
    );

    // `--repo` resolves it, and so does the current directory's repository.
    let out = h.serp(nowhere, &["worktree", "remove", "noi-fix", "--repo", "s"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(!h.home.path().join("develop/s/noi-fix").exists());
    assert!(in_r.exists());
    let out = h.serp(&r, &["worktree", "remove", "noi-fix"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(!in_r.exists());
}

#[test]
fn worktree_open_asks_the_app_for_the_develop_mode() {
    let h = Harness::start(ServerKind::App, None);
    // The clone's directory name must not start with `.` (a temp dir's does): that reads as a path.
    let (_keep, tmp_clone) = clone_with_feature();
    let parent = TempDir::new().unwrap();
    let clone = parent.path().join("proj");
    std::fs::rename(&tmp_clone, &clone).unwrap();
    let clone = plain_canon(&clone);
    run(&clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let clone_name = clone_dir_name(&clone);
    assert_eq!(clone_name, "proj");

    // The clone's row has no session: `open` makes it, then opens it in the Develop mode.
    let out = h.serp(&clone, &["worktree", "open"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim_end(), "Opening in serpiff (Develop)…");
    let id = idle_open_session(&h).expect("the session to switch to");
    assert_eq!(open_state(&h)["mode"], "develop");
    let rows = json_out(&h.serp(&clone, &["worktree", "list", "--json"]));
    assert_eq!(rows.as_array().unwrap().len(), 1, "{rows}");
    assert_eq!(rows[0]["id"].as_i64(), Some(id));
    assert!(taken_cli_errors(&h).is_empty());
    // The same row by its branch and by its name.
    for target in ["main", clone_name.as_str()] {
        let out = h.serp(&clone, &["worktree", "open", target]);
        assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
        assert_eq!(idle_open_session(&h), Some(id));
    }

    // `add --open` creates and opens it in the Develop mode.
    let out = h.serp(
        &clone,
        &["worktree", "add", "feat/x", "--base", "main", "--open"],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stdout(&out).contains("Created worktree feat-x (feat/x): "),
        "{}",
        stdout(&out)
    );
    assert!(
        stdout(&out)
            .trim_end()
            .ends_with("Opening in serpiff (Develop)…"),
        "{}",
        stdout(&out)
    );
    let new_id = idle_open_session(&h).expect("the new worktree");
    assert_ne!(new_id, id);
    assert_eq!(open_state(&h)["mode"], "develop");
    // `session open` still opens a Develop session in the Review mode.
    let out = h.serp(
        &clone,
        &["session", "open", &new_id.to_string(), "--type", "id"],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(idle_open_session(&h), Some(new_id));
    assert_eq!(open_state(&h)["mode"], "review");
}

#[test]
fn worktree_failures_are_shown_in_the_app_for_open() {
    let h = Harness::start(ServerKind::App, None);
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));

    // A creation that fails (the directory exists): exit 1 and the app's dialog, once.
    std::fs::create_dir_all(h.home.path().join("develop/r/feature")).unwrap();
    let out = h.serp(
        &clone,
        &["worktree", "add", "feature", "--base", "main", "--open"],
    );
    assert_eq!(out.status.code(), Some(1));
    let errors = taken_cli_errors(&h);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0]["target"], "feature");
    // What `serp` printed, after its progress line.
    assert!(
        stderr(&out)
            .trim_end()
            .ends_with(errors[0]["message"].as_str().unwrap()),
        "{}",
        stderr(&out)
    );
    assert!(
        errors[0]["message"]
            .as_str()
            .unwrap()
            .contains(&native("develop/r/feature already exists"))
    );

    // So does a target that is not in the list; without `--open` nothing is sent.
    let out = h.serp(&clone, &["worktree", "open", "nope"]);
    assert_eq!(out.status.code(), Some(1));
    let out2 = h.serp(&clone, &["worktree", "remove", "nope"]);
    assert_eq!(out2.status.code(), Some(1));
    let errors = taken_cli_errors(&h);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0]["target"], "nope");
    assert_eq!(h.opened.load(Ordering::SeqCst), 0);
}

#[test]
fn worktree_completion_offers_names_repos_and_origin_branches() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    run(&clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    run(
        &clone,
        &["update-ref", "refs/remotes/origin/feature", "feature"],
    );
    run(
        &clone,
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ],
    );
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let out = h.serp(&clone, &["worktree", "add", "noi/fix", "--base", "main"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let only = |c: Vec<Candidate>| -> Vec<Candidate> {
        c.into_iter().filter(|(v, _)| !v.starts_with('-')).collect()
    };

    // `<target>`: the worktrees' names, described by `<repo> · <branch>`.
    for cmd in ["open", "remove"] {
        let c = only(h.complete(&clone, &["worktree", cmd, ""]));
        assert_eq!(c.len(), 2, "{cmd}: {c:?}");
        assert_eq!(help_of(&c, "noi-fix"), "r · noi/fix");
        let c = only(h.complete(&clone, &["worktree", cmd, "noi"]));
        assert_eq!(names(&c), ["noi-fix"]);
    }
    // `--repo` is read: another repository leaves none.
    let other = h.insert_repo("/nonexistent/other", "p", "elsewhere");
    assert!(other > 0);
    let c = only(h.complete(&clone, &["worktree", "open", "--repo", "elsewhere", ""]));
    assert!(c.is_empty(), "{c:?}");
    // `--repo` and `--base`.
    let c = h.complete(&clone, &["worktree", "add", "--repo", ""]);
    assert!(
        names(&c).contains(&"r") && names(&c).contains(&"elsewhere"),
        "{c:?}"
    );
    let c = h.complete(&clone, &["worktree", "add", "x", "--base", ""]);
    let mut got = names(&c);
    got.sort();
    assert_eq!(got, ["origin/feature", "origin/main"]);
    let c = h.complete(&clone, &["worktree", "add", "x", "--base", "origin/f"]);
    assert_eq!(names(&c), ["origin/feature"]);
    // With `--repo`, the branches are the repository's, wherever `serp` is.
    let c = h.complete(
        h.home.path(),
        &["worktree", "add", "x", "--repo", "r", "--base", "origin/f"],
    );
    assert_eq!(names(&c), ["origin/feature"]);
}

// ---- serp worktree --prompt-file / chat (docs/design.md §65) ----

/// A fake `claude` in `dir`: like the real one it says `init` only after the first message, and
/// records that message in `<dir>/stdin`.
#[cfg(unix)]
fn fake_claude(dir: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join("claude");
    let body = r##"#!/bin/sh
printf '%s\n' "$@" >> '@D@/argv'
IFS= read -r line
printf '%s\n' "$line" >> '@D@/stdin'
printf '%s\n' '{"type":"system","subtype":"init","session_id":"fake-claude","model":"fake-model","permissionMode":"acceptEdits","cwd":"/x"}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":0.1,"result":"ok"}'
while IFS= read -r line; do :; done
"##;
    std::fs::write(&path, body.replace("@D@", &dir.display().to_string())).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

/// A fake `claude` that ends after the first message with nothing but a reason.
#[cfg(unix)]
fn failing_claude(dir: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join("claude");
    std::fs::write(
        &path,
        "#!/bin/sh\nIFS= read -r line\necho 'claude: not logged in' >&2\nexit 3\n",
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

/// `serp` with `input` on its standard input.
fn serp_with_stdin(home: &Path, cwd: &Path, args: &[&str], input: &str) -> Output {
    use std::io::Write;
    use std::process::Stdio;
    let mut child = Command::new(env!("CARGO_BIN_EXE_serp"))
        .args(args)
        .current_dir(cwd)
        .env("SERPIFF_HOME", home)
        .env("SERPIFF_NO_AUTOSTART", "1")
        .env_remove("SERPIFF_BOT_ID")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

#[cfg(unix)]
fn recorded_prompts(dir: &Path) -> String {
    std::fs::read_to_string(dir.join("stdin")).unwrap_or_default()
}

#[cfg(unix)]
#[test]
fn worktree_add_with_a_prompt_file_starts_claude() {
    let scripts = TempDir::new().unwrap();
    let h = Harness::start_claude(&fake_claude(scripts.path()));
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let prompt = scripts.path().join("prompt.md");
    std::fs::write(&prompt, "do the first thing\n").unwrap();

    // A file: the creation line, then the Claude line; `Starting Claude…` goes to stderr.
    let out = h.serp(
        &clone,
        &[
            "worktree",
            "add",
            "noi/one",
            "--base",
            "main",
            "--prompt-file",
            prompt.to_str().unwrap(),
            "--model",
            "sonnet",
            "--mode",
            "plan",
            "--effort",
            "high",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(
        stderr(&out).trim_end(),
        "Creating the worktree…\nStarting Claude…"
    );
    let text = stdout(&out);
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 2, "{text}");
    assert!(lines[0].starts_with("Created worktree noi-one (noi/one): "));
    assert_eq!(
        lines[1],
        "Started Claude (fake-model, acceptEdits): fake-claude"
    );
    assert!(recorded_prompts(scripts.path()).contains("do the first thing"));
    // What was asked for reached `claude` as its arguments (the fake answers with other values).
    let argv: Vec<String> = std::fs::read_to_string(scripts.path().join("argv"))
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect();
    let value_of = |flag: &str| {
        let i = argv
            .iter()
            .position(|a| a == flag)
            .unwrap_or_else(|| panic!("{flag}: {argv:?}"));
        argv[i + 1].clone()
    };
    assert_eq!(value_of("--model"), "sonnet");
    assert_eq!(value_of("--permission-mode"), "plan");
    assert_eq!(value_of("--effort"), "high");

    // Standard input, with `--json`: the creation's response with `claude`.
    let out = serp_with_stdin(
        h.home.path(),
        &clone,
        &[
            "worktree",
            "add",
            "noi/two",
            "--base",
            "main",
            "--prompt-file",
            "-",
            "--json",
        ],
        "from stdin",
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("Starting Claude…"),
        "{}",
        stderr(&out)
    );
    let json = json_out(&out);
    assert_eq!(json["develop"], true, "{json}");
    assert_eq!(json["kind"]["name"], "noi/two");
    assert_eq!(
        json["claude"],
        serde_json::json!({
            "session_id": "fake-claude",
            "model": "fake-model",
            "permission_mode": "acceptEdits",
        })
    );
    assert!(json.get("claude_error").is_none());
    assert!(recorded_prompts(scripts.path()).contains("from stdin"));
    // Without `--effort` the second one starts with the default (medium).
    let argv = std::fs::read_to_string(scripts.path().join("argv")).unwrap();
    let lines: Vec<&str> = argv.lines().collect();
    let efforts: Vec<&str> = lines
        .iter()
        .enumerate()
        .filter(|(_, a)| **a == "--effort")
        .map(|(i, _)| lines[i + 1])
        .collect();
    assert_eq!(efforts, ["high", "medium"], "{argv}");
}

#[test]
fn model_mode_and_effort_need_a_prompt_file_and_are_checked_first() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    for flag in [
        ["--model", "opus"],
        ["--mode", "plan"],
        ["--effort", "high"],
    ] {
        let mut args = vec!["worktree", "add", "noi/x", "--base", "main"];
        args.extend(flag);
        let out = h.serp(&clone, &args);
        assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
        assert!(
            stderr(&out).contains("--model, --mode and --effort go with --prompt-file"),
            "{}",
            stderr(&out)
        );
    }
    // Wrong values and an unreadable or empty prompt: usage errors / failures before any request.
    let out = h.serp(
        &clone,
        &[
            "worktree",
            "add",
            "x",
            "--prompt-file",
            "p",
            "--mode",
            "nope",
        ],
    );
    assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
    assert!(stderr(&out).contains("invalid --mode value `nope`"));
    for cmd in [["worktree", "add", "x"], ["worktree", "chat", "x"]] {
        let mut args = cmd.to_vec();
        args.extend(["--prompt-file", "p", "--effort", "ultra"]);
        let out = h.serp(&clone, &args);
        assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
        assert!(
            stderr(&out)
                .contains("invalid --effort value `ultra`: one of low, medium, high, xhigh, max"),
            "{}",
            stderr(&out)
        );
    }
    let out = h.serp(
        &clone,
        &[
            "worktree",
            "add",
            "x",
            "--prompt-file",
            "p",
            "--model",
            "-x",
        ],
    );
    assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
    let out = h.serp(&clone, &["worktree", "chat", "x"]);
    assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
}

#[test]
fn an_unreadable_empty_or_too_large_prompt_creates_nothing() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let dir = TempDir::new().unwrap();
    let empty = dir.path().join("empty");
    std::fs::write(&empty, " \n").unwrap();
    let big = dir.path().join("big");
    std::fs::write(&big, "x".repeat(256 * 1024 + 1)).unwrap();
    for (file, want) in [
        ("/nonexistent/prompt", "cannot read the prompt from"),
        (empty.to_str().unwrap(), "is empty"),
        (big.to_str().unwrap(), "is larger than 256 KiB"),
    ] {
        let out = h.serp(
            &clone,
            &[
                "worktree",
                "add",
                "noi/none",
                "--base",
                "main",
                "--prompt-file",
                file,
            ],
        );
        assert_eq!(out.status.code(), Some(1), "{file}");
        assert!(stderr(&out).contains(want), "{file}: {}", stderr(&out));
        assert_eq!(stdout(&out), "");
        assert!(!h.home.path().join("develop/r/noi-none").exists());
    }
    assert_eq!(
        json_out(&h.serp(&clone, &["worktree", "list", "--json"])),
        serde_json::json!([])
    );
}

#[cfg(unix)]
#[test]
fn a_failed_start_keeps_the_worktree_and_says_how_to_try_again() {
    let scripts = TempDir::new().unwrap();
    let h = Harness::start_claude(&failing_claude(scripts.path()));
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let prompt = scripts.path().join("prompt.md");
    std::fs::write(&prompt, "go\n").unwrap();
    let file = prompt.to_str().unwrap();

    let out = h.serp(
        &clone,
        &[
            "worktree",
            "add",
            "noi/a",
            "--base",
            "main",
            "--prompt-file",
            file,
        ],
    );
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    // The creation is reported; the failure and the way to retry go to stderr.
    assert!(stdout(&out).starts_with("Created worktree noi-a (noi/a): "));
    let err = stderr(&out);
    assert!(
        err.contains("could not start Claude: Claude exited before it started (")
            && err.contains("not logged in"),
        "{err}"
    );
    assert!(
        err.contains("serp worktree chat noi-a --prompt-file <file>"),
        "{err}"
    );
    assert!(h.home.path().join("develop/r/noi-a").exists());

    // `--json`: the creation's response with `claude_error`, and exit 1.
    let out = h.serp(
        &clone,
        &[
            "worktree",
            "add",
            "noi/b",
            "--base",
            "main",
            "--prompt-file",
            file,
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    let json = json_out(&out);
    assert_eq!(json["kind"]["name"], "noi/b", "{json}");
    assert_eq!(json["claude_error"]["code"], "claude_exited");
    assert!(
        json["claude_error"]["message"]
            .as_str()
            .unwrap()
            .starts_with("could not start Claude: "),
        "{json}"
    );
    assert!(json.get("claude").is_none());

    // `chat` fails with the same sentence and no worktree is touched.
    let out = h.serp(
        &clone,
        &["worktree", "chat", "noi-a", "--prompt-file", file],
    );
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(stdout(&out), "");
    assert!(
        stderr(&out).contains("could not start Claude"),
        "{}",
        stderr(&out)
    );
}

#[test]
fn a_server_without_a_startup_token_cannot_start_claude() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let dir = TempDir::new().unwrap();
    let prompt = dir.path().join("p");
    std::fs::write(&prompt, "go").unwrap();
    let out = h.serp(
        &clone,
        &[
            "worktree",
            "add",
            "noi/t",
            "--base",
            "main",
            "--prompt-file",
            prompt.to_str().unwrap(),
        ],
    );
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains("without a startup token"),
        "{}",
        stderr(&out)
    );
}

#[cfg(unix)]
#[test]
fn worktree_chat_starts_claude_in_a_worktree_and_in_the_default_branch_row() {
    let scripts = TempDir::new().unwrap();
    let h = Harness::start_claude(&fake_claude(scripts.path()));
    let (_keep, clone) = clone_with_feature();
    // The clone's own session takes `origin/main` as its base.
    run(&clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let out = h.serp(&clone, &["worktree", "add", "noi/c", "--base", "main"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let prompt = scripts.path().join("p");
    std::fs::write(&prompt, "chat prompt").unwrap();
    let file = prompt.to_str().unwrap();

    // A worktree by name.
    let out = h.serp(
        &clone,
        &[
            "worktree",
            "chat",
            "noi-c",
            "--prompt-file",
            file,
            "--effort",
            "low",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert_eq!(stderr(&out).trim_end(), "Starting Claude…");
    assert_eq!(
        stdout(&out).trim_end(),
        "Started Claude (fake-model, acceptEdits): fake-claude"
    );
    assert!(recorded_prompts(scripts.path()).contains("chat prompt"));
    let argv = std::fs::read_to_string(scripts.path().join("argv")).unwrap();
    assert!(argv.contains("--effort\nlow\n"), "{argv}");
    // Claude is running there now: a second start is refused, and the sentence says so.
    let out = h.serp(
        &clone,
        &["worktree", "chat", "noi-c", "--prompt-file", file],
    );
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stderr(&out).contains("could not start Claude: Claude is already running in this worktree"),
        "{}",
        stderr(&out)
    );
    // Starting again cannot help while it runs: no way to retry is suggested.
    assert!(
        !stderr(&out).contains("serp worktree chat"),
        "{}",
        stderr(&out)
    );

    // The default-branch row has no session: it is made, then Claude starts. `--json`.
    let sessions = |h: &Harness| {
        json_out(&h.serp(&clone, &["worktree", "list", "--json"]))
            .as_array()
            .unwrap()
            .len()
    };
    assert_eq!(sessions(&h), 1);
    let out = h.serp(
        &clone,
        &[
            "worktree",
            "chat",
            "main",
            "--prompt-file",
            file,
            "--json",
            "--model",
            "haiku",
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let json = json_out(&out);
    assert_eq!(sessions(&h), 2);
    let list = json_out(&h.serp(&clone, &["worktree", "list", "--json"]));
    let clone_session = list
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["kind"]["name"] == "main")
        .unwrap();
    assert_eq!(json["session_id"], clone_session["id"], "{json}");
    assert_eq!(
        json["claude"],
        serde_json::json!({
            "session_id": "fake-claude",
            "model": "fake-model",
            "permission_mode": "acceptEdits",
        })
    );

    // A worktree that is not in the Develop list is refused.
    let out = h.serp(&clone, &["worktree", "chat", "nope", "--prompt-file", file]);
    assert_eq!(out.status.code(), Some(1));
    assert!(stderr(&out).contains("no worktree or branch `nope`"));
}

#[test]
fn model_mode_and_effort_are_completed() {
    let h = Harness::start(ServerKind::Serve, None);
    let dir = TempDir::new().unwrap();
    for cmd in ["add", "chat"] {
        let c = h.complete(dir.path(), &["worktree", cmd, "--model", ""]);
        assert_eq!(names(&c), ["fable", "opus", "sonnet", "haiku"], "{cmd}");
        let c = h.complete(dir.path(), &["worktree", cmd, "--mode", ""]);
        assert_eq!(
            names(&c),
            [
                "default",
                "acceptEdits",
                "plan",
                "auto",
                "dontAsk",
                "bypassPermissions"
            ],
            "{cmd}"
        );
        let c = h.complete(dir.path(), &["worktree", cmd, "--mode", "a"]);
        assert_eq!(names(&c), ["acceptEdits", "auto"], "{cmd}");
        let c = h.complete(dir.path(), &["worktree", cmd, "--effort", ""]);
        assert_eq!(
            names(&c),
            ["low", "medium", "high", "xhigh", "max"],
            "{cmd}"
        );
        let c = h.complete(dir.path(), &["worktree", cmd, "--effort", "x"]);
        assert_eq!(names(&c), ["xhigh"], "{cmd}");
    }
    // `chat <target>` is the same as `open`'s.
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let c = h.complete(&clone, &["worktree", "chat", ""]);
    let targets: Vec<_> = c.iter().filter(|(v, _)| !v.starts_with('-')).collect();
    assert_eq!(targets.len(), 1, "{c:?}");
    assert_eq!(targets[0].1.as_deref(), Some("r · main"));
}

#[test]
fn a_prompt_from_standard_input_must_not_be_empty() {
    let h = Harness::start(ServerKind::Serve, None);
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let out = serp_with_stdin(
        h.home.path(),
        &clone,
        &[
            "worktree",
            "add",
            "noi/e",
            "--base",
            "main",
            "--prompt-file",
            "-",
        ],
        "",
    );
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("the prompt in standard input is empty"),
        "{}",
        stderr(&out)
    );
    assert!(!h.home.path().join("develop/r/noi-e").exists());
}

#[test]
fn a_mistyped_prompt_file_does_not_need_serpiff_to_run() {
    // No server at all: the file is found first (exit 1, not 3).
    let home = TempDir::new().unwrap();
    let out = serp_in(
        home.path(),
        home.path(),
        &["worktree", "chat", "x", "--prompt-file", "/nonexistent/p"],
    );
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(
        // The language is the OS's: there is no server to say it.
        stderr(&out).contains("/nonexistent/p"),
        "{}",
        stderr(&out)
    );
}

#[cfg(unix)]
#[test]
fn add_path_with_a_prompt_starts_claude_and_chat_json_failure_prints_nothing() {
    let scripts = TempDir::new().unwrap();
    let h = Harness::start_claude(&fake_claude(scripts.path()));
    let (_keep, clone) = clone_with_feature();
    run(&clone, &["update-ref", "refs/remotes/origin/main", "main"]);
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let wts = TempDir::new().unwrap();
    let wt = linked_worktree(&clone, wts.path(), "wt-feature", "feature", false);
    let prompt = scripts.path().join("p");
    std::fs::write(&prompt, "for the path").unwrap();
    let out = h.serp(
        &clone,
        &[
            "worktree",
            "add",
            wt.to_str().unwrap(),
            "--prompt-file",
            prompt.to_str().unwrap(),
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let text = stdout(&out);
    let lines: Vec<&str> = text.lines().collect();
    assert!(
        lines[0].starts_with("Added worktree wt-feature (feature): "),
        "{text}"
    );
    assert_eq!(
        lines[1],
        "Started Claude (fake-model, acceptEdits): fake-claude"
    );
    assert!(recorded_prompts(scripts.path()).contains("for the path"));

    // A failing start with `chat --json`: nothing on stdout, exit 1.
    let failing = TempDir::new().unwrap();
    let h2 = Harness::start_claude(&failing_claude(failing.path()));
    assert_eq!(h2.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    assert_eq!(
        h2.serp(&clone, &["worktree", "add", "noi/j", "--base", "main"])
            .status
            .code(),
        Some(0)
    );
    let out = h2.serp(
        &clone,
        &[
            "worktree",
            "chat",
            "noi-j",
            "--prompt-file",
            prompt.to_str().unwrap(),
            "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(stdout(&out), "");
    assert!(stderr(&out).contains("could not start Claude"));
}

#[cfg(unix)]
#[test]
fn add_open_with_a_failed_start_still_opens_and_reports_the_failure() {
    let scripts = TempDir::new().unwrap();
    let h = Harness::start_full(
        ServerKind::App,
        Some("tok"),
        true,
        UiLanguage::En,
        Some(failing_claude(scripts.path()).display().to_string()),
    );
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let prompt = scripts.path().join("p");
    std::fs::write(&prompt, "go").unwrap();
    let out = h.serp(
        &clone,
        &[
            "worktree",
            "add",
            "noi/op",
            "--base",
            "main",
            "--open",
            "--prompt-file",
            prompt.to_str().unwrap(),
        ],
    );
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    let text = stdout(&out);
    let lines: Vec<&str> = text.lines().collect();
    assert!(
        lines[0].starts_with("Created worktree noi-op (noi/op): "),
        "{text}"
    );
    assert_eq!(lines[1], "Opening in serpiff (Develop)…", "{text}");
    let err = stderr(&out);
    assert!(err.contains("could not start Claude"), "{err}");
    assert!(
        err.contains("serp worktree chat noi-op --prompt-file <file>"),
        "{err}"
    );
    // The worktree did open: the app is not told that opening failed.
    assert_eq!(
        taken_cli_errors_with(&h, Some("tok")),
        Vec::<serde_json::Value>::new()
    );
}

// ---- SERPIFF_BOT_ID (docs/design.md §80) ----

/// `serp` as run from a bot's `claude`: with `SERPIFF_BOT_ID` set to `bot_id`.
#[cfg(unix)]
fn serp_as_bot(h: &Harness, cwd: &Path, args: &[&str], bot_id: &str) -> Output {
    Command::new(env!("CARGO_BIN_EXE_serp"))
        .args(args)
        .current_dir(cwd)
        .env("SERPIFF_HOME", h.home.path())
        .env("SERPIFF_NO_AUTOSTART", "1")
        .env("SERPIFF_BOT_ID", bot_id)
        .output()
        .unwrap()
}

/// Makes a bot (a row and its chat) in the harness's database and gives its id. The folder
/// the row names is one that cannot exist: the harness does not move the bots' root, so the
/// server's report run (`WorkerReporter`) would look for it under the real `~/serpiff/bots`, and a
/// folder there would be rewritten and run in. With none, the run only waits and retries.
#[cfg(unix)]
fn make_bot(h: &Harness, name: &str) -> i64 {
    let folder = format!(
        "cli-test-no-such-folder-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let db = serpiff_core::store::Store::open(&h.home.path().join("data/serpiff.db")).unwrap();
    match db.create_bot(name, &folder).unwrap() {
        serpiff_core::store::BotCreateOutcome::Created { bot, .. } => bot.id.0,
        _ => panic!("the bot was not made"),
    }
}

#[cfg(unix)]
fn bot_prompt_file(dir: &Path) -> String {
    let prompt = dir.join("bot-prompt.md");
    std::fs::write(&prompt, "do the work\n").unwrap();
    prompt.to_str().unwrap().to_string()
}

#[cfg(unix)]
#[test]
fn a_bot_that_is_gone_is_told_in_notes_and_a_real_one_is_named_in_the_first_message() {
    let scripts = TempDir::new().unwrap();
    let h = Harness::start_claude(&fake_claude(scripts.path()));
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let file = bot_prompt_file(scripts.path());
    let sentence =
        "bot_id 4242 is not a bot (it may have been deleted): nobody will be told when this stops";

    // `add`, for humans: the sentence on stderr, not in the output.
    let out = serp_as_bot(
        &h,
        &clone,
        &[
            "worktree",
            "add",
            "noi/b1",
            "--base",
            "main",
            "--prompt-file",
            &file,
        ],
        "4242",
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    assert!(stderr(&out).contains(sentence), "{}", stderr(&out));
    assert!(!stdout(&out).contains("4242"), "{}", stdout(&out));

    // `chat --json`: in `claude.notes`, with the keys beside it unchanged.
    let out = h.serp(&clone, &["worktree", "add", "noi/b2", "--base", "main"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let out = serp_as_bot(
        &h,
        &clone,
        &[
            "worktree",
            "chat",
            "noi-b2",
            "--prompt-file",
            &file,
            "--json",
        ],
        "4242",
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let json: serde_json::Value = serde_json::from_str(&stdout(&out)).unwrap();
    assert_eq!(json["claude"]["notes"], serde_json::json!([sentence]));

    // The report cannot be handed over (the bot has no folder); only the first message is read here.
    // A bot that exists: no note, and the first message ends with the line naming it.
    let bot = make_bot(&h, "Ann");
    let out = h.serp(&clone, &["worktree", "add", "noi/b3", "--base", "main"]);
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let out = serp_as_bot(
        &h,
        &clone,
        &[
            "worktree",
            "chat",
            "noi-b3",
            "--prompt-file",
            &file,
            "--json",
        ],
        &bot.to_string(),
    );
    assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
    let json: serde_json::Value = serde_json::from_str(&stdout(&out)).unwrap();
    // No notes: the `claude` object keeps its three keys.
    let keys: Vec<&String> = json["claude"].as_object().unwrap().keys().collect();
    assert_eq!(keys.len(), 3, "{json}");
    assert!(json["claude"].get("notes").is_none());
    let asked = recorded_prompts(scripts.path());
    assert!(
        asked.contains("[serpiff: the bot \\\"Ann\\\" asked for this work."),
        "{asked}"
    );
}

#[cfg(unix)]
#[test]
fn a_value_that_is_no_bot_id_is_said_once_and_the_conversation_starts_without_it() {
    let scripts = TempDir::new().unwrap();
    let h = Harness::start_claude(&fake_claude(scripts.path()));
    let (_keep, clone) = clone_with_feature();
    assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
    let file = bot_prompt_file(scripts.path());
    for (i, value) in ["abc", "0", "-2"].iter().enumerate() {
        let branch = format!("noi/v{i}");
        let out = serp_as_bot(
            &h,
            &clone,
            &[
                "worktree",
                "add",
                &branch,
                "--base",
                "main",
                "--prompt-file",
                &file,
            ],
            value,
        );
        assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
        let err = stderr(&out);
        let says: Vec<&str> = err
            .lines()
            .filter(|l| l.contains("SERPIFF_BOT_ID"))
            .collect();
        assert_eq!(
            says,
            [format!(
                "note: SERPIFF_BOT_ID={value} cannot be read as a bot id, so nobody will be told when this conversation stops"
            )
            .as_str()],
            "{err}"
        );
        assert!(!err.contains("bot_id "), "{err}");
    }
    assert!(!recorded_prompts(scripts.path()).contains("asked for this work"));
}

#[test]
fn session_url_prints_only_the_url_without_opening_anything() {
    for (kind, token, expect_token) in [
        (ServerKind::Serve, Some("tok"), "&token=tok"),
        (ServerKind::Serve, None, ""),
        (ServerKind::App, Some("tok"), "&token=tok"),
    ] {
        let h = Harness::start(kind, token);
        let (_keep, clone) = clone_with_feature();
        assert_eq!(h.serp(&clone, &["repo", "add"]).status.code(), Some(0));
        let repo_id = json_out(&h.serp(&clone, &["repo", "list", "--json"]))[0]["id"]
            .as_i64()
            .unwrap();
        let id = h.insert_session(repo_id, branch_kind("feature"), None);
        let port = server_file::read(&h.server_file()).unwrap().unwrap().port;
        let base = format!("http://127.0.0.1:{port}/?session={id}");

        let out = h.serp(&clone, &["session", "url", "feature"]);
        assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
        assert_eq!(stdout(&out), format!("{base}{expect_token}\n"));
        assert_eq!(stderr(&out), "");

        let out = h.serp(&clone, &["session", "url", "feature", "--review-only"]);
        assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
        assert_eq!(stdout(&out), format!("{base}&only=review{expect_token}\n"));

        let out = h.serp(&clone, &["session", "url", &id.to_string(), "--type", "id"]);
        assert_eq!(out.status.code(), Some(0), "{}", stderr(&out));
        assert_eq!(stdout(&out), format!("{base}{expect_token}\n"));

        // The exact stdout above shows the URL is printed rather than handed
        // to the app's open path; the open hook must not have run either.
        assert_eq!(h.opened.load(std::sync::atomic::Ordering::SeqCst), 0);

        let out = h.serp(&clone, &["session", "url", "nope", "--type", "branch"]);
        assert_eq!(out.status.code(), Some(1));
        assert_eq!(stdout(&out), "");
        assert!(!stderr(&out).is_empty());
        let out = h.serp(&clone, &["session", "url", "main...feature"]);
        assert_eq!(out.status.code(), Some(2));
        assert_eq!(stdout(&out), "");
    }
}
