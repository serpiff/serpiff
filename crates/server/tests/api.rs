//! Integration tests for the `/api/*` router, driven end-to-end (through
//! `tower::ServiceExt::oneshot`, no real TCP socket) against an in-memory
//! store and a throwaway git repo built with `serpiff_core`'s `test_util`
//! (exposed for this via the `test-util` feature — see `crates/core`'s
//! `Cargo.toml`).

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, LspConfigToml, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;
use serpiff_core::test_util::{commit_all, commit_all_at, init_repo, run, write_file};

/// Everything a test needs kept alive: the router, and the temp dirs the
/// repo and managed worktrees live under (dropping either would pull the
/// git repo or worktree out from under an in-flight request).
struct Ctx {
    router: Router,
    /// For subscribing to the events the handlers publish.
    events: tokio::sync::broadcast::Sender<serpiff_server::Event>,
    /// For reading the store back in a test.
    service: Arc<SessionService>,
    repo_dir: TempDir,
    _worktrees_dir: TempDir,
}

/// Builds a repo with `origin` pointing at a (fake, never dialed) GitHub
/// URL, `main` at one commit, and a `feature` branch that modifies the one
/// file relative to `main` — enough for a local-branch session to have a
/// non-empty diff.
fn setup_repo() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.txt", "hello\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.txt", "hello changed\n");
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// A small Go source, and a variant with `Foo`'s body changed, for tests
/// exercising declaration-level state over the API.
const GO_BASE: &str = "package foo\n\nfunc Foo() {\n\treturn 1\n}\n\nfunc Bar() {\n\treturn 2\n}\n";
const GO_HEAD_FOO_CHANGED: &str =
    "package foo\n\nfunc Foo() {\n\treturn 100\n}\n\nfunc Bar() {\n\treturn 2\n}\n";

/// Like [`setup_repo`], but `feature` changes a Go file (`a.go`, `Foo`'s
/// body only) instead of a plain text one — for tests exercising
/// declaration-level state over the API.
fn setup_repo_with_go_file() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.go", GO_BASE);
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.go", GO_HEAD_FOO_CHANGED);
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// A small TypeScript source, for tests that need an actual `.ts` file to
/// exist in the worktree (docs/design.md §8, Issue #40 stage 1) — unlike
/// the "unsupported language" 422 tests, which never read the file at all,
/// a per-language-`enabled` 503 check only runs AFTER the path is resolved
/// to a language, which still requires the file to actually be there.
const TS_BASE: &str = "export function f(): number {\n  return 1;\n}\n";

/// Like [`setup_repo_with_go_file`], but `feature` also adds a TypeScript
/// file (`a.ts`, [`TS_BASE`], untouched between base/head) alongside the Go
/// one — for tests that need a real `.ts` path to resolve past
/// `resolve_request_position` before reaching a per-language `enabled`
/// check.
fn setup_repo_with_go_and_ts_files() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.go", GO_BASE);
    write_file(dir.path(), "a.ts", TS_BASE);
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.go", GO_HEAD_FOO_CHANGED);
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// A small Markdown source, and a variant with only the paragraph body
/// changed (the heading stays exactly the same) — for
/// `rendered_route_pairs_blocks_for_a_markdown_file` below (M4 "Markdown"
/// k3, #37).
const MD_BASE: &str = "# Title\n\nOld body.\n";
const MD_HEAD: &str = "# Title\n\nNew body.\n";

/// Like [`setup_repo`], but `feature` changes a Markdown file (`a.md`, the
/// body paragraph only, heading untouched) instead of a plain text one —
/// for `GET /api/sessions/{id}/rendered/*path` tests (M4 "Markdown" k3,
/// #37).
fn setup_repo_with_markdown_file() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.md", MD_BASE);
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.md", MD_HEAD);
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// A small Markdown source, and a variant that renames the heading (only
/// the heading text changes; the body is byte-identical) — for
/// `files_shows_one_modified_entry_for_a_renamed_heading_paired_in_the_diff`
/// below (M4 "Markdown" §37, `align`'s Markdown `Section` rename pairing).
const MD_RENAMED_BASE: &str = "## Usage\n\nSame body text here.\n";
const MD_RENAMED_HEAD: &str = "## Usage and flags\n\nSame body text here.\n";

/// Like [`setup_repo`], but `feature` renames `a.md`'s one heading
/// (`MD_RENAMED_BASE`/`MD_RENAMED_HEAD`) — a real line-diff between the two
/// (differing only in that one line) naturally pairs it into a single
/// `Modified` row, the case `align`'s Markdown `Section` rename pairing
/// covers.
fn setup_repo_with_renamed_markdown_heading() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.md", MD_RENAMED_BASE);
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.md", MD_RENAMED_HEAD);
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// Like [`setup_repo`], but `feature` also changes a second file, `big.txt`,
/// by a good many lines relative to `main` — for tests exercising
/// `too_large` against a tiny `max_diff_lines`, alongside `a.txt`'s
/// ordinary one-line change staying unaffected.
fn setup_repo_with_big_file() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.txt", "hello\n");
    let base_big: String = (0..30).map(|i| format!("base line {i}\n")).collect();
    write_file(dir.path(), "big.txt", &base_big);
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.txt", "hello changed\n");
    let head_big: String = (0..30).map(|i| format!("head line {i}\n")).collect();
    write_file(dir.path(), "big.txt", &head_big);
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// A repo whose `feature` branch touches a wide mix of change kinds
/// relative to `main` — Modified, Deleted, Renamed, Added, a `.md` file, an
/// oversized `.txt` and an oversized `.md` file, a binary `.dat` and a
/// binary `.md` file, a `.markdown` file, a raster `.png`, a text `.svg`,
/// a `.png` that's a Git LFS pointer on both sides, and a `.md` file with a
/// repo-relative image reference — for `diffs_route_matches_diff_and_rendered_per_file`
/// below (`GET /api/sessions/{id}/diffs`, docs/design.md §20 "検索": `/diffs`
/// must carry [`FileDiff::image`] the same as `/diff/{path}` does,
/// docs/design.md §2 "画像"; the relative-image case is docs/design.md §19
/// "ファイル内の相対 URL" — `build_rendered_diff`'s per-side `render_blocks`
/// must resolve it identically whether reached via `/diffs` or
/// `/rendered/{path}`). Pair with `build_ctx_with`'s `max_diff_lines` set low enough
/// for the two 30-line files to trip `too_large` while every other file
/// (all 1-3 lines) stays under it.
fn setup_repo_with_various_files() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "changed.txt", "hello\n");
    write_file(dir.path(), "deleted.txt", "bye\n");
    write_file(
        dir.path(),
        "old_name.txt",
        "same content across the rename\n",
    );
    write_file(dir.path(), "a.md", MD_BASE);
    write_file(dir.path(), "note.markdown", "# Note\n\nOld line.\n");
    let base_big: String = (0..30).map(|i| format!("base line {i}\n")).collect();
    write_file(dir.path(), "big.txt", &base_big);
    let base_big_md: String = format!(
        "# Big\n\n{}",
        (0..30)
            .map(|i| format!("base md line {i}\n"))
            .collect::<String>()
    );
    write_file(dir.path(), "big.md", &base_big_md);
    write_file(dir.path(), "bin.dat", "base\0binary\0content\n");
    write_file(dir.path(), "bin.md", "# Heading\n\nbase\0binary\0content\n");
    write_file(dir.path(), "logo.png", "base-png-bytes");
    write_file(dir.path(), "icon.svg", "<svg><circle r=\"1\"/></svg>\n");
    write_file(
        dir.path(),
        "lfs.png",
        &lfs_pointer_text(&"a".repeat(64), 100),
    );
    write_file(dir.path(), "img.md", "# Pic\n\n![Logo](logo.png)\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "changed.txt", "hello changed\n");
    run(dir.path(), &["rm", "-q", "deleted.txt"]);
    run(dir.path(), &["mv", "old_name.txt", "renamed.txt"]);
    write_file(dir.path(), "added.txt", "new file content\n");
    write_file(dir.path(), "a.md", MD_HEAD);
    write_file(dir.path(), "note.markdown", "# Note\n\nNew line.\n");
    let head_big: String = (0..30).map(|i| format!("head line {i}\n")).collect();
    write_file(dir.path(), "big.txt", &head_big);
    let head_big_md: String = format!(
        "# Big\n\n{}",
        (0..30)
            .map(|i| format!("head md line {i}\n"))
            .collect::<String>()
    );
    write_file(dir.path(), "big.md", &head_big_md);
    write_file(dir.path(), "bin.dat", "head\0binary\0content\0changed\n");
    write_file(
        dir.path(),
        "bin.md",
        "# Heading\n\nhead\0binary\0content\0changed\n",
    );
    write_file(dir.path(), "logo.png", "head-png-bytes-longer");
    write_file(dir.path(), "icon.svg", "<svg><circle r=\"2\"/></svg>\n");
    write_file(
        dir.path(),
        "lfs.png",
        &lfs_pointer_text(&"b".repeat(64), 200),
    );
    write_file(
        dir.path(),
        "img.md",
        "# Pic\n\n![Logo](logo.png)\n\nNew line.\n",
    );
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// The Git LFS pointer text for an object with the given (already-hex)
/// `oid`/`size` — not required to be a real sha256 of any actual content:
/// `crate::lfs::parse_pointer` only validates the pointer's own shape
/// (`LfsOid::parse`'s 64-lowercase-hex check), never that `oid` matches real
/// bytes, so a fixture only needs a well-formed-looking oid to exercise the
/// pointer-diff path (docs/design.md §2 "画像" LFS section).
fn lfs_pointer_text(oid: &str, size: u64) -> String {
    format!("version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize {size}\n")
}

/// A tiny two-file Go module (mirroring `crates/lsp/tests/gopls.rs`'s own
/// fixture, so line/character positions match its comments exactly):
/// `main.go` defines `Greet`, which calls `helper.go`'s `Shout`. `feature`
/// changes `Greet`'s body relative to `main` (the string literal's word,
/// AND routing the call's result through a short variable declaration,
/// `msg := ...`, instead of returning it directly — for
/// `lsp_routes_work_against_real_gopls`'s own `:=` hover case), so
/// `main.go` is in the diff (`Greet` reports `modified`) but `helper.go`
/// (and `Shout`) is not touched at all.
///
/// `msg := Shout(...)` replaces `return Shout(...)` on the very same line
/// (5) at the very same char offset (8) for `Shout` itself — `"\tmsg := "`
/// is 8 characters, exactly like `"\treturn "` — so every existing
/// line/character position this fixture's callers already use (the `Shout`
/// call site, `Greet`'s own name/parameter, the builtin `string`) still
/// lands on the same token; only `return msg` on the new line 6 is added.
fn setup_repo_with_go_module() -> TempDir {
    const MAIN_GO_BASE: &str = "package fixture\n\n\
        // Greet returns a friendly greeting for name.\n\
        func Greet(name string) string {\n\
        \treturn Shout(\"hello \" + name)\n\
        }\n";
    const MAIN_GO_FEATURE: &str = "package fixture\n\n\
        // Greet returns a friendly greeting for name.\n\
        func Greet(name string) string {\n\
        \tmsg := Shout(\"hi \" + name)\n\
        \treturn msg\n\
        }\n";
    const HELPER_GO: &str = "package fixture\n\n\
        import \"strings\"\n\n\
        // Shout upper-cases s.\n\
        func Shout(s string) string {\n\
        \treturn strings.ToUpper(s)\n\
        }\n";

    let (dir, _repo) = init_repo();
    write_file(
        dir.path(),
        "go.mod",
        "module example.com/fixture\n\ngo 1.21\n",
    );
    write_file(dir.path(), "main.go", MAIN_GO_BASE);
    write_file(dir.path(), "helper.go", HELPER_GO);
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "main.go", MAIN_GO_FEATURE);
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// A Go module for `lsp/usages`: a constant `Limit` used by `A` and `B`
/// (main.go; `B` is added on `feature`) and by `TestA` in a test file.
fn setup_repo_with_go_usages() -> TempDir {
    const MAIN_GO_BASE: &str = "package fixture\n\n\
        const Limit = 3\n\n\
        func A() int {\n\
        \treturn Limit\n\
        }\n";
    const MAIN_GO_FEATURE: &str = "package fixture\n\n\
        const Limit = 3\n\n\
        func A() int {\n\
        \treturn Limit\n\
        }\n\n\
        func B() int {\n\
        \treturn Limit + 1\n\
        }\n";
    const MAIN_TEST_GO: &str = "package fixture\n\n\
        import \"testing\"\n\n\
        func TestA(t *testing.T) {\n\
        \tif A() != Limit {\n\
        \t\tt.Fatal()\n\
        \t}\n\
        }\n";

    let (dir, _repo) = init_repo();
    write_file(
        dir.path(),
        "go.mod",
        "module example.com/fixture\n\ngo 1.21\n",
    );
    write_file(dir.path(), "main.go", MAIN_GO_BASE);
    write_file(dir.path(), "main_test.go", MAIN_TEST_GO);
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "main.go", MAIN_GO_FEATURE);
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// A Cargo crate whose `LIMIT` constant (src/helper.rs) is imported by a `use`
/// line and used in `a` (and, on the feature branch, in `b`) — for the
/// `lsp/usages` test against a real rust-analyzer.
fn setup_repo_with_rust_usages() -> TempDir {
    const MAIN_RS_BASE: &str = "mod helper;\nuse helper::LIMIT;\n\n\
        fn a() -> u32 {\n    LIMIT\n}\n\n\
        fn main() {\n    println!(\"{}\", a());\n}\n";
    const MAIN_RS_FEATURE: &str = "mod helper;\nuse helper::LIMIT;\n\n\
        fn a() -> u32 {\n    LIMIT\n}\n\n\
        fn b() -> u32 {\n    LIMIT + 1\n}\n\n\
        fn main() {\n    println!(\"{}\", a() + b());\n}\n";

    let (dir, _repo) = init_repo();
    write_file(
        dir.path(),
        "Cargo.toml",
        "[package]\nname = \"fixture\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    );
    write_file(dir.path(), "src/helper.rs", "pub const LIMIT: u32 = 3;\n");
    write_file(dir.path(), "src/main.rs", MAIN_RS_BASE);
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "src/main.rs", MAIN_RS_FEATURE);
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

fn rust_analyzer_and_cargo_available() -> bool {
    for cmd in ["rust-analyzer", "cargo"] {
        match std::process::Command::new(cmd).arg("--version").output() {
            Ok(output) if output.status.success() => {}
            _ => {
                eprintln!("skipping rust-analyzer integration test: `{cmd}` not runnable");
                return false;
            }
        }
    }
    true
}

/// Checks that both `gopls` and `go` are runnable, printing why and
/// returning `false` if not so a caller can skip early instead of failing —
/// the same standard `crates/lsp/tests/gopls.rs` uses (docs/design.md §1
/// "共通ルール（Rust）"'s "開発機で通ること": no CI, so this is meant to
/// actually run wherever gopls/go happen to be installed and skip
/// gracefully everywhere else).
fn gopls_and_go_available() -> bool {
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

/// Builds a router over a fresh in-memory store and a repo/worktree layout
/// isolated to this test, with default `max_diff_lines`/`max_diff_bytes`.
fn build_ctx() -> Ctx {
    build_ctx_with(setup_repo(), 20_000, 5 * 1024 * 1024)
}

/// Like [`build_ctx_with`], but over `repo_dir` with gopls integration
/// turned off (`[lsp].enabled = false`) — for the `enabled = false` 503
/// contract, which must hold even when gopls itself is installed and
/// working.
fn build_ctx_with_lsp_disabled(repo_dir: TempDir) -> Ctx {
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token: TokenSource::Gh,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees_dir.path().join("lfs-cache"),
        cargo_target_root: worktrees_dir.path().join("cargo-target"),
        kotlin_lsp_root: worktrees_dir.path().join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees_dir.path().join("swiftpm-scratch"),
        jdtls_data_root: worktrees_dir.path().join("jdtls"),
        roslyn_artifacts_root: worktrees_dir.path().join("csharp"),
        clangd_data_root: worktrees_dir.path().join("cpp"),
        xcode_data_root: worktrees_dir.path().join("xcode"),
        lsp_orphans_root: worktrees_dir.path().join("lsp-orphans"),
        setup_logs_root: worktrees_dir.path().join("setup-logs"),
        storybook_root: worktrees_dir.path().join("storybook"),
        bot_avatars_root: worktrees_dir.path().join("bot-avatars"),
        lsp: LspConfigToml {
            enabled: false,
            ..LspConfigToml::default()
        },
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app(Arc::clone(&service));
    Ctx {
        router,
        events,
        service,
        repo_dir,
        _worktrees_dir: worktrees_dir,
    }
}

/// Like [`build_ctx_with_lsp_disabled`], but only TypeScript's own
/// `[lsp.servers.typescript].enabled = false` — the global switch and Go's
/// own server stay on. Docs/design.md §8: a single disabled language must
/// behave exactly like the old global `enabled = false` (503 without ever
/// spawning) for THAT language, while leaving every other language
/// unaffected.
fn build_ctx_with_typescript_disabled(repo_dir: TempDir) -> Ctx {
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
    let mut lsp = LspConfigToml::default();
    lsp.servers.typescript.enabled = false;
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token: TokenSource::Gh,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees_dir.path().join("lfs-cache"),
        cargo_target_root: worktrees_dir.path().join("cargo-target"),
        kotlin_lsp_root: worktrees_dir.path().join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees_dir.path().join("swiftpm-scratch"),
        jdtls_data_root: worktrees_dir.path().join("jdtls"),
        roslyn_artifacts_root: worktrees_dir.path().join("csharp"),
        clangd_data_root: worktrees_dir.path().join("cpp"),
        xcode_data_root: worktrees_dir.path().join("xcode"),
        lsp_orphans_root: worktrees_dir.path().join("lsp-orphans"),
        setup_logs_root: worktrees_dir.path().join("setup-logs"),
        storybook_root: worktrees_dir.path().join("storybook"),
        bot_avatars_root: worktrees_dir.path().join("bot-avatars"),
        lsp,
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app(Arc::clone(&service));
    Ctx {
        router,
        events,
        service,
        repo_dir,
        _worktrees_dir: worktrees_dir,
    }
}

/// Like [`build_ctx`], but over `repo_dir` with the given diff size caps —
/// for tests exercising `too_large`.
fn build_ctx_with(repo_dir: TempDir, max_diff_lines: usize, max_diff_bytes: u64) -> Ctx {
    build_ctx_full(repo_dir, TokenSource::Gh, max_diff_lines, max_diff_bytes)
}

/// Like [`build_ctx_with`], but also lets the caller pick `github_token` —
/// for tests exercising a `pull_request` session's GitHub calls (e.g. the
/// base-ref auto-detection on `POST /api/sessions`), which need a token
/// source that fails deterministically and without a network call
/// ([`TokenSource::Env`] with `GITHUB_TOKEN` unset — see
/// `create_pull_request_session_without_base_ref_is_unauthorized_without_a_token`),
/// rather than `TokenSource::Gh`'s real `gh auth token` (whose outcome
/// depends on the machine running the test).
fn build_ctx_full(
    repo_dir: TempDir,
    github_token: TokenSource,
    max_diff_lines: usize,
    max_diff_bytes: u64,
) -> Ctx {
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");

    let store = Store::open_in_memory().expect("open in-memory store");
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token,
        max_diff_lines,
        max_diff_bytes,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees_dir.path().join("lfs-cache"),
        cargo_target_root: worktrees_dir.path().join("cargo-target"),
        kotlin_lsp_root: worktrees_dir.path().join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees_dir.path().join("swiftpm-scratch"),
        jdtls_data_root: worktrees_dir.path().join("jdtls"),
        roslyn_artifacts_root: worktrees_dir.path().join("csharp"),
        clangd_data_root: worktrees_dir.path().join("cpp"),
        xcode_data_root: worktrees_dir.path().join("xcode"),
        lsp_orphans_root: worktrees_dir.path().join("lsp-orphans"),
        setup_logs_root: worktrees_dir.path().join("setup-logs"),
        storybook_root: worktrees_dir.path().join("storybook"),
        bot_avatars_root: worktrees_dir.path().join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app(Arc::clone(&service));

    Ctx {
        router,
        events,
        service,
        repo_dir,
        _worktrees_dir: worktrees_dir,
    }
}

/// Sends a request with an optional JSON body and returns its status plus
/// parsed JSON response (`Value::Null` if the body is empty, e.g. a 204).
async fn send(
    router: &Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let request = match body {
        Some(b) => Request::builder()
            .method(method)
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(serde_json::to_vec(&b).expect("serialize body")))
            .expect("build request"),
        None => Request::builder()
            .method(method)
            .uri(uri)
            .body(Body::empty())
            .expect("build request"),
    };
    let response = router.clone().oneshot(request).await.expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            panic!(
                "response body was not JSON: {e} (body: {:?})",
                String::from_utf8_lossy(&bytes)
            )
        })
    };
    (status, value)
}

/// Like [`send`], but with `POST /api/lsp/{lang}/install`'s own required
/// header attached (Issue #130 stage 2 review "s7") — every OTHER test
/// calling `send` for this route omits it on purpose, to exercise the 403
/// it's refused with otherwise. The header name/value are hardcoded here,
/// same convention `tests/auth.rs` already uses for `X-Serpiff-Token`
/// (`routes` is a private module of `serpiff-server`, so this integration
/// test crate can't import `routes::lsp_install::INSTALL_HEADER_NAME`
/// directly even if it were `pub(crate)`).
async fn send_install(router: &Router, uri: &str) -> (StatusCode, Value) {
    let request = Request::builder()
        .method("POST")
        .uri(uri)
        .header("x-serpiff-install", "1")
        .body(Body::empty())
        .expect("build request");
    let response = router.clone().oneshot(request).await.expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            panic!(
                "response body was not JSON: {e} (body: {:?})",
                String::from_utf8_lossy(&bytes)
            )
        })
    };
    (status, value)
}

/// Sends a request with a raw (possibly malformed) body, for exercising the
/// JSON-rejection path. Returns status and parsed JSON body (so the
/// `{"error": ...}` shape can be asserted, not just the status).
async fn send_raw(router: &Router, method: &str, uri: &str, raw_body: &str) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(raw_body.to_string()))
        .expect("build request");
    let response = router.clone().oneshot(request).await.expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            panic!(
                "response body was not JSON: {e} (body: {:?})",
                String::from_utf8_lossy(&bytes)
            )
        })
    };
    (status, value)
}

/// Reads SSE frames from an open response body until a data frame turns up
/// (skipping anything else, though in practice every frame axum's `Sse`
/// emits is a data frame), decoding it as UTF-8 text.
///
/// Panics if the body ends first — callers only use this against a stream
/// that's expected to still have an event waiting.
async fn next_sse_data_frame(body: &mut Body) -> String {
    loop {
        let frame = body
            .frame()
            .await
            .expect("SSE stream ended unexpectedly")
            .expect("SSE frame error");
        if let Some(data) = frame.data_ref() {
            return String::from_utf8_lossy(data).into_owned();
        }
        // Not a data frame (e.g. trailers): keep reading.
    }
}

async fn register_repo(router: &Router, path: &std::path::Path) -> Value {
    let (status, body) = send(
        router,
        "POST",
        "/api/repos",
        Some(json!({ "path": path.to_str().expect("utf8 path") })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "register_repo: {body:?}");
    body
}

async fn create_local_branch_session(router: &Router, repo_id: i64, branch: &str) -> Value {
    let (status, body) = send(
        router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": repo_id,
            "kind": { "type": "local_branch", "name": branch },
            "base_ref": "main",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create_session: {body:?}");
    // A managed session gets its worktree when it is opened (docs/design.md
    // §42): open it and wait for the assignment, so tests that read the
    // worktree find it.
    wait_for_worktree(router, body["id"].as_i64().expect("id")).await
}

/// Opens session `id` (`GET /api/sessions/{id}`, which starts the assignment of a managed
/// session's worktree) until it has stopped being prepared; returns the
/// session as that last reported it.
async fn wait_for_worktree(router: &Router, id: i64) -> Value {
    for _ in 0..400 {
        let (status, body) = send(router, "GET", &format!("/api/sessions/{id}?open=1"), None).await;
        assert_eq!(status, StatusCode::OK, "open session: {body:?}");
        if body["worktree_status"] != "preparing" && body["worktree_status"] != "unassigned" {
            return body;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the worktree of session {id} was not assigned in time");
}

/// `POST /api/sessions` only: a managed session has no worktree until it is
/// opened (docs/design.md §42).
async fn create_unopened_session(router: &Router, repo_id: i64, branch: &str) -> i64 {
    let (status, body) = send(
        router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": repo_id,
            "kind": { "type": "local_branch", "name": branch },
            "base_ref": "main",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create_session: {body:?}");
    assert_eq!(body["worktree_path"], "", "{body:?}");
    body["id"].as_i64().expect("id")
}

/// Waits for the `SessionUpdated` broadcast of session `id`.
async fn wait_for_session_updated(
    events: &mut tokio::sync::broadcast::Receiver<serpiff_server::Event>,
    id: i64,
) {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            if let Ok(serpiff_server::Event::SessionUpdated { session_id }) = events.recv().await
                && session_id.0 == id
            {
                return;
            }
        }
    })
    .await
    .expect("SessionUpdated was not broadcast");
}

/// docs/design.md §42 "割り当て": opening a managed session without a slot
/// answers at once with `preparing`, assigns in the background, and
/// broadcasts `SessionUpdated` when it is done; a later open reports `ok`
/// and a `slot-<n>` path.
#[tokio::test]
async fn opening_a_session_assigns_its_worktree_in_the_background() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let id = create_unopened_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let mut events = ctx.events.subscribe();

    let (status, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}?open=1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["worktree_status"], "preparing", "{info:?}");
    assert_eq!(info["worktree_path"], "");

    wait_for_session_updated(&mut events, id).await;
    let (_, info) = send(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(info["worktree_status"], "ok", "{info:?}");
    let path = std::path::PathBuf::from(info["worktree_path"].as_str().unwrap());
    assert!(path.ends_with("r/slot-1"), "{path:?}");
    assert!(path.join("a.txt").exists());
}

/// docs/design.md §42: a Head scope request of a session without a worktree
/// is a 503 `unassigned` (nothing for the web to ask again) and never starts the
/// assignment (only opening the session does); `source` reads the head from
/// git; `lsp/status` says `preparing`; nothing reads or starts in an empty
/// directory.
#[tokio::test]
async fn head_scope_requests_of_a_session_without_a_worktree_say_unassigned() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let id = create_unopened_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let mut events = ctx.events.subscribe();

    let hover = format!("/api/sessions/{id}/lsp/hover?path=a.go&line=1&character=0");
    let status_uri = format!("/api/sessions/{id}/lsp/status");
    // Unassigned: not a state the web asks again for, and no `preparing`.
    let (status, body) = send(&ctx.router, "GET", &hover, None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    assert_eq!(body["state"], "unassigned", "{body:?}");
    assert_eq!(body["code"], "worktree_unassigned", "{body:?}");
    assert_eq!(body["reason"], "the session has no worktree", "{body:?}");
    assert!(body.get("preparing").is_none(), "{body:?}");
    let (_, status_body) = send(&ctx.router, "GET", &status_uri, None).await;
    assert_eq!(status_body["worktree_unassigned"], true, "{status_body:?}");
    assert!(status_body.get("preparing").is_none(), "{status_body:?}");

    // `source` answers from git, at the session's head.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/source/a.txt"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["text"], "hello changed\n");
    let (status, _) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/source/nope.txt"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // So does `token-kind` (a `.txt` has no grammar: identifier).
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/token-kind?path=a.txt&line=1&character=0"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["kind"], "identifier", "{body:?}");
    let (status, _) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/token-kind?path=nope.txt&line=1&character=0"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // None of that started an assignment; a plain read does not
    // either.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (_, info) = send(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(info["worktree_status"], "unassigned", "{info:?}");
    assert_eq!(info["worktree_path"], "");

    // Opening it does (and the status stops saying `preparing` once done).
    send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}?open=1"),
        None,
    )
    .await;
    wait_for_session_updated(&mut events, id).await;
    let (_, info) = send(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(info["worktree_status"], "ok", "{info:?}");
    let (_, status_body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/lsp/status"),
        None,
    )
    .await;
    assert!(status_body.get("preparing").is_none(), "{status_body:?}");
}

/// An assignment under way: Head requests are `starting` with `preparing`,
/// and `lsp/status` says `preparing` (docs/design.md §42).
#[tokio::test]
async fn head_scope_requests_while_the_worktree_is_being_assigned_say_preparing() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let id = create_unopened_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let hover = format!("/api/sessions/{id}/lsp/hover?path=a.go&line=1&character=0");
    let status_uri = format!("/api/sessions/{id}/lsp/status");
    // Preparing (an assignment under way): `starting` with `preparing`.
    assert!(
        ctx.service
            .begin_managed_assignment(serpiff_core::store::SessionId(id))
            .unwrap()
    );
    let (status, body) = send(&ctx.router, "GET", &hover, None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    assert_eq!(body["state"], "starting", "{body:?}");
    assert_eq!(body["preparing"], "worktree", "{body:?}");
    assert!(body.get("code").is_none(), "{body:?}");
    let (_, status_body) = send(&ctx.router, "GET", &status_uri, None).await;
    assert_eq!(status_body["preparing"], true, "{status_body:?}");
    assert!(status_body.get("worktree_unassigned").is_none());
}

/// A plain GET reads without touching: `last_opened_at` stays.
#[tokio::test]
async fn a_plain_get_does_not_touch_the_session() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let id = create_unopened_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let (_, before) = send(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    let (_, after) = send(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(before["last_opened_at"], after["last_opened_at"]);
    let (_, touched) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}?open=1"),
        None,
    )
    .await;
    assert_ne!(before["last_opened_at"], touched["last_opened_at"]);
}

#[tokio::test]
async fn register_repo_returns_owner_and_name() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    assert_eq!(repo["owner"], "o");
    assert_eq!(repo["name"], "r");
    // No per-repo `worktree_root` override was given, so this falls back to
    // the server-wide config default (`build_ctx`'s own `worktrees_dir`).
    let expected_root = ctx._worktrees_dir.path().to_str().expect("utf8 path");
    assert_eq!(repo["effective_worktree_root"], expected_root);

    // `GET /api/repos` reports the same field for every listed repo, not
    // just the just-registered one's own `POST` response.
    let (status, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);
    let listed = repos.as_array().expect("array");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["effective_worktree_root"], expected_root);
}

#[tokio::test]
async fn register_repo_with_worktree_root_override_echoes_it_as_effective() {
    let ctx = build_ctx();
    let override_dir = TempDir::new().expect("override worktree dir");
    let override_path = override_dir.path().to_str().expect("utf8 path");

    let (status, body) = send(
        &ctx.router,
        "POST",
        "/api/repos",
        Some(json!({
            "path": ctx.repo_dir.path().to_str().expect("utf8 path"),
            "worktree_root": override_path,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["worktree_root"], override_path);
    assert_eq!(body["effective_worktree_root"], override_path);

    // And the override shows up the same way through `GET /api/repos` too.
    let (status, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);
    let listed = repos.as_array().expect("array");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["effective_worktree_root"], override_path);
}

#[tokio::test]
async fn re_registering_after_an_origin_rename_updates_owner_and_name() {
    let ctx = build_ctx();
    let first = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let first_id = first["id"].as_i64().expect("repo id");
    let out = std::process::Command::new("git")
        .current_dir(ctx.repo_dir.path())
        .args(["remote", "set-url", "origin", "git@github.com:o2/r2.git"])
        .output()
        .expect("git remote set-url");
    assert!(out.status.success());

    let (status, body) = send(
        &ctx.router,
        "POST",
        "/api/repos",
        Some(json!({ "path": ctx.repo_dir.path().to_str().unwrap() })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["existing_repo_id"], json!(first_id));

    let (status, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);
    let listed = repos.as_array().expect("array");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["owner"], "o2");
    assert_eq!(listed[0]["name"], "r2");
}

#[tokio::test]
async fn re_registering_with_a_non_github_origin_is_an_error_and_keeps_the_row() {
    let ctx = build_ctx();
    register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let out = std::process::Command::new("git")
        .current_dir(ctx.repo_dir.path())
        .args([
            "remote",
            "set-url",
            "origin",
            "https://gitlab.com/o2/r2.git",
        ])
        .output()
        .expect("git remote set-url");
    assert!(out.status.success());

    let (status, body) = send(
        &ctx.router,
        "POST",
        "/api/repos",
        Some(json!({ "path": ctx.repo_dir.path().to_str().unwrap() })),
    )
    .await;
    assert!(status.is_client_error(), "{status} {body:?}");
    assert_ne!(status, StatusCode::CONFLICT, "{body:?}");

    let (_, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    let listed = repos.as_array().expect("array");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["owner"], "o");
    assert_eq!(listed[0]["name"], "r");
}

#[tokio::test]
async fn duplicate_repo_registration_is_conflict_with_existing_repo_id() {
    let ctx = build_ctx();
    let first = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let first_id = first["id"].as_i64().expect("repo id");

    let (status, body) = send(
        &ctx.router,
        "POST",
        "/api/repos",
        Some(json!({ "path": ctx.repo_dir.path().to_str().unwrap() })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert!(body["error"].is_string());
    assert_eq!(body["existing_repo_id"], json!(first_id));

    // Only the first registration actually happened.
    let (status, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(repos.as_array().expect("array").len(), 1);
}

#[tokio::test]
async fn pull_request_preview_for_unknown_repo_is_not_found() {
    // The repo lookup itself fails (no such row), so this never reaches the
    // GitHub token/network step at all — deterministic without a mock
    // GitHub server, same reasoning as the PR-session-creation tests above.
    let ctx = build_ctx();

    let (status, body) = send(&ctx.router, "GET", "/api/repos/999/pulls/1", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn worktrees_for_unknown_repo_is_not_found() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/repos/999/worktrees", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn worktrees_lists_the_main_checkout_and_external_worktrees_but_not_managed_ones() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("id");

    let external = tempfile::TempDir::new().expect("tempdir");
    let external_path = external.path().join("topic-wt");
    run(
        ctx.repo_dir.path(),
        &[
            "worktree",
            "add",
            "-q",
            "--detach",
            external_path.to_str().expect("utf8"),
            "feature",
        ],
    );
    // A session creates a managed worktree under the worktree root; it must
    // not be suggested.
    create_local_branch_session(&ctx.router, repo_id, "feature").await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/repos/{repo_id}/worktrees"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let list = body.as_array().expect("array");
    assert_eq!(list.len(), 2, "{body:?}");
    assert_eq!(list[0]["branch"], "main");
    assert!(list[1]["branch"].is_null());
    assert!(list[1]["head_sha"].is_string());
    let listed = std::fs::canonicalize(list[1]["path"].as_str().expect("path")).expect("canon");
    assert_eq!(
        listed,
        std::fs::canonicalize(&external_path).expect("canon")
    );
}

#[tokio::test]
async fn branches_for_unknown_repo_is_not_found() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/repos/999/branches", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

/// Like [`setup_repo`], with `main` committed on 2020-01-01 and `feature`
/// on 2020-01-02 — for the branch picker's ordering.
fn setup_repo_with_dated_branches() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.txt", "hello\n");
    commit_all_at(dir.path(), "init", "2020-01-01T00:00:00Z");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.txt", "hello changed\n");
    commit_all_at(dir.path(), "feature work", "2020-01-02T00:00:00Z");
    run(dir.path(), &["checkout", "-q", "main"]);
    dir
}

#[tokio::test]
async fn branches_lists_newest_first_with_worktree_and_session() {
    let ctx = build_ctx_with(setup_repo_with_dated_branches(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("id");

    // `feature` comes from `setup_repo`; add an external worktree on a third
    // branch.
    let external = tempfile::TempDir::new().expect("tempdir");
    let external_path = external.path().join("wt");
    run(
        ctx.repo_dir.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "topic",
            external_path.to_str().expect("utf8"),
            "main",
        ],
    );
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/repos/{repo_id}/branches"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["total"], 3, "{body:?}");
    let branches = body["branches"].as_array().expect("array");
    let by_name = |n: &str| {
        branches
            .iter()
            .find(|b| b["name"] == n)
            .unwrap_or_else(|| panic!("no {n}: {body:?}"))
    };
    // `feature`'s commit is the newest of the three.
    assert_eq!(branches[0]["name"], "feature");
    assert_eq!(branches[0]["subject"], "feature work");
    assert!(
        branches[0]["committed_at"]
            .as_str()
            .expect("date")
            .contains('T')
    );
    assert_eq!(by_name("feature")["session_id"], session["id"]);
    assert!(by_name("feature")["worktree"].is_null());
    assert!(by_name("main")["session_id"].is_null());
    // `main` is checked out in the main checkout.
    assert!(by_name("main")["worktree"]["path"].is_string());
    assert!(by_name("main")["worktree"]["display_path"].is_string());
    let topic_wt = by_name("topic")["worktree"]["path"].as_str().expect("path");
    assert_eq!(
        std::fs::canonicalize(topic_wt).expect("canon"),
        std::fs::canonicalize(&external_path).expect("canon")
    );
}

#[tokio::test]
async fn pull_requests_picker_for_unknown_repo_is_not_found() {
    // Same reasoning as `pull_request_preview_for_unknown_repo_is_not_found`
    // above: the repo lookup fails before any token/GitHub step, so this is
    // deterministic without a mock GitHub server.
    let ctx = build_ctx();

    let (status, body) = send(&ctx.router, "GET", "/api/repos/999/pulls", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn pull_requests_picker_is_unauthorized_without_a_token() {
    // Exercises the route's shape offline (no real GitHub call): once the
    // repo itself resolves, the next step is a token — `TokenSource::Env`
    // with `GITHUB_TOKEN` unset fails there deterministically, same
    // reasoning/skip condition as
    // `create_pull_request_session_without_base_ref_is_unauthorized_without_a_token`.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let ctx = build_ctx_full(setup_repo(), TokenSource::Env, 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/repos/{repo_id}/pulls"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn review_requests_is_ok_and_empty_without_repos_even_without_a_token() {
    // No registered repo: the route answers before it resolves a token, so
    // `TokenSource::Env` with nothing set still gives 200 (docs/design.md §34).
    // That GitHub is not called is guaranteed by the core test
    // `review_requests_at_does_not_call_github_without_repos`; this test only
    // proves the token is not resolved when `GITHUB_TOKEN` is unset.
    let ctx = build_ctx_full(setup_repo(), TokenSource::Env, 20_000, 5 * 1024 * 1024);

    let (status, body) = send(&ctx.router, "GET", "/api/review-requests", None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body, serde_json::json!({ "items": [], "total": 0 }));
}

#[tokio::test]
async fn review_requests_is_unauthorized_without_a_token() {
    // Same reasoning/skip condition as `pull_requests_picker_is_unauthorized_without_a_token`.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let ctx = build_ctx_full(setup_repo(), TokenSource::Env, 20_000, 5 * 1024 * 1024);
    register_repo(&ctx.router, ctx.repo_dir.path()).await;

    let (status, body) = send(&ctx.router, "GET", "/api/review-requests", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn review_request_marks_accept_valid_writes_without_a_token() {
    // GitHub is not called and no repo needs to be registered.
    let ctx = build_ctx_full(setup_repo(), TokenSource::Env, 20_000, 5 * 1024 * 1024);

    let (status, body) = send(
        &ctx.router,
        "POST",
        "/api/review-requests/seen",
        Some(serde_json::json!({ "items": [
            { "owner": "Noi", "name": "Serpiff", "number": 7, "requested_at": "2026-10-08T12:00:00Z" },
            { "owner": "noi", "name": "serpiff", "number": 8, "requested_at": "2026-10-08T21:00:00.5+09:00" },
        ] })),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body:?}");

    let (status, body) = send(
        &ctx.router,
        "POST",
        "/api/review-requests/seen",
        Some(serde_json::json!({ "items": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body:?}");

    let marks = ctx
        .service
        .store()
        .list_review_request_marks()
        .expect("list marks");
    assert_eq!(marks.len(), 2);
    assert_eq!(marks[0].owner, "noi");
    assert_eq!(marks[0].name, "serpiff");
    assert_eq!(marks[0].number, 7);
    assert_eq!(
        marks[1].seen_requested_at.as_deref(),
        Some("2026-10-08T21:00:00.5+09:00")
    );

    for dismissed in [true, false] {
        let (status, body) = send(
            &ctx.router,
            "PUT",
            "/api/review-requests/dismissed",
            Some(serde_json::json!({
                "owner": "noi", "name": "serpiff", "number": 7,
                "requested_at": "2026-10-08T12:00:00Z", "dismissed": dismissed,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{body:?}");
    }
}

#[tokio::test]
async fn review_request_marks_reject_invalid_input() {
    let ctx = build_ctx();
    let good = serde_json::json!({
        "owner": "noi", "name": "serpiff", "number": 7, "requested_at": "2026-10-08T12:00:00Z",
    });
    let with = |field: &str, value: Value| {
        let mut item = good.clone();
        item[field] = value;
        item
    };
    let bad_items = [
        with("requested_at", Value::from("yesterday")),
        with("requested_at", Value::from("2026-10-08")),
        with("owner", Value::from("")),
        with("name", Value::from("  ")),
        with("number", Value::from(0)),
        with("number", Value::from(-3)),
        with("number", Value::from("7")),
    ];
    for item in &bad_items {
        let (status, body) = send(
            &ctx.router,
            "POST",
            "/api/review-requests/seen",
            Some(serde_json::json!({ "items": [good.clone(), item] })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "seen {item}: {body:?}");
        assert!(body["error"].is_string());

        let mut put_body = item.clone();
        put_body["dismissed"] = Value::from(true);
        let (status, body) = send(
            &ctx.router,
            "PUT",
            "/api/review-requests/dismissed",
            Some(put_body),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "dismissed {item}: {body:?}"
        );
    }
    // A rejected `seen` writes nothing, not even its valid items.
    assert_eq!(
        ctx.service
            .store()
            .list_review_request_marks()
            .expect("list marks"),
        vec![]
    );
    // Wrong JSON shapes.
    for (method, uri, body) in [
        ("POST", "/api/review-requests/seen", serde_json::json!({})),
        ("POST", "/api/review-requests/seen", serde_json::json!([])),
        (
            "POST",
            "/api/review-requests/seen",
            serde_json::json!({ "items": [{}] }),
        ),
        ("PUT", "/api/review-requests/dismissed", good.clone()),
        (
            "PUT",
            "/api/review-requests/dismissed",
            serde_json::json!({}),
        ),
    ] {
        let (status, _) = send(&ctx.router, method, uri, Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{method} {uri} {body}");
    }
}

#[tokio::test]
async fn branch_pull_for_unknown_repo_is_not_found() {
    let ctx = build_ctx();

    let (status, body) = send(
        &ctx.router,
        "GET",
        "/api/repos/999/branch-pull?branch=feature",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn branch_pull_without_a_branch_is_a_bad_request() {
    let ctx = build_ctx();

    for uri in [
        "/api/repos/999/branch-pull",
        "/api/repos/999/branch-pull?branch=",
        "/api/repos/999/branch-pull?branch=%20%20",
    ] {
        let (status, body) = send(&ctx.router, "GET", uri, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body:?}");
        assert!(body["error"].is_string());
    }
}

#[tokio::test]
async fn branch_pull_is_unauthorized_without_a_token() {
    // Same reasoning/skip condition as
    // `pull_requests_picker_is_unauthorized_without_a_token`.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let ctx = build_ctx_full(setup_repo(), TokenSource::Env, 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/repos/{repo_id}/branch-pull?branch=feature"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn full_session_flow_list_diff_state_refresh() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");

    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    assert_eq!(session["worktree_mode"], "managed");

    // Files changed relative to `main`.
    let (status, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let files = files.as_array().expect("files array");
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["path"], "a.txt");
    assert_eq!(files[0]["viewed"], false);

    // Diff for that file.
    let (status, diff) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diff/a.txt"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(diff["binary"], false);
    assert!(diff["rows"].as_array().is_some_and(|r| !r.is_empty()));

    // Mark it viewed.
    let (status, state) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.txt"),
        Some(json!({ "viewed": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(state["path"], "a.txt");
    assert_eq!(state["viewed"], true);

    // Session info: flattened record + a live worktree status.
    let (status, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(info["worktree_status"], "ok");
    assert!(info.get("record").is_none(), "should be flat: {info:?}");
    assert_eq!(info["id"], session_id);
    let last_opened_at_1 = info["last_opened_at"]
        .as_str()
        .expect("last_opened_at")
        .to_string();

    // A later GET with `?open=1` should bump `last_opened_at` again (a plain
    // GET is a pure read). The store's timestamps have millisecond
    // resolution (see `serpiff_core::store`'s `NOW_SQL`), so a short sleep
    // is enough to guarantee a different value deterministically, without
    // depending on wall-clock second boundaries.
    tokio::time::sleep(Duration::from_millis(50)).await;
    let (status, info2) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}?open=1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let last_opened_at_2 = info2["last_opened_at"]
        .as_str()
        .expect("last_opened_at")
        .to_string();
    assert_ne!(
        last_opened_at_1, last_opened_at_2,
        "GET /api/sessions/:id?open=1 should touch last_opened_at"
    );

    // Nothing changed upstream: refresh is a no-op.
    let (status, outcome) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(outcome["type"], "unchanged");
}

/// A failed manual refresh of a local-branch session stores its error in
/// `poll_error` (broadcasting `SessionUpdated`) and a later successful one
/// clears it (docs/design.md §1 "巡回の失敗の通知").
#[tokio::test]
async fn manual_refresh_records_and_clears_poll_error() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    assert_eq!(session["poll_error"], Value::Null);
    let uri = format!("/api/sessions/{session_id}/refresh");
    let mut events = ctx.events.subscribe();

    // The branch disappears: following its head fails.
    run(
        ctx.repo_dir.path(),
        &["branch", "-q", "-m", "feature", "gone"],
    );
    let (status, body) = send(&ctx.router, "POST", &uri, None).await;
    assert!(!status.is_success(), "{body:?}");
    let (_, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    let error = info["poll_error"].as_str().expect("poll_error is set");
    assert!(!error.is_empty());
    match events.try_recv() {
        Ok(serpiff_server::Event::SessionUpdated { session_id: got }) => {
            assert_eq!(got.0, session_id)
        }
        other => panic!("expected SessionUpdated, got {other:?}"),
    }

    // The same failure again changes nothing, so nothing is broadcast.
    let (status, _) = send(&ctx.router, "POST", &uri, None).await;
    assert!(!status.is_success());
    assert!(events.try_recv().is_err(), "unchanged value must be quiet");

    // The branch is back: the next refresh succeeds and clears it.
    run(
        ctx.repo_dir.path(),
        &["branch", "-q", "-m", "gone", "feature"],
    );
    let (status, body) = send(&ctx.router, "POST", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let (_, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_eq!(info["poll_error"], Value::Null);
    assert!(matches!(
        events.try_recv(),
        Ok(serpiff_server::Event::SessionUpdated { .. })
    ));
}

/// A manual refresh that succeeds sets `polled_at` (returned by
/// `GET /api/sessions/{id}`) and broadcasts `Polled`; a failed one leaves the
/// earlier value alone and broadcasts nothing of the kind (docs/design.md §38
/// "同期した時刻"). `auto_update` follows the server's polling.
#[tokio::test]
async fn manual_refresh_sets_polled_at_only_on_success() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let info_uri = format!("/api/sessions/{session_id}");
    let uri = format!("/api/sessions/{session_id}/refresh");
    let get_info = || send(&ctx.router, "GET", &info_uri, None);

    // Nothing has polled yet.
    let (_, info) = get_info().await;
    assert_eq!(info["polled_at"], Value::Null);
    assert_eq!(info["auto_update"], true);
    let mut events = ctx.events.subscribe();

    // A failed refresh does not set it.
    run(
        ctx.repo_dir.path(),
        &["branch", "-q", "-m", "feature", "gone"],
    );
    let (status, _) = send(&ctx.router, "POST", &uri, None).await;
    assert!(!status.is_success());
    let (_, info) = get_info().await;
    assert_eq!(info["polled_at"], Value::Null);
    while let Ok(event) = events.try_recv() {
        assert!(!matches!(event, serpiff_server::Event::Polled { .. }));
    }

    // A successful one does, and says so on the event stream.
    run(
        ctx.repo_dir.path(),
        &["branch", "-q", "-m", "gone", "feature"],
    );
    let (status, body) = send(&ctx.router, "POST", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let (_, info) = get_info().await;
    let first = info["polled_at"]
        .as_str()
        .expect("polled_at is set")
        .to_string();
    assert!(first.ends_with('Z') && first.len() == 20, "{first}");
    let mut polled = None;
    while let Ok(event) = events.try_recv() {
        if let serpiff_server::Event::Polled { session_ids, at } = event {
            assert_eq!(
                session_ids.iter().map(|id| id.0).collect::<Vec<_>>(),
                [session_id]
            );
            polled = Some(at);
        }
    }
    assert_eq!(polled.as_deref(), Some(first.as_str()));

    // Failing again keeps the last success.
    run(
        ctx.repo_dir.path(),
        &["branch", "-q", "-m", "feature", "gone"],
    );
    let (status, _) = send(&ctx.router, "POST", &uri, None).await;
    assert!(!status.is_success());
    let (_, info) = get_info().await;
    assert_eq!(info["polled_at"], first.as_str());
}

/// Another session's `polled` does not reach this session's SSE stream, and
/// the frame names this session.
#[tokio::test]
async fn sse_stream_does_not_carry_another_sessions_polled() {
    let ctx = build_ctx();
    run(ctx.repo_dir.path(), &["branch", "other", "feature"]);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let mine = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let mine = mine["id"].as_i64().expect("session id");
    let other = create_local_branch_session(&ctx.router, repo_id, "other").await;
    let other = other["id"].as_i64().expect("session id");
    let sse_response = ctx
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/sessions/{mine}/events"))
                .body(Body::empty())
                .expect("build request"),
        )
        .await
        .expect("call router");
    let mut body = sse_response.into_body();

    for id in [other, mine] {
        let (status, _) = send(
            &ctx.router,
            "POST",
            &format!("/api/sessions/{id}/refresh"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
    // The first frame is mine, though the other session was refreshed first.
    let frame = next_sse_data_frame(&mut body).await;
    assert!(frame.contains("event: polled"), "frame was: {frame:?}");
    assert!(
        frame.contains(&format!("\"session_id\":{mine}")),
        "frame was: {frame:?}"
    );
}

/// The SSE stream of a session carries its own `polled` events, with `at`.
#[tokio::test]
async fn sse_stream_emits_polled_event_on_a_successful_refresh() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let sse_response = ctx
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/sessions/{session_id}/events"))
                .body(Body::empty())
                .expect("build request"),
        )
        .await
        .expect("call router");
    assert_eq!(sse_response.status(), StatusCode::OK);
    let mut body = sse_response.into_body();

    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frame = next_sse_data_frame(&mut body).await;
    assert!(frame.contains("event: polled"), "frame was: {frame:?}");
    assert!(frame.contains("\"at\":\""), "frame was: {frame:?}");
    assert!(
        frame.contains("\"type\":\"polled\""),
        "frame was: {frame:?}"
    );
    assert!(
        frame.contains(&format!("\"session_id\":{session_id}")),
        "frame was: {frame:?}"
    );
}

#[tokio::test]
async fn put_state_checks_the_viewed_head_and_maps_a_mismatch_to_head_moved() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let head = session["head_sha"].as_str().expect("head_sha").to_string();
    let uri = format!("/api/sessions/{session_id}/state/a.txt");
    let stale = "0".repeat(40);

    // A Viewed mark against another head: 409 `head_moved`, nothing written.
    let (status, body) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "viewed": true, "head_sha": stale })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["code"], "head_moved");
    let (_, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
        None,
    )
    .await;
    assert_eq!(files[0]["viewed"], false);

    // Not a Viewed mark: the stale head is not checked.
    let (status, body) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "viewed": false, "head_sha": stale })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let (status, body) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "collapsed": true, "head_sha": stale })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");

    // The current head passes, and the mark is written.
    let (status, body) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "viewed": true, "head_sha": head })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["viewed"], true);

    // Not a sha at all: 400.
    let (status, _) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "viewed": true, "head_sha": "nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn oversized_file_reports_too_large_in_files_and_diff() {
    // max_diff_lines = 5: well under big.txt's 30 lines each side, but
    // a.txt's one-line change stays under it.
    let ctx = build_ctx_with(setup_repo_with_big_file(), 5, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let files = files.as_array().expect("files array");
    let big = files
        .iter()
        .find(|f| f["path"] == "big.txt")
        .expect("big.txt in files");
    assert_eq!(big["too_large"], true);
    assert_eq!(big["added"], 0);
    assert_eq!(big["removed"], 0);
    let small = files
        .iter()
        .find(|f| f["path"] == "a.txt")
        .expect("a.txt in files");
    assert_eq!(small["too_large"], false);

    let (status, diff) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diff/big.txt"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(diff["too_large"], true);
    assert_eq!(diff["binary"], false);
    assert!(diff["rows"].as_array().is_some_and(|r| r.is_empty()));

    let (status, diff) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diff/a.txt"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(diff["too_large"], false);
}

#[tokio::test]
async fn force_query_shows_an_oversized_file_in_the_diff_routes() {
    let ctx = build_ctx_with(setup_repo_with_big_file(), 5, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, diff) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diff/big.txt?force=true"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{diff:?}");
    assert_eq!(diff["too_large"], false);
    assert!(diff["rows"].as_array().is_some_and(|r| !r.is_empty()));
    assert!(diff["decls"].is_null());

    // `force=false` and a malformed value behave as documented.
    let (_, diff) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diff/big.txt?force=false"),
        None,
    )
    .await;
    assert_eq!(diff["too_large"], true);
    let (status, _) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diff/big.txt?force=maybe"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, commits) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/commits"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{commits:?}");
    let sha = commits["commits"][0]["sha"].as_str().expect("sha");
    let (status, diff) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/commits/{sha}/diff/big.txt"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{diff:?}");
    assert_eq!(diff["too_large"], true);
    let (status, diff) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/commits/{sha}/diff/big.txt?force=true"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{diff:?}");
    assert_eq!(diff["too_large"], false);
    assert!(diff["rows"].as_array().is_some_and(|r| !r.is_empty()));
    assert!(diff["decls"].is_null());
}

#[tokio::test]
async fn unknown_session_is_not_found() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/sessions/999999", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn unknown_diff_path_is_not_found() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diff/does-not-exist.txt"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn malformed_json_body_is_bad_request() {
    let ctx = build_ctx();
    let (status, body) = send_raw(&ctx.router, "POST", "/api/repos", "{not valid json").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"].is_string(), "{body:?}");
}

#[tokio::test]
async fn put_state_with_invalid_body_is_bad_request() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send_raw(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.txt"),
        "{not valid json",
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn create_session_with_nonexistent_branch_is_bad_request() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");

    let (status, body) = send(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": repo_id,
            "kind": { "type": "local_branch", "name": "nope" },
            "base_ref": "main",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn create_session_for_the_same_branch_twice_is_conflict_with_existing_session_id() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");

    let first = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let first_id = first["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": repo_id,
            "kind": { "type": "local_branch", "name": "feature" },
            "base_ref": "main",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert!(body["error"].is_string());
    assert_eq!(body["existing_session_id"], json!(first_id));

    // Only the first session was actually created.
    let (status, sessions) = send(&ctx.router, "GET", "/api/sessions", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sessions.as_array().expect("array").len(), 1);
}

#[tokio::test]
async fn create_pull_request_session_without_base_ref_is_unauthorized_without_a_token() {
    // `TokenSource::Env` fails at the token step itself when `GITHUB_TOKEN`
    // is unset, with no network call — deterministic on any machine, unlike
    // `TokenSource::Gh`'s real `gh auth token`. But this test doesn't own
    // that env var (mutating it would race with any other test in this
    // binary that reads/writes it, and doing so safely needs `unsafe` in
    // this edition), so it only runs when the ambient environment already
    // has it unset, rather than forcing that itself.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let ctx = build_ctx_full(setup_repo(), TokenSource::Env, 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");

    let (status, body) = send(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": repo_id,
            "kind": { "type": "pull_request", "number": 1 },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
    assert!(body["error"].is_string());

    // No fallback to `origin/main`: the session must not have been created
    // at all.
    let (status, sessions) = send(&ctx.router, "GET", "/api/sessions", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sessions.as_array().expect("array").len(), 0);
}

#[tokio::test]
async fn delete_session_keeps_the_slot_directory_and_second_delete_is_not_found() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let worktree_path =
        std::path::PathBuf::from(session["worktree_path"].as_str().expect("worktree_path"));
    assert!(worktree_path.exists(), "worktree should exist after create");

    let (status, _) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    // The slot goes back to the pool with its directory (docs/design.md §42).
    assert!(
        worktree_path.exists(),
        "the slot's directory is kept for the next session"
    );

    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn delete_repo_removes_its_sessions_and_worktrees() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let mut worktrees = Vec::new();
    let mut session_ids = Vec::new();
    for branch in ["feature", "main"] {
        let session = create_local_branch_session(&ctx.router, repo_id, branch).await;
        session_ids.push(session["id"].as_i64().expect("session id"));
        let path =
            std::path::PathBuf::from(session["worktree_path"].as_str().expect("worktree_path"));
        assert!(path.exists());
        worktrees.push(path);
    }

    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/repos/{repo_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body:?}");
    assert!(worktrees.iter().all(|p| !p.exists()));

    let (status, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(repos.as_array().expect("array").len(), 0);
    let (status, sessions) = send(&ctx.router, "GET", "/api/sessions", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sessions.as_array().expect("array").len(), 0);
    for session_id in session_ids {
        let (status, _) = send(
            &ctx.router,
            "GET",
            &format!("/api/sessions/{session_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
    // The local clone is left alone.
    assert!(ctx.repo_dir.path().join(".git").exists());
}

/// A failure part-way stops the delete and keeps the repo row; once the
/// cause is gone, deleting again resumes and finishes the job.
#[cfg(unix)]
#[tokio::test]
async fn delete_repo_keeps_the_repo_after_a_failure_and_resumes() {
    use std::os::unix::fs::PermissionsExt;

    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let worktree_path =
        std::path::PathBuf::from(session["worktree_path"].as_str().expect("worktree_path"));
    let name_dir = worktree_path.parent().expect("name dir").to_path_buf();

    // Without write permission on `<root>/<name>`, git can't remove the
    // worktree directory.
    std::fs::set_permissions(&name_dir, std::fs::Permissions::from_mode(0o555)).expect("chmod");
    let (status, _) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/repos/{repo_id}"),
        None,
    )
    .await;
    std::fs::set_permissions(&name_dir, std::fs::Permissions::from_mode(0o755)).expect("chmod");

    if status == StatusCode::NO_CONTENT {
        // Running as a user that ignores directory permissions (root).
        return;
    }
    assert!(status.is_server_error(), "{status}");
    let (_, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos.as_array().expect("array").len(), 1);

    // With permissions back, a second delete finishes the job.
    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/repos/{repo_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body:?}");
    let (_, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos.as_array().expect("array").len(), 0);
    let (_, sessions) = send(&ctx.router, "GET", "/api/sessions", None).await;
    assert_eq!(sessions.as_array().expect("array").len(), 0);
    assert!(!worktree_path.exists());
    assert!(!name_dir.exists());
}

#[tokio::test]
async fn delete_repo_unknown_id_is_not_found() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "DELETE", "/api/repos/999", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn events_endpoint_404s_for_unknown_session() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/sessions/999999/events", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn sse_events_endpoint_is_event_stream() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let request = Request::builder()
        .method("GET")
        .uri(format!("/api/sessions/{session_id}/events"))
        .body(Body::empty())
        .expect("build request");
    let response = ctx
        .router
        .clone()
        .oneshot(request)
        .await
        .expect("call router");
    assert_eq!(response.status(), StatusCode::OK);
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .expect("content-type header")
        .to_str()
        .expect("ascii header");
    assert!(
        content_type.starts_with("text/event-stream"),
        "content-type was {content_type:?}"
    );
}

#[tokio::test]
async fn sse_stream_emits_head_updated_event_on_refresh() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    // Open the SSE stream *before* the head moves, so the connection is
    // already subscribed when `refresh` broadcasts.
    let sse_request = Request::builder()
        .method("GET")
        .uri(format!("/api/sessions/{session_id}/events"))
        .body(Body::empty())
        .expect("build request");
    let sse_response = ctx
        .router
        .clone()
        .oneshot(sse_request)
        .await
        .expect("call router");
    assert_eq!(sse_response.status(), StatusCode::OK);
    let mut body = sse_response.into_body();

    // Advance `feature` past the session's current head.
    run(ctx.repo_dir.path(), &["checkout", "-q", "feature"]);
    write_file(ctx.repo_dir.path(), "a.txt", "hello changed again\n");
    commit_all(ctx.repo_dir.path(), "more feature work");
    run(ctx.repo_dir.path(), &["checkout", "-q", "main"]);

    let (status, outcome) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{outcome:?}");
    assert_eq!(outcome["type"], "updated", "{outcome:?}");
    let new_head = outcome["new_head"]
        .as_str()
        .expect("new_head sha")
        .to_string();

    // The successful refresh also announces `polled` (docs/design.md §38).
    let mut frame_text = next_sse_data_frame(&mut body).await;
    if frame_text.contains("event: polled") {
        frame_text = next_sse_data_frame(&mut body).await;
    }
    assert!(
        frame_text.contains("event: head_updated"),
        "frame was: {frame_text:?}"
    );
    assert!(
        frame_text.contains(&new_head),
        "frame {frame_text:?} did not contain new head {new_head:?}"
    );
}

/// Issue #1416: a manual refresh where only the base moved (the head is the
/// same, the merge-base is not) is `updated` with `old_head == new_head`, and
/// the SSE stream announces it as `head_updated`.
#[tokio::test]
async fn manual_refresh_of_a_base_only_change_is_updated_with_the_same_head() {
    let ctx = build_ctx();
    let dir = ctx.repo_dir.path();
    // `top` is two commits ahead of `main`, the first of which `main` takes in later.
    run(dir, &["checkout", "-q", "-b", "stacked", "main"]);
    write_file(dir, "m.txt", "m\n");
    commit_all(dir, "lower layer");
    run(dir, &["checkout", "-q", "-b", "top"]);
    write_file(dir, "t.txt", "t\n");
    commit_all(dir, "upper layer");
    run(dir, &["checkout", "-q", "main"]);
    let repo = register_repo(&ctx.router, dir).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "top").await;
    let session_id = session["id"].as_i64().expect("session id");
    let head = session["head_sha"].as_str().expect("head").to_string();
    let old_merge_base = session["merge_base_sha"].as_str().expect("mb").to_string();

    let sse_response = ctx
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/sessions/{session_id}/events"))
                .body(Body::empty())
                .expect("build request"),
        )
        .await
        .expect("call router");
    let mut body = sse_response.into_body();

    // The base takes in the lower layer; the head does not move.
    run(dir, &["merge", "-q", "--ff-only", "stacked"]);
    let (status, outcome) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{outcome:?}");
    assert_eq!(outcome["type"], "updated", "{outcome:?}");
    assert_eq!(outcome["old_head"], head);
    assert_eq!(outcome["new_head"], head);
    let (_, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_ne!(
        info["merge_base_sha"].as_str(),
        Some(old_merge_base.as_str())
    );
    assert_eq!(info["head_sha"], head);

    let mut frame_text = next_sse_data_frame(&mut body).await;
    if frame_text.contains("event: polled") {
        frame_text = next_sse_data_frame(&mut body).await;
    }
    assert!(
        frame_text.contains("event: head_updated")
            && frame_text.contains(&format!("\"old_head\":\"{head}\",\"new_head\":\"{head}\"")),
        "frame was: {frame_text:?}"
    );
}

/// A repo whose `feature` branch changes a generated Go file (`gen.go`,
/// `Foo` only) and an ordinary one (`plain.go`) — Issue #305.
fn setup_repo_with_generated_go_file() -> TempDir {
    const GEN_BASE: &str = "// Code generated by tool. DO NOT EDIT.\n\npackage foo\n\nfunc Foo() {\n\treturn 1\n}\n\nfunc Bar() {\n\treturn 2\n}\n";
    const GEN_HEAD: &str = "// Code generated by tool. DO NOT EDIT.\n\npackage foo\n\nfunc Foo() {\n\treturn 100\n}\n\nfunc Bar() {\n\treturn 2\n}\n";
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "gen.go", GEN_BASE);
    write_file(dir.path(), "plain.go", GO_BASE);
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "gen.go", GEN_HEAD);
    write_file(dir.path(), "plain.go", GO_HEAD_FOO_CHANGED);
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);
    dir
}

/// What `ui_language: auto` resolves to here (the OS decides, so tests must not pin it).
fn os_lang() -> &'static str {
    serpiff_i18n::UiLanguage::Auto.resolve().code()
}

#[tokio::test]
async fn settings_get_defaults_off_and_put_is_a_partial_update() {
    let ctx = build_ctx();

    let (status, body) = send(&ctx.router, "GET", "/api/settings", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({ "auto_view_generated": false, "suggestion_ai_heading": false, "lsp_update_check": true, "ui_language": "auto", "voice_language": "auto", "language": os_lang() })
    );

    // An empty body changes nothing and answers with the whole settings.
    let (status, body) = send(&ctx.router, "PUT", "/api/settings", Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body,
        json!({ "auto_view_generated": false, "suggestion_ai_heading": false, "lsp_update_check": true, "ui_language": "auto", "voice_language": "auto", "language": os_lang() })
    );

    let (status, body) = send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "auto_view_generated": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body,
        json!({ "auto_view_generated": true, "suggestion_ai_heading": false, "lsp_update_check": true, "ui_language": "auto", "voice_language": "auto", "language": os_lang() })
    );

    let (_, body) = send(&ctx.router, "GET", "/api/settings", None).await;
    assert_eq!(
        body,
        json!({ "auto_view_generated": true, "suggestion_ai_heading": false, "lsp_update_check": true, "ui_language": "auto", "voice_language": "auto", "language": os_lang() })
    );

    // A malformed value is rejected, and nothing changes.
    let (status, _) = send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "auto_view_generated": "yes" })),
    )
    .await;
    assert!(status.is_client_error(), "{status}");
    let (_, body) = send(&ctx.router, "GET", "/api/settings", None).await;
    assert_eq!(
        body,
        json!({ "auto_view_generated": true, "suggestion_ai_heading": false, "lsp_update_check": true, "ui_language": "auto", "voice_language": "auto", "language": os_lang() })
    );

    // The heading setting round-trips and leaves the other one alone.
    let (status, body) = send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "suggestion_ai_heading": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body,
        json!({ "auto_view_generated": true, "suggestion_ai_heading": true, "lsp_update_check": true, "ui_language": "auto", "voice_language": "auto", "language": os_lang() })
    );
    let (_, body) = send(&ctx.router, "GET", "/api/settings", None).await;
    assert_eq!(
        body,
        json!({ "auto_view_generated": true, "suggestion_ai_heading": true, "lsp_update_check": true, "ui_language": "auto", "voice_language": "auto", "language": os_lang() })
    );
}

#[tokio::test]
async fn settings_ui_language_is_a_setting_and_language_is_read_only() {
    let ctx = build_ctx();

    let (status, body) = send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "ui_language": "ja" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["ui_language"], "ja");
    assert_eq!(body["language"], "ja");
    assert_eq!(body["auto_view_generated"], false);
    let (_, body) = send(&ctx.router, "GET", "/api/settings", None).await;
    assert_eq!(
        (&body["ui_language"], &body["language"]),
        (&json!("ja"), &json!("ja"))
    );

    // `auto` follows the OS, which the test does not pin down.
    let (status, body) = send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "ui_language": "auto" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["ui_language"], "auto");
    assert!(["en", "ja"].contains(&body["language"].as_str().unwrap()));

    // An unknown language, and the read-only `language`, are 400s that
    // change nothing.
    for bad in [json!({ "ui_language": "fr" }), json!({ "language": "en" })] {
        let (status, _) = send(&ctx.router, "PUT", "/api/settings", Some(bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    let (_, body) = send(&ctx.router, "GET", "/api/settings", None).await;
    assert_eq!(body["ui_language"], "auto");
}

#[tokio::test]
async fn settings_change_broadcasts_settings_updated_once_per_real_change() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let sse_response = ctx
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/sessions/{session_id}/events"))
                .body(Body::empty())
                .expect("build request"),
        )
        .await
        .expect("call router");
    assert_eq!(sse_response.status(), StatusCode::OK);
    let mut body = sse_response.into_body();

    // No change (already off): no event. Then a real change: one event.
    send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "auto_view_generated": false, "suggestion_ai_heading": false })),
    )
    .await;
    send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "auto_view_generated": true })),
    )
    .await;

    let frame_text = next_sse_data_frame(&mut body).await;
    assert!(
        frame_text.contains("event: settings_updated"),
        "frame was: {frame_text:?}"
    );
    assert!(
        frame_text.contains(r#""type":"settings_updated""#),
        "frame was: {frame_text:?}"
    );

    // A PUT that leaves the value as it is announces nothing.
    send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "auto_view_generated": true })),
    )
    .await;
    let next =
        tokio::time::timeout(Duration::from_millis(300), next_sse_data_frame(&mut body)).await;
    assert!(next.is_err(), "unexpected frame: {next:?}");

    // A language change announces too (and only a real one).
    for _ in 0..2 {
        send(
            &ctx.router,
            "PUT",
            "/api/settings",
            Some(json!({ "ui_language": "ja" })),
        )
        .await;
    }
    let frame_text = next_sse_data_frame(&mut body).await;
    assert!(
        frame_text.contains(r#""type":"settings_updated""#),
        "frame was: {frame_text:?}"
    );
    let next =
        tokio::time::timeout(Duration::from_millis(300), next_sse_data_frame(&mut body)).await;
    assert!(next.is_err(), "unexpected frame: {next:?}");
}

#[tokio::test]
async fn settings_put_rejects_an_unknown_key() {
    let ctx = build_ctx();
    let (status, _) = send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "auto_view_generated": true, "typo": 1 })),
    )
    .await;
    assert!(status.is_client_error(), "{status}");
    let (_, body) = send(&ctx.router, "GET", "/api/settings", None).await;
    assert_eq!(
        body,
        json!({ "auto_view_generated": false, "suggestion_ai_heading": false, "lsp_update_check": true, "ui_language": "auto", "voice_language": "auto", "language": os_lang() })
    );
}

/// docs/design.md §82: `voice_language` is `auto` (the display language) until set, takes
/// `auto` / `en` / `ja`, and rejects anything else.
#[tokio::test]
async fn settings_voice_language_defaults_to_auto_and_is_written_by_put() {
    let ctx = build_ctx();
    let (_, body) = send(&ctx.router, "GET", "/api/settings", None).await;
    assert_eq!(body["voice_language"], "auto");
    let (status, body) = send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "voice_language": "en" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["voice_language"], "en");
    assert_eq!(body["ui_language"], "auto");
    let (status, _) = send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "voice_language": "fr" })),
    )
    .await;
    assert!(status.is_client_error(), "{status}");
    let (_, body) = send(&ctx.router, "GET", "/api/settings", None).await;
    assert_eq!(body["voice_language"], "en");
}

/// docs/design.md §42 "上限と設定": `max_managed_worktrees` is read and written
/// with the other repository settings: null follows the config, a number
/// from 1 to 99 sets it, an absent key leaves it, out of range is 400.
#[tokio::test]
async fn repo_settings_carry_max_managed_worktrees() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let uri = format!("/api/repos/{}/settings", repo["id"]);

    let (_, body) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(body["max_managed_worktrees"], Value::Null);

    let (status, body) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "max_managed_worktrees": 2 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["max_managed_worktrees"], 2);
    let (_, body) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(body["max_managed_worktrees"], 2);

    // Absent: unchanged.
    let (_, body) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "viewed_patterns_auto": true })),
    )
    .await;
    assert_eq!(body["max_managed_worktrees"], 2);

    // The ends of the range are accepted, outside it is 400 and nothing changes.
    for ok in [1, 99] {
        let (status, body) = send(
            &ctx.router,
            "PUT",
            &uri,
            Some(json!({ "max_managed_worktrees": ok })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        assert_eq!(body["max_managed_worktrees"], ok);
    }
    for bad in [0, 100] {
        let (status, body) = send(
            &ctx.router,
            "PUT",
            &uri,
            Some(json!({ "max_managed_worktrees": bad })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {body:?}");
        let (_, after) = send(&ctx.router, "GET", &uri, None).await;
        assert_eq!(after["max_managed_worktrees"], 99);
    }

    // null clears it.
    let (status, body) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "max_managed_worktrees": null })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["max_managed_worktrees"], Value::Null);
}

#[tokio::test]
async fn repo_settings_default_update_partially_and_reject_a_wrong_pattern() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let uri = format!("/api/repos/{repo_id}/settings");
    let defaults = json!({
        "viewed_patterns": "",
        "viewed_patterns_auto": false,
        "viewed_patterns_confirm": true,
            "max_managed_worktrees": null,
            "auto_review_sessions": false,
            "auto_review_sessions_since": null,
    });

    let (status, body) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body, defaults);

    let (status, body) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "viewed_patterns": "*_test.go\n!keep_test.go" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body,
        json!({
            "viewed_patterns": "*_test.go\n!keep_test.go",
            "viewed_patterns_auto": false,
            "viewed_patterns_confirm": true,
            "max_managed_worktrees": null,
            "auto_review_sessions": false,
            "auto_review_sessions_since": null,
        })
    );
    let (_, body) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "viewed_patterns_auto": true, "viewed_patterns_confirm": false })),
    )
    .await;
    assert_eq!(
        body,
        json!({
            "viewed_patterns": "*_test.go\n!keep_test.go",
            "viewed_patterns_auto": true,
            "viewed_patterns_confirm": false,
            "max_managed_worktrees": null,
            "auto_review_sessions": false,
            "auto_review_sessions_since": null,
        })
    );
    let saved = body;

    // A wrong pattern: 400 with the line, and nothing is written.
    let (status, body) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "viewed_patterns": "ok\n\n[oops", "viewed_patterns_auto": false })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert_eq!(body["code"], "invalid_pattern");
    assert_eq!(body["line"], 3);
    // The line is only in `line`, not repeated in the message.
    let error = body["error"].as_str().unwrap();
    assert!(!error.contains("line "), "{error}");
    assert!(error.contains("[oops"), "{error}");
    let (_, body) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(body, saved);

    // The automatic sessions (docs/design.md §45): turning it on stamps the
    // time, sending `true` again keeps it, off clears it; the time itself
    // cannot be sent.
    let (status, on) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "auto_review_sessions": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{on:?}");
    assert_eq!(on["auto_review_sessions"], true);
    let since = on["auto_review_sessions_since"].clone();
    assert!(since.is_string(), "{on:?}");
    let (_, again) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "auto_review_sessions": true })),
    )
    .await;
    assert_eq!(again["auto_review_sessions_since"], since);
    let (status, _) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "auto_review_sessions_since": "2026-10-21T00:00:00Z" })),
    )
    .await;
    assert!(status.is_client_error(), "{status}");
    let (_, off) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "auto_review_sessions": false })),
    )
    .await;
    assert_eq!(off["auto_review_sessions"], false);
    assert_eq!(off["auto_review_sessions_since"], Value::Null);

    // An unknown key and a wrong type are rejected.
    let (status, _) = send(&ctx.router, "PUT", &uri, Some(json!({ "typo": 1 }))).await;
    assert!(status.is_client_error(), "{status}");
    let (status, _) = send(
        &ctx.router,
        "PUT",
        &uri,
        Some(json!({ "viewed_patterns_auto": "yes" })),
    )
    .await;
    assert!(status.is_client_error(), "{status}");

    // No such repository.
    let (status, _) = send(&ctx.router, "GET", "/api/repos/999/settings", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = send(
        &ctx.router,
        "PUT",
        "/api/repos/999/settings",
        Some(json!({ "viewed_patterns_auto": true })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Deleting the repository takes its settings with it: a new registration
    // starts from the defaults.
    let (status, _) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/repos/{repo_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let again = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let (_, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/repos/{}/settings", again["id"]),
        None,
    )
    .await;
    assert_eq!(body, defaults);
}

#[tokio::test]
async fn viewed_patterns_matches_mark_and_head_moved_through_the_api() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let head = session["head_sha"].as_str().expect("head_sha").to_string();
    let base = format!("/api/sessions/{session_id}/viewed-patterns");

    // No patterns saved: both lists are empty.
    let (status, body) = send(&ctx.router, "GET", &format!("{base}/matches"), None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body,
        json!({ "head": head, "patterns": "", "to_mark": [], "already_viewed": [] })
    );

    // A draft in the query replaces the saved patterns (`%2A` is `*`).
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("{base}/matches?patterns=%2A.txt%0A"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["patterns"], "*.txt\n");
    assert_eq!(body["head"], head);
    assert_eq!(
        body["to_mark"],
        json!([{
            "path": "a.txt",
            "status": { "type": "modified" },
            "changed_since_viewed": false,
        }])
    );
    assert_eq!(body["already_viewed"], json!([]));

    // A wrong draft: 400 with the line.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("{base}/matches?patterns=a%0A%5Boops"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert_eq!(body["code"], "invalid_pattern");
    assert_eq!(body["line"], 2);

    // The saved patterns are used without the query.
    send(
        &ctx.router,
        "PUT",
        &format!("/api/repos/{repo_id}/settings"),
        Some(json!({ "viewed_patterns": "a.txt" })),
    )
    .await;
    let (_, body) = send(&ctx.router, "GET", &format!("{base}/matches"), None).await;
    assert_eq!(body["patterns"], "a.txt");
    assert_eq!(body["to_mark"].as_array().unwrap().len(), 1);

    // A mark against another head: 409 `head_moved`, nothing written.
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("{base}/mark"),
        Some(json!({ "paths": ["a.txt"], "expected_head": "0".repeat(40) })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["code"], "head_moved");
    let (_, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
        None,
    )
    .await;
    assert_eq!(files[0]["viewed"], false);

    // A malformed head is a 400.
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("{base}/mark"),
        Some(json!({ "paths": ["a.txt"], "expected_head": "nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("{base}/mark"),
        Some(json!({ "paths": ["a.txt"] })),
    )
    .await;
    assert!(status.is_client_error(), "{status}");

    // The mark: paths not in the diff are left out of `marked`.
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("{base}/mark"),
        Some(json!({ "paths": ["a.txt", "gone.txt"], "expected_head": head })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body, json!({ "marked": ["a.txt"] }));
    let (_, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
        None,
    )
    .await;
    assert_eq!(files[0]["viewed"], true);
    // Folded too, as with the file header's checkbox.
    assert_eq!(files[0]["collapsed"], true);
    assert_eq!(files[0]["changed_since_viewed"], false);

    // Now it is in the other list.
    let (_, body) = send(&ctx.router, "GET", &format!("{base}/matches"), None).await;
    assert_eq!(body["to_mark"], json!([]));
    assert_eq!(
        body["already_viewed"],
        json!([{ "path": "a.txt", "status": { "type": "modified" }, "auto_viewed": false }])
    );

    // Unknown session.
    let (status, _) = send(
        &ctx.router,
        "GET",
        "/api/sessions/999/viewed-patterns/matches",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = send(
        &ctx.router,
        "POST",
        "/api/sessions/999/viewed-patterns/mark",
        Some(json!({ "paths": [], "expected_head": head })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// `?patterns=` carries a `#` (`%23`) and CRLF line ends (`%0D%0A`): the
/// comment line is ignored and the CR is not part of a pattern.
#[tokio::test]
async fn viewed_patterns_matches_takes_hash_and_crlf_in_the_query() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!(
            "/api/sessions/{session_id}/viewed-patterns/matches?patterns=%23%20a%20comment%0D%0A%2A.txt%0D%0A"
        ),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["patterns"], "# a comment\r\n*.txt\r\n");
    assert_eq!(body["to_mark"].as_array().expect("array").len(), 1);
    assert_eq!(body["to_mark"][0]["path"], "a.txt");
}

/// Same 409 `clone_missing` as `/files` when the registered clone is gone.
#[tokio::test]
async fn viewed_patterns_matches_and_mark_with_a_missing_clone_are_409_clone_missing() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let head = session["head_sha"].as_str().expect("head_sha").to_string();

    std::fs::remove_dir_all(ctx.repo_dir.path().join(".git")).expect("remove .git");
    let base = format!("/api/sessions/{session_id}/viewed-patterns");
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("{base}/matches?patterns=%2A.txt"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["code"], "clone_missing");
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("{base}/mark"),
        Some(json!({ "paths": ["a.txt"], "expected_head": head })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["code"], "clone_missing");
}

#[tokio::test]
async fn viewed_patterns_pending_is_set_at_creation_and_cleared_by_the_route() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let settings = format!("/api/repos/{repo_id}/settings");

    // Auto on but no patterns, then patterns but auto off: not pending.
    send(
        &ctx.router,
        "PUT",
        &settings,
        Some(json!({ "viewed_patterns_auto": true, "viewed_patterns": "  \n" })),
    )
    .await;
    let blank = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let blank_id = blank["id"].as_i64().expect("session id");
    let (_, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{blank_id}"),
        None,
    )
    .await;
    assert_eq!(info["viewed_patterns_pending"], false);
    send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{blank_id}"),
        None,
    )
    .await;

    send(
        &ctx.router,
        "PUT",
        &settings,
        Some(json!({ "viewed_patterns_auto": false, "viewed_patterns": "*.txt" })),
    )
    .await;
    let off = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let off_id = off["id"].as_i64().expect("session id");
    let (_, info) = send(&ctx.router, "GET", &format!("/api/sessions/{off_id}"), None).await;
    assert_eq!(info["viewed_patterns_pending"], false);
    send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{off_id}"),
        None,
    )
    .await;

    send(
        &ctx.router,
        "PUT",
        &settings,
        Some(json!({ "viewed_patterns_auto": true })),
    )
    .await;
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let uri = format!("/api/sessions/{session_id}");
    let (_, info) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(info["viewed_patterns_pending"], true);

    let mut events = ctx.events.subscribe();
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("{uri}/viewed-patterns/pending/clear"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, info) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(info["viewed_patterns_pending"], false);
    match events.try_recv() {
        Ok(serpiff_server::Event::SessionUpdated { session_id: sid }) => {
            assert_eq!(sid.0, session_id)
        }
        other => panic!("expected session_updated, got {other:?}"),
    }
    // Clearing again is fine and announces nothing.
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("{uri}/viewed-patterns/pending/clear"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(events.try_recv().is_err());

    let (status, _) = send(
        &ctx.router,
        "POST",
        "/api/sessions/999/viewed-patterns/pending/clear",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // A mark sends no SSE event, like `PUT state`.
    let head = session["head_sha"].as_str().expect("head_sha");
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("{uri}/viewed-patterns/mark"),
        Some(json!({ "paths": ["a.txt"], "expected_head": head })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(events.try_recv().is_err());
}

#[tokio::test]
async fn generated_go_file_is_folded_and_auto_viewed_through_the_api() {
    let ctx = build_ctx_with(setup_repo_with_generated_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let files_uri = format!("/api/sessions/{session_id}/files");
    let find = |files: &Value, path: &str| -> Value {
        files
            .as_array()
            .expect("files array")
            .iter()
            .find(|f| f["path"] == path)
            .cloned()
            .unwrap_or_else(|| panic!("{path} not in {files:?}"))
    };

    // Setting off: generated + folded, not auto.
    let (_, files) = send(&ctx.router, "GET", &files_uri, None).await;
    let gen_file = find(&files, "gen.go");
    assert_eq!(gen_file["generated"], true);
    assert_eq!(gen_file["auto_viewed"], false);
    assert_eq!(gen_file["collapsed"], true);
    assert_eq!(gen_file["viewed"], false);
    let plain = find(&files, "plain.go");
    assert_eq!(plain["generated"], false);
    assert_eq!(plain["collapsed"], false);

    send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "auto_view_generated": true })),
    )
    .await;
    let (_, files) = send(&ctx.router, "GET", &files_uri, None).await;
    let gen_file = find(&files, "gen.go");
    assert_eq!(gen_file["auto_viewed"], true);
    assert_eq!(gen_file["viewed"], true);
    assert!(
        gen_file["decls"]
            .as_array()
            .expect("decls")
            .iter()
            .all(|d| d["viewed"] == true && d["changed_since_viewed"] == false)
    );
    assert_eq!(find(&files, "plain.go")["auto_viewed"], false);

    let (_, diff) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diff/gen.go"),
        None,
    )
    .await;
    assert!(
        diff["decls"]
            .as_array()
            .expect("decls")
            .iter()
            .all(|d| d["viewed"] == true)
    );

    // Un-viewing one declaration turns the auto status into real state.
    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/gen.go"),
        Some(json!({ "decl": "func:Foo", "viewed": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    assert_eq!(resp["viewed"], false);
    assert_eq!(resp["auto_viewed"], false);
    let decls = resp["decls"].as_array().expect("decls");
    for d in decls {
        assert_eq!(d["viewed"], d["key"] != "func:Foo", "{d:?}");
    }
    let (_, files) = send(&ctx.router, "GET", &files_uri, None).await;
    let gen_file = find(&files, "gen.go");
    assert_eq!(gen_file["auto_viewed"], false);
    assert_eq!(gen_file["viewed"], false);
}

/// A repo whose feature branch adds lock files and `.js` files: Linguist's
/// path rule (`package-lock.json`), serpiff's extra lock file (`go.sum`), the
/// content rule for minified files, and a plain `.js` that is none of those.
fn setup_repo_with_linguist_generated_files() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "seed.txt", "seed\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(
        dir.path(),
        "package-lock.json",
        "{\"lockfileVersion\": 3}\n",
    );
    write_file(dir.path(), "go.sum", "example.com/x v1.0.0 h1:abc=\n");
    write_file(
        dir.path(),
        "dist/app.min.js",
        &format!("var a = '{}';\n", "x".repeat(400)),
    );
    write_file(dir.path(), "src/app.js", "var a = 1;\nvar b = 2;\n");
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);
    dir
}

#[tokio::test]
async fn linguist_generated_files_are_folded_and_auto_viewed_through_the_api() {
    let ctx = build_ctx_with(
        setup_repo_with_linguist_generated_files(),
        20_000,
        5 * 1024 * 1024,
    );
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let files_uri = format!("/api/sessions/{session_id}/files");
    let find = |files: &Value, path: &str| -> Value {
        files
            .as_array()
            .expect("files array")
            .iter()
            .find(|f| f["path"] == path)
            .cloned()
            .unwrap_or_else(|| panic!("{path} not in {files:?}"))
    };
    let generated = ["package-lock.json", "go.sum", "dist/app.min.js"];

    // Setting off: generated and folded, not auto viewed.
    let (_, files) = send(&ctx.router, "GET", &files_uri, None).await;
    for path in generated {
        let f = find(&files, path);
        assert_eq!(f["generated"], true, "{path}");
        assert_eq!(f["auto_viewed"], false, "{path}");
        assert_eq!(f["collapsed"], true, "{path}");
    }
    let plain = find(&files, "src/app.js");
    assert_eq!(plain["generated"], false);
    assert_eq!(plain["collapsed"], false);

    send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "auto_view_generated": true })),
    )
    .await;
    let (_, files) = send(&ctx.router, "GET", &files_uri, None).await;
    for path in generated {
        let f = find(&files, path);
        assert_eq!(f["auto_viewed"], true, "{path}");
        assert_eq!(f["viewed"], true, "{path}");
    }
    assert_eq!(find(&files, "src/app.js")["auto_viewed"], false);

    // A collapsed-only PUT on an auto viewed lock file answers as viewed.
    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/go.sum"),
        Some(json!({ "collapsed": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    assert_eq!(resp["auto_viewed"], true);
    assert_eq!(resp["viewed"], true);
}

#[tokio::test]
async fn unknown_api_path_is_not_found_json() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/unknown", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn unsupported_method_on_non_api_path_is_method_not_allowed() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "POST", "/foo", None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn put_on_repos_is_method_not_allowed() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "PUT", "/api/repos", None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn files_shows_decls_for_a_go_file() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let files = files.as_array().expect("files array");
    assert_eq!(files.len(), 1);
    let a_go = &files[0];
    assert_eq!(a_go["path"], "a.go");
    let decls = a_go["decls"].as_array().expect("decls array");
    let foo = decls
        .iter()
        .find(|d| d["key"] == "func:Foo")
        .expect("func:Foo present");
    assert_eq!(foo["status"], "modified");
    assert_eq!(foo["viewed"], false);
    let bar = decls
        .iter()
        .find(|d| d["key"] == "func:Bar")
        .expect("func:Bar present");
    assert_eq!(bar["status"], "unchanged");
}

/// `GET /api/sessions/{id}/progress` (docs/design.md §35, Issue #624): counts
/// by review unit, reports the session's `kind` and `head_sha`, and does not
/// touch `last_opened_at`.
#[tokio::test]
async fn progress_counts_review_units_and_does_not_touch_the_session() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let progress_uri = format!("/api/sessions/{session_id}/progress");

    // Only `func:Foo` changed (`func:Bar` is unchanged, not a unit).
    let (status, body) = send(&ctx.router, "GET", &progress_uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["session_id"], session_id);
    assert_eq!(body["kind"], session["kind"]);
    assert_eq!(body["kind"]["type"], "local_branch");
    assert_eq!(body["head_sha"], session["head_sha"]);
    assert_eq!(body["total"], 1);
    assert_eq!(body["viewed"], 0);
    assert_eq!(body["files_total"], 1);
    assert_eq!(body["files_viewed"], 0);

    let (status, _) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "decl": "func:Foo", "viewed": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, body) = send(&ctx.router, "GET", &progress_uri, None).await;
    assert_eq!(
        (body["total"].clone(), body["viewed"].clone()),
        (json!(1), json!(1))
    );
    // Every changed declaration is Viewed, so the file is too.
    assert_eq!(
        (body["files_total"].clone(), body["files_viewed"].clone()),
        (json!(1), json!(1))
    );

    // Unlike `GET /api/sessions/{id}`, reading the progress leaves
    // `last_opened_at` alone (millisecond resolution: let a touch show).
    let opened_at = |list: &Value| {
        list.as_array()
            .expect("rows")
            .iter()
            .find(|row| row["id"] == session_id)
            .expect("session row")["last_opened_at"]
            .clone()
    };
    let (_, list) = send(&ctx.router, "GET", "/api/sessions", None).await;
    let before = opened_at(&list);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let (status, _) = send(&ctx.router, "GET", &progress_uri, None).await;
    assert_eq!(status, StatusCode::OK);
    let (_, list) = send(&ctx.router, "GET", "/api/sessions", None).await;
    assert_eq!(before, opened_at(&list));
}

/// A file without declarations is one unit, viewed by the file's own state.
#[tokio::test]
async fn progress_counts_a_plain_file_as_one_unit() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let uri = format!("/api/sessions/{session_id}/progress");

    let (_, body) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(
        (body["total"].clone(), body["viewed"].clone()),
        (json!(1), json!(0))
    );
    assert_eq!(
        (body["files_total"].clone(), body["files_viewed"].clone()),
        (json!(1), json!(0))
    );
    send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.txt"),
        Some(json!({ "viewed": true })),
    )
    .await;
    let (_, body) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(
        (body["total"].clone(), body["viewed"].clone()),
        (json!(1), json!(1))
    );
    assert_eq!(
        (body["files_total"].clone(), body["files_viewed"].clone()),
        (json!(1), json!(1))
    );
}

#[tokio::test]
async fn progress_of_a_missing_session_is_404() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/sessions/9999/progress", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

/// Same 409 `clone_missing` as `/files` when the registered clone is gone.
#[tokio::test]
async fn progress_with_a_missing_clone_is_409_clone_missing() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    std::fs::remove_dir_all(ctx.repo_dir.path().join(".git")).expect("remove .git");
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/progress"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["code"], "clone_missing");
    let (files_status, files_body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
        None,
    )
    .await;
    assert_eq!((files_status, &files_body["code"]), (status, &body["code"]));
}

/// `crates/core`'s `align` folds a renamed Markdown heading (`## Usage` →
/// `## Usage and flags`, a key-changing edit — `h2:usage` →
/// `h2:usage-and-flags`) whose heading line is paired by the line diff
/// (here, naturally: the two fixture bodies differ in only that one line)
/// into a SINGLE `modified` entry under the new key, rather than a
/// `deleted` `h2:usage` (with no rows of its own) plus an `added`
/// `h2:usage-and-flags` — see `crates/core/src/decls.rs`'s
/// `renamed_section_pairs`.
#[tokio::test]
async fn files_shows_one_modified_entry_for_a_renamed_heading_paired_in_the_diff() {
    let ctx = build_ctx_with(
        setup_repo_with_renamed_markdown_heading(),
        20_000,
        5 * 1024 * 1024,
    );
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let files = files.as_array().expect("files array");
    assert_eq!(files.len(), 1);
    let a_md = &files[0];
    assert_eq!(a_md["path"], "a.md");
    let decls = a_md["decls"].as_array().expect("decls array");
    assert!(
        !decls.iter().any(|d| d["key"] == "h2:usage"),
        "the old key must not show up as a separate entry: {decls:?}"
    );
    let renamed = decls
        .iter()
        .find(|d| d["key"] == "h2:usage-and-flags")
        .expect("h2:usage-and-flags present");
    assert_eq!(renamed["status"], "modified");
    assert_eq!(decls.len(), 1, "one merged entry, not two: {decls:?}");
}

#[tokio::test]
async fn diff_shows_segments_and_head_sha_for_a_go_file() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let head_sha = session["head_sha"].as_str().expect("head_sha").to_string();

    let (status, diff) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diff/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(diff["head_sha"], head_sha);
    let decls = diff["decls"].as_array().expect("decls array");
    let foo = decls
        .iter()
        .find(|d| d["key"] == "func:Foo")
        .expect("func:Foo present");
    let segments = foo["segments"].as_array().expect("segments array");
    assert!(!segments.is_empty(), "func:Foo should own some rows");
    assert!(segments[0]["start"].is_u64());
    assert!(segments[0]["end"].is_u64());
}

#[tokio::test]
async fn rendered_route_pairs_blocks_for_a_markdown_file() {
    let ctx = build_ctx_with(setup_repo_with_markdown_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/rendered/a.md"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let rows = body["rows"].as_array().expect("rows array");
    assert_eq!(rows.len(), 2, "{rows:?}");
    // The heading is untouched — paired, unchanged, both sides present.
    assert_eq!(rows[0]["status"], "unchanged");
    assert!(!rows[0]["base"].is_null());
    assert!(!rows[0]["head"].is_null());
    // Each block carries its own comment-attachable `units` (M4 "Markdown"
    // k3 stage b, #37) — a heading is "anything else", one unit covering
    // the whole block.
    let base_units = rows[0]["base"]["units"].as_array().expect("units array");
    assert_eq!(base_units.len(), 1, "{base_units:?}");
    assert_eq!(base_units[0]["start_line"], 1);
    assert_eq!(base_units[0]["end_line"], 1);
    // The body paragraph changed — paired, modified, one added + one
    // removed line.
    assert_eq!(rows[1]["status"], "modified");
    assert_eq!(rows[1]["added"], 1);
    assert_eq!(rows[1]["removed"], 1);
}

#[tokio::test]
async fn rendered_route_404s_for_a_non_markdown_path() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    // `a.txt` (`setup_repo`'s own fixture) IS part of the diff, just not
    // Markdown — still 404 (`Error::NotMarkdown`), not a 200 with empty rows.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/rendered/a.txt"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn rendered_route_404s_for_a_path_not_in_the_diff() {
    let ctx = build_ctx_with(setup_repo_with_markdown_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/rendered/does-not-exist.md"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

/// docs/design.md §6 "前回 Viewed 時点との差分" (Issue #113 stage s1): view
/// `func:Foo`, push again so it changes further, then confirm
/// `since_viewed` shows up on the file list/diff for exactly that unit and
/// `GET /api/sessions/{id}/since-viewed/a.go` reports its diff against the
/// saved `viewed_text`, with the right side renumbered to HEAD's own line
/// numbers.
#[tokio::test]
async fn since_viewed_route_reports_the_diff_against_viewed_text_with_head_numbered_rows() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "viewed": true, "decl": "func:Foo" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");

    // Push again: only `Foo`'s body changes further, `Bar` (and the file's
    // shape) stays exactly as before.
    run(ctx.repo_dir.path(), &["checkout", "-q", "feature"]);
    write_file(
        ctx.repo_dir.path(),
        "a.go",
        "package foo\n\nfunc Foo() {\n\treturn 999\n}\n\nfunc Bar() {\n\treturn 2\n}\n",
    );
    commit_all(ctx.repo_dir.path(), "feature v2 (Foo changed again)");
    run(ctx.repo_dir.path(), &["checkout", "-q", "main"]);

    let (status, _outcome) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // `since_viewed` on the file list's `DeclSummary` ...
    let (status, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let a_go = files
        .as_array()
        .expect("files array")
        .iter()
        .find(|f| f["path"] == "a.go")
        .expect("a.go present");
    let foo_summary = a_go["decls"]
        .as_array()
        .expect("decls array")
        .iter()
        .find(|d| d["key"] == "func:Foo")
        .expect("func:Foo present");
    assert_eq!(foo_summary["since_viewed"], true, "{foo_summary:?}");
    let bar_summary = a_go["decls"]
        .as_array()
        .expect("decls array")
        .iter()
        .find(|d| d["key"] == "func:Bar")
        .expect("func:Bar present");
    assert_eq!(bar_summary["since_viewed"], false, "{bar_summary:?}");

    // ... and on the file diff's `DeclEntry`, agreeing with each other.
    let (status, diff) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diff/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let foo_entry = diff["decls"]
        .as_array()
        .expect("decls array")
        .iter()
        .find(|d| d["key"] == "func:Foo")
        .expect("func:Foo present");
    assert_eq!(foo_entry["since_viewed"], true, "{foo_entry:?}");

    // The route itself: only `func:Foo` shows up, with its `viewed_text`
    // (recorded when `Foo` was `\treturn 100`) diffed against HEAD's current
    // lines, the right side renumbered to HEAD's file-wide numbering (`Foo`
    // still starts at line 3 — its shape around it never changed).
    let (status, resp) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/since-viewed/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    assert_eq!(resp["head_sha"], diff["head_sha"]);
    let decls = resp["decls"].as_array().expect("decls array");
    assert_eq!(decls.len(), 1, "{decls:?}");
    let foo = &decls[0];
    assert_eq!(foo["key"], "func:Foo");
    let rows = foo["rows"].as_array().expect("rows array");
    // 4 rows, not 3: `Foo`'s `end_line` absorbs the trailing blank line
    // before `Bar` (`serpiff_lang::go`'s "trailing blank line belongs to
    // the unit before it" rule), in both `viewed_text` and HEAD — `Bar`
    // still follows `Foo` in both versions, so that blank line is itself
    // unchanged (`context`), not part of what makes this unit `Modified`.
    assert_eq!(rows.len(), 4, "{rows:?}");
    assert_eq!(rows[0]["kind"], "context");
    assert_eq!(rows[0]["left"]["number"], 1);
    assert_eq!(rows[0]["right"]["number"], 3);
    assert_eq!(rows[1]["kind"], "modified");
    assert_eq!(rows[1]["left"]["number"], 2);
    assert_eq!(rows[1]["left"]["text"], "\treturn 100");
    assert_eq!(rows[1]["right"]["number"], 4);
    assert_eq!(rows[1]["right"]["text"], "\treturn 999");
    assert_eq!(rows[2]["kind"], "context");
    assert_eq!(rows[2]["left"]["number"], 3);
    assert_eq!(rows[2]["right"]["number"], 5);
    assert_eq!(rows[3]["kind"], "context");
    assert_eq!(rows[3]["left"]["number"], 4);
    assert_eq!(rows[3]["right"]["number"], 6);

    // Marking `func:Foo` viewed again clears `changed_since_viewed`, so
    // `since_viewed` drops it — nothing left to show for `a.go`.
    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "viewed": true, "decl": "func:Foo" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");

    let (status, resp) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/since-viewed/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    assert!(
        resp["decls"].as_array().expect("decls array").is_empty(),
        "{resp:?}"
    );
}

#[tokio::test]
async fn since_viewed_route_404s_for_a_path_not_in_the_diff() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/since-viewed/does-not-exist.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

/// A file that never had a `since_viewed` unit (nothing viewed yet)
/// answers `decls: []`, not a 404 — [`since_viewed_route_404s_for_a_path_not_in_the_diff`]
/// covers the actual 404 case.
#[tokio::test]
async fn since_viewed_route_is_empty_for_a_file_with_no_since_viewed_unit() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, resp) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/since-viewed/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    assert!(resp["decls"].as_array().expect("decls array").is_empty());
}

/// Review b6 (Issue #113): `too_large` and a language with no declaration
/// units both answer `decls: []`, not a 404 — same convention as `file_diff`'s
/// own `too_large`/`decls_unavailable`.
///
/// This only pins the response SHAPE: nothing is ever marked Viewed below,
/// so there's no real `since_viewed` unit for the `too_large`/unsupported
/// short-circuit to exclude here — and a "too_large Go file with a
/// `since_viewed` unit" can't actually be constructed either way (see the
/// core counterpart test,
/// `since_viewed_diff_reports_empty_decls_for_too_large_and_unsupported_files`,
/// for why).
#[tokio::test]
async fn since_viewed_route_reports_empty_decls_for_a_too_large_or_unsupported_file() {
    // `too_large`: `max_diff_bytes = 1` trips it for `a.go`.
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 1);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, resp) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/since-viewed/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    assert!(resp["decls"].as_array().expect("decls array").is_empty());

    // Unsupported language: `setup_repo`'s `a.txt` has no declaration units
    // at all.
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, resp) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/since-viewed/a.txt"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    assert!(resp["decls"].as_array().expect("decls array").is_empty());
    // Issue #1510: the `file` key is always there, `null` when the file has no
    // whole-file since-viewed diff.
    assert!(
        resp.as_object().expect("object").contains_key("file"),
        "{resp:?}"
    );
    assert!(resp["file"].is_null(), "{resp:?}");
}

/// Review b6 (Issue #113): mirrors the core test
/// `since_viewed_diff_offsets_right_numbers_when_an_earlier_declaration_shifts_start_line`
/// over the HTTP route — a push that inserts a whole new declaration BEFORE
/// the `since_viewed` unit shifts its `start_line`, and the right side's
/// renumbering must track that shift.
#[tokio::test]
async fn since_viewed_route_offsets_right_numbers_when_an_earlier_declaration_shifts_start_line() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "viewed": true, "decl": "func:Foo" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");

    run(ctx.repo_dir.path(), &["checkout", "-q", "feature"]);
    write_file(
        ctx.repo_dir.path(),
        "a.go",
        "package foo\n\nfunc Zero() {\n\treturn 0\n}\n\nfunc Foo() {\n\treturn 999\n}\n\nfunc Bar() {\n\treturn 2\n}\n",
    );
    commit_all(
        ctx.repo_dir.path(),
        "feature v2 (Zero added before Foo, Foo changed again)",
    );
    run(ctx.repo_dir.path(), &["checkout", "-q", "main"]);
    let (status, _outcome) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, resp) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/since-viewed/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    let decls = resp["decls"].as_array().expect("decls array");
    let foo = decls
        .iter()
        .find(|d| d["key"] == "func:Foo")
        .expect("func:Foo present");
    let rows = foo["rows"].as_array().expect("rows array");
    let modified = rows
        .iter()
        .find(|r| r["kind"] == "modified")
        .expect("modified row");
    assert_eq!(modified["left"]["number"], 2);
    assert_eq!(modified["left"]["text"], "\treturn 100");
    // `Foo` now starts at HEAD's line 7 (`Zero` and its trailing blank line
    // shifted it by 4), so its body (the unit's own line 2) is HEAD line 8.
    assert_eq!(modified["right"]["number"], 8, "{foo:?}");
    assert_eq!(modified["right"]["text"], "\treturn 999");
}

/// Review b6 (Issue #113): the file-level checkbox (`PUT state` with no
/// `decl`) re-views every unit, so `since_viewed` — and so the
/// `since-viewed` route's `decls` — clears for a unit that was
/// `since_viewed` right before the call.
#[tokio::test]
async fn since_viewed_route_is_empty_after_the_file_level_check() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "viewed": true, "decl": "func:Foo" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");

    run(ctx.repo_dir.path(), &["checkout", "-q", "feature"]);
    write_file(
        ctx.repo_dir.path(),
        "a.go",
        "package foo\n\nfunc Foo() {\n\treturn 999\n}\n\nfunc Bar() {\n\treturn 2\n}\n",
    );
    commit_all(ctx.repo_dir.path(), "feature v2 (Foo changed again)");
    run(ctx.repo_dir.path(), &["checkout", "-q", "main"]);
    let (status, _outcome) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Sanity: `func:Foo` really is `since_viewed` before the file check.
    let (status, resp) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/since-viewed/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    assert_eq!(resp["decls"].as_array().expect("decls array").len(), 1);

    // The file-level checkbox.
    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "viewed": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    assert!(
        resp["decls"]
            .as_array()
            .expect("decls array")
            .iter()
            .all(|d| d["since_viewed"] == false),
        "{resp:?}"
    );

    let (status, resp) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/since-viewed/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    assert!(resp["decls"].as_array().expect("decls array").is_empty());
}

/// Review b6 (Issue #113): `/diffs` (`all_diffs`) reports the same
/// `since_viewed` for each declaration as `/diff/{path}` and `/files` —
/// [`assert_diffs_matches_per_file`]'s own byte-for-byte identity already
/// covers this generically, but this pins the specific case (a unit that
/// changed after being viewed) rather than relying on nothing in the
/// fixtures ever happening to disagree.
#[tokio::test]
async fn diffs_route_matches_since_viewed_for_a_changed_declaration() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "viewed": true, "decl": "func:Foo" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");

    run(ctx.repo_dir.path(), &["checkout", "-q", "feature"]);
    write_file(
        ctx.repo_dir.path(),
        "a.go",
        "package foo\n\nfunc Foo() {\n\treturn 999\n}\n\nfunc Bar() {\n\treturn 2\n}\n",
    );
    commit_all(ctx.repo_dir.path(), "feature v2 (Foo changed again)");
    run(ctx.repo_dir.path(), &["checkout", "-q", "main"]);
    let (status, _outcome) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    assert_diffs_matches_per_file(&ctx.router, session_id).await;

    let (status, diffs) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diffs"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let a_go = diffs["files"]
        .as_array()
        .expect("files array")
        .iter()
        .find(|f| f["path"] == "a.go")
        .expect("a.go present");
    let foo = a_go["diff"]["decls"]
        .as_array()
        .expect("decls array")
        .iter()
        .find(|d| d["key"] == "func:Foo")
        .expect("func:Foo present");
    assert_eq!(foo["since_viewed"], true, "{foo:?}");
}

/// Fetches `/diffs` and, for each of the session's files, `/diff/{path}`
/// (and `/rendered/{path}` for a `.md`/`.markdown` path), asserting they
/// match — the identity `/diffs` promises ([`SessionFileDiff`]'s own doc
/// comment). Shared by every `diffs_route_*` test below so
/// each one only sets up the state it wants compared, not this whole
/// per-file loop.
async fn assert_diffs_matches_per_file(router: &Router, session_id: i64) {
    let (status, files) = send(
        router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let expected_paths: Vec<String> = files
        .as_array()
        .expect("files array")
        .iter()
        .map(|f| f["path"].as_str().expect("path string").to_string())
        .collect();

    let (status, body) = send(
        router,
        "GET",
        &format!("/api/sessions/{session_id}/diffs"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let entries = body["files"].as_array().expect("files array");

    // File order matches `files` (git's own order).
    let actual_paths: Vec<String> = entries
        .iter()
        .map(|e| e["path"].as_str().expect("path string").to_string())
        .collect();
    assert_eq!(actual_paths, expected_paths);

    for entry in entries {
        let path = entry["path"].as_str().expect("path string");

        let (status, expected_diff) = send(
            router,
            "GET",
            &format!("/api/sessions/{session_id}/diff/{path}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{path}: {expected_diff:?}");
        assert_eq!(
            &entry["diff"], &expected_diff,
            "diff mismatch for {path}: {entry:?} vs {expected_diff:?}"
        );

        if path.ends_with(".md") || path.ends_with(".markdown") {
            let (status, expected_rendered) = send(
                router,
                "GET",
                &format!("/api/sessions/{session_id}/rendered/{path}"),
                None,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{path}: {expected_rendered:?}");
            assert_eq!(
                &entry["rendered"], &expected_rendered,
                "rendered mismatch for {path}"
            );
        } else {
            assert!(
                entry["rendered"].is_null(),
                "{path}: expected null rendered, got {:?}",
                entry["rendered"]
            );
        }
    }
}

#[tokio::test]
async fn diffs_route_matches_diff_and_rendered_per_file() {
    // max_diff_lines = 5: well under everything except the two 30-line
    // files (big.txt, big.md).
    let ctx = build_ctx_with(setup_repo_with_various_files(), 5, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // Sanity: every change kind (and every special-case file) is actually
    // present in this fixture.
    assert_eq!(
        files.as_array().expect("files array").len(),
        14,
        "{files:?}"
    );

    assert_diffs_matches_per_file(&ctx.router, session_id).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diffs"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let entries = body["files"].as_array().expect("files array");

    // too_large: 30 lines each side exceeds max_diff_lines = 5 — reported
    // the same way `/diff/{path}` reports it (200, `too_large: true`, empty
    // rows), not excluded from the response or given a null `diff`. big.md
    // additionally confirms `rendered` follows the same convention
    // `/rendered/{path}` does for a too_large file: `Some({rows: []})`, not
    // null (only a non-Markdown path gets a null `rendered`).
    for (path, is_markdown) in [("big.txt", false), ("big.md", true)] {
        let entry = entries
            .iter()
            .find(|e| e["path"] == path)
            .unwrap_or_else(|| panic!("{path} present"));
        assert_eq!(entry["diff"]["too_large"], true, "{path}: {entry:?}");
        assert_eq!(entry["diff"]["binary"], false, "{path}: {entry:?}");
        assert!(
            entry["diff"]["rows"]
                .as_array()
                .is_some_and(|r| r.is_empty()),
            "{path}: {entry:?}"
        );
        if is_markdown {
            assert!(
                entry["rendered"]["rows"]
                    .as_array()
                    .is_some_and(|r| r.is_empty()),
                "{path}: {entry:?}"
            );
        } else {
            assert!(entry["rendered"].is_null(), "{path}: {entry:?}");
        }
    }

    // binary: a NUL byte makes both sides "not text" — reported the same
    // way `/diff/{path}` reports it (200, `binary: true`, `too_large:
    // false`, empty rows). bin.md again confirms `rendered` stays
    // `Some({rows: []})` rather than null.
    for (path, is_markdown) in [("bin.dat", false), ("bin.md", true)] {
        let entry = entries
            .iter()
            .find(|e| e["path"] == path)
            .unwrap_or_else(|| panic!("{path} present"));
        assert_eq!(entry["diff"]["binary"], true, "{path}: {entry:?}");
        assert_eq!(entry["diff"]["too_large"], false, "{path}: {entry:?}");
        assert!(
            entry["diff"]["rows"]
                .as_array()
                .is_some_and(|r| r.is_empty()),
            "{path}: {entry:?}"
        );
        if is_markdown {
            assert!(
                entry["rendered"]["rows"]
                    .as_array()
                    .is_some_and(|r| r.is_empty()),
                "{path}: {entry:?}"
            );
        } else {
            assert!(entry["rendered"].is_null(), "{path}: {entry:?}");
        }
    }

    // note.markdown: the `.markdown` extension (not just `.md`) also gets a
    // non-null, non-empty rendered diff.
    let note = entries
        .iter()
        .find(|e| e["path"] == "note.markdown")
        .expect("note.markdown present");
    assert!(
        note["rendered"]["rows"]
            .as_array()
            .is_some_and(|r| !r.is_empty()),
        "{note:?}"
    );

    // logo.png: a raster image — `image` reports both sides' byte sizes
    // (`assert_diffs_matches_per_file`'s equality check already confirmed
    // `/diffs`' `diff` is byte-for-byte what `/diff/{path}` returns; this
    // just pins the shape `/diffs` is carrying, to confirm it doesn't drop
    // `FileDiff::image`).
    let logo = entries
        .iter()
        .find(|e| e["path"] == "logo.png")
        .expect("logo.png present");
    assert_eq!(logo["diff"]["binary"], true, "{logo:?}");
    assert_eq!(
        logo["diff"]["image"]["base_bytes"],
        "base-png-bytes".len(),
        "{logo:?}"
    );
    assert_eq!(
        logo["diff"]["image"]["head_bytes"],
        "head-png-bytes-longer".len(),
        "{logo:?}"
    );
    assert_eq!(logo["diff"]["image"]["lfs"], false, "{logo:?}");
    assert!(logo["rendered"].is_null(), "{logo:?}");

    // icon.svg: an image extension that's also text — both a real line
    // diff (`binary: false`) AND `image` are present together.
    let icon = entries
        .iter()
        .find(|e| e["path"] == "icon.svg")
        .expect("icon.svg present");
    assert_eq!(icon["diff"]["binary"], false, "{icon:?}");
    assert!(
        icon["diff"]["rows"]
            .as_array()
            .is_some_and(|r| !r.is_empty()),
        "{icon:?}"
    );
    assert!(icon["diff"]["image"].is_object(), "{icon:?}");
    assert!(icon["rendered"].is_null(), "{icon:?}");

    // lfs.png: a Git LFS pointer on both sides — reported as a real (small)
    // text diff over the pointer bytes, `image.lfs: true`, `binary: false`.
    let lfs_png = entries
        .iter()
        .find(|e| e["path"] == "lfs.png")
        .expect("lfs.png present");
    assert_eq!(lfs_png["diff"]["binary"], false, "{lfs_png:?}");
    assert_eq!(lfs_png["diff"]["image"]["lfs"], true, "{lfs_png:?}");
    assert_eq!(lfs_png["diff"]["image"]["base_bytes"], 100, "{lfs_png:?}");
    assert_eq!(lfs_png["diff"]["image"]["head_bytes"], 200, "{lfs_png:?}");
    assert!(lfs_png["rendered"].is_null(), "{lfs_png:?}");

    // img.md: a Markdown file with a repo-relative image reference
    // (`![Logo](logo.png)`) — Issue #109 a1. `assert_diffs_matches_per_file`
    // already confirmed `/diffs`' `rendered` is byte-for-byte what
    // `/rendered/img.md` returns; this additionally pins that the sentinel
    // `render_blocks` produces actually resolved (rather than, say, both
    // routes agreeing on a WRONG url) — same `https://repo.serpiff.invalid/`
    // prefix `build_rendered_diff` and `rendered_diff` share via
    // `crate::markdown::render_blocks`.
    let img_md = entries
        .iter()
        .find(|e| e["path"] == "img.md")
        .expect("img.md present");
    let rows = img_md["rendered"]["rows"].as_array().expect("rows array");
    let html_blob = serde_json::to_string(rows).expect("rows serialize");
    assert!(
        html_blob.contains("https://repo.serpiff.invalid/logo.png"),
        "img.md rendered rows should resolve the relative image against the repo root: {html_blob}"
    );
}

#[tokio::test]
async fn diffs_route_matches_diff_after_declaration_state_changes() {
    // -- Go: view + collapse a changed unit, then let a later push mark it
    // `changed_since_viewed`.
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "viewed": true, "collapsed": true, "decl": "func:Foo" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");

    assert_diffs_matches_per_file(&ctx.router, session_id).await;

    // Advance `feature` again so `Foo` changes further: `refresh` should
    // flip `changed_since_viewed` (and clear `viewed`/`collapsed`) for
    // `func:Foo` — confirm `/diffs` still matches `/diff` afterward.
    run(ctx.repo_dir.path(), &["checkout", "-q", "feature"]);
    write_file(
        ctx.repo_dir.path(),
        "a.go",
        "package foo\n\nfunc Foo() {\n\treturn 999\n}\n\nfunc Bar() {\n\treturn 2\n}\n",
    );
    commit_all(ctx.repo_dir.path(), "feature work 2");
    run(ctx.repo_dir.path(), &["checkout", "-q", "main"]);

    let (status, _outcome) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, diff) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/diff/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let foo = diff["decls"]
        .as_array()
        .expect("decls array")
        .iter()
        .find(|d| d["key"] == "func:Foo")
        .expect("func:Foo present");
    assert_eq!(foo["changed_since_viewed"], true, "{foo:?}");

    assert_diffs_matches_per_file(&ctx.router, session_id).await;

    // -- Markdown: view + collapse the one changed section.
    let ctx2 = build_ctx_with(setup_repo_with_markdown_file(), 20_000, 5 * 1024 * 1024);
    let repo2 = register_repo(&ctx2.router, ctx2.repo_dir.path()).await;
    let repo_id2 = repo2["id"].as_i64().expect("repo id");
    let session2 = create_local_branch_session(&ctx2.router, repo_id2, "feature").await;
    let session_id2 = session2["id"].as_i64().expect("session id");

    let (status, diff) = send(
        &ctx2.router,
        "GET",
        &format!("/api/sessions/{session_id2}/diff/a.md"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let key = diff["decls"]
        .as_array()
        .expect("decls array")
        .iter()
        .find(|d| d["status"] == "modified")
        .expect("one modified section")["key"]
        .as_str()
        .expect("key string")
        .to_string();

    let (status, resp) = send(
        &ctx2.router,
        "PUT",
        &format!("/api/sessions/{session_id2}/state/a.md"),
        Some(json!({ "viewed": true, "collapsed": true, "decl": key })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");

    assert_diffs_matches_per_file(&ctx2.router, session_id2).await;
}

#[tokio::test]
async fn diffs_route_unknown_session_is_not_found() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/sessions/999999/diffs", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn put_state_with_decl_returns_propagated_file_state_response() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    // View each unit in turn; the file only becomes viewed once the last
    // one is.
    for key in ["header", "func:Bar"] {
        let (status, resp) = send(
            &ctx.router,
            "PUT",
            &format!("/api/sessions/{session_id}/state/a.go"),
            Some(json!({ "viewed": true, "decl": key })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{resp:?}");
        assert_eq!(resp["viewed"], false, "not every unit viewed yet: {resp:?}");
    }

    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "viewed": true, "decl": "func:Foo" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    assert_eq!(resp["path"], "a.go");
    assert_eq!(resp["viewed"], true, "last unit viewed => file viewed");
    let decls = resp["decls"].as_array().expect("decls array");
    assert_eq!(decls.len(), 3);
    assert!(decls.iter().all(|d| d["viewed"] == true));
    // `viewed_text` is never sent to the client.
    assert!(decls.iter().all(|d| d.get("viewed_text").is_none()));
    // Nothing has ever been marked changed-since-viewed here, so
    // `since_viewed` (docs/design.md §6 "前回 Viewed 時点との差分", Issue
    // #113) reads false for every unit.
    assert!(
        decls.iter().all(|d| d["since_viewed"] == false),
        "{decls:?}"
    );
}

/// docs/design.md §6 "伝播"/"前回 Viewed 時点との差分" (Issue #113 review
/// a1): `PUT state`'s `decls` response carries each unit's own live
/// `since_viewed`, not just whichever one this call touched, and clears it
/// for a unit that's (re-)viewed by this same call.
#[tokio::test]
async fn put_state_response_reports_since_viewed_and_clears_it_when_the_unit_is_viewed_again() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "viewed": true, "decl": "func:Foo" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");

    // Push again so `Foo` changes further.
    run(ctx.repo_dir.path(), &["checkout", "-q", "feature"]);
    write_file(
        ctx.repo_dir.path(),
        "a.go",
        "package foo\n\nfunc Foo() {\n\treturn 999\n}\n\nfunc Bar() {\n\treturn 2\n}\n",
    );
    commit_all(ctx.repo_dir.path(), "feature v2 (Foo changed again)");
    run(ctx.repo_dir.path(), &["checkout", "-q", "main"]);
    let (status, _outcome) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Touching a DIFFERENT unit (`header`, collapse only) still reports
    // `func:Foo`'s own live `since_viewed`.
    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "collapsed": true, "decl": "header" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    let decls = resp["decls"].as_array().expect("decls array");
    let foo = decls
        .iter()
        .find(|d| d["key"] == "func:Foo")
        .expect("func:Foo present");
    assert_eq!(foo["since_viewed"], true, "{foo:?}");

    // Viewing `func:Foo` again clears it, in this same response.
    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "viewed": true, "decl": "func:Foo" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    let decls = resp["decls"].as_array().expect("decls array");
    let foo = decls
        .iter()
        .find(|d| d["key"] == "func:Foo")
        .expect("func:Foo present");
    assert_eq!(foo["since_viewed"], false, "{foo:?}");
}

#[tokio::test]
async fn put_state_with_unknown_decl_is_not_found() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/state/a.go"),
        Some(json!({ "viewed": true, "decl": "func:NoSuchThing" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn static_fallback_serves_placeholder_index() {
    let ctx = build_ctx();
    let request = Request::builder()
        .method("GET")
        .uri("/")
        .body(Body::empty())
        .expect("build request");
    let response = ctx
        .router
        .clone()
        .oneshot(request)
        .await
        .expect("call router");
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let text = String::from_utf8_lossy(&bytes);
    assert!(text.contains("serpiff"), "body was: {text:?}");
}

// -- lsp / source (docs/design.md §8) ---------------------------------------

#[tokio::test]
async fn lsp_status_is_off_and_enabled_before_any_use() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/status"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // Top-level `enabled` is only the global `[lsp].enabled` switch (docs/design.md
    // §8) — the Go-mirroring `state`/`reason` fields were removed in Issue #40
    // stage 2; per-language detail lives only in `languages` now.
    assert_eq!(body["enabled"], true);
    assert!(body.get("state").is_none(), "{body:?}");
    assert!(body.get("reason").is_none(), "{body:?}");

    let go = &body["languages"]["go"];
    assert_eq!(go["state"], "off");
    assert_eq!(go["enabled"], true);
    assert!(go["reason"].is_null());
    let go_extensions = go["extensions"].as_array().expect("go extensions");
    assert_eq!(go_extensions, &[serde_json::json!("go")]);

    let typescript = &body["languages"]["typescript"];
    assert_eq!(typescript["state"], "off");
    assert_eq!(typescript["enabled"], true);
    assert!(typescript["reason"].is_null());
    let ts_extensions: Vec<&str> = typescript["extensions"]
        .as_array()
        .expect("typescript extensions")
        .iter()
        .map(|v| v.as_str().expect("extension string"))
        .collect();
    assert_eq!(
        ts_extensions,
        vec!["ts", "mts", "cts", "tsx", "js", "jsx", "mjs", "cjs"]
    );
}

#[tokio::test]
async fn lsp_status_404s_for_unknown_session() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/sessions/999/lsp/status", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn lsp_hover_rejects_a_line_past_the_end_of_the_file() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    // `a.go` (GO_HEAD_FOO_CHANGED) has 9 lines; 9999 is well past the end.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/hover?path=a.go&line=9999&character=0"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn lsp_definition_rejects_a_line_past_the_end_of_the_file() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/definition?path=a.go&line=9999&character=0"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
}

#[tokio::test]
async fn lsp_calls_rejects_a_line_past_the_end_of_the_file() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/calls?path=a.go&line=9999&character=0"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
}

#[tokio::test]
async fn lsp_callers_rejects_a_line_past_the_end_of_the_file() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/callers?path=a.go&line=9999&character=0"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
}

#[tokio::test]
async fn lsp_callers_rejects_a_path_traversal_attempt() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/callers?path=../../etc/passwd&line=1&character=0"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
}

#[tokio::test]
async fn lsp_hover_rejects_a_path_traversal_attempt() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/hover?path=../../etc/passwd&line=1&character=0"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].is_string());
}

// docs/design.md §8: serpiff's LSP language table covers Go, TypeScript,
// and Rust only, so all three `lsp/*` routes reject a path in none of
// those with 422 — before even reading it off disk (unlike the "line
// past the end" case above), so none of these paths need to actually exist
// in the worktree. Crucially, the body has no `state` field (unlike a 503
// `lsp_unavailable`): the web's `ApiError.state !== undefined` check
// (client.ts) is what tells "LSP unavailable" apart from an ordinary
// error, and this must not look like the former. One test looping over the
// three routes (a different unsupported extension each, for variety), same
// pattern as `lsp_routes_503_when_disabled_in_config` below.
#[tokio::test]
async fn lsp_routes_reject_a_path_with_no_configured_language() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    for path in [
        format!("/api/sessions/{session_id}/lsp/hover?path=a.rb&line=1&character=0"),
        format!("/api/sessions/{session_id}/lsp/definition?path=a.lua&line=1&character=0"),
        format!("/api/sessions/{session_id}/lsp/calls?path=README.md&line=1&character=0"),
        format!("/api/sessions/{session_id}/lsp/callers?path=README.md&line=1&character=0"),
    ] {
        let (status, body) = send(&ctx.router, "GET", &path, None).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{path}: {body:?}");
        assert!(body["error"].is_string(), "{path}: {body:?}");
        assert!(body.get("state").is_none(), "{path}: {body:?}");
    }
}

// docs/design.md §8, Issue #40 stage 1: a `.ts`/`.tsx` path is no longer
// rejected as "unsupported" — it now dispatches to the `typescript`
// language server instead. `a.ts` doesn't exist in this Go-only fixture
// worktree, so `resolve_request_position` (which validates the path and
// reads the file BEFORE ever contacting a language server — see its own
// doc) hits `PathNotFound` first: 404, never reaching `tsc` at all. That's
// the opposite shape from the 422
// `lsp_routes_reject_a_path_with_no_configured_language` exercises above,
// which is exactly the point of this test: a `.ts` path is now understood
// by the language table (no more "unsupported" 422), it just isn't
// servable for THIS particular request (the file doesn't exist) — n5
// review fix: assert the actual expected status, not just "not 422".
#[tokio::test]
async fn lsp_routes_dispatch_a_typescript_path_instead_of_rejecting_it() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/hover?path=a.ts&line=1&character=0"),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "a .ts path must dispatch to the typescript language (and 404 on the missing file), \
         not be rejected as unsupported: {body:?}"
    );
}

#[tokio::test]
async fn lsp_routes_503_when_disabled_in_config() {
    let ctx = build_ctx_with_lsp_disabled(setup_repo_with_go_file());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    // `status` itself never 503s (that's the whole point of it): it just
    // reports `enabled: false`.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/status"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["enabled"], false);

    for path in [
        format!("/api/sessions/{session_id}/lsp/hover?path=a.go&line=1&character=0"),
        format!("/api/sessions/{session_id}/lsp/definition?path=a.go&line=1&character=0"),
        format!("/api/sessions/{session_id}/lsp/calls?path=a.go&line=1&character=0"),
        format!("/api/sessions/{session_id}/lsp/callers?path=a.go&line=1&character=0"),
    ] {
        let (status, body) = send(&ctx.router, "GET", &path, None).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{path}: {body:?}");
        assert!(body["error"].is_string(), "{path}: {body:?}");
        assert_eq!(body["state"], "off", "{path}: {body:?}");
    }

    // `source` doesn't touch gopls at all, so it's unaffected by `enabled`.
    let (status, _body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/source/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Neither does `token-kind` (docs/design.md §10 "クリックの対象と待っている
    // 間の印"): tree-sitter only.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/token-kind?path=a.go&line=4&character=1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["kind"], "keyword");
}

/// docs/design.md §8: disabling only `[lsp.servers.typescript]` 503s
/// TypeScript requests exactly like the global switch would, but leaves Go
/// completely unaffected — the two languages' `enabled` are independent.
#[tokio::test]
async fn lsp_routes_503_for_typescript_only_when_only_typescript_is_disabled() {
    let ctx = build_ctx_with_typescript_disabled(setup_repo_with_go_and_ts_files());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/status"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // Top-level `enabled` is the global switch only, so it stays `true` here
    // regardless of typescript's own `enabled` below.
    assert_eq!(body["enabled"], true);
    assert_eq!(body["languages"]["go"]["enabled"], true);
    assert_eq!(body["languages"]["typescript"]["enabled"], false);

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/hover?path=a.ts&line=1&character=0"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    assert_eq!(body["state"], "off", "{body:?}");

    // Go's own server was never disabled — but this must hold on a machine
    // with no `gopls` installed too (review fix r4: the original version
    // of this test asserted the `.go` hover request never 503s at all,
    // which spuriously failed whenever `gopls` simply wasn't on PATH — an
    // environment difference, not a regression). `languages.go.enabled`
    // above already proves Go's config is untouched by disabling
    // typescript, without spawning anything; this additionally exercises
    // the real request path, accepting a 503 as long as its `reason`
    // isn't the language-DISABLED one `require_language_enabled` gives
    // (`gopls` simply being unavailable on this machine is a different,
    // acceptable 503 reason).
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/hover?path=a.go&line=1&character=0"),
        None,
    )
    .await;
    if status == StatusCode::SERVICE_UNAVAILABLE {
        let reason = body["reason"].as_str().unwrap_or_default();
        assert!(
            !reason.contains("[lsp.servers.go].enabled"),
            "Go must not report itself disabled just because typescript is: {body:?}"
        );
    }
}

#[tokio::test]
async fn source_route_serves_full_text_and_declarations() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/source/a.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["path"], "a.go");
    assert_eq!(body["text"], GO_HEAD_FOO_CHANGED);
    assert!(body["unavailable"].is_null());
    let decls = body["decls"].as_array().expect("decls array");
    assert!(decls.iter().any(|d| d["key"] == "func:Foo"));
    assert!(decls.iter().any(|d| d["key"] == "func:Bar"));
}

/// `token-kind` (docs/design.md §10 "クリックの対象と待っている間の印"): the kind
/// of the word at the position, `character` counted in chars.
#[tokio::test]
async fn token_kind_route_tells_the_kind_of_the_word() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    // `package foo\n\nfunc Foo() {\n\treturn 100\n}\n...`
    for (query, kind) in [
        ("path=a.go&line=4&character=1", "keyword"),
        ("path=a.go&line=3&character=5", "identifier"),
        ("path=a.go&line=1&character=0", "keyword"),
        // Outside the file: identifier, not an error.
        ("path=a.go&line=99&character=0", "identifier"),
        ("path=a.go&line=4&character=999", "identifier"),
    ] {
        let (status, body) = send(
            &ctx.router,
            "GET",
            &format!("/api/sessions/{session_id}/token-kind?{query}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{query}: {body:?}");
        assert_eq!(body["kind"], kind, "{query}");
    }

    // The path check and the 404 are `source`'s.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/token-kind?path=../../etc/passwd&line=1&character=0"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/token-kind?path=nope.go&line=1&character=0"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    let (status, body) = send(
        &ctx.router,
        "GET",
        "/api/sessions/999999/token-kind?path=a.go&line=1&character=0",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn source_route_rejects_a_path_traversal_attempt() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/source/../../etc/passwd"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn source_route_404s_for_a_file_not_in_the_worktree() {
    let ctx = build_ctx_with(setup_repo_with_go_file(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/source/nope.go"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

/// End-to-end `lsp/usages` against a real `gopls` (docs/design.md §12 "使用箇所"):
/// a constant's uses are grouped by the declaration unit around them, ordered
/// by path then unit line, and include the use from a test file; the
/// declaration itself is not among them.
#[tokio::test]
async fn lsp_usages_works_against_real_gopls() {
    if !gopls_and_go_available() {
        return;
    }

    let ctx = build_ctx_with(setup_repo_with_go_usages(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    // `const Limit = 3`: 1-based line 3, char index 6.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/usages?path=main.go&line=3&character=6"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["target"]["key"], "const:Limit", "{body:?}");
    let usages = body["usages"].as_array().expect("usages array");
    let rows: Vec<(String, String, i64)> = usages
        .iter()
        .map(|u| {
            (
                u["decl"]["path"].as_str().unwrap_or("").to_string(),
                u["decl"]["key"].as_str().unwrap_or("").to_string(),
                u["from_ranges"][0]["start_line"].as_i64().unwrap_or(0),
            )
        })
        .collect();
    assert_eq!(
        rows,
        vec![
            ("main.go".to_string(), "func:A".to_string(), 6),
            ("main.go".to_string(), "func:B".to_string(), 10),
            ("main_test.go".to_string(), "func:TestA".to_string(), 6),
        ],
        "{body:?}"
    );
    assert_eq!(usages[1]["decl"]["in_diff"], true, "{body:?}");
    assert_eq!(usages[2]["decl"]["in_diff"], false, "{body:?}");
    assert_eq!(usages[0]["from_ranges"].as_array().unwrap().len(), 1);
}

/// End-to-end `lsp/usages` against a real rust-analyzer (docs/design.md §12
/// "使用箇所"): rust-analyzer returns the `use` line's `LIMIT` even with
/// `includeDeclaration: false`; the route resolves that line to the file's
/// `header` unit (measured: Rust's `use` / `mod` lines fold into the header,
/// not a `use` unit) and drops it, so only the functions that use the
/// constant remain. Without the drop the answer starts with that header.
#[tokio::test]
async fn lsp_usages_drops_the_use_line_against_real_rust_analyzer() {
    if !rust_analyzer_and_cargo_available() {
        return;
    }

    let ctx = build_ctx_with(setup_repo_with_rust_usages(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    // `pub const LIMIT`: 1-based line 1, char index 10. rust-analyzer is asked
    // again while it is still loading (503 `starting`, or a `content modified`
    // style failure) until it answers.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(240);
    let body = loop {
        let (status, body) = send(
            &ctx.router,
            "GET",
            &format!(
                "/api/sessions/{session_id}/lsp/usages?path=src/helper.rs&line=1&character=10"
            ),
            None,
        )
        .await;
        if status == StatusCode::OK && body["usages"].as_array().is_some_and(|u| !u.is_empty()) {
            break body;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "rust-analyzer never answered: {status} {body:?}"
        );
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    };
    let usages = body["usages"].as_array().expect("usages array");
    let rows: Vec<(String, String)> = usages
        .iter()
        .map(|u| {
            (
                u["decl"]["path"].as_str().unwrap_or("").to_string(),
                u["decl"]["key"].as_str().unwrap_or("").to_string(),
            )
        })
        .collect();
    // No header (the import line); just the two functions.
    assert_eq!(
        rows,
        vec![
            ("src/main.rs".to_string(), "func:a".to_string()),
            ("src/main.rs".to_string(), "func:b".to_string()),
        ],
        "{body:?}"
    );
}

/// End-to-end against a real `gopls` process: hover, definition, and
/// outgoing calls, all through the HTTP API — not just `crates/lsp`'s own
/// (already-covered) client-level test, but the whole
/// route -> `LspManager` -> `LspServer` -> `serpiff_core::refs::resolve`
/// chain this stage adds. Skips gracefully if `gopls`/`go` aren't on
/// `PATH` (see [`gopls_and_go_available`]).
#[tokio::test]
async fn lsp_routes_work_against_real_gopls() {
    if !gopls_and_go_available() {
        return;
    }

    let ctx = build_ctx_with(setup_repo_with_go_module(), 20_000, 5 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    // Hover on `Greet`'s own name: 1-based line 4 (`func Greet(name
    // string) string {`), char index 5 (`"func "` is 5 chars).
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/hover?path=main.go&line=4&character=5"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert!(
        body["signature"]
            .as_str()
            .is_some_and(|c| c.contains("Greet")),
        "{body:?}"
    );
    // The request landed on `Greet`'s own name, not somewhere in its body.
    assert_eq!(body["suppressed"], "definition_site", "{body:?}");
    // docs/design.md §8, Issue #40 stage 1: every hover response now
    // carries its own language.
    assert_eq!(body["language"], "go", "{body:?}");

    // Hover on the `Shout` call inside `Greet`'s body (same position
    // `definition`/`calls` use below): a call site, not a declaration's
    // own name — `target` should resolve to `Shout`'s declaration and
    // `suppressed` must be `null`.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/hover?path=main.go&line=5&character=8"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["target"]["key"], "func:Shout");
    assert_eq!(body["target"]["path"], "helper.go");
    assert!(body["suppressed"].is_null(), "{body:?}");

    // Hover on `msg`'s own `:=` (`\tmsg := Shout("hi " + name)`, line 5,
    // char index 1 — right after the tab): a short variable declaration is
    // the one "own declaration" case the frontend must still show, per the
    // user's 2026-09-19 decision — `signature` carries `msg`'s inferred
    // type, `suppressed` stays `null` (not `definition_site`), and
    // `target` is `null` too (see `HoverResponse::target`'s doc: resolving
    // it would just point back at `Greet`'s own start).
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/hover?path=main.go&line=5&character=1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert!(
        body["signature"]
            .as_str()
            .is_some_and(|c| c.contains("var msg string")),
        "{body:?}"
    );
    assert!(body["suppressed"].is_null(), "{body:?}");
    assert!(body["target"].is_null(), "{body:?}");

    // Hover on `Greet`'s own parameter `name`, inside the signature: 1-based
    // line 4, char index 11 (`"func Greet("` is 11 chars) — gopls resolves
    // `name`'s definition to itself, same file, containing the request
    // position, even though `lang::outline` has no declaration for a
    // parameter at all.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/hover?path=main.go&line=4&character=11"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["suppressed"], "definition_site", "{body:?}");

    // Hover on the builtin `string` right after it: 1-based line 4, char
    // index 16 (`"func Greet(name "` is 16 chars) — gopls resolves it to
    // GOROOT's `builtin/builtin.go`, noise for a Go reviewer.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/hover?path=main.go&line=4&character=16"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["suppressed"], "builtin", "{body:?}");

    // Definition of the `Shout` call inside `Greet`'s body: 1-based line 5
    // (`\tmsg := Shout("hi " + name)`), char index 8 (`"\tmsg := "` is 8
    // chars, a tab counting as one).
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/definition?path=main.go&line=5&character=8"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let targets = body["targets"].as_array().expect("targets array");
    assert_eq!(targets.len(), 1, "{body:?}");
    assert_eq!(targets[0]["key"], "func:Shout");
    assert_eq!(targets[0]["path"], "helper.go");
    // `helper.go` was never touched by `feature`.
    assert_eq!(targets[0]["in_diff"], false);

    // Outgoing calls from `Greet` (same position as the hover above).
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/calls?path=main.go&line=4&character=5"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["from"]["key"], "func:Greet");
    let to = body["to"].as_array().expect("to array");
    let shout = to
        .iter()
        .find(|c| c["decl"]["key"] == "func:Shout" && c["name"] == "Shout")
        .unwrap_or_else(|| panic!("{body:?}"));
    // See docs/design.md §12 ("実際の呼び出し行"): `from_ranges` is the
    // call site inside `Greet`'s own body (`\tmsg := Shout("hi " + name)`,
    // line 5) — never empty, and the web side reads `[0].start_line` to
    // anchor a peek there.
    let from_ranges = shout["from_ranges"].as_array().expect("from_ranges array");
    assert!(!from_ranges.is_empty(), "{body:?}");
    assert_eq!(from_ranges[0]["start_line"], 5, "{body:?}");

    // Incoming calls to `Shout` (helper.go line 6, char 5): `Greet`, called
    // from its body's line 5 (docs/design.md §12 "呼び出し元（incoming、Issue
    // #55）"). `target` is `Shout` itself; the caller is in the diff.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/callers?path=helper.go&line=6&character=5"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["target"]["key"], "func:Shout", "{body:?}");
    let callers = body["callers"].as_array().expect("callers array");
    assert_eq!(callers.len(), 1, "{body:?}");
    assert_eq!(callers[0]["name"], "Greet", "{body:?}");
    assert_eq!(callers[0]["decl"]["key"], "func:Greet", "{body:?}");
    assert_eq!(callers[0]["decl"]["path"], "main.go", "{body:?}");
    assert_eq!(callers[0]["decl"]["in_diff"], true, "{body:?}");
    let from_ranges = callers[0]["from_ranges"].as_array().expect("from_ranges");
    assert_eq!(from_ranges.len(), 1, "{body:?}");
    assert_eq!(from_ranges[0]["start_line"], 5, "{body:?}");

    // gopls actually started along the way.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/status"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["languages"]["go"]["state"], "ready", "{body:?}");
}

/// A fake `tsc --lsp --stdio` for the `lsp/callers` warm-up test: holds its
/// `textDocument/documentSymbol` answers until `release` exists, answers
/// `prepareCallHierarchy` with one item and `incomingCalls` with one
/// file-kind (`Module`) caller, `packages/b/caller.test.ts`, with two call
/// sites — tsc's shape for calls inside `it(() => …)` callbacks. It prints
/// nothing for `--showConfig`, so the warm-up here takes the fallback to the
/// former selection (every `--showConfig` fails).
#[cfg(unix)]
fn write_fake_tsc(path: &std::path::Path, release: &std::path::Path, log: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let script = format!(
        r#"#!/usr/bin/env python3
import sys, json, os, time

RELEASE = "{release}"
LOG = "{log}"
root = ""

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

def rng(l, s, e):
    return {{"start": {{"line": l, "character": s}}, "end": {{"line": l, "character": e}}}}

while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    with open(LOG, "a") as f:
        f.write(str(method) + "\n")
    if method == "initialize":
        root = msg["params"]["rootUri"]
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}})
    elif method == "textDocument/documentSymbol":
        while not os.path.exists(RELEASE):
            time.sleep(0.02)
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": []}})
    elif method == "textDocument/prepareCallHierarchy":
        item = {{"name": "f", "kind": 12, "uri": root + "/packages/a/x.ts", "range": rng(0, 0, 3), "selectionRange": rng(0, 16, 17)}}
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": [item]}})
    elif method == "callHierarchy/incomingCalls":
        caller = {{"name": "caller.test.ts", "kind": 2, "uri": root + "/packages/b/caller.test.ts", "range": rng(0, 0, 99), "selectionRange": rng(0, 0, 0)}}
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": [{{"from": caller, "fromRanges": [rng(0, 9, 10), rng(4, 4, 5), rng(7, 4, 5)]}}]}})
    elif method == "shutdown":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "exit":
        break
"#,
        release = release.display(),
        log = log.display()
    );
    std::fs::write(path, script).expect("write fake tsc");
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
}

/// Two TypeScript projects (`packages/a`, `packages/b`, each with its own
/// `tsconfig.json`); `feature` touches `packages/a/x.ts`.
#[cfg(unix)]
fn setup_repo_with_two_ts_projects() -> TempDir {
    const CALLER_TEST: &str = "import { f } from \"../a/x\";\n\n\
        describe(\"suite\", () => {\n\
        \x20 it(\"does\", () => {\n\
        \x20   f();\n\
        \x20 });\n\
        \x20 it(\"more\", () => {\n\
        \x20   f();\n\
        \x20 });\n\
        });\n";
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "packages/a/tsconfig.json", "{}\n");
    write_file(dir.path(), "packages/a/x.ts", "export function f() {}\n");
    write_file(dir.path(), "packages/b/tsconfig.json", "{}\n");
    write_file(dir.path(), "packages/b/caller.test.ts", CALLER_TEST);
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(
        dir.path(),
        "packages/a/x.ts",
        "export function f() { return 1; }\n",
    );
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);
    dir
}

/// docs/design.md §12 (Issue #55): `callers` on TypeScript answers 503
/// `starting` (no `error`-only body: it carries `state`) until every project
/// has been warmed, then 200; a file-level caller is split into the
/// declaration units around its call sites, each holding only its own sites.
/// Against a fake language server (no `tsc` needed), so it runs everywhere
/// `python3` does.
#[cfg(unix)]
#[tokio::test]
async fn lsp_callers_answers_starting_while_typescript_warms_then_splits_file_callers() {
    if std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_err()
    {
        eprintln!("skipping: python3 not runnable");
        return;
    }
    let repo_dir = setup_repo_with_two_ts_projects();
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let script = worktrees_dir.path().join("fake-tsc.py");
    let release = worktrees_dir.path().join("release");
    let log = worktrees_dir.path().join("methods.log");
    write_fake_tsc(&script, &release, &log);
    let store = Store::open_in_memory().expect("open in-memory store");
    let mut lsp = LspConfigToml::default();
    lsp.servers.typescript.command = script.to_string_lossy().into_owned();
    lsp.servers.typescript.args = Vec::new();
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token: TokenSource::Gh,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees_dir.path().join("lfs-cache"),
        cargo_target_root: worktrees_dir.path().join("cargo-target"),
        kotlin_lsp_root: worktrees_dir.path().join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees_dir.path().join("swiftpm-scratch"),
        jdtls_data_root: worktrees_dir.path().join("jdtls"),
        roslyn_artifacts_root: worktrees_dir.path().join("csharp"),
        clangd_data_root: worktrees_dir.path().join("cpp"),
        xcode_data_root: worktrees_dir.path().join("xcode"),
        lsp_orphans_root: worktrees_dir.path().join("lsp-orphans"),
        setup_logs_root: worktrees_dir.path().join("setup-logs"),
        storybook_root: worktrees_dir.path().join("storybook"),
        bot_avatars_root: worktrees_dir.path().join("bot-avatars"),
        lsp,
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, _events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app(Arc::clone(&service));
    let repo = register_repo(&router, repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let url =
        format!("/api/sessions/{session_id}/lsp/callers?path=packages/a/x.ts&line=1&character=16");

    // Warming: the fake holds `documentSymbol`, so every request is 503 with
    // `state: "starting"` (the shape the web retries on) — and the language
    // server is never asked `incomingCalls` (checked below).
    for _ in 0..2 {
        let (status, body) = send(&router, "GET", &url, None).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
        assert_eq!(body["state"], "starting", "{body:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // The warm-up runs on a background task: wait for its request to show up.
    let log_deadline = std::time::Instant::now() + Duration::from_secs(10);
    let log_text = loop {
        let text = std::fs::read_to_string(&log).unwrap_or_default();
        if text.lines().any(|m| m == "textDocument/documentSymbol") {
            break text;
        }
        assert!(
            std::time::Instant::now() < log_deadline,
            "the warm-up never asked for documentSymbol: {text:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert!(
        !log_text.contains("callHierarchy"),
        "no call hierarchy request while warming: {log_text:?}"
    );

    std::fs::write(&release, "").expect("release");
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let body = loop {
        let (status, body) = send(&router, "GET", &url, None).await;
        if status == StatusCode::OK {
            break body;
        }
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
        assert!(
            std::time::Instant::now() < deadline,
            "never warmed: {body:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };

    assert_eq!(body["target"]["key"], "func:f", "{body:?}");
    let callers = body["callers"].as_array().expect("callers array");
    let summary: Vec<(String, u64)> = callers
        .iter()
        .map(|c| {
            (
                c["name"].as_str().unwrap().to_string(),
                c["from_ranges"][0]["start_line"].as_u64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            // The header unit has no name.
            (String::new(), 1),
            ("it \"does\"".to_string(), 5),
            ("it \"more\"".to_string(), 8)
        ],
        "{body:?}"
    );
    assert_eq!(callers[1]["decl"]["path"], "packages/b/caller.test.ts");
    assert!(
        callers[1]["decl"]["key"]
            .as_str()
            .is_some_and(|k| k.contains("it:does")),
        "{body:?}"
    );
    assert_eq!(callers[1]["from_ranges"].as_array().unwrap().len(), 1);
    // A split element is a declaration unit itself, header (no name) or not:
    // never narrowed.
    for caller in callers {
        assert_eq!(caller["decl"]["narrowed"], false, "{body:?}");
    }
    assert_eq!(callers[0]["decl"]["key"], "header", "{body:?}");
    assert_eq!(callers[1]["decl"]["is_definition_site"], true, "{body:?}");
}

/// A fake jdtls for the `lsp/callers` Java test: answers `initialize`, sends
/// `language/status` `ServiceReady` (no `Searching...` follows, so it is
/// ready after jdtls's 2-second grace), `prepareCallHierarchy` with the
/// `greet(String)` item and `incomingCalls` in jdtls's shape (docs/design.md
/// §12 "Java の呼び出し元"): the `selectionRange` is the call position, the
/// two call sites of `main` come as two elements with the same `fromRanges`,
/// and lambdas and an anonymous class come as their functional-interface
/// methods.
#[cfg(unix)]
fn write_fake_jdtls(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let script = r#"#!/usr/bin/env python3
import sys, json

root = ""

def read_message():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

def rng(l, s, e, el=None):
    return {"start": {"line": l, "character": s}, "end": {"line": l if el is None else el, "character": e}}

def element(name, kind, rel, rng_, sel, sites):
    item = {"name": name, "kind": kind, "detail": "demo.App", "uri": root + "/src/main/java/demo/" + rel, "range": rng_, "selectionRange": sel}
    return {"from": item, "fromRanges": sites}

while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "initialize":
        root = msg["params"]["rootUri"]
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": {"capabilities": {}}})
        write_message({"jsonrpc": "2.0", "method": "language/status", "params": {"type": "ServiceReady", "message": "ServiceReady"}})
    elif method == "textDocument/prepareCallHierarchy":
        item = {"name": "greet(String) : String", "kind": 6, "detail": "demo.Greeter", "uri": root + "/src/main/java/demo/Greeter.java", "range": rng(9, 4, 5, 11), "selectionRange": rng(9, 18, 23)}
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": [item]})
    elif method == "callHierarchy/incomingCalls":
        main_range = rng(22, 4, 5, 37)
        s25, s30 = rng(24, 10, 23), rng(29, 42, 47)
        s27, s29, s34 = rng(26, 29, 44), rng(28, 36, 44), rng(33, 18, 31)
        result = [
            element("run() : void", 6, "App.java", rng(26, 21, 44), s27, [s27]),
            element("accept(String) : void", 6, "App.java", rng(28, 29, 44), s29, [s29]),
            element("main(String[]) : void", 6, "App.java", main_range, s25, [s25, s30]),
            element("main(String[]) : void", 6, "App.java", main_range, s30, [s25, s30]),
            element("run() : void", 6, "App.java", rng(31, 12, 13, 34), s34, [s34]),
            # a file with a syntax error: no unit can take its call site
            element("broken() : void", 6, "Broken.java", rng(0, 14, 1, 14), rng(1, 2, 13), [rng(1, 2, 13)]),
        ]
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": result})
    elif method == "shutdown":
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": None})
    elif method == "exit":
        break
    elif "id" in msg:
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": None})
"#;
    std::fs::write(path, script).expect("write fake jdtls");
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
}

/// docs/design.md §12 "Java の呼び出し元" (Issue #324): `callers` on Java
/// against a fake jdtls — the elements jdtls gives per call position and per
/// lambda are grouped into the one method that holds them (`App.main`, five
/// call sites), named after the method (not after the callee `greet`), and not
/// narrowed.
#[cfg(unix)]
#[tokio::test]
async fn lsp_callers_groups_java_elements_by_the_method_holding_the_call_sites() {
    if std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_err()
    {
        eprintln!("skipping: python3 not runnable");
        return;
    }
    let (dir, _repo) = init_repo();
    write_file(
        dir.path(),
        "src/main/java/demo/Greeter.java",
        "package demo;\n\npublic class Greeter {\n    private final String prefix;\n\n    public Greeter(String prefix) {\n        this.prefix = prefix;\n    }\n\n    public String greet(String name) {\n        return prefix + name;\n    }\n}\n",
    );
    write_file(
        dir.path(),
        "src/main/java/demo/App.java",
        "package demo;\n\nimport java.util.List;\nimport java.util.function.Function;\n\npublic class App {\n    static final int N = 1;\n\n    static {\n        System.out.println(2);\n    }\n\n    private final String field = \"x\";\n\n    {\n        System.out.println(3);\n    }\n\n    public App() {\n    }\n\n    public static void main(String[] args) {\n        Greeter g = new Greeter(\"Hi, \");\n        g.greet(\"main\");\n        g.greet(\"main\", 2);\n        Runnable r = () -> g.greet(\"lambda\");\n        r.run();\n        List.of(\"a\").forEach(s -> g.greet(s));\n        Function<String, String> ref = g::greet;\n        new Runnable() {\n            @Override\n            public void run() {\n                g.greet(\"anon\");\n            }\n        }.run();\n    }\n}\n",
    );
    write_file(
        dir.path(),
        "src/main/java/demo/Broken.java",
        "class Broken { void a( { ] \n  greet(\"x\");\n",
    );
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(
        dir.path(),
        "src/main/java/demo/Greeter.java",
        "package demo;\n\npublic class Greeter {\n    private final String prefix;\n\n    public Greeter(String prefix) {\n        this.prefix = prefix;\n    }\n\n    public String greet(String name) {\n        return prefix + name + \"!\";\n    }\n}\n",
    );
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let script = worktrees_dir.path().join("fake-jdtls.py");
    write_fake_jdtls(&script);
    let store = Store::open_in_memory().expect("open in-memory store");
    let mut lsp = LspConfigToml::default();
    lsp.servers.java.command = script.to_string_lossy().into_owned();
    lsp.servers.java.args = Vec::new();
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token: TokenSource::Gh,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees_dir.path().join("lfs-cache"),
        cargo_target_root: worktrees_dir.path().join("cargo-target"),
        kotlin_lsp_root: worktrees_dir.path().join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees_dir.path().join("swiftpm-scratch"),
        jdtls_data_root: worktrees_dir.path().join("jdtls"),
        roslyn_artifacts_root: worktrees_dir.path().join("csharp"),
        clangd_data_root: worktrees_dir.path().join("cpp"),
        xcode_data_root: worktrees_dir.path().join("xcode"),
        lsp_orphans_root: worktrees_dir.path().join("lsp-orphans"),
        setup_logs_root: worktrees_dir.path().join("setup-logs"),
        storybook_root: worktrees_dir.path().join("storybook"),
        bot_avatars_root: worktrees_dir.path().join("bot-avatars"),
        lsp,
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, _events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app(Arc::clone(&service));
    let repo = register_repo(&router, dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let url = format!(
        "/api/sessions/{session_id}/lsp/callers?path=src/main/java/demo/Greeter.java&line=10&character=19"
    );

    // jdtls is ready 2 seconds after `ServiceReady` (no `Searching...`).
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    let body = loop {
        let (status, body) = send(&router, "GET", &url, None).await;
        if status == StatusCode::OK {
            break body;
        }
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
        assert!(
            std::time::Instant::now() < deadline,
            "never ready: {body:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };

    let callers = body["callers"].as_array().expect("callers array");
    assert_eq!(callers.len(), 2, "{body:?}");
    let main = &callers[0];
    assert_eq!(main["decl"]["key"], "method:App.main", "{body:?}");
    assert_eq!(main["decl"]["path"], "src/main/java/demo/App.java");
    assert_eq!(main["name"], "App.main", "{body:?}");
    assert_eq!(main["decl"]["narrowed"], false, "{body:?}");
    let lines: Vec<u64> = main["from_ranges"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["start_line"].as_u64().unwrap())
        .collect();
    assert_eq!(lines, vec![25, 27, 29, 30, 34], "{body:?}");

    // A call site no unit can take (the file has a syntax error): the
    // element stays, its name cut at the first `(`, and it is neither a
    // declaration of its own nor narrowed.
    let broken = &callers[1];
    assert_eq!(broken["decl"]["path"], "src/main/java/demo/Broken.java");
    assert!(broken["decl"]["key"].is_null(), "{body:?}");
    assert_eq!(broken["name"], "broken", "{body:?}");
    assert_eq!(broken["decl"]["narrowed"], false, "{body:?}");
    assert_eq!(broken["from_ranges"][0]["start_line"], 2, "{body:?}");
}

// -- setup (docs/design.md §18) ---------------------------------------------

/// End-to-end through the real router — unlike `routes::setup`'s own unit
/// tests (which drive `assemble` directly against hand-built probe
/// results), this actually spawns `git`/`gh`/`gopls` on whatever machine
/// runs the test suite. So this only asserts on the response's *shape*
/// (every field present, every enum value one of the documented ones) —
/// never on whether a given tool was actually found, which depends on the
/// machine.
#[tokio::test]
async fn setup_route_reports_a_well_shaped_response() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/setup", None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");

    assert!(body["ready"].is_boolean(), "{body:?}");

    let git_state = body["git"]["state"].as_str().expect("git.state");
    assert!(["ok", "missing"].contains(&git_state), "{body:?}");
    assert!(
        body["git"]["version"].is_string() || body["git"]["version"].is_null(),
        "{body:?}"
    );

    let gh_state = body["gh"]["state"].as_str().expect("gh.state");
    assert!(
        ["ok", "missing", "not_logged_in"].contains(&gh_state),
        "{body:?}"
    );
    assert!(
        body["gh"]["version"].is_string() || body["gh"]["version"].is_null(),
        "{body:?}"
    );
    // `build_ctx` uses the default `TokenSource::Gh`.
    assert_eq!(body["gh"]["token_source"], "gh", "{body:?}");

    // Issue #130 stage 1: `gopls`/`typescript`'s own top-level fields were
    // replaced by `languages`, keyed by `LspLanguage::id` — same shape for
    // every language in the table, each carrying its own `name`/`server`/
    // `install_command` alongside the probe result.
    let go = &body["languages"]["go"];
    let go_state = go["state"].as_str().expect("languages.go.state");
    assert!(
        ["ok", "missing", "disabled"].contains(&go_state),
        "{body:?}"
    );
    assert!(
        go["version"].is_string() || go["version"].is_null(),
        "{body:?}"
    );
    assert_eq!(go["command"], "gopls", "{body:?}");
    assert_eq!(go["name"], "Go", "{body:?}");
    assert_eq!(go["server"], "gopls", "{body:?}");
    assert_eq!(
        go["install_command"], "go install golang.org/x/tools/gopls@latest",
        "{body:?}"
    );

    let typescript = &body["languages"]["typescript"];
    let ts_state = typescript["state"]
        .as_str()
        .expect("languages.typescript.state");
    assert!(
        ["ok", "missing", "too_old", "disabled"].contains(&ts_state),
        "{body:?}"
    );
    assert!(
        typescript["version"].is_string() || typescript["version"].is_null(),
        "{body:?}"
    );
    assert_eq!(typescript["command"], "tsc", "{body:?}");
    assert_eq!(typescript["name"], "TypeScript", "{body:?}");
    assert_eq!(typescript["server"], "tsc", "{body:?}");
    assert_eq!(
        typescript["install_command"], "npm i -g typescript",
        "{body:?}"
    );

    // docs/design.md §18 `missing_reason`: the key is always present; C# is
    // `null` unless the .NET runtime is what's missing on this machine.
    let csharp = &body["languages"]["csharp"];
    assert!(
        csharp["missing_reason"].is_null() || csharp["missing_reason"] == "dotnet_runtime",
        "{body:?}"
    );
    for (id, language) in body["languages"].as_object().expect("languages") {
        assert!(
            language.as_object().unwrap().contains_key("missing_reason"),
            "{id}: {body:?}"
        );
        // Issue #1639: `expired` is always present, and only Kotlin can be true.
        assert!(
            language.as_object().unwrap().contains_key("expired"),
            "{id}: {body:?}"
        );
        if id != "kotlin" {
            assert_eq!(language["expired"], false, "{id}: {body:?}");
        }
    }
    assert!(body["languages"]["csharp"].is_object(), "{body:?}");
    if csharp["missing_reason"] == "dotnet_runtime" {
        assert_eq!(csharp["state"], "missing", "{body:?}");
    }
    assert!(go["missing_reason"].is_null(), "{body:?}");

    // `ready` matches `git`/`gh` exactly, per docs/design.md §18.
    let expected_ready = git_state == "ok" && gh_state == "ok";
    assert_eq!(body["ready"], expected_ready, "{body:?}");
}

/// `[lsp].enabled = false` reports every language's `state == "disabled"`
/// without ever spawning anything for either — `ready` is unaffected (still
/// governed by `git`/`gh` alone).
#[tokio::test]
async fn setup_route_reports_every_language_disabled_when_lsp_is_disabled() {
    let ctx = build_ctx_with_lsp_disabled(setup_repo());
    let (status, body) = send(&ctx.router, "GET", "/api/setup", None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["languages"]["go"]["state"], "disabled", "{body:?}");
    assert!(body["languages"]["go"]["version"].is_null(), "{body:?}");
    assert_eq!(
        body["languages"]["typescript"]["state"], "disabled",
        "{body:?}"
    );
    assert!(
        body["languages"]["typescript"]["version"].is_null(),
        "{body:?}"
    );
}

// -- lsp/{lang}/retry (Issue #130 stage 1, docs/design.md §8's "Language
// Server が無いときの提案") ------------------------------------------------

/// Like [`build_ctx_with`], but Go's own `[lsp.servers.go].command` points
/// at a binary that can never spawn — for driving a REAL session's Go LSP
/// entry to `LspState::Failed` (three consecutive failed spawn attempts),
/// so `POST /api/lsp/go/retry` has something genuine to reset.
fn build_ctx_with_broken_go_lsp(repo_dir: TempDir) -> Ctx {
    let mut lsp = LspConfigToml::default();
    lsp.servers.go.command = "serpiff-server-test-nonexistent-binary".to_string();
    build_ctx_with_lsp_config(repo_dir, lsp)
}

/// Like [`build_ctx_with`], but over any `[lsp]` config.
fn build_ctx_with_lsp_config(repo_dir: TempDir, lsp: LspConfigToml) -> Ctx {
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token: TokenSource::Gh,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees_dir.path().join("lfs-cache"),
        cargo_target_root: worktrees_dir.path().join("cargo-target"),
        kotlin_lsp_root: worktrees_dir.path().join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees_dir.path().join("swiftpm-scratch"),
        jdtls_data_root: worktrees_dir.path().join("jdtls"),
        roslyn_artifacts_root: worktrees_dir.path().join("csharp"),
        clangd_data_root: worktrees_dir.path().join("cpp"),
        xcode_data_root: worktrees_dir.path().join("xcode"),
        lsp_orphans_root: worktrees_dir.path().join("lsp-orphans"),
        setup_logs_root: worktrees_dir.path().join("setup-logs"),
        storybook_root: worktrees_dir.path().join("storybook"),
        bot_avatars_root: worktrees_dir.path().join("bot-avatars"),
        lsp,
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app(Arc::clone(&service));
    Ctx {
        router,
        events,
        service,
        repo_dir,
        _worktrees_dir: worktrees_dir,
    }
}

#[tokio::test]
async fn lsp_retry_404s_for_an_unknown_language() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "POST", "/api/lsp/zig/retry", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn lsp_retry_is_a_no_op_204_for_a_language_that_is_not_failed() {
    let ctx = build_ctx();
    let (status, _body) = send(&ctx.router, "POST", "/api/lsp/go/retry", None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

/// The real end-to-end contract: a session's Go entry stuck at `Failed`
/// (three failed spawn attempts against a binary that doesn't exist) is
/// reset to `off` by `POST /api/lsp/go/retry` — WITHOUT itself starting
/// anything (still `off`, not `starting`/`ready`, right after).
#[tokio::test]
async fn lsp_retry_resets_a_failed_session_back_to_off() {
    let ctx = build_ctx_with_broken_go_lsp(setup_repo_with_go_file());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let hover_path = format!("/api/sessions/{session_id}/lsp/hover?path=a.go&line=1&character=0");

    // Three consecutive failed spawn attempts moves this session's Go entry
    // to `Failed` (`MAX_CONSECUTIVE_START_FAILURES`, private to
    // `serpiff_lsp`, currently 3).
    for _ in 0..3 {
        let (status, _body) = send(&ctx.router, "GET", &hover_path, None).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }
    let (_status, status_body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/status"),
        None,
    )
    .await;
    assert_eq!(
        status_body["languages"]["go"]["state"], "failed",
        "{status_body:?}"
    );

    let (retry_status, retry_body) = send(&ctx.router, "POST", "/api/lsp/go/retry", None).await;
    assert_eq!(retry_status, StatusCode::NO_CONTENT, "{retry_body:?}");

    let (_status, status_body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/status"),
        None,
    )
    .await;
    assert_eq!(
        status_body["languages"]["go"]["state"], "off",
        "{status_body:?}"
    );
}

// -- sessions/{id}/lsp/{lang}/retry (Issue #291, docs/design.md §8's "その場で
// 起動する Retry") ---------------------------------------------------------------

/// A registered repo with one `feature` local-branch session on a Go repo,
/// over the given context: `(session_id)`.
async fn go_session(ctx: &Ctx) -> i64 {
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    session["id"].as_i64().expect("session id")
}

#[tokio::test]
async fn lsp_retry_start_404s_for_unknown_language_session_and_commit() {
    let ctx = build_ctx_with_broken_go_lsp(setup_repo_with_go_file());
    let session_id = go_session(&ctx).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/lsp/zig/retry"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");

    let (status, body) = send(
        &ctx.router,
        "POST",
        "/api/sessions/99999/lsp/go/retry",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!(
            "/api/sessions/{session_id}/lsp/go/retry?commit=0123456789abcdef0123456789abcdef01234567"
        ),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

/// The spawn fails every time: the POST waits out the watcher's consecutive
/// attempts and answers `failed` with the reason, also when the entry was
/// already `Failed` before (the reset, then the same failure again).
#[tokio::test]
async fn lsp_retry_start_answers_failed_with_a_reason_when_the_server_cannot_start() {
    let ctx = build_ctx_with_broken_go_lsp(setup_repo_with_go_file());
    let session_id = go_session(&ctx).await;
    let uri = format!("/api/sessions/{session_id}/lsp/go/retry");

    let (status, body) = send(&ctx.router, "POST", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "failed", "{body:?}");
    assert!(body["reason"].is_string(), "{body:?}");

    // Still `failed` for `lsp/status`.
    let (_, status_body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/status"),
        None,
    )
    .await;
    assert_eq!(
        status_body["languages"]["go"]["state"], "failed",
        "{status_body:?}"
    );

    // Retry again from `Failed`: reset, started, failed again.
    let (status, body) = send(&ctx.router, "POST", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "failed", "{body:?}");
    assert!(body["reason"].is_string(), "{body:?}");
}

/// `commit=<sha>`: the POST waits for the Commit scope's worktree to be
/// prepared and then answers the start's own result, `failed` with a reason.
#[tokio::test]
async fn lsp_retry_start_with_a_commit_starts_in_the_commit_scope() {
    let ctx = build_ctx_with_broken_go_lsp(setup_repo_with_go_file());
    let session_id = go_session(&ctx).await;
    let (_, commits) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/commits"),
        None,
    )
    .await;
    let sha = commits["commits"][0]["sha"].as_str().expect("sha");
    let uri = format!("/api/sessions/{session_id}/lsp/go/retry?commit={sha}");

    let (status, body) = send(&ctx.router, "POST", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "failed", "{body:?}");
    assert!(body["reason"].is_string(), "{body:?}");

    // The Commit scope's server failed (a start was tried; the worktree was
    // not what failed), and the Head scope was never started.
    let (_, commit_status) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/status?commit={sha}"),
        None,
    )
    .await;
    assert_eq!(
        commit_status["languages"]["go"]["state"], "failed",
        "{commit_status:?}"
    );
    assert_eq!(commit_status["preparing"], false, "{commit_status:?}");
    let (_, status_body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/lsp/status"),
        None,
    )
    .await;
    assert_eq!(
        status_body["languages"]["go"]["state"], "off",
        "{status_body:?}"
    );
}

#[tokio::test]
async fn lsp_retry_start_answers_off_for_a_disabled_language() {
    let ctx = build_ctx_with_typescript_disabled(setup_repo_with_go_and_ts_files());
    let session_id = go_session(&ctx).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/lsp/typescript/retry"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "off", "{body:?}");
    assert!(body["reason"].is_null(), "{body:?}");
}

#[tokio::test]
async fn lsp_retry_start_answers_off_when_lsp_is_disabled_altogether() {
    let ctx = build_ctx_with_lsp_disabled(setup_repo_with_go_file());
    let session_id = go_session(&ctx).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/lsp/go/retry"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "off", "{body:?}");
}

/// A `pull_request` session whose author cannot be checked (no token) is
/// untrusted: Rust is not started, the answer is `off`.
#[tokio::test]
async fn lsp_retry_start_does_not_start_a_trust_requiring_language_for_an_untrusted_session() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (upstream, _repo) = init_repo();
    write_file(upstream.path(), "base.txt", "base\n");
    commit_all(upstream.path(), "base commit");
    run(upstream.path(), &["checkout", "-q", "-b", "pr-branch"]);
    write_file(upstream.path(), "pr.rs", "fn main() {}\n");
    commit_all(upstream.path(), "pr commit");
    run(upstream.path(), &["checkout", "-q", "main"]);
    let bare_dir = TempDir::new().expect("bare tempdir");
    let bare_path = bare_dir.path().join("upstream.git");
    run(
        bare_dir.path(),
        &[
            "clone",
            "-q",
            "--bare",
            upstream.path().to_str().unwrap(),
            bare_path.to_str().unwrap(),
        ],
    );
    run(&bare_path, &["update-ref", "refs/pull/1/head", "pr-branch"]);
    let (local, _repo) = init_repo();
    run(
        local.path(),
        &["remote", "add", "origin", bare_path.to_str().unwrap()],
    );
    run(local.path(), &["fetch", "-q", "origin"]);
    run(local.path(), &["branch", "main", "origin/main"]);

    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
    let repo_id = store
        .insert_repo(&serpiff_core::store::NewRepo {
            path: local.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("insert repo");
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees_dir.path().join("lfs-cache"),
        cargo_target_root: worktrees_dir.path().join("cargo-target"),
        kotlin_lsp_root: worktrees_dir.path().join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees_dir.path().join("swiftpm-scratch"),
        jdtls_data_root: worktrees_dir.path().join("jdtls"),
        roslyn_artifacts_root: worktrees_dir.path().join("csharp"),
        clangd_data_root: worktrees_dir.path().join("cpp"),
        xcode_data_root: worktrees_dir.path().join("xcode"),
        lsp_orphans_root: worktrees_dir.path().join("lsp-orphans"),
        setup_logs_root: worktrees_dir.path().join("setup-logs"),
        storybook_root: worktrees_dir.path().join("storybook"),
        bot_avatars_root: worktrees_dir.path().join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let session = service
        .create_session(serpiff_core::session::CreateSession {
            repo_id,
            kind: serpiff_core::session::SessionKind::PullRequest { number: 1 },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .expect("create pr session");
    let (router, _events, _shutdown, _lsp, _github_sync, _storybook) = serpiff_server::app(service);

    let count_entries = |dir: &std::path::Path| {
        fn walk(dir: &std::path::Path) -> usize {
            std::fs::read_dir(dir)
                .map(|entries| {
                    entries
                        .flatten()
                        .map(|e| {
                            1 + if e.path().is_dir() {
                                walk(&e.path())
                            } else {
                                0
                            }
                        })
                        .sum()
                })
                .unwrap_or(0)
        }
        walk(dir)
    };
    let before = count_entries(worktrees_dir.path());

    let uri = format!("/api/sessions/{}/lsp/rust/retry", session.id.0);
    let (status, body) = send(&router, "POST", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "off", "{body:?}");
    assert!(body["reason"].is_null(), "{body:?}");

    // With a commit too: `off`, and no commit worktree is made for it.
    let (_, commits) = send(
        &router,
        "GET",
        &format!("/api/sessions/{}/commits", session.id.0),
        None,
    )
    .await;
    let sha = commits["commits"][0]["sha"].as_str().expect("sha");
    let (status, body) = send(&router, "POST", &format!("{uri}?commit={sha}"), None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "off", "{body:?}");
    assert_eq!(count_entries(worktrees_dir.path()), before);
}

/// Retry on one session clears the OTHER session's `Failed` too (it does not
/// start that one: it comes back `off`).
#[tokio::test]
async fn lsp_retry_start_resets_other_sessions_failed_entries_without_starting_them() {
    let ctx = build_ctx_with_broken_go_lsp(setup_repo_with_go_file());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let first = create_local_branch_session(&ctx.router, repo_id, "feature").await["id"]
        .as_i64()
        .expect("id");
    run(ctx.repo_dir.path(), &["branch", "feature2", "feature"]);
    let second = create_local_branch_session(&ctx.router, repo_id, "feature2").await["id"]
        .as_i64()
        .expect("id");

    // Fail `second`'s Go entry the ordinary way (three hovers).
    let hover = format!("/api/sessions/{second}/lsp/hover?path=a.go&line=1&character=0");
    for _ in 0..3 {
        let (status, _) = send(&ctx.router, "GET", &hover, None).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }
    let status_uri = format!("/api/sessions/{second}/lsp/status");
    let (_, body) = send(&ctx.router, "GET", &status_uri, None).await;
    assert_eq!(body["languages"]["go"]["state"], "failed", "{body:?}");

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{first}/lsp/go/retry"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "failed", "{body:?}");

    let (_, body) = send(&ctx.router, "GET", &status_uri, None).await;
    assert_eq!(body["languages"]["go"]["state"], "off", "{body:?}");
}

/// A fake `tsc --lsp --stdio` that only answers `initialize` / `shutdown`.
/// It appends a line to `log` for every `initialize`, and holds that answer
/// until `release` exists.
#[cfg(unix)]
fn write_minimal_fake_lsp(
    path: &std::path::Path,
    release: &std::path::Path,
    log: &std::path::Path,
) {
    use std::os::unix::fs::PermissionsExt;
    let script = format!(
        r#"#!/usr/bin/env python3
import sys, json, os, time

RELEASE = "{release}"
LOG = "{log}"

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "initialize":
        with open(LOG, "a") as f:
            f.write("initialize\n")
        deadline = time.time() + 30
        while not os.path.exists(RELEASE) and time.time() < deadline:
            time.sleep(0.02)
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}})
    elif method == "shutdown":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "exit":
        break
"#,
        release = release.display(),
        log = log.display()
    );
    std::fs::write(path, script).expect("write fake lsp");
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
}

/// A context whose TypeScript server is [`write_minimal_fake_lsp`]'s fake:
/// `(ctx, session_id, release, log)`, `None` when `python3` cannot run.
#[cfg(unix)]
async fn fake_typescript_ctx() -> Option<(Ctx, TempDir, i64, std::path::PathBuf, std::path::PathBuf)>
{
    if std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_err()
    {
        eprintln!("skipping: python3 not runnable");
        return None;
    }
    let scripts = TempDir::new().expect("scripts tempdir");
    let script = scripts.path().join("fake-tsc.py");
    let release = scripts.path().join("release");
    let log = scripts.path().join("initialize.log");
    write_minimal_fake_lsp(&script, &release, &log);
    let mut lsp = LspConfigToml::default();
    lsp.servers.typescript.command = script.to_string_lossy().into_owned();
    lsp.servers.typescript.args = Vec::new();
    let ctx = build_ctx_with_lsp_config(setup_repo_with_go_and_ts_files(), lsp);
    let session_id = go_session(&ctx).await;
    Some((ctx, scripts, session_id, release, log))
}

/// The server comes up: the POST answers `starting` or `ready`, and a second
/// POST (the server no longer `off`) answers its state without a new start
/// (the fake saw one `initialize`).
#[cfg(unix)]
#[tokio::test]
async fn lsp_retry_start_answers_starting_or_ready_when_the_server_starts() {
    let Some((ctx, _scripts, session_id, release, log)) = fake_typescript_ctx().await else {
        return;
    };
    std::fs::write(&release, "").expect("release");
    let uri = format!("/api/sessions/{session_id}/lsp/typescript/retry");

    let (status, body) = send(&ctx.router, "POST", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let state = body["state"].as_str().expect("state");
    assert!(state == "starting" || state == "ready", "{body:?}");
    assert!(body["reason"].is_null(), "{body:?}");

    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    loop {
        let (status, body) = send(&ctx.router, "POST", &uri, None).await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        if body["state"] == "ready" {
            break;
        }
        assert_eq!(body["state"], "starting", "{body:?}");
        assert!(
            std::time::Instant::now() < deadline,
            "never ready: {body:?}"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let started = std::fs::read_to_string(&log).unwrap_or_default();
    assert_eq!(started.lines().count(), 1, "{started:?}");
}

/// A start someone else began (a hover whose `initialize` is still unanswered)
/// is not waited for: the POST answers `starting` at once.
#[cfg(unix)]
#[tokio::test]
async fn lsp_retry_start_does_not_wait_for_a_start_that_is_under_way() {
    let Some((ctx, _scripts, session_id, release, log)) = fake_typescript_ctx().await else {
        return;
    };
    let hover = format!("/api/sessions/{session_id}/lsp/hover?path=a.ts&line=1&character=0");
    let router = ctx.router.clone();
    let hovering = tokio::spawn(async move { send(&router, "GET", &hover, None).await });
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while std::fs::read_to_string(&log).unwrap_or_default().is_empty() {
        assert!(
            std::time::Instant::now() < deadline,
            "hover never started it"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let uri = format!("/api/sessions/{session_id}/lsp/typescript/retry");
    let (status, body) = tokio::time::timeout(
        Duration::from_secs(5),
        send(&ctx.router, "POST", &uri, None),
    )
    .await
    .expect("the POST sat through the other start");
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "starting", "{body:?}");

    std::fs::write(&release, "").expect("release");
    hovering.abort();
}

/// A fake `tsc --lsp --stdio` over `a.ts` ([`TS_BASE`]). `hover` answers `this` on line 2
/// (0-based) and `class Merged` elsewhere. `definition` answers two locations, except for one
/// location at character 3: plain ones for lines 0 and 1, and for line 2 two location links
/// whose second `targetRange` contains the request position.
#[cfg(unix)]
fn write_fake_tsc_with_definitions(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let script = r#"#!/usr/bin/env python3
import sys, json

root = ""

def read_message():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

def rng(l, s, e):
    return {"start": {"line": l, "character": s}, "end": {"line": l, "character": e}}

def loc(l, s, e):
    return {"uri": root + "/a.ts", "range": rng(l, s, e)}

def link(l, s, e, t0, t1):
    return {"targetUri": root + "/a.ts", "targetRange": {"start": {"line": t0, "character": 0}, "end": {"line": t1, "character": 99}}, "targetSelectionRange": rng(l, s, e)}

while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "initialize":
        root = msg["params"]["rootUri"]
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": {"capabilities": {}}})
    elif method == "textDocument/hover":
        line = msg["params"]["position"]["line"]
        text = "this" if line == 2 else "class Merged"
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": {"contents": {"kind": "markdown", "value": "```typescript\n" + text + "\n```"}}})
    elif method == "textDocument/definition":
        pos = msg["params"]["position"]
        line = pos["line"]
        if pos["character"] == 3:
            result = [loc(0, 16, 17)]
        elif line == 2:
            result = [link(0, 16, 17, 0, 0), link(1, 2, 8, 1, 2)]
        else:
            result = [loc(0, 16, 17), loc(1, 2, 8)]
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": result})
    elif method == "shutdown":
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": None})
    elif method == "exit":
        break
"#;
    std::fs::write(path, script).expect("write fake tsc");
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
}

/// docs/design.md §8 "hover の応答" (Issue #58): the hover carries `targets` (every definition,
/// in `definition`'s order and resolution) only when `definition` returned two or more
/// locations and the hover is not suppressed. `target` is chosen as before: the first location,
/// or for a `this` hover the one whose `targetRange` holds the position (told apart by
/// `resolved_line`). The Go `:=` case (no `targets`, no `target`) needs gopls and is not covered
/// here.
#[cfg(unix)]
#[tokio::test]
async fn lsp_hover_returns_every_definition_target_only_when_there_are_several() {
    if std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_err()
    {
        eprintln!("skipping: python3 not runnable");
        return;
    }
    let scripts = TempDir::new().expect("scripts tempdir");
    let script = scripts.path().join("fake-tsc.py");
    write_fake_tsc_with_definitions(&script);
    let mut lsp = LspConfigToml::default();
    lsp.servers.typescript.command = script.to_string_lossy().into_owned();
    lsp.servers.typescript.args = Vec::new();
    let ctx = build_ctx_with_lsp_config(setup_repo_with_go_and_ts_files(), lsp);
    let session_id = go_session(&ctx).await;

    // `line` is 1-based here, `character` 0-based.
    async fn hover_at(ctx: &Ctx, session_id: i64, line: u32, character: u32) -> Value {
        let url = format!(
            "/api/sessions/{session_id}/lsp/hover?path=a.ts&line={line}&character={character}"
        );
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            let (status, body) = send(&ctx.router, "GET", &url, None).await;
            if status == StatusCode::OK {
                return body;
            }
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
            assert!(
                std::time::Instant::now() < deadline,
                "never ready: {body:?}"
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    // Two locations, not on the first one: `target` is the first, `targets` both, in order.
    let body = hover_at(&ctx, session_id, 2, 16).await;
    assert!(body["suppressed"].is_null(), "{body:?}");
    assert_eq!(body["target"]["resolved_line"], 1, "{body:?}");
    let targets = body["targets"].as_array().expect("targets array");
    assert_eq!(targets.len(), 2, "{body:?}");
    assert_eq!(targets[0]["key"], "func:f", "{body:?}");
    assert_eq!(targets[0]["path"], "a.ts", "{body:?}");
    assert_eq!(targets[0]["resolved_line"], 1, "{body:?}");
    assert_eq!(targets[1]["resolved_line"], 2, "{body:?}");

    // A `this` hover: `target` is the location whose `targetRange` holds the position (the
    // second), still one of the same batch.
    let body = hover_at(&ctx, session_id, 3, 0).await;
    assert!(body["suppressed"].is_null(), "{body:?}");
    assert_eq!(body["this_decl"]["name"], "return", "{body:?}");
    assert_eq!(body["target"]["resolved_line"], 2, "{body:?}");
    assert_eq!(
        body["targets"].as_array().map(Vec::len),
        Some(2),
        "{body:?}"
    );

    // One location: no `targets`.
    let body = hover_at(&ctx, session_id, 2, 3).await;
    assert_eq!(body["target"]["resolved_line"], 1, "{body:?}");
    assert!(body.get("targets").is_none(), "{body:?}");

    // On the first location itself (`definition_site`): suppressed, so no `targets`.
    let body = hover_at(&ctx, session_id, 1, 16).await;
    assert_eq!(body["suppressed"], "definition_site", "{body:?}");
    assert!(body.get("targets").is_none(), "{body:?}");
}

/// A fake language server for `lsp/implementation`, used for both Go and TypeScript. For
/// `textDocument/implementation` at 0-based line 0 it answers four locations in a mixed order
/// (`a.ts` 2:3, `a.go` 7:6, `a.ts` 1:17, `a.go` 3:11, `a.go` 3:6, 1-based lines; the last two share a line); at line 1 it answers a
/// JSON-RPC error (code 0, as gopls does for a plain function).
#[cfg(unix)]
fn write_fake_implementation_server(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let script = r#"#!/usr/bin/env python3
import sys, json

root = ""

def read_message():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

def loc(name, l, s, e):
    return {"uri": root + "/" + name, "range": {"start": {"line": l, "character": s}, "end": {"line": l, "character": e}}}

while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "initialize":
        root = msg["params"]["rootUri"]
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": {"capabilities": {}}})
    elif method == "textDocument/implementation":
        if msg["params"]["position"]["line"] == 0:
            result = [loc("a.ts", 1, 2, 8), loc("a.go", 6, 5, 8), loc("a.ts", 0, 16, 17), loc("a.go", 2, 10, 11), loc("a.go", 2, 5, 8)]
            write_message({"jsonrpc": "2.0", "id": msg["id"], "result": result})
        else:
            write_message({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": 0, "message": "not a dynamic function call"}})
    elif method == "shutdown":
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": None})
    elif method == "exit":
        break
"#;
    std::fs::write(path, script).expect("write fake server");
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
}

/// docs/design.md §10 "実装へのピークとジャンプ" (Issue #714): `lsp/implementation` answers
/// `{ targets }` sorted by path, line, column whatever order the server used; a JSON-RPC error
/// answer is 200 with no targets for Go and stays 422 for every other language.
#[cfg(unix)]
#[tokio::test]
async fn lsp_implementation_sorts_targets_and_turns_a_go_rejection_into_no_targets() {
    if std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_err()
    {
        eprintln!("skipping: python3 not runnable");
        return;
    }
    let scripts = TempDir::new().expect("scripts tempdir");
    let script = scripts.path().join("fake-impl.py");
    write_fake_implementation_server(&script);
    let mut lsp = LspConfigToml::default();
    lsp.servers.typescript.command = script.to_string_lossy().into_owned();
    lsp.servers.typescript.args = Vec::new();
    lsp.servers.go.command = script.to_string_lossy().into_owned();
    lsp.servers.go.args = Vec::new();
    let ctx = build_ctx_with_lsp_config(setup_repo_with_go_and_ts_files(), lsp);
    let session_id = go_session(&ctx).await;

    // `line` is 1-based here, `character` 0-based.
    async fn implementation_at(
        ctx: &Ctx,
        session_id: i64,
        path: &str,
        line: u32,
    ) -> (StatusCode, Value) {
        let url = format!(
            "/api/sessions/{session_id}/lsp/implementation?path={path}&line={line}&character=0"
        );
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            let (status, body) = send(&ctx.router, "GET", &url, None).await;
            if status != StatusCode::SERVICE_UNAVAILABLE {
                return (status, body);
            }
            assert!(
                std::time::Instant::now() < deadline,
                "never ready: {body:?}"
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    for path in ["a.ts", "a.go"] {
        let (status, body) = implementation_at(&ctx, session_id, path, 1).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body:?}");
        let targets = body["targets"].as_array().expect("targets array");
        let places: Vec<(String, u64, u64)> = targets
            .iter()
            .map(|t| {
                (
                    t["path"].as_str().expect("path").to_string(),
                    t["resolved_line"].as_u64().expect("resolved_line"),
                    t["resolved_char"].as_u64().expect("resolved_char"),
                )
            })
            .collect();
        assert_eq!(
            places,
            vec![
                ("a.go".to_string(), 3, 5),
                ("a.go".to_string(), 3, 10),
                ("a.go".to_string(), 7, 5),
                ("a.ts".to_string(), 1, 16),
                ("a.ts".to_string(), 2, 2),
            ],
            "{path}: {body:?}"
        );
    }

    let (status, body) = implementation_at(&ctx, session_id, "a.go", 2).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["targets"], serde_json::json!([]), "{body:?}");

    let (status, body) = implementation_at(&ctx, session_id, "a.ts", 2).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body:?}");
    assert_eq!(body["error"], "not a dynamic function call", "{body:?}");
}

// -- lsp/{lang}/install-plan and lsp/{lang}/install (Issue #130 stage 2,
// docs/design.md §8's "Language Server が無いときの提案") ---------------------
//
// `install`'s own command is NOT configurable (it's always
// `LspLanguage::install_command`, by design — see that route's own doc), so
// unlike `install-plan` (which only ever runs harmless, read-only probes:
// `go version`/`npm --version`/`go env`/`npm prefix -g`), there is no way to
// exercise `POST /api/lsp/{lang}/install`'s real command end to end without
// actually running `go install golang.org/x/tools/gopls@latest`/`npm i -g
// typescript` for real on whatever machine runs this suite — this project's
// own rule against that. So `install` is only ever exercised here up to the
// point BEFORE it would run anything (404/503), and its actual
// spawn/timeout/output-tail decisions are covered instead by
// `routes::lsp_install`'s own unit tests (`run_install_with`, injected).

#[tokio::test]
async fn lsp_install_plan_404s_for_an_unknown_language() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/lsp/zig/install-plan", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn lsp_install_plan_503s_when_lsp_is_disabled() {
    let ctx = build_ctx_with_lsp_disabled(setup_repo());
    let (status, body) = send(&ctx.router, "GET", "/api/lsp/go/install-plan", None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
}

/// End-to-end through the real router — like `setup_route_reports_a_well_shaped_response`,
/// this actually spawns `go version`/`go env` (or `npm --version`/`npm
/// prefix -g`) on whatever machine runs the test, so it only asserts on the
/// response's *shape*, never on whether either tool is actually installed.
#[tokio::test]
async fn lsp_install_plan_reports_a_well_shaped_response_for_go() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/lsp/go/install-plan", None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body["command"], "go install golang.org/x/tools/gopls@latest",
        "{body:?}"
    );
    assert!(
        body["target_dir"].is_string() || body["target_dir"].is_null(),
        "{body:?}"
    );
    if body["tool"].is_object() {
        assert_eq!(body["tool"]["name"], "go", "{body:?}");
        assert!(
            body["tool"]["path"].is_string() || body["tool"]["path"].is_null(),
            "{body:?}"
        );
        assert!(
            body["tool"]["version"].is_string() || body["tool"]["version"].is_null(),
            "{body:?}"
        );
    } else {
        assert!(body["tool"].is_null(), "{body:?}");
    }
}

#[tokio::test]
async fn lsp_install_plan_reports_a_well_shaped_response_for_typescript() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/lsp/typescript/install-plan", None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["command"], "npm i -g typescript", "{body:?}");
    assert!(
        body["target_dir"].is_string() || body["target_dir"].is_null(),
        "{body:?}"
    );
    if body["tool"].is_object() {
        assert_eq!(body["tool"]["name"], "npm", "{body:?}");
    } else {
        assert!(body["tool"].is_null(), "{body:?}");
    }
}

#[tokio::test]
async fn lsp_install_plan_503s_for_a_single_disabled_language_without_affecting_the_other() {
    let ctx = build_ctx_with_typescript_disabled(setup_repo());
    let (ts_status, ts_body) =
        send(&ctx.router, "GET", "/api/lsp/typescript/install-plan", None).await;
    assert_eq!(ts_status, StatusCode::SERVICE_UNAVAILABLE, "{ts_body:?}");

    let (go_status, go_body) = send(&ctx.router, "GET", "/api/lsp/go/install-plan", None).await;
    assert_eq!(go_status, StatusCode::OK, "{go_body:?}");
}

#[tokio::test]
async fn lsp_install_403s_without_the_custom_header() {
    // Issue #130 stage 2 review "s7": checked BEFORE `language_by_id`, so
    // even an unknown language (which would otherwise 404) is refused this
    // way first — an unauthorized caller learns nothing about which
    // languages exist.
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "POST", "/api/lsp/go/install", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body:?}");
}

#[tokio::test]
async fn lsp_update_403s_without_the_custom_header() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "POST", "/api/lsp/go/update", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body:?}");
}

#[tokio::test]
async fn lsp_update_404s_for_unknown_and_non_updatable_languages() {
    let ctx = build_ctx();
    let (status, body) = send_install(&ctx.router, "/api/lsp/zig/update").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    // Kotlin is not installed by serpiff, so it is not updated either.
    let (status, body) = send_install(&ctx.router, "/api/lsp/kotlin/update").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn lsp_update_503s_for_a_disabled_language() {
    let ctx = build_ctx_with_typescript_disabled(setup_repo());
    let (status, body) = send_install(&ctx.router, "/api/lsp/typescript/update").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
}

#[tokio::test]
async fn lsp_updates_starts_empty() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/lsp/updates", None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body,
        json!({ "checked_at": null, "checking": false, "languages": {} })
    );
}

#[tokio::test]
async fn lsp_update_check_setting_defaults_on_and_round_trips() {
    let ctx = build_ctx();
    let (_, body) = send(&ctx.router, "GET", "/api/settings", None).await;
    assert_eq!(body["lsp_update_check"], json!(true));
    let (status, body) = send(
        &ctx.router,
        "PUT",
        "/api/settings",
        Some(json!({ "lsp_update_check": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["lsp_update_check"], json!(false));
    assert_eq!(body["auto_view_generated"], json!(false));
}

#[tokio::test]
async fn lsp_install_404s_for_an_unknown_language() {
    let ctx = build_ctx();
    let (status, body) = send_install(&ctx.router, "/api/lsp/zig/install").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn lsp_install_503s_when_lsp_is_disabled() {
    let ctx = build_ctx_with_lsp_disabled(setup_repo());
    let (status, body) = send_install(&ctx.router, "/api/lsp/go/install").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
}

#[tokio::test]
async fn lsp_install_503s_for_a_single_disabled_language() {
    let ctx = build_ctx_with_typescript_disabled(setup_repo());
    let (status, body) = send_install(&ctx.router, "/api/lsp/typescript/install").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
}

// `GET /api/git-toplevel` (docs/design.md §17 「IPC」): the check run right
// after the directory picker returns.

async fn git_toplevel(router: &Router, path: &std::path::Path) -> (StatusCode, Value) {
    let encoded = percent_encoding::utf8_percent_encode(
        path.to_str().expect("utf8 path"),
        percent_encoding::NON_ALPHANUMERIC,
    );
    let uri = format!("/api/git-toplevel?path={encoded}");
    send(router, "GET", &uri, None).await
}

/// `rev-parse --show-toplevel` resolves symlinks (macOS `/var` ->
/// `/private/var`), so compare canonicalized.
fn assert_toplevel_is(body: &Value, expected: &std::path::Path) {
    let got = std::fs::canonicalize(body["toplevel"].as_str().expect("toplevel string"))
        .expect("canonicalize reported toplevel");
    assert_eq!(got, std::fs::canonicalize(expected).expect("canonicalize"));
}

#[tokio::test]
async fn git_toplevel_of_a_repo_root_is_itself() {
    let ctx = build_ctx();
    let (status, body) = git_toplevel(&ctx.router, ctx.repo_dir.path()).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_toplevel_is(&body, ctx.repo_dir.path());
    assert_eq!(body["is_toplevel"], json!(true));
}

#[tokio::test]
async fn git_toplevel_of_a_subdirectory_points_at_the_root() {
    let ctx = build_ctx();
    let sub = ctx.repo_dir.path().join("sub");
    std::fs::create_dir(&sub).expect("mkdir");
    let (status, body) = git_toplevel(&ctx.router, &sub).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_toplevel_is(&body, ctx.repo_dir.path());
    assert_eq!(body["is_toplevel"], json!(false));
}

#[tokio::test]
async fn git_toplevel_of_a_non_git_directory_is_null() {
    let ctx = build_ctx();
    let plain = TempDir::new().expect("tempdir");
    let (status, body) = git_toplevel(&ctx.router, plain.path()).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body, json!({ "toplevel": null, "is_toplevel": false }));
}

#[tokio::test]
async fn git_toplevel_of_a_missing_path_is_null() {
    let ctx = build_ctx();
    let missing = ctx.repo_dir.path().join("does-not-exist");
    let (status, body) = git_toplevel(&ctx.router, &missing).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body, json!({ "toplevel": null, "is_toplevel": false }));
}

#[tokio::test]
async fn git_toplevel_rejects_a_relative_path() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/git-toplevel?path=some/dir", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
}

#[tokio::test]
async fn git_toplevel_of_a_linked_worktree_is_itself() {
    let ctx = build_ctx();
    let holder = TempDir::new().expect("tempdir");
    let linked = holder.path().join("linked");
    run(
        ctx.repo_dir.path(),
        &[
            "worktree",
            "add",
            "-q",
            linked.to_str().expect("utf8"),
            "feature",
        ],
    );
    // A linked worktree's `.git` is a file, not a directory.
    assert!(linked.join(".git").is_file());
    let (status, body) = git_toplevel(&ctx.router, &linked).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_toplevel_is(&body, &linked);
    assert_eq!(body["is_toplevel"], json!(true));
}

#[tokio::test]
async fn git_toplevel_of_the_dot_git_directory_is_null() {
    let ctx = build_ctx();
    let (status, body) = git_toplevel(&ctx.router, &ctx.repo_dir.path().join(".git")).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body, json!({ "toplevel": null, "is_toplevel": false }));
}

// -- POST /api/repos/{id}/relocate (docs/design.md §1 "clone の付け替え") ----

/// Moves the registered clone away (what `mv` does), returning the new
/// path and the directory keeping it alive.
fn move_clone(ctx: &Ctx) -> (TempDir, std::path::PathBuf) {
    let dest = TempDir::new().expect("dest tempdir");
    let new_path = dest.path().join("moved");
    std::fs::rename(ctx.repo_dir.path(), &new_path).expect("move the clone");
    (dest, new_path)
}

async fn relocate(ctx: &Ctx, repo_id: i64, path: &std::path::Path) -> (StatusCode, Value) {
    send(
        &ctx.router,
        "POST",
        &format!("/api/repos/{repo_id}/relocate"),
        Some(json!({ "path": path.to_str().expect("utf8 path") })),
    )
    .await
}

#[tokio::test]
async fn list_repos_marks_a_missing_clone() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    assert_eq!(repo["clone_missing"], false);
    let (_, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["clone_missing"], false);
    // `~` for a path under the home directory, the path itself otherwise.
    let path = repos[0]["path"].as_str().expect("path");
    let expected = serpiff_core::session::display_path(
        std::path::Path::new(path),
        std::env::home_dir().as_deref(),
    );
    assert_eq!(repos[0]["display_path"], expected.as_str());

    let (_dest, _new_path) = move_clone(&ctx);
    let (_, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["clone_missing"], true);
}

#[tokio::test]
async fn repos_report_the_default_base_of_branch_sessions() {
    let ctx = build_ctx();
    // No `origin/HEAD` in the fixture clone: the fallback.
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    assert_eq!(repo["default_base_ref"], "origin/main");
    assert_eq!(repo["default_base_ref_source"], "fallback");

    run(
        ctx.repo_dir.path(),
        &["update-ref", "refs/remotes/origin/develop", "HEAD"],
    );
    run(
        ctx.repo_dir.path(),
        &["remote", "set-head", "origin", "develop"],
    );
    let (_, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["default_base_ref"], "origin/develop");
    assert_eq!(repos[0]["default_base_ref_source"], "origin_head");

    // A missing clone is not asked: the fallback, whatever it had.
    let (_dest, _new_path) = move_clone(&ctx);
    let (_, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["clone_missing"], true);
    assert_eq!(repos[0]["default_base_ref"], "origin/main");
    assert_eq!(repos[0]["default_base_ref_source"], "fallback");
}

#[tokio::test]
async fn relocate_to_the_moved_clone_updates_the_path_and_repairs_worktrees() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let worktree_path =
        std::path::PathBuf::from(session["worktree_path"].as_str().expect("worktree_path"));

    let (_dest, new_path) = move_clone(&ctx);
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["code"], "clone_missing");

    let (status, body) = relocate(&ctx, repo_id, &new_path).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    // The server stores git's own spelling of the top level (`/private/var`
    // on macOS, a different drive-letter form on Windows): compare
    // canonicalized.
    assert_eq!(
        std::fs::canonicalize(body["path"].as_str().expect("path string")).expect("canonicalize"),
        std::fs::canonicalize(&new_path).expect("canonicalize")
    );
    assert_eq!(body["clone_missing"], false);
    assert_eq!(body["id"], repo_id);

    // `git worktree repair` re-linked the worktree: it is still there, and
    // the session opens again.
    assert!(worktree_path.exists());
    let (status, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["worktree_status"], "ok");
    // The session's own row is untouched.
    assert_eq!(
        info["worktree_path"].as_str(),
        session["worktree_path"].as_str()
    );
}

#[tokio::test]
async fn relocate_is_refused_while_the_clone_is_still_there() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let other = setup_repo();
    let (status, body) = relocate(&ctx, repo_id, other.path()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["code"], "clone_not_missing");
}

#[tokio::test]
async fn relocate_to_another_repository_is_a_mismatch() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let other = setup_repo();
    run(
        other.path(),
        &["remote", "set-url", "origin", "git@github.com:x/y.git"],
    );
    let (_dest, _new_path) = move_clone(&ctx);

    let (status, body) = relocate(&ctx, repo_id, other.path()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["code"], "repo_mismatch");
    // Without the path, which each platform spells its own way.
    assert!(
        body["error"]
            .as_str()
            .is_some_and(|e| e.ends_with("is x/y, not o/r")),
        "{body:?}"
    );
    let (_, repos) = send(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["clone_missing"], true);
}

#[tokio::test]
async fn relocate_follows_a_different_spelling_of_the_same_repository() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let (_dest, new_path) = move_clone(&ctx);
    run(
        &new_path,
        &["remote", "set-url", "origin", "git@github.com:O/R.git"],
    );

    let (status, body) = relocate(&ctx, repo_id, &new_path).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["owner"], "O");
    assert_eq!(body["name"], "R");
}

#[tokio::test]
async fn relocate_to_a_path_registered_as_another_repo_is_conflict_with_existing_repo_id() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let other = setup_repo();
    let other_repo = register_repo(&ctx.router, other.path()).await;
    let (_dest, _new_path) = move_clone(&ctx);

    let (status, body) = relocate(&ctx, repo_id, other.path()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["existing_repo_id"], other_repo["id"]);
}

#[tokio::test]
async fn relocate_unknown_repo_is_not_found() {
    let ctx = build_ctx();
    let (status, body) = relocate(&ctx, 999, ctx.repo_dir.path()).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn relocate_to_a_non_git_path_answers_like_registration() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let (_dest, _new_path) = move_clone(&ctx);
    let plain = TempDir::new().expect("plain dir");

    let (status, body) = relocate(&ctx, repo_id, plain.path()).await;
    let (reg_status, reg_body) = send(
        &ctx.router,
        "POST",
        "/api/repos",
        Some(json!({ "path": plain.path().to_str().expect("utf8 path") })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert_eq!(status, reg_status);
    assert_eq!(body, reg_body);
    assert!(
        body["error"]
            .as_str()
            .is_some_and(|e| e.starts_with("not a git repository"))
    );
}

#[tokio::test]
async fn relocate_to_a_fresh_clone_removes_the_stale_managed_worktree_and_recreates_it() {
    let ctx = build_ctx();
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    let worktree_path =
        std::path::PathBuf::from(session["worktree_path"].as_str().expect("worktree_path"));
    std::fs::write(worktree_path.join("scratch.txt"), "x").expect("write");

    // A brand-new clone of the same repository; the old one is gone.
    let fresh_dir = TempDir::new().expect("fresh tempdir");
    let fresh = fresh_dir.path().join("fresh");
    run(
        fresh_dir.path(),
        &[
            "clone",
            "-q",
            ctx.repo_dir.path().to_str().expect("utf8 path"),
            "fresh",
        ],
    );
    run(&fresh, &["branch", "feature", "origin/feature"]);
    run(
        &fresh,
        &["remote", "set-url", "origin", "git@github.com:o/r.git"],
    );
    let (_gone, _moved) = move_clone(&ctx);

    let (status, body) = relocate(&ctx, repo_id, &fresh).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    // The worktree the new clone doesn't know is removed, and put back from
    // the new clone behind the response: the scratch file is gone with the
    // old directory.
    let mut recreated = false;
    for _ in 0..200 {
        if worktree_path.join("a.txt").exists() {
            recreated = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(recreated, "the worktree is recreated");
    assert!(!worktree_path.join("scratch.txt").exists());
    // The row keeps the worktree path.
    let record = ctx
        .service
        .store()
        .get_session(serpiff_core::store::SessionId(session_id))
        .expect("get")
        .expect("row");
    assert_eq!(record.worktree_path, worktree_path);

    let mut ok = false;
    for _ in 0..200 {
        let (_, info) = send(
            &ctx.router,
            "GET",
            &format!("/api/sessions/{session_id}"),
            None,
        )
        .await;
        if info["worktree_status"] == "ok" {
            ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(ok, "worktree_status becomes ok");
}

// `GET /api/features` (docs/design.md §109): what the server's machine can do.

#[tokio::test]
async fn features_says_whether_the_machine_can_keep_awake() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/features", None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body, json!({ "keep_awake": !cfg!(windows) }));
}

// `GET /api/emojis` (docs/design.md §19 「絵文字ショートコード」): the
// completion dictionary, the same `emojis` crate list comrak renders from.

#[tokio::test]
async fn emojis_lists_every_emoji_that_has_a_shortcode() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/emojis", None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let list = body["emojis"].as_array().expect("emojis array");
    let expected = emojis::iter()
        .filter(|e| e.shortcodes().next().is_some())
        .count();
    assert_eq!(list.len(), expected);
    assert!(list.len() > 1500, "{}", list.len());
    let got: Vec<&str> = list.iter().map(|e| e["emoji"].as_str().unwrap()).collect();
    let want: Vec<&str> = emojis::iter()
        .filter(|e| e.shortcodes().next().is_some())
        .map(|e| e.as_str())
        .collect();
    assert_eq!(got, want);
    assert!(
        list.iter()
            .all(|e| !e["shortcodes"].as_array().expect("shortcodes").is_empty())
    );
    let tada = list
        .iter()
        .find(|e| e["emoji"] == json!("🎉"))
        .expect("the party popper");
    assert!(
        tada["shortcodes"]
            .as_array()
            .expect("shortcodes")
            .contains(&json!("tada"))
    );
    // Custom (image) emoji GitHub has are not in the dictionary.
    assert!(list.iter().all(|e| {
        !e["shortcodes"]
            .as_array()
            .unwrap()
            .contains(&json!("octocat"))
    }));
}

// Display and completion must not disagree (docs/design.md §19): every
// shortcode the dictionary offers renders to the same emoji through the
// Markdown renderer. This holds only while comrak's `emojis` and the
// workspace's are the same version; if they drift, this fails (instead of
// the Cargo.lock comment being the only guard).
#[tokio::test]
async fn every_served_shortcode_renders_to_the_same_emoji() {
    let ctx = build_ctx();
    let (status, body) = send(&ctx.router, "GET", "/api/emojis", None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let mut wrong = Vec::new();
    let mut checked = 0;
    for entry in body["emojis"].as_array().expect("emojis array") {
        let emoji = entry["emoji"].as_str().expect("emoji");
        for shortcode in entry["shortcodes"].as_array().expect("shortcodes") {
            let shortcode = shortcode.as_str().expect("shortcode");
            let rendered = serpiff_core::markdown::render(&format!(":{shortcode}:"));
            let html = match rendered.segments.as_slice() {
                [serpiff_core::markdown::Segment::Html { html }] => html.trim().to_string(),
                other => format!("{other:?}"),
            };
            checked += 1;
            // `<p data-sourcepos="…">😄</p>`: only the paragraph's text matters.
            if !(html.starts_with("<p") && html.ends_with(&format!(">{emoji}</p>"))) {
                wrong.push(format!(":{shortcode}: -> {html}"));
            }
        }
    }
    assert!(checked > 1500, "{checked}");
    assert!(
        wrong.is_empty(),
        "{} mismatches: {:?}",
        wrong.len(),
        &wrong[..wrong.len().min(10)]
    );
}

/// The plan and license API went away with the paid plan (docs/design.md §22 「無償化」): the
/// routes are gone, so these are the catch-all 404.
#[tokio::test]
async fn the_plan_and_license_api_is_gone() {
    let ctx = build_ctx();
    let router = ctx.router.clone();
    for (method, uri) in [
        ("GET", "/api/plan"),
        ("DELETE", "/api/plan/nag"),
        ("GET", "/api/license"),
        ("POST", "/api/license"),
        ("DELETE", "/api/license"),
    ] {
        let response = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{method} {uri}");
    }
}
