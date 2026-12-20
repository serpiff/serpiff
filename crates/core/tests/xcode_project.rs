//! Integration test against a real Xcode and `sourcekit-lsp` (Issue #276,
//! docs/design.md §8 "Swift" → "Xcode のプロジェクト"): a small iOS app
//! (`tests/fixtures/xcode_demo`: an app target and two local SwiftPM packages,
//! the second depending on the first) is built by `xcodebuild`, and
//! sourcekit-lsp, started on the compilation database made from that build's
//! log, answers hover / definition / Calls across the app and the packages.
//! The fixture's `.xcodeproj` was generated with XcodeGen (not needed to run
//! this); the test copies it, so the worktree is a temporary directory.
//!
//! Skips (with a note on stderr) where Xcode, its first-launch setup or
//! `sourcekit-lsp` is not usable, like the other language servers'
//! integration tests do.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serpiff_core::config::LspServerConfig;
use serpiff_core::lsp::{LspLanguage, LspManager, LspManagerConfig, LspScope};
use serpiff_core::store::{RepoId, SessionId};
use serpiff_lsp::{LspState, Position};
use tempfile::TempDir;

/// Whether a real Xcode builds here: `xcode-select -p` names an app,
/// `xcodebuild -version` runs, and `sourcekit-lsp` runs.
fn xcode_available() -> bool {
    let selected = std::process::Command::new("xcode-select")
        .arg("-p")
        .output();
    let selected = match selected {
        Ok(output) if output.status.success() => String::from_utf8_lossy(&output.stdout)
            .trim_end()
            .to_string(),
        _ => {
            eprintln!("skipping Xcode project test: `xcode-select -p` failed");
            return false;
        }
    };
    if !selected.ends_with(".app/Contents/Developer") {
        eprintln!("skipping Xcode project test: {selected} is not an Xcode app");
        return false;
    }
    let version = std::process::Command::new("xcodebuild")
        .arg("-version")
        .output();
    if !version.is_ok_and(|output| output.status.success()) {
        eprintln!("skipping Xcode project test: `xcodebuild -version` failed");
        return false;
    }
    let lsp = std::process::Command::new("sourcekit-lsp")
        .arg("--help")
        .output();
    if !lsp.is_ok_and(|output| output.status.success()) {
        eprintln!("skipping Xcode project test: `sourcekit-lsp` not runnable");
        return false;
    }
    true
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

/// Every file and directory under `dir`, relative, sorted.
fn tree(dir: &Path) -> Vec<PathBuf> {
    fn walk(base: &Path, dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            out.push(path.strip_prefix(base).unwrap().to_path_buf());
            if path.is_dir() {
                walk(base, &path, out);
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, dir, &mut out);
    out.sort();
    out
}

/// The entries of the user's `~/Library/Developer/Xcode/DerivedData` named
/// `Demo-*` (the test project's name) made since `since`: none may appear --
/// every xcodebuild of the build gets the session's own `-derivedDataPath`.
/// Narrowed like this so that the user building something in Xcode while the
/// test runs does not fail it.
fn new_demo_derived_data(since: std::time::SystemTime) -> Vec<String> {
    let Ok(home) = std::env::var("HOME") else {
        return Vec::new();
    };
    std::fs::read_dir(Path::new(&home).join("Library/Developer/Xcode/DerivedData"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("Demo-"))
        .filter(|e| {
            e.metadata()
                .ok()
                .and_then(|m| m.created().or_else(|_| m.modified()).ok())
                .is_some_and(|made| made > since)
        })
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect()
}

fn server_config(command: &str) -> LspServerConfig {
    LspServerConfig {
        command: command.to_string(),
        args: Vec::new(),
        enabled: true,
        max_servers: 1,
    }
}

/// The position of the `occurrence`-th (0-based) `needle` in `text`,
/// `offset` characters into it. The sources are ASCII.
fn position_of(text: &str, needle: &str, offset: u32) -> Position {
    for (line, content) in text.lines().enumerate() {
        if let Some(column) = content.find(needle) {
            return Position {
                line: line as u32,
                character: column as u32 + offset,
            };
        }
    }
    panic!("{needle:?} not in the text");
}

#[tokio::test]
async fn hover_definition_and_calls_reach_the_packages_from_the_app() {
    if !xcode_available() {
        return;
    }
    let dir = TempDir::new().unwrap();
    let base = serpiff_lsp::canonical_path(dir.path());
    // Spaces everywhere xcodebuild writes a path the log then escapes: the
    // worktree's directory, the app's source directory, the data directory.
    let worktree = base.join("my dir").join("wt");
    let data = base.join("data dir");
    copy_dir(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/xcode_demo"),
        &worktree,
    );
    std::fs::rename(worktree.join("App"), worktree.join("My App")).unwrap();
    let pbxproj = worktree.join("Demo.xcodeproj/project.pbxproj");
    let text = std::fs::read_to_string(&pbxproj).unwrap();
    assert!(text.contains("path = App;"));
    std::fs::write(&pbxproj, text.replace("path = App;", "path = \"My App\";")).unwrap();
    let before = tree(&worktree);
    let started_at = std::time::SystemTime::now();

    let manager = LspManager::new(LspManagerConfig {
        enabled: true,
        go: server_config("gopls"),
        typescript: server_config("tsc"),
        rust: server_config("rust-analyzer"),
        kotlin: server_config("kotlin-lsp"),
        swift: server_config("sourcekit-lsp"),
        java: server_config("jdtls"),
        csharp: server_config("roslyn-language-server"),
        python: server_config("ty"),
        cpp: server_config("clangd"),
        perl: server_config("perl-lsp"),
        cargo_target_root: base.join("unused-cargo"),
        kotlin_system_path_root: base.join("unused-kotlin"),
        swiftpm_scratch_root: base.join("unused-swiftpm"),
        jdtls_data_root: base.join("unused-jdtls"),
        roslyn_artifacts_root: base.join("unused-csharp"),
        clangd_data_root: base.join("unused-cpp"),
        xcode_data_root: data.clone(),
        lsp_orphans_root: base.join("lsp-orphans"),
    });
    let server = manager
        .get(
            SessionId(1),
            LspScope::Head,
            &worktree,
            LspLanguage::Swift,
            RepoId(1),
        )
        .await;

    let app = Path::new("My App/DemoApp.swift");
    let app_text = std::fs::read_to_string(worktree.join(app)).unwrap();

    // The very first request starts the build, and answers `starting` at
    // once instead of waiting for it.
    let asked = Instant::now();
    let first = server
        .hover(app, position_of(&app_text, "Counter(start", 0))
        .await;
    assert!(
        matches!(first, Err(serpiff_lsp::Error::Unavailable(_))),
        "{first:?}"
    );
    assert!(
        asked.elapsed() < Duration::from_secs(5),
        "{:?}",
        asked.elapsed()
    );
    assert_eq!(server.state(), LspState::Starting);

    let started = Instant::now();
    while server.state() != LspState::Ready {
        assert_ne!(server.state(), LspState::Failed, "{:?}", server.failure());
        assert!(
            started.elapsed() < Duration::from_secs(600),
            "not ready after {:?}",
            started.elapsed()
        );
        // Requests meanwhile are answered at once as well.
        let asked = Instant::now();
        let _ = server
            .definition(app, position_of(&app_text, "Counter(start", 0))
            .await;
        assert!(asked.elapsed() < Duration::from_secs(5));
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    eprintln!("ready after {:?}", started.elapsed());

    // The database and the build are the session's, not the worktree's.
    let session_dir = data.join("1");
    assert!(session_dir.join("compile_commands.json").is_file());
    assert!(session_dir.join("build.log").is_file());
    assert!(session_dir.join("dd").is_dir());
    // No file is written. xcodebuild does leave empty directories for Swift
    // packages (`.swiftpm/xcode` in each local package,
    // `xcshareddata/swiftpm/configuration` in the project's workspace):
    // invisible to git (2026-10-12 measurement; the design doc's "writes
    // nothing" is about files), so only files are compared.
    let after = tree(&worktree);
    let files = |paths: &[PathBuf]| -> Vec<PathBuf> {
        paths
            .iter()
            .filter(|p| worktree.join(p).is_file())
            .cloned()
            .collect()
    };
    assert_eq!(files(&after), files(&before), "no file was written");

    // App -> package B: hover and definition.
    let hover = server
        .hover(app, position_of(&app_text, "Counter(start", 0))
        .await
        .unwrap()
        .expect("a hover for Counter");
    eprintln!("hover: {:?}", hover.contents);
    assert!(hover.contents.contains("Counter"), "{}", hover.contents);
    let definition = server
        .definition(app, position_of(&app_text, "Counter(start", 0))
        .await
        .unwrap();
    assert!(
        definition
            .iter()
            .any(|l| l.path == Path::new("Packages/FeatureB/Sources/FeatureB/Counter.swift")),
        "{definition:?}"
    );
    // App -> package A.
    let definition = server
        .definition(app, position_of(&app_text, "greet(name", 0))
        .await
        .unwrap();
    assert!(
        definition
            .iter()
            .any(|l| l.path == Path::new("Packages/FeatureA/Sources/FeatureA/Greeter.swift")),
        "{definition:?}"
    );
    // Package B -> package A.
    let counter = Path::new("Packages/FeatureB/Sources/FeatureB/Counter.swift");
    let counter_text = std::fs::read_to_string(worktree.join(counter)).unwrap();
    let definition = server
        .definition(counter, position_of(&counter_text, "greet(name", 0))
        .await
        .unwrap();
    assert!(
        definition
            .iter()
            .any(|l| l.path == Path::new("Packages/FeatureA/Sources/FeatureA/Greeter.swift")),
        "{definition:?}"
    );
    // Calls: the app's `makeTitle` reaches into both packages.
    let calls = server
        .outgoing_calls(app, position_of(&app_text, "makeTitle()", 0))
        .await
        .unwrap();
    let callee_files: Vec<&Path> = calls.iter().map(|c| c.location.path.as_path()).collect();
    eprintln!("calls: {callee_files:?}");
    assert!(
        callee_files
            .iter()
            .any(|p| p.ends_with("FeatureA/Sources/FeatureA/Greeter.swift")),
        "{callee_files:?}"
    );
    assert!(
        callee_files
            .iter()
            .any(|p| p.ends_with("FeatureB/Sources/FeatureB/Counter.swift")),
        "{callee_files:?}"
    );

    // Nothing of the build went to the user's DerivedData.
    assert_eq!(
        new_demo_derived_data(started_at),
        Vec::<String>::new(),
        "an xcodebuild used the default DerivedData"
    );

    // Deleting the session stops the server and removes what the build left.
    manager.stop(SessionId(1)).await;
    assert!(
        !session_dir.exists(),
        "the build directory goes with the session"
    );
}

/// A request that arrives while the build is running does not wait, and a
/// stop in the middle kills the build with everything it started.
#[tokio::test]
async fn stopping_during_the_build_ends_it_and_removes_the_directory() {
    if !xcode_available() {
        return;
    }
    let dir = TempDir::new().unwrap();
    let base = serpiff_lsp::canonical_path(dir.path());
    let worktree = base.join("wt");
    let data = base.join("data");
    copy_dir(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/xcode_demo"),
        &worktree,
    );
    let manager = LspManager::new(LspManagerConfig {
        enabled: true,
        go: server_config("gopls"),
        typescript: server_config("tsc"),
        rust: server_config("rust-analyzer"),
        kotlin: server_config("kotlin-lsp"),
        swift: server_config("sourcekit-lsp"),
        java: server_config("jdtls"),
        csharp: server_config("roslyn-language-server"),
        python: server_config("ty"),
        cpp: server_config("clangd"),
        perl: server_config("perl-lsp"),
        cargo_target_root: base.join("unused-cargo"),
        kotlin_system_path_root: base.join("unused-kotlin"),
        swiftpm_scratch_root: base.join("unused-swiftpm"),
        jdtls_data_root: base.join("unused-jdtls"),
        roslyn_artifacts_root: base.join("unused-csharp"),
        clangd_data_root: base.join("unused-cpp"),
        xcode_data_root: data.clone(),
        lsp_orphans_root: base.join("lsp-orphans"),
    });
    let server = manager
        .get(
            SessionId(2),
            LspScope::Head,
            &worktree,
            LspLanguage::Swift,
            RepoId(1),
        )
        .await;
    server.ensure_started().await.expect("started");
    assert_eq!(server.state(), LspState::Starting);
    // Let the build get going (the log appears when xcodebuild starts).
    let log = data.join("2/build.log");
    let started = Instant::now();
    while !log.is_file() {
        assert!(
            started.elapsed() < Duration::from_secs(60),
            "no build started"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // ... and stop it once xcodebuild has started its build service (it
    // lives for the whole build, however fast the machine is, unlike the
    // compilers). `/var/…` and `/private/var/…` are the same place: the
    // unique name of the temporary directory is what identifies the build.
    let needle = dir
        .path()
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let started = Instant::now();
    let descendants = loop {
        let list = processes();
        let root = list
            .iter()
            .find(|p| p.command.contains("build-for-testing") && p.command.contains(&needle))
            .map(|p| p.pid);
        if let Some(root) = root {
            let below = descendants_of(&list, root);
            if !below.is_empty() {
                break below;
            }
        }
        assert!(
            started.elapsed() < Duration::from_secs(120),
            "xcodebuild never started a child"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    manager.stop(SessionId(2)).await;
    assert_eq!(server.state(), LspState::Off);
    assert!(!data.join("2").exists());
    // Nothing keeps writing into it afterwards, and no process of the build
    // is left: neither what was below xcodebuild, nor anything with the
    // DerivedData path in its arguments (swift-frontend and the like).
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert!(!data.join("2").exists(), "a build kept writing");
    let list = processes();
    let left: Vec<&Process> = list
        .iter()
        .filter(|p| descendants.contains(&p.pid) || p.command.contains(&needle))
        .collect();
    assert!(left.is_empty(), "processes left behind: {left:?}");
}

#[derive(Debug)]
struct Process {
    pid: u32,
    ppid: u32,
    command: String,
}

fn processes() -> Vec<Process> {
    let output = std::process::Command::new("ps")
        .args(["-wwaxo", "pid=,ppid=,command="])
        .output()
        .unwrap();
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let (pid, rest) = line.trim_start().split_once(char::is_whitespace)?;
            let (ppid, command) = rest.trim_start().split_once(char::is_whitespace)?;
            Some(Process {
                pid: pid.parse().ok()?,
                ppid: ppid.parse().ok()?,
                command: command.trim_start().to_string(),
            })
        })
        .collect()
}

/// Every process below `root` (children, their children, …).
fn descendants_of(list: &[Process], root: u32) -> Vec<u32> {
    let mut found = vec![root];
    let mut i = 0;
    while i < found.len() {
        let parent = found[i];
        for p in list.iter().filter(|p| p.ppid == parent) {
            if !found.contains(&p.pid) {
                found.push(p.pid);
            }
        }
        i += 1;
    }
    found.remove(0);
    found
}
