//! Integration test against a real `rust-analyzer` (Issue #164).
//!
//! Not `#[ignore]`: per docs/design.md §1 "共通ルール（Rust）" ("開発機で
//! 通ること" is the standard), same as `tests/gopls.rs`/`tests/tsc.rs` —
//! this skips gracefully (with an `eprintln!`, not a silent pass)
//! wherever `rust-analyzer`/`cargo` aren't both runnable, rather than
//! failing.
//!
//! Unlike gopls/tsc, rust-analyzer only reports itself usable through
//! `experimental/serverStatus` (docs/design.md §8 "準備中") — a hover asked
//! before it reaches `quiescent` can come back `null` even for a real
//! symbol (measured in that section). So this test's first `hover` call is
//! thrown away on purpose, purely to trigger the lazy spawn; every
//! assertion that actually checks a result happens only after
//! [`wait_for_quiescent`] confirms `LspState::Ready` (this crate's own
//! generic readiness tracking, folding in the notification — see
//! `crate::server`'s module doc) has actually been reached.

use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::json;
use serpiff_lsp::{LspConfig, LspServer, LspState};
use tempfile::TempDir;

/// Checks that both `rust-analyzer` and `cargo` are runnable, printing why
/// and returning `false` if not so a caller can skip early instead of
/// failing — same pattern as `tests/gopls.rs`'s `gopls_available`. `cargo`
/// is checked too because rust-analyzer shells out to it to load the
/// workspace, so a `rust-analyzer` with no `cargo` on `PATH` wouldn't tell
/// us anything about the client working correctly.
fn rust_analyzer_available() -> bool {
    for cmd in ["rust-analyzer", "cargo"] {
        match std::process::Command::new(cmd).arg("--version").output() {
            Ok(output) if output.status.success() => {}
            Ok(output) => {
                eprintln!(
                    "skipping rust-analyzer integration test: `{cmd} --version` exited with {}",
                    output.status
                );
                return false;
            }
            Err(e) => {
                eprintln!("skipping rust-analyzer integration test: `{cmd}` not runnable: {e}");
                return false;
            }
        }
    }
    true
}

/// Writes a tiny, dependency-free Cargo project: `main.rs` defines
/// `greet`, which calls `helper::shout` and, on the way, constructs a
/// tuple struct (`Greeting`) and an enum variant (`GreetError::Invalid`) —
/// added for Issue #164 stage 3 (docs/design.md §8 "Rust" → "Calls（§12）
/// への影響", §12 "Rust") so this test can assert against a REAL
/// rust-analyzer that those two constructions come back from
/// `callHierarchy/outgoingCalls` as `to.kind` `Struct`/`EnumMember`
/// respectively (`SymbolKind::is_constructor_like`'s whole reason to
/// exist). `helper.rs` defines `shout`. No `[dependencies]` at all — this
/// keeps `cargo check`/rust-analyzer's own indexing fast and, since
/// nothing needs fetching, independent of network access.
fn write_fixture_crate(dir: &Path) {
    std::fs::write(
        dir.join("Cargo.toml"),
        "[package]\nname = \"fixture\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    )
    .unwrap();
    std::fs::create_dir(dir.join("src")).unwrap();
    std::fs::write(
        dir.join("src/main.rs"),
        "mod helper;\n\n\
         /// A tuple struct `greet` constructs (Issue #164 stage 3 fixture, see\n\
         /// docs/design.md §8 Rust, Calls §12 への影響): rust-analyzer reports\n\
         /// this construction as an outgoing call whose `to.kind` is `Struct`.\n\
         struct Greeting(String);\n\
         \n\
         /// An enum `greet` constructs a variant of (same fixture): rust-analyzer\n\
         /// reports this construction as an outgoing call whose `to.kind` is\n\
         /// `EnumMember`.\n\
         enum GreetError {\n\
         \x20   Invalid(String),\n\
         }\n\
         \n\
         /// Greet returns a friendly greeting for name.\n\
         fn greet(name: &str) -> String {\n\
         \x20   let _greeting = Greeting(name.to_string());\n\
         \x20   let _err = GreetError::Invalid(name.to_string());\n\
         \x20   helper::shout(&format!(\"hello {name}\"))\n\
         }\n\
         \n\
         fn main() {\n\
         \x20   println!(\"{}\", greet(\"world\"));\n\
         }\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("src/helper.rs"),
        "/// Shout upper-cases s.\n\
         pub fn shout(s: &str) -> String {\n\
         \x20   s.to_uppercase()\n\
         }\n",
    )
    .unwrap();
}

/// Line/column of `greet`'s call to `helper::shout(...)` in `src/main.rs`:
/// 1-based line 19 is `    helper::shout(&format!("hello {name}"))`, and
/// `shout` starts at (0-based) char index 12 (`    helper::` is 12
/// characters).
const CALL_SITE_LINE: u32 = 19;
const CALL_SITE_CHAR: usize = 12;
const CALL_SITE_TEXT: &str = "    helper::shout(&format!(\"hello {name}\"))";

/// Line/column of `greet`'s own name in its declaration (1-based line 16:
/// `fn greet(name: &str) -> String {`, `greet` starting at char index 3) —
/// same reasoning as `tests/gopls.rs`'s `GREET_DECL_LINE`/`GREET_DECL_CHAR`:
/// `prepareCallHierarchy` resolves the symbol *at* the position given, so
/// it has to be on `greet`'s own name to ask "what does greet call".
const GREET_DECL_LINE: u32 = 16;
const GREET_DECL_CHAR: usize = 3;
const GREET_DECL_TEXT: &str = "fn greet(name: &str) -> String {";

/// Rust's own launch settings (docs/design.md §8 "起動の設定"), built here
/// by hand rather than through `serpiff-core`'s `LspManager` (this crate
/// doesn't depend on `serpiff-core`) — mirrors exactly what
/// `core::lsp::LspManager::apply_launch_settings` sets for Rust, since the
/// whole point of this test is to exercise those settings against a real
/// rust-analyzer. `cargo_target_dir` is inside the test's own tempdir, per
/// this module's own doc — never the real worktree, and never shared with
/// any other test.
fn configure_for_rust(config: &mut LspConfig, cargo_target_dir: &Path) {
    config.command = "rust-analyzer".to_string();
    config.initialization_options = Some(json!({
        "checkOnSave": false,
        "cachePriming": {"enable": false},
        "hover": {"memoryLayout": {"enable": false}},
    }));
    config.readiness_signal = Some(serpiff_lsp::ReadinessSignal::RustServerStatus);
    config.extra_env = vec![(
        "CARGO_TARGET_DIR".to_string(),
        cargo_target_dir.to_string_lossy().into_owned(),
    )];
}

/// Polls `server.state()` until it reaches [`LspState::Ready`] (this
/// crate's generic readiness tracking already folds `quiescent: false`
/// into [`LspState::Starting`] — docs/design.md §8 "準備中") or
/// [`LspState::Failed`] (a hard failure, worth failing the test loudly for
/// rather than spinning out the clock), panicking if `timeout` elapses
/// first.
async fn wait_for_quiescent(server: &LspServer, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        match server.state() {
            LspState::Ready => return,
            LspState::Failed => panic!(
                "rust-analyzer reported a failure while waiting for quiescent: {:?}",
                server.failure()
            ),
            state => {
                if Instant::now() >= deadline {
                    panic!(
                        "rust-analyzer did not reach quiescent within {timeout:?} (state: {state:?})"
                    );
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

#[tokio::test]
async fn hover_definition_and_outgoing_calls_against_real_rust_analyzer() {
    if !rust_analyzer_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    write_fixture_crate(dir.path());
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let cargo_target_dir = root.join("cargo-target");

    let mut config = LspConfig::new(root.clone());
    // Generous: a first-ever rust-analyzer run on this fixture may need to
    // build its own proc-macro server / discover the toolchain, on top of
    // the fixture's own (tiny, dependency-free) `cargo check`.
    config.initialize_timeout = Duration::from_secs(60);
    // With `cachePriming` off, the first request after quiescent waits for
    // rust-analyzer to analyse the file including std (docs/design.md §8
    // "Rust" → "起動の設定"): 1.4-2.3 s idle, but measured up to 28 s on a loaded
    // machine, past the 10 s default (Issue #713).
    config.request_timeout = Duration::from_secs(60);
    configure_for_rust(&mut config, &cargo_target_dir);
    let server = LspServer::new(config);

    assert_eq!(server.state(), LspState::Off);

    let main_rs = Path::new("src/main.rs");
    let call_pos = serpiff_lsp::position_from_char(CALL_SITE_LINE, CALL_SITE_CHAR, CALL_SITE_TEXT);

    let started = Instant::now();

    // Triggers the lazy spawn. Issue #164 review "a1": with
    // `readiness_signal` set, a fresh spawn stays `Starting`
    // until a real `experimental/serverStatus` notification confirms
    // `quiescent: true` — so THIS triggering request itself must be
    // rejected with `Unavailable`, never actually reach rust-analyzer (no
    // more racy `null`-vs-real-answer window).
    // Not airtight against a pathologically fast `quiescent: true` arriving
    // in the same instant (docs/design.md §8's own accepted looseness —
    // "その瞬間に来た要求だけは送られうる"), but every real run of this
    // fixture takes long enough past `initialize` for this to be reliable.
    match server.hover(main_rs, call_pos).await {
        Err(serpiff_lsp::Error::Unavailable(_)) => {}
        other => {
            panic!("expected the first request to be rejected as still starting, got {other:?}")
        }
    }

    wait_for_quiescent(&server, Duration::from_secs(60)).await;
    eprintln!(
        "rust-analyzer reached quiescent after {:?}",
        started.elapsed()
    );

    // hover over `shout` at the call site should mention its signature,
    // now that rust-analyzer is actually done indexing.
    let hover = server
        .hover(main_rs, call_pos)
        .await
        .expect("hover")
        .expect("rust-analyzer returned a hover for `shout`");
    assert!(
        hover.contents.contains("shout"),
        "hover contents didn't mention shout: {:?}",
        hover.contents
    );

    // definition of `shout` at the call site should land in src/helper.rs,
    // on its `pub fn shout` line (1-based line 2, 0-based line 1) — the
    // NAME's own range (docs/design.md §8: rust-analyzer answers with a
    // `LocationLink`, so `normalize_definition` uses `targetSelectionRange`
    // for this, not the whole declaration `targetRange`).
    let definitions = server
        .definition(main_rs, call_pos)
        .await
        .expect("definition");
    assert_eq!(
        definitions.len(),
        1,
        "expected exactly one definition, got {definitions:?}"
    );
    assert_eq!(definitions[0].path, Path::new("src/helper.rs"));
    assert_eq!(definitions[0].range.start.line, 1);
    // The fuller declaration range (including its doc comment) is carried
    // separately as `target_range`, per §12's narrowing mechanism.
    assert!(
        definitions[0].target_range.is_some(),
        "expected a LocationLink target_range: {definitions:?}"
    );

    // outgoing_calls from greet's own declaration should list shout in
    // helper.rs.
    let greet_decl_pos =
        serpiff_lsp::position_from_char(GREET_DECL_LINE, GREET_DECL_CHAR, GREET_DECL_TEXT);
    let calls = server
        .outgoing_calls(main_rs, greet_decl_pos)
        .await
        .expect("outgoing_calls");
    assert!(
        calls
            .iter()
            .any(|c| c.name == "shout" && c.location.path == Path::new("src/helper.rs")),
        "expected an outgoing call to shout in src/helper.rs, got {calls:?}"
    );
    let shout_call = calls
        .iter()
        .find(|c| c.name == "shout")
        .expect("shout call already asserted present above");
    assert!(
        !shout_call.from_ranges.is_empty(),
        "expected rust-analyzer to report at least one call site for shout, got {shout_call:?}"
    );

    // Issue #164 stage 3 (docs/design.md §8 "Rust" → "Calls（§12）への影響",
    // §12 "Rust"): a REAL rust-analyzer's raw (unfiltered — this crate
    // itself never drops anything; `serpiff-server`'s `calls` route does,
    // via `SymbolKind::is_constructor_like`) `outgoing_calls` for `greet`
    // reports the fixture crate's tuple-struct constructor call
    // (`Greeting(..)`) and enum-variant construction (`GreetError::
    // Invalid(..)`) with exactly the `to.kind` the filter keys on — pinned
    // per-name (not just "some Struct/EnumMember exists somewhere") so a
    // future fixture change can't silently swap which callee carries which
    // kind.
    let greeting_call = calls
        .iter()
        .find(|c| c.name == "Greeting")
        .unwrap_or_else(|| panic!("expected a Greeting(..) call in outgoing_calls, got {calls:?}"));
    assert_eq!(
        greeting_call.kind,
        serpiff_lsp::SymbolKind::Struct,
        "expected Greeting(..) to come back with kind Struct, got {greeting_call:?}"
    );
    let invalid_call = calls
        .iter()
        .find(|c| c.name == "Invalid")
        .unwrap_or_else(|| {
            panic!("expected a GreetError::Invalid(..) call in outgoing_calls, got {calls:?}")
        });
    assert_eq!(
        invalid_call.kind,
        serpiff_lsp::SymbolKind::EnumMember,
        "expected GreetError::Invalid(..) to come back with kind EnumMember, got {invalid_call:?}"
    );

    // `SymbolKind::is_constructor_like` itself is unit-tested against every
    // kind in crates/lsp/src/convert.rs; here it's enough to confirm
    // applying it to this REAL rust-analyzer output drops exactly these two
    // names (not e.g. `shout`, already asserted present above).
    let filtered: Vec<&str> = calls
        .iter()
        .filter(|c| !c.kind.is_constructor_like())
        .map(|c| c.name.as_str())
        .collect();
    assert!(
        !filtered.contains(&"Greeting") && !filtered.contains(&"Invalid"),
        "expected Greeting/Invalid to be gone after is_constructor_like filtering, got {filtered:?}"
    );

    // Issue #55 (docs/design.md §12 "呼び出し元（incoming）"): the callers of
    // `shout` (`pub fn shout` on 1-based line 2 of helper.rs, name at char 7)
    // are `greet`, with the call site on 0-based line 18 of main.rs.
    let shout_decl_pos = serpiff_lsp::position_from_char(2, 7, "pub fn shout(s: &str) -> String {");
    let callers = server
        .incoming_calls(Path::new("src/helper.rs"), shout_decl_pos)
        .await
        .expect("incoming_calls");
    let greet = callers
        .iter()
        .find(|c| c.name == "greet")
        .unwrap_or_else(|| panic!("expected greet among the callers of shout: {callers:?}"));
    assert_eq!(greet.location.path, Path::new("src/main.rs"));
    assert!(!greet.kind.is_file_like(), "{greet:?}");
    assert_eq!(greet.from_ranges.len(), 1, "{greet:?}");
    assert_eq!(greet.from_ranges[0].start.line, 18, "{greet:?}");

    eprintln!(
        "rust-analyzer integration (hover+definition+outgoing_calls) took {:?} total",
        started.elapsed()
    );

    server.stop().await;
    assert_eq!(server.state(), LspState::Off);
}

/// Issue #917 (docs/design.md §12 "使用箇所"): `references` of a constant, a
/// struct and a field, without the declaration itself. rust-analyzer returns
/// the `use` line even with `includeDeclaration: false`, which the server
/// removes by the unit's kind (`use`), so it is expected here.
#[tokio::test]
async fn references_against_real_rust_analyzer() {
    if !rust_analyzer_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    std::fs::write(
        dir.path().join("Cargo.toml"),
        "[package]\nname = \"fixture\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    )
    .unwrap();
    std::fs::create_dir(dir.path().join("src")).unwrap();
    std::fs::write(
        dir.path().join("src/shapes.rs"),
        "pub const LIMIT: u32 = 3;\n\n\
         pub struct Boxed {\n\
         \x20   pub size: u32,\n\
         }\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("src/main.rs"),
        "mod shapes;\n\
         use shapes::{Boxed, LIMIT};\n\
         \n\
         fn make() -> Boxed {\n\
         \x20   Boxed { size: LIMIT }\n\
         }\n\
         \n\
         fn main() {\n\
         \x20   let b = make();\n\
         \x20   println!(\"{}\", b.size + LIMIT);\n\
         }\n",
    )
    .unwrap();
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let cargo_target_dir = root.join("cargo-target");
    let mut config = LspConfig::new(root.clone());
    config.initialize_timeout = Duration::from_secs(60);
    config.request_timeout = Duration::from_secs(60);
    configure_for_rust(&mut config, &cargo_target_dir);
    let server = LspServer::new(config);

    let shapes = Path::new("src/shapes.rs");
    let pos = serpiff_lsp::position_from_char(1, 10, "pub const LIMIT: u32 = 3;");
    // Triggers the lazy spawn (rejected while starting), then waits.
    let _ = server.references(shapes, pos).await;
    wait_for_quiescent(&server, Duration::from_secs(60)).await;

    // (path, 0-based line), sorted: the order is rust-analyzer's own.
    let places = |locations: &[serpiff_lsp::Location]| {
        let mut places: Vec<(String, u32)> = locations
            .iter()
            .map(|l| (l.path.to_string_lossy().into_owned(), l.range.start.line))
            .collect();
        places.sort();
        places
    };

    // `LIMIT`: the `use` line (main.rs line 1) is there, the declaration
    // (shapes.rs line 0) is not.
    let uses = server.references(shapes, pos).await.expect("LIMIT");
    assert_eq!(
        places(&uses),
        vec![
            ("src/main.rs".to_string(), 1),
            ("src/main.rs".to_string(), 4),
            ("src/main.rs".to_string(), 9),
        ],
        "{uses:?}"
    );

    // `Boxed` (line 3 of shapes.rs, name at char 11): the `use`, the return
    // type and the literal.
    let pos = serpiff_lsp::position_from_char(3, 11, "pub struct Boxed {");
    let uses = server.references(shapes, pos).await.expect("Boxed");
    assert_eq!(
        places(&uses),
        vec![
            ("src/main.rs".to_string(), 1),
            ("src/main.rs".to_string(), 3),
            ("src/main.rs".to_string(), 4),
        ],
        "{uses:?}"
    );

    // `size`: the literal key and the read.
    let pos = serpiff_lsp::position_from_char(4, 8, "    pub size: u32,");
    let uses = server.references(shapes, pos).await.expect("size");
    assert_eq!(
        places(&uses),
        vec![
            ("src/main.rs".to_string(), 4),
            ("src/main.rs".to_string(), 9),
        ],
        "{uses:?}"
    );

    server.stop().await;
}

/// Kills the recorded pids when dropped, so a failing (or panicking)
/// [`stopping_kills_the_cargo_running_a_build_script`] never leaves a
/// `cargo` or a sleeping build script behind.
#[cfg(unix)]
struct KillOnDrop(Vec<i32>);

#[cfg(unix)]
impl Drop for KillOnDrop {
    fn drop(&mut self) {
        for pid in &self.0 {
            // SAFETY: `kill(2)` is safe with any pid; a gone process is just
            // an error return.
            unsafe {
                libc::kill(*pid, libc::SIGKILL);
            }
        }
    }
}

#[cfg(unix)]
fn pid_is_alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid, 0) == 0 }
}

/// Issue #277 (docs/design.md §8 "Rust" → "止めるときの子プロセス"):
/// rust-analyzer runs `cargo check` for build scripts, and stopping only
/// rust-analyzer leaves that `cargo` (and the build script it started)
/// running. The fixture's `build.rs` records its own pid and its parent's
/// (the `cargo`), then sleeps; `stop` must take both down.
#[cfg(unix)]
#[tokio::test]
async fn stopping_kills_the_cargo_running_a_build_script() {
    if !rust_analyzer_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    std::fs::write(
        root.join("Cargo.toml"),
        "[package]\nname = \"slowbuild\"\nversion = \"0.1.0\"\nedition = \"2021\"\nbuild = \"build.rs\"\n",
    )
    .unwrap();
    std::fs::create_dir(root.join("src")).unwrap();
    std::fs::write(root.join("src/lib.rs"), "pub fn f() {}\n").unwrap();
    std::fs::write(
        root.join("build.rs"),
        "fn main() {\n\
         \x20   let dir = std::path::PathBuf::from(std::env::var(\"CARGO_MANIFEST_DIR\").unwrap());\n\
         \x20   std::fs::write(dir.join(\"cargo.pid.tmp\"), std::os::unix::process::parent_id().to_string()).unwrap();\n\
         \x20   std::fs::rename(dir.join(\"cargo.pid.tmp\"), dir.join(\"cargo.pid\")).unwrap();\n\
         \x20   std::fs::write(dir.join(\"build.pid.tmp\"), std::process::id().to_string()).unwrap();\n\
         \x20   std::fs::rename(dir.join(\"build.pid.tmp\"), dir.join(\"build.pid\")).unwrap();\n\
         \x20   std::thread::sleep(std::time::Duration::from_secs(120));\n\
         }\n",
    )
    .unwrap();

    let mut config = LspConfig::new(root.clone());
    config.initialize_timeout = Duration::from_secs(60);
    configure_for_rust(&mut config, &root.join("cargo-target"));
    config.initialization_options = Some(json!({
        "checkOnSave": false,
        "cachePriming": {"enable": false},
    }));
    config.kill_descendants = true;
    let server = LspServer::new(config);

    // Any request triggers the lazy spawn (rejected as still starting).
    let _ = server
        .hover(
            Path::new("src/lib.rs"),
            serpiff_lsp::position_from_char(1, 8, "pub fn f() {}"),
        )
        .await;

    // Wait for the build script to have started, with a generous bound for
    // a busy machine (the fixture itself builds in a moment).
    let mut cleanup = KillOnDrop(Vec::new());
    let read_pid = |name: &str| -> Option<i32> {
        std::fs::read_to_string(root.join(name))
            .ok()?
            .trim()
            .parse()
            .ok()
    };
    let deadline = Instant::now() + Duration::from_secs(120);
    let (cargo_pid, build_pid) = loop {
        if let (Some(cargo), Some(build)) = (read_pid("cargo.pid"), read_pid("build.pid")) {
            break (cargo, build);
        }
        assert!(
            Instant::now() < deadline,
            "the build script never ran under rust-analyzer (state: {:?})",
            server.state()
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    cleanup.0 = vec![cargo_pid, build_pid];
    eprintln!("cargo {cargo_pid}, build script {build_pid}");
    assert!(pid_is_alive(cargo_pid) && pid_is_alive(build_pid));
    // The recorded parent really is the `cargo` rust-analyzer started.
    let comm = std::process::Command::new("ps")
        .args(["-o", "comm=", "-p", &cargo_pid.to_string()])
        .output()
        .expect("ps");
    let comm = String::from_utf8_lossy(&comm.stdout);
    assert!(comm.contains("cargo"), "build script's parent: {comm:?}");

    let started = Instant::now();
    server.stop().await;
    let took = started.elapsed();
    assert!(took < Duration::from_secs(10), "stop took {took:?}");

    // Both gone within 5 seconds of the stop returning, and none back over
    // the following seconds.
    let gone_by = Instant::now() + Duration::from_secs(5);
    while pid_is_alive(cargo_pid) || pid_is_alive(build_pid) {
        assert!(
            Instant::now() < gone_by,
            "still alive after stop: cargo {} build script {}",
            pid_is_alive(cargo_pid),
            pid_is_alive(build_pid)
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let watch_until = Instant::now() + Duration::from_secs(3);
    while Instant::now() < watch_until {
        assert!(!pid_is_alive(cargo_pid) && !pid_is_alive(build_pid));
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}
