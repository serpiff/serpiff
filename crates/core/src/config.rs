//! XDG-based directory layout and `config.toml` loading.
//!
//! serpiff follows the XDG base directory spec on Linux and macOS:
//! `config.toml` lives under `$XDG_CONFIG_HOME/serpiff`, the SQLite
//! database and managed worktrees under `$XDG_DATA_HOME/serpiff`, and logs
//! under `$XDG_STATE_HOME/serpiff`. This is a deliberate departure from
//! the platform-native macOS convention (`~/Library/Application
//! Support/...`) so that the same paths are used on both of the user's
//! machines.
//!
//! `XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`XDG_STATE_HOME` are honored on
//! Windows too, when set — but their *fallbacks* (unset case) follow
//! Windows convention instead of inventing a fake `$HOME/.config` there:
//! config under `%APPDATA%\serpiff`, data under `%LOCALAPPDATA%\serpiff`,
//! state under `%LOCALAPPDATA%\serpiff\state` (keeping the three dirs
//! distinct, the way `SERPIFF_HOME` below does). See [`Platform`] and
//! [`dirs_from_env`].
//!
//! Setting `SERPIFF_HOME` overrides all three to live under one directory,
//! for tests and throwaway dev instances, identically on every platform.

use std::env;
use std::ffi::OsString;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

/// Default TCP port the server listens on.
const DEFAULT_PORT: u16 = 3939;

/// Default interval, in seconds, between push-follow polls.
const DEFAULT_POLL_INTERVAL_SECS: u64 = 60;

/// Default cap on the number of lines (either side) a file diff is computed
/// for before it is reported as [`crate::diff::FileDiff::too_large`].
const DEFAULT_MAX_DIFF_LINES: usize = 20_000;

/// Default cap, in bytes, on the combined size of a file's base and head
/// content before it is reported as [`crate::diff::FileDiff::too_large`].
const DEFAULT_MAX_DIFF_BYTES: u64 = 5 * 1024 * 1024;

/// Default cap, in bytes, on ONE side (base or head) of an image file's
/// content before it is reported as
/// [`crate::image::ImageInfo::too_large`]/served as `413` by the blob route
/// — separate from `max_diff_bytes` (docs/design.md §2 "画像", Issue #108
/// b3): a raster image never runs the text caps at all (see
/// `crate::session::SessionService::list_files`/`file_diff`), and this is
/// meant to bound how large an image the web UI actually has to decode and
/// paint, not diff-computation cost the way `max_diff_bytes` is.
const DEFAULT_MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

/// Default `lsp.enabled`: LSP support is on by default (a missing language
/// server binary just moves that session/language's
/// [`crate::lsp::LspManager`] entry to `LspState::Failed` — this flag is
/// for opting out entirely, not for machines without any language server
/// installed).
const DEFAULT_LSP_ENABLED: bool = true;

/// Default `lsp.servers.go.command`: looked up on `PATH`.
const DEFAULT_GO_LSP_COMMAND: &str = "gopls";

/// Default `lsp.servers.typescript.command`: TypeScript 7's native
/// `tsc --lsp --stdio` (docs/design.md §8, 2026-09-26 decision) — looked up
/// on `PATH`, resolved past a Windows npm shim by
/// `serpiff_lsp::resolve::resolve_command` if needed.
const DEFAULT_TYPESCRIPT_LSP_COMMAND: &str = "tsc";

/// Default `lsp.servers.typescript.args`.
const DEFAULT_TYPESCRIPT_LSP_ARGS: &[&str] = &["--lsp", "--stdio"];

/// Default `lsp.servers.rust.command`: rust-analyzer, run through the
/// rustup proxy so the worktree's own `rust-toolchain.toml` picks the
/// matching toolchain's rust-analyzer (docs/design.md §8, Issue #164).
const DEFAULT_RUST_LSP_COMMAND: &str = "rust-analyzer";

/// Default `lsp.servers.rust.max_servers`: 1, unlike every other
/// language's [`DEFAULT_LSP_MAX_SERVERS`] — one rust-analyzer process is
/// already 1.6–3GB RSS (docs/design.md §8's measurements), so a second one
/// resident at once is a cost worth requiring an explicit opt-in for.
const DEFAULT_RUST_LSP_MAX_SERVERS: usize = 1;

/// Default `lsp.servers.kotlin.command`: kotlin-lsp, run with `--stdio`
/// (docs/design.md §8 "Kotlin", Issue #245) — looked up on `PATH`.
const DEFAULT_KOTLIN_LSP_COMMAND: &str = "kotlin-lsp";

/// Default `lsp.servers.kotlin.args`.
const DEFAULT_KOTLIN_LSP_ARGS: &[&str] = &["--stdio"];

/// Default `lsp.servers.kotlin.max_servers`: 1, same reasoning as
/// [`DEFAULT_RUST_LSP_MAX_SERVERS`] — kotlin-lsp is 1.9–2.9GB RSS while
/// importing (docs/design.md §8's measurements).
const DEFAULT_KOTLIN_LSP_MAX_SERVERS: usize = 1;

/// Default `lsp.servers.swift.command`: sourcekit-lsp from the Swift
/// toolchain (on macOS, `/usr/bin/sourcekit-lsp` is the xcrun shim) —
/// docs/design.md §8 "Swift", Issue #246. Its `--scratch-path` is added at
/// launch (`crate::lsp::LspManager`), not here.
const DEFAULT_SWIFT_LSP_COMMAND: &str = "sourcekit-lsp";

/// Default `lsp.servers.swift.max_servers`: 1, like Rust's — the
/// SourceKitService process behind one sourcekit-lsp is 1.2GB+ once it has
/// indexed (docs/design.md §8 "Swift").
const DEFAULT_SWIFT_LSP_MAX_SERVERS: usize = 1;

/// Default `lsp.servers.java.command`: jdtls (Eclipse JDT Language Server;
/// docs/design.md §8 "Java", Issue #269) — looked up on `PATH`. Its
/// `--jvm-arg=…` and `-data <dir>` are added at launch
/// (`crate::lsp::LspManager`), not here.
const DEFAULT_JAVA_LSP_COMMAND: &str = "jdtls";

/// Default `lsp.servers.java.max_servers`: 1, like Rust's — jdtls is
/// 1.3–1.5GB RSS while importing a project (docs/design.md §8 "Java").
const DEFAULT_JAVA_LSP_MAX_SERVERS: usize = 1;

/// Default `lsp.servers.csharp.command`: `roslyn-language-server`, the
/// dotnet tool (docs/design.md §8 "C#", Issue #335) — looked up on `PATH`
/// and `~/.dotnet/tools`.
const DEFAULT_CSHARP_LSP_COMMAND: &str = "roslyn-language-server";

/// Default `lsp.servers.csharp.args`: `--stdio` (it has no `--version` /
/// `--help`, and exits with an error without one of `--stdio` / `--pipe`).
const DEFAULT_CSHARP_LSP_ARGS: &[&str] = &["--stdio"];

/// Default `lsp.servers.csharp.max_servers`: 1, like Java's — Roslyn is
/// 1.2–1.5GB RSS while loading projects (docs/design.md §8 "C#").
const DEFAULT_CSHARP_LSP_MAX_SERVERS: usize = 1;

/// Default `lsp.servers.python.command`: `ty` (Astral's type checker and
/// language server; docs/design.md §8 "Python", Issue #333) — looked up on
/// `PATH` and uv's tool bin directory.
const DEFAULT_PYTHON_LSP_COMMAND: &str = "ty";

/// Default `lsp.servers.python.args`: `server` (`ty server` speaks LSP on stdio).
const DEFAULT_PYTHON_LSP_ARGS: &[&str] = &["server"];

/// Default `lsp.servers.python.max_servers`: 2 — ty is 430–530MB RSS on
/// django (docs/design.md §8 "Python").
const DEFAULT_PYTHON_LSP_MAX_SERVERS: usize = 2;

/// Default `lsp.servers.cpp.command`: clangd (docs/design.md §8 "C++", Issue
/// #334) — looked up on `PATH`. Its `--background-index`,
/// `--compile-commands-dir=…` and `--log=error` are added at launch
/// (`crate::lsp::LspManager`), not here.
const DEFAULT_CPP_LSP_COMMAND: &str = "clangd";

/// Default `lsp.servers.cpp.max_servers`: 1, like Rust's — clangd's peak RSS
/// while indexing protobuf was 2.4GB (docs/design.md §8 "C++").
const DEFAULT_CPP_LSP_MAX_SERVERS: usize = 1;

/// Default `lsp.servers.perl.command`: perl-lsp (docs/design.md §8 "Perl", Issue
/// #423) — looked up on `PATH`, no arguments (it speaks LSP on stdio).
const DEFAULT_PERL_LSP_COMMAND: &str = "perl-lsp";

/// Default `lsp.servers.perl.max_servers`: 2 — perl-lsp is 230MB RSS on Moose
/// (docs/design.md §8 "Perl").
const DEFAULT_PERL_LSP_MAX_SERVERS: usize = 2;

/// Default `github_viewed_sync`: on by default — see
/// docs/design.md §16 "GitHub 連携".
const DEFAULT_GITHUB_VIEWED_SYNC: bool = true;

/// Default `max_commit_worktrees`: 1 — one commit worktree's disk (a whole
/// working tree, GBs for a large repository) is the most that is spent by
/// default, however many sessions there are (docs/design.md §28 "LSP").
const DEFAULT_MAX_COMMIT_WORKTREES: usize = 1;

/// Default `max_managed_worktrees`: 3 — how many head worktrees one
/// repository keeps for its managed sessions (docs/design.md §42).
const DEFAULT_MAX_MANAGED_WORKTREES: usize = 3;

/// Default `lsp.servers.<language>.max_servers`: how many processes of a
/// given language's server [`crate::lsp::LspManager`] keeps running at
/// once (across every session using it) before evicting the
/// least-recently-used one — see docs/design.md §8.
const DEFAULT_LSP_MAX_SERVERS: usize = 2;

/// Default `suggestions.command`: the `claude` CLI, looked up on `PATH`
/// (docs/design.md §24 "呼び方").
const DEFAULT_SUGGESTIONS_COMMAND: &str = "claude";

/// Default `suggestions.timeout_secs`: Opus took 26 seconds for a 520-line
/// diff (docs/design.md §24 "実測"); ten minutes leaves room for a far
/// larger one without letting a hung `claude` hold the session's one run
/// slot forever.
const DEFAULT_SUGGESTIONS_TIMEOUT_SECS: u64 = 600;

/// Default `suggestions.max_input_bytes`: 400 KB of diff text is roughly
/// 100k tokens, well inside the model's context with the fixed prompt.
const DEFAULT_SUGGESTIONS_MAX_INPUT_BYTES: usize = 400 * 1024;

/// Default `suggestions.max_comments`: how many comments one run may
/// produce before the rest are dropped (docs/design.md §24 "出力の照合").
const DEFAULT_SUGGESTIONS_MAX_COMMENTS: usize = 50;

/// Default `suggestions.max_body_chars`: the longest comment body kept, in
/// characters (the summary gets twice this, see
/// [`crate::suggestions::output`]).
const DEFAULT_SUGGESTIONS_MAX_BODY_CHARS: usize = 4_000;

/// Where to obtain a GitHub API token from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenSource {
    /// Run `gh auth token` each time a token is needed. serpiff never
    /// stores the token itself.
    #[default]
    Gh,
    /// Read the `GITHUB_TOKEN` environment variable.
    Env,
}

/// Runtime configuration, loaded from `config.toml` with defaults filled in
/// for anything the file omits.
///
/// Not `Serialize`/`Deserialize` (unlike before `[lsp.servers.*]` was
/// added): nothing in this codebase (de)serializes a whole [`Config`]
/// directly — it's always built field-by-field, via [`load_from`] parsing
/// `config.toml` into the raw [`ConfigFile`] shape first — and
/// [`LspConfigToml`]/[`LspServersConfig`]/[`LspServerConfig`] have no
/// meaningful blanket `Default` to hang a derived `Deserialize` off of (see
/// their own docs), so there is nothing left worth deriving these for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    /// TCP port for `serpiffd serve`. Default 3939.
    pub port: u16,
    /// Seconds between push-follow polls. Default 60.
    pub poll_interval_secs: u64,
    /// Default root directory for managed worktrees, overridable per
    /// repository. Default `$XDG_DATA_HOME/serpiff/worktrees`.
    pub worktree_root: PathBuf,
    /// Root directory of the Develop mode's worktrees
    /// (`<root>/<repository name>/<name>`, docs/design.md §59). Default
    /// `~/serpiff/workspaces`: a place the user opens from an editor or
    /// Finder, not the hidden data directory.
    pub develop_worktree_root: PathBuf,
    /// How to obtain a GitHub API token. Default [`TokenSource::Gh`].
    pub github_token: TokenSource,
    /// Cap on the number of lines (either side) a file diff is computed for.
    /// Above this, the diff is reported as `too_large` instead of being run
    /// through `similar`. Default 20000.
    pub max_diff_lines: usize,
    /// Cap, in bytes, on the combined size of a file's base and head content
    /// (`base_len + head_len`). Above this, the diff is reported as
    /// `too_large`. Default 5 MiB.
    pub max_diff_bytes: u64,
    /// Cap, in bytes, on ONE side (base or head) of an image file's content.
    /// Above this, [`crate::image::ImageInfo::too_large`] is set (and the
    /// blob route answers `413`) instead of serving/diffing the image.
    /// Default 10 MiB. See [`DEFAULT_MAX_IMAGE_BYTES`] for why this is a
    /// separate knob from `max_diff_bytes`.
    pub max_image_bytes: u64,
    /// Root directory for serpiff's own Git LFS object cache
    /// (docs/design.md §2 "画像" LFS section): objects a `pull_request`
    /// session downloaded from GitHub's LFS batch API, keyed flatly by oid
    /// (`crate::lfs::cache_object_path`) — a later request (this session or
    /// another one over the same object) hits this before ever asking
    /// GitHub again. Default `$XDG_DATA_HOME/serpiff/lfs/objects`, same
    /// convention as `worktree_root` (a `<data dir>/<purpose>` subdirectory,
    /// materialized here at load time rather than derived lazily) — data,
    /// not config, since it's serpiff-managed content, not a user setting;
    /// it's still overridable in `config.toml` for the same reason
    /// `worktree_root` is (a user who wants it on a different disk).
    pub lfs_cache_dir: PathBuf,
    /// `gopls` integration settings (`[lsp]` in `config.toml`). See
    /// [`LspConfigToml`].
    pub lsp: LspConfigToml,
    /// Root directory Rust's language server shares a `CARGO_TARGET_DIR`
    /// under, one subdirectory per repository (`crate::lsp::LspManager::get`
    /// joins this with the repo's own [`crate::store::RepoId`]) —
    /// docs/design.md §8 "起動の設定", Issue #164. Default
    /// `$XDG_DATA_HOME/serpiff/cargo-target`, the same convention as
    /// [`Config::worktree_root`] (a `<data dir>/<purpose>` subdirectory) —
    /// shared by every session of the same repository, managed or
    /// external, so a worktree never grows its own multi-hundred-MB
    /// `target/` directory just from being opened in serpiff.
    pub cargo_target_root: PathBuf,
    /// Root directory kotlin-lsp's own `--system-path` cache lives under,
    /// one subdirectory per [`crate::store::SessionId`] (docs/design.md §8
    /// "Kotlin" → "起動の設定", Issue #245): `<kotlin_lsp_root>/<session_id>`
    /// — unlike [`Config::cargo_target_root`] (shared per REPOSITORY),
    /// kotlin-lsp's cache doesn't get any faster shared across worktrees
    /// (measured: 11s → 14s, docs/design.md §8), so each session gets its
    /// own and it's removed on session deletion
    /// ([`crate::lsp::LspManager::stop`]) rather than kept around
    /// indefinitely like `cargo_target_root` is. Default
    /// `$XDG_DATA_HOME/serpiff/kotlin-lsp`, same `<data dir>/<purpose>`
    /// convention as `cargo_target_root`/`storybook_root` — not overridable
    /// in `config.toml` either, for the same "serpiff-managed cache
    /// content" reason `storybook_root` isn't.
    pub kotlin_lsp_root: PathBuf,
    /// Root directory Swift's language server keeps its per-session SwiftPM
    /// scratch directory (`--scratch-path`) under, one subdirectory per
    /// session (docs/design.md §8 "Swift" → "起動の設定", Issue #246).
    /// Default `$XDG_DATA_HOME/serpiff/swiftpm-scratch` (Windows:
    /// `%LOCALAPPDATA%\serpiff\swiftpm-scratch`), the same `<data
    /// dir>/<purpose>` convention as [`Config::cargo_target_root`] — keeps
    /// SwiftPM's `.build/` out of the worktree (an external worktree is
    /// never written to, §1). Not shared per repository the way the cargo
    /// target is: two worktrees sharing one scratch path confuse
    /// sourcekit-lsp's `definition` (measured). Removed when the session is
    /// deleted.
    pub swiftpm_scratch_root: PathBuf,
    /// Root directory jdtls's own `-data` workspace directory lives under,
    /// one subdirectory per session (docs/design.md §8 "Java" → "起動の
    /// 設定", Issue #269): `<jdtls_data_root>/<session_id>`. Same
    /// per-session, removed-on-session-deletion treatment as
    /// [`Config::kotlin_lsp_root`]. Default `$XDG_DATA_HOME/serpiff/jdtls`
    /// (Windows: `%LOCALAPPDATA%\serpiff\jdtls`); not overridable in
    /// `config.toml`.
    pub jdtls_data_root: PathBuf,
    /// Root directory Roslyn's MSBuild output (`ArtifactsPath`) lives under,
    /// one subdirectory per session (docs/design.md §8 "C#" → "起動の設定",
    /// Issue #335): `<roslyn_artifacts_root>/<session_id>`. Keeps `obj/` and
    /// `bin/` out of the worktree; same per-session, removed-on-session-
    /// deletion treatment as [`Config::jdtls_data_root`]. Default
    /// `$XDG_DATA_HOME/serpiff/csharp` (Windows:
    /// `%LOCALAPPDATA%\serpiff\csharp`); not overridable in `config.toml`.
    pub roslyn_artifacts_root: PathBuf,
    /// Root directory clangd's `--compile-commands-dir` lives under, one
    /// subdirectory per session (docs/design.md §8 "C++" → "起動の設定",
    /// Issue #334): `<clangd_data_root>/<session_id>` holds the copy of the
    /// worktree's `compile_commands.json` and clangd's own index
    /// (`.cache/clangd/index`), so nothing is written into the worktree.
    /// Same per-session, removed-on-session-deletion treatment as
    /// [`Config::roslyn_artifacts_root`]. Default `$XDG_DATA_HOME/serpiff/cpp`
    /// (Windows: `%LOCALAPPDATA%\serpiff\cpp`); not overridable in
    /// `config.toml`.
    pub clangd_data_root: PathBuf,
    /// Root directory a Swift session's Xcode-project build lives under, one
    /// subdirectory per session (docs/design.md §8 "Swift" → "Xcode のプロジェクト",
    /// Issue #276): `<xcode_data_root>/<session_id>` holds `xcodebuild`'s
    /// DerivedData (`dd/`, with the session's own remote packages), its
    /// `build.log` and the `compile_commands.json` made from that log, so
    /// nothing is written into the worktree. Same per-session,
    /// removed-on-session-deletion treatment as [`Config::clangd_data_root`].
    /// Default `$XDG_DATA_HOME/serpiff/xcode` (Windows:
    /// `%LOCALAPPDATA%\serpiff\xcode`; unused there); not overridable in
    /// `config.toml`.
    pub xcode_data_root: PathBuf,
    /// Directory the language servers' leftover-process ledgers are written
    /// to (docs/design.md §8 "止めるときの子プロセス", Issue #622): one small
    /// file per running serpiff, deleted when its language servers have all
    /// been stopped, and used by the next start to kill what a serpiff that
    /// was cut short left behind. Default `$XDG_DATA_HOME/serpiff/lsp-orphans`
    /// (Windows: `%LOCALAPPDATA%\serpiff\lsp-orphans`; unused there); not
    /// overridable in `config.toml`.
    pub lsp_orphans_root: PathBuf,
    /// Directory the setup script's logs are written to (docs/design.md §39
    /// "状態とログ", Issue #416): `<setup_logs_root>/<session id>.log`, the
    /// output of the last run of the repository's setup script in that
    /// session's worktree. Removed with the session. Default
    /// `$XDG_DATA_HOME/serpiff/setup-logs` (Windows:
    /// `%LOCALAPPDATA%\serpiff\setup-logs`); not overridable in `config.toml`.
    pub setup_logs_root: PathBuf,
    /// Root directory for cached Storybook builds (docs/design.md §21
    /// "Storybook", Issue #161): `<storybook_root>/<repo id>/<commit sha>/
    /// <project hash>/out` holds one commit's static `storybook build`
    /// output, and `<storybook_root>/tmp/` holds the short-lived detached
    /// worktrees a build checks the commit out into (removed again once the
    /// build finishes, either way — see `crate::storybook::run_build`).
    /// Default `$XDG_DATA_HOME/serpiff/storybook`, same
    /// `<data dir>/<purpose>` convention as [`Config::cargo_target_root`] —
    /// not overridable in `config.toml` either, for the same reason: this
    /// is serpiff-managed cache content, not something a reader would ever
    /// want to relocate for reasons other than "a different disk" (and
    /// nothing here has asked for that yet).
    pub storybook_root: PathBuf,
    /// Where the bots' own images are (docs/design.md §88): `<bot_avatars_root>/<bot id>.png`.
    /// Default `$XDG_DATA_HOME/serpiff/bot-avatars`, the same `<data dir>/<purpose>` convention
    /// as [`Config::storybook_root`]; not overridable in `config.toml`.
    pub bot_avatars_root: PathBuf,
    /// Whether to sync a `pull_request` session's Viewed state with
    /// GitHub's `viewerViewedState` on Files changed — importing GitHub's
    /// current Viewed marks once at session creation, then keeping GitHub's
    /// in sync with serpiff's own (local is authoritative from then on).
    /// Default `true`. See docs/design.md §16 "GitHub 連携".
    pub github_viewed_sync: bool,
    /// How many commit worktrees (the detached worktrees the Commits view's
    /// `lsp/*` / `source` requests read, docs/design.md §28 "LSP") may exist
    /// at once across ALL sessions. Default 1; a configured 0 is read as 1
    /// (like [`LspServerConfig::max_servers`]). Top-level in `config.toml`.
    pub max_commit_worktrees: usize,
    /// How many head worktrees ONE repository keeps for its managed sessions
    /// (docs/design.md §42); `repo_settings.max_managed_worktrees` overrides
    /// it per repository. Default 3; a configured 0 is read as 1. Top-level
    /// in `config.toml`.
    pub max_managed_worktrees: usize,
    /// `[suggestions]`: how the local `claude` CLI is launched for Suggestions
    /// (docs/design.md §24). See [`SuggestionsConfig`].
    pub suggestions: SuggestionsConfig,
}

/// `[suggestions]` in `config.toml` (Issue #347, docs/design.md §24 "呼び方"):
/// the knobs of [`crate::suggestions`]. Every field has a built-in default,
/// so the table (and any key of it) may be omitted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SuggestionsConfig {
    /// The executable to run instead of `claude` — tests point it at a fake
    /// script; a user can point it at a wrapper or an absolute path.
    /// Default `claude`.
    pub command: String,
    /// Seconds before a run is given up on (the process is killed and the
    /// run fails). Default 600.
    pub timeout_secs: u64,
    /// Cap, in bytes, on what is written to `claude`'s stdin: the title/body
    /// and the diff. Files are sent whole or not at all, in order, until the
    /// next one would not fit (docs/design.md §24 "入力"). Default 400 KB.
    pub max_input_bytes: usize,
    /// Cap on the comments one run keeps; the rest are dropped and counted
    /// (docs/design.md §24 "出力の照合"). Also told to the model. Default 50.
    pub max_comments: usize,
    /// Cap, in characters, on one comment's body; a longer one is dropped
    /// and counted. Default 4000.
    pub max_body_chars: usize,
}

impl Default for SuggestionsConfig {
    fn default() -> Self {
        SuggestionsConfig {
            command: DEFAULT_SUGGESTIONS_COMMAND.to_string(),
            timeout_secs: DEFAULT_SUGGESTIONS_TIMEOUT_SECS,
            max_input_bytes: DEFAULT_SUGGESTIONS_MAX_INPUT_BYTES,
            max_comments: DEFAULT_SUGGESTIONS_MAX_COMMENTS,
            max_body_chars: DEFAULT_SUGGESTIONS_MAX_BODY_CHARS,
        }
    }
}

/// The on-disk shape of `[suggestions]` — every key optional, merged onto
/// [`SuggestionsConfig::default`] by [`SuggestionsConfigFile::merged`].
#[derive(Debug, Default, Deserialize)]
struct SuggestionsConfigFile {
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    timeout_secs: Option<u64>,
    #[serde(default)]
    max_input_bytes: Option<usize>,
    #[serde(default)]
    max_comments: Option<usize>,
    #[serde(default)]
    max_body_chars: Option<usize>,
}

impl SuggestionsConfigFile {
    fn merged(self) -> SuggestionsConfig {
        let d = SuggestionsConfig::default();
        SuggestionsConfig {
            // An empty `command` would fail every run with a confusing
            // "No such file" — fall back to the default instead.
            command: self
                .command
                .filter(|c| !c.trim().is_empty())
                .unwrap_or(d.command),
            timeout_secs: self.timeout_secs.unwrap_or(d.timeout_secs),
            max_input_bytes: self.max_input_bytes.unwrap_or(d.max_input_bytes),
            max_comments: self.max_comments.unwrap_or(d.max_comments),
            max_body_chars: self.max_body_chars.unwrap_or(d.max_body_chars),
        }
    }
}

/// `[lsp]` in `config.toml`: settings for `crate::lsp::LspManager`.
///
/// Built by [`load_from`] from [`LspConfigFile`], not deserialized
/// directly — a per-language table needs each *language's own* built-in
/// defaults for whatever it omits (go's default `command` is `"gopls"`,
/// typescript's is `"tsc"` with `["--lsp", "--stdio"]`), which a single
/// blanket `#[serde(default)]` can't express (see [`LspConfigFile`]'s own
/// doc for why that split exists).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LspConfigToml {
    /// Whether LSP integration is on at all — the global switch. Default
    /// `true`. `false` means every `lsp`/`source` API route answers 503
    /// without ever starting any language server, for any session or
    /// language — a deliberate opt-out, distinct from a particular
    /// language's server simply not being installed (which instead moves
    /// that session/language's entry to `LspState::Failed`, still
    /// `enabled`) or a single language being disabled on its own via
    /// [`LspServerConfig::enabled`].
    pub enabled: bool,
    /// Per-language server settings — `[lsp.servers.go]`/
    /// `[lsp.servers.typescript]`. See [`LspServersConfig`].
    pub servers: LspServersConfig,
}

impl Default for LspConfigToml {
    fn default() -> Self {
        LspConfigToml {
            enabled: DEFAULT_LSP_ENABLED,
            servers: LspServersConfig::default(),
        }
    }
}

/// `[lsp.servers]` in `config.toml`: one [`LspServerConfig`] per language
/// in serpiff's LSP language table (docs/design.md §8) — go, typescript,
/// rust, kotlin, swift, java, csharp, python, cpp and perl; another language would add a field here (and to
/// [`crate::lsp::LspLanguage::ALL`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LspServersConfig {
    pub go: LspServerConfig,
    pub typescript: LspServerConfig,
    pub rust: LspServerConfig,
    pub kotlin: LspServerConfig,
    pub swift: LspServerConfig,
    pub java: LspServerConfig,
    pub csharp: LspServerConfig,
    pub python: LspServerConfig,
    pub cpp: LspServerConfig,
    pub perl: LspServerConfig,
}

impl Default for LspServersConfig {
    fn default() -> Self {
        LspServersConfig {
            go: LspServerConfig {
                command: DEFAULT_GO_LSP_COMMAND.to_string(),
                args: Vec::new(),
                enabled: true,
                max_servers: DEFAULT_LSP_MAX_SERVERS,
            },
            typescript: LspServerConfig {
                command: DEFAULT_TYPESCRIPT_LSP_COMMAND.to_string(),
                args: DEFAULT_TYPESCRIPT_LSP_ARGS
                    .iter()
                    .map(|s| s.to_string())
                    .collect(),
                enabled: true,
                max_servers: DEFAULT_LSP_MAX_SERVERS,
            },
            rust: LspServerConfig {
                command: DEFAULT_RUST_LSP_COMMAND.to_string(),
                args: Vec::new(),
                enabled: true,
                max_servers: DEFAULT_RUST_LSP_MAX_SERVERS,
            },
            kotlin: LspServerConfig {
                command: DEFAULT_KOTLIN_LSP_COMMAND.to_string(),
                args: DEFAULT_KOTLIN_LSP_ARGS
                    .iter()
                    .map(|s| s.to_string())
                    .collect(),
                enabled: true,
                max_servers: DEFAULT_KOTLIN_LSP_MAX_SERVERS,
            },
            swift: LspServerConfig {
                command: DEFAULT_SWIFT_LSP_COMMAND.to_string(),
                args: Vec::new(),
                enabled: true,
                max_servers: DEFAULT_SWIFT_LSP_MAX_SERVERS,
            },
            java: LspServerConfig {
                command: DEFAULT_JAVA_LSP_COMMAND.to_string(),
                args: Vec::new(),
                enabled: true,
                max_servers: DEFAULT_JAVA_LSP_MAX_SERVERS,
            },
            csharp: LspServerConfig {
                command: DEFAULT_CSHARP_LSP_COMMAND.to_string(),
                args: DEFAULT_CSHARP_LSP_ARGS
                    .iter()
                    .map(|s| s.to_string())
                    .collect(),
                enabled: true,
                max_servers: DEFAULT_CSHARP_LSP_MAX_SERVERS,
            },
            python: LspServerConfig {
                command: DEFAULT_PYTHON_LSP_COMMAND.to_string(),
                args: DEFAULT_PYTHON_LSP_ARGS
                    .iter()
                    .map(|s| s.to_string())
                    .collect(),
                enabled: true,
                max_servers: DEFAULT_PYTHON_LSP_MAX_SERVERS,
            },
            cpp: LspServerConfig {
                command: DEFAULT_CPP_LSP_COMMAND.to_string(),
                args: Vec::new(),
                enabled: true,
                max_servers: DEFAULT_CPP_LSP_MAX_SERVERS,
            },
            perl: LspServerConfig {
                command: DEFAULT_PERL_LSP_COMMAND.to_string(),
                args: Vec::new(),
                enabled: true,
                max_servers: DEFAULT_PERL_LSP_MAX_SERVERS,
            },
        }
    }
}

/// One language's `[lsp.servers.<id>]` table: its own command, args,
/// on/off switch, and process cap. Every field can be omitted in
/// `config.toml`, in which case it falls back to that LANGUAGE's own
/// built-in default (not a shared one — see [`LspServersConfig::default`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LspServerConfig {
    /// The executable to run. Looked up on `PATH` unless it's a path
    /// (contains a separator); see `serpiff_lsp::LspConfig::command`'s doc
    /// for how a bare name is resolved on Windows.
    pub command: String,
    /// Extra arguments passed to `command` on every spawn.
    pub args: Vec<String>,
    /// Whether this language's server is on at all — independent of the
    /// top-level [`LspConfigToml::enabled`] switch (both have to be `true`
    /// for this language to ever spawn a process; see
    /// `crate::lsp::LspManager::is_language_enabled`). Default `true`.
    pub enabled: bool,
    /// How many of this language's server processes run at once (across
    /// every session using it) before [`crate::lsp::LspManager`] stops the
    /// least-recently-used one to make room. Default 2.
    pub max_servers: usize,
}

/// The on-disk shape of `config.toml`: every field is optional so that a
/// partial (or empty, or absent) file is valid.
#[derive(Debug, Default, Deserialize)]
struct ConfigFile {
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    poll_interval_secs: Option<u64>,
    #[serde(default)]
    worktree_root: Option<PathBuf>,
    #[serde(default)]
    develop_worktree_root: Option<PathBuf>,
    #[serde(default)]
    github_token: Option<TokenSource>,
    #[serde(default)]
    max_diff_lines: Option<usize>,
    #[serde(default)]
    max_diff_bytes: Option<u64>,
    #[serde(default)]
    max_image_bytes: Option<u64>,
    #[serde(default)]
    lfs_cache_dir: Option<PathBuf>,
    #[serde(default)]
    lsp: Option<LspConfigFile>,
    #[serde(default)]
    github_viewed_sync: Option<bool>,
    #[serde(default)]
    max_commit_worktrees: Option<usize>,
    #[serde(default)]
    max_managed_worktrees: Option<usize>,
    #[serde(default)]
    suggestions: Option<SuggestionsConfigFile>,
}

/// The on-disk shape of `[lsp]` — every field `Option`, so [`load_from`] can
/// tell "omitted" (fall back to that language's own built-in default) apart
/// from "set", and so it can detect the removed `command`/`max_servers`
/// keys (kept here as untyped [`toml::Value`] purely to notice they're
/// present and warn — see [`load_from`]) without a hard parse error. Not
/// [`LspConfigToml`] itself: that type's `servers.go`/`servers.typescript`
/// need per-LANGUAGE defaults for whatever `config.toml` leaves out, which
/// a derived `Deserialize` can't express (there is no single
/// `LspServerConfig::default()` — go's and typescript's built-in commands
/// differ), so [`load_from`] merges this raw shape against
/// [`LspServersConfig::default`] by hand instead.
#[derive(Debug, Default, Deserialize)]
struct LspConfigFile {
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    servers: Option<LspServersFile>,
    /// Removed (moved to `[lsp.servers.go]`); kept only so [`load_from`]
    /// can warn when it's present rather than silently ignoring it.
    #[serde(default)]
    command: Option<toml::Value>,
    /// Removed (moved to `[lsp.servers.go]`/`[lsp.servers.typescript]`);
    /// same treatment as `command`.
    #[serde(default)]
    max_servers: Option<toml::Value>,
}

#[derive(Debug, Default, Deserialize)]
struct LspServersFile {
    #[serde(default)]
    go: Option<LspServerConfigFile>,
    #[serde(default)]
    typescript: Option<LspServerConfigFile>,
    #[serde(default)]
    rust: Option<LspServerConfigFile>,
    #[serde(default)]
    kotlin: Option<LspServerConfigFile>,
    swift: Option<LspServerConfigFile>,
    #[serde(default)]
    java: Option<LspServerConfigFile>,
    #[serde(default)]
    csharp: Option<LspServerConfigFile>,
    #[serde(default)]
    python: Option<LspServerConfigFile>,
    cpp: Option<LspServerConfigFile>,
    perl: Option<LspServerConfigFile>,
}

#[derive(Debug, Default, Deserialize)]
struct LspServerConfigFile {
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    args: Option<Vec<String>>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    max_servers: Option<usize>,
}

impl LspServerConfigFile {
    /// Merges this (possibly-partial) file table onto `default` — that
    /// language's own built-in [`LspServerConfig`] — field by field.
    fn merged_onto(self, default: LspServerConfig) -> LspServerConfig {
        LspServerConfig {
            command: self.command.unwrap_or(default.command),
            args: self.args.unwrap_or(default.args),
            enabled: self.enabled.unwrap_or(default.enabled),
            max_servers: self.max_servers.unwrap_or(default.max_servers),
        }
    }
}

/// The three XDG-derived base directories serpiff uses, each already
/// suffixed with `/serpiff`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dirs {
    /// `config.toml` lives here.
    pub config: PathBuf,
    /// The SQLite database and (by default) managed worktrees live here.
    pub data: PathBuf,
    /// Logs live here.
    pub state: PathBuf,
}

/// Computes [`Dirs`] from an environment lookup function.
///
/// Split out from [`dirs`] so tests can supply a fake environment (a plain
/// closure over a `HashMap`, say) instead of mutating real process
/// environment variables, which would race across concurrently-running
/// tests.
fn dirs_from_env(platform: Platform, env: impl Fn(&str) -> Option<OsString>) -> Dirs {
    dirs_named("serpiff", platform, env)
}

/// The directory name the product used before the rename (Issue #363,
/// docs/design.md §25). Only the one-time data migration
/// ([`crate::migrate`]) refers to it.
const LEGACY_NAME: &str = "sabumiru";

/// The default directories under the pre-rename name, shaped exactly like
/// [`dirs_from_env`]'s — or `None` when `SERPIFF_HOME` is set (an explicit
/// location is authoritative, so nothing is migrated; docs/design.md §25
/// "移行"). Takes an environment lookup like [`dirs_from_env`] so tests can
/// fake it.
pub(crate) fn legacy_dirs_from_env(
    platform: Platform,
    env: impl Fn(&str) -> Option<OsString>,
) -> Option<Dirs> {
    if env("SERPIFF_HOME").is_some_and(|home| !home.is_empty()) {
        return None;
    }
    Some(dirs_named(LEGACY_NAME, platform, env))
}

/// [`legacy_dirs_from_env`] against the real process environment.
pub fn legacy_dirs() -> Option<Dirs> {
    legacy_dirs_from_env(current_platform(), |key| env::var_os(key))
}

fn current_platform() -> Platform {
    if cfg!(windows) {
        Platform::Windows
    } else {
        Platform::Unix
    }
}

fn dirs_named(app: &str, platform: Platform, env: impl Fn(&str) -> Option<OsString>) -> Dirs {
    // An empty value counts as unset, as the XDG spec says (and as
    // `PathBuf::from("").join(app)` would otherwise quietly become a
    // cwd-relative directory).
    let env = |key: &str| env(key).filter(|value| !value.is_empty());

    if let Some(home) = env("SERPIFF_HOME") {
        let base = PathBuf::from(home);
        return Dirs {
            config: base.join("config"),
            data: base.join("data"),
            state: base.join("state"),
        };
    }

    // The XDG_*_HOME env vars themselves are honored on every platform —
    // only what each one falls back to when unset is platform-specific.
    // Each fallback below is the *complete* directory (already suffixed
    // with `serpiff`, and — for Windows' state dir — `state` on top of
    // that), unlike an XDG override, which still needs `.join(app)`
    // appended, same as on Unix.
    let (config_default, data_default, state_default) = match platform {
        Platform::Unix => {
            let home = env("HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/"));
            (
                home.join(".config").join(app),
                home.join(".local").join("share").join(app),
                home.join(".local").join("state").join(app),
            )
        }
        Platform::Windows => {
            // `%APPDATA%`/`%LOCALAPPDATA%` are themselves unset only in
            // unusual setups (a stripped-down service account, say); fall
            // back to deriving them from `%USERPROFILE%`, same as
            // Explorer/`SHGetKnownFolderPath` would resolve them.
            let user_profile = || {
                env("USERPROFILE")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("C:\\"))
            };
            let roaming = env("APPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| user_profile().join("AppData").join("Roaming"));
            let local = env("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| user_profile().join("AppData").join("Local"));
            (
                roaming.join(app),
                local.join(app),
                local.join(app).join("state"),
            )
        }
    };

    let xdg_home = |key: &str| env(key).map(PathBuf::from).map(|p| p.join(app));

    Dirs {
        config: xdg_home("XDG_CONFIG_HOME").unwrap_or(config_default),
        data: xdg_home("XDG_DATA_HOME").unwrap_or(data_default),
        state: xdg_home("XDG_STATE_HOME").unwrap_or(state_default),
    }
}

/// Which base-directory fallback convention [`dirs_from_env`] uses when
/// `XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`XDG_STATE_HOME` aren't set — the env
/// vars themselves are honored on every platform regardless (see the
/// module doc comment); this only selects what they default to.
/// [`dirs`] picks the variant via `cfg!(windows)`; both are exercised by
/// this module's tests on every host, since only strings are involved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Platform {
    /// `$HOME/.config`, `$HOME/.local/share`, `$HOME/.local/state`.
    Unix,
    /// `%APPDATA%\serpiff`, `%LOCALAPPDATA%\serpiff`,
    /// `%LOCALAPPDATA%\serpiff\state`.
    Windows,
}

/// Computes the XDG base directories from the real process environment.
pub fn dirs() -> Dirs {
    dirs_from_env(current_platform(), |key| env::var_os(key))
}

/// The path to the SQLite database file, given [`Dirs`].
pub fn db_path(dirs: &Dirs) -> PathBuf {
    dirs.data.join("serpiff.db")
}

/// The default of [`Config::develop_worktree_root`]: `~/serpiff/workspaces`
/// (relative to the working directory if there is no home directory).
fn default_develop_worktree_root() -> PathBuf {
    env::home_dir()
        .unwrap_or_default()
        .join("serpiff")
        .join("workspaces")
}

/// Loads configuration from `<dirs.config>/config.toml`, if a `dirs` is
/// given; falls back to defaults derived from `dirs` for anything the file
/// does not set, and for the whole file when it does not exist.
fn load_from(dirs: &Dirs) -> Result<Config> {
    let path = dirs.config.join("config.toml");
    let file: ConfigFile = match std::fs::read_to_string(&path) {
        Ok(contents) => toml::from_str(&contents)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => ConfigFile::default(),
        Err(e) => return Err(e.into()),
    };

    let file_develop_root_set = file.develop_worktree_root.is_some();
    let config = Config {
        port: file.port.unwrap_or(DEFAULT_PORT),
        poll_interval_secs: file
            .poll_interval_secs
            .unwrap_or(DEFAULT_POLL_INTERVAL_SECS),
        worktree_root: file
            .worktree_root
            .unwrap_or_else(|| dirs.data.join("worktrees")),
        develop_worktree_root: file
            .develop_worktree_root
            .unwrap_or_else(default_develop_worktree_root),
        github_token: file.github_token.unwrap_or_default(),
        max_diff_lines: file.max_diff_lines.unwrap_or(DEFAULT_MAX_DIFF_LINES),
        max_diff_bytes: file.max_diff_bytes.unwrap_or(DEFAULT_MAX_DIFF_BYTES),
        max_image_bytes: file.max_image_bytes.unwrap_or(DEFAULT_MAX_IMAGE_BYTES),
        lfs_cache_dir: file
            .lfs_cache_dir
            .unwrap_or_else(|| dirs.data.join("lfs").join("objects")),
        lsp: lsp_config_from_file(file.lsp.unwrap_or_default()),
        cargo_target_root: dirs.data.join("cargo-target"),
        kotlin_lsp_root: dirs.data.join("kotlin-lsp"),
        swiftpm_scratch_root: dirs.data.join("swiftpm-scratch"),
        jdtls_data_root: dirs.data.join("jdtls"),
        roslyn_artifacts_root: dirs.data.join("csharp"),
        clangd_data_root: dirs.data.join("cpp"),
        xcode_data_root: dirs.data.join("xcode"),
        lsp_orphans_root: dirs.data.join("lsp-orphans"),
        setup_logs_root: dirs.data.join("setup-logs"),
        storybook_root: dirs.data.join("storybook"),
        bot_avatars_root: dirs.data.join("bot-avatars"),
        github_viewed_sync: file
            .github_viewed_sync
            .unwrap_or(DEFAULT_GITHUB_VIEWED_SYNC),
        max_commit_worktrees: file
            .max_commit_worktrees
            .unwrap_or(DEFAULT_MAX_COMMIT_WORKTREES)
            .max(1),
        max_managed_worktrees: file
            .max_managed_worktrees
            .unwrap_or(DEFAULT_MAX_MANAGED_WORKTREES)
            .max(1),
        suggestions: file.suggestions.unwrap_or_default().merged(),
    };
    // Only a root the user wrote down is an error at startup: a `worktree_root` set long ago (the
    // home directory, say) must not stop the app because of a default that did not exist then. With
    // the default, only creating a Develop worktree refuses ([`develop_root_conflict`]).
    if file_develop_root_set {
        check_worktree_roots(&config)?;
    }
    Ok(config)
}

/// `worktree_root` and `develop_worktree_root` must not contain one another
/// (docs/design.md §59): a Develop worktree named `slot-1` (or a pool slot
/// directory) would be the other kind's directory.
fn check_worktree_roots(config: &Config) -> Result<()> {
    match develop_root_conflict(config) {
        Some(message) => Err(Error::InvalidSetting(message)),
        None => Ok(()),
    }
}

/// What is wrong when `worktree_root` and `develop_worktree_root` are the same directory or one is
/// inside the other (`None` when they are apart). Names the config keys.
pub fn develop_root_conflict(config: &Config) -> Option<String> {
    let (managed, develop) = (&config.worktree_root, &config.develop_worktree_root);
    (managed.starts_with(develop) || develop.starts_with(managed)).then(|| {
        format!(
            "worktree_root ({}) and develop_worktree_root ({}) must not be the same directory \
             or one inside the other; set develop_worktree_root in config.toml to another folder",
            managed.display(),
            develop.display()
        )
    })
}

/// Merges a parsed `[lsp]` table ([`LspConfigFile`]) onto each language's
/// own built-in defaults ([`LspServersConfig::default`]), and
/// `tracing::warn!`s (naming where to move them) if the removed top-level
/// `[lsp].command`/`[lsp].max_servers` keys are still present — they are
/// never applied (docs/design.md §8, stage 1 decision: a hard parse error
/// would be too disruptive for a rename, but silently ignoring them without
/// a word would leave a reader wondering why their old `command` no longer
/// takes effect).
fn lsp_config_from_file(file: LspConfigFile) -> LspConfigToml {
    if file.command.is_some() {
        tracing::warn!(
            "config.toml's [lsp].command is no longer used; move it to \
             [lsp.servers.go].command instead"
        );
    }
    if file.max_servers.is_some() {
        tracing::warn!(
            "config.toml's [lsp].max_servers is no longer used; move it to \
             [lsp.servers.go].max_servers instead"
        );
    }

    let defaults = LspServersConfig::default();
    let servers_file = file.servers.unwrap_or_default();
    LspConfigToml {
        enabled: file.enabled.unwrap_or(DEFAULT_LSP_ENABLED),
        servers: LspServersConfig {
            go: servers_file.go.unwrap_or_default().merged_onto(defaults.go),
            typescript: servers_file
                .typescript
                .unwrap_or_default()
                .merged_onto(defaults.typescript),
            rust: servers_file
                .rust
                .unwrap_or_default()
                .merged_onto(defaults.rust),
            kotlin: servers_file
                .kotlin
                .unwrap_or_default()
                .merged_onto(defaults.kotlin),
            swift: servers_file
                .swift
                .unwrap_or_default()
                .merged_onto(defaults.swift),
            java: servers_file
                .java
                .unwrap_or_default()
                .merged_onto(defaults.java),
            csharp: servers_file
                .csharp
                .unwrap_or_default()
                .merged_onto(defaults.csharp),
            python: servers_file
                .python
                .unwrap_or_default()
                .merged_onto(defaults.python),
            cpp: servers_file
                .cpp
                .unwrap_or_default()
                .merged_onto(defaults.cpp),
            perl: servers_file
                .perl
                .unwrap_or_default()
                .merged_onto(defaults.perl),
        },
    }
}

/// Loads configuration for the current process: XDG directories from the
/// real environment, `config.toml` under [`Dirs::config`] if present.
pub fn load() -> Result<Config> {
    load_from(&dirs())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// Builds an `env` closure for [`dirs_from_env`] out of a fixed map, so
    /// tests never touch the real process environment.
    fn fake_env<'a>(vars: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
        let map: HashMap<&str, &str> = vars.iter().copied().collect();
        move |key| map.get(key).map(OsString::from)
    }

    #[test]
    fn xdg_defaults_relative_to_home() {
        let dirs = dirs_from_env(Platform::Unix, fake_env(&[("HOME", "/home/u")]));
        let home = PathBuf::from("/home/u");
        // Built with the same `.join(...)` chain `dirs_from_env` uses
        // (rather than one literal string) so this passes on every host
        // this crate is developed on: `Path`'s `Eq` compares components,
        // but a literal would still bake in this host's separator style.
        assert_eq!(dirs.config, home.join(".config").join("serpiff"));
        assert_eq!(dirs.data, home.join(".local").join("share").join("serpiff"));
        assert_eq!(
            dirs.state,
            home.join(".local").join("state").join("serpiff")
        );
    }

    #[test]
    fn xdg_env_vars_override_defaults() {
        // XDG_*_HOME are honored the same way regardless of `Platform`.
        for platform in [Platform::Unix, Platform::Windows] {
            let dirs = dirs_from_env(
                platform,
                fake_env(&[
                    ("HOME", "/home/u"),
                    ("APPDATA", "C:\\Users\\u\\AppData\\Roaming"),
                    ("XDG_CONFIG_HOME", "/custom/config"),
                    ("XDG_DATA_HOME", "/custom/data"),
                    ("XDG_STATE_HOME", "/custom/state"),
                ]),
            );
            assert_eq!(
                dirs.config,
                PathBuf::from("/custom/config").join("serpiff"),
                "{platform:?}"
            );
            assert_eq!(
                dirs.data,
                PathBuf::from("/custom/data").join("serpiff"),
                "{platform:?}"
            );
            assert_eq!(
                dirs.state,
                PathBuf::from("/custom/state").join("serpiff"),
                "{platform:?}"
            );
        }
    }

    #[test]
    fn empty_env_values_count_as_unset() {
        let dirs = dirs_from_env(
            Platform::Unix,
            fake_env(&[
                ("HOME", "/home/u"),
                ("SERPIFF_HOME", ""),
                ("XDG_CONFIG_HOME", ""),
            ]),
        );
        assert_eq!(
            dirs.config,
            PathBuf::from("/home/u").join(".config").join("serpiff")
        );
    }

    #[test]
    fn windows_defaults_relative_to_appdata_and_localappdata() {
        let dirs = dirs_from_env(
            Platform::Windows,
            fake_env(&[
                ("APPDATA", "C:\\Users\\u\\AppData\\Roaming"),
                ("LOCALAPPDATA", "C:\\Users\\u\\AppData\\Local"),
            ]),
        );
        let roaming = PathBuf::from("C:\\Users\\u\\AppData\\Roaming");
        let local = PathBuf::from("C:\\Users\\u\\AppData\\Local");
        assert_eq!(dirs.config, roaming.join("serpiff"));
        assert_eq!(dirs.data, local.join("serpiff"));
        // State lives under the same root as data (unlike Unix, which has
        // a separate `$XDG_STATE_HOME`), nested one level deeper — this is
        // what keeps the three dirs distinct, mirroring `SERPIFF_HOME`'s
        // `config`/`data`/`state` layout.
        assert_eq!(dirs.state, local.join("serpiff").join("state"));
    }

    #[test]
    fn windows_defaults_derive_appdata_from_userprofile_when_unset() {
        let dirs = dirs_from_env(
            Platform::Windows,
            fake_env(&[("USERPROFILE", "C:\\Users\\u")]),
        );
        let profile = PathBuf::from("C:\\Users\\u");
        assert_eq!(
            dirs.config,
            profile.join("AppData").join("Roaming").join("serpiff")
        );
        assert_eq!(
            dirs.data,
            profile.join("AppData").join("Local").join("serpiff")
        );
        assert_eq!(
            dirs.state,
            profile
                .join("AppData")
                .join("Local")
                .join("serpiff")
                .join("state")
        );
    }

    #[test]
    fn serpiff_home_overrides_everything() {
        // `SERPIFF_HOME` short-circuits before the platform branch, so
        // `Platform` is irrelevant here — `Unix` is passed arbitrarily.
        let dirs = dirs_from_env(
            Platform::Unix,
            fake_env(&[
                ("SERPIFF_HOME", "/tmp/serpiff-test"),
                ("HOME", "/home/u"),
                ("XDG_CONFIG_HOME", "/custom/config"),
            ]),
        );
        assert_eq!(dirs.config, PathBuf::from("/tmp/serpiff-test/config"));
        assert_eq!(dirs.data, PathBuf::from("/tmp/serpiff-test/data"));
        assert_eq!(dirs.state, PathBuf::from("/tmp/serpiff-test/state"));
    }

    #[test]
    fn db_path_is_under_data_dir() {
        let dirs = Dirs {
            config: PathBuf::from("/x/config"),
            data: PathBuf::from("/x/data"),
            state: PathBuf::from("/x/state"),
        };
        assert_eq!(db_path(&dirs), PathBuf::from("/x/data/serpiff.db"));
    }

    #[test]
    fn load_missing_file_uses_defaults() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        let config = load_from(&dirs).expect("load");
        assert_eq!(config.port, DEFAULT_PORT);
        assert_eq!(config.poll_interval_secs, DEFAULT_POLL_INTERVAL_SECS);
        assert_eq!(config.worktree_root, dirs.data.join("worktrees"));
        assert_eq!(config.github_token, TokenSource::Gh);
        assert_eq!(config.max_diff_lines, DEFAULT_MAX_DIFF_LINES);
        assert_eq!(config.max_diff_bytes, DEFAULT_MAX_DIFF_BYTES);
        assert_eq!(config.max_image_bytes, DEFAULT_MAX_IMAGE_BYTES);
        assert_eq!(config.lfs_cache_dir, dirs.data.join("lfs").join("objects"));
        assert_eq!(config.storybook_root, dirs.data.join("storybook"));
        assert_eq!(config.bot_avatars_root, dirs.data.join("bot-avatars"));
        assert_eq!(
            config.swiftpm_scratch_root,
            dirs.data.join("swiftpm-scratch")
        );
        assert_eq!(config.jdtls_data_root, dirs.data.join("jdtls"));
        assert_eq!(config.roslyn_artifacts_root, dirs.data.join("csharp"));
        assert_eq!(config.clangd_data_root, dirs.data.join("cpp"));
        assert_eq!(config.xcode_data_root, dirs.data.join("xcode"));
        assert_eq!(config.lsp, LspConfigToml::default());
        assert!(config.lsp.enabled);
        assert_eq!(config.lsp.servers.go.command, "gopls");
        assert!(config.lsp.servers.go.args.is_empty());
        assert!(config.lsp.servers.go.enabled);
        assert_eq!(config.lsp.servers.go.max_servers, DEFAULT_LSP_MAX_SERVERS);
        assert_eq!(config.lsp.servers.typescript.command, "tsc");
        assert_eq!(config.lsp.servers.typescript.args, vec!["--lsp", "--stdio"]);
        assert!(config.lsp.servers.typescript.enabled);
        assert_eq!(
            config.lsp.servers.typescript.max_servers,
            DEFAULT_LSP_MAX_SERVERS
        );
        assert_eq!(config.lsp.servers.swift.command, "sourcekit-lsp");
        assert!(config.lsp.servers.swift.args.is_empty());
        assert!(config.lsp.servers.swift.enabled);
        assert_eq!(config.lsp.servers.swift.max_servers, 1);
        assert_eq!(config.lsp.servers.java.command, "jdtls");
        assert!(config.lsp.servers.java.args.is_empty());
        assert!(config.lsp.servers.java.enabled);
        assert_eq!(config.lsp.servers.java.max_servers, 1);
        assert_eq!(config.lsp.servers.csharp.command, "roslyn-language-server");
        assert_eq!(config.lsp.servers.csharp.args, vec!["--stdio"]);
        assert!(config.lsp.servers.csharp.enabled);
        assert_eq!(config.lsp.servers.csharp.max_servers, 1);
        assert_eq!(config.lsp.servers.python.command, "ty");
        assert_eq!(config.lsp.servers.python.args, vec!["server"]);
        assert!(config.lsp.servers.python.enabled);
        assert_eq!(config.lsp.servers.python.max_servers, 2);
        assert_eq!(config.lsp.servers.cpp.command, "clangd");
        assert!(config.lsp.servers.cpp.args.is_empty());
        assert!(config.lsp.servers.cpp.enabled);
        assert_eq!(config.lsp.servers.cpp.max_servers, 1);
        assert_eq!(config.lsp.servers.perl.command, "perl-lsp");
        assert!(config.lsp.servers.perl.args.is_empty());
        assert!(config.lsp.servers.perl.enabled);
        assert_eq!(config.lsp.servers.perl.max_servers, 2);
        assert!(config.github_viewed_sync);
        assert_eq!(config.max_commit_worktrees, 1);
        assert_eq!(config.max_managed_worktrees, 3);
        assert_eq!(config.suggestions, SuggestionsConfig::default());
        assert_eq!(config.suggestions.command, "claude");
    }

    #[test]
    fn load_suggestions_overrides_are_applied_and_the_rest_keeps_defaults() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            "[suggestions]\ncommand = \"/opt/claude\"\ntimeout_secs = 30\nmax_comments = 5\n",
        )
        .expect("write config.toml");

        let config = load_from(&dirs).expect("load");
        assert_eq!(config.suggestions.command, "/opt/claude");
        assert_eq!(config.suggestions.timeout_secs, 30);
        assert_eq!(config.suggestions.max_comments, 5);
        assert_eq!(
            config.suggestions.max_input_bytes,
            DEFAULT_SUGGESTIONS_MAX_INPUT_BYTES
        );
        assert_eq!(
            config.suggestions.max_body_chars,
            DEFAULT_SUGGESTIONS_MAX_BODY_CHARS
        );
    }

    #[test]
    fn load_suggestions_blank_command_falls_back_to_claude() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            "[suggestions]\ncommand = \"  \"\n",
        )
        .expect("write config.toml");
        assert_eq!(
            load_from(&dirs).expect("load").suggestions.command,
            "claude"
        );
    }

    #[test]
    fn load_partial_file_fills_in_remaining_defaults() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            "port = 4000\ngithub_token = \"env\"\nmax_diff_lines = 500\n",
        )
        .expect("write config.toml");

        let config = load_from(&dirs).expect("load");
        assert_eq!(config.port, 4000);
        assert_eq!(config.github_token, TokenSource::Env);
        assert_eq!(config.max_diff_lines, 500);
        // Not set in the file: falls back to the default.
        assert_eq!(config.poll_interval_secs, DEFAULT_POLL_INTERVAL_SECS);
        assert_eq!(config.worktree_root, dirs.data.join("worktrees"));
        assert_eq!(config.max_diff_bytes, DEFAULT_MAX_DIFF_BYTES);
        assert_eq!(config.lsp, LspConfigToml::default());
    }

    #[test]
    fn load_lsp_enabled_override_is_applied() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(dirs.config.join("config.toml"), "[lsp]\nenabled = false\n")
            .expect("write config.toml");

        let config = load_from(&dirs).expect("load");
        assert!(!config.lsp.enabled);
        // Not set: every per-language server still falls back to its own
        // built-in default.
        assert_eq!(config.lsp.servers, LspServersConfig::default());
    }

    #[test]
    fn load_lsp_servers_go_overrides_are_applied_and_typescript_keeps_its_own_defaults() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            "[lsp.servers.go]\ncommand = \"/opt/go/bin/gopls\"\nmax_servers = 5\n",
        )
        .expect("write config.toml");

        let config = load_from(&dirs).expect("load");
        assert_eq!(config.lsp.servers.go.command, "/opt/go/bin/gopls");
        assert_eq!(config.lsp.servers.go.max_servers, 5);
        // Not set in `[lsp.servers.go]`: falls back to go's own default.
        assert!(config.lsp.servers.go.enabled);
        assert!(config.lsp.servers.go.args.is_empty());
        // A completely different table (typescript) is untouched.
        assert_eq!(
            config.lsp.servers.typescript,
            LspServersConfig::default().typescript
        );
    }

    #[test]
    fn load_lsp_servers_typescript_overrides_are_applied() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            "[lsp.servers.typescript]\ncommand = \"typescript-language-server\"\nargs = [\"--stdio\"]\nenabled = false\n",
        )
        .expect("write config.toml");

        let config = load_from(&dirs).expect("load");
        assert_eq!(
            config.lsp.servers.typescript.command,
            "typescript-language-server"
        );
        assert_eq!(config.lsp.servers.typescript.args, vec!["--stdio"]);
        assert!(!config.lsp.servers.typescript.enabled);
        // Not set: falls back to typescript's own default.
        assert_eq!(
            config.lsp.servers.typescript.max_servers,
            DEFAULT_LSP_MAX_SERVERS
        );
    }

    #[test]
    fn load_lsp_servers_kotlin_overrides_are_applied() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            "[lsp.servers.kotlin]\ncommand = \"/opt/kotlin-lsp/bin/kotlin-lsp\"\nenabled = false\n",
        )
        .expect("write config.toml");

        let config = load_from(&dirs).expect("load");
        assert_eq!(
            config.lsp.servers.kotlin.command,
            "/opt/kotlin-lsp/bin/kotlin-lsp"
        );
        assert!(!config.lsp.servers.kotlin.enabled);
        // Not set: falls back to kotlin's own defaults.
        assert_eq!(config.lsp.servers.kotlin.args, vec!["--stdio"]);
        assert_eq!(config.lsp.servers.kotlin.max_servers, 1);
    }

    #[test]
    fn kotlin_lsp_root_defaults_under_the_data_dir() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        let config = load_from(&dirs).expect("load");
        assert_eq!(config.kotlin_lsp_root, dirs.data.join("kotlin-lsp"));
    }

    #[test]
    fn load_lsp_servers_swift_overrides_are_applied() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            "[lsp.servers.swift]\ncommand = \"/opt/swift/usr/bin/sourcekit-lsp\"\nargs = [\"--log-level\", \"debug\"]\n",
        )
        .expect("write config.toml");

        let config = load_from(&dirs).expect("load");
        assert_eq!(
            config.lsp.servers.swift.command,
            "/opt/swift/usr/bin/sourcekit-lsp"
        );
        assert_eq!(config.lsp.servers.swift.args, vec!["--log-level", "debug"]);
        // Not set: falls back to swift's own defaults.
        assert!(config.lsp.servers.swift.enabled);
        assert_eq!(
            config.lsp.servers.swift.max_servers,
            DEFAULT_SWIFT_LSP_MAX_SERVERS
        );
    }

    #[test]
    fn load_removed_top_level_lsp_command_is_not_applied() {
        // docs/design.md §8: the old `[lsp].command`/`[lsp].max_servers`
        // keys are removed — present or not, they must never affect the
        // resolved config (a `tracing::warn!` is logged instead; not
        // asserted here, since this crate has no test subscriber wired up
        // to capture it).
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            "[lsp]\ncommand = \"/old/gopls\"\nmax_servers = 99\n",
        )
        .expect("write config.toml");

        let config = load_from(&dirs).expect("load");
        assert_eq!(config.lsp.servers, LspServersConfig::default());
    }

    #[test]
    fn load_max_image_bytes_override_is_applied() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(dirs.config.join("config.toml"), "max_image_bytes = 1000\n")
            .expect("write config.toml");

        let config = load_from(&dirs).expect("load");
        assert_eq!(config.max_image_bytes, 1000);
        // Not set in the file: falls back to the default.
        assert_eq!(config.max_diff_bytes, DEFAULT_MAX_DIFF_BYTES);
    }

    #[test]
    fn load_lfs_cache_dir_override_is_applied() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            "lfs_cache_dir = \"/custom/lfs-cache\"\n",
        )
        .expect("write config.toml");

        let config = load_from(&dirs).expect("load");
        assert_eq!(config.lfs_cache_dir, PathBuf::from("/custom/lfs-cache"));
        // Not set in the file: falls back to the default.
        assert_eq!(config.worktree_root, dirs.data.join("worktrees"));
    }

    #[test]
    fn load_github_viewed_sync_can_be_disabled() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            "github_viewed_sync = false\n",
        )
        .expect("write config.toml");

        let config = load_from(&dirs).expect("load");
        assert!(!config.github_viewed_sync);
    }

    #[test]
    fn load_max_commit_worktrees_reads_the_value_and_rounds_zero_up_to_one() {
        for (text, expected) in [
            ("max_commit_worktrees = 3\n", 3),
            ("max_commit_worktrees = 0\n", 1),
            ("", 1),
        ] {
            let dir = tempfile::tempdir().expect("tempdir");
            let dirs = Dirs {
                config: dir.path().join("config"),
                data: dir.path().join("data"),
                state: dir.path().join("state"),
            };
            std::fs::create_dir_all(&dirs.config).expect("mkdir");
            std::fs::write(dirs.config.join("config.toml"), text).expect("write config.toml");

            let config = load_from(&dirs).expect("load");
            assert_eq!(config.max_commit_worktrees, expected, "{text:?}");
        }
    }

    #[test]
    fn load_max_managed_worktrees_reads_the_value_and_rounds_zero_up_to_one() {
        for (text, expected) in [
            ("max_managed_worktrees = 5\n", 5),
            ("max_managed_worktrees = 0\n", 1),
            ("", 3),
        ] {
            let dir = tempfile::tempdir().expect("tempdir");
            let dirs = Dirs {
                config: dir.path().join("config"),
                data: dir.path().join("data"),
                state: dir.path().join("state"),
            };
            std::fs::create_dir_all(&dirs.config).expect("mkdir");
            std::fs::write(dirs.config.join("config.toml"), text).expect("write config.toml");

            let config = load_from(&dirs).expect("load");
            assert_eq!(config.max_managed_worktrees, expected, "{text:?}");
        }
    }

    #[test]
    fn load_refuses_worktree_roots_inside_one_another() {
        for text in [
            "worktree_root = \"/w/a\"\ndevelop_worktree_root = \"/w/a/dev\"\n",
            "worktree_root = \"/w/a/pool\"\ndevelop_worktree_root = \"/w/a\"\n",
            "worktree_root = \"/w/a\"\ndevelop_worktree_root = \"/w/a\"\n",
        ] {
            let dir = tempfile::tempdir().expect("tempdir");
            let dirs = Dirs {
                config: dir.path().join("config"),
                data: dir.path().join("data"),
                state: dir.path().join("state"),
            };
            std::fs::create_dir_all(&dirs.config).expect("mkdir");
            std::fs::write(dirs.config.join("config.toml"), text).expect("write config.toml");
            assert!(
                matches!(load_from(&dirs), Err(Error::InvalidSetting(_))),
                "{text:?}"
            );
        }
        // Siblings (a shared prefix of the name is not "inside") are fine.
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            "worktree_root = \"/w/a\"\ndevelop_worktree_root = \"/w/ab\"\n",
        )
        .expect("write config.toml");
        assert!(load_from(&dirs).is_ok());
    }

    #[test]
    fn a_default_develop_root_that_clashes_does_not_stop_loading() {
        // A `worktree_root` that is the home directory (set long before Develop existed): the app
        // must still start; only an explicit `develop_worktree_root` is checked.
        let home = env::home_dir().expect("a home directory");
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(
            dirs.config.join("config.toml"),
            format!("worktree_root = {:?}\n", home.display().to_string()),
        )
        .expect("write config.toml");
        let config = load_from(&dirs).expect("loads");
        assert!(develop_root_conflict(&config).is_some());
        std::fs::write(
            dirs.config.join("config.toml"),
            format!(
                "worktree_root = {:?}\ndevelop_worktree_root = {:?}\n",
                home.display().to_string(),
                home.join("serpiff/workspaces").display().to_string()
            ),
        )
        .expect("write config.toml");
        assert!(matches!(load_from(&dirs), Err(Error::InvalidSetting(_))));
    }

    #[test]
    fn load_malformed_toml_is_an_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dirs = Dirs {
            config: dir.path().join("config"),
            data: dir.path().join("data"),
            state: dir.path().join("state"),
        };
        std::fs::create_dir_all(&dirs.config).expect("mkdir");
        std::fs::write(dirs.config.join("config.toml"), "not = [valid").expect("write");

        assert!(load_from(&dirs).is_err());
    }
}
