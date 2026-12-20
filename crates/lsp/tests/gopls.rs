//! Integration tests against a real `gopls`.
//!
//! Not `#[ignore]`: per docs/design.md §1 "共通ルール（Rust）" ("開発機で
//! 通ること" is the standard), these are meant to actually run wherever
//! gopls/go happen to be installed, and skip gracefully (with an
//! `eprintln!`, not a silent pass) everywhere else —
//! including CI, which this project doesn't have. `gopls` alone is enough
//! to run an `LspServer`; `go` is checked too because gopls shells out to
//! `go list` to make sense of a module, so a `gopls` with no `go` on `PATH`
//! wouldn't tell us anything about the client working correctly.

use std::path::Path;
use std::time::{Duration, Instant};

use serpiff_lsp::{LspConfig, LspServer, LspState};
use tempfile::TempDir;

/// Checks that both `gopls` and `go` are runnable, printing why and
/// returning `false` if not so a caller can skip early instead of failing.
fn gopls_available() -> bool {
    for cmd in ["gopls", "go"] {
        match std::process::Command::new(cmd).arg("version").output() {
            Ok(output) if output.status.success() => {}
            Ok(output) => {
                eprintln!(
                    "skipping gopls integration test: `{cmd} version` exited with {}",
                    output.status
                );
                return false;
            }
            Err(e) => {
                eprintln!("skipping gopls integration test: `{cmd}` not runnable: {e}");
                return false;
            }
        }
    }
    true
}

/// Writes a tiny two-file Go module: `main.go` defines `Greet`, which calls
/// `helper.Shout`; `helper.go` defines `Shout`. Small enough that gopls's
/// first `initialize` + package load is fast, but with an actual cross-file
/// call for `outgoing_calls`/`definition` to resolve.
fn write_fixture_module(dir: &Path) {
    std::fs::write(
        dir.join("go.mod"),
        "module example.com/fixture\n\ngo 1.21\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("main.go"),
        r#"package fixture

// Greet returns a friendly greeting for name.
func Greet(name string) string {
	return Shout("hello " + name)
}

func main() {
	println(Greet("world"))
}
"#,
    )
    .unwrap();
    std::fs::write(
        dir.join("helper.go"),
        r#"package fixture

import "strings"

// Shout upper-cases s.
func Shout(s string) string {
	return strings.ToUpper(s)
}
"#,
    )
    .unwrap();
}

/// Line/column of `Greet`'s call to `Shout(...)` in `main.go`: 1-based line
/// 5 is `\treturn Shout("hello " + name)`, and `Shout` starts at (0-based)
/// char index 8 (`\treturn ` is 8 characters: a tab counts as one char).
const CALL_SITE_LINE: u32 = 5;
const CALL_SITE_CHAR: usize = 8;

/// Line/column of `Greet`'s own name in its declaration (1-based line 4:
/// `func Greet(name string) string {`, `Greet` starting at char index 5).
/// `prepareCallHierarchy` resolves to the symbol *at* the given position,
/// so to get "what does Greet call" (not "what does the thing under my
/// cursor call") the position has to be on Greet's own name, not on the
/// `Shout` call site inside its body.
const GREET_DECL_LINE: u32 = 4;
const GREET_DECL_CHAR: usize = 5;

#[tokio::test]
async fn hover_definition_and_outgoing_calls_against_real_gopls() {
    if !gopls_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    write_fixture_module(dir.path());
    let root = dir.path().canonicalize().expect("canonicalize tempdir");

    let mut config = LspConfig::new(root.clone());
    config.initialize_timeout = Duration::from_secs(60); // first run may need to fetch/build gopls's caches
    let server = LspServer::new(config);

    assert_eq!(server.state(), LspState::Off);

    let main_go = Path::new("main.go");
    let line_text = "\treturn Shout(\"hello \" + name)";
    let call_pos = serpiff_lsp::position_from_char(CALL_SITE_LINE, CALL_SITE_CHAR, line_text);

    let started = Instant::now();

    // hover over `Shout` at the call site should mention its signature.
    let hover = server
        .hover(main_go, call_pos)
        .await
        .expect("hover")
        .expect("gopls returned a hover for `Shout`");
    assert!(
        hover.contents.contains("Shout"),
        "hover contents didn't mention Shout: {:?}",
        hover.contents
    );

    assert_eq!(server.state(), LspState::Ready);

    // definition of `Shout` at the call site should land in helper.go, on
    // its `func Shout` line.
    let definitions = server
        .definition(main_go, call_pos)
        .await
        .expect("definition");
    assert_eq!(
        definitions.len(),
        1,
        "expected exactly one definition, got {definitions:?}"
    );
    assert_eq!(definitions[0].path, Path::new("helper.go"));
    // `func Shout(s string) string {` is line 6 (1-based) of helper.go, so
    // 0-based line 5.
    assert_eq!(definitions[0].range.start.line, 5);

    // outgoing_calls from Greet's own declaration should list Shout, and
    // (since it's in the same package) list it with a root-relative path.
    let greet_decl_line = "func Greet(name string) string {";
    let greet_decl_pos =
        serpiff_lsp::position_from_char(GREET_DECL_LINE, GREET_DECL_CHAR, greet_decl_line);
    let calls = server
        .outgoing_calls(main_go, greet_decl_pos)
        .await
        .expect("outgoing_calls");
    assert!(
        calls
            .iter()
            .any(|c| c.name == "Shout" && c.location.path == Path::new("helper.go")),
        "expected an outgoing call to Shout in helper.go, got {calls:?}"
    );
    // See docs/design.md §12 ("実際の呼び出し行"): gopls always returns at
    // least one call site (`fromRanges`) per outgoing call — this is what
    // lets the web side anchor a peek at the actual call line instead of
    // the caller's own first line.
    let shout_call = calls
        .iter()
        .find(|c| c.name == "Shout")
        .expect("Shout call already asserted present above");
    assert!(
        !shout_call.from_ranges.is_empty(),
        "expected gopls to report at least one call site for Shout, got {shout_call:?}"
    );

    eprintln!(
        "gopls integration (hover+definition+outgoing_calls) took {:?}",
        started.elapsed()
    );

    // restart() should tear the session down and let the next request
    // start a fresh one transparently.
    server.restart().await;
    assert_eq!(server.state(), LspState::Off);
    let hover_after_restart = server
        .hover(main_go, call_pos)
        .await
        .expect("hover after restart");
    assert!(hover_after_restart.is_some());
    assert_eq!(server.state(), LspState::Ready);

    server.stop().await;
    assert_eq!(server.state(), LspState::Off);
}

/// Issue #55 (docs/design.md §12 "呼び出し元（incoming）"): `Shout` is called
/// from `Greet` (main.go, call site on 0-based line 4), and `Greet` from
/// `main`.
#[tokio::test]
async fn incoming_calls_against_real_gopls() {
    if !gopls_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    write_fixture_module(dir.path());
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let mut config = LspConfig::new(root);
    config.initialize_timeout = Duration::from_secs(60);
    let server = LspServer::new(config);

    // `func Shout(s string) string {` is line 6 of helper.go, name at char 5.
    let shout_pos = serpiff_lsp::position_from_char(6, 5, "func Shout(s string) string {");
    let callers = server
        .incoming_calls(Path::new("helper.go"), shout_pos)
        .await
        .expect("incoming_calls");
    assert_eq!(callers.len(), 1, "{callers:?}");
    let greet = &callers[0];
    assert_eq!(greet.name, "Greet");
    assert_eq!(greet.location.path, Path::new("main.go"));
    assert!(!greet.kind.is_file_like(), "{greet:?}");
    assert_eq!(greet.from_ranges.len(), 1, "{greet:?}");
    assert_eq!(greet.from_ranges[0].start.line, 4, "{greet:?}");

    let greet_pos = serpiff_lsp::position_from_char(
        GREET_DECL_LINE,
        GREET_DECL_CHAR,
        "func Greet(name string) string {",
    );
    let callers = server
        .incoming_calls(Path::new("main.go"), greet_pos)
        .await
        .expect("incoming_calls of Greet");
    assert_eq!(
        callers.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
        vec!["main"]
    );

    server.stop().await;
}

/// Issue #917 (docs/design.md §12 "使用箇所"): `references` of a constant, a
/// type and a field, without the declaration itself; an import is not a
/// location in Go.
#[tokio::test]
async fn references_against_real_gopls() {
    if !gopls_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    std::fs::write(
        dir.path().join("go.mod"),
        "module example.com/fixture\n\ngo 1.21\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("use.go"),
        r#"package fixture

import "fmt"

const Limit = 3

type Box struct {
	Size int
}

func fill() Box {
	fmt.Println(Limit)
	return Box{Size: Limit}
}

func read(b Box) int {
	return b.Size + Limit
}
"#,
    )
    .unwrap();
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let mut config = LspConfig::new(root);
    config.initialize_timeout = Duration::from_secs(60);
    let server = LspServer::new(config);
    let file = Path::new("use.go");
    let lines_of = |locations: &[serpiff_lsp::Location]| {
        let mut lines: Vec<u32> = locations.iter().map(|l| l.range.start.line).collect();
        lines.sort_unstable();
        lines
    };

    // `const Limit = 3` is line 5 (1-based), the name at char 6: used on
    // 0-based lines 11, 12 and 16; the declaration (line 4) is not there.
    let limit = serpiff_lsp::position_from_char(5, 6, "const Limit = 3");
    let uses = server.references(file, limit).await.expect("Limit");
    assert!(uses.iter().all(|l| l.path == file), "{uses:?}");
    assert_eq!(lines_of(&uses), vec![11, 12, 16], "{uses:?}");

    // `type Box struct {` is line 7, the name at char 5: the return type,
    // the literal and the parameter.
    let r#box = serpiff_lsp::position_from_char(7, 5, "type Box struct {");
    let uses = server.references(file, r#box).await.expect("Box");
    assert_eq!(lines_of(&uses), vec![10, 12, 15], "{uses:?}");

    // `\tSize int` is line 8, the name at char 1: the literal key and the
    // read.
    let size = serpiff_lsp::position_from_char(8, 1, "\tSize int");
    let uses = server.references(file, size).await.expect("Size");
    assert_eq!(lines_of(&uses), vec![12, 16], "{uses:?}");

    server.stop().await;
}

/// Issue #714 (docs/design.md §10 "実装へのピークとジャンプ"): an interface
/// method has its two implementations; a plain function makes gopls answer
/// with a JSON-RPC error (`not a dynamic function call`), which is
/// `Error::Rejected`.
#[tokio::test]
async fn implementation_against_real_gopls() {
    if !gopls_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    std::fs::write(
        dir.path().join("go.mod"),
        "module example.com/fixture\n\ngo 1.21\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("speaker.go"),
        r#"package fixture

type Speaker interface {
	Speak() string
}

type Dog struct{}

func (Dog) Speak() string { return "woof" }

type Cat struct{}

func (Cat) Speak() string { return "meow" }

func plain() {}
"#,
    )
    .unwrap();
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let mut config = LspConfig::new(root);
    config.initialize_timeout = Duration::from_secs(60);
    let server = LspServer::new(config);
    let file = Path::new("speaker.go");

    // `\tSpeak() string` is line 4 (1-based), the name at char 1.
    let speak = serpiff_lsp::position_from_char(4, 1, "\tSpeak() string");
    let implementations = server
        .implementation(file, speak)
        .await
        .expect("implementation of the interface method");
    assert_eq!(implementations.len(), 2, "{implementations:?}");
    assert!(implementations.iter().all(|l| l.path == file));
    // `func (Dog) Speak()` is line 9 and `func (Cat) Speak()` line 13
    // (0-based 8 and 12).
    let mut lines: Vec<u32> = implementations.iter().map(|l| l.range.start.line).collect();
    lines.sort_unstable();
    assert_eq!(lines, vec![8, 12], "{implementations:?}");

    // `func plain() {}` is line 15, the name at char 5.
    let plain = serpiff_lsp::position_from_char(15, 5, "func plain() {}");
    match server.implementation(file, plain).await {
        Err(serpiff_lsp::Error::Rejected(_)) => {}
        other => panic!("expected Rejected for a plain function, got {other:?}"),
    }

    server.stop().await;
}

#[tokio::test]
async fn concurrent_first_calls_share_one_startup() {
    if !gopls_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    write_fixture_module(dir.path());
    let root = dir.path().canonicalize().expect("canonicalize tempdir");

    let mut config = LspConfig::new(root);
    config.initialize_timeout = Duration::from_secs(60);
    let server = std::sync::Arc::new(LspServer::new(config));

    let main_go = Path::new("main.go");
    let line_text = "\treturn Shout(\"hello \" + name)";
    let pos = serpiff_lsp::position_from_char(CALL_SITE_LINE, CALL_SITE_CHAR, line_text);

    // Fire several hover calls at once from a freshly `Off` server. If a
    // second startup were launched instead of waiting on the first, gopls
    // itself would still likely answer both (it has no problem with two
    // processes), but the *test* environment doesn't need to fork bomb
    // gopls processes to prove the point — what we can check from here is
    // that they all succeed, which they would not if e.g. the second
    // spawn's stdio got tangled up with the first's.
    let mut handles = Vec::new();
    for _ in 0..4 {
        let server = server.clone();
        handles.push(tokio::spawn(
            async move { server.hover(main_go, pos).await },
        ));
    }
    for handle in handles {
        let hover = handle.await.expect("task").expect("hover");
        assert!(hover.is_some());
    }
    assert_eq!(server.state(), LspState::Ready);
    server.stop().await;
}

#[test]
fn position_conversion_helpers_are_reexported() {
    // Smoke test that the crate's public re-exports (used above) actually
    // resolve, independent of whether gopls is installed.
    let pos = serpiff_lsp::position_from_char(1, 0, "abc");
    assert_eq!(serpiff_lsp::char_index_from_position(pos, "abc"), 0);
}
