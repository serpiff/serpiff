//! Integration test against a real `sourcekit-lsp` (Issue #246,
//! docs/design.md §8 "Swift").
//!
//! Not `#[ignore]`: per docs/design.md §1 "共通ルール（Rust）" ("開発機で
//! 通ること" is the standard), same as `tests/gopls.rs`/`tests/tsc.rs`/
//! `tests/rust_analyzer.rs` — this skips gracefully (with an `eprintln!`,
//! not a silent pass) wherever `sourcekit-lsp --help` doesn't run.
//!
//! The launch settings mirror `core::lsp::LspManager`'s Swift ones:
//! `--scratch-path` outside the package, `didOpen` before the first request
//! into a file (sourcekit-lsp answers `-32001 No language service`
//! otherwise), `workspace/synchronize {"index": true}` as the readiness
//! request (until it answers, cross-module hover/definition are `null` and
//! Calls `[]`), and widening its zero-width ranges to the name.

use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::json;
use serpiff_lsp::{Error, LspConfig, LspServer, LspState, Position, ReadinessRequest};
use tempfile::TempDir;

fn sourcekit_lsp_available() -> bool {
    // Issue #246 review "b6"/re-review "c4": on macOS without the Command
    // Line Tools, `/usr/bin/sourcekit-lsp` (the xcrun shim) would pop up an
    // install dialog — when that's what `sourcekit-lsp` resolves to, check
    // for a developer directory first.
    let is_shim = serpiff_lsp::find_command("sourcekit-lsp")
        .is_some_and(|path| path.parent() == Some(Path::new("/usr/bin")));
    if cfg!(target_os = "macos") && is_shim {
        let has_developer_dir = std::process::Command::new("xcode-select")
            .arg("-p")
            .output()
            .is_ok_and(|output| output.status.success());
        if !has_developer_dir {
            eprintln!("skipping sourcekit-lsp integration test: `xcode-select -p` failed");
            return false;
        }
    }
    match std::process::Command::new("sourcekit-lsp")
        .arg("--help")
        .output()
    {
        Ok(output) if output.status.success() => true,
        Ok(output) => {
            eprintln!(
                "skipping sourcekit-lsp integration test: `sourcekit-lsp --help` exited with {}",
                output.status
            );
            false
        }
        Err(e) => {
            eprintln!("skipping sourcekit-lsp integration test: `sourcekit-lsp` not runnable: {e}");
            false
        }
    }
}

const PACKAGE_SWIFT: &str = "// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: \"Demo\",
    targets: [
        .target(name: \"Core\"),
        .executableTarget(name: \"App\", dependencies: [\"Core\"]),
    ]
)
";

const SHAPES_SWIFT: &str = "/// A shape that can report its area.
public protocol Shape {
    func area() -> Double
}

/// A 2D point.
public struct Point {
    public var x: Double
    public var y: Double

    /// Creates a point.
    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }

    /// Distance from the origin.
    public var length: Double {
        (x * x + y * y).squareRoot()
    }
}

public struct Square: Shape {
    public let side: Double
    public init(side: Double) { self.side = side }
    public func area() -> Double { side * side }
}

/// Sums areas of any shapes.
public func totalArea(_ shapes: [any Shape]) -> Double {
    var sum = 0.0
    for s in shapes {
        sum += s.area()
    }
    return sum
}
";

const MAIN_SWIFT: &str = "import Core

func run() {
    let p = Point(x: 1, y: 2)
    let shapes: [any Shape] = [Square(side: 3), Square(side: 4)]
    print(totalArea(shapes))
    print(totalArea([]))
    print(p.length, p.x)
}

run()
";

fn write_package(dir: &Path) {
    std::fs::write(dir.join("Package.swift"), PACKAGE_SWIFT).unwrap();
    std::fs::create_dir_all(dir.join("Sources/Core")).unwrap();
    std::fs::create_dir_all(dir.join("Sources/App")).unwrap();
    std::fs::write(dir.join("Sources/Core/Shapes.swift"), SHAPES_SWIFT).unwrap();
    std::fs::write(dir.join("Sources/App/main.swift"), MAIN_SWIFT).unwrap();
}

/// The LSP position of the `occurrence`-th (0-based) `needle` in `text`,
/// `offset` chars into it.
fn position_of(text: &str, needle: &str, occurrence: usize, offset: usize) -> Position {
    let mut seen = 0;
    for (index, line) in text.lines().enumerate() {
        let mut from = 0;
        while let Some(found) = line[from..].find(needle) {
            let byte = from + found;
            if seen == occurrence {
                let char_idx = line[..byte].chars().count() + offset;
                return serpiff_lsp::position_from_char(index as u32 + 1, char_idx, line);
            }
            seen += 1;
            from = byte + needle.len();
        }
    }
    panic!("{needle:?} #{occurrence} not found");
}

fn range_text(text: &str, range: serpiff_lsp::Range) -> String {
    assert_eq!(
        range.start.line, range.end.line,
        "single-line range expected"
    );
    let line = text.lines().nth(range.start.line as usize).unwrap();
    let start = serpiff_lsp::char_index_from_position(range.start, line);
    let end = serpiff_lsp::char_index_from_position(range.end, line);
    line.chars().skip(start).take(end - start).collect()
}

fn swift_config(root: &Path, scratch: &Path) -> LspConfig {
    let mut config = LspConfig::new(root.to_path_buf());
    config.command = "sourcekit-lsp".to_string();
    config.args = vec![
        "--scratch-path".to_string(),
        scratch.to_string_lossy().into_owned(),
    ];
    config.open_documents_language_id = Some("swift".to_string());
    config.readiness_request = Some(ReadinessRequest {
        method: "workspace/synchronize".to_string(),
        params: json!({"index": true}),
        timeout: Duration::from_secs(600),
    });
    config.kill_process_tree = true;
    config.widen_empty_ranges = true;
    config.initialize_timeout = Duration::from_secs(60);
    config.request_timeout = Duration::from_secs(30);
    config
}

async fn wait_for_ready(server: &LspServer, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        match server.state() {
            LspState::Ready => return,
            LspState::Failed => panic!("sourcekit-lsp failed: {:?}", server.failure()),
            state => {
                if Instant::now() >= deadline {
                    panic!("sourcekit-lsp not ready within {timeout:?} (state: {state:?})");
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

#[tokio::test]
async fn hover_definition_and_outgoing_calls_against_real_sourcekit_lsp() {
    if !sourcekit_lsp_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("pkg");
    std::fs::create_dir(&root).unwrap();
    write_package(&root);
    let scratch = base.join("scratch");
    let server = LspServer::new(swift_config(&root, &scratch));

    let main_swift = Path::new("Sources/App/main.swift");
    let shapes_swift = Path::new("Sources/Core/Shapes.swift");
    let started = Instant::now();

    // The spawn stays `Starting` until `workspace/synchronize` answers, so
    // the request that triggers it never reaches sourcekit-lsp (it would
    // answer `null` for a cross-module symbol that isn't indexed yet).
    let total_area_call = position_of(MAIN_SWIFT, "totalArea(shapes", 0, 0);
    match server.hover(main_swift, total_area_call).await {
        Err(serpiff_lsp::Error::Unavailable(_)) => {}
        other => panic!("expected the first request to be rejected as starting, got {other:?}"),
    }
    assert_eq!(server.state(), LspState::Starting);
    wait_for_ready(&server, Duration::from_secs(180)).await;
    eprintln!("sourcekit-lsp ready after {:?}", started.elapsed());

    // hover across modules (answered only because `didOpen` went out first).
    let hover = server
        .hover(main_swift, total_area_call)
        .await
        .expect("hover")
        .expect("a hover for totalArea");
    assert!(
        hover
            .contents
            .contains("```swift\nfunc totalArea(_ shapes: [any Shape]) -> Double\n```"),
        "{:?}",
        hover.contents
    );
    assert!(
        hover.contents.contains("Sums areas of any shapes."),
        "{:?}",
        hover.contents
    );

    // An initializer call's hover lists the type and the init.
    let point_call = position_of(MAIN_SWIFT, "Point(x: 1", 0, 0);
    let hover = server
        .hover(main_swift, point_call)
        .await
        .expect("hover")
        .expect("a hover for Point(...)");
    assert!(
        hover.contents.starts_with("## Multiple results"),
        "{:?}",
        hover.contents
    );

    // definition across modules: a plain Location, widened to the name.
    let definitions = server
        .definition(main_swift, total_area_call)
        .await
        .expect("definition");
    assert_eq!(definitions.len(), 1, "{definitions:?}");
    assert_eq!(definitions[0].path, shapes_swift);
    assert_eq!(definitions[0].target_range, None);
    let expected = position_of(SHAPES_SWIFT, "totalArea", 0, 0);
    assert_eq!(definitions[0].range.start, expected);
    assert_eq!(range_text(SHAPES_SWIFT, definitions[0].range), "totalArea");

    // Calls from `run` (cross-module callees).
    let run_decl = position_of(MAIN_SWIFT, "run()", 0, 0);
    let calls = server
        .outgoing_calls(main_swift, run_decl)
        .await
        .expect("outgoing_calls");
    let names: Vec<&str> = calls.iter().map(|c| c.name.as_str()).collect();
    eprintln!("outgoing calls from run: {names:?}");

    let total_area: Vec<_> = calls.iter().filter(|c| c.name == "totalArea(_:)").collect();
    assert!(!total_area.is_empty(), "{names:?}");
    for call in &total_area {
        assert_eq!(call.location.path, shapes_swift);
        assert_eq!(range_text(SHAPES_SWIFT, call.selection), "totalArea");
        assert_eq!(
            call.from_ranges.len(),
            1,
            "one element per call site: {call:?}"
        );
    }
    // Two call sites, two elements (merged by the server's `calls` route,
    // not here).
    assert_eq!(total_area.len(), 2, "{names:?}");

    let square_init = calls
        .iter()
        .find(|c| c.name == "Square.init(side:)")
        .unwrap_or_else(|| panic!("expected Square.init(side:), got {names:?}"));
    assert_eq!(range_text(SHAPES_SWIFT, square_init.selection), "init");

    // A computed property's getter points at its `{` — left un-widened.
    let length = calls
        .iter()
        .find(|c| c.name == "Point.getter:length")
        .unwrap_or_else(|| panic!("expected Point.getter:length, got {names:?}"));
    assert_eq!(length.selection.start, length.selection.end);
    let line = SHAPES_SWIFT
        .lines()
        .nth(length.selection.start.line as usize)
        .unwrap();
    let brace = serpiff_lsp::char_index_from_position(length.selection.start, line);
    assert_eq!(line.chars().nth(brace), Some('{'), "{line:?}");
    // A stored property's getter points at its name — widened.
    let x = calls
        .iter()
        .find(|c| c.name == "Point.getter:x")
        .unwrap_or_else(|| panic!("expected Point.getter:x, got {names:?}"));
    assert_eq!(range_text(SHAPES_SWIFT, x.selection), "x");

    // Calls within one module, from a file not opened yet.
    let total_area_decl = position_of(SHAPES_SWIFT, "totalArea", 0, 0);
    let calls = server
        .outgoing_calls(shapes_swift, total_area_decl)
        .await
        .expect("outgoing_calls");
    let area = calls
        .iter()
        .find(|c| c.name == "Shape.area()")
        .unwrap_or_else(|| panic!("expected Shape.area(), got {calls:?}"));
    assert_eq!(area.location.path, shapes_swift);
    assert_eq!(range_text(SHAPES_SWIFT, area.selection), "area");

    // Issue #55 (docs/design.md §12 "呼び出し元（incoming）"): the callers of
    // `totalArea` are `run`, reported once per call site (merged by the
    // server's `callers` route, not here), at `run`'s name in main.swift.
    let callers = server
        .incoming_calls(shapes_swift, total_area_decl)
        .await
        .expect("incoming_calls");
    let names: Vec<&str> = callers.iter().map(|c| c.name.as_str()).collect();
    eprintln!("incoming calls of totalArea: {names:?}");
    assert!(!callers.is_empty(), "{callers:?}");
    for caller in &callers {
        assert_eq!(caller.name, "run()", "{callers:?}");
        assert_eq!(caller.location.path, main_swift);
        assert!(!caller.kind.is_file_like(), "{caller:?}");
        assert_eq!(range_text(MAIN_SWIFT, caller.selection), "run");
        assert!(!caller.from_ranges.is_empty(), "{caller:?}");
    }
    let sites: usize = callers.iter().map(|c| c.from_ranges.len()).sum();
    assert_eq!(sites, 2, "two call sites of totalArea in run: {callers:?}");

    server.stop().await;
    assert_eq!(server.state(), LspState::Off);

    // `--scratch-path` kept SwiftPM's build products out of the package.
    assert!(
        !root.join(".build").exists(),
        "the worktree must not get a .build/"
    );
    assert!(scratch.exists(), "the scratch path should have been used");
    eprintln!("sourcekit-lsp integration took {:?}", started.elapsed());
}

/// docs/design.md §8 "Swift" → "起動の設定": `Package.swift` in a
/// subdirectory (`swift-lsp/`, like noi/serpiff-examples) with `rootUri`
/// still at the worktree root. `core::lsp::LspManager` then also lists the
/// package directory in `workspaceFolders`; without it sourcekit-lsp finds
/// no package at startup — `workspace/synchronize` answers at once (ready
/// before anything is indexed) and the first file opened (the executable
/// target's `main.swift`) answers `-32001 No language service` (measured).
#[tokio::test]
async fn package_in_a_subdirectory_is_indexed_before_ready() {
    if !sourcekit_lsp_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("wt");
    let package = root.join("swift-lsp");
    std::fs::create_dir_all(&package).unwrap();
    write_package(&package);
    let scratch = base.join("scratch-subdir");
    let mut config = swift_config(&root, &scratch);
    let folders = vec![root.clone(), package.clone()];
    config.workspace_folders_resolver = Some(std::sync::Arc::new(move || folders.clone()));
    let server = LspServer::new(config);

    let main_swift = Path::new("swift-lsp/Sources/App/main.swift");
    let shapes_swift = Path::new("swift-lsp/Sources/Core/Shapes.swift");
    let total_area_call = position_of(MAIN_SWIFT, "totalArea(shapes", 0, 0);
    let started = Instant::now();

    // Starting until `workspace/synchronize` answers (the server route
    // turns this into 503 `starting`).
    match server.hover(main_swift, total_area_call).await {
        Err(serpiff_lsp::Error::Unavailable(_)) => {}
        other => panic!("expected the first request to be rejected as starting, got {other:?}"),
    }
    assert_eq!(server.state(), LspState::Starting);
    wait_for_ready(&server, Duration::from_secs(180)).await;
    eprintln!("sourcekit-lsp ready after {:?}", started.elapsed());

    // `main.swift` is the first file opened; right at `ready` a cross-module
    // hover already answers — `synchronize` waited for the index.
    let hover = server
        .hover(main_swift, total_area_call)
        .await
        .expect("hover on the first opened file")
        .expect("a hover for totalArea right at ready");
    assert!(
        hover
            .contents
            .contains("```swift\nfunc totalArea(_ shapes: [any Shape]) -> Double\n```"),
        "{:?}",
        hover.contents
    );

    let definitions = server
        .definition(main_swift, total_area_call)
        .await
        .expect("definition");
    assert_eq!(definitions.len(), 1, "{definitions:?}");
    assert_eq!(definitions[0].path, shapes_swift);
    assert_eq!(range_text(SHAPES_SWIFT, definitions[0].range), "totalArea");

    server.stop().await;
    assert!(
        !root.join(".build").exists() && !package.join(".build").exists(),
        "the worktree must not get a .build/"
    );
    assert!(scratch.exists(), "the scratch path should have been used");
}

/// docs/design.md §8 "Swift" → "起動の設定": two packages with the same
/// module names (`pkgA/`, `pkgB/`, both `Core` + `App`). Only `pkgA` is
/// adopted, and `request_path_filter` (by hand here, as
/// `core::lsp::SwiftPackageScope` sets it) keeps `pkgB`'s files away from
/// sourcekit-lsp. A record that, against a real sourcekit-lsp, `pkgA`
/// keeps answering correctly around requests into `pkgB`. That `pkgB`'s
/// requests answer empty without reaching the server duplicates
/// `server::tests::request_path_filter_answers_empty_without_touching_the_server`
/// (the fake-server unit test), and is only checked in passing here.
#[tokio::test]
async fn files_of_a_package_not_adopted_are_not_sent() {
    if !sourcekit_lsp_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("wt");
    for name in ["pkgA", "pkgB"] {
        std::fs::create_dir_all(root.join(name)).unwrap();
        write_package(&root.join(name));
    }
    let scratch = base.join("scratch-two-packages");
    let mut config = swift_config(&root, &scratch);
    let folders = vec![root.clone(), root.join("pkgA")];
    config.workspace_folders_resolver = Some(std::sync::Arc::new(move || folders.clone()));
    config.request_path_filter = Some(std::sync::Arc::new(|path: &Path| {
        path.starts_with("pkgB").then(|| "pkgA".to_string())
    }));
    let server = LspServer::new(config);

    let main_a = Path::new("pkgA/Sources/App/main.swift");
    let main_b = Path::new("pkgB/Sources/App/main.swift");
    let call = position_of(MAIN_SWIFT, "totalArea(shapes", 0, 0);
    let _ = server.hover(main_a, call).await;
    wait_for_ready(&server, Duration::from_secs(180)).await;

    let check_a = async || {
        let hover = server
            .hover(main_a, call)
            .await
            .expect("hover")
            .expect("a hover in pkgA");
        assert!(
            hover.contents.contains("func totalArea"),
            "{:?}",
            hover.contents
        );
        let definitions = server.definition(main_a, call).await.expect("definition");
        assert_eq!(definitions.len(), 1, "{definitions:?}");
        assert_eq!(
            definitions[0].path,
            Path::new("pkgA/Sources/Core/Shapes.swift")
        );
    };
    check_a().await;

    let not_served = |err: Error| matches!(err, Error::NotServed { reason } if reason == "pkgA");
    assert!(not_served(server.hover(main_b, call).await.unwrap_err()));
    assert!(not_served(
        server.definition(main_b, call).await.unwrap_err()
    ));
    let run_decl = position_of(MAIN_SWIFT, "run()", 0, 0);
    assert!(not_served(
        server.outgoing_calls(main_b, run_decl).await.unwrap_err()
    ));
    assert!(not_served(
        server.incoming_calls(main_b, run_decl).await.unwrap_err()
    ));

    check_a().await;
    server.stop().await;
}

/// Every process descending from `pid` (walking `ps`'s ppid column),
/// as `(pid, command)`.
fn descendants_of(pid: u32) -> Vec<(u32, String)> {
    let output = std::process::Command::new("ps")
        .args(["-A", "-o", "pid=,ppid=,command="])
        .output()
        .expect("ps");
    let rows: Vec<(u32, u32, String)> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let pid = parts.next()?.parse().ok()?;
            let ppid = parts.next()?.parse().ok()?;
            Some((pid, ppid, parts.collect::<Vec<_>>().join(" ")))
        })
        .collect();
    let mut found = Vec::new();
    let mut stack = vec![pid];
    while let Some(parent) = stack.pop() {
        for (child, ppid, command) in &rows {
            if *ppid == parent {
                found.push((*child, command.clone()));
                stack.push(*child);
            }
        }
    }
    found
}

fn is_alive(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .output()
        .is_ok_and(|output| output.status.success())
}

/// The pid of the `sourcekit-lsp` running with `--scratch-path <scratch>`.
fn sourcekit_lsp_pid(scratch: &str) -> Option<u32> {
    let output = std::process::Command::new("pgrep")
        .args(["-f", &format!("sourcekit-lsp --scratch-path {scratch}")])
        .output()
        .ok()?;
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .next()?
        .trim()
        .parse()
        .ok()
}

/// Issue #246 review "a2"/"a3", re-review "a2'": stopping sourcekit-lsp
/// while it's still indexing doesn't wait for a `shutdown` it answers only
/// after indexing, and leaves none of its `swift-build`/`swift-driver`/
/// `swift-frontend` running — they sit in process groups of their own, so
/// only closing sourcekit-lsp's stdin takes them down. The children's pids
/// are recorded BEFORE the stop and must all stay gone for 5 seconds after
/// it.
#[tokio::test]
async fn stopping_mid_index_leaves_no_process_behind() {
    if !sourcekit_lsp_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("pkg");
    std::fs::create_dir(&root).unwrap();
    write_package(&root);
    let scratch = base.join("scratch-mid-index");
    let scratch_str = scratch.to_string_lossy().into_owned();
    let server = LspServer::new(swift_config(&root, &scratch));

    server.ensure_started().await.expect("ensure_started");
    assert_eq!(server.state(), LspState::Starting);
    let leader = sourcekit_lsp_pid(&scratch_str).expect("sourcekit-lsp pid");
    // Wait until it's preparing a target (`swift build ... --target`, with
    // `swift-frontend`s under it) — past the manifest's own compile.
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut children = Vec::new();
    while Instant::now() < deadline {
        children = descendants_of(leader);
        let building = children
            .iter()
            .any(|(_, command)| command.contains("--experimental-prepare-for-indexing"));
        let compiling = children
            .iter()
            .any(|(_, command)| command.contains("swift-frontend"));
        if building && compiling {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    eprintln!("children before stop: {children:?}");
    assert!(
        !children.is_empty(),
        "sourcekit-lsp never started building — nothing to check"
    );
    assert_eq!(
        server.state(),
        LspState::Starting,
        "indexing finished too early to check"
    );

    let started = Instant::now();
    server.stop().await;
    let took = started.elapsed();
    assert!(took < Duration::from_secs(5), "stop took {took:?}");

    // Re-review "d3": every child gone within 1s of the stop returning, and
    // none back over the following seconds.
    let gone_by = Instant::now() + Duration::from_secs(1);
    loop {
        let alive: Vec<_> = children.iter().filter(|(pid, _)| is_alive(*pid)).collect();
        if alive.is_empty() {
            break;
        }
        assert!(
            Instant::now() < gone_by,
            "still alive 1s after stop: {alive:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let watch_until = Instant::now() + Duration::from_secs(4);
    while Instant::now() < watch_until {
        let alive: Vec<_> = children.iter().filter(|(pid, _)| is_alive(*pid)).collect();
        assert!(alive.is_empty(), "alive again after stop: {alive:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(!is_alive(leader), "sourcekit-lsp itself is still running");
    let left: Vec<_> = children.iter().filter(|(pid, _)| is_alive(*pid)).collect();
    assert!(left.is_empty(), "left behind after stop: {left:?}");
}

/// Issue #917 (docs/design.md §12 "使用箇所"): `references` of a constant, a
/// type and a field, without the declaration itself. sourcekit-lsp answers
/// with zero-width ranges, widened to the name here; an import is not a
/// location.
#[tokio::test]
async fn references_against_real_sourcekit_lsp() {
    if !sourcekit_lsp_available() {
        return;
    }

    let limits_swift = "public let maxCount = 3\n";
    let main_swift_text = "import Core\n\
         \n\
         func run() -> Int {\n\
         \x20   let p = Point(x: 1, y: 2)\n\
         \x20   return Int(p.x) + maxCount\n\
         }\n\
         \n\
         func other(_ p: Point) -> Int {\n\
         \x20   Int(p.x) + maxCount\n\
         }\n\
         \n\
         print(run(), other(Point(x: 0, y: 0)))\n";
    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("pkg");
    std::fs::create_dir(&root).unwrap();
    write_package(&root);
    std::fs::write(root.join("Sources/Core/Limits.swift"), limits_swift).unwrap();
    std::fs::write(root.join("Sources/App/main.swift"), main_swift_text).unwrap();
    let scratch = base.join("scratch");
    let server = LspServer::new(swift_config(&root, &scratch));
    let shapes_swift = Path::new("Sources/Core/Shapes.swift");
    let limits = Path::new("Sources/Core/Limits.swift");

    // The first request is rejected while sourcekit-lsp is `Starting`.
    match server
        .references(limits, position_of(limits_swift, "maxCount", 0, 0))
        .await
    {
        Err(Error::Unavailable(_)) => {}
        other => panic!("expected the first request to be rejected as starting, got {other:?}"),
    }
    wait_for_ready(&server, Duration::from_secs(180)).await;

    // (path, 0-based line, widened text), sorted.
    let places = |locations: &[serpiff_lsp::Location], texts: &[(&str, &str)]| {
        let mut places: Vec<(String, u32, String)> = locations
            .iter()
            .map(|l| {
                let path = l.path.to_string_lossy().into_owned();
                let text = texts
                    .iter()
                    .find(|(p, _)| *p == path)
                    .unwrap_or_else(|| panic!("unexpected path {path}"))
                    .1;
                (path, l.range.start.line, range_text(text, l.range))
            })
            .collect();
        places.sort();
        places
    };
    let texts = [
        ("Sources/App/main.swift", main_swift_text),
        ("Sources/Core/Shapes.swift", SHAPES_SWIFT),
    ];
    let main = "Sources/App/main.swift".to_string();

    // `maxCount`: the declaration is not there; the ranges are the name.
    let uses = server
        .references(limits, position_of(limits_swift, "maxCount", 0, 0))
        .await
        .expect("maxCount");
    assert_eq!(
        places(&uses, &texts),
        vec![
            (main.clone(), 4, "maxCount".to_string()),
            (main.clone(), 8, "maxCount".to_string()),
        ],
        "{uses:?}"
    );

    // `x` of `Point`: read in main.swift (lines 4 and 8), widened to the
    // name; the declaration (Shapes.swift line 7) is not among them.
    let uses = server
        .references(shapes_swift, position_of(SHAPES_SWIFT, "var x", 0, 4))
        .await
        .expect("x");
    let found = places(&uses, &texts);
    assert!(
        found.contains(&(main.clone(), 4, "x".to_string()))
            && found.contains(&(main.clone(), 8, "x".to_string())),
        "{found:?}"
    );
    assert!(
        found.iter().all(|(_, _, text)| text == "x"),
        "widened to the name: {found:?}"
    );
    assert!(
        !found.contains(&("Sources/Core/Shapes.swift".to_string(), 7, "x".to_string())),
        "the declaration is not a usage: {found:?}"
    );

    // `Point`: the parameter type (line 7) and the initializer calls
    // (lines 3 and 11).
    let uses = server
        .references(
            shapes_swift,
            position_of(SHAPES_SWIFT, "struct Point", 0, 7),
        )
        .await
        .expect("Point");
    let found = places(&uses, &texts);
    for line in [3, 7, 11] {
        assert!(
            found.contains(&(main.clone(), line, "Point".to_string())),
            "Point on main.swift line {line}: {found:?}"
        );
    }
    assert!(
        found.iter().all(|(_, _, text)| text == "Point"),
        "{found:?}"
    );

    server.stop().await;
}
