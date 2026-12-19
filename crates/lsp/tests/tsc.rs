//! Integration tests against a real TypeScript 7 `tsc --lsp --stdio`
//! (docs/design.md §8, 2026-09-26 decision) — the `typescript` language's
//! server, mirroring `gopls.rs`'s own style and structure.
//!
//! Not `#[ignore]`, same rule as `gopls.rs` (docs/design.md §1): meant to
//! actually run wherever a usable native `tsc` can be resolved, and skip
//! gracefully everywhere else. Unlike `gopls.rs`, which pre-checks
//! `gopls`/`go` availability with a plain `Command::new(...).output()`
//! before ever touching [`LspServer`], this test tries the real thing FIRST
//! — because "is `tsc` available" is exactly what [`LspConfig::command`]'s
//! own Windows npm-shim resolution ([`serpiff_lsp`]'s private `resolve`
//! module) decides, and there is no equivalent public entry point to probe
//! that ahead of time separately (nor should there be one — a caller that
//! wants to know "can I actually run this" already has the answer the
//! moment its first real call succeeds or fails).
//!
//! **Review fix r5**: the skip is narrow — ONLY a first `hover` call
//! failing with [`serpiff_lsp::Error::Unavailable`] (the binary couldn't
//! be resolved/spawned, or `initialize` itself failed) is treated as "no
//! usable tsc on this machine" and skipped (`eprintln!`, not a silent
//! pass). Any OTHER error from an already-resolvable tsc (a JSON-RPC
//! rejection, a timeout, a protocol violation) is a real regression and
//! must fail the test, not be swallowed alongside "tsc isn't installed".

use std::path::Path;
use std::time::{Duration, Instant};

use serpiff_lsp::{LspConfig, LspServer, LspState};
use tempfile::TempDir;

/// Writes a tiny two-file TypeScript project, plus a `tsconfig.json` (so
/// `tsc --lsp --stdio` treats it as an actual project root rather than
/// guessing): `main.ts` defines `greet`, which calls `helper.ts`'s `shout`.
/// Small enough that `tsc`'s first `initialize`/hover is fast (measured
/// 2026-09-26: ~0.1-0.2s for the first hover, no `didOpen` needed either —
/// see `LspServer`'s own module doc), but with an actual cross-file call
/// for `outgoing_calls`/`definition` to resolve.
fn write_fixture_project(dir: &Path) {
    std::fs::write(
        dir.join("tsconfig.json"),
        r#"{
  "compilerOptions": {
    "target": "es2020",
    "module": "commonjs",
    "strict": true
  }
}
"#,
    )
    .unwrap();
    std::fs::write(
        dir.join("helper.ts"),
        "export function shout(s: string): string {\n  return s.toUpperCase();\n}\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("main.ts"),
        "import { shout } from \"./helper\";\n\n\
         /** Returns a friendly greeting for name. */\n\
         export function greet(name: string): string {\n  \
         return shout(\"hello \" + name);\n}\n",
    )
    .unwrap();
}

/// Line/column of `greet`'s call to `shout(...)` in `main.ts`: 1-based line
/// 5 is `  return shout("hello " + name);`, and `shout` starts at (0-based)
/// char index 9 (`"  return "` is 9 characters).
const CALL_SITE_LINE: u32 = 5;
const CALL_SITE_CHAR: usize = 9;
const CALL_SITE_TEXT: &str = "  return shout(\"hello \" + name);";

/// Line/column of `greet`'s own name in its declaration (1-based line 4:
/// `export function greet(name: string): string {`, `greet` starting at
/// char index 16 — `"export function "` is 16 characters).
/// `prepareCallHierarchy` resolves to the symbol *at* the given position,
/// so to get "what does greet call" (not "what does the thing under my
/// cursor call") the position has to be on greet's own name, not on the
/// `shout` call site inside its body.
const GREET_DECL_LINE: u32 = 4;
const GREET_DECL_CHAR: usize = 16;
const GREET_DECL_TEXT: &str = "export function greet(name: string): string {";

/// Builds an [`LspServer`] pointed at `root`, with generous timeouts (a
/// first-ever `tsc` invocation on a machine may need to warm up an OS file
/// cache for a ~25MB native binary).
fn fixture_server(root: &Path) -> LspServer {
    let mut config = LspConfig::new(root.to_path_buf());
    config.command = "tsc".to_string();
    config.args = vec!["--lsp".to_string(), "--stdio".to_string()];
    // Without this, a Windows machine where `tsc` on PATH is only an npm
    // shim (the common case — see `serpiff_lsp::resolve`'s own doc) would
    // never actually reach a real `tsc`, and every test here would skip
    // via the `Unavailable` path instead of exercising anything real.
    config.resolve_npm_shim = true;
    config.initialize_timeout = Duration::from_secs(30);
    LspServer::new(config)
}

#[tokio::test]
async fn hover_definition_and_outgoing_calls_against_real_tsc() {
    let dir = TempDir::new().expect("tempdir");
    write_fixture_project(dir.path());
    let root = dir.path().canonicalize().expect("canonicalize tempdir");

    let server = fixture_server(&root);
    assert_eq!(server.state(), LspState::Off);

    let main_ts = Path::new("main.ts");
    let call_pos = serpiff_lsp::position_from_char(CALL_SITE_LINE, CALL_SITE_CHAR, CALL_SITE_TEXT);

    let started = Instant::now();

    // hover over `shout` at the call site should mention its signature.
    // Only `Unavailable` (couldn't resolve/spawn/initialize tsc at all) is
    // a skip — see this module's own doc (review fix r5). Any other error
    // means tsc DID start but something about talking to it is broken,
    // which must fail the test, not be silently swallowed.
    let hover = match server.hover(main_ts, call_pos).await {
        Ok(hover) => hover,
        Err(serpiff_lsp::Error::Unavailable(reason)) => {
            eprintln!("skipping tsc integration test: tsc could not be started: {reason}");
            return;
        }
        Err(e) => panic!("unexpected error from a resolvable tsc: {e}"),
    };
    let hover = hover.expect("tsc returned a hover for `shout`");
    assert!(
        hover.contents.contains("shout"),
        "hover contents didn't mention shout: {:?}",
        hover.contents
    );

    assert_eq!(server.state(), LspState::Ready);

    // definition of `shout` at the call site should land in helper.ts, on
    // its `export function shout` line.
    let definitions = server
        .definition(main_ts, call_pos)
        .await
        .expect("definition");
    assert!(
        !definitions.is_empty(),
        "expected at least one definition, got none"
    );
    assert_eq!(definitions[0].path, Path::new("helper.ts"));
    // `export function shout(s: string): string {` is line 1 (1-based) of
    // helper.ts, so 0-based line 0.
    assert_eq!(definitions[0].range.start.line, 0);

    // outgoing_calls from greet's own declaration should list shout, and
    // (since it's a relative import within this tiny project) list it with
    // a root-relative path.
    let greet_decl_pos =
        serpiff_lsp::position_from_char(GREET_DECL_LINE, GREET_DECL_CHAR, GREET_DECL_TEXT);
    let calls = server
        .outgoing_calls(main_ts, greet_decl_pos)
        .await
        .expect("outgoing_calls");
    assert!(
        calls
            .iter()
            .any(|c| c.name == "shout" && c.location.path == Path::new("helper.ts")),
        "expected an outgoing call to shout in helper.ts, got {calls:?}"
    );
    let shout_call = calls
        .iter()
        .find(|c| c.name == "shout")
        .expect("shout call already asserted present above");
    assert!(
        !shout_call.from_ranges.is_empty(),
        "expected tsc to report at least one call site for shout, got {shout_call:?}"
    );

    eprintln!(
        "tsc integration (hover+definition+outgoing_calls) took {:?}",
        started.elapsed()
    );

    // restart() should tear the session down and let the next request
    // start a fresh one transparently.
    server.restart().await;
    assert_eq!(server.state(), LspState::Off);
    let hover_after_restart = server
        .hover(main_ts, call_pos)
        .await
        .expect("hover after restart");
    assert!(hover_after_restart.is_some());
    assert_eq!(server.state(), LspState::Ready);

    // Review fix r1 regression check: `shutdown`/`exit` must no longer
    // carry a `"params": null` tsc rejects/ignores — before that fix, tsc
    // never actually shut down cleanly, so every `stop()` fell through to
    // `shutdown_session`'s 5-second `child.wait()` timeout and a hard
    // kill. Measured post-fix (2026-09-26, this machine): the whole test
    // — init, hover, definition, outgoing_calls, restart, a second hover,
    // AND this final stop — takes well under 200ms total, so a 1s ceiling
    // on `stop()` alone is generous, while still being decisively under
    // the old 5s timeout-then-kill fallback.
    let stop_started = Instant::now();
    server.stop().await;
    let stop_elapsed = stop_started.elapsed();
    assert_eq!(server.state(), LspState::Off);
    assert!(
        stop_elapsed < Duration::from_secs(1),
        "stop() took {stop_elapsed:?} — this smells like the pre-r1-fix `params: null` \
         5-second shutdown/exit timeout-then-kill fallback"
    );
}

/// Line/column of `shout`'s own name in `helper.ts` (1-based line 1:
/// `export function shout(s: string): string {`, `shout` at char 16).
const SHOUT_DECL_LINE: u32 = 1;
const SHOUT_DECL_CHAR: usize = 16;
const SHOUT_DECL_TEXT: &str = "export function shout(s: string): string {";

#[tokio::test]
async fn incoming_calls_against_real_tsc() {
    let dir = TempDir::new().expect("tempdir");
    write_fixture_project(dir.path());
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let server = fixture_server(&root);

    let pos = serpiff_lsp::position_from_char(SHOUT_DECL_LINE, SHOUT_DECL_CHAR, SHOUT_DECL_TEXT);
    let callers = match server.incoming_calls(Path::new("helper.ts"), pos).await {
        Ok(callers) => callers,
        Err(serpiff_lsp::Error::Unavailable(reason)) => {
            eprintln!("skipping tsc integration test: tsc could not be started: {reason}");
            return;
        }
        Err(e) => panic!("unexpected error from a resolvable tsc: {e}"),
    };
    // `greet` (main.ts, line 5 0-based 4) calls `shout`.
    let greet = callers
        .iter()
        .find(|c| c.name == "greet")
        .unwrap_or_else(|| panic!("expected greet among the callers: {callers:?}"));
    assert_eq!(greet.location.path, Path::new("main.ts"));
    assert!(!greet.kind.is_file_like(), "{greet:?}");
    assert_eq!(greet.from_ranges.len(), 1, "{greet:?}");
    assert_eq!(greet.from_ranges[0].start.line, 4, "{greet:?}");
    server.stop().await;
}

/// Issue #917 (docs/design.md §12 "使用箇所"): `references` of a constant, an
/// interface and a field, without the declaration itself and (with
/// `includeDeclaration: false`) without the import specifiers.
#[tokio::test]
async fn references_against_real_tsc() {
    let dir = TempDir::new().expect("tempdir");
    write_fixture_project(dir.path());
    std::fs::write(
        dir.path().join("shapes.ts"),
        "export const LIMIT = 3;\nexport interface Box {\n  size: number;\n}\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("use.ts"),
        "import { LIMIT, Box } from \"./shapes\";\n\n\
         export function make(): Box {\n  \
         return { size: LIMIT };\n}\n\n\
         export function read(b: Box): number {\n  \
         return b.size + LIMIT;\n}\n",
    )
    .unwrap();
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let server = fixture_server(&root);
    let shapes = Path::new("shapes.ts");
    let lines_of = |locations: &[serpiff_lsp::Location]| {
        let mut lines: Vec<u32> = locations.iter().map(|l| l.range.start.line).collect();
        lines.sort_unstable();
        lines
    };

    // `export const LIMIT = 3;` (line 1): used on 0-based lines 3 and 7 of
    // use.ts. The import (line 0) is not a usage, nor is the declaration.
    let pos = serpiff_lsp::position_from_char(1, 13, "export const LIMIT = 3;");
    let uses = match server.references(shapes, pos).await {
        Ok(uses) => uses,
        Err(serpiff_lsp::Error::Unavailable(reason)) => {
            eprintln!("skipping tsc integration test: tsc could not be started: {reason}");
            return;
        }
        Err(e) => panic!("unexpected error from a resolvable tsc: {e}"),
    };
    assert!(
        uses.iter().all(|l| l.path == Path::new("use.ts")),
        "{uses:?}"
    );
    assert_eq!(lines_of(&uses), vec![3, 7], "{uses:?}");

    // `export interface Box {` (line 2): the return type and the parameter.
    let pos = serpiff_lsp::position_from_char(2, 17, "export interface Box {");
    let uses = server.references(shapes, pos).await.expect("Box");
    assert_eq!(lines_of(&uses), vec![2, 6], "{uses:?}");

    // `  size: number;` (line 3): the literal key and the read.
    let pos = serpiff_lsp::position_from_char(3, 2, "  size: number;");
    let uses = server.references(shapes, pos).await.expect("size");
    assert_eq!(lines_of(&uses), vec![3, 7], "{uses:?}");

    server.stop().await;
}

/// The docs/design.md §12 measurement, reproduced: two packages with a
/// `tsconfig.json` each, `b` imports `a` and calls `a`'s `add` from a named
/// function, from the top level of a test file and from inside an `it(() =>
/// …)` callback. tsc 7 only answers from projects it has loaded, so `b`'s
/// callers are missing until [`LspServer::ensure_warmed`] has run, and
/// staying loaded afterwards.
#[tokio::test]
async fn incoming_calls_need_the_other_projects_warmed_against_real_tsc() {
    let dir = TempDir::new().expect("tempdir");
    let write = |rel: &str, text: &str| {
        let path = dir.path().join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    let tsconfig =
        r#"{"compilerOptions": {"target": "es2020", "module": "commonjs", "strict": true}}"#;
    write("packages/a/tsconfig.json", tsconfig);
    write(
        "packages/a/a.ts",
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    );
    write("packages/b/tsconfig.json", tsconfig);
    write(
        "packages/b/b.ts",
        "import { add } from \"../a/a\";\n\n\
         export function sum(): number {\n  return add(1, 2);\n}\n",
    );
    write(
        "packages/b/b.test.ts",
        "import { add } from \"../a/a\";\n\n\
         declare function it(name: string, fn: () => void): void;\n\n\
         add(0, 0);\n\n\
         it(\"adds\", () => {\n  add(1, 1);\n});\n",
    );
    // A third project that neither imports nor is imported by the others.
    write("packages/c/tsconfig.json", tsconfig);
    write(
        "packages/c/c.ts",
        "export function unrelated(): number {\n  return 3;\n}\n",
    );
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let mut server_config = LspConfig::new(root.clone());
    server_config.command = "tsc".to_string();
    server_config.args = vec!["--lsp".to_string(), "--stdio".to_string()];
    server_config.resolve_npm_shim = true;
    server_config.initialize_timeout = Duration::from_secs(30);
    server_config.warm_typescript_projects = true;
    let server = LspServer::new(server_config);

    let a_ts = Path::new("packages/a/a.ts");
    let pos = serpiff_lsp::position_from_char(
        1,
        16,
        "export function add(a: number, b: number): number {",
    );
    let in_b = |calls: &[serpiff_lsp::CallTarget]| {
        calls
            .iter()
            .filter(|c| c.location.path.starts_with("packages/b"))
            .count()
    };

    // Before warming: nothing of `b` (only `a`'s own project is loaded).
    let before = match server.incoming_calls(a_ts, pos).await {
        Ok(calls) => calls,
        Err(serpiff_lsp::Error::Unavailable(reason)) => {
            eprintln!("skipping tsc integration test: tsc could not be started: {reason}");
            return;
        }
        Err(e) => panic!("unexpected error from a resolvable tsc: {e}"),
    };
    assert_eq!(in_b(&before), 0, "b was already loaded: {before:?}");

    let deadline = Instant::now() + Duration::from_secs(30);
    while !server.ensure_warmed().await.expect("ensure_warmed") {
        assert!(Instant::now() < deadline, "warm-up never finished");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let after = server.incoming_calls(a_ts, pos).await.expect("after warm");
    let total_sites = |calls: &[serpiff_lsp::CallTarget]| -> usize {
        calls.iter().map(|c| c.from_ranges.len()).sum()
    };
    eprintln!("tsc incoming after warm-up: {after:#?}");
    let sum = after
        .iter()
        .find(|c| c.name == "sum")
        .unwrap_or_else(|| panic!("expected `sum` from b.ts among {after:?}"));
    assert_eq!(sum.location.path, Path::new("packages/b/b.ts"));
    assert!(!sum.kind.is_file_like());
    // The top-level call and the one inside `it(() => …)` are reported as
    // the FILE calling (docs/design.md §12).
    let file_callers: Vec<_> = after
        .iter()
        .filter(|c| c.kind.is_file_like() && c.location.path == Path::new("packages/b/b.test.ts"))
        .collect();
    assert!(!file_callers.is_empty(), "{after:?}");
    assert_eq!(
        file_callers
            .iter()
            .map(|c| c.from_ranges.len())
            .sum::<usize>(),
        2,
        "{after:?}"
    );
    assert!(in_b(&after) > 0);

    // The warmed projects stay loaded across requests into ANOTHER project
    // (opening `c` must not close `b`): hover there, then ask again — same
    // answer.
    let hover_pos = serpiff_lsp::position_from_char(1, 16, "export function unrelated(): number {");
    let hovered = server
        .hover(Path::new("packages/c/c.ts"), hover_pos)
        .await
        .expect("hover in c");
    assert!(hovered.is_some(), "tsc answered a hover in c.ts");
    let again = server.incoming_calls(a_ts, pos).await.expect("again");
    assert_eq!(again.len(), after.len(), "{again:?} vs {after:?}");
    assert_eq!(total_sites(&again), total_sites(&after));
    assert_eq!(in_b(&again), in_b(&after));

    server.stop().await;
}

/// Issue #327, measured with tsc 7.0.2: the warm-up picks its files from
/// `tsc -p <config> --showConfig`, not from the path order.
///
/// - `app/tsconfig.json` includes only `src`; `app/scripts/build.ts` sorts
///   before `src/main.ts` but is outside `include`. Warming it does not load
///   the `app` project, so `main.ts`'s call to `lib`'s `add` was missing.
/// - `lib/tsconfig.json` is a solution (`files: []`) over `tsconfig.lib.json`
///   (everything but the specs) and `tsconfig.spec.json` (the specs). One
///   opened file loads only the one project that contains it, so every
///   referenced config has to be warmed: `use.spec.ts` (sorting after
///   `math.ts`) was missing.
///
/// The former selection (first file by path under each directory) opened
/// only `app/scripts/build.ts` and `lib/src/math.ts` on this fixture, and
/// `main.ts` and `use.spec.ts` were missing from the callers of `add`.
#[tokio::test]
async fn warm_up_follows_show_config_to_include_and_references_against_real_tsc() {
    let dir = TempDir::new().expect("tempdir");
    let write = |rel: &str, text: &str| {
        let path = dir.path().join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    let options =
        r#""compilerOptions": {"target": "es2020", "module": "commonjs", "strict": true}"#;
    write(
        "app/tsconfig.json",
        &format!(r#"{{{options}, "include": ["src"]}}"#),
    );
    write(
        "app/scripts/build.ts",
        "export function build(): number {\n  return 1;\n}\n",
    );
    write(
        "app/src/main.ts",
        "import { add } from \"../../lib/src/math\";\n\n\
         export function main(): number {\n  return add(1, 2);\n}\n",
    );
    write(
        "lib/tsconfig.json",
        r#"{"files": [], "references": [{"path": "./tsconfig.lib.json"}, {"path": "./tsconfig.spec.json"}]}"#,
    );
    write(
        "lib/tsconfig.lib.json",
        &format!(r#"{{{options}, "include": ["src"], "exclude": ["src/**/*.spec.ts"]}}"#),
    );
    write(
        "lib/tsconfig.spec.json",
        &format!(r#"{{{options}, "include": ["src/**/*.spec.ts"]}}"#),
    );
    write(
        "lib/src/math.ts",
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    );
    write(
        "lib/src/use.ts",
        "import { add } from \"./math\";\n\n\
         export function useAdd(): number {\n  return add(3, 4);\n}\n",
    );
    write(
        "lib/src/use.spec.ts",
        "import { add } from \"./math\";\n\n\
         export function specAdd(): number {\n  return add(5, 6);\n}\n",
    );
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let mut config = LspConfig::new(root);
    config.command = "tsc".to_string();
    config.args = vec!["--lsp".to_string(), "--stdio".to_string()];
    config.resolve_npm_shim = true;
    config.initialize_timeout = Duration::from_secs(30);
    config.warm_typescript_projects = true;
    let server = LspServer::new(config);

    // Start tsc with a file that is in no project at all (outside `include`).
    let started = server
        .hover(
            Path::new("app/scripts/build.ts"),
            serpiff_lsp::position_from_char(1, 16, "export function build(): number {"),
        )
        .await;
    match started {
        Ok(_) => {}
        Err(serpiff_lsp::Error::Unavailable(reason)) => {
            eprintln!("skipping tsc integration test: tsc could not be started: {reason}");
            return;
        }
        Err(e) => panic!("unexpected error from a resolvable tsc: {e}"),
    }

    let deadline = Instant::now() + Duration::from_secs(30);
    while !server.ensure_warmed().await.expect("ensure_warmed") {
        assert!(Instant::now() < deadline, "warm-up never finished");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let pos = serpiff_lsp::position_from_char(
        1,
        16,
        "export function add(a: number, b: number): number {",
    );
    let calls = server
        .incoming_calls(Path::new("lib/src/math.ts"), pos)
        .await
        .expect("incoming calls after warm-up");
    eprintln!("tsc incoming after warm-up: {calls:#?}");
    let mut callers: Vec<(String, String)> = calls
        .iter()
        .map(|c| {
            (
                c.name.clone(),
                c.location.path.to_string_lossy().replace('\\', "/"),
            )
        })
        .collect();
    callers.sort();
    assert_eq!(
        callers,
        [
            ("main".to_string(), "app/src/main.ts".to_string()),
            ("specAdd".to_string(), "lib/src/use.spec.ts".to_string()),
            ("useAdd".to_string(), "lib/src/use.ts".to_string()),
        ],
        "{calls:?}"
    );

    server.stop().await;
}

/// Issue #55, measured with tsc 7.0.2: `app` (first by path) imports
/// `core/src/math.ts`, so warming `app` already puts `math.ts` into app's
/// project, and a bare `documentSymbol` on it would read `core`'s own
/// tsconfig only asynchronously, seconds later. The warm-up `didOpen`s the
/// file first, so the very first `incomingCalls` after the warm-up already
/// includes `sum` from `core` (which `app` never imports).
#[tokio::test]
async fn first_callers_after_warm_up_include_the_imported_projects_own_callers_against_real_tsc() {
    let dir = TempDir::new().expect("tempdir");
    let write = |rel: &str, text: &str| {
        let path = dir.path().join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    let tsconfig =
        r#"{"compilerOptions": {"target": "es2020", "module": "commonjs", "strict": true}}"#;
    write("app/tsconfig.json", tsconfig);
    write(
        "app/src/main.test.ts",
        "import { add } from \"../../core/src/math\";\n\n\
         declare function it(name: string, fn: () => void): void;\n\n\
         function first(): number {\n  return add(1, 2);\n}\n\n\
         function second(): number {\n  return add(3, 4);\n}\n\n\
         it(\"adds\", () => {\n  add(5, 6);\n  first();\n  second();\n});\n",
    );
    write("core/tsconfig.json", tsconfig);
    write(
        "core/src/math.ts",
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    );
    write(
        "core/src/sum.ts",
        "import { add } from \"./math\";\n\n\
         export function sum(): number {\n  return add(1, 2);\n}\n",
    );
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let mut server_config = LspConfig::new(root);
    server_config.command = "tsc".to_string();
    server_config.args = vec!["--lsp".to_string(), "--stdio".to_string()];
    server_config.resolve_npm_shim = true;
    server_config.initialize_timeout = Duration::from_secs(30);
    server_config.warm_typescript_projects = true;
    let server = LspServer::new(server_config);

    // Skips the same narrow way as the other tests when tsc can't start.
    match server
        .hover(
            Path::new("core/src/math.ts"),
            serpiff_lsp::position_from_char(
                1,
                16,
                "export function add(a: number, b: number): number {",
            ),
        )
        .await
    {
        Ok(_) => {}
        Err(serpiff_lsp::Error::Unavailable(reason)) => {
            eprintln!("skipping tsc integration test: tsc could not be started: {reason}");
            return;
        }
        Err(e) => panic!("unexpected error from a resolvable tsc: {e}"),
    }
    // Restart so the process asked nothing about `core` before the warm-up.
    server.restart().await;

    let deadline = Instant::now() + Duration::from_secs(30);
    while !server.ensure_warmed().await.expect("ensure_warmed") {
        assert!(Instant::now() < deadline, "warm-up never finished");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let pos = serpiff_lsp::position_from_char(
        1,
        16,
        "export function add(a: number, b: number): number {",
    );
    let callers = server
        .incoming_calls(Path::new("core/src/math.ts"), pos)
        .await
        .expect("incoming calls right after the warm-up");
    eprintln!("tsc incoming right after warm-up: {callers:#?}");
    let in_core = callers
        .iter()
        .any(|c| c.name == "sum" && c.location.path == Path::new("core/src/sum.ts"));
    let in_app = callers
        .iter()
        .filter(|c| c.location.path.starts_with("app"))
        .count();
    assert!(in_core, "`sum` from core is missing: {callers:?}");
    assert!(in_app >= 3, "app's callers are missing: {callers:?}");

    // tsc stops watching the files the warm-up opened, so a change on disk
    // (an external worktree edited or pulled) must reach it as a
    // `didChange`: after moving `add` two lines down, a hover at the NEW
    // position answers.
    write(
        "core/src/math.ts",
        "// moved\n// down\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n",
    );
    let moved = server
        .hover(
            Path::new("core/src/math.ts"),
            serpiff_lsp::position_from_char(
                3,
                16,
                "export function add(a: number, b: number): number {",
            ),
        )
        .await
        .expect("hover after the change");
    assert!(moved.is_some(), "hover ignored the changed file");
    server.stop().await;
}

/// Issue #332: JavaScript (ESM) goes through the same tsc. `math.mjs` has a
/// JSDoc-typed `add`; `main.js` imports it and calls it from `run`.
fn write_js_project(dir: &Path, config: Option<(&str, &str)>) {
    if let Some((name, text)) = config {
        std::fs::write(dir.join(name), text).unwrap();
    }
    std::fs::write(
        dir.join("math.mjs"),
        "/**\n * Adds two numbers.\n * @param {number} a\n * @param {number} b\n * @returns {number}\n */\n\
         export function add(a, b) {\n  return a + b;\n}\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("main.js"),
        "import { add } from \"./math.mjs\";\n\n\
         export function run() {\n  return add(1, 2);\n}\n",
    )
    .unwrap();
}

const ADD_DECL_TEXT: &str = "export function add(a, b) {";
const RUN_DECL_TEXT: &str = "export function run() {";
const ADD_CALL_TEXT: &str = "  return add(1, 2);";

#[tokio::test]
async fn javascript_hover_definition_and_calls_against_real_tsc() {
    let dir = TempDir::new().expect("tempdir");
    write_js_project(dir.path(), Some(("jsconfig.json", "{}")));
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let server = fixture_server(&root);

    let main_js = Path::new("main.js");
    let call_pos = serpiff_lsp::position_from_char(4, 9, ADD_CALL_TEXT);
    let hover = match server.hover(main_js, call_pos).await {
        Ok(hover) => hover,
        Err(serpiff_lsp::Error::Unavailable(reason)) => {
            eprintln!("skipping tsc integration test: tsc could not be started: {reason}");
            return;
        }
        Err(e) => panic!("unexpected error from a resolvable tsc: {e}"),
    };
    let hover = hover.expect("tsc returned a hover for `add`");
    assert!(
        hover
            .contents
            .contains("function add(a: number, b: number): number"),
        "{:?}",
        hover.contents
    );
    assert!(
        hover.contents.contains("Adds two numbers."),
        "{:?}",
        hover.contents
    );

    let definitions = server
        .definition(main_js, call_pos)
        .await
        .expect("definition");
    assert_eq!(definitions[0].path, Path::new("math.mjs"));
    assert_eq!(definitions[0].range.start.line, 6);

    let run_pos = serpiff_lsp::position_from_char(3, 16, RUN_DECL_TEXT);
    let outgoing = server
        .outgoing_calls(main_js, run_pos)
        .await
        .expect("outgoing_calls");
    assert!(
        outgoing
            .iter()
            .any(|c| c.name == "add" && c.location.path == Path::new("math.mjs")),
        "{outgoing:?}"
    );

    let add_pos = serpiff_lsp::position_from_char(7, 16, ADD_DECL_TEXT);
    let callers = server
        .incoming_calls(Path::new("math.mjs"), add_pos)
        .await
        .expect("incoming_calls");
    let run = callers
        .iter()
        .find(|c| c.name == "run")
        .unwrap_or_else(|| panic!("expected run among the callers: {callers:?}"));
    assert_eq!(run.location.path, Path::new("main.js"));
    server.stop().await;
}

/// Two JavaScript-only packages with a `jsconfig.json` each (Issue #332):
/// `b` imports `a` and calls `a`'s `add`. Before the warm-up `b` is not
/// loaded, so its callers are missing; the warm-up picks a `.mjs` / `.js`
/// file of each project and they appear.
#[tokio::test]
async fn jsconfig_warm_up_loads_javascript_projects_against_real_tsc() {
    let dir = TempDir::new().expect("tempdir");
    let write = |rel: &str, text: &str| {
        let path = dir.path().join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    write("packages/a/jsconfig.json", "{}");
    write(
        "packages/a/math.mjs",
        "export function add(a, b) {\n  return a + b;\n}\n",
    );
    write("packages/b/jsconfig.json", "{}");
    write(
        "packages/b/main.js",
        "import { add } from \"../a/math.mjs\";\n\n\
         export function run() {\n  return add(1, 2);\n}\n",
    );
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let mut config = LspConfig::new(root);
    config.command = "tsc".to_string();
    config.args = vec!["--lsp".to_string(), "--stdio".to_string()];
    config.resolve_npm_shim = true;
    config.initialize_timeout = Duration::from_secs(30);
    config.warm_typescript_projects = true;
    let server = LspServer::new(config);

    let math = Path::new("packages/a/math.mjs");
    let add_pos = serpiff_lsp::position_from_char(1, 16, "export function add(a, b) {");
    let has_run = |calls: &[serpiff_lsp::CallTarget]| {
        calls
            .iter()
            .any(|c| c.name == "run" && c.location.path == Path::new("packages/b/main.js"))
    };
    let before = match server.incoming_calls(math, add_pos).await {
        Ok(calls) => calls,
        Err(serpiff_lsp::Error::Unavailable(reason)) => {
            eprintln!("skipping tsc integration test: tsc could not be started: {reason}");
            return;
        }
        Err(e) => panic!("unexpected error from a resolvable tsc: {e}"),
    };
    assert!(!has_run(&before), "b was already loaded: {before:?}");

    let deadline = Instant::now() + Duration::from_secs(30);
    while !server.ensure_warmed().await.expect("ensure_warmed") {
        assert!(Instant::now() < deadline, "warm-up never finished");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let after = server
        .incoming_calls(math, add_pos)
        .await
        .expect("incoming_calls");
    assert!(has_run(&after), "{after:?}");
    server.stop().await;
}
