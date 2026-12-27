//! Per-(session, language) language-server lifecycle ([`LspManager`]), the
//! LSP language table ([`LspLanguage`], docs/design.md §8), and the
//! position conversions a server route needs around an
//! [`serpiff_lsp::LspServer`] call: turning a request's human
//! `line`/`character` into an LSP [`serpiff_lsp::Position`]
//! (`lsp_position`), and turning an LSP [`serpiff_lsp::Range`] in a
//! response back into one (`char_range`).
//!
//! Deliberately separate from [`crate::session::SessionService`] (sync,
//! per docs/design.md §1 "共通ルール（Rust）"): `LspManager` is async and
//! owned independently by the server, alongside (not inside) the
//! `Arc<SessionService>`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use serpiff_lsp::{LspConfig, LspServer};
pub use serpiff_lsp::{LspProgress, LspState, LspWarning, LspWarningKind};

use crate::config::LspServerConfig;
use crate::error::{Error, Result};
use crate::model::{RepoId, SessionId};
use crate::refs::{line_count, line_text};

mod compile_commands;
mod install;
mod unity;
mod xcode;

pub use compile_commands::NOT_FOUND_REASON as CPP_NO_COMPILE_COMMANDS_REASON;
pub use xcode::XCODE_REQUIRED_REASON as SWIFT_XCODE_REQUIRED_REASON;

/// The `reason` of a Kotlin server that exited before `initialize` because its
/// kotlin-lsp build has expired (Issue #1639, docs/design.md §8 "Kotlin" →
/// "期限切れの知らせ"). Made by [`kotlin_exit_reason`].
pub const KOTLIN_LSP_EXPIRED_REASON: &str = "kotlin-lsp has expired";

/// [`LspConfig::exit_classifier`] for Kotlin, as a pure function: the expired
/// reason when any stderr line says `has expired` ("This build of kotlin-server
/// has expired."), `None` otherwise.
fn kotlin_exit_reason(info: &serpiff_lsp::ExitInfo) -> Option<String> {
    info.stderr_tail
        .iter()
        .any(|line| line.contains("has expired"))
        .then(|| KOTLIN_LSP_EXPIRED_REASON.to_string())
}

/// Kotlin's [`LspConfig::exit_classifier`]: [`kotlin_exit_reason`], recording the build
/// that expired.
fn kotlin_exit_classifier(
    record: &Arc<Mutex<Option<ExpiredBuild>>>,
) -> serpiff_lsp::ExitClassifier {
    let record = Arc::clone(record);
    Arc::new(move |info| {
        let reason = kotlin_exit_reason(info)?;
        *record.lock().unwrap() = ExpiredBuild::of(&info.command);
        Some(reason)
    })
}

/// Kotlin's [`LspConfig::on_initialized`]: forgets the expired build, then runs `hook`.
fn kotlin_on_initialized(
    record: &Arc<Mutex<Option<ExpiredBuild>>>,
    hook: Option<StartedHook>,
) -> Arc<dyn Fn() + Send + Sync> {
    let record = Arc::clone(record);
    Arc::new(move || {
        *record.lock().unwrap() = None;
        if let Some(hook) = &hook {
            hook(LspLanguage::Kotlin);
        }
    })
}

/// An expired kotlin-lsp build, remembered for this process only
/// ([`LspManager::kotlin_expired`]): the canonical path of the executable and
/// its modification time. A different path (Homebrew upgrade) or time (the zip
/// extracted over it) means it is no longer the build that expired.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ExpiredBuild {
    path: PathBuf,
    modified: std::time::SystemTime,
}

impl ExpiredBuild {
    /// `None` when the path cannot be canonicalized or its time read.
    fn of(path: &Path) -> Option<Self> {
        let path = std::fs::canonicalize(path).ok()?;
        let modified = std::fs::metadata(&path).ok()?.modified().ok()?;
        Some(ExpiredBuild { path, modified })
    }
}

/// The stable `code` for a failed server's `reason` that the web branches on
/// (`lsp/status`'s `LanguageStatus::code`, docs/design.md §3 / §44, Issue
/// #883). Compares against the same constants the reasons are made from, so
/// rewording one never desyncs the match. `None` for any other reason.
pub fn failure_code(reason: &str) -> Option<&'static str> {
    match reason {
        CPP_NO_COMPILE_COMMANDS_REASON => Some("cpp_no_compile_commands"),
        SWIFT_XCODE_REQUIRED_REASON => Some("swift_xcode_required"),
        KOTLIN_LSP_EXPIRED_REASON => Some("kotlin_lsp_expired"),
        _ => None,
    }
}

/// How long a Swift session may stay `Starting` waiting on
/// `workspace/synchronize` before it's treated as ready anyway (Issue #246
/// review "b1") — far past any real indexing run; a safety net against a
/// server that never answers.
const SWIFT_READINESS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// A stable identifier for one of the languages serpiff's LSP integration
/// supports (docs/design.md §8's language table): each has its own
/// language-server process per session ([`LspManager`], one
/// [`serpiff_lsp::LspServer`] per (session, language)), its own
/// `config.toml` `[lsp.servers.<id>]` table
/// (`crate::config::LspServersConfig`), and its own file-extension match
/// ([`LspLanguage::matches`]). Adding a language means adding a variant
/// here, an entry in [`LspLanguage::ALL`]/`matches`/`extensions`, and a
/// field in `crate::config::LspServersConfig`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LspLanguage {
    Go,
    TypeScript,
    Rust,
    Kotlin,
    Swift,
    Java,
    CSharp,
    Python,
    Cpp,
    Perl,
}

impl LspLanguage {
    /// Every language in the table, in a fixed order — iterated by
    /// [`LspManager::restart`]/[`LspManager::stop`]/[`LspManager::stop_all`]
    /// (every language of a session, or of every session) and by
    /// `routes::lsp::status` (the `languages` map).
    pub const ALL: [LspLanguage; 10] = [
        LspLanguage::Go,
        LspLanguage::TypeScript,
        LspLanguage::Rust,
        LspLanguage::Kotlin,
        LspLanguage::Swift,
        LspLanguage::Java,
        LspLanguage::CSharp,
        LspLanguage::Python,
        LspLanguage::Cpp,
        LspLanguage::Perl,
    ];

    /// The wire id: `config.toml`'s `[lsp.servers.<id>]` table name,
    /// `GET lsp/status`'s `languages` key, and `hover`'s own `language`
    /// field (docs/design.md §3/§8).
    pub fn id(self) -> &'static str {
        match self {
            LspLanguage::Go => "go",
            LspLanguage::TypeScript => "typescript",
            LspLanguage::Rust => "rust",
            LspLanguage::Kotlin => "kotlin",
            LspLanguage::Swift => "swift",
            LspLanguage::Java => "java",
            LspLanguage::CSharp => "csharp",
            LspLanguage::Python => "python",
            LspLanguage::Cpp => "cpp",
            LspLanguage::Perl => "perl",
        }
    }

    /// Whether `path` belongs to this language.
    ///
    /// Go: a case-sensitive `.go` extension ([`is_go_path`]), independent
    /// of `serpiff_lang` (kept that way — see [`is_go_path`]'s own doc).
    /// TypeScript: exactly the extensions `serpiff_lang::typescript`
    /// parses declaration units for
    /// ([`serpiff_lang::is_typescript_path`]), so this table can never
    /// disagree with `serpiff-lang`'s own dispatch about what counts as a
    /// TypeScript file. JavaScript files
    /// ([`serpiff_lang::is_javascript_path`], Issue #332) belong to the
    /// same entry: one tsc serves both. Rust: likewise
    /// [`serpiff_lang::is_rust_path`]'s case-sensitive `.rs` check
    /// (Issue #164). Kotlin: likewise
    /// [`serpiff_lang::is_kotlin_path`]'s case-sensitive `.kt`/`.kts` check
    /// (Issue #245 stage 2). Swift: likewise
    /// [`serpiff_lang::is_swift_path`]'s case-sensitive `.swift` check
    /// (Issue #246). Java: likewise [`serpiff_lang::is_java_path`]'s
    /// case-sensitive `.java` check (Issue #269). C#: likewise
    /// [`serpiff_lang::is_csharp_path`]'s case-sensitive `.cs` check
    /// (Issue #335). Python: likewise [`serpiff_lang::is_python_path`]'s
    /// case-sensitive `.py` / `.pyi` check (Issue #333). C++: likewise
    /// [`serpiff_lang::is_cpp_path`]'s case-sensitive extension check
    /// (Issue #334), plus [`serpiff_lang::is_c_path`]'s `.c`: C shares the
    /// one clangd entry rather than getting a language of its own (Issue
    /// #336, docs/design.md §8 "C"). Perl: likewise
    /// [`serpiff_lang::is_perl_path`]'s case-sensitive check (Issue #423).
    pub fn matches(self, path: &str) -> bool {
        match self {
            LspLanguage::Go => is_go_path(path),
            LspLanguage::TypeScript => {
                serpiff_lang::is_typescript_path(path) || serpiff_lang::is_javascript_path(path)
            }
            LspLanguage::Rust => serpiff_lang::is_rust_path(path),
            LspLanguage::Kotlin => serpiff_lang::is_kotlin_path(path),
            LspLanguage::Swift => serpiff_lang::is_swift_path(path),
            LspLanguage::Java => serpiff_lang::is_java_path(path),
            LspLanguage::CSharp => serpiff_lang::is_csharp_path(path),
            LspLanguage::Python => serpiff_lang::is_python_path(path),
            LspLanguage::Cpp => serpiff_lang::is_cpp_path(path) || serpiff_lang::is_c_path(path),
            LspLanguage::Perl => serpiff_lang::is_perl_path(path),
        }
    }

    /// The file extensions this language matches (without the leading
    /// `.`), for `GET lsp/status`'s `languages.<id>.extensions`
    /// (docs/design.md §3/§8) — informational only, for the web to show;
    /// [`LspLanguage::matches`] (not this list) is the actual rule a
    /// request is checked against.
    pub fn extensions(self) -> &'static [&'static str] {
        match self {
            LspLanguage::Go => &["go"],
            LspLanguage::TypeScript => &["ts", "mts", "cts", "tsx", "js", "jsx", "mjs", "cjs"],
            LspLanguage::Rust => &["rs"],
            LspLanguage::Kotlin => &["kt", "kts"],
            LspLanguage::Swift => &["swift"],
            LspLanguage::Java => &["java"],
            LspLanguage::CSharp => &["cs"],
            LspLanguage::Python => &["py", "pyi"],
            LspLanguage::Cpp => &[
                "cpp", "cc", "cxx", "c++", "hpp", "hh", "hxx", "h++", "ipp", "inl", "tpp", "cppm",
                "h", "c",
            ],
            LspLanguage::Perl => &["pl", "pm", "t", "PL", "psgi"],
        }
    }

    /// The human-readable language name — `"Go"` / `"TypeScript"` /
    /// `"Rust"` — for `GET /api/setup`'s `languages.<id>.name` (Issue #130
    /// stage 1) and anything else that wants to name the LANGUAGE rather
    /// than [`LspLanguage::server_name`]'s command. Distinct from
    /// [`id`](Self::id) (the wire id, lowercase, used as a map key) and
    /// from [`crate::config::LspServerConfig::command`] (the actual
    /// configured command, which a reader may have pointed somewhere other
    /// than `server_name`'s default).
    pub fn display_name(self) -> &'static str {
        match self {
            LspLanguage::Go => "Go",
            LspLanguage::TypeScript => "TypeScript",
            LspLanguage::Rust => "Rust",
            LspLanguage::Kotlin => "Kotlin",
            LspLanguage::Swift => "Swift",
            LspLanguage::Java => "Java",
            LspLanguage::CSharp => "C#",
            LspLanguage::Python => "Python",
            LspLanguage::Cpp => "C/C++",
            LspLanguage::Perl => "Perl",
        }
    }

    /// The language server's own name — `"gopls"` / `"tsc"` /
    /// `"rust-analyzer"` — for `GET /api/setup`'s `languages.<id>.server`
    /// (Issue #130 stage 1): what a reader would recognize the missing
    /// binary as, independent of
    /// [`crate::config::LspServerConfig::command`]'s actual configured
    /// value (which defaults to this, but a reader may have overridden it —
    /// see `crate::config::LspServersConfig::default`).
    pub fn server_name(self) -> &'static str {
        match self {
            LspLanguage::Go => "gopls",
            LspLanguage::TypeScript => "tsc",
            LspLanguage::Rust => "rust-analyzer",
            LspLanguage::Kotlin => "kotlin-lsp",
            LspLanguage::Swift => "sourcekit-lsp",
            LspLanguage::Java => "jdtls",
            LspLanguage::CSharp => "Roslyn",
            LspLanguage::Python => "ty",
            LspLanguage::Cpp => "clangd",
            LspLanguage::Perl => "perl-lsp",
        }
    }

    /// The command a reader would run to install this language's server —
    /// for `GET /api/setup`'s `languages.<id>.install_command` (Issue #130
    /// stage 1), replacing the copy that used to be hardcoded in the web's
    /// own `setupRows.ts`. Stage 2 (installing it FOR the reader, with
    /// approval) will need this exact string to actually run, which is why
    /// it lives here rather than as free-floating guidance text.
    ///
    /// Kotlin's own command (Issue #245) is OS-dependent, unlike every
    /// other language's: macOS/Linux get a real, runnable Homebrew command
    /// (`brew install --cask kotlin-lsp`, plus stripping the quarantine
    /// attribute the cask leaves behind — see docs/design.md §8 "Kotlin" →
    /// "Setup とインストール" for why that's needed at all, macOS Gatekeeper
    /// rejecting an unquarantined `intellij-server`, 2026-09-29 measured);
    /// Windows has no equivalent package manager convention to point at, so
    /// its string is the distribution page URL instead — shown as a plain
    /// "copy and open this" link, never actually run by anything
    /// (Kotlin's [`LspLanguage::install_tool`] is `None`, so stage 2's
    /// "run it for me" flow never attempts this one at all).
    ///
    /// Swift's (Issue #246) is OS-dependent too, and never run by serpiff
    /// either (its [`LspLanguage::install_tool`] is `None`): sourcekit-lsp
    /// comes with the Swift toolchain, so on macOS it's
    /// `xcode-select --install` (the Command Line Tools) and elsewhere the
    /// toolchain's install page URL (docs/design.md §8 "Swift" → "Setup と
    /// インストール").
    pub fn install_command(self) -> &'static str {
        match self {
            LspLanguage::Go => "go install golang.org/x/tools/gopls@latest",
            LspLanguage::TypeScript => "npm i -g typescript",
            LspLanguage::Rust => "rustup component add rust-analyzer",
            // Review fix b4: `brew install --cask` (plus removing the
            // quarantine attribute Gatekeeper would otherwise block the
            // binary with — docs/design.md §8 "Kotlin" → "Setup と
            // インストール") only actually works on macOS — Homebrew's own
            // cask mechanism, and `xattr`, are both macOS-only. This used
            // to check `cfg!(windows)` alone, which wrongly gave Linux the
            // same macOS-only command too.
            LspLanguage::Kotlin => {
                if cfg!(target_os = "macos") {
                    "brew install --cask kotlin-lsp && xattr -dr com.apple.quarantine \"$(brew --prefix)/Caskroom/kotlin-lsp\""
                } else {
                    "https://github.com/Kotlin/kotlin-lsp/releases"
                }
            }
            LspLanguage::Swift => {
                if cfg!(target_os = "macos") {
                    "xcode-select --install"
                } else {
                    "https://www.swift.org/install/"
                }
            }
            // Issue #269: `brew install jdtls` pulls in openjdk and python,
            // so it's guidance to copy (never run by serpiff); elsewhere
            // the distribution page (docs/design.md §8 "Java" → "Setup と
            // インストール").
            LspLanguage::Java => {
                if cfg!(target_os = "macos") {
                    "brew install jdtls"
                } else {
                    "https://download.eclipse.org/jdtls/milestones/"
                }
            }
            // Issue #335: a dotnet tool from nuget.org (prerelease only, as
            // of 2026-09-30), run by serpiff with approval like `go
            // install` (docs/design.md §8 "C#" → "Setup とインストール").
            LspLanguage::CSharp => {
                "dotnet tool install --global roslyn-language-server --prerelease"
            }
            // Issue #333: ty is a single native binary from PyPI; `uv tool
            // install` puts it in uv's tool bin directory (docs/design.md §8
            // "Python" → "Setup とインストール").
            LspLanguage::Python => "uv tool install ty@latest",
            // Issue #334: clangd comes with Apple's Command Line Tools on
            // macOS; elsewhere the installation page (guidance only, never
            // run by serpiff; docs/design.md §8 "C++" → "Setup とインストール").
            LspLanguage::Cpp => {
                if cfg!(target_os = "macos") {
                    "xcode-select --install"
                } else {
                    "https://clangd.llvm.org/installation"
                }
            }
            // Issue #423: perl-lsp is a Rust crate; `cargo install --locked`
            // builds it into cargo's bin directory (docs/design.md §8
            // "Perl" → "Setup とインストール").
            LspLanguage::Perl => "cargo install --locked perl-lsp",
        }
    }

    /// The command that updates this language's installed server to the newest version
    /// (docs/design.md §8 「入っている言語サーバーの更新」), run by `POST
    /// /api/lsp/{lang}/update` as a plain program + argument list like
    /// [`LspLanguage::install_command`]; its tool is [`LspLanguage::install_tool`]. `None` for a
    /// language serpiff does not update (Kotlin, Swift, Java, C++). Rust's takes the rustup
    /// channel (`stable`, `beta`, `nightly`, optionally with a host triple) the
    /// toolchain was installed from; without one (`None`) Rust has no update command.
    pub fn update_command(self, rust_channel: Option<&str>) -> Option<String> {
        Some(match self {
            LspLanguage::Go => "go install golang.org/x/tools/gopls@latest".to_string(),
            LspLanguage::TypeScript => "npm i -g typescript".to_string(),
            LspLanguage::Python => "uv tool upgrade ty".to_string(),
            LspLanguage::Perl => "cargo install --locked perl-lsp".to_string(),
            LspLanguage::CSharp => {
                "dotnet tool update --global roslyn-language-server --prerelease".to_string()
            }
            LspLanguage::Rust => format!("rustup update {}", rust_channel?),
            LspLanguage::Kotlin | LspLanguage::Swift | LspLanguage::Java | LspLanguage::Cpp => {
                return None;
            }
        })
    }

    /// The tool [`LspLanguage::install_command`] itself needs to already be
    /// on `PATH` to run at all — `"go"` / `"npm"` / `"rustup"` / `"dotnet"` / `"uv"` / `"cargo"` — for stage
    /// 2's "run this for me" flow to check before attempting it. `None` for
    /// Kotlin (Issue #245): its `install_command` is a compound shell
    /// command (`brew install ... && xattr ...`) that stage 2's plain
    /// program+argv spawn (no shell — `routes::lsp_install`'s own doc)
    /// couldn't run correctly even if it tried, and removing the
    /// quarantine attribute is a decision the reader should make themselves
    /// (docs/design.md §8 "Kotlin" → "Setup とインストール") — so this
    /// language has no "run it for me" story at all, and every caller of
    /// this method (`routes::lsp_install::install_plan`/`install`) must
    /// treat `None` as "nothing to probe/run", never as a language whose
    /// tool merely isn't installed. Java (Issue #269) and C++ (Issue #334) are `None` too (guidance only), and C# (Issue #335) is
    /// `Some("dotnet")` (`dotnet tool install`). Swift (Issue #246) is `None` too: its server comes with a whole
    /// toolchain, which isn't a one-command install serpiff can run for
    /// the reader (docs/design.md §8 "Swift"), so its `install_command` is
    /// guidance only.
    pub fn install_tool(self) -> Option<&'static str> {
        match self {
            LspLanguage::Go => Some("go"),
            LspLanguage::TypeScript => Some("npm"),
            LspLanguage::Rust => Some("rustup"),
            LspLanguage::Kotlin => None,
            LspLanguage::Swift => None,
            LspLanguage::Java => None,
            LspLanguage::CSharp => Some("dotnet"),
            LspLanguage::Python => Some("uv"),
            LspLanguage::Cpp => None,
            LspLanguage::Perl => Some("cargo"),
        }
    }

    /// Whether starting this language's server at all requires the
    /// session's worktree to be "trusted" first (docs/design.md §8 "信頼",
    /// Issue #164) — `true` for Rust, Kotlin, Swift, Java, C# and C++
    /// (Python's ty never runs Python, and Perl's perl-lsp only runs a fixed set of
    /// `perl -e` expressions, so they need none — §8 "Python" / "Perl" →
    /// "信頼"): rust-analyzer builds
    /// and runs build scripts and proc macros as part of ordinary indexing,
    /// kotlin-lsp's own Gradle import runs `settings.gradle(.kts)`/
    /// `build.gradle(.kts)` and downloads/runs the Gradle wrapper (Issue
    /// #245), and starting sourcekit-lsp evaluates the PR's `Package.swift`,
    /// fetches its dependencies, and builds and runs its macros and build
    /// plugins (Issue #246), jdtls's Gradle / Maven import runs the build
    /// (Issue #269), and Roslyn's project load evaluates MSBuild files, runs
    /// NuGet restore, analyzers and source generators (Issue #335), and clangd embeds the clang parser for the PR's sources and headers (Issue #334, docs/design.md §8 "C++" → "信頼") — either way, merely STARTING the language
    /// server against an untrusted PR's worktree can already execute code
    /// from that PR. gopls/tsc need no such gate (their own toolchain
    /// auto-fetches are checksummed/from official sources, and TypeScript
    /// 7's `tsc` doesn't load plugins) — see docs/design.md §8's "信頼"
    /// section for the full reasoning.
    pub fn requires_trust(self) -> bool {
        matches!(
            self,
            LspLanguage::Rust
                | LspLanguage::Kotlin
                | LspLanguage::Swift
                | LspLanguage::Java
                | LspLanguage::CSharp
                | LspLanguage::Cpp
        )
    }
}

/// The language `path` belongs to, per [`LspLanguage::matches`], or `None`
/// if no language in the table ([`LspLanguage::ALL`]) handles it at all
/// (Markdown, Rust, anything `serpiff_lang` doesn't even parse, ...).
pub fn language_for_path(path: &str) -> Option<LspLanguage> {
    LspLanguage::ALL.into_iter().find(|lang| lang.matches(path))
}

/// Whether `command` (`language`'s configured, possibly-bare server
/// command) is worth escalating to [`LspManager::install_target_dir`]'s
/// fallback directory at all (Issue #115/#130 stage 2): `true` only when
/// the ordinary `PATH` search alone doesn't already find it — an explicit
/// path, or a bare name already on `PATH`, never needs it. Shared by
/// [`LspManager::get`] (the real spawn path) and `serpiff-server`'s `GET
/// /api/setup` probe (`routes::setup::probe_language`), so the two can
/// never disagree about whether a language's server is already fine on
/// `PATH` or needs the fallback directory — [`LspManager::install_target_dir`]
/// (a `go env`/`npm prefix -g` subprocess call, cached but still real I/O)
/// is worth paying for only when this returns `true`.
///
/// Uses [`serpiff_lsp::command_is_on_path`], NOT
/// [`serpiff_lsp::resolve_command`] (Issue #130 stage 2 review, "s4"):
/// `resolve_command` is a deliberate no-op on every non-Windows platform
/// (Unix's own `execve` already resolves a bare name against `PATH`
/// correctly, so that crate never bothers checking itself there — see its
/// own module doc), which means it always reports a bare `command`
/// "unresolved" on Unix regardless of whether it's actually on `PATH` —
/// this function would otherwise return `true` UNCONDITIONALLY on Unix,
/// re-probing `go env`/`npm prefix -g` on every single cache-miss `get`
/// call even when the language server was right there on `PATH` the whole
/// time. `command_is_on_path` performs the real check on every platform.
pub fn language_needs_install_target_dir(_language: LspLanguage, command: &str) -> bool {
    // `_language` is unused now that the check itself is
    // `command_is_on_path` (which already treats a `.cmd` shim's mere
    // presence as "found" regardless of whether the caller would go on to
    // try resolving it as one — the same npm-shim-aware distinction
    // `resolve_command`'s own `resolve_npm_shim` flag used to make no
    // longer changes this function's answer). Kept in the signature so
    // every call site still names the language it's asking about, matching
    // `LspManager::install_target_dir`'s own.
    //
    // An explicit path (contains a separator) is never worth escalating —
    // it's already exactly what will be spawned, resolved or not.
    if command.contains('/') || command.contains('\\') {
        return false;
    }
    !serpiff_lsp::command_is_on_path(command)
}

/// Whether `path` is a Go source file — a case-sensitive `.go` check, kept
/// independent of `serpiff_lang::language_for`'s own (identical, as it
/// happens) Go dispatch: this one is purely about the LSP language table
/// (docs/design.md §8), which has nothing to say about e.g. Markdown or
/// Rust (both of which `serpiff_lang` parses declaration units for, but
/// neither of which has a language server).
fn is_go_path(path: &str) -> bool {
    path.ends_with(".go")
}

/// The build-file names [`has_kotlin_build_marker`] looks for directly under
/// a candidate directory (docs/design.md §8 "Kotlin" → "起動の設定"): any of
/// Gradle's three conventional top-level file names, or a Maven POM. Maven
/// itself is unmeasured (docs/design.md §8: "Maven は計測していない") — its
/// file is still recognized here so a Maven project gets its own
/// `workspaceFolders` entry instead of silently falling through to "直下 1
/// つ", even though kotlin-lsp's own handling of it beyond that point is
/// untested.
const KOTLIN_BUILD_FILE_NAMES: [&str; 4] = [
    "settings.gradle",
    "settings.gradle.kts",
    "build.gradle",
    "build.gradle.kts",
];

/// Whether `dir` directly contains a Gradle/Maven build file — see
/// [`KOTLIN_BUILD_FILE_NAMES`]'s own doc (`pom.xml` checked separately,
/// since it isn't part of that fixed list — Maven has just the one file
/// name, unlike Gradle's three interchangeable ones).
fn has_kotlin_build_marker(dir: &Path) -> bool {
    KOTLIN_BUILD_FILE_NAMES
        .iter()
        .any(|name| dir.join(name).is_file())
        || dir.join("pom.xml").is_file()
}

/// Whether `dir` (a candidate subdirectory, by its own `file_name`) should
/// be skipped entirely by [`kotlin_workspace_folders`]'s search — docs/design.md
/// §8 "Kotlin" → "起動の設定": "隠し・`build`・`node_modules`・`target` は
/// 見ない". A directory with no `file_name` at all (`/`, or a `..`-only
/// path — never produced by [`std::fs::read_dir`] in practice) is excluded
/// too, defensively.
fn is_excluded_kotlin_workspace_dir(dir: &Path) -> bool {
    match dir.file_name().and_then(|n| n.to_str()) {
        Some(name) => {
            name.starts_with('.') || name == "build" || name == "node_modules" || name == "target"
        }
        None => true,
    }
}

/// This worktree's immediate subdirectories, sorted by name for a
/// deterministic search order — [`std::fs::read_dir`] returns them in an
/// arbitrary (filesystem-dependent) order otherwise, which would make
/// [`kotlin_workspace_folders`]'s result (and so kotlin-lsp's own import
/// order) nondeterministic across otherwise-identical worktrees. Silently
/// empty if `dir` can't be read (never expected for a real worktree root,
/// but this is a best-effort scan, not a hard requirement — the caller
/// falls back to "直下 1 つ" regardless of why nothing was found).
fn kotlin_workspace_subdirs(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| path.is_dir() && !is_excluded_kotlin_workspace_dir(path))
        .collect();
    dirs.sort();
    dirs
}

/// The `workspaceFolders` kotlin-lsp should be told to import (docs/design.md
/// §8 "Kotlin" → "起動の設定", Issue #245): `root` itself if it directly has
/// a Gradle/Maven build file; otherwise every subdirectory up to 2 levels
/// down that has one, never descending further under a directory that
/// already matched (excluding hidden directories, `build`, `node_modules`,
/// `target` at both levels); `root` itself again if NONE of that finds
/// anything at all (kotlin-lsp then reports that folder `BLOCKED`, and
/// `didOpen`ed files still resolve on their own — docs/design.md §8's own
/// measurements). Always returns at least one folder.
///
/// Ordered SHALLOW FIRST (review fix b3, 2026-09-29): every depth-1 match
/// (sorted by name) comes before any depth-2 match (grouped by their own
/// depth-1 parent's sorted order) — "浅い順に". A single pass that appends
/// each `level1` iteration's own matches as it goes would instead interleave
/// by WHICH level-1 subtree happened to sort first (e.g. a depth-2 match
/// under `alpha` would land ahead of a depth-1 match at `zeta`), which is
/// not what "shallow first" means.
fn kotlin_workspace_folders(root: &Path) -> Vec<PathBuf> {
    if has_kotlin_build_marker(root) {
        return vec![root.to_path_buf()];
    }
    let mut depth1_matches = Vec::new();
    let mut depth2_matches = Vec::new();
    for level1 in kotlin_workspace_subdirs(root) {
        if has_kotlin_build_marker(&level1) {
            depth1_matches.push(level1);
            continue;
        }
        for level2 in kotlin_workspace_subdirs(&level1) {
            if has_kotlin_build_marker(&level2) {
                depth2_matches.push(level2);
            }
        }
    }
    let mut found = depth1_matches;
    found.extend(depth2_matches);
    if found.is_empty() {
        vec![root.to_path_buf()]
    } else {
        found
    }
}

/// Gradle daemon idle timeout (ms) passed to kotlin-lsp's JVM through
/// `IJ_JAVA_OPTIONS` (docs/design.md §8 "Kotlin" → "起動の設定", Issue #265).
/// The daemon kotlin-lsp's Gradle import starts may be reused by the user's
/// own `./gradlew`, so serpiff doesn't kill it; it just lets it end by itself
/// soon after the import. The IntelliJ-only `IJ_JAVA_OPTIONS` is used rather
/// than `JAVA_TOOL_OPTIONS`, which every JVM (the daemon's included) would
/// inherit.
const KOTLIN_GRADLE_IDLE_TIMEOUT_OPTION: &str = "-Dorg.gradle.daemon.idletimeout=60000";

/// Adds `IJ_JAVA_OPTIONS` to `lsp_config.extra_env` given the one in
/// serpiff's own environment (`existing`, the result of
/// `std::env::var("IJ_JAVA_OPTIONS")`, passed in so a test needs no
/// process-wide environment change): that value followed by
/// [`KOTLIN_GRADLE_IDLE_TIMEOUT_OPTION`], or just the option when it is unset
/// or blank. Nothing is added when it already sets
/// `org.gradle.daemon.idletimeout` or isn't UTF-8 — the inherited value is
/// then used as is.
fn apply_kotlin_ij_java_options(
    lsp_config: &mut LspConfig,
    existing: std::result::Result<String, std::env::VarError>,
) {
    let value = match existing {
        Err(std::env::VarError::NotUnicode(_)) => return,
        Err(std::env::VarError::NotPresent) => KOTLIN_GRADLE_IDLE_TIMEOUT_OPTION.to_string(),
        Ok(value) => match value.trim() {
            "" => KOTLIN_GRADLE_IDLE_TIMEOUT_OPTION.to_string(),
            value if value.contains("org.gradle.daemon.idletimeout") => return,
            value => format!("{value} {KOTLIN_GRADLE_IDLE_TIMEOUT_OPTION}"),
        },
    };
    lsp_config
        .extra_env
        .push(("IJ_JAVA_OPTIONS".to_string(), value));
}

/// How many directory levels below the worktree root
/// [`adopted_swift_package`] looks for a `Package.swift` (docs/design.md §8
/// "Swift" → "起動の設定").
const SWIFT_PACKAGE_SEARCH_DEPTH: usize = 4;

/// Directory names [`adopted_swift_package`]'s search never descends into
/// (compared ignoring ASCII case — macOS's default filesystem does too, so
/// `Build/` is `build/`): other projects' checkouts or build output rather
/// than the PR's own package — `node_modules`, `build`, `target`,
/// CocoaPods' `Pods`, `Carthage`, Xcode's `SourcePackages` (SwiftPM
/// checkouts, `Package.swift` included) and `DerivedData`. Hidden
/// directories (`.build`, `.git`, `.swiftpm`, …) are skipped too.
const SWIFT_SEARCH_EXCLUDED_DIRS: [&str; 7] = [
    "node_modules",
    "build",
    "target",
    "Pods",
    "Carthage",
    "SourcePackages",
    "DerivedData",
];

/// Whether [`adopted_swift_package`]'s search skips `name` (a
/// subdirectory's own file name) — see [`SWIFT_SEARCH_EXCLUDED_DIRS`].
fn is_excluded_swift_search_dir(name: &str) -> bool {
    name.starts_with('.')
        || SWIFT_SEARCH_EXCLUDED_DIRS
            .iter()
            .any(|excluded| name.eq_ignore_ascii_case(excluded))
}

/// `dir`'s subdirectories a project search (the Swift package search and
/// [`roslyn_project_open`]) descends into, sorted by name — real directories
/// only (`file_type` doesn't follow symlinks, so a link can't lead the
/// search out of the worktree or into a loop), minus the ones `is_excluded`
/// names. Silently empty if `dir` can't be read (a best-effort scan).
fn search_subdirs(dir: &Path, is_excluded: fn(&str) -> bool) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| !is_excluded(name))
        })
        .map(|entry| entry.path())
        .collect();
    dirs.sort();
    dirs
}

/// The one SwiftPM package a Swift session is started for (docs/design.md
/// §8 "Swift" → "起動の設定"): `root` itself if it has a `Package.swift`;
/// otherwise the SHALLOWEST directory below it that has one (up to
/// [`SWIFT_PACKAGE_SEARCH_DEPTH`] levels, breadth first, by name within a
/// level, skipping [`is_excluded_swift_search_dir`]) — not necessarily the
/// package the PR touches; `None` if there is none.
///
/// Only ONE package, even when several exist: `--scratch-path` is a single
/// directory for the whole process, and two packages sharing it break
/// (measured: the second package answers `null`, or `definition` jumps
/// into the first package's same-named module). Dropping `--scratch-path`
/// would put `.build/` into the worktree, which an external worktree must
/// never get (§1). The others' files are kept away from sourcekit-lsp by
/// [`SwiftPackageScope::not_served_reason`].
fn adopted_swift_package(root: &Path) -> Option<PathBuf> {
    if root.join("Package.swift").is_file() {
        return Some(root.to_path_buf());
    }
    let mut level = vec![root.to_path_buf()];
    for _ in 0..SWIFT_PACKAGE_SEARCH_DEPTH {
        let mut next = Vec::new();
        for dir in &level {
            next.extend(search_subdirs(dir, is_excluded_swift_search_dir));
        }
        if let Some(package) = next.iter().find(|dir| dir.join("Package.swift").is_file()) {
            return Some(package.clone());
        }
        level = next;
    }
    None
}

/// The nearest directory at or above `path`'s own directory, up to and
/// including `root`, that has a `Package.swift` — the package the file at
/// `path` (relative to `root`, or absolute) belongs to. `None` for a file
/// in no package, or outside `root` — including an absolute path spelled
/// differently from `root` (a symlink, other casing): no normalization is
/// done, so such a path counts as "in no package" and is sent.
fn nearest_swift_package(root: &Path, path: &Path) -> Option<PathBuf> {
    let file = root.join(path);
    for dir in file.parent()?.ancestors() {
        if !dir.starts_with(root) {
            return None;
        }
        if dir.join("Package.swift").is_file() {
            return Some(dir.to_path_buf());
        }
        if dir == root {
            return None;
        }
    }
    None
}

/// A Swift session's package choice (docs/design.md §8 "Swift" → "起動の
/// 設定"), shared by the two closures [`LspManager::apply_swift_launch_settings`]
/// hands `serpiff_lsp`: [`Self::workspace_folders`] re-picks the package
/// on every spawn, [`Self::not_served_reason`] then checks each request against the
/// package that spawn picked.
struct SwiftPackageScope {
    root: PathBuf,
    /// [`adopted_swift_package`]'s answer at the latest spawn.
    adopted: Mutex<Option<PathBuf>>,
    /// Whether the latest spawn is in the Xcode mode ([`SwiftLaunch`]): there
    /// is no adopted package, no `workspaceFolders`, and every request is sent.
    xcode: std::sync::atomic::AtomicBool,
}

impl SwiftPackageScope {
    fn new(root: PathBuf) -> Self {
        SwiftPackageScope {
            root,
            adopted: Mutex::new(None),
            xcode: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// Records the mode the next spawn is in.
    fn set_xcode(&self, xcode: bool) {
        self.xcode.store(xcode, Ordering::SeqCst);
        if xcode {
            *self.adopted.lock().unwrap() = None;
        }
    }

    /// `initialize`'s `workspaceFolders`: `[root, package]` when the
    /// adopted package is below `root` — with only `rootUri`, sourcekit-lsp
    /// finds no SwiftPM workspace there (measured: `workspace/synchronize`
    /// answers at once, and the first file opened answers `-32001 No
    /// language service` or `null`). Empty (the field is omitted, exactly
    /// as before this existed) when `root` is the package or there is none.
    fn workspace_folders(&self) -> Vec<PathBuf> {
        if self.xcode.load(Ordering::SeqCst) {
            return Vec::new();
        }
        let adopted = adopted_swift_package(&self.root);
        *self.adopted.lock().unwrap() = adopted.clone();
        match adopted {
            Some(package) if package != self.root => vec![self.root.clone(), package],
            _ => Vec::new(),
        }
    }

    /// Why a request for `path` is NOT sent to sourcekit-lsp, or `None` when
    /// it is. It is not sent only for a file of a package other than the
    /// adopted one (a nested one under it included) — `didOpen` would make
    /// sourcekit-lsp load that package into the same scratch (see
    /// [`adopted_swift_package`]). A file in no package is sent, and so is
    /// everything when no package was adopted (then the first package
    /// sourcekit-lsp finds on its own has the scratch to itself, as before).
    /// The reason is the adopted package's path relative to the worktree
    /// (`/`-separated, `.` for the worktree itself): the `reason` of
    /// `Error::NotServed` (docs/design.md §8 "出ない理由を見せる", Issue #281).
    fn not_served_reason(&self, path: &Path) -> Option<String> {
        if self.xcode.load(Ordering::SeqCst) {
            return None;
        }
        let adopted = self.adopted.lock().unwrap().clone()?;
        match nearest_swift_package(&self.root, path) {
            Some(package) if package != adopted => {}
            _ => return None,
        }
        let relative = adopted.strip_prefix(&self.root).unwrap_or(&adopted);
        let parts: Vec<String> = relative
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        Some(if parts.is_empty() {
            ".".to_string()
        } else {
            parts.join("/")
        })
    }
}

/// A Swift session's choice of mode on every spawn (docs/design.md §8
/// "Swift"), the `LspConfig::launch_resolver` of
/// [`LspManager::apply_swift_launch_settings`].
struct SwiftLaunch {
    root: PathBuf,
    /// The SwiftPM mode's `--scratch-path`.
    scratch_dir: PathBuf,
    /// The Xcode mode's directory (DerivedData, build log, database).
    xcode_data_dir: PathBuf,
    /// `xcode-select` / `xcodebuild` (replaced in tests).
    xcode_tools: xcode::Tools,
    /// The ledger the build's processes are noted in
    /// ([`LspManager::orphan_ledger`]).
    orphan_ledger: Option<Arc<serpiff_lsp::orphans::OrphanLedger>>,
    package_scope: Arc<SwiftPackageScope>,
}

impl SwiftLaunch {
    /// The Xcode mode when the worktree has an Xcode project
    /// ([`xcode::find_project`], even if a `Package.swift` is at the root
    /// too), else the SwiftPM mode. Synchronous: it walks the worktree, so
    /// the caller runs it on a blocking thread.
    fn resolve(&self) -> serpiff_lsp::Launch {
        match xcode::find_project(&self.root) {
            Some(project) => {
                self.package_scope.set_xcode(true);
                // Without Xcode nothing is built: `Failed` at once, with the
                // reason the web recognizes.
                if let Err(reason) = xcode::check_xcode(&self.xcode_tools) {
                    return serpiff_lsp::Launch::Fail(reason);
                }
                let mut build =
                    xcode::Build::new(project, self.root.clone(), self.xcode_data_dir.clone());
                build.tools = self.xcode_tools.clone();
                build.ledger = self.orphan_ledger.clone();
                serpiff_lsp::Launch::AfterPreparation(Box::pin(xcode::prepare(build)))
            }
            None => {
                self.package_scope.set_xcode(false);
                serpiff_lsp::Launch::Now(vec![
                    "--scratch-path".to_string(),
                    self.scratch_dir.to_string_lossy().into_owned(),
                ])
            }
        }
    }
}

/// How many directory levels below the worktree root [`roslyn_project_open`]
/// looks for `.csproj` files (docs/design.md §8 "C#" → "起動の設定"): the same
/// as [`SWIFT_PACKAGE_SEARCH_DEPTH`] — `src/Foo/Foo.csproj` and
/// `tests/Foo.Tests/Foo.Tests.csproj` are 2, a nested `src/Libs/Foo/Bar/`
/// layout still fits in 4.
const CSHARP_PROJECT_SEARCH_DEPTH: usize = 4;

/// From this many `.csproj` files on, [`roslyn_project_open`] logs a warning
/// (it still opens all of them).
const CSHARP_PROJECT_WARN_COUNT: usize = 100;

/// Directory names [`roslyn_project_open`]'s search never descends into
/// (compared ignoring ASCII case, like [`SWIFT_SEARCH_EXCLUDED_DIRS`]): build
/// output, restored packages and other tools' output — `bin` / `obj`,
/// `node_modules`, and MSBuild's own `artifacts`. Hidden directories are
/// skipped too.
const CSHARP_SEARCH_EXCLUDED_DIRS: [&str; 4] = ["bin", "obj", "node_modules", "artifacts"];

/// Whether [`roslyn_project_open`]'s search skips `name` (a subdirectory's
/// own file name) — see [`CSHARP_SEARCH_EXCLUDED_DIRS`].
fn is_excluded_csharp_search_dir(name: &str) -> bool {
    name.starts_with('.')
        || CSHARP_SEARCH_EXCLUDED_DIRS
            .iter()
            .any(|excluded| name.eq_ignore_ascii_case(excluded))
}

/// Whether `name` ends in `extension` (given with its leading `.`), ignoring
/// ASCII case.
fn has_extension_ignoring_case(name: &str, extension: &str) -> bool {
    name.len() > extension.len()
        && name.is_char_boundary(name.len() - extension.len())
        && name[name.len() - extension.len()..].eq_ignore_ascii_case(extension)
}

/// Where a spawn's synthesized Unity `.csproj` files go and where the Unity
/// editors are looked for (docs/design.md §8 "C#" → "Unity のプロジェクト").
#[derive(Debug, Clone)]
struct UnityContext {
    /// The session's MSBuild `ArtifactsPath`
    /// ([`LspManager::roslyn_artifacts_dir`]); the files go to
    /// `<artifacts_dir>/unity/<n>/Assembly-CSharp-<n>.csproj`.
    artifacts_dir: PathBuf,
    locations: unity::UnityLocations,
}

/// What a C# session tells Roslyn to load (docs/design.md §8 "C#" → "起動の
/// 設定", Issue #335; "Unity のプロジェクト", Issue #715), picked afresh on
/// every spawn:
/// - u-a. `root` itself is a Unity project → only its synthesized `.csproj`
///   → `project/open` (the repository's own `.sln` / `.csproj` are not used);
/// - c-a. the first solution file directly under `root` by name (`.slnx` /
///   `.sln`; `.slnf` is not counted) → `solution/open`;
/// - c-b. otherwise every `.csproj` below `root` (up to
///   [`CSHARP_PROJECT_SEARCH_DEPTH`] levels, skipping
///   [`is_excluded_csharp_search_dir`], never following a symbolic link) →
///   `project/open`; a Unity project found on the way is not descended into
///   and contributes its synthesized `.csproj` instead;
/// - c-c. otherwise `None`: nothing is sent, and the files that get
///   `didOpen`ed are served on their own.
///
/// The plan's warning is `unity_editor_missing` when a Unity project's editor
/// version is not installed (the first such project's version).
///
/// Synchronous (plain `std::fs`; the caller runs it on a blocking thread).
/// Best-effort: a directory that can't be read counts as empty.
fn roslyn_project_open(root: &Path, unity_context: &UnityContext) -> serpiff_lsp::ProjectOpenPlan {
    // Rebuilt on every start: a previous start's files go, also when this
    // one has no Unity project.
    let _ = std::fs::remove_dir_all(unity_context.artifacts_dir.join("unity"));
    let mut unity = UnityProjects::new(unity_context);
    if unity::is_unity_project(root) {
        let open = unity
            .synthesize(root)
            .map(|csproj| serpiff_lsp::ProjectOpen::Projects(vec![csproj]));
        return serpiff_lsp::ProjectOpenPlan {
            open,
            warning: unity.warning(),
        };
    }

    let mut solutions: Vec<PathBuf> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_file()))
        .filter(|entry| {
            entry.file_name().to_str().is_some_and(|name| {
                has_extension_ignoring_case(name, ".slnx")
                    || has_extension_ignoring_case(name, ".sln")
            })
        })
        .map(|entry| entry.path())
        .collect();
    solutions.sort();
    if let Some(solution) = solutions.into_iter().next() {
        return Some(serpiff_lsp::ProjectOpen::Solution(solution)).into();
    }

    // Breadth first like the Swift package search (same subdirectory rule,
    // [`search_subdirs`]); every level's `.csproj` files, by name.
    let mut projects: Vec<PathBuf> = Vec::new();
    let mut level = vec![root.to_path_buf()];
    for depth in 0..=CSHARP_PROJECT_SEARCH_DEPTH {
        let mut next = Vec::new();
        for dir in &level {
            if depth > 0 && unity::is_unity_project(dir) {
                projects.extend(unity.synthesize(dir));
                continue;
            }
            let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|t| t.is_file()))
                .filter(|entry| {
                    entry
                        .file_name()
                        .to_str()
                        .is_some_and(|name| has_extension_ignoring_case(name, ".csproj"))
                })
                .map(|entry| entry.path())
                .collect();
            files.sort();
            projects.extend(files);
            if depth < CSHARP_PROJECT_SEARCH_DEPTH {
                next.extend(search_subdirs(dir, is_excluded_csharp_search_dir));
            }
        }
        level = next;
    }
    // No upper limit: cutting the list would leave the files of the projects
    // that are not opened unresolved without a word (docs/design.md §8 "C#").
    if projects.len() > CSHARP_PROJECT_WARN_COUNT {
        tracing::warn!(
            count = projects.len(),
            "lsp: opening a lot of C# projects with project/open (no solution file in the worktree root)"
        );
    }
    serpiff_lsp::ProjectOpenPlan {
        open: (!projects.is_empty()).then_some(serpiff_lsp::ProjectOpen::Projects(projects)),
        warning: unity.warning(),
    }
}

/// The Unity projects one [`roslyn_project_open`] run synthesizes a `.csproj`
/// for (docs/design.md §8 "C#" → "Unity のプロジェクト"): numbers them in the
/// order found and remembers the first missing editor for the warning.
struct UnityProjects<'a> {
    context: &'a UnityContext,
    next: usize,
    missing_editor: Option<String>,
}

impl<'a> UnityProjects<'a> {
    fn new(context: &'a UnityContext) -> Self {
        UnityProjects {
            context,
            next: 0,
            missing_editor: None,
        }
    }

    /// Writes the `.csproj` of the Unity project at `project` (`None` when it
    /// can't be written: that project is not opened).
    fn synthesize(&mut self, project: &Path) -> Option<PathBuf> {
        let unity_dir = self.context.artifacts_dir.join("unity");
        let index = self.next;
        self.next += 1;
        let done = unity::synthesize(project, &unity_dir, index, &self.context.locations)?;
        if self.missing_editor.is_none() {
            self.missing_editor = done.missing_editor;
        }
        Some(done.csproj)
    }

    fn warning(&self) -> Option<serpiff_lsp::LspWarning> {
        self.missing_editor
            .as_ref()
            .map(|version| serpiff_lsp::LspWarning {
                kind: serpiff_lsp::LspWarningKind::UnityEditorMissing,
                reason: Some(format!("Unity {version} isn't installed")),
                java_version: None,
            })
    }
}

/// Configuration for [`LspManager`], built from `config.toml`'s `[lsp]`
/// table (see `crate::config::LspConfigToml`) by the server. `go`/
/// `typescript` reuse `crate::config::LspServerConfig` directly (rather
/// than a second, `LspManager`-private type with the exact same fields) —
/// n3 review fix, 2026-09-26: the two used to be separate types purely to
/// keep this module from depending on `crate::config`, but they never
/// actually differed in shape, so that split was duplication without a
/// payoff; both live in this same crate, so the dependency costs nothing.
#[derive(Debug, Clone)]
pub struct LspManagerConfig {
    /// The global switch — `crate::config::LspConfigToml::enabled`. `false`
    /// turns every language off, regardless of its own `enabled`.
    pub enabled: bool,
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
    /// `crate::config::Config::cargo_target_root` — the base directory
    /// [`LspManager::get`] shares a Rust session's `CARGO_TARGET_DIR`
    /// under, one subdirectory per [`crate::store::RepoId`] (docs/design.md
    /// §8 "起動の設定", Issue #164). Unused by any other language.
    pub cargo_target_root: PathBuf,
    /// `crate::config::Config::kotlin_lsp_root` — the base directory
    /// [`LspManager::apply_launch_settings`] gives kotlin-lsp its own
    /// `--system-path=<...>/<session_id>` cache under, one subdirectory per
    /// [`crate::store::SessionId`] (docs/design.md §8 "Kotlin" → "起動の設定",
    /// Issue #245 — the PER-SESSION analogue of [`Self::cargo_target_root`],
    /// which is shared per-REPOSITORY instead: kotlin-lsp's own cache
    /// doesn't get any faster shared across worktrees, unlike Rust's
    /// `target/`, so sharing it would only mean one session's cache getting
    /// evicted by another's). Unused by any other language.
    pub kotlin_system_path_root: PathBuf,
    /// `crate::config::Config::swiftpm_scratch_root` — the base directory
    /// a Swift session's `--scratch-path` lives under, one subdirectory per
    /// SESSION (docs/design.md §8 "Swift" → "起動の設定", Issue #246).
    /// Unused by any other language.
    pub swiftpm_scratch_root: PathBuf,
    /// `crate::config::Config::jdtls_data_root` — the base directory a Java
    /// session's jdtls `-data <...>/<session_id>` lives under, one
    /// subdirectory per SESSION (docs/design.md §8 "Java" → "起動の設定",
    /// Issue #269; the same shape as [`Self::kotlin_system_path_root`]).
    /// Unused by any other language.
    pub jdtls_data_root: PathBuf,
    /// `crate::config::Config::roslyn_artifacts_root` — the base directory a
    /// C# session's MSBuild `ArtifactsPath` `<...>/<session_id>` lives under,
    /// one subdirectory per SESSION (docs/design.md §8 "C#" → "起動の設定",
    /// Issue #335). Unused by any other language.
    pub roslyn_artifacts_root: PathBuf,
    /// `crate::config::Config::clangd_data_root` — the base directory a C++
    /// session's `--compile-commands-dir` `<...>/<session_id>` lives under, one
    /// subdirectory per SESSION (docs/design.md §8 "C++" → "起動の設定", Issue
    /// #334). Unused by any other language.
    pub clangd_data_root: PathBuf,
    /// `crate::config::Config::xcode_data_root` — the base directory a Swift
    /// session's Xcode-project build (`dd/`, `build.log`,
    /// `compile_commands.json`) lives under, one subdirectory per SESSION
    /// (docs/design.md §8 "Swift" → "Xcode のプロジェクト", Issue #276).
    /// Unused by any other language, and by Swift without an Xcode project.
    pub xcode_data_root: PathBuf,
    /// `crate::config::Config::lsp_orphans_root` — where the manager's
    /// ledger of language-server processes that a next start must be able to
    /// kill is kept (docs/design.md §8 "止めるときの子プロセス", Issue #622).
    pub lsp_orphans_root: PathBuf,
}

/// The `initializationOptions` that point ty at the original repository's
/// virtual environment (docs/design.md §8 "Python" → "起動の設定"): only when
/// the worktree has no `.venv` of its own and `origin_repo` (the original
/// repository of a MANAGED session; `None` for an external one) has a
/// `.venv/pyvenv.cfg`. ty finds a `.venv` directly under the worktree by
/// itself (reading `pyvenv.cfg`, never running Python), so nothing is passed
/// then.
fn python_environment_options(
    worktree: &Path,
    origin_repo: Option<&Path>,
) -> Option<serde_json::Value> {
    let origin = origin_repo?;
    if worktree.join(".venv").exists() {
        return None;
    }
    let venv = origin.join(".venv");
    if !venv.join("pyvenv.cfg").is_file() {
        return None;
    }
    Some(serde_json::json!({
        "configuration": {"environment": {"python": venv.to_string_lossy()}},
    }))
}

/// docs/design.md §8 "Python" → "起動の設定" (Issue #333): ty needs no
/// readiness signal and no `didOpen`; `VIRTUAL_ENV` and `CONDA_PREFIX` (ty
/// uses the latter as a venv too, measured) are always removed from
/// its environment (the venv of the shell serpiff was started from must not
/// leak into the reviewed project), and the original repository's `.venv` is
/// handed over when the worktree has none ([`python_environment_options`]).
fn apply_python_launch_settings(lsp_config: &mut LspConfig, origin_repo: Option<&Path>) {
    lsp_config.remove_env = vec!["VIRTUAL_ENV".to_string(), "CONDA_PREFIX".to_string()];
    lsp_config.initialization_options = python_environment_options(&lsp_config.root, origin_repo);
}

/// Environment variables Perl's launch settings always remove from perl-lsp's
/// environment (docs/design.md §8 "Perl" → "起動の設定"): `PERL5OPT` can load
/// arbitrary code (`-Mfoo`, `-Ilib`) and `PERL_USE_UNSAFE_INC` puts `.` on
/// `@INC`. perl-lsp runs `perl` with the worktree as its cwd, so either could
/// make that `perl` read the PR's own files.
const PERL_REMOVED_ENV: [&str; 2] = ["PERL5OPT", "PERL_USE_UNSAFE_INC"];

/// Cleans a `PERL5LIB` / `PERLLIB` value (docs/design.md §8 "Perl" → "起動の
/// 設定"): split on the platform's path-list separator, drop every relative
/// element (an empty one included: it means the current directory, which is
/// the worktree), keep the absolute ones in order. `None` when nothing is
/// left, so the variable is removed altogether.
fn sanitize_perl_path_list(value: &std::ffi::OsStr) -> Option<std::ffi::OsString> {
    let kept: Vec<PathBuf> = std::env::split_paths(value)
        .filter(|path| path.is_absolute())
        .collect();
    if kept.is_empty() {
        return None;
    }
    std::env::join_paths(kept).ok()
}

/// `PERL5LIB` for perl-lsp: the cleaned `current` value
/// ([`sanitize_perl_path_list`]) with the original repository's
/// `local/lib/perl5` put first when `origin_repo` is given (a MANAGED
/// session), the worktree has no `local/lib/perl5` of its own and the
/// repository does (docs/design.md §8 "Perl" → "起動の設定": the
/// dependencies a Carton user installed there; added AFTER the cleaning, since
/// it is an absolute path serpiff chose). When the variable is created here
/// (nothing inherited), the cleaned `perllib` elements follow, because perl
/// does not read `PERLLIB` once `PERL5LIB` is defined. `None` removes the
/// variable.
fn perl5lib_value(
    worktree: &Path,
    origin_repo: Option<&Path>,
    current: Option<&std::ffi::OsStr>,
    perllib: Option<&std::ffi::OsStr>,
) -> Option<std::ffi::OsString> {
    let mut paths: Vec<PathBuf> = current
        .and_then(sanitize_perl_path_list)
        .map(|value| std::env::split_paths(&value).collect())
        .unwrap_or_default();
    let inherited = !paths.is_empty();
    if let Some(origin) = origin_repo {
        let local = Path::new("local").join("lib").join("perl5");
        let origin_local = origin.join(&local);
        if !worktree.join(&local).exists() && origin_local.is_dir() {
            paths.insert(0, origin_local);
            // perl ignores PERLLIB once PERL5LIB is defined: when serpiff
            // creates PERL5LIB itself, the cleaned PERLLIB moves behind it.
            if !inherited {
                paths.extend(
                    perllib
                        .and_then(sanitize_perl_path_list)
                        .map(|value| std::env::split_paths(&value).collect::<Vec<_>>())
                        .unwrap_or_default(),
                );
            }
        }
    }
    if paths.is_empty() {
        return None;
    }
    std::env::join_paths(paths).ok()
}

/// docs/design.md §8 "Perl" → "起動の設定" (Issue #423): perl-lsp needs no
/// readiness signal (`initialize` returning is ready) but wants `didOpen`
/// (`languageId: "perl"`); `PERL5OPT` and `PERL_USE_UNSAFE_INC` are removed
/// from its environment, `PERL5LIB` / `PERLLIB` lose their relative elements
/// ([`sanitize_perl_path_list`]), and `PERL5LIB` gets the original
/// repository's `local/lib/perl5` first when the worktree has none
/// ([`perl5lib_value`]).
fn apply_perl_launch_settings(lsp_config: &mut LspConfig, origin_repo: Option<&Path>) {
    apply_perl_environment(
        lsp_config,
        origin_repo,
        std::env::var_os("PERL5LIB").as_deref(),
        std::env::var_os("PERLLIB").as_deref(),
    );
    lsp_config.open_documents_language_id = Some("perl".to_string());
}

/// The environment half of [`apply_perl_launch_settings`], with the inherited
/// `PERL5LIB` / `PERLLIB` values passed in (so a test needs no process-wide
/// environment change).
fn apply_perl_environment(
    lsp_config: &mut LspConfig,
    origin_repo: Option<&Path>,
    perl5lib: Option<&std::ffi::OsStr>,
    perllib: Option<&std::ffi::OsStr>,
) {
    lsp_config.remove_env = PERL_REMOVED_ENV.iter().map(|s| s.to_string()).collect();
    lsp_config.remove_env.push("PERL5LIB".to_string());
    lsp_config.remove_env.push("PERLLIB".to_string());
    let values = [
        (
            "PERL5LIB",
            perl5lib_value(&lsp_config.root, origin_repo, perl5lib, perllib),
        ),
        ("PERLLIB", perllib.and_then(sanitize_perl_path_list)),
    ];
    for (key, value) in values {
        if let Some(value) = value {
            lsp_config
                .extra_env
                .push((key.to_string(), value.to_string_lossy().into_owned()));
        }
    }
}

/// One session's cached [`LspServer`] for one language, plus a logical
/// "last used" tick — used by [`LspManager::get`] to decide which to evict
/// once that language's [`LspServerConfig::max_servers`] is reached.
///
/// A monotonically increasing counter (bumped by [`LspManager::next_tick`],
/// shared across every language — only ever compared against other entries
/// of the SAME language's own map, so sharing the counter doesn't let one
/// language's traffic skew another's LRU order), not a wall-clock
/// [`std::time::Instant`]: two calls to `get` in quick succession (as in a
/// test, or two requests handled concurrently) can otherwise land on the
/// same `Instant` on a platform with a coarse clock, making eviction's
/// `min_by_key` pick between them arbitrarily (whichever a randomized
/// `HashMap` iteration order happens to visit first) instead of honoring
/// actual call order.
struct Entry {
    server: Arc<LspServer>,
    /// The root the server was built for: an entry asked for with another
    /// root (the session's worktree changed hands, docs/design.md §42) is
    /// stopped and built again.
    root: PathBuf,
    last_used: u64,
}

/// Which worktree a session's language server looks at (docs/design.md §28
/// "LSP"): the session's own (`Head`) or the managed worktree of one commit
/// of the Commits view (`Commit`). The pair `(session, scope)` is the key of
/// [`LanguageState::servers`], so the two never share a server — and both
/// count against the same [`LspServerConfig::max_servers`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LspScope {
    Head,
    Commit,
}

impl LspScope {
    /// The name of a per-session directory under one of the manager's
    /// roots (kotlin's system-path, SwiftPM's scratch, jdtls's `-data`,
    /// Roslyn's artifacts, clangd's data): `<session id>` for `Head`,
    /// `<session id>-commit` for `Commit`.
    fn dir_name(self, session: SessionId) -> String {
        match self {
            LspScope::Head => session.0.to_string(),
            LspScope::Commit => format!("{}-commit", session.0),
        }
    }
}

/// One language's share of [`LspManager`]'s state: its own servers map
/// (a session's LRU eviction never crosses language lines — docs/design.md
/// §8's per-language `max_servers`) and its own resolved settings.
struct LanguageState {
    servers: Mutex<HashMap<(SessionId, LspScope), Entry>>,
    max_servers: usize,
    enabled: bool,
    command: String,
    args: Vec<String>,
}

impl LanguageState {
    /// Builds a `LanguageState` from `config`, clamping `max_servers` to at
    /// least 1 — see [`LspServerConfig::max_servers`]'s own doc for why 0
    /// would otherwise defeat caching entirely instead of behaving like "no
    /// server ever" (that's what `enabled` is for).
    fn new(config: &LspServerConfig) -> Self {
        LanguageState {
            servers: Mutex::new(HashMap::new()),
            max_servers: config.max_servers.max(1),
            enabled: config.enabled,
            command: config.command.clone(),
            args: config.args.clone(),
        }
    }
}

/// [`LspManager`]'s state for every language in the table, as a fixed pair
/// of fields rather than a `HashMap<LspLanguage, LanguageState>` — n3
/// review fix, 2026-09-26: [`LspLanguage::ALL`] is a small, closed,
/// compile-time-known set (currently 2), so a plain `match` in
/// [`LanguageStates::get`] is both simpler than hashing/lookup and
/// statically exhaustive — there is no `HashMap::get` `Option` to `.expect()`
/// away, because every language always has an entry by construction.
struct LanguageStates {
    go: LanguageState,
    typescript: LanguageState,
    rust: LanguageState,
    kotlin: LanguageState,
    swift: LanguageState,
    java: LanguageState,
    csharp: LanguageState,
    python: LanguageState,
    cpp: LanguageState,
    perl: LanguageState,
}

impl LanguageStates {
    fn get(&self, language: LspLanguage) -> &LanguageState {
        match language {
            LspLanguage::Go => &self.go,
            LspLanguage::TypeScript => &self.typescript,
            LspLanguage::Rust => &self.rust,
            LspLanguage::Kotlin => &self.kotlin,
            LspLanguage::Swift => &self.swift,
            LspLanguage::Java => &self.java,
            LspLanguage::CSharp => &self.csharp,
            LspLanguage::Python => &self.python,
            LspLanguage::Cpp => &self.cpp,
            LspLanguage::Perl => &self.perl,
        }
    }
}

/// Removes one per-session directory (`what` names it in the log) once every
/// server of the session has stopped — [`LspManager::stop`]'s cleanup for
/// kotlin-lsp's `--system-path`, SwiftPM's `--scratch-path` and jdtls's
/// `-data` (docs/design.md §8: "セッション削除でそのディレクトリを消す（失敗は
/// ログだけ）"). A directory that was never created is fine; any other
/// failure is only logged — a stray leftover cache directory isn't worth
/// failing session deletion over.
async fn remove_session_dir(dir: &Path, what: &str) {
    match tokio::fs::remove_dir_all(dir).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            tracing::warn!(
                dir = %dir.display(),
                error = %e,
                "lsp: failed to remove a session's {what} directory"
            );
        }
    }
}

/// Removes every `<root>/<session id>` and `<root>/<session id>-commit`
/// directory whose session isn't in
/// `live` — [`LspManager::remove_orphan_scratch`]'s per-root sweep. `what`
/// only names the directories in the log.
fn remove_orphan_session_dirs(
    root: &Path,
    live: &std::collections::HashSet<SessionId>,
    what: &str,
) {
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
        Err(e) => {
            tracing::warn!(dir = ?root, error = %e, "failed to list {what} directories");
            return;
        }
    };
    for entry in entries.flatten() {
        // `<id>` (head) or `<id>-commit` (docs/design.md §28 "LSP").
        let Some(id) = entry.file_name().to_str().and_then(|name| {
            name.strip_suffix("-commit")
                .unwrap_or(name)
                .parse::<i64>()
                .ok()
        }) else {
            continue;
        };
        if live.contains(&SessionId(id)) {
            continue;
        }
        if let Err(e) = std::fs::remove_dir_all(entry.path()) {
            tracing::warn!(dir = ?entry.path(), error = %e, "failed to remove an orphaned {what} directory");
        }
    }
}

/// Owns one [`LspServer`] per (session, language) that has used that
/// language's server recently, up to that language's own
/// [`LspServerConfig::max_servers`] at a time (least-recently-used
/// eviction beyond that, independently per language). Async; see the
/// module doc for why this is not part of [`crate::session::SessionService`].
///
/// Cheap to construct (nothing is spawned until a (session, language)'s
/// first [`LspManager::get`] call, same as [`LspServer`] itself); a server
/// holds one `Arc<LspManager>` for its whole lifetime, shared by every
/// route and the poller.
pub struct LspManager {
    enabled: bool,
    languages: LanguageStates,
    tick: AtomicU64,
    /// Issue #115/#130 stage 2's install-target directory cache — see
    /// [`LspManager::install_target_dir`]. `Arc`, not a plain owned value —
    /// `get`'s own `fallback_dir_resolver` closure holds an owned handle to
    /// this that outlives `get`'s own call (the closure is stored on the
    /// `LspConfig` it builds, invoked later by `LspServer`'s lazy spawn,
    /// long after `get` itself has returned).
    install_dirs: Arc<install::InstallDirCache>,
    /// Which languages currently have `POST /api/lsp/{lang}/install`
    /// running, and a channel to broadcast that install's own real result
    /// to any OTHER concurrent request for the same language — see
    /// [`LspManager::try_begin_install`].
    install_runs: Mutex<HashMap<LspLanguage, tokio::sync::watch::Sender<Option<InstallOutcome>>>>,
    /// [`LspManagerConfig::cargo_target_root`] — see that field's own doc.
    cargo_target_root: PathBuf,
    /// [`LspManagerConfig::kotlin_system_path_root`] — see that field's own
    /// doc.
    kotlin_system_path_root: PathBuf,
    /// [`LspManagerConfig::swiftpm_scratch_root`] — see that field's own doc.
    swiftpm_scratch_root: PathBuf,
    /// [`LspManagerConfig::jdtls_data_root`] — see that field's own doc.
    jdtls_data_root: PathBuf,
    /// [`LspManagerConfig::roslyn_artifacts_root`] — see that field's own doc.
    roslyn_artifacts_root: PathBuf,
    /// [`LspManagerConfig::clangd_data_root`] — see that field's own doc.
    clangd_data_root: PathBuf,
    /// [`LspManagerConfig::xcode_data_root`] — see that field's own doc.
    xcode_data_root: PathBuf,
    /// [`LspManagerConfig::lsp_orphans_root`], where the ledger and the
    /// startup sweep ([`LspManager::sweep_orphans`]) look.
    lsp_orphans_root: PathBuf,
    /// The ledger shared by every language server that sets
    /// `kill_descendants` (Issue #622); `None` where processes cannot be
    /// listed (Windows).
    orphan_ledger: Option<Arc<serpiff_lsp::orphans::OrphanLedger>>,
    /// Servers taken out of the maps whose `stop` is still running
    /// ([`LspManager::stop_scope`], the eviction in [`LspManager::get`]),
    /// so [`LspManager::stop_all`] can still wait for them even when the
    /// caller of that `stop` was dropped (Issue #623, docs/design.md §8
    /// "止めるときの子プロセス"). One whose stop ended normally stays until the
    /// next addition sweeps it out (or `stop_all` takes the list), so the
    /// length is bounded by the servers that still hold a process or a
    /// running shutdown, plus those finished since the last sweep.
    /// Lock order: `servers`, then this, then the server's own locks.
    leaving: Mutex<Vec<Arc<LspServer>>>,
    /// Called with the language each time one of its servers answers `initialize`
    /// ([`LspConfig::on_initialized`]); set once by the server, which records the time in
    /// the DB (docs/design.md §8 「入っている言語サーバーの更新」).
    on_started: std::sync::OnceLock<StartedHook>,
    /// The kotlin-lsp build that last exited as expired, until a Kotlin server answers
    /// `initialize` (Issue #1639, docs/design.md §8 "Kotlin" → "期限切れの知らせ").
    kotlin_expired: Arc<Mutex<Option<ExpiredBuild>>>,
    /// Replaces [`LspConfig::request_timeout`] of every server built after it is
    /// set ([`LspManager::set_request_timeout`]); unset, the default is kept.
    request_timeout: std::sync::OnceLock<std::time::Duration>,
}

/// [`LspManager::set_on_started`]'s closure type.
pub type StartedHook = Arc<dyn Fn(LspLanguage) + Send + Sync>;

impl LspManager {
    /// Remembers `server`, just taken out of its map, until its process is
    /// gone — see [`LspManager::leaving`]. Call it inside the same `servers`
    /// lock that removes the server from its map, so there is no gap against
    /// `stop_all`'s drain where the server is in neither place.
    fn track_leaving(&self, server: &Arc<LspServer>) {
        let mut leaving = self.leaving.lock().unwrap();
        leaving.retain(|s| s.has_process_to_stop());
        leaving.push(Arc::clone(server));
    }

    /// Builds a manager. Nothing is spawned yet.
    pub fn new(config: LspManagerConfig) -> Self {
        LspManager {
            enabled: config.enabled,
            languages: LanguageStates {
                go: LanguageState::new(&config.go),
                typescript: LanguageState::new(&config.typescript),
                rust: LanguageState::new(&config.rust),
                kotlin: LanguageState::new(&config.kotlin),
                swift: LanguageState::new(&config.swift),
                java: LanguageState::new(&config.java),
                csharp: LanguageState::new(&config.csharp),
                python: LanguageState::new(&config.python),
                cpp: LanguageState::new(&config.cpp),
                perl: LanguageState::new(&config.perl),
            },
            tick: AtomicU64::new(0),
            install_dirs: Arc::new(install::InstallDirCache::new()),
            install_runs: Mutex::new(HashMap::new()),
            cargo_target_root: config.cargo_target_root,
            kotlin_system_path_root: config.kotlin_system_path_root,
            swiftpm_scratch_root: config.swiftpm_scratch_root,
            jdtls_data_root: config.jdtls_data_root,
            roslyn_artifacts_root: config.roslyn_artifacts_root,
            clangd_data_root: config.clangd_data_root,
            xcode_data_root: config.xcode_data_root,
            orphan_ledger: serpiff_lsp::orphans::OrphanLedger::new(config.lsp_orphans_root.clone())
                .map(Arc::new),
            lsp_orphans_root: config.lsp_orphans_root,
            leaving: Mutex::new(Vec::new()),
            on_started: std::sync::OnceLock::new(),
            kotlin_expired: Arc::new(Mutex::new(None)),
            request_timeout: std::sync::OnceLock::new(),
        }
    }

    /// Sets the callback run each time a language server of any session answers
    /// `initialize`. Only the first call has an effect; call it before the first
    /// [`LspManager::get`], since a server already built keeps the config it was built with.
    pub fn set_on_started(&self, hook: StartedHook) {
        let _ = self.on_started.set(hook);
    }

    /// Whether `resolved` (the kotlin-lsp executable the setup probe ran) is the build that
    /// last exited as expired: same canonical path and modification time. Anything else,
    /// including a path that cannot be read, drops the record and answers `false`.
    pub fn kotlin_expired(&self, resolved: &Path) -> bool {
        let current = ExpiredBuild::of(resolved);
        let mut record = self.kotlin_expired.lock().unwrap();
        let Some(recorded) = record.as_ref() else {
            return false;
        };
        if current.as_ref() == Some(recorded) {
            return true;
        }
        *record = None;
        false
    }

    /// Replaces how long a request to a language server waits for its answer
    /// ([`LspConfig::request_timeout`], 10 seconds by default). Not a user
    /// setting: it is here for tests that need a timeout without waiting for
    /// the real one. Only the first call has an effect; call it before the first
    /// [`LspManager::get`], since a server already built keeps the config it was built with.
    pub fn set_request_timeout(&self, timeout: std::time::Duration) {
        let _ = self.request_timeout.set(timeout);
    }

    /// The next value in this manager's "last used" counter — see
    /// [`Entry`]'s doc comment.
    fn next_tick(&self) -> u64 {
        self.tick.fetch_add(1, Ordering::Relaxed)
    }

    fn language_state(&self, language: LspLanguage) -> &LanguageState {
        self.languages.get(language)
    }

    /// Whether LSP integration is on at all — the global switch
    /// ([`LspManagerConfig::enabled`]). Kept for backward-compatible
    /// callers/tests that only care about the global switch; a caller that
    /// knows which language it's asking about should prefer
    /// [`LspManager::is_language_enabled`], which also accounts for that
    /// language's own `enabled`.
    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Whether `language`'s server is usable at all: the global switch AND
    /// that language's own `enabled` (docs/design.md §8's language table).
    /// A caller must check this itself and answer 503 rather than calling
    /// [`LspManager::get`] when it's `false` — same contract
    /// [`LspManager::is_enabled`] always had, just per-language now: a
    /// disabled language behaves exactly like the old global
    /// `enabled = false` (503 without ever spawning).
    pub fn is_language_enabled(&self, language: LspLanguage) -> bool {
        self.enabled && self.language_state(language).enabled
    }

    /// Returns the [`LspServer`] for `id`'s worktree (`root`) and
    /// `language`, creating one if this is the first call for that
    /// (session, language) pair. The returned server has not necessarily
    /// started its process yet — that happens lazily, inside [`LspServer`]
    /// itself, on its first `hover`/`definition`/`outgoing_calls` call.
    ///
    /// If this would exceed `language`'s own
    /// [`LspServerConfig::max_servers`], the entry least recently handed
    /// out by this method FOR THAT LANGUAGE is removed from its map
    /// immediately (synchronously, so the capacity invariant always holds)
    /// and its [`LspServer::stop`] is spawned in the background, *not*
    /// awaited here — stopping a server that's mid-request can take a
    /// while (`shutdown`/`exit` plus waiting on the child process; see
    /// [`LspServer::stop`]'s own doc), and the session being evicted is not
    /// this *new* session's problem to wait on: a busy server getting
    /// evicted must not stall an unrelated session's first `get`/hover. A
    /// session whose entry gets evicted isn't left any worse off than one
    /// that was never started: its very next `get` (for that language)
    /// just starts a fresh server again. Eviction never crosses language
    /// lines — a TypeScript session at capacity never evicts a Go entry,
    /// and vice versa.
    ///
    /// Does not check [`LspManager::is_language_enabled`] — see that
    /// method's doc.
    ///
    /// A language that needs the original repository (Python) must have its
    /// server created through `routes::lsp::lsp_server`, which passes it via
    /// [`LspManager::get_with_origin_repo`]; this plain `get` passes none.
    ///
    /// `repo_id` is only ever used for Rust (its shared `CARGO_TARGET_DIR` —
    /// see [`LspManager::cargo_target_dir`]); every caller passes it
    /// regardless of `language` so this can never be built from a stale
    /// repo once a session's repo association is known, and so a future
    /// language needing the same thing doesn't need a new parameter added
    /// here.
    pub async fn get(
        &self,
        id: SessionId,
        scope: LspScope,
        root: &Path,
        language: LspLanguage,
        repo_id: RepoId,
    ) -> Arc<LspServer> {
        self.get_with_origin_repo(id, scope, root, language, repo_id, None)
            .await
    }

    /// [`LspManager::get`] plus `origin_repo`: for a MANAGED session, the
    /// original repository's path. Perl puts the repository's
    /// `local/lib/perl5` on `PERL5LIB` ([`apply_perl_launch_settings`]); Python uses it to point ty at the
    /// repository's `.venv` when the worktree has none
    /// ([`python_environment_options`], docs/design.md §8 "Python" → "起動の
    /// 設定"); C++ looks there for a `compile_commands.json` the worktree
    /// lacks (docs/design.md §8 "C++" → "起動の設定", rule cc-b); every
    /// other language ignores it. `None` for an external session. Only read
    /// when the (session, language) entry is first built.
    pub async fn get_with_origin_repo(
        &self,
        id: SessionId,
        scope: LspScope,
        root: &Path,
        language: LspLanguage,
        repo_id: RepoId,
        origin_repo: Option<&Path>,
    ) -> Arc<LspServer> {
        self.get_inner(id, scope, root, language, repo_id, origin_repo, true)
            .await
            .expect("a get that may evict always yields a server")
    }

    /// [`LspManager::get_with_origin_repo`] for work nobody asked for by hand
    /// (the diff's call marks, docs/design.md §72): never evicts another
    /// session's server. `None` when this (session, language) has no entry
    /// and the language is at `max_servers`. Built the same way otherwise.
    pub async fn try_get_with_origin_repo(
        &self,
        id: SessionId,
        scope: LspScope,
        root: &Path,
        language: LspLanguage,
        repo_id: RepoId,
        origin_repo: Option<&Path>,
    ) -> Option<Arc<LspServer>> {
        self.get_inner(id, scope, root, language, repo_id, origin_repo, false)
            .await
    }

    /// Whether a non-evicting get would give a server right now: this
    /// (session, language) has an entry, or the language is below
    /// `max_servers`. Moves no LRU tick.
    pub fn has_room_or_entry(&self, id: SessionId, scope: LspScope, language: LspLanguage) -> bool {
        let state = self.language_state(language);
        let servers = state.servers.lock().unwrap();
        servers.contains_key(&(id, scope)) || servers.len() < state.max_servers
    }

    /// Whether this manager still holds `server` as `id`'s server for
    /// `language` (not evicted, stopped with the session, or replaced). Moves
    /// no LRU tick.
    pub fn holds(
        &self,
        id: SessionId,
        scope: LspScope,
        language: LspLanguage,
        server: &Arc<LspServer>,
    ) -> bool {
        self.language_state(language)
            .servers
            .lock()
            .unwrap()
            .get(&(id, scope))
            .is_some_and(|entry| Arc::ptr_eq(&entry.server, server))
    }

    #[allow(clippy::too_many_arguments)]
    async fn get_inner(
        &self,
        id: SessionId,
        scope: LspScope,
        root: &Path,
        language: LspLanguage,
        repo_id: RepoId,
        origin_repo: Option<&Path>,
        evict: bool,
    ) -> Option<Arc<LspServer>> {
        let state = self.language_state(language);
        let stale = {
            let mut servers = state.servers.lock().unwrap();
            match servers.get_mut(&(id, scope)) {
                Some(entry) if entry.root == root => {
                    entry.last_used = self.next_tick();
                    return Some(Arc::clone(&entry.server));
                }
                Some(_) => {
                    let entry = servers.remove(&(id, scope));
                    if let Some(entry) = &entry {
                        self.track_leaving(&entry.server);
                    }
                    entry
                }
                None => None,
            }
        };
        if let Some(entry) = stale {
            tokio::spawn(async move {
                entry.server.stop().await;
            });
        }

        // Not present: evict the least-recently-used entry of THIS
        // language first if we're already at capacity. Removed from the
        // map here so the capacity invariant holds the instant this
        // returns, regardless of how long the detached `stop()` spawned
        // below actually takes.
        let evicted = {
            let mut servers = state.servers.lock().unwrap();
            if !evict || servers.len() < state.max_servers {
                None
            } else {
                let oldest = servers
                    .iter()
                    .min_by_key(|(_, entry)| entry.last_used)
                    .map(|(key, _)| *key);
                let entry = oldest.and_then(|key| servers.remove(&key));
                // Tracked before `servers` is released (Issue #623), so a
                // `stop_all` never finds it in neither place.
                if let Some(entry) = &entry {
                    self.track_leaving(&entry.server);
                }
                entry
            }
        };
        if let Some(entry) = evicted {
            tokio::spawn(async move {
                entry.server.stop().await;
            });
        }

        // Issue #115/#130 段階 2: deliberately NO `.await` between the
        // eviction above and the insert below — the install-target-dir
        // lookup itself (`go env`/`npm prefix -g`, possibly a real
        // subprocess call) is deferred to a resolver closure, invoked
        // fresh by `LspServer`'s own lazy spawn instead of being awaited
        // right here. Awaiting it here would let a burst of concurrent
        // `get` calls for DIFFERENT sessions all observe "not at capacity
        // yet" before any of them actually inserted (transiently exceeding
        // `max_servers`), and would freeze the fallback directory at
        // whatever it resolved to the first time this (session, language)
        // pair is spawned, missing an install that happens only
        // afterward. See `serpiff_lsp::LspConfig::fallback_dir_resolver`'s
        // own doc for the full reasoning; `language_needs_install_target_dir`
        // itself (below) is cheap (`stat`s only, no subprocess), so
        // deciding WHETHER a resolver is even worth attaching still costs
        // nothing to do synchronously, right here.
        let fallback_dir_resolver = if language_needs_install_target_dir(language, &state.command) {
            let install_dirs = Arc::clone(&self.install_dirs);
            Some(Arc::new(move || {
                let install_dirs = Arc::clone(&install_dirs);
                Box::pin(async move { install_dirs.resolve(language).await })
                    as serpiff_lsp::FallbackDirFuture
            }) as serpiff_lsp::FallbackDirResolver)
        } else {
            None
        };

        let mut lsp_config = LspConfig::new(root.to_path_buf());
        lsp_config.command = state.command.clone();
        lsp_config.args = state.args.clone();
        // Only `typescript` gets npm-shim resolution (review fix r7):
        // `serpiff_lsp::resolve` looks specifically for the `typescript`
        // package's own layout, so applying it to any other language would
        // be guessing from nothing more than "this command happened to
        // resolve to a `.cmd` on PATH" — the language itself is the only
        // thing that should decide this, and it's right here.
        lsp_config.resolve_npm_shim = language == LspLanguage::TypeScript;
        lsp_config.fallback_dir_resolver = fallback_dir_resolver;
        if let Some(timeout) = self.request_timeout.get() {
            lsp_config.request_timeout = *timeout;
        }
        self.apply_started_hooks(&mut lsp_config, language);
        self.apply_launch_settings(&mut lsp_config, language, id, scope, repo_id, origin_repo);
        let server = LspServer::new_shared(lsp_config);

        let mut servers = state.servers.lock().unwrap();
        if !evict && !servers.contains_key(&(id, scope)) && servers.len() >= state.max_servers {
            // No room, and this get may not make any: the server built above
            // was never started, so dropping it is free.
            return None;
        }
        // Another call to `get` for this same (id, language), truly
        // running in parallel on a different worker thread (this function
        // reaches no `.await` of its own between the fast-path check at
        // the top and here, so this is thread-level, not task-interleaving),
        // may have already inserted an entry. Prefer whichever is already
        // there rather than silently discarding a session another caller
        // might already be using — the `server` we just built is simply
        // dropped (it was never started, so this is free).
        let entry = servers.entry((id, scope)).or_insert_with(|| Entry {
            server,
            root: root.to_path_buf(),
            last_used: 0,
        });
        entry.last_used = self.next_tick();
        Some(Arc::clone(&entry.server))
    }

    /// Sets `on_initialized` (the `on_started` hook, if any) and, for Kotlin, the expired-build
    /// bookkeeping (`exit_classifier` and the record cleared on `initialize`, Issue #1639).
    fn apply_started_hooks(&self, lsp_config: &mut LspConfig, language: LspLanguage) {
        let hook = self.on_started.get().map(Arc::clone);
        if language == LspLanguage::Kotlin {
            lsp_config.on_initialized = Some(kotlin_on_initialized(&self.kotlin_expired, hook));
            lsp_config.exit_classifier = Some(kotlin_exit_classifier(&self.kotlin_expired));
        } else if let Some(hook) = hook {
            lsp_config.on_initialized = Some(Arc::new(move || hook(language)));
        }
    }

    /// Sets the launch settings [`LspManager::get`] can't express through
    /// `config.toml`'s plain `command`/`args` — docs/design.md §8's "起動の
    /// 設定": Rust's `initializationOptions`, its readiness-signal capability
    /// advertisement, and shared `CARGO_TARGET_DIR` (Issue #164); Kotlin's
    /// readiness signal, `didOpen`, `workspaceFolders`, and per-session
    /// `--system-path` (Issue #245); Swift's per-session `--scratch-path`,
    /// `didOpen`, `workspace/synchronize` readiness request, range widening
    /// and process-tree stop (Issue #246); TypeScript's project warm-up for
    /// `callers` (Issue #55); Python's removed virtualenv variables and `.venv`
    /// option (Issue #333); C++'s clangd arguments, `compile_commands.json`
    /// preparation and `didOpen` (Issue #334); Perl's cleaned environment and
    /// `didOpen` (Issue #423). A no-op for Go; a
    /// future language with its own launch quirks adds a match arm here
    /// instead of a new field threaded all the way from `crate::config`.
    fn apply_launch_settings(
        &self,
        lsp_config: &mut LspConfig,
        language: LspLanguage,
        id: SessionId,
        scope: LspScope,
        repo_id: RepoId,
        origin_repo: Option<&Path>,
    ) {
        match language {
            LspLanguage::Rust => self.apply_rust_launch_settings(lsp_config, repo_id),
            LspLanguage::Kotlin => self.apply_kotlin_launch_settings(lsp_config, id, scope),
            LspLanguage::Swift => self.apply_swift_launch_settings(lsp_config, id, scope),
            LspLanguage::Java => self.apply_java_launch_settings(lsp_config, id, scope),
            LspLanguage::CSharp => self.apply_csharp_launch_settings(lsp_config, id, scope),
            LspLanguage::Python => apply_python_launch_settings(lsp_config, origin_repo),
            LspLanguage::Cpp => self.apply_cpp_launch_settings(lsp_config, id, scope, origin_repo),
            LspLanguage::Perl => apply_perl_launch_settings(lsp_config, origin_repo),
            // Issue #55: tsc only answers `incomingCalls` from projects it
            // has loaded — docs/design.md §12 "TypeScript のプロジェクトを温める".
            LspLanguage::TypeScript => lsp_config.warm_typescript_projects = true,
            LspLanguage::Go => {}
        }
    }

    /// docs/design.md §8 "Java" → "起動の設定" (Issue #269):
    /// - `--jvm-arg=-Djava.import.generatesMetadataFilesAtProjectRoot=false`
    ///   after `config.toml`'s own `args` (always): together with the
    ///   `initializationOptions` below it keeps `.project` / `.classpath` /
    ///   `.settings/` and `target/classes` out of the worktree (an external
    ///   worktree is never written to, §1). Only the JVM property is
    ///   effective as a launch argument; the option can't be set through
    ///   `initializationOptions`.
    /// - `-data <per-session dir>` (unless the reader's `args` already has
    ///   `-data`): jdtls's workspace directory, like Kotlin's `--system-path`
    ///   removed with the session ([`LspManager::stop`]).
    /// - `initializationOptions` with the auto build turned off.
    /// - `didOpen` (`languageId: "java"`) before every first request into a
    ///   file, and jdtls's `language/status` as the readiness signal (plus the
    ///   `end` of its `Searching...` progress, or the 2-second wait after
    ///   `ServiceReady` when none starts: Issue #317).
    fn apply_java_launch_settings(
        &self,
        lsp_config: &mut LspConfig,
        id: SessionId,
        scope: LspScope,
    ) {
        lsp_config
            .args
            .push("--jvm-arg=-Djava.import.generatesMetadataFilesAtProjectRoot=false".to_string());
        if !lsp_config.args.iter().any(|arg| arg == "-data") {
            lsp_config.args.push("-data".to_string());
            lsp_config.args.push(
                self.jdtls_data_dir(id, scope)
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        lsp_config.initialization_options = Some(serde_json::json!({
            "settings": {"java": {"autobuild": {"enabled": false}}},
        }));
        lsp_config.readiness_signal = Some(serpiff_lsp::ReadinessSignal::JdtlsLanguageStatus);
        lsp_config.open_documents_language_id = Some("java".to_string());
        // Deliberately no `kill_process_tree`: a Windows Job Object would also
        // take down the Gradle daemon jdtls started (docs/design.md §8 "Java"
        // → "割り切り").
    }

    /// docs/design.md §8 "C#" → "起動の設定" (Issue #335):
    /// - the solution / projects to load are picked by serpiff
    ///   ([`roslyn_project_open`], re-picked on every spawn) and sent right
    ///   after `initialized` — `--autoLoadProjects` stops without loading
    ///   anything in about half of the runs (measured). No
    ///   `workspaceFolders` (`rootUri` is the worktree root).
    /// - MSBuild reads its environment as properties, so the environment
    ///   reaches the BuildHost and `dotnet restore` too:
    ///   `UseArtifactsOutput` + a per-session `ArtifactsPath` keep `obj/` and
    ///   `bin/` out of the worktree (removed with the session,
    ///   [`LspManager::stop`]); `NuGetAudit=false` keeps an audit warning
    ///   from failing a `TreatWarningsAsErrors` project's load;
    ///   `MSBUILDDISABLENODEREUSE=1` keeps restore's MSBuild workers from
    ///   outliving the server; no telemetry; `LC_ALL=en_US.UTF-8` keeps
    ///   Roslyn's hover and log text in English (readiness detection and
    ///   the load-failure warning (#350) match English log lines).
    /// - `didOpen` (`languageId: "csharp"`) before every first request into a
    ///   file, and Roslyn's `workspace/projectInitializationComplete` as the
    ///   readiness signal.
    fn apply_csharp_launch_settings(
        &self,
        lsp_config: &mut LspConfig,
        id: SessionId,
        scope: LspScope,
    ) {
        let root = lsp_config.root.clone();
        let unity_context = UnityContext {
            artifacts_dir: self.roslyn_artifacts_dir(id, scope),
            locations: unity::UnityLocations::system(),
        };
        lsp_config.project_open_resolver =
            Some(Arc::new(move || roslyn_project_open(&root, &unity_context)));
        lsp_config.extra_env = vec![
            ("UseArtifactsOutput".to_string(), "true".to_string()),
            (
                "ArtifactsPath".to_string(),
                self.roslyn_artifacts_dir(id, scope)
                    .to_string_lossy()
                    .into_owned(),
            ),
            ("NuGetAudit".to_string(), "false".to_string()),
            ("MSBUILDDISABLENODEREUSE".to_string(), "1".to_string()),
            ("DOTNET_CLI_TELEMETRY_OPTOUT".to_string(), "1".to_string()),
            // Roslyn localizes hovers and logs by the OS locale, and the
            // readiness detection and the load-failure warning (#350) match
            // English log text. `LC_ALL` (not `LANG`) so it wins over an
            // inherited `LC_ALL`.
            // See docs/design.md §8 "C#" → "起動の設定" (Issue #1078).
            ("LC_ALL".to_string(), "en_US.UTF-8".to_string()),
        ];
        lsp_config.readiness_signal =
            Some(serpiff_lsp::ReadinessSignal::RoslynProjectInitialization);
        lsp_config.open_documents_language_id = Some("csharp".to_string());
        // `textDocument/implementation` answers with an empty range on the
        // first character of the name (§10 "実装へのピークとジャンプ");
        // widened to the name so `resolve_many` can narrow to the member.
        lsp_config.widen_empty_ranges = true;
        // The MSBuild / BuildHost processes are the server's own children, and
        // there is no daemon left to keep alive (`MSBUILDDISABLENODEREUSE`,
        // unlike Java's Gradle daemon): stopping takes the whole tree down.
        lsp_config.kill_process_tree = true;
        // A local function's outgoing calls come back as the whole
        // enclosing method's; the item's own range cuts them down.
        lsp_config.limit_outgoing_to_item_range = true;
    }

    /// docs/design.md §8 "C++" → "起動の設定" (Issue #334):
    /// - `--background-index`, `--compile-commands-dir=<per-session dir>` and
    ///   `--log=error` after `config.toml`'s own `args`. Never `--query-driver`
    ///   (it would run a compiler named by the PR; §8 "信頼"). The directory
    ///   holds the copy of the project's `compile_commands.json`
    ///   ([`compile_commands::prepare`], run before every spawn — nothing is
    ///   started, and the entry is `Failed`, when there is none) and clangd's
    ///   index, so nothing is written into the worktree; removed with the
    ///   session ([`LspManager::stop`]).
    /// - `didOpen` (`languageId: "cpp"`) before every first request into a
    ///   file, and the background index's `$/progress` as the readiness signal.
    /// - A declaration's Calls come from its definition
    ///   ([`LspConfig::outgoing_via_definition`]).
    fn apply_cpp_launch_settings(
        &self,
        lsp_config: &mut LspConfig,
        id: SessionId,
        scope: LspScope,
        origin: Option<&Path>,
    ) {
        let dir = self.clangd_data_dir(id, scope);
        lsp_config.args.push("--background-index".to_string());
        lsp_config
            .args
            .push(format!("--compile-commands-dir={}", dir.display()));
        lsp_config.args.push("--log=error".to_string());
        let root = lsp_config.root.clone();
        let origin = origin.map(Path::to_path_buf);
        lsp_config.prelaunch_check = Some(Arc::new(move || {
            compile_commands::prepare(&root, origin.as_deref(), &dir)
        }));
        lsp_config.readiness_signal = Some(serpiff_lsp::ReadinessSignal::ClangdBackgroundIndex);
        lsp_config.open_documents_language_id = Some("cpp".to_string());
        lsp_config.outgoing_via_definition = true;
    }

    /// `session`'s clangd `--compile-commands-dir` (docs/design.md §8 "C++"):
    /// `<clangd_data_root>/<session id>`.
    fn clangd_data_dir(&self, session: SessionId, scope: LspScope) -> PathBuf {
        self.clangd_data_root.join(scope.dir_name(session))
    }

    /// `session`'s MSBuild `ArtifactsPath` (docs/design.md §8 "C#"):
    /// `<roslyn_artifacts_root>/<session id>`.
    fn roslyn_artifacts_dir(&self, session: SessionId, scope: LspScope) -> PathBuf {
        self.roslyn_artifacts_root.join(scope.dir_name(session))
    }

    /// `session`'s jdtls `-data` directory (docs/design.md §8 "Java"):
    /// `<jdtls_data_root>/<session id>`.
    fn jdtls_data_dir(&self, session: SessionId, scope: LspScope) -> PathBuf {
        self.jdtls_data_root.join(scope.dir_name(session))
    }

    /// docs/design.md §8 "Swift" → "起動の設定" (Issue #246) and "Xcode の
    /// プロジェクト" (Issue #276). The mode is picked afresh on every spawn
    /// ([`SwiftLaunch::resolve`], which becomes `LspConfig::launch_resolver`):
    /// - SwiftPM mode: `--scratch-path <per-session dir>` after `config.toml`'s
    ///   own `args`, so SwiftPM's `.build/` (index-build, 20MB+) never lands in
    ///   the worktree — per SESSION, not shared per repository like Rust's
    ///   `CARGO_TARGET_DIR`: two worktrees sharing one scratch path make
    ///   `definition` point into the other worktree's files (measured).
    /// - Xcode mode (an `.xcworkspace` / `.xcodeproj` is in the worktree):
    ///   the project is built first, off the start lock ([`xcode::prepare`]),
    ///   and sourcekit-lsp is pointed at the compilation database made from
    ///   its log; the adopted package, `workspaceFolders` and the request
    ///   filter below are not used.
    ///
    /// Either way:
    /// - `didOpen` before every first request into a file: sourcekit-lsp
    ///   answers nothing for an unopened document.
    /// - `workspace/synchronize {"index": true}` as the readiness request:
    ///   it blocks until the initial indexing is done, and until then
    ///   cross-module hover/definition answer `null` and Calls `[]`.
    /// - Widening the zero-width ranges sourcekit-lsp answers with.
    /// - SwiftPM mode only: one adopted package ([`adopted_swift_package`], re-picked on every
    ///   spawn like Kotlin's folders): when it's below the worktree root,
    ///   `workspaceFolders` lists the root and it, so it's found at startup
    ///   (`rootUri` stays the worktree root); requests into any OTHER
    ///   package's files answer empty without reaching sourcekit-lsp
    ///   ([`SwiftPackageScope`]).
    fn apply_swift_launch_settings(
        &self,
        lsp_config: &mut LspConfig,
        id: SessionId,
        dirs_scope: LspScope,
    ) {
        lsp_config.open_documents_language_id = Some("swift".to_string());
        lsp_config.readiness_request = Some(serpiff_lsp::ReadinessRequest {
            method: "workspace/synchronize".to_string(),
            params: serde_json::json!({"index": true}),
            timeout: SWIFT_READINESS_TIMEOUT,
        });
        lsp_config.widen_empty_ranges = true;
        let scope = Arc::new(SwiftPackageScope::new(lsp_config.root.clone()));
        let folders_scope = Arc::clone(&scope);
        lsp_config.workspace_folders_resolver =
            Some(Arc::new(move || folders_scope.workspace_folders()));
        let filter_scope = Arc::clone(&scope);
        lsp_config.request_path_filter = Some(Arc::new(move |path: &Path| {
            filter_scope.not_served_reason(path)
        }));
        let launch = SwiftLaunch {
            root: lsp_config.root.clone(),
            scratch_dir: self.swiftpm_scratch_dir(id, dirs_scope),
            xcode_data_dir: self.xcode_data_dir(id, dirs_scope),
            xcode_tools: xcode::Tools::default(),
            orphan_ledger: self.orphan_ledger.clone(),
            package_scope: scope,
        };
        lsp_config.launch_resolver = Some(Arc::new(move || launch.resolve()));
        // Issue #246 review "a2": sourcekit-lsp's `swift-build`/
        // `swift-frontend` must not outlive it.
        lsp_config.kill_process_tree = true;
    }

    /// Removes every `<swiftpm_scratch_root>/<id>`, `<xcode_data_root>/<id>`
    /// (Issue #276), `<jdtls_data_root>/<id>`,
    /// `<roslyn_artifacts_root>/<id>`, `<clangd_data_root>/<id>` and
    /// `<kotlin_system_path_root>/<id>` whose session no longer exists
    /// (Issue #246 review "b4"; jdtls's `-data` directories, Issue #269,
    /// Roslyn's `ArtifactsPath` directories, Issue #335, clangd's
    /// `--compile-commands-dir` directories, Issue #334, and kotlin-lsp's
    /// `--system-path` directories, Issue #265, are swept the same way) —
    /// such a directory is normally removed with its session
    /// ([`LspManager::stop`]), but not if serpiff wasn't running to see the
    /// deletion finish. Called once at server startup, before any such server
    /// could be using one. Synchronous (plain `std::fs`; the caller runs it on
    /// a blocking thread). Best-effort: every failure is only logged, and
    /// entries that aren't a session id are left alone.
    pub fn remove_orphan_scratch(&self, live: &std::collections::HashSet<SessionId>) {
        remove_orphan_session_dirs(&self.swiftpm_scratch_root, live, "SwiftPM scratch");
        remove_orphan_session_dirs(&self.xcode_data_root, live, "Xcode data");
        remove_orphan_session_dirs(&self.jdtls_data_root, live, "jdtls data");
        remove_orphan_session_dirs(&self.roslyn_artifacts_root, live, "Roslyn artifacts");
        remove_orphan_session_dirs(&self.clangd_data_root, live, "clangd data");
        remove_orphan_session_dirs(
            &self.kotlin_system_path_root,
            live,
            "kotlin-lsp system-path",
        );
    }

    /// `session`'s SwiftPM scratch directory (docs/design.md §8 "Swift"):
    /// `<swiftpm_scratch_root>/<session id>`.
    fn swiftpm_scratch_dir(&self, session: SessionId, scope: LspScope) -> PathBuf {
        self.swiftpm_scratch_root.join(scope.dir_name(session))
    }

    /// `session`'s Xcode-project build directory (docs/design.md §8 "Swift" →
    /// "Xcode のプロジェクト"): `<xcode_data_root>/<session id>`.
    fn xcode_data_dir(&self, session: SessionId, scope: LspScope) -> PathBuf {
        self.xcode_data_root.join(scope.dir_name(session))
    }

    /// docs/design.md §8 "Rust" → "起動の設定" (Issue #164) — see
    /// [`LspManager::apply_launch_settings`].
    fn apply_rust_launch_settings(&self, lsp_config: &mut LspConfig, repo_id: RepoId) {
        // flycheck (`cargo check`) is disabled — serpiff never surfaces
        // diagnostics, and it's a large part of why a fresh worktree
        // otherwise grows its own `target/` (docs/design.md §8's
        // measurements); `cachePriming` is disabled to roughly halve RSS,
        // at the cost of the first request into a file waiting on that
        // file's own analysis; `hover.memoryLayout` is disabled since
        // serpiff's hover cleanup (`routes::hover_doc::hover_doc`) has no
        // use for it and it only adds noise to the rendered signature.
        lsp_config.initialization_options = Some(serde_json::json!({
            "checkOnSave": false,
            "cachePriming": {"enable": false},
            "hover": {"memoryLayout": {"enable": false}},
        }));
        // rust-analyzer only sends `experimental/serverStatus` (the basis
        // of the generic "準備中" readiness tracking — see
        // `serpiff_lsp::LspServer`'s own module doc) when the client
        // advertises support for it; gopls/tsc never look at this
        // capability at all, so it's set only here rather than
        // unconditionally in `serpiff-lsp`'s own `spawn_and_initialize`.
        lsp_config.readiness_signal = Some(serpiff_lsp::ReadinessSignal::RustServerStatus);
        lsp_config.extra_env = vec![(
            "CARGO_TARGET_DIR".to_string(),
            self.cargo_target_dir(repo_id)
                .to_string_lossy()
                .into_owned(),
        )];
        // Issue #277: rust-analyzer's `cargo check` (build scripts) must
        // not outlive it; a process-group kill would also reach shared
        // daemons such as sccache, so its descendants are walked instead.
        lsp_config.kill_descendants = true;
        lsp_config.orphan_ledger = self.orphan_ledger.clone();
    }

    /// Kotlin's own launch settings (docs/design.md §8 "Kotlin" → "起動の
    /// 設定", Issue #245): kotlin-lsp's readiness signal
    /// (`intellij/workspaceImportState`), sending `didOpen` before the first
    /// touch of a given file (`languageId: "kotlin"`), `workspaceFolders`
    /// (the Gradle/Maven search — [`kotlin_workspace_folders`], re-run on
    /// EVERY spawn via a resolver closure, not just once here — review fix
    /// b2: see [`serpiff_lsp::LspConfig::workspace_folders_resolver`]'s own
    /// doc for why), and a per-session `--system-path` appended to `args` —
    /// unless the reader's own configured `args` already has one (a leading
    /// `--system-path` flag anywhere in the list), in which case this leaves
    /// it alone entirely rather than appending a second, conflicting one.
    /// It also adds [`KOTLIN_GRADLE_IDLE_TIMEOUT_OPTION`] to the
    /// `IJ_JAVA_OPTIONS` environment variable ([`apply_kotlin_ij_java_options`],
    /// Issue #265).
    fn apply_kotlin_launch_settings(
        &self,
        lsp_config: &mut LspConfig,
        id: SessionId,
        scope: LspScope,
    ) {
        lsp_config.readiness_signal = Some(serpiff_lsp::ReadinessSignal::IntellijWorkspaceImport);
        lsp_config.open_documents_language_id = Some("kotlin".to_string());
        let root = lsp_config.root.clone();
        lsp_config.workspace_folders_resolver =
            Some(Arc::new(move || kotlin_workspace_folders(&root)));
        let has_system_path = lsp_config
            .args
            .iter()
            .any(|arg| arg == "--system-path" || arg.starts_with("--system-path="));
        if !has_system_path {
            lsp_config.args.push(format!(
                "--system-path={}",
                self.kotlin_system_path_dir(id, scope).display()
            ));
        }
        apply_kotlin_ij_java_options(lsp_config, std::env::var("IJ_JAVA_OPTIONS"));
    }

    /// The shared `CARGO_TARGET_DIR` for every session of `repo_id`
    /// (docs/design.md §8 "起動の設定", Issue #164): `<cargo_target_root>/
    /// <repo_id>`, so a repository's `target/` is built once and reused by
    /// every worktree — managed or external — serpiff opens against it,
    /// instead of each worktree growing its own copy.
    fn cargo_target_dir(&self, repo_id: RepoId) -> PathBuf {
        self.cargo_target_root.join(repo_id.0.to_string())
    }

    /// kotlin-lsp's own `--system-path` for `id` (docs/design.md §8 "Kotlin"
    /// → "起動の設定", Issue #245): `<kotlin_system_path_root>/<session_id>`
    /// — one directory per SESSION (unlike Rust's shared-per-REPOSITORY
    /// `cargo_target_dir`; see [`LspManagerConfig::kotlin_system_path_root`]'s
    /// own doc for why). Removed on session deletion by
    /// [`LspManager::stop`].
    fn kotlin_system_path_dir(&self, id: SessionId, scope: LspScope) -> PathBuf {
        self.kotlin_system_path_root.join(scope.dir_name(id))
    }

    /// Restarts `id`'s server for EVERY language it has one for (see
    /// [`LspServer::restart`]) — a session's worktree moving to a new head
    /// (push-follow) invalidates whatever every one of its language
    /// servers has cached, not just one of them. Does nothing for a
    /// language `id` has no entry for (no session has called
    /// [`LspManager::get`] for that (session, language) pair yet, or it was
    /// evicted/[`LspManager::stop`]ped since).
    ///
    /// Deliberately does *not* bump `id`'s LRU recency for any language —
    /// see the single-language version's original rationale, which still
    /// applies per language: a session that just had a server restarted
    /// (cold — the next request respawns it from scratch) is not
    /// "freshest" in any sense that should protect it from that language's
    /// own [`LspManager::get`] eviction ahead of a session whose server for
    /// that language is actually warm and in active use.
    pub async fn restart(&self, id: SessionId) {
        self.restart_scope(id, LspScope::Head).await;
    }

    /// [`LspManager::restart`] for one scope (docs/design.md §28 "LSP"):
    /// `restart` itself only ever touches `Head` — a push moves the
    /// session's head, not a commit (which is fixed by its SHA) — and the
    /// commit worktree manager calls this with `Commit` after it checks out
    /// another commit.
    pub async fn restart_scope(&self, id: SessionId, scope: LspScope) {
        for language in LspLanguage::ALL {
            let server = {
                let state = self.language_state(language);
                let servers = state.servers.lock().unwrap();
                servers
                    .get(&(id, scope))
                    .map(|entry| Arc::clone(&entry.server))
            };
            if let Some(server) = server {
                server.restart().await;
            }
        }
    }

    /// Stops and forgets `id`'s server for EVERY language it has one for,
    /// in BOTH scopes. Called when a session is deleted, so none of its
    /// language-server processes lingers after the worktree it was pointed
    /// at is removed.
    ///
    /// Also removes the session's per-session directories (both scopes'),
    /// regardless of whether the language was ever used — see
    /// [`LspManager::stop_scope`].
    pub async fn stop(&self, id: SessionId) {
        self.stop_scope(id, LspScope::Head).await;
        self.stop_scope(id, LspScope::Commit).await;
    }

    /// Stops and forgets `id`'s `scope` server for every language, and
    /// removes that scope's per-session directories — kotlin-lsp's
    /// `--system-path` (docs/design.md §8 "Kotlin", Issue #245), SwiftPM's
    /// `--scratch-path` ("Swift", Issue #246), the Xcode build's directory
    /// ("Swift", Issue #276), jdtls's `-data` ("Java",
    /// Issue #269), MSBuild's `ArtifactsPath` ("C#", Issue #335) and
    /// clangd's `--compile-commands-dir` ("C++", Issue #334) — through
    /// [`remove_session_dir`]: a directory that was never created is fine,
    /// and any other failure is only logged (a session is still considered
    /// deleted either way). The other scope is untouched.
    pub async fn stop_scope(&self, id: SessionId, scope: LspScope) {
        for language in LspLanguage::ALL {
            let entry = {
                let state = self.language_state(language);
                let mut servers = state.servers.lock().unwrap();
                let entry = servers.remove(&(id, scope));
                // Tracked before `servers` is released (Issue #623).
                if let Some(entry) = &entry {
                    self.track_leaving(&entry.server);
                }
                entry
            };
            if let Some(entry) = entry {
                entry.server.stop().await;
            }
        }
        remove_session_dir(
            &self.kotlin_system_path_dir(id, scope),
            "kotlin-lsp system-path",
        )
        .await;
        remove_session_dir(&self.swiftpm_scratch_dir(id, scope), "SwiftPM scratch").await;
        remove_session_dir(&self.xcode_data_dir(id, scope), "Xcode data").await;
        remove_session_dir(&self.jdtls_data_dir(id, scope), "jdtls data").await;
        remove_session_dir(&self.roslyn_artifacts_dir(id, scope), "Roslyn artifacts").await;
        remove_session_dir(&self.clangd_data_dir(id, scope), "clangd data").await;
    }

    /// Kills the language-server processes a serpiff that is no longer
    /// running left behind, as its ledger files in
    /// [`LspManagerConfig::lsp_orphans_root`] say (docs/design.md §8 "止める
    /// ときの子プロセス", Issue #622). Call once at startup, before any
    /// language server is started. Blocking (file and process-list reads):
    /// from async code use `spawn_blocking`.
    pub fn sweep_orphans(&self) {
        serpiff_lsp::orphans::sweep(&self.lsp_orphans_root);
    }

    /// Writes the ledger of every running language server and its
    /// descendants right now (Issue #622). Call as shutdown begins, before
    /// anything is stopped, so a serpiff cut short afterwards still leaves
    /// what the next start needs to kill them. Blocking: from async code use
    /// `spawn_blocking`.
    pub fn snapshot_orphans(&self) {
        if let Some(ledger) = &self.orphan_ledger {
            ledger.snapshot();
        }
    }

    /// Stops every tracked (session, language)'s server. Called once, at
    /// server shutdown.
    ///
    /// Every language's servers are drained first and then stopped
    /// CONCURRENTLY, so the total is bounded by the slowest single stop
    /// rather than the sum: one `stop` can take up to its `shutdown`
    /// request timeout, the `exit` write wait (`EXIT_WRITE_WAIT`) and a
    /// 5 second exit wait (3 seconds on the process-tree path), and with several
    /// sessions × languages in a row that would blow through the CLI's
    /// single exit deadline (docs/design.md §21 "CLI の終了", Issue #601).
    pub async fn stop_all(&self) {
        let mut servers: Vec<Arc<LspServer>> = Vec::new();
        for language in LspLanguage::ALL {
            let state = self.language_state(language);
            let mut tracked = state.servers.lock().unwrap();
            servers.extend(tracked.drain().map(|(_, entry)| entry.server));
        }
        // Also the ones already taken out of the maps but still stopping
        // (Issue #623); `stop` waits for their shutdowns too.
        servers.extend(std::mem::take(&mut *self.leaving.lock().unwrap()));
        futures_util::future::join_all(servers.iter().map(|server| server.stop())).await;
    }

    /// Resets `id`'s [`LspState::Failed`] entries, for every language and
    /// both scopes, back to [`LspState::Off`] (see [`LspServer::reset_failed`])
    /// — a server in any other state (a healthy `Ready` one included) is
    /// left running, and nothing is started: the next request spawns it.
    ///
    /// Used when a repository's clone is relocated (docs/design.md §1「clone の
    /// 付け替え」): servers that failed while the clone was gone come back,
    /// without restarting (and re-indexing) the ones that never noticed.
    /// Both scopes, because a `Commit`-scope server that failed on the gone
    /// clone's commit worktree is just as stuck.
    pub fn restart_failed(&self, id: SessionId) {
        for language in LspLanguage::ALL {
            let state = self.language_state(language);
            let servers = state.servers.lock().unwrap();
            for scope in [LspScope::Head, LspScope::Commit] {
                if let Some(entry) = servers.get(&(id, scope)) {
                    entry.server.reset_failed();
                }
            }
        }
    }

    /// Resets EVERY session's [`LspState::Failed`] entry for `language`
    /// back to [`LspState::Off`] (see [`LspServer::reset_failed`]) — a
    /// session whose entry isn't `Failed` (including one with no entry at
    /// all) is untouched. Does NOT itself start anything: the next request
    /// for that (session, language) pair just lazily spawns, same as any
    /// other `Off` entry.
    ///
    /// Used by `POST /api/lsp/{lang}/retry` (Issue #130 stage 1,
    /// docs/design.md §8's "Language Server が無いときの提案") and, before it
    /// starts the session's own server, by `POST
    /// /api/sessions/{id}/lsp/{lang}/retry` (Issue #291): once a reader
    /// has (or claims to have) just installed/upgraded `language`'s server,
    /// this clears every session's stuck `Failed` state — across ALL
    /// sessions using this language, not just one, since the missing binary
    /// was never a per-session problem to begin with.
    pub fn reset_failed(&self, language: LspLanguage) {
        let state = self.language_state(language);
        let servers = state.servers.lock().unwrap();
        for entry in servers.values() {
            entry.server.reset_failed();
        }
    }

    /// Stops `language`'s server of EVERY session and both scopes, whatever its state
    /// (`Ready`, `Starting`, `Failed`), and puts the entry back to [`LspState::Off`]: the next
    /// request starts a new process, with whatever binary is installed by then. Used after
    /// `POST /api/lsp/{lang}/update` (docs/design.md §8 「入っている言語サーバーの更新」);
    /// [`LspManager::reset_failed`] only undoes `Failed`, so a running old version would stay.
    /// The entries stay in the map (they are not forgotten), so the sessions' LRU order and
    /// per-session directories are untouched.
    pub async fn restart_language(&self, language: LspLanguage) {
        let servers: Vec<Arc<LspServer>> = {
            let state = self.language_state(language);
            let servers = state.servers.lock().unwrap();
            servers
                .values()
                .map(|entry| Arc::clone(&entry.server))
                .collect()
        };
        futures_util::future::join_all(servers.iter().map(|server| server.restart())).await;
    }

    /// `language`'s install-target directory (Issue #115/#130 stage 2, see
    /// `lsp::install`'s module doc): `go env GOBIN`/`GOPATH`'s `bin` for Go,
    /// `npm prefix -g`'s bin directory for TypeScript — cached after a
    /// successful resolution, re-probed on every call otherwise. Used by
    /// [`LspManager::get`] itself (so a server that was just installed
    /// there can actually be spawned) and, via this same public method, by
    /// `serpiff-server`'s `GET /api/setup` probe and `GET
    /// /api/lsp/{lang}/install-plan` — the whole point of sharing one
    /// cache is that all three never disagree about this directory.
    pub async fn install_target_dir(&self, language: LspLanguage) -> Option<PathBuf> {
        self.install_dirs.resolve(language).await
    }

    /// Drops `language`'s cached [`LspManager::install_target_dir`], so the
    /// next call re-probes instead of trusting a value from before this
    /// install ran. Called once `POST /api/lsp/{lang}/install`
    /// (`routes::lsp_install::install`) finishes successfully — defensive
    /// freshness rather than a fix for any observed staleness (neither
    /// `go env`/`npm prefix -g`'s own answer is expected to change from one
    /// install to the next), so the very next spawn/probe for this
    /// language never relies on a directory resolved before the toolchain
    /// was fully set up.
    pub fn invalidate_install_target_dir(&self, language: LspLanguage) {
        self.install_dirs.invalidate(language);
    }

    /// Starts (or joins) an install of `language`'s server for `POST
    /// /api/lsp/{lang}/install`. `manager` is a clone of the caller's own
    /// `Arc<LspManager>`, not `&self` — [`InstallGuard`] owns it, so it can
    /// be moved into a `tokio::spawn`ed task with no lifetime to fight (the
    /// route handler needs that: `routes::lsp_install::install`'s own doc).
    ///
    /// - [`InstallLease::Started`]: no install of `language` is running —
    ///   the caller now owns it, and must call [`InstallGuard::finish`]
    ///   with the real outcome once the install actually finishes (or just
    ///   drop the guard on an early return/panic, which still clears the
    ///   "running" mark, just with no result to hand a waiter — see
    ///   [`InstallGuard`]'s own doc).
    /// - [`InstallLease::Wait`]: `language` already has one running (this
    ///   is a SECOND, concurrent `POST` for it — a second browser tab, or
    ///   the same reader reloading the page and pressing "Install…"
    ///   again) — a [`tokio::sync::watch::Receiver`] to await THAT SAME
    ///   install's own outcome (see [`wait_for_install`]), rather than
    ///   starting a second one or answering 409: both requests end up
    ///   reporting the exact same, real result.
    pub fn try_begin_install(manager: Arc<LspManager>, language: LspLanguage) -> InstallLease {
        let mut runs = manager.install_runs.lock().unwrap();
        if let Some(sender) = runs.get(&language) {
            return InstallLease::Wait(sender.subscribe());
        }
        let (sender, _receiver) = tokio::sync::watch::channel(None);
        runs.insert(language, sender);
        drop(runs);
        InstallLease::Started(InstallGuard { manager, language })
    }

    /// `id`'s current [`LspState`] for `language`, or [`LspState::Off`] if
    /// [`LspManager::get`] has never been called for that (session,
    /// language) pair (or it's since been stopped/evicted) — same "never
    /// started" meaning `Off` already has for a freshly built [`LspServer`].
    pub fn state(&self, id: SessionId, scope: LspScope, language: LspLanguage) -> LspState {
        self.language_state(language)
            .servers
            .lock()
            .unwrap()
            .get(&(id, scope))
            .map(|entry| entry.server.state())
            .unwrap_or(LspState::Off)
    }

    /// `id`'s current failure reason ([`LspServer::failure`]) for
    /// `language`, if it has an entry and is [`LspState::Failed`].
    pub fn failure(&self, id: SessionId, scope: LspScope, language: LspLanguage) -> Option<String> {
        self.language_state(language)
            .servers
            .lock()
            .unwrap()
            .get(&(id, scope))
            .and_then(|entry| entry.server.failure())
    }

    /// `id`'s [`LspServer::warning`] for `language` (a running server that
    /// answers incompletely: jdtls's failed import, Issue #316, or projects
    /// Roslyn failed to load, Issue #281; docs/design.md §8 "出ない理由を見せる"),
    /// if it has an entry. The caller
    /// shows it only while the state is [`LspState::Ready`].
    pub fn warning(
        &self,
        id: SessionId,
        scope: LspScope,
        language: LspLanguage,
    ) -> Option<LspWarning> {
        self.language_state(language)
            .servers
            .lock()
            .unwrap()
            .get(&(id, scope))
            .and_then(|entry| entry.server.warning())
    }

    /// `id`'s [`LspServer::progress`] for `language` (the server's own work,
    /// docs/design.md §8 "言語サーバーの進捗"), if it has an entry.
    pub fn progress(
        &self,
        id: SessionId,
        scope: LspScope,
        language: LspLanguage,
    ) -> Option<LspProgress> {
        self.language_state(language)
            .servers
            .lock()
            .unwrap()
            .get(&(id, scope))
            .and_then(|entry| entry.server.progress())
    }
}

/// The real result of one `POST /api/lsp/{lang}/install` run — shared,
/// via [`LspManager::try_begin_install`]'s [`InstallLease::Wait`], with
/// every concurrent request for the SAME language, not just reported back
/// to whichever one happened to start it. Plain data (no dependency on
/// `axum`/`serde` — `serpiff-server`'s own `routes::lsp_install::InstallResponse`
/// is built from this field-for-field); defined here, not in
/// `serpiff-server`, since [`LspManager`] itself has to name the type to
/// hold it in [`InstallGuard::finish`]'s own signature.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallOutcome {
    /// `true` iff the install command ran to completion and exited 0.
    pub ok: bool,
    /// `None` when the command never even started, or timed out;
    /// otherwise its real exit code.
    pub exit_code: Option<i32>,
    /// The tail of the command's combined stdout+stderr.
    pub output_tail: String,
    pub timed_out: bool,
}

/// [`LspManager::try_begin_install`]'s result — see that method's own doc.
pub enum InstallLease {
    Started(InstallGuard),
    Wait(tokio::sync::watch::Receiver<Option<InstallOutcome>>),
}

/// Held by whoever is currently running `POST /api/lsp/{lang}/install` for
/// this guard's own `language` — see [`LspManager::try_begin_install`].
/// Owns a full `Arc<LspManager>` clone (not a borrow — see that method's
/// own doc on why), so it can be moved into a `tokio::spawn`ed task with no
/// lifetime to fight.
///
/// The caller is expected to call [`InstallGuard::finish`] with the real
/// [`InstallOutcome`] once the install actually finishes. Dropping the
/// guard WITHOUT calling `finish` first (an early `?`/a panic while the
/// install is running) still clears the "running" mark — a language is
/// never left stuck "installing" by anything short of the process itself
/// dying — but leaves any concurrent [`InstallLease::Wait`]er with no real
/// result: their own `watch::Receiver` just observes the sender being
/// dropped with nothing ever sent, which [`wait_for_install`] reports as
/// `None` (the caller shows something like "the result is unknown, try
/// again", never a made-up exit code).
pub struct InstallGuard {
    manager: Arc<LspManager>,
    language: LspLanguage,
}

impl InstallGuard {
    /// Broadcasts `outcome` to every current [`InstallLease::Wait`]er (if
    /// any) and clears the "running" mark, so the NEXT `POST` for this
    /// language starts a fresh install rather than joining this
    /// (finished) one. Idempotent to call more than once (the second call
    /// finds nothing left to remove/send) — not that any caller needs to;
    /// `Drop` calling the same removal again afterward is what makes that
    /// property matter in practice.
    pub fn finish(&self, outcome: InstallOutcome) {
        let mut runs = self.manager.install_runs.lock().unwrap();
        if let Some(sender) = runs.remove(&self.language) {
            // No receivers left (every waiter already gave up/disconnected)
            // is not an error worth reporting — the whole point of a
            // `watch` channel is that nobody has to be listening.
            let _ = sender.send(Some(outcome));
        }
    }
}

impl Drop for InstallGuard {
    fn drop(&mut self) {
        self.manager
            .install_runs
            .lock()
            .unwrap()
            .remove(&self.language);
    }
}

/// Waits for [`InstallLease::Wait`]'s own install (started by some OTHER,
/// concurrent `POST /api/lsp/{lang}/install`) to finish, returning its real
/// [`InstallOutcome`] — or `None` if the guard that owned it was dropped
/// without ever calling [`InstallGuard::finish`] (a panic mid-install; see
/// that method's own doc).
pub async fn wait_for_install(
    mut receiver: tokio::sync::watch::Receiver<Option<InstallOutcome>>,
) -> Option<InstallOutcome> {
    loop {
        if let Some(outcome) = receiver.borrow().clone() {
            return Some(outcome);
        }
        if receiver.changed().await.is_err() {
            // The sender (the `InstallGuard` that started this install)
            // was dropped without ever sending a real outcome.
            return None;
        }
    }
}

/// Converts a server route's `line` (1-based, matching `DiffRow`'s own
/// numbering) and `character` (0-based, counted in `char`s — never UTF-16;
/// see `serpiff_lsp::Position`'s doc comment) into the [`serpiff_lsp::Position`]
/// an [`LspServer`] call needs, by reading `path`'s actual text out of
/// `worktree` and using [`serpiff_lsp::position_from_char`] — the one
/// place in the request path UTF-16 is dealt with, so nothing upstream of
/// this (the server route, the web frontend) ever has to.
///
/// `max_bytes` is the same cap [`crate::refs::read_source`] applies to a
/// `source` peek (the session's configured `max_diff_bytes`) — without it,
/// resting a pointer over an identifier in an arbitrarily large worktree
/// file would read the whole thing into memory just to find one line.
///
/// Fails with [`Error::InvalidPath`]/[`Error::PathNotFound`] for a bad or
/// nonexistent `path` (see [`crate::refs::resolve_worktree_path`]),
/// [`Error::FileTooLarge`] if `path` exceeds `max_bytes`,
/// [`Error::NotUtf8`] if the file isn't valid UTF-8 text, and
/// [`Error::InvalidPosition`] if `line` is past the file's last line (or
/// the file is empty). A `character` past the end of an otherwise valid
/// line is not an error — [`serpiff_lsp::position_from_char`] clamps it.
///
/// A route that also needs this same file's text for something else
/// afterward (declaration resolution, [`char_range`]) should call
/// [`resolve_request_position`] instead, which returns the text (and the
/// file's [`LspLanguage`]) alongside the position rather than making this
/// function's caller read the file again later.
pub fn lsp_position(
    worktree: &Path,
    path: &str,
    line: u32,
    character: usize,
    max_bytes: u64,
) -> Result<serpiff_lsp::Position> {
    let text = read_worktree_text(worktree, path, max_bytes)?;
    position_from_text(path, &text, line, character)
}

/// Like [`lsp_position`], but also returns the file's text and its
/// [`LspLanguage`] — for a route that needs the text for something else too
/// (declaration resolution via [`crate::refs::resolve_at_line`], or
/// [`char_range`] on the eventual LSP response) and would otherwise read
/// the exact same file a second or third time just for that, and needs the
/// language to know which server to call
/// ([`crate::lsp::LspManager::get`]) and how to interpret its response
/// (`routes::hover_doc::hover_doc`). One hover/`calls` request only ever
/// needs to read its own file once; this is the entry point that makes
/// that true.
///
/// This is the single choke point `hover`/`definition`/`calls` all pass
/// through before ever contacting a language server, so it's also where
/// docs/design.md §8's language-table dispatch is enforced server-side:
/// fails with [`Error::UnsupportedLspPath`] if `path` doesn't belong to any
/// language in [`LspLanguage::ALL`] ([`language_for_path`]). The web
/// already gates hover/peek/Calls client-side, per file, to whichever
/// language `lib/langByExtension.ts`'s `lspLanguageForPath` matches
/// against `lsp/status`'s own `languages` table (the same table this
/// function dispatches against, from the server's own side) — so in
/// practice this only guards a client that skips that check, or a path no
/// language in the table matches at all.
///
/// Checked *after* [`crate::refs::validate_relative_path`]'s cheap,
/// I/O-free syntactic check (so a path-traversal attempt still reports
/// [`Error::InvalidPath`] first, regardless of its extension — see that
/// function's own doc) but *before* the rest of [`read_worktree_text`]'s
/// work (existence, size, UTF-8) and [`position_from_text`] (an
/// out-of-range `line` on a file that was never going to be sent to a
/// language server anyway is less informative than just saying so).
///
/// Does NOT check whether `language` is actually *enabled*
/// ([`LspManager::is_language_enabled`]) — that's a separate, per-language
/// 503 check the caller makes once it knows which language this returned,
/// same as the old global [`LspManager::is_enabled`] check always was kept
/// separate from this function.
pub fn resolve_request_position(
    worktree: &Path,
    path: &str,
    line: u32,
    character: usize,
    max_bytes: u64,
) -> Result<(serpiff_lsp::Position, String, LspLanguage)> {
    crate::refs::validate_relative_path(path)?;
    let language =
        language_for_path(path).ok_or_else(|| Error::UnsupportedLspPath(path.to_string()))?;
    let text = read_worktree_text(worktree, path, max_bytes)?;
    let pos = position_from_text(path, &text, line, character)?;
    Ok((pos, text, language))
}

/// The shared core of [`lsp_position`]/[`resolve_request_position`], once
/// the file's `text` is already in hand.
fn position_from_text(
    path: &str,
    text: &str,
    line: u32,
    character: usize,
) -> Result<serpiff_lsp::Position> {
    if line == 0 || line > line_count(text) {
        return Err(Error::InvalidPosition {
            path: path.to_string(),
            line,
        });
    }
    // `line <= line_count(text)` above guarantees `line_text` finds it.
    let text_of_line = line_text(text, line).unwrap_or("");
    Ok(serpiff_lsp::position_from_char(
        line,
        character,
        text_of_line,
    ))
}

/// A [`serpiff_lsp::Range`] converted back to the human, `char`-counted
/// coordinates [`lsp_position`] takes as input — 1-based `line`, 0-based
/// `character` in `char`s — so a server response can carry a highlight
/// range (e.g. `hover`'s) without exposing the frontend to LSP's UTF-16
/// encoding at all, matching docs/design.md §8 "座標"'s "フロントに UTF-16
/// を意識させない".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct CharRange {
    /// 1-based.
    pub start_line: u32,
    /// 0-based, in `char`s.
    pub start_character: usize,
    /// 1-based.
    pub end_line: u32,
    /// 0-based, in `char`s.
    pub end_character: usize,
}

/// The inverse of [`lsp_position`] for a whole [`serpiff_lsp::Range`]: see
/// [`CharRange`]. Reads `path`'s text once (capped at `max_bytes`, same as
/// [`lsp_position`]) and converts both endpoints against their own
/// (possibly different) lines.
///
/// If the caller already has this file's text (e.g. from
/// [`resolve_request_position`], for the very request this range is a
/// response to), use [`char_range_from_text`] instead of reading it again
/// here.
pub fn char_range(
    worktree: &Path,
    path: &str,
    range: serpiff_lsp::Range,
    max_bytes: u64,
) -> Result<CharRange> {
    let text = read_worktree_text(worktree, path, max_bytes)?;
    Ok(char_range_from_text(&text, range))
}

/// The shared core of [`char_range`]/every caller with `text` already in
/// hand.
pub fn char_range_from_text(text: &str, range: serpiff_lsp::Range) -> CharRange {
    let start_line = range.start.line + 1;
    let end_line = range.end.line + 1;
    let start_text = line_text(text, start_line).unwrap_or("");
    let end_text = line_text(text, end_line).unwrap_or("");
    CharRange {
        start_line,
        start_character: serpiff_lsp::char_index_from_position(range.start, start_text),
        end_line,
        end_character: serpiff_lsp::char_index_from_position(range.end, end_text),
    }
}

/// Worktree files read at most once each, for a route that converts positions
/// in several files (`callers`: each caller's `from_ranges` are in the
/// caller's own file — docs/design.md §12 "呼び出し元（incoming、Issue #55）").
/// A file that can't be read (outside the worktree, missing, too large, not
/// UTF-8) is remembered as unreadable.
pub struct WorktreeTexts {
    worktree: PathBuf,
    max_bytes: u64,
    files: HashMap<String, Option<String>>,
}

impl WorktreeTexts {
    pub fn new(worktree: &Path, max_bytes: u64) -> Self {
        WorktreeTexts {
            worktree: worktree.to_path_buf(),
            max_bytes,
            files: HashMap::new(),
        }
    }

    /// Records the text of `path` that the caller already has, so it isn't
    /// read again.
    pub fn seed(&mut self, path: &str, text: String) {
        self.files.insert(path.to_string(), Some(text));
    }

    /// The text of the worktree-relative `path`, or `None` if it can't be read.
    pub fn get(&mut self, path: &str) -> Option<&str> {
        if !self.files.contains_key(path) {
            let text = read_worktree_text(&self.worktree, path, self.max_bytes).ok();
            self.files.insert(path.to_string(), text);
        }
        self.files.get(path).and_then(|t| t.as_deref())
    }
}

/// Validates and reads `path` from `worktree` as UTF-8 text, for
/// [`lsp_position`]/[`resolve_request_position`]/[`char_range`]. Fails
/// with [`Error::FileTooLarge`] if the file exceeds `max_bytes`, checked
/// from its metadata before the bytes are actually read into memory —
/// same order of checks as [`crate::refs::read_source`], applied for the
/// same reason.
fn read_worktree_text(worktree: &Path, path: &str, max_bytes: u64) -> Result<String> {
    let abs_path = crate::refs::resolve_worktree_path(worktree, path)?;
    let metadata = std::fs::metadata(&abs_path).map_err(Error::Io)?;
    if metadata.len() > max_bytes {
        return Err(Error::FileTooLarge(path.to_string()));
    }
    let bytes = match std::fs::read(&abs_path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(Error::PathNotFound(abs_path));
        }
        Err(e) => return Err(Error::Io(e)),
    };
    String::from_utf8(bytes).map_err(|_| Error::NotUtf8(path.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    use tempfile::TempDir;

    use crate::test_util::write_file;

    #[test]
    fn failure_code_names_only_the_known_reasons() {
        assert_eq!(
            failure_code(CPP_NO_COMPILE_COMMANDS_REASON),
            Some("cpp_no_compile_commands")
        );
        assert_eq!(
            failure_code(SWIFT_XCODE_REQUIRED_REASON),
            Some("swift_xcode_required")
        );
        assert_eq!(
            failure_code(KOTLIN_LSP_EXPIRED_REASON),
            Some("kotlin_lsp_expired")
        );
        assert_eq!(failure_code("could not read compile_commands.json"), None);
        assert_eq!(failure_code("xcodebuild failed: exit 65"), None);
    }

    fn exit_info(command: &Path, lines: &[&str]) -> serpiff_lsp::ExitInfo {
        serpiff_lsp::ExitInfo {
            command: command.to_path_buf(),
            stderr_tail: lines.iter().map(|l| l.to_string()).collect(),
        }
    }

    #[test]
    fn kotlin_exit_reason_needs_has_expired_on_some_stderr_line() {
        let cmd = Path::new("kotlin-lsp");
        let expired = exit_info(
            cmd,
            &["Log file: x", "This build of kotlin-server has expired."],
        );
        assert_eq!(
            kotlin_exit_reason(&expired),
            Some(KOTLIN_LSP_EXPIRED_REASON.to_string())
        );
        assert_eq!(kotlin_exit_reason(&exit_info(cmd, &["boom"])), None);
        assert_eq!(kotlin_exit_reason(&exit_info(cmd, &[])), None);
    }

    #[test]
    fn kotlin_expired_matches_the_recorded_path_and_time_only() {
        let dir = TempDir::new().unwrap();
        let bin = dir.path().join("kotlin-lsp");
        write_file(dir.path(), "kotlin-lsp", "x");
        let manager = LspManager::new(manager_config(2));
        let classify = kotlin_exit_classifier(&manager.kotlin_expired);
        let info = exit_info(&bin, &["This build of kotlin-server has expired."]);

        assert!(!manager.kotlin_expired(&bin), "nothing recorded yet");
        assert_eq!(classify(&info), Some(KOTLIN_LSP_EXPIRED_REASON.to_string()));
        assert!(manager.kotlin_expired(&bin));
        assert!(manager.kotlin_expired(&bin), "a match keeps the record");

        // A different modification time drops the record.
        let file = std::fs::OpenOptions::new().write(true).open(&bin).unwrap();
        file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(3600))
            .unwrap();
        assert!(!manager.kotlin_expired(&bin));
        assert!(manager.kotlin_expired.lock().unwrap().is_none());

        // A different path drops it too.
        let other = dir.path().join("other");
        write_file(dir.path(), "other", "x");
        assert_eq!(classify(&info), Some(KOTLIN_LSP_EXPIRED_REASON.to_string()));
        assert!(!manager.kotlin_expired(&other));
        assert!(manager.kotlin_expired.lock().unwrap().is_none());
    }

    #[test]
    fn kotlin_exit_without_a_readable_path_returns_the_reason_but_records_nothing() {
        let manager = LspManager::new(manager_config(2));
        let classify = kotlin_exit_classifier(&manager.kotlin_expired);
        let info = exit_info(Path::new("no-such-kotlin-lsp"), &["has expired"]);
        assert_eq!(classify(&info), Some(KOTLIN_LSP_EXPIRED_REASON.to_string()));
        assert!(manager.kotlin_expired.lock().unwrap().is_none());
    }

    #[test]
    fn started_hooks_are_composed_for_kotlin_and_left_as_before_for_the_rest() {
        let manager = LspManager::new(manager_config(2));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&calls);
        manager.set_on_started(Arc::new(move |language| {
            seen.lock().unwrap().push(language)
        }));
        let config = |language| {
            let mut config = LspConfig::new(PathBuf::from("/tmp"));
            manager.apply_started_hooks(&mut config, language);
            config
        };
        let kotlin = config(LspLanguage::Kotlin);
        assert!(kotlin.exit_classifier.is_some());
        (kotlin.on_initialized.expect("kotlin on_initialized"))();
        let go = config(LspLanguage::Go);
        assert!(go.exit_classifier.is_none());
        (go.on_initialized.expect("go on_initialized"))();
        assert_eq!(
            *calls.lock().unwrap(),
            vec![LspLanguage::Kotlin, LspLanguage::Go]
        );

        // Without a hook only Kotlin gets an `on_initialized`.
        let bare = LspManager::new(manager_config(2));
        let mut kotlin = LspConfig::new(PathBuf::from("/tmp"));
        bare.apply_started_hooks(&mut kotlin, LspLanguage::Kotlin);
        assert!(kotlin.on_initialized.is_some() && kotlin.exit_classifier.is_some());
        let mut go = LspConfig::new(PathBuf::from("/tmp"));
        bare.apply_started_hooks(&mut go, LspLanguage::Go);
        assert!(go.on_initialized.is_none() && go.exit_classifier.is_none());
    }

    #[test]
    fn kotlin_initialize_forgets_the_expired_build_and_runs_the_hook() {
        let dir = TempDir::new().unwrap();
        let bin = dir.path().join("kotlin-lsp");
        write_file(dir.path(), "kotlin-lsp", "x");
        let manager = LspManager::new(manager_config(2));
        kotlin_exit_classifier(&manager.kotlin_expired)(&exit_info(&bin, &["has expired"]));
        assert!(manager.kotlin_expired(&bin));

        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&calls);
        let hook: StartedHook = Arc::new(move |language| seen.lock().unwrap().push(language));
        kotlin_on_initialized(&manager.kotlin_expired, Some(hook))();
        assert!(!manager.kotlin_expired(&bin));
        assert_eq!(*calls.lock().unwrap(), vec![LspLanguage::Kotlin]);
    }

    /// A generous cap, for tests that aren't exercising `max_bytes` itself.
    const AMPLE_BYTES: u64 = 5 * 1024 * 1024;

    fn language_config(command: &str, max_servers: usize) -> LspServerConfig {
        LspServerConfig {
            command: command.to_string(),
            args: Vec::new(),
            max_servers,
            enabled: true,
        }
    }

    fn manager_config(max_servers: usize) -> LspManagerConfig {
        LspManagerConfig {
            enabled: true,
            go: language_config("gopls", max_servers),
            typescript: language_config("tsc", max_servers),
            rust: language_config("rust-analyzer", max_servers),
            kotlin: language_config("kotlin-lsp", max_servers),
            swift: language_config("sourcekit-lsp", max_servers),
            java: language_config("jdtls", max_servers),
            csharp: language_config("roslyn-language-server", max_servers),
            python: language_config("ty", max_servers),
            cpp: language_config("clangd", max_servers),
            perl: language_config("perl-lsp", max_servers),
            cargo_target_root: PathBuf::from("/tmp/does-not-need-to-exist/cargo-target"),
            kotlin_system_path_root: PathBuf::from("/tmp/does-not-need-to-exist/kotlin-lsp"),
            swiftpm_scratch_root: PathBuf::from("/tmp/does-not-need-to-exist/swiftpm-scratch"),
            jdtls_data_root: PathBuf::from("/tmp/does-not-need-to-exist/jdtls"),
            roslyn_artifacts_root: PathBuf::from("/tmp/does-not-need-to-exist/csharp"),
            clangd_data_root: PathBuf::from("/tmp/does-not-need-to-exist/cpp"),
            xcode_data_root: PathBuf::from("/tmp/does-not-need-to-exist/xcode"),
            lsp_orphans_root: PathBuf::from("/tmp/does-not-need-to-exist/lsp-orphans"),
        }
    }

    /// Like [`manager_config`], but pointing every language at a command
    /// that can never spawn — for [`reset_failed`]'s own tests, which (unlike
    /// every other test in this module) need a server to actually reach
    /// [`LspState::Failed`], and so must not risk a REAL `gopls`/`tsc`/
    /// `rust-analyzer`/`kotlin-lsp` on this machine's own `PATH` answering
    /// successfully instead.
    fn broken_manager_config(max_servers: usize) -> LspManagerConfig {
        LspManagerConfig {
            enabled: true,
            go: language_config("serpiff-core-test-nonexistent-binary", max_servers),
            typescript: language_config("serpiff-core-test-nonexistent-binary", max_servers),
            rust: language_config("serpiff-core-test-nonexistent-binary", max_servers),
            kotlin: language_config("serpiff-core-test-nonexistent-binary", max_servers),
            swift: language_config("serpiff-core-test-nonexistent-binary", max_servers),
            java: language_config("serpiff-core-test-nonexistent-binary", max_servers),
            csharp: language_config("serpiff-core-test-nonexistent-binary", max_servers),
            python: language_config("serpiff-core-test-nonexistent-binary", max_servers),
            cpp: language_config("serpiff-core-test-nonexistent-binary", max_servers),
            perl: language_config("serpiff-core-test-nonexistent-binary", max_servers),
            cargo_target_root: PathBuf::from("/tmp/does-not-need-to-exist/cargo-target"),
            kotlin_system_path_root: PathBuf::from("/tmp/does-not-need-to-exist/kotlin-lsp"),
            swiftpm_scratch_root: PathBuf::from("/tmp/does-not-need-to-exist/swiftpm-scratch"),
            jdtls_data_root: PathBuf::from("/tmp/does-not-need-to-exist/jdtls"),
            roslyn_artifacts_root: PathBuf::from("/tmp/does-not-need-to-exist/csharp"),
            clangd_data_root: PathBuf::from("/tmp/does-not-need-to-exist/cpp"),
            xcode_data_root: PathBuf::from("/tmp/does-not-need-to-exist/xcode"),
            lsp_orphans_root: PathBuf::from("/tmp/does-not-need-to-exist/lsp-orphans"),
        }
    }

    /// A repo id for tests that don't care what it is — only Rust's launch
    /// settings ([`LspManager::cargo_target_dir`]) ever look at it.
    const REPO: RepoId = RepoId(1);

    const GO: LspLanguage = LspLanguage::Go;
    const TS: LspLanguage = LspLanguage::TypeScript;
    const RUST: LspLanguage = LspLanguage::Rust;
    const KOTLIN: LspLanguage = LspLanguage::Kotlin;
    const SWIFT: LspLanguage = LspLanguage::Swift;
    const JAVA: LspLanguage = LspLanguage::Java;

    #[test]
    fn language_for_path_dispatches_go_typescript_rust_and_kotlin() {
        assert_eq!(language_for_path("a.go"), Some(GO));
        assert_eq!(language_for_path("a.ts"), Some(TS));
        assert_eq!(language_for_path("a.tsx"), Some(TS));
        assert_eq!(language_for_path("a.mts"), Some(TS));
        assert_eq!(language_for_path("a.cts"), Some(TS));
        assert_eq!(language_for_path("a.d.ts"), Some(TS));
        assert_eq!(language_for_path("a.rs"), Some(RUST));
        assert_eq!(language_for_path("a.kt"), Some(KOTLIN));
        assert_eq!(language_for_path("a.kts"), Some(KOTLIN));
        assert_eq!(language_for_path("Sources/App/main.swift"), Some(SWIFT));
        assert_eq!(language_for_path("src/main/java/App.java"), Some(JAVA));
        assert_eq!(language_for_path("A.JAVA"), None);
        assert_eq!(language_for_path("a.md"), None);
        for js in ["a.js", "a.jsx", "a.mjs", "a.cjs"] {
            assert_eq!(language_for_path(js), Some(TS), "{js}");
        }
        assert_eq!(language_for_path("a.JS"), None);
    }

    #[test]
    fn requires_trust_is_true_for_everything_but_go_and_typescript() {
        assert!(!GO.requires_trust());
        assert!(!TS.requires_trust());
        assert!(RUST.requires_trust());
        assert!(KOTLIN.requires_trust());
        assert!(SWIFT.requires_trust());
        assert!(JAVA.requires_trust());
        assert!(LspLanguage::CSharp.requires_trust());
    }

    #[test]
    fn language_table_entries_have_distinct_display_and_server_names() {
        // Issue #130 stage 1: `display_name` names the LANGUAGE, `server_name`
        // names the language SERVER's own binary — the two happen to
        // coincide for neither Go nor TypeScript, so a caller mixing them up
        // would show a visibly wrong pairing (e.g. "Go server: tsc").
        assert_eq!(GO.display_name(), "Go");
        assert_eq!(GO.server_name(), "gopls");
        assert_eq!(TS.display_name(), "TypeScript");
        assert_eq!(TS.server_name(), "tsc");
        assert_eq!(RUST.display_name(), "Rust");
        assert_eq!(RUST.server_name(), "rust-analyzer");
        assert_eq!(KOTLIN.display_name(), "Kotlin");
        assert_eq!(KOTLIN.server_name(), "kotlin-lsp");
        assert_eq!(SWIFT.display_name(), "Swift");
        assert_eq!(SWIFT.server_name(), "sourcekit-lsp");
        assert_eq!(SWIFT.id(), "swift");
        assert_eq!(SWIFT.extensions(), &["swift"]);
        assert_eq!(JAVA.display_name(), "Java");
        assert_eq!(JAVA.server_name(), "jdtls");
        assert_eq!(JAVA.id(), "java");
        assert_eq!(JAVA.extensions(), &["java"]);
    }

    #[test]
    fn install_command_matches_the_install_tool_it_names() {
        assert!(GO.install_command().starts_with(GO.install_tool().unwrap()));
        assert!(TS.install_command().starts_with(TS.install_tool().unwrap()));
        assert!(
            RUST.install_command()
                .starts_with(RUST.install_tool().unwrap())
        );
    }

    #[test]
    fn kotlin_has_no_install_tool_issue_245() {
        // Issue #245: Kotlin's `install_command` is a compound shell command
        // (`brew install ... && xattr ...`) serpiff never runs on the
        // reader's behalf — there is no tool to probe/resolve at all.
        assert_eq!(KOTLIN.install_tool(), None);
    }

    #[test]
    fn kotlin_install_command_is_the_brew_cask_only_on_macos_review_fix_b4() {
        // Review fix b4: Homebrew's cask mechanism and `xattr` are both
        // macOS-only — Linux must NOT get the same command (the bug this
        // pins: the old check was `cfg!(windows)`, which wrongly gave Linux
        // the macOS-only brew command too).
        if cfg!(target_os = "macos") {
            assert!(
                KOTLIN
                    .install_command()
                    .starts_with("brew install --cask kotlin-lsp")
            );
        } else {
            assert_eq!(
                KOTLIN.install_command(),
                "https://github.com/Kotlin/kotlin-lsp/releases"
            );
        }
    }

    #[test]
    fn swift_has_no_install_tool_and_an_os_dependent_install_command() {
        // docs/design.md §8 "Swift" → "Setup とインストール": no Install…
        // button (the toolchain isn't a one-command install); guidance only.
        assert_eq!(SWIFT.install_tool(), None);
        if cfg!(target_os = "macos") {
            assert_eq!(SWIFT.install_command(), "xcode-select --install");
        } else {
            assert_eq!(SWIFT.install_command(), "https://www.swift.org/install/");
        }
    }

    #[test]
    fn java_has_no_install_tool_and_an_os_dependent_install_command() {
        // docs/design.md §8 "Java" → "Setup とインストール".
        assert_eq!(JAVA.install_tool(), None);
        if cfg!(target_os = "macos") {
            assert_eq!(JAVA.install_command(), "brew install jdtls");
        } else {
            assert_eq!(
                JAVA.install_command(),
                "https://download.eclipse.org/jdtls/milestones/"
            );
        }
    }

    #[tokio::test]
    async fn java_launch_settings_add_jvm_arg_data_dir_options_did_open_and_readiness() {
        let manager = LspManager::new(manager_config(2));
        let mut config = LspConfig::new(PathBuf::from("/tmp/does-not-need-to-exist"));
        config.args = vec!["--jvm-arg=-Xmx2g".to_string()];
        manager.apply_launch_settings(&mut config, JAVA, SessionId(7), LspScope::Head, REPO, None);
        assert_eq!(
            config.args,
            vec![
                "--jvm-arg=-Xmx2g".to_string(),
                "--jvm-arg=-Djava.import.generatesMetadataFilesAtProjectRoot=false".to_string(),
                "-data".to_string(),
                PathBuf::from("/tmp/does-not-need-to-exist/jdtls")
                    .join("7")
                    .to_string_lossy()
                    .into_owned(),
            ]
        );
        assert_eq!(config.open_documents_language_id.as_deref(), Some("java"));
        assert_eq!(
            config.readiness_signal,
            Some(serpiff_lsp::ReadinessSignal::JdtlsLanguageStatus)
        );
        assert_eq!(
            config.initialization_options,
            Some(serde_json::json!({
                "settings": {"java": {"autobuild": {"enabled": false}}}
            }))
        );
        // Swift's / Kotlin's settings don't leak into Java.
        assert!(config.readiness_request.is_none());
        assert!(config.workspace_folders_resolver.is_none());
        assert!(!config.kill_process_tree);
    }

    #[tokio::test]
    async fn java_launch_settings_keep_a_user_configured_data_dir() {
        let manager = LspManager::new(manager_config(2));
        let mut config = LspConfig::new(PathBuf::from("/tmp/does-not-need-to-exist"));
        config.args = vec!["-data".to_string(), "/custom/ws".to_string()];
        manager.apply_launch_settings(&mut config, JAVA, SessionId(7), LspScope::Head, REPO, None);
        // The JVM argument is always added; `-data` only when absent.
        assert_eq!(
            config.args,
            vec![
                "-data".to_string(),
                "/custom/ws".to_string(),
                "--jvm-arg=-Djava.import.generatesMetadataFilesAtProjectRoot=false".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn stop_removes_only_that_sessions_jdtls_data_directory() {
        let tmp = TempDir::new().expect("tempdir");
        let mut config = manager_config(2);
        config.jdtls_data_root = tmp.path().join("jdtls");
        let manager = LspManager::new(config);
        let one = tmp.path().join("jdtls").join("1");
        let two = tmp.path().join("jdtls").join("2");
        std::fs::create_dir_all(one.join(".metadata")).unwrap();
        std::fs::create_dir_all(&two).unwrap();

        manager.stop(SessionId(1)).await;
        assert!(!one.exists());
        assert!(two.exists());
        manager.stop(SessionId(3)).await; // never had one: fine
    }

    #[test]
    fn remove_orphan_scratch_also_sweeps_jdtls_data_directories() {
        let tmp = TempDir::new().expect("tempdir");
        let mut config = manager_config(2);
        config.jdtls_data_root = tmp.path().join("jdtls");
        let manager = LspManager::new(config);
        let live = tmp.path().join("jdtls").join("1");
        let orphan = tmp.path().join("jdtls").join("2");
        let other = tmp.path().join("jdtls").join("not-a-session");
        for dir in [&live, &orphan, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        manager.remove_orphan_scratch(&[SessionId(1)].into_iter().collect());
        assert!(live.exists());
        assert!(!orphan.exists());
        assert!(other.exists());
    }

    #[test]
    fn remove_orphan_scratch_also_sweeps_kotlin_system_path_directories() {
        let tmp = TempDir::new().expect("tempdir");
        let mut config = manager_config(2);
        config.kotlin_system_path_root = tmp.path().join("kotlin-lsp");
        let manager = LspManager::new(config);
        let root = tmp.path().join("kotlin-lsp");
        let kept = ["1", "1-commit", "not-a-session"].map(|name| root.join(name));
        let removed = ["2", "2-commit"].map(|name| root.join(name));
        for dir in kept.iter().chain(removed.iter()) {
            std::fs::create_dir_all(dir).unwrap();
        }
        manager.remove_orphan_scratch(&[SessionId(1)].into_iter().collect());
        assert!(kept.iter().all(|dir| dir.exists()));
        assert!(removed.iter().all(|dir| !dir.exists()));
    }

    #[tokio::test]
    async fn stop_removes_only_that_sessions_roslyn_artifacts_directory() {
        let tmp = TempDir::new().expect("tempdir");
        let mut config = manager_config(2);
        config.roslyn_artifacts_root = tmp.path().join("csharp");
        let manager = LspManager::new(config);
        let one = tmp.path().join("csharp").join("1");
        let two = tmp.path().join("csharp").join("2");
        std::fs::create_dir_all(one.join("obj")).unwrap();
        std::fs::create_dir_all(&two).unwrap();

        manager.stop(SessionId(1)).await;
        assert!(!one.exists());
        assert!(two.exists());
    }

    #[test]
    fn remove_orphan_scratch_also_sweeps_roslyn_artifacts_directories() {
        let tmp = TempDir::new().expect("tempdir");
        let mut config = manager_config(2);
        config.roslyn_artifacts_root = tmp.path().join("csharp");
        let manager = LspManager::new(config);
        let live = tmp.path().join("csharp").join("1");
        let orphan = tmp.path().join("csharp").join("2");
        let other = tmp.path().join("csharp").join("not-a-session");
        for dir in [&live, &orphan, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        manager.remove_orphan_scratch(&[SessionId(1)].into_iter().collect());
        assert!(live.exists());
        assert!(!orphan.exists());
        assert!(other.exists());
    }

    #[tokio::test]
    async fn csharp_launch_settings_set_the_environment_did_open_and_readiness() {
        let mut manager_config = manager_config(2);
        manager_config.roslyn_artifacts_root = PathBuf::from("/data/csharp");
        let manager = LspManager::new(manager_config);
        let mut config = LspConfig::new(PathBuf::from("/tmp/does-not-need-to-exist"));
        config.args = vec!["--stdio".to_string()];
        manager.apply_launch_settings(
            &mut config,
            LspLanguage::CSharp,
            SessionId(7),
            LspScope::Head,
            REPO,
            None,
        );
        // `args` are the reader's alone; no `--autoLoadProjects`, no
        // `workspaceFolders`.
        assert_eq!(config.args, vec!["--stdio".to_string()]);
        assert!(config.workspace_folders_resolver.is_none());
        assert!(config.project_open_resolver.is_some());
        let env: std::collections::HashMap<_, _> = config.extra_env.iter().cloned().collect();
        assert_eq!(env["UseArtifactsOutput"], "true");
        assert_eq!(
            PathBuf::from(&env["ArtifactsPath"]),
            PathBuf::from("/data/csharp").join("7")
        );
        assert_eq!(env["NuGetAudit"], "false");
        assert_eq!(env["MSBUILDDISABLENODEREUSE"], "1");
        assert_eq!(env["DOTNET_CLI_TELEMETRY_OPTOUT"], "1");
        assert_eq!(env["LC_ALL"], "en_US.UTF-8");
        assert_eq!(
            config.readiness_signal,
            Some(serpiff_lsp::ReadinessSignal::RoslynProjectInitialization)
        );
        assert_eq!(config.open_documents_language_id.as_deref(), Some("csharp"));
        assert!(config.kill_process_tree);
        assert!(config.widen_empty_ranges);
        assert!(config.limit_outgoing_to_item_range);
    }

    #[test]
    fn csharp_is_a_trust_requiring_language_with_a_dotnet_install() {
        let csharp = LspLanguage::CSharp;
        assert_eq!(csharp.id(), "csharp");
        assert!(csharp.requires_trust());
        assert_eq!(csharp.install_tool(), Some("dotnet"));
        assert_eq!(
            csharp.install_command(),
            "dotnet tool install --global roslyn-language-server --prerelease"
        );
        assert_eq!(csharp.display_name(), "C#");
        assert_eq!(csharp.server_name(), "Roslyn");
        assert_eq!(csharp.extensions(), &["cs"]);
        assert_eq!(language_for_path("src/Greeter.cs"), Some(csharp));
        assert_eq!(language_for_path("src/Greeter.CS"), None);
    }

    #[test]
    fn python_is_an_untrusted_language_with_a_uv_install() {
        let python = LspLanguage::Python;
        assert_eq!(python.id(), "python");
        assert!(!python.requires_trust());
        assert_eq!(python.install_tool(), Some("uv"));
        assert_eq!(python.install_command(), "uv tool install ty@latest");
        assert_eq!(python.display_name(), "Python");
        assert_eq!(python.server_name(), "ty");
        assert_eq!(python.extensions(), &["py", "pyi"]);
        assert_eq!(language_for_path("pkg/core.py"), Some(python));
        assert_eq!(language_for_path("pkg/core.pyi"), Some(python));
        assert_eq!(language_for_path("pkg/core.PY"), None);
        assert_eq!(language_for_path("pkg/core.pyw"), None);
    }

    #[test]
    fn remove_orphan_scratch_also_sweeps_clangd_data_directories() {
        let tmp = TempDir::new().unwrap();
        let mut config = manager_config(2);
        config.clangd_data_root = tmp.path().join("cpp");
        let manager = LspManager::new(config);
        let live = tmp.path().join("cpp").join("1");
        let orphan = tmp.path().join("cpp").join("2");
        for dir in [&live, &orphan] {
            std::fs::create_dir_all(dir.join(".cache/clangd/index")).unwrap();
        }
        manager.remove_orphan_scratch(&[SessionId(1)].into_iter().collect());
        assert!(live.exists());
        assert!(!orphan.exists());
    }

    #[tokio::test]
    async fn stop_removes_the_clangd_data_directory() {
        let tmp = TempDir::new().unwrap();
        let mut config = manager_config(2);
        config.clangd_data_root = tmp.path().join("cpp");
        let manager = LspManager::new(config);
        let dir = tmp.path().join("cpp").join("5");
        std::fs::create_dir_all(&dir).unwrap();
        manager.stop(SessionId(5)).await;
        assert!(!dir.exists());
    }

    #[test]
    fn remove_orphan_scratch_also_sweeps_xcode_data_directories() {
        let tmp = TempDir::new().unwrap();
        let mut config = manager_config(2);
        config.xcode_data_root = tmp.path().join("xcode");
        let manager = LspManager::new(config);
        let live = tmp.path().join("xcode").join("1");
        let orphan = tmp.path().join("xcode").join("2");
        let other = tmp.path().join("xcode").join("not-a-session");
        for dir in [&live, &orphan, &other] {
            std::fs::create_dir_all(dir.join("dd/Build")).unwrap();
        }
        manager.remove_orphan_scratch(&[SessionId(1)].into_iter().collect());
        assert!(live.exists());
        assert!(!orphan.exists());
        assert!(other.exists());
    }

    #[tokio::test]
    async fn stop_removes_only_that_sessions_xcode_data_directory_in_both_scopes() {
        let tmp = TempDir::new().unwrap();
        let mut config = manager_config(2);
        config.xcode_data_root = tmp.path().join("xcode");
        let manager = LspManager::new(config);
        let head = tmp.path().join("xcode").join("5");
        let commit = tmp.path().join("xcode").join("5-commit");
        let other = tmp.path().join("xcode").join("6");
        for dir in [&head, &commit, &other] {
            std::fs::create_dir_all(dir.join("dd")).unwrap();
        }
        manager.stop_scope(SessionId(5), LspScope::Commit).await;
        assert!(head.exists());
        assert!(!commit.exists());
        manager.stop(SessionId(5)).await;
        assert!(!head.exists());
        assert!(other.exists());
    }

    #[tokio::test]
    async fn cpp_launch_settings_add_the_clangd_arguments_did_open_and_readiness() {
        let mut manager_config = manager_config(2);
        manager_config.clangd_data_root = PathBuf::from("/data/cpp");
        let manager = LspManager::new(manager_config);
        let mut config = LspConfig::new(PathBuf::from("/tmp/does-not-need-to-exist"));
        config.args = vec!["--header-insertion=never".to_string()];
        manager.apply_launch_settings(
            &mut config,
            LspLanguage::Cpp,
            SessionId(7),
            LspScope::Head,
            REPO,
            None,
        );
        // The reader's own arguments first, then serpiff's; never
        // `--query-driver`.
        assert_eq!(
            config.args,
            vec![
                "--header-insertion=never".to_string(),
                "--background-index".to_string(),
                format!(
                    "--compile-commands-dir={}",
                    PathBuf::from("/data/cpp").join("7").display()
                ),
                "--log=error".to_string(),
            ]
        );
        assert!(!config.args.iter().any(|a| a.contains("query-driver")));
        assert_eq!(
            config.readiness_signal,
            Some(serpiff_lsp::ReadinessSignal::ClangdBackgroundIndex)
        );
        assert_eq!(config.open_documents_language_id.as_deref(), Some("cpp"));
        assert!(config.outgoing_via_definition);
        assert!(config.prelaunch_check.is_some());
        assert!(config.extra_env.is_empty());
    }

    #[tokio::test]
    async fn the_cpp_prelaunch_check_prepares_the_compile_commands_directory() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("wt");
        touch(&root.join("build/compile_commands.json"));
        std::fs::write(root.join("build/compile_commands.json"), "[]").unwrap();
        let mut manager_config = manager_config(2);
        manager_config.clangd_data_root = tmp.path().join("cpp");
        let manager = LspManager::new(manager_config);
        let mut config = LspConfig::new(root.clone());
        manager.apply_launch_settings(
            &mut config,
            LspLanguage::Cpp,
            SessionId(3),
            LspScope::Head,
            REPO,
            None,
        );
        let check = config.prelaunch_check.unwrap();
        assert_eq!(check(), Ok(None), "no source file listed, nothing to open");
        assert!(tmp.path().join("cpp/3/compile_commands.json").is_file());

        std::fs::remove_file(root.join("build/compile_commands.json")).unwrap();
        assert_eq!(check(), Err(CPP_NO_COMPILE_COMMANDS_REASON.to_string()));
    }

    #[test]
    fn cpp_is_a_trust_requiring_language_with_guidance_only_install() {
        let cpp = LspLanguage::Cpp;
        assert_eq!(cpp.id(), "cpp");
        assert!(cpp.requires_trust());
        assert_eq!(cpp.install_tool(), None);
        if cfg!(target_os = "macos") {
            assert_eq!(cpp.install_command(), "xcode-select --install");
        } else {
            assert_eq!(
                cpp.install_command(),
                "https://clangd.llvm.org/installation"
            );
        }
        assert_eq!(cpp.display_name(), "C/C++");
        assert_eq!(cpp.server_name(), "clangd");
        assert_eq!(cpp.extensions().len(), 14);
        // Issue #336: `.c` shares the entry (C is no language of its own).
        for path in [
            "a.cpp",
            "a.cc",
            "a.hpp",
            "include/a.h",
            "a.cppm",
            "a.inl",
            "a.c",
            "src/main.c",
        ] {
            assert_eq!(language_for_path(path), Some(cpp), "{path}");
        }
        assert_eq!(language_for_path("a.C"), None);
        assert_eq!(language_for_path("a.CPP"), None);
        for extension in cpp.extensions() {
            assert!(cpp.matches(&format!("x.{extension}")), "{extension}");
        }
    }

    fn touch(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    // -- Perl (Issue #423, docs/design.md §8 "Perl") ------------------------

    #[test]
    fn perl_is_an_untrusted_language_with_a_cargo_install() {
        let perl = LspLanguage::Perl;
        assert_eq!(perl.id(), "perl");
        assert!(!perl.requires_trust());
        assert_eq!(perl.install_tool(), Some("cargo"));
        assert_eq!(perl.install_command(), "cargo install --locked perl-lsp");
        assert_eq!(perl.display_name(), "Perl");
        assert_eq!(perl.server_name(), "perl-lsp");
        assert_eq!(perl.extensions(), &["pl", "pm", "t", "PL", "psgi"]);
        for path in [
            "lib/My/Greeter.pm",
            "script.pl",
            "t/basic.t",
            "Makefile.PL",
            "app.psgi",
        ] {
            assert_eq!(language_for_path(path), Some(perl), "{path}");
        }
        assert_eq!(language_for_path("lib/a.PM"), None);
    }

    fn join(paths: &[&Path]) -> std::ffi::OsString {
        std::env::join_paths(paths).unwrap()
    }

    #[test]
    fn a_perl_path_list_loses_relative_and_empty_elements_and_keeps_absolute_ones() {
        let tmp = TempDir::new().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        let value = join(&[Path::new("lib"), &a, Path::new(""), Path::new("./x"), &b]);
        assert_eq!(sanitize_perl_path_list(&value), Some(join(&[&a, &b])));
        // Nothing left: the variable goes away.
        assert_eq!(
            sanitize_perl_path_list(&join(&[Path::new("lib"), Path::new("")])),
            None
        );
        assert_eq!(sanitize_perl_path_list(std::ffi::OsStr::new("")), None);
    }

    #[test]
    fn perl5lib_gets_the_original_repository_local_lib_first_when_the_worktree_has_none() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        let worktree = tmp.path().join("worktree");
        std::fs::create_dir_all(&worktree).unwrap();
        let origin_local = repo.join("local").join("lib").join("perl5");
        std::fs::create_dir_all(&origin_local).unwrap();
        let user = tmp.path().join("user-lib");
        let current = join(&[Path::new("lib"), &user]);

        // Managed, worktree without local/lib/perl5: put first, after cleaning.
        assert_eq!(
            perl5lib_value(&worktree, Some(&repo), Some(&current), None),
            Some(join(&[&origin_local, &user]))
        );
        // No inherited value at all.
        assert_eq!(
            perl5lib_value(&worktree, Some(&repo), None, None),
            Some(join(&[&origin_local]))
        );
        // Created here: the cleaned PERLLIB follows (perl skips it otherwise).
        let perllib = tmp.path().join("perllib");
        let perllib_value = join(&[Path::new("rel"), &perllib]);
        assert_eq!(
            perl5lib_value(&worktree, Some(&repo), None, Some(&perllib_value)),
            Some(join(&[&origin_local, &perllib]))
        );
        assert_eq!(
            perl5lib_value(
                &worktree,
                Some(&repo),
                Some(std::ffi::OsStr::new("lib")),
                Some(&perllib_value)
            ),
            Some(join(&[&origin_local, &perllib]))
        );
        // Inherited PERL5LIB: PERLLIB stays out of it (it is its own variable).
        assert_eq!(
            perl5lib_value(&worktree, Some(&repo), Some(&current), Some(&perllib_value)),
            Some(join(&[&origin_local, &user]))
        );
        // Without the origin nothing is created, so PERLLIB is not merged.
        assert_eq!(
            perl5lib_value(&worktree, None, None, Some(&perllib_value)),
            None
        );
        // External session: only the cleaning.
        assert_eq!(
            perl5lib_value(&worktree, None, Some(&current), None),
            Some(join(&[&user]))
        );
        assert_eq!(perl5lib_value(&worktree, None, None, None), None);
        // The worktree has its own local/lib/perl5: nothing is added.
        std::fs::create_dir_all(worktree.join("local").join("lib").join("perl5")).unwrap();
        assert_eq!(
            perl5lib_value(&worktree, Some(&repo), Some(&current), None),
            Some(join(&[&user]))
        );
        // The original repository has none either.
        let bare = tmp.path().join("bare");
        std::fs::create_dir_all(&bare).unwrap();
        let other_worktree = tmp.path().join("other");
        std::fs::create_dir_all(&other_worktree).unwrap();
        assert_eq!(
            perl5lib_value(&other_worktree, Some(&bare), None, None),
            None
        );
    }

    #[test]
    fn perl_launch_settings_clean_the_environment_and_reinstate_the_lists() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        let worktree = tmp.path().join("worktree");
        std::fs::create_dir_all(&worktree).unwrap();
        let origin_local = repo.join("local").join("lib").join("perl5");
        std::fs::create_dir_all(&origin_local).unwrap();
        let user = tmp.path().join("user-lib");
        let perllib = tmp.path().join("perllib");

        let mut config = LspConfig::new(worktree.clone());
        apply_perl_environment(
            &mut config,
            Some(&repo),
            Some(&join(&[Path::new("lib"), &user])),
            Some(&join(&[&perllib, Path::new("rel")])),
        );
        for key in ["PERL5OPT", "PERL_USE_UNSAFE_INC", "PERL5LIB", "PERLLIB"] {
            assert!(config.remove_env.iter().any(|k| k == key), "{key}");
        }
        let env: std::collections::HashMap<_, _> = config.extra_env.iter().cloned().collect();
        assert_eq!(
            env["PERL5LIB"],
            join(&[&origin_local, &user]).to_string_lossy()
        );
        assert_eq!(env["PERLLIB"], join(&[&perllib]).to_string_lossy());
        assert_eq!(env.len(), 2);

        // Nothing absolute left: the variables are only removed.
        let mut external = LspConfig::new(worktree);
        apply_perl_environment(
            &mut external,
            None,
            Some(std::ffi::OsStr::new("lib")),
            Some(std::ffi::OsStr::new("")),
        );
        assert!(external.extra_env.is_empty());
        assert!(external.remove_env.iter().any(|k| k == "PERL5LIB"));
    }

    #[test]
    fn perl_launch_settings_send_did_open_and_no_readiness_signal() {
        let tmp = TempDir::new().unwrap();
        let manager = LspManager::new(manager_config(1));
        let mut config = LspConfig::new(tmp.path().to_path_buf());
        manager.apply_launch_settings(
            &mut config,
            LspLanguage::Perl,
            SessionId(7),
            LspScope::Head,
            REPO,
            None,
        );
        assert_eq!(config.open_documents_language_id.as_deref(), Some("perl"));
        assert_eq!(config.readiness_signal, None);
        assert!(config.readiness_request.is_none());
        assert_eq!(config.initialization_options, None);
        assert!(config.args.is_empty());
    }

    fn fake_venv(repo: &Path) {
        std::fs::create_dir_all(repo.join(".venv")).unwrap();
        std::fs::write(repo.join(".venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    }

    #[test]
    fn python_environment_options_point_at_the_original_repository_venv() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        let worktree = tmp.path().join("worktree");
        std::fs::create_dir_all(&worktree).unwrap();
        fake_venv(&repo);

        let options = python_environment_options(&worktree, Some(&repo)).expect("options");
        assert_eq!(
            options,
            serde_json::json!({
                "configuration": {"environment": {"python": repo.join(".venv").to_string_lossy()}},
            })
        );
    }

    #[test]
    fn python_environment_options_are_none_for_an_external_session() {
        let tmp = TempDir::new().unwrap();
        let worktree = tmp.path().join("worktree");
        std::fs::create_dir_all(&worktree).unwrap();
        fake_venv(&worktree);
        assert_eq!(python_environment_options(&worktree, None), None);
    }

    #[test]
    fn python_environment_options_are_none_when_the_worktree_has_its_own_venv() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        let worktree = tmp.path().join("worktree");
        fake_venv(&repo);
        fake_venv(&worktree);
        assert_eq!(python_environment_options(&worktree, Some(&repo)), None);
    }

    #[test]
    fn python_environment_options_are_none_without_a_pyvenv_cfg_in_the_original_repository() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        let worktree = tmp.path().join("worktree");
        std::fs::create_dir_all(&worktree).unwrap();
        // A `.venv` directory that is not a venv, and no `.venv` at all.
        std::fs::create_dir_all(repo.join(".venv")).unwrap();
        assert_eq!(python_environment_options(&worktree, Some(&repo)), None);
        std::fs::remove_dir_all(repo.join(".venv")).unwrap();
        assert_eq!(python_environment_options(&worktree, Some(&repo)), None);
    }

    #[test]
    fn python_launch_settings_remove_virtual_env_and_send_no_did_open_or_readiness_signal() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        let worktree = tmp.path().join("worktree");
        std::fs::create_dir_all(&worktree).unwrap();
        fake_venv(&repo);
        let manager = LspManager::new(manager_config(1));
        let mut config = LspConfig::new(worktree.clone());
        manager.apply_launch_settings(
            &mut config,
            LspLanguage::Python,
            SessionId(7),
            LspScope::Head,
            REPO,
            Some(&repo),
        );
        assert_eq!(
            config.remove_env,
            vec!["VIRTUAL_ENV".to_string(), "CONDA_PREFIX".to_string()]
        );
        assert!(config.extra_env.is_empty());
        assert!(config.initialization_options.is_some());
        assert_eq!(config.open_documents_language_id, None);
        assert_eq!(config.readiness_signal, None);
        assert!(config.readiness_request.is_none());

        let mut external = LspConfig::new(worktree);
        manager.apply_launch_settings(
            &mut external,
            LspLanguage::Python,
            SessionId(8),
            LspScope::Head,
            REPO,
            None,
        );
        assert_eq!(
            external.remove_env,
            vec!["VIRTUAL_ENV".to_string(), "CONDA_PREFIX".to_string()]
        );
        assert_eq!(external.initialization_options, None);
    }

    fn unity_context(tmp: &Path) -> UnityContext {
        UnityContext {
            artifacts_dir: tmp.join("artifacts"),
            locations: unity::UnityLocations {
                hub_editor_dir: tmp.join("no-hub"),
                home: None,
            },
        }
    }

    /// `roslyn_project_open`'s choice where no Unity project is involved.
    fn roslyn_open(root: &Path) -> Option<serpiff_lsp::ProjectOpen> {
        let plan = roslyn_project_open(root, &unity_context(Path::new("/nonexistent/serpiff")));
        assert_eq!(plan.warning, None);
        plan.open
    }

    fn unity_project(dir: &Path, version: &str) {
        touch(&dir.join("Assets/Game.cs"));
        std::fs::create_dir_all(dir.join("ProjectSettings")).unwrap();
        std::fs::write(
            dir.join("ProjectSettings/ProjectVersion.txt"),
            format!("m_EditorVersion: {version}\n"),
        )
        .unwrap();
    }

    #[test]
    fn roslyn_project_open_in_a_unity_project_opens_only_the_synthesized_csproj() {
        use serpiff_lsp::ProjectOpen;
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("wt");
        unity_project(&root, "6000.0.9f1");
        // The repository's own solution and projects are not used.
        touch(&root.join("Game.sln"));
        touch(&root.join("Game.csproj"));
        let context = unity_context(tmp.path());
        let plan = roslyn_project_open(&root, &context);
        let csproj = tmp
            .path()
            .join("artifacts/unity/0/Assembly-CSharp-0.csproj");
        assert_eq!(plan.open, Some(ProjectOpen::Projects(vec![csproj.clone()])));
        assert!(csproj.is_file());
        assert_eq!(
            plan.warning,
            Some(serpiff_lsp::LspWarning {
                kind: serpiff_lsp::LspWarningKind::UnityEditorMissing,
                reason: Some("Unity 6000.0.9f1 isn't installed".to_string()),
                java_version: None,
            })
        );
        // Rebuilt on every run: a stale file of an earlier run is removed.
        touch(
            &tmp.path()
                .join("artifacts/unity/7/Assembly-CSharp-7.csproj"),
        );
        roslyn_project_open(&root, &context);
        assert!(!tmp.path().join("artifacts/unity/7").exists());
        assert!(csproj.is_file());
    }

    #[test]
    fn roslyn_project_open_names_each_synthesized_csproj_differently_and_clears_stale_ones() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("wt");
        unity_project(&root.join("a"), "6000.0.9f1");
        unity_project(&root.join("b"), "6000.0.9f1");
        let context = unity_context(tmp.path());
        let plan = roslyn_project_open(&root, &context);
        assert_eq!(
            plan.open,
            Some(serpiff_lsp::ProjectOpen::Projects(vec![
                tmp.path()
                    .join("artifacts/unity/0/Assembly-CSharp-0.csproj"),
                tmp.path()
                    .join("artifacts/unity/1/Assembly-CSharp-1.csproj"),
            ]))
        );
        // A start without any Unity project still removes the old files.
        let other = tmp.path().join("other");
        touch(&other.join("src/App.cs"));
        roslyn_project_open(&other, &context);
        assert!(!tmp.path().join("artifacts/unity").exists());
    }

    #[test]
    fn roslyn_project_open_skips_a_unity_project_whose_csproj_cannot_be_written() {
        use serpiff_lsp::ProjectOpen;
        let tmp = TempDir::new().unwrap();
        // `artifacts_dir` below a regular file: nothing can be created there.
        touch(&tmp.path().join("blocker"));
        let mut context = unity_context(tmp.path());
        context.artifacts_dir = tmp.path().join("blocker/artifacts");

        // u-a: not the repository's own solution either.
        let root = tmp.path().join("wt");
        unity_project(&root, "6000.0.9f1");
        touch(&root.join("Game.sln"));
        assert_eq!(roslyn_project_open(&root, &context).open, None);

        // c-b: the other projects are still opened.
        let root = tmp.path().join("wt2");
        unity_project(&root.join("game"), "6000.0.9f1");
        touch(&root.join("lib/Lib.csproj"));
        assert_eq!(
            roslyn_project_open(&root, &context).open,
            Some(ProjectOpen::Projects(vec![root.join("lib/Lib.csproj")]))
        );
    }

    #[test]
    fn roslyn_project_open_with_the_editor_installed_has_no_warning() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("wt");
        unity_project(&root, "2022.3.5f1");
        let hub = tmp.path().join("hub");
        std::fs::create_dir_all(hub.join("2022.3.5f1/Unity.app/Contents/Managed/UnityEngine"))
            .unwrap();
        let mut context = unity_context(tmp.path());
        context.locations.hub_editor_dir = hub;
        let plan = roslyn_project_open(&root, &context);
        assert!(plan.open.is_some());
        assert_eq!(plan.warning, None);
    }

    #[test]
    fn roslyn_project_open_keeps_a_solution_above_a_unity_project() {
        use serpiff_lsp::ProjectOpen;
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("wt");
        touch(&root.join("All.sln"));
        unity_project(&root.join("game"), "6000.0.9f1");
        let plan = roslyn_project_open(&root, &unity_context(tmp.path()));
        assert_eq!(plan.open, Some(ProjectOpen::Solution(root.join("All.sln"))));
        assert_eq!(plan.warning, None);
        assert!(!tmp.path().join("artifacts").exists());
    }

    #[test]
    fn roslyn_project_open_adds_a_nested_unity_project_and_does_not_descend_into_it() {
        use serpiff_lsp::ProjectOpen;
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("wt");
        touch(&root.join("lib/Lib.csproj"));
        unity_project(&root.join("game"), "2021.3.1f1");
        touch(&root.join("game/Assets/Tools/Tools.csproj"));
        touch(&root.join("game/Game.csproj"));
        touch(&root.join("tools/Tools.csproj"));
        let plan = roslyn_project_open(&root, &unity_context(tmp.path()));
        assert_eq!(
            plan.open,
            Some(ProjectOpen::Projects(vec![
                // Breadth first, by directory name: `game/` (a Unity project)
                // before `lib/`.
                tmp.path()
                    .join("artifacts/unity/0/Assembly-CSharp-0.csproj"),
                root.join("lib/Lib.csproj"),
                root.join("tools/Tools.csproj"),
            ]))
        );
        assert_eq!(
            plan.warning.and_then(|w| w.reason),
            Some("Unity 2021.3.1f1 isn't installed".to_string())
        );
    }

    #[test]
    fn roslyn_project_open_with_only_a_nested_unity_project_is_c_b() {
        use serpiff_lsp::ProjectOpen;
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("wt");
        unity_project(&root.join("a/b/c/d"), "6000.0.9f1");
        unity_project(&root.join("a/b/c/d/e"), "6000.0.9f1");
        unity_project(&root.join("bin/x"), "6000.0.9f1");
        unity_project(&root.join(".hidden"), "6000.0.9f1");
        let plan = roslyn_project_open(&root, &unity_context(tmp.path()));
        // Depth 4 is searched; a project below another, and the excluded
        // directories, are not.
        assert_eq!(
            plan.open,
            Some(ProjectOpen::Projects(vec![
                tmp.path()
                    .join("artifacts/unity/0/Assembly-CSharp-0.csproj")
            ]))
        );
        assert!(!tmp.path().join("artifacts/unity/1").exists());
    }

    #[test]
    fn roslyn_project_open_prefers_the_first_solution_directly_under_the_root() {
        use serpiff_lsp::ProjectOpen;
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        touch(&root.join("B.sln"));
        touch(&root.join("A.slnx"));
        touch(&root.join("C.slnf"));
        touch(&root.join("src/App/App.csproj"));
        assert_eq!(
            roslyn_open(root),
            Some(ProjectOpen::Solution(root.join("A.slnx")))
        );
    }

    #[test]
    fn roslyn_project_open_takes_every_csproj_when_there_is_no_solution() {
        use serpiff_lsp::ProjectOpen;
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        // A solution below the root, and a `.slnf`, are not opened.
        touch(&root.join("sub/Other.sln"));
        touch(&root.join("Filter.slnf"));
        touch(&root.join("src/App/App.csproj"));
        touch(&root.join("tests/App.Tests/App.Tests.csproj"));
        touch(&root.join("Root.csproj"));
        assert_eq!(
            roslyn_open(root),
            Some(ProjectOpen::Projects(vec![
                root.join("Root.csproj"),
                root.join("src/App/App.csproj"),
                root.join("tests/App.Tests/App.Tests.csproj"),
            ]))
        );
    }

    #[test]
    fn roslyn_project_open_skips_build_output_hidden_and_too_deep_directories() {
        use serpiff_lsp::ProjectOpen;
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        touch(&root.join("bin/A.csproj"));
        touch(&root.join("src/Obj/B.csproj"));
        touch(&root.join("node_modules/pkg/C.csproj"));
        touch(&root.join("Artifacts/D.csproj"));
        touch(&root.join(".hidden/E.csproj"));
        // 4 levels below the root is the last that is searched.
        touch(&root.join("a/b/c/d/Deep.csproj"));
        touch(&root.join("a/b/c/d/e/TooDeep.csproj"));
        assert_eq!(
            roslyn_open(root),
            Some(ProjectOpen::Projects(vec![
                root.join("a/b/c/d/Deep.csproj")
            ]))
        );
    }

    #[test]
    fn roslyn_project_open_is_none_without_a_solution_or_project() {
        let tmp = TempDir::new().unwrap();
        touch(&tmp.path().join("src/Greeter.cs"));
        assert_eq!(roslyn_open(tmp.path()), None);
    }

    #[cfg(unix)]
    #[test]
    fn roslyn_project_open_does_not_follow_symbolic_links() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("wt");
        let outside = tmp.path().join("outside");
        touch(&outside.join("Linked.csproj"));
        std::fs::create_dir_all(&root).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        assert_eq!(roslyn_open(&root), None);
    }

    #[tokio::test]
    async fn swift_launch_settings_add_a_per_session_scratch_path_did_open_and_readiness() {
        let manager = LspManager::new(manager_config(2));
        let mut config = LspConfig::new(PathBuf::from("/tmp/does-not-need-to-exist"));
        config.args = vec!["--log-level".to_string(), "debug".to_string()];
        manager.apply_launch_settings(&mut config, SWIFT, SessionId(7), LspScope::Head, REPO, None);
        // The mode's own arguments come with each spawn (`launch_resolver`).
        assert_eq!(
            config.args,
            vec!["--log-level".to_string(), "debug".to_string()]
        );
        let resolver = config.launch_resolver.clone().expect("launch resolver");
        let serpiff_lsp::Launch::Now(args) = resolver() else {
            panic!("no Xcode project: the SwiftPM mode spawns at once");
        };
        assert_eq!(
            args,
            vec![
                "--scratch-path".to_string(),
                PathBuf::from("/tmp/does-not-need-to-exist/swiftpm-scratch")
                    .join("7")
                    .to_string_lossy()
                    .into_owned(),
            ]
        );
        assert_eq!(config.open_documents_language_id.as_deref(), Some("swift"));
        let readiness = config.readiness_request.expect("readiness request");
        assert_eq!(readiness.method, "workspace/synchronize");
        assert_eq!(readiness.params, serde_json::json!({"index": true}));
        assert!(config.widen_empty_ranges);
        assert!(config.kill_process_tree);
        // None of Rust's settings leak into Swift's.
        assert!(config.readiness_signal.is_none());
        assert!(config.extra_env.is_empty());
        assert!(config.initialization_options.is_none());
    }

    #[tokio::test]
    async fn only_rust_kills_the_descendants_on_stop() {
        // Issue #277: docs/design.md §8 "Rust" → "止めるときの子プロセス".
        let manager = LspManager::new(manager_config(2));
        for language in [GO, TS, RUST, KOTLIN, SWIFT, JAVA] {
            let mut config = LspConfig::new(PathBuf::from("/tmp/does-not-need-to-exist"));
            manager.apply_launch_settings(
                &mut config,
                language,
                SessionId(7),
                LspScope::Head,
                REPO,
                None,
            );
            assert_eq!(config.kill_descendants, language == RUST, "{language:?}");
        }
    }

    #[tokio::test]
    async fn only_typescript_gets_the_project_warm_up() {
        // Issue #55: docs/design.md §12 "TypeScript のプロジェクトを温める".
        let manager = LspManager::new(manager_config(2));
        for language in [GO, TS, RUST, KOTLIN, SWIFT] {
            let mut config = LspConfig::new(PathBuf::from("/tmp/does-not-need-to-exist"));
            manager.apply_launch_settings(
                &mut config,
                language,
                SessionId(7),
                LspScope::Head,
                REPO,
                None,
            );
            assert_eq!(
                config.warm_typescript_projects,
                language == TS,
                "{language:?}"
            );
        }
    }

    #[tokio::test]
    async fn other_languages_get_none_of_swifts_launch_settings() {
        let manager = LspManager::new(manager_config(2));
        for language in [GO, TS, RUST, KOTLIN, JAVA] {
            let mut config = LspConfig::new(PathBuf::from("/tmp/does-not-need-to-exist"));
            manager.apply_launch_settings(
                &mut config,
                language,
                SessionId(7),
                LspScope::Head,
                REPO,
                None,
            );
            assert!(
                !config.args.iter().any(|arg| arg == "--scratch-path"),
                "{language:?}"
            );
            assert!(config.readiness_request.is_none(), "{language:?}");
            assert!(!config.widen_empty_ranges, "{language:?}");
            assert!(!config.limit_outgoing_to_item_range, "{language:?}");
            assert!(!config.kill_process_tree, "{language:?}");
            assert!(config.request_path_filter.is_none(), "{language:?}");
        }
    }

    #[tokio::test]
    async fn stop_removes_only_that_sessions_swiftpm_scratch_directory() {
        let tmp = TempDir::new().expect("tempdir");
        let mut config = manager_config(2);
        config.swiftpm_scratch_root = tmp.path().join("swiftpm-scratch");
        let manager = LspManager::new(config);
        let one = tmp.path().join("swiftpm-scratch").join("1");
        let two = tmp.path().join("swiftpm-scratch").join("2");
        std::fs::create_dir_all(one.join("index-build")).unwrap();
        std::fs::create_dir_all(&two).unwrap();

        manager.stop(SessionId(1)).await;
        assert!(!one.exists());
        assert!(two.exists());
        // A session that never had one is fine too.
        manager.stop(SessionId(3)).await;
    }

    #[test]
    fn remove_orphan_scratch_keeps_live_sessions_and_other_entries() {
        let tmp = TempDir::new().expect("tempdir");
        let root = tmp.path().join("swiftpm-scratch");
        let mut config = manager_config(2);
        config.swiftpm_scratch_root = root.clone();
        let manager = LspManager::new(config);
        for name in ["1", "2", "not-a-session"] {
            std::fs::create_dir_all(root.join(name).join("index-build")).unwrap();
        }

        manager.remove_orphan_scratch(&std::collections::HashSet::from([SessionId(2)]));
        assert!(!root.join("1").exists());
        assert!(root.join("2").exists());
        assert!(root.join("not-a-session").exists());
    }

    #[test]
    fn remove_orphan_scratch_without_a_root_is_a_no_op() {
        let tmp = TempDir::new().expect("tempdir");
        let mut config = manager_config(2);
        config.swiftpm_scratch_root = tmp.path().join("missing");
        LspManager::new(config).remove_orphan_scratch(&std::collections::HashSet::new());
    }

    #[test]
    fn language_for_path_is_case_sensitive() {
        assert_eq!(language_for_path("a.Go"), None);
        assert_eq!(language_for_path("a.TS"), None);
        assert_eq!(language_for_path("a.RS"), None);
        assert_eq!(language_for_path("a.KT"), None);
        assert_eq!(language_for_path("a.Swift"), None);
    }

    #[test]
    fn new_clamps_a_zero_max_servers_to_one_per_language() {
        let manager = LspManager::new(manager_config(0));
        assert_eq!(manager.language_state(GO).max_servers, 1);
        assert_eq!(manager.language_state(TS).max_servers, 1);
    }

    #[tokio::test]
    async fn restart_does_not_bump_last_used_for_lru_purposes() {
        let manager = LspManager::new(manager_config(2));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");

        let s1 = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let _s2 = manager
            .get(SessionId(2), LspScope::Head, &root, GO, REPO)
            .await;
        // If `restart` bumped recency, session 1 would look freshest and
        // session 2 would be the one evicted below instead.
        manager.restart(SessionId(1)).await;
        let _s3 = manager
            .get(SessionId(3), LspScope::Head, &root, GO, REPO)
            .await;

        let s1_again = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(
            !Arc::ptr_eq(&s1, &s1_again),
            "session 1 should still have been the one evicted, despite the restart"
        );
    }

    #[tokio::test]
    async fn get_returns_the_same_server_across_calls_for_one_session_and_language() {
        let manager = LspManager::new(manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let first = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let second = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(Arc::ptr_eq(&first, &second));
    }

    #[tokio::test]
    async fn get_gives_different_servers_for_different_languages_of_the_same_session() {
        let manager = LspManager::new(manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let go = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let ts = manager
            .get(SessionId(1), LspScope::Head, &root, TS, REPO)
            .await;
        assert!(!Arc::ptr_eq(&go, &ts));
    }

    #[tokio::test]
    async fn get_evicts_the_least_recently_used_session_over_capacity() {
        let manager = LspManager::new(manager_config(2));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");

        let s1 = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let s2 = manager
            .get(SessionId(2), LspScope::Head, &root, GO, REPO)
            .await;
        // Over capacity: evicts session 1 (least recently used).
        let _s3 = manager
            .get(SessionId(3), LspScope::Head, &root, GO, REPO)
            .await;

        // Checked first, as a cache *hit* (no further eviction): session 2
        // must be unaffected by session 1's eviction.
        let s2_again = manager
            .get(SessionId(2), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(
            Arc::ptr_eq(&s2, &s2_again),
            "session 2 should still be cached"
        );
        // Checked last: re-requesting the now-evicted session 1 is itself
        // a cache *miss* that would trigger another eviction (of whichever
        // of 2/3 is now least recently used) — fine to observe here, but it
        // would have made the session-2 assertion above order-dependent
        // had it run afterward instead.
        let s1_again = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(
            !Arc::ptr_eq(&s1, &s1_again),
            "session 1 should have been evicted and recreated"
        );
    }

    #[tokio::test]
    async fn a_non_evicting_get_takes_a_free_place_but_never_evicts() {
        let manager = LspManager::new(manager_config(1));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        assert!(manager.has_room_or_entry(SessionId(1), LspScope::Head, GO));
        let s1 = manager
            .try_get_with_origin_repo(SessionId(1), LspScope::Head, &root, GO, REPO, None)
            .await
            .expect("a free place");
        assert!(manager.holds(SessionId(1), LspScope::Head, GO, &s1));
        // Full: another session gets nothing, and session 1 is not evicted.
        assert!(!manager.has_room_or_entry(SessionId(2), LspScope::Head, GO));
        assert!(
            manager
                .try_get_with_origin_repo(SessionId(2), LspScope::Head, &root, GO, REPO, None)
                .await
                .is_none()
        );
        assert!(manager.holds(SessionId(1), LspScope::Head, GO, &s1));
        // Its own entry is still handed out when full.
        assert!(manager.has_room_or_entry(SessionId(1), LspScope::Head, GO));
        let again = manager
            .try_get_with_origin_repo(SessionId(1), LspScope::Head, &root, GO, REPO, None)
            .await
            .expect("its own entry");
        assert!(Arc::ptr_eq(&s1, &again));
    }

    #[tokio::test]
    async fn holds_is_false_for_a_server_that_was_evicted() {
        let manager = LspManager::new(manager_config(1));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let s1 = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let _s2 = manager
            .get(SessionId(2), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(!manager.holds(SessionId(1), LspScope::Head, GO, &s1));
        // Not the same server just because a new one took the entry.
        let s1_new = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(!manager.holds(SessionId(1), LspScope::Head, GO, &s1));
        assert!(manager.holds(SessionId(1), LspScope::Head, GO, &s1_new));
    }

    #[tokio::test]
    async fn eviction_is_scoped_per_language_and_never_crosses_languages() {
        let manager = LspManager::new(manager_config(1));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");

        let go1 = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let ts1 = manager
            .get(SessionId(1), LspScope::Head, &root, TS, REPO)
            .await;
        // Over capacity for GO (max_servers = 1): evicts session 1's GO
        // entry, but must leave session 1's TypeScript entry alone.
        let _go2 = manager
            .get(SessionId(2), LspScope::Head, &root, GO, REPO)
            .await;

        let ts1_again = manager
            .get(SessionId(1), LspScope::Head, &root, TS, REPO)
            .await;
        assert!(
            Arc::ptr_eq(&ts1, &ts1_again),
            "a Go-language eviction must not touch session 1's TypeScript entry"
        );
        let go1_again = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(
            !Arc::ptr_eq(&go1, &go1_again),
            "session 1's Go entry should have been evicted"
        );
    }

    #[tokio::test]
    async fn stop_stops_every_language_of_the_given_session_only() {
        let manager = LspManager::new(manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");

        let go1 = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let ts1 = manager
            .get(SessionId(1), LspScope::Head, &root, TS, REPO)
            .await;
        let go2 = manager
            .get(SessionId(2), LspScope::Head, &root, GO, REPO)
            .await;
        manager.stop(SessionId(1)).await;

        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, GO),
            LspState::Off
        );
        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, TS),
            LspState::Off
        );
        let go2_again = manager
            .get(SessionId(2), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(
            Arc::ptr_eq(&go2, &go2_again),
            "stopping session 1 must not affect session 2"
        );
        let go1_new = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let ts1_new = manager
            .get(SessionId(1), LspScope::Head, &root, TS, REPO)
            .await;
        assert!(!Arc::ptr_eq(&go1, &go1_new));
        assert!(!Arc::ptr_eq(&ts1, &ts1_new));
    }

    #[tokio::test]
    async fn restart_restarts_every_language_of_the_given_session_only() {
        let manager = LspManager::new(manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");

        let go1 = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let ts1 = manager
            .get(SessionId(1), LspScope::Head, &root, TS, REPO)
            .await;
        let go2 = manager
            .get(SessionId(2), LspScope::Head, &root, GO, REPO)
            .await;
        manager.restart(SessionId(1)).await;

        // `restart` resets state in place, it doesn't replace the entry —
        // same server `Arc`, for every language of session 1.
        let go1_again = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let ts1_again = manager
            .get(SessionId(1), LspScope::Head, &root, TS, REPO)
            .await;
        let go2_again = manager
            .get(SessionId(2), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(Arc::ptr_eq(&go1, &go1_again));
        assert!(Arc::ptr_eq(&ts1, &ts1_again));
        assert!(Arc::ptr_eq(&go2, &go2_again));
    }

    #[tokio::test]
    async fn restart_and_stop_on_an_unknown_session_are_no_ops() {
        let manager = LspManager::new(manager_config(10));
        manager.restart(SessionId(999)).await;
        manager.stop(SessionId(999)).await;
        assert_eq!(
            manager.state(SessionId(999), LspScope::Head, GO),
            LspState::Off
        );
        assert_eq!(
            manager.state(SessionId(999), LspScope::Head, TS),
            LspState::Off
        );
    }

    #[tokio::test]
    async fn reset_failed_clears_a_failed_entry_without_starting_anything() {
        let manager = LspManager::new(broken_manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let pos = serpiff_lsp::Position {
            line: 0,
            character: 0,
        };

        let go1 = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        // Three consecutive failed spawn attempts, same as
        // `serpiff_lsp::server`'s own `MAX_CONSECUTIVE_START_FAILURES`
        // (private to that crate — re-derived here as a literal, matching
        // its test module's own convention).
        for _ in 0..3 {
            let _ = go1.hover(std::path::Path::new("a.go"), pos).await;
        }
        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, GO),
            LspState::Failed
        );

        manager.reset_failed(GO);
        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, GO),
            LspState::Off
        );
        assert!(manager.failure(SessionId(1), LspScope::Head, GO).is_none());
        // Resetting doesn't start anything — `get` still hands back the
        // SAME entry, not a freshly spawned one.
        assert!(Arc::ptr_eq(
            &go1,
            &manager
                .get(SessionId(1), LspScope::Head, &root, GO, REPO)
                .await
        ));
    }

    #[tokio::test]
    async fn restart_language_returns_a_failed_entry_to_off_for_every_session_of_that_language() {
        let manager = LspManager::new(broken_manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let pos = serpiff_lsp::Position {
            line: 0,
            character: 0,
        };
        for (id, language, file) in [(1, GO, "a.go"), (2, GO, "a.go"), (1, TS, "a.ts")] {
            let server = manager
                .get(SessionId(id), LspScope::Head, &root, language, REPO)
                .await;
            for _ in 0..3 {
                let _ = server.hover(std::path::Path::new(file), pos).await;
            }
            assert_eq!(
                manager.state(SessionId(id), LspScope::Head, language),
                LspState::Failed
            );
        }
        manager.restart_language(GO).await;
        for id in [1, 2] {
            assert_eq!(
                manager.state(SessionId(id), LspScope::Head, GO),
                LspState::Off
            );
        }
        // Another language is left alone.
        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, TS),
            LspState::Failed
        );
        // A language with no entry at all is a no-op.
        manager.restart_language(LspLanguage::Perl).await;
    }

    /// `restart_language` stops a running server (`Ready`) and one still starting
    /// (`Starting`: Rust waits for a readiness notification this fake never sends), in
    /// every session, and leaves another language's server running.
    #[cfg(unix)]
    #[tokio::test]
    async fn restart_language_stops_ready_and_starting_entries() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let script = write_slow_shutdown_lsp(dir.path(), 0.0);
        let mut config = manager_config(10);
        config.go = language_config(script.to_str().unwrap(), 10);
        config.python = language_config(script.to_str().unwrap(), 10);
        config.rust = language_config(script.to_str().unwrap(), 10);
        let manager = LspManager::new(config);
        let root = dir.path().to_path_buf();
        let mut go = Vec::new();
        for id in [1, 2] {
            let server = manager
                .get(SessionId(id), LspScope::Head, &root, GO, REPO)
                .await;
            server.ensure_started().await.expect("go starts");
            go.push(server);
        }
        let python = manager
            .get(
                SessionId(1),
                LspScope::Head,
                &root,
                LspLanguage::Python,
                REPO,
            )
            .await;
        python.ensure_started().await.expect("python starts");
        let rust = manager
            .get(SessionId(1), LspScope::Head, &root, RUST, REPO)
            .await;
        rust.ensure_started().await.expect("rust starts");
        assert_eq!(go[0].state(), LspState::Ready);
        assert_eq!(rust.state(), LspState::Starting);

        manager.restart_language(GO).await;
        manager.restart_language(RUST).await;

        for server in go.iter().chain([&rust]) {
            assert_eq!(server.state(), LspState::Off);
            assert!(!server.has_process_to_stop());
        }
        // Another language is left running.
        assert_eq!(python.state(), LspState::Ready);
        assert!(python.has_process_to_stop());
        manager.stop_all().await;
    }

    #[test]
    fn update_commands_follow_the_design_table() {
        assert_eq!(
            GO.update_command(None).as_deref(),
            Some("go install golang.org/x/tools/gopls@latest")
        );
        assert_eq!(
            TS.update_command(None).as_deref(),
            Some("npm i -g typescript")
        );
        assert_eq!(
            LspLanguage::Python.update_command(None).as_deref(),
            Some("uv tool upgrade ty")
        );
        assert_eq!(
            LspLanguage::Perl.update_command(None).as_deref(),
            Some("cargo install --locked perl-lsp")
        );
        assert_eq!(
            LspLanguage::CSharp.update_command(None).as_deref(),
            Some("dotnet tool update --global roslyn-language-server --prerelease")
        );
        assert_eq!(RUST.update_command(None), None);
        assert_eq!(
            RUST.update_command(Some("stable-aarch64-apple-darwin"))
                .as_deref(),
            Some("rustup update stable-aarch64-apple-darwin")
        );
        assert_eq!(KOTLIN.update_command(None), None);
        // Each update runs with the tool its install does.
        for language in LspLanguage::ALL {
            if let Some(command) = language.update_command(Some("stable")) {
                assert!(command.starts_with(language.install_tool().unwrap()));
            }
        }
    }

    #[tokio::test]
    async fn reset_failed_only_touches_the_given_language() {
        let manager = LspManager::new(broken_manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let pos = serpiff_lsp::Position {
            line: 0,
            character: 0,
        };

        let go1 = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        for _ in 0..3 {
            let _ = go1.hover(std::path::Path::new("a.go"), pos).await;
        }
        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, GO),
            LspState::Failed
        );

        // Resetting the OTHER language must leave Go's Failed entry alone.
        manager.reset_failed(TS);
        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, GO),
            LspState::Failed
        );
    }

    #[tokio::test]
    async fn reset_failed_only_touches_sessions_that_are_actually_failed() {
        let manager = LspManager::new(broken_manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let pos = serpiff_lsp::Position {
            line: 0,
            character: 0,
        };

        let failed = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        for _ in 0..3 {
            let _ = failed.hover(std::path::Path::new("a.go"), pos).await;
        }
        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, GO),
            LspState::Failed
        );
        // Session 2's entry exists (via `get`) but is still `Off` — never
        // used, so never failed.
        let off = manager
            .get(SessionId(2), LspScope::Head, &root, GO, REPO)
            .await;
        assert_eq!(
            manager.state(SessionId(2), LspScope::Head, GO),
            LspState::Off
        );

        manager.reset_failed(GO);
        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, GO),
            LspState::Off
        );
        assert_eq!(
            manager.state(SessionId(2), LspScope::Head, GO),
            LspState::Off
        );
        // Session 2's untouched entry is still the SAME one `get` handed
        // back before — `reset_failed` didn't recreate it.
        assert!(Arc::ptr_eq(
            &off,
            &manager
                .get(SessionId(2), LspScope::Head, &root, GO, REPO)
                .await
        ));
    }

    #[tokio::test]
    async fn restart_failed_resets_only_that_sessions_failed_servers() {
        let manager = LspManager::new(broken_manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let pos = serpiff_lsp::Position {
            line: 0,
            character: 0,
        };
        // Sessions 1 and 2 both fail; session 3 has an `Off` entry.
        for id in [1, 2] {
            let server = manager
                .get(SessionId(id), LspScope::Head, &root, GO, REPO)
                .await;
            for _ in 0..3 {
                let _ = server.hover(std::path::Path::new("a.go"), pos).await;
            }
            assert_eq!(
                manager.state(SessionId(id), LspScope::Head, GO),
                LspState::Failed
            );
        }
        manager
            .get(SessionId(3), LspScope::Head, &root, GO, REPO)
            .await;

        manager.restart_failed(SessionId(1));
        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, GO),
            LspState::Off
        );
        // Another session's Failed entry is left alone (as is anything not Failed).
        assert_eq!(
            manager.state(SessionId(2), LspScope::Head, GO),
            LspState::Failed
        );
        assert_eq!(
            manager.state(SessionId(3), LspScope::Head, GO),
            LspState::Off
        );
        manager.restart_failed(SessionId(999)); // no entry: a no-op
    }

    #[tokio::test]
    async fn reset_failed_on_an_unknown_session_is_a_no_op() {
        let manager = LspManager::new(broken_manager_config(10));
        manager.reset_failed(GO); // no session has ever called `get` for GO
        assert_eq!(
            manager.state(SessionId(999), LspScope::Head, GO),
            LspState::Off
        );
    }

    // -- install-target directory / concurrent-install tracking (Issue
    // -- #115/#130 stage 2) -----------------------------------------------

    #[test]
    fn language_needs_install_target_dir_is_false_for_an_explicit_path() {
        // A path separator means "run exactly this" — never worth escalating
        // to a `go env`/`npm prefix -g` probe.
        assert!(!language_needs_install_target_dir(GO, "/opt/go/bin/gopls"));
    }

    #[test]
    fn language_needs_install_target_dir_is_true_for_a_bare_name_not_on_this_hosts_path() {
        assert!(language_needs_install_target_dir(
            GO,
            "serpiff-core-test-nonexistent-binary"
        ));
    }

    #[test]
    fn invalidate_install_target_dir_on_a_never_resolved_language_is_a_no_op() {
        let manager = LspManager::new(manager_config(2));
        manager.invalidate_install_target_dir(GO); // must not panic
    }

    #[test]
    fn try_begin_install_makes_a_second_concurrent_install_wait_instead_of_starting_one() {
        let manager = Arc::new(LspManager::new(manager_config(2)));
        let InstallLease::Started(guard) = LspManager::try_begin_install(Arc::clone(&manager), GO)
        else {
            panic!("expected the first call to start a fresh install");
        };
        assert!(
            matches!(
                LspManager::try_begin_install(Arc::clone(&manager), GO),
                InstallLease::Wait(_)
            ),
            "a second install of the SAME language while one is running must be told to wait, not start a second one"
        );
        assert!(
            matches!(
                LspManager::try_begin_install(Arc::clone(&manager), TS),
                InstallLease::Started(_)
            ),
            "a different language's install must be unaffected"
        );

        drop(guard); // never finished — e.g. a panic mid-install
        assert!(
            matches!(
                LspManager::try_begin_install(Arc::clone(&manager), GO),
                InstallLease::Started(_)
            ),
            "dropping the guard frees the language up again for a fresh install"
        );
    }

    fn outcome(ok: bool) -> InstallOutcome {
        InstallOutcome {
            ok,
            exit_code: if ok { Some(0) } else { Some(1) },
            output_tail: "output".to_string(),
            timed_out: false,
        }
    }

    #[tokio::test]
    async fn a_waiter_receives_the_first_installs_own_real_outcome() {
        let manager = Arc::new(LspManager::new(manager_config(2)));
        let InstallLease::Started(guard) = LspManager::try_begin_install(Arc::clone(&manager), GO)
        else {
            panic!("expected Started");
        };
        let InstallLease::Wait(rx) = LspManager::try_begin_install(Arc::clone(&manager), GO) else {
            panic!("expected Wait");
        };

        let done = outcome(true);
        guard.finish(done.clone());

        assert_eq!(wait_for_install(rx).await, Some(done));
    }

    #[tokio::test]
    async fn a_waiter_gets_none_when_the_guard_is_dropped_without_finishing() {
        let manager = Arc::new(LspManager::new(manager_config(2)));
        let InstallLease::Started(guard) = LspManager::try_begin_install(Arc::clone(&manager), GO)
        else {
            panic!("expected Started");
        };
        let InstallLease::Wait(rx) = LspManager::try_begin_install(Arc::clone(&manager), GO) else {
            panic!("expected Wait");
        };

        drop(guard);

        assert_eq!(wait_for_install(rx).await, None);
    }

    #[tokio::test]
    async fn finish_frees_the_language_up_for_a_fresh_install() {
        let manager = Arc::new(LspManager::new(manager_config(2)));
        let InstallLease::Started(guard) = LspManager::try_begin_install(Arc::clone(&manager), GO)
        else {
            panic!("expected Started");
        };
        guard.finish(outcome(true));

        assert!(matches!(
            LspManager::try_begin_install(Arc::clone(&manager), GO),
            InstallLease::Started(_)
        ));
    }

    #[tokio::test]
    async fn a_second_waiter_also_receives_the_same_outcome() {
        // Three concurrent requests for the same language — the first
        // starts it, the other two both wait, and both see the exact same
        // result.
        let manager = Arc::new(LspManager::new(manager_config(2)));
        let InstallLease::Started(guard) = LspManager::try_begin_install(Arc::clone(&manager), GO)
        else {
            panic!("expected Started");
        };
        let InstallLease::Wait(rx1) = LspManager::try_begin_install(Arc::clone(&manager), GO)
        else {
            panic!("expected Wait");
        };
        let InstallLease::Wait(rx2) = LspManager::try_begin_install(Arc::clone(&manager), GO)
        else {
            panic!("expected Wait");
        };

        let done = outcome(false);
        guard.finish(done.clone());

        assert_eq!(wait_for_install(rx1).await, Some(done.clone()));
        assert_eq!(wait_for_install(rx2).await, Some(done));
    }

    #[tokio::test]
    async fn stop_all_forgets_every_session_and_language() {
        let manager = LspManager::new(manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let go1 = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let _ts1 = manager
            .get(SessionId(1), LspScope::Head, &root, TS, REPO)
            .await;
        let _go2 = manager
            .get(SessionId(2), LspScope::Head, &root, GO, REPO)
            .await;
        manager.stop_all().await;

        let go1_new = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(!Arc::ptr_eq(&go1, &go1_new));
        assert_eq!(
            manager.state(SessionId(2), LspScope::Head, GO),
            LspState::Off
        );
    }

    /// A python LSP server that answers `initialize` at once and takes
    /// `shutdown_delay_secs` to answer `shutdown`, then exits on `exit`.
    #[cfg(unix)]
    fn write_slow_shutdown_lsp(dir: &Path, shutdown_delay_secs: f64) -> PathBuf {
        let script = format!(
            r#"#!/usr/bin/env python3
import sys, json, time

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line == b"":
            return None
        if line in (b"\r\n", b"\n"):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    return json.loads(sys.stdin.buffer.read(int(headers[b"content-length"])))

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

while True:
    msg = read_message()
    if msg is None or msg.get("method") == "exit":
        break
    method = msg.get("method")
    if method == "shutdown":
        time.sleep({shutdown_delay_secs})
    if "id" in msg:
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}} if method == "initialize" else None}})
"#
        );
        let path = dir.join("slow-shutdown-lsp");
        std::fs::write(&path, script).expect("write fake lsp script");
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    /// Issue #623: a `stop_scope` dropped halfway has already taken its server
    /// out of the map, but `stop_all` still waits for that server's shutdown.
    #[cfg(unix)]
    #[tokio::test]
    async fn stop_all_waits_for_a_stop_scope_dropped_midway() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let script = write_slow_shutdown_lsp(dir.path(), 1.0);
        let mut config = manager_config(10);
        config.go = language_config(script.to_str().unwrap(), 10);
        let manager = LspManager::new(config);
        let root = dir.path().to_path_buf();
        let server = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        server.ensure_started().await.expect("fake server starts");

        let dropped = tokio::time::timeout(
            std::time::Duration::from_millis(200),
            manager.stop_scope(SessionId(1), LspScope::Head),
        )
        .await;
        assert!(dropped.is_err(), "the 1s shutdown must still be running");
        assert!(server.has_process_to_stop());

        let started = std::time::Instant::now();
        manager.stop_all().await;
        assert!(
            started.elapsed() >= std::time::Duration::from_millis(400),
            "stop_all did not wait for the shutdown: {:?}",
            started.elapsed()
        );
        assert!(!server.has_process_to_stop());
        assert_eq!(server.state(), LspState::Off);
        assert!(manager.leaving.lock().unwrap().is_empty());
    }

    /// Issue #601: three servers that each take 1s to answer `shutdown` are
    /// stopped together, so `stop_all` takes about 1s, not about 3s.
    #[cfg(unix)]
    #[tokio::test]
    async fn stop_all_stops_servers_concurrently() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let script = write_slow_shutdown_lsp(dir.path(), 1.0);
        let mut config = manager_config(10);
        config.go = language_config(script.to_str().unwrap(), 10);
        config.python = language_config(script.to_str().unwrap(), 10);
        let manager = LspManager::new(config);
        let root = dir.path().to_path_buf();
        let servers = [
            manager
                .get(SessionId(1), LspScope::Head, &root, GO, REPO)
                .await,
            manager
                .get(SessionId(2), LspScope::Head, &root, GO, REPO)
                .await,
            manager
                .get(
                    SessionId(1),
                    LspScope::Head,
                    &root,
                    LspLanguage::Python,
                    REPO,
                )
                .await,
        ];
        for server in &servers {
            server.ensure_started().await.expect("fake server starts");
        }

        let started = std::time::Instant::now();
        manager.stop_all().await;
        let elapsed = started.elapsed();

        assert!(
            elapsed < std::time::Duration::from_millis(2500),
            "stop_all took {elapsed:?}; sequential stops would take 3s or more"
        );
        assert!(
            elapsed >= std::time::Duration::from_millis(900),
            "{elapsed:?}"
        );
        for server in &servers {
            assert_eq!(server.state(), LspState::Off);
        }
    }

    #[test]
    fn is_enabled_reflects_the_global_switch() {
        assert!(LspManager::new(manager_config(2)).is_enabled());
        let disabled = LspManager::new(LspManagerConfig {
            enabled: false,
            ..manager_config(2)
        });
        assert!(!disabled.is_enabled());
    }

    #[test]
    fn is_language_enabled_requires_both_the_global_switch_and_the_languages_own() {
        let both_on = LspManager::new(manager_config(2));
        assert!(both_on.is_language_enabled(GO));
        assert!(both_on.is_language_enabled(TS));

        let global_off = LspManager::new(LspManagerConfig {
            enabled: false,
            ..manager_config(2)
        });
        assert!(!global_off.is_language_enabled(GO));
        assert!(!global_off.is_language_enabled(TS));

        let mut only_go = manager_config(2);
        only_go.typescript.enabled = false;
        let go_only = LspManager::new(only_go);
        assert!(go_only.is_language_enabled(GO));
        assert!(!go_only.is_language_enabled(TS));
    }

    #[test]
    fn lsp_position_converts_a_char_index_to_utf16() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "a.go", "package foo\n\nfunc 日本語() {}\n");

        // Line 3, char index 5 ("func " is 5 chars) -> just after "func ".
        let pos = lsp_position(tmp.path(), "a.go", 3, 5, AMPLE_BYTES).expect("lsp_position");
        assert_eq!(pos.line, 2);
        assert_eq!(pos.character, 5);
    }

    #[test]
    fn lsp_position_rejects_a_line_past_the_end_of_the_file() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "a.go", "package foo\n");

        match lsp_position(tmp.path(), "a.go", 5, 0, AMPLE_BYTES) {
            Err(Error::InvalidPosition { line, .. }) => assert_eq!(line, 5),
            other => panic!("expected InvalidPosition, got {other:?}"),
        }
    }

    #[test]
    fn lsp_position_clamps_a_character_past_the_end_of_the_line() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "a.go", "ab\n");

        let pos = lsp_position(tmp.path(), "a.go", 1, 100, AMPLE_BYTES).expect("lsp_position");
        assert_eq!(pos.character, 2);
    }

    #[test]
    fn lsp_position_rejects_a_path_escaping_the_worktree() {
        let tmp = TempDir::new().expect("tempdir");
        match lsp_position(tmp.path(), "../escape.go", 1, 0, AMPLE_BYTES) {
            Err(Error::InvalidPath(_)) => {}
            other => panic!("expected InvalidPath, got {other:?}"),
        }
    }

    #[test]
    fn char_range_round_trips_through_lsp_position() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "a.go", "package foo\n\nfunc Foo() {}\n");

        let start = lsp_position(tmp.path(), "a.go", 3, 5, AMPLE_BYTES).expect("start");
        let end = lsp_position(tmp.path(), "a.go", 3, 8, AMPLE_BYTES).expect("end");
        let range = char_range(
            tmp.path(),
            "a.go",
            serpiff_lsp::Range { start, end },
            AMPLE_BYTES,
        )
        .expect("char_range");
        assert_eq!(range.start_line, 3);
        assert_eq!(range.start_character, 5);
        assert_eq!(range.end_line, 3);
        assert_eq!(range.end_character, 8);
    }

    #[test]
    fn lsp_position_rejects_a_file_over_max_bytes() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "big.go", &"x".repeat(200));

        match lsp_position(tmp.path(), "big.go", 1, 0, 100) {
            Err(Error::FileTooLarge(path)) => assert_eq!(path, "big.go"),
            other => panic!("expected FileTooLarge, got {other:?}"),
        }
    }

    #[test]
    fn char_range_rejects_a_file_over_max_bytes() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "big.go", &"x".repeat(200));
        let pos = serpiff_lsp::Position {
            line: 0,
            character: 0,
        };

        match char_range(
            tmp.path(),
            "big.go",
            serpiff_lsp::Range {
                start: pos,
                end: pos,
            },
            100,
        ) {
            Err(Error::FileTooLarge(_)) => {}
            other => panic!("expected FileTooLarge, got {other:?}"),
        }
    }

    #[test]
    fn resolve_request_position_returns_the_same_position_as_lsp_position_plus_the_text_and_language()
     {
        let tmp = TempDir::new().expect("tempdir");
        let contents = "package foo\n\nfunc Foo() {}\n";
        write_file(tmp.path(), "a.go", contents);

        let (pos, text, language) = resolve_request_position(tmp.path(), "a.go", 3, 5, AMPLE_BYTES)
            .expect("resolve_request_position");
        let expected = lsp_position(tmp.path(), "a.go", 3, 5, AMPLE_BYTES).expect("lsp_position");
        assert_eq!(pos, expected);
        assert_eq!(text, contents);
        assert_eq!(language, GO);
    }

    #[test]
    fn resolve_request_position_recognizes_typescript_paths() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "a.ts", "function f() {}\n");

        let (_pos, _text, language) =
            resolve_request_position(tmp.path(), "a.ts", 1, 0, AMPLE_BYTES)
                .expect("resolve_request_position");
        assert_eq!(language, TS);
    }

    #[test]
    fn resolve_request_position_rejects_a_file_over_max_bytes() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "big.go", &"x".repeat(200));

        match resolve_request_position(tmp.path(), "big.go", 1, 0, 100) {
            Err(Error::FileTooLarge(_)) => {}
            other => panic!("expected FileTooLarge, got {other:?}"),
        }
    }

    /// docs/design.md §8: the LSP language table only covers Go/TypeScript
    /// — `resolve_request_position` (the single choke point every LSP route
    /// passes through) rejects a path in neither language before ever
    /// reading it off disk (no file is even written for this one, on
    /// purpose: a real `PathNotFound` would also be a plausible error here,
    /// but `UnsupportedLspPath` must win, since the client's request
    /// doesn't even make sense for any configured language server
    /// regardless of what's on disk).
    #[test]
    fn resolve_request_position_rejects_a_path_with_no_configured_language() {
        let tmp = TempDir::new().expect("tempdir");

        match resolve_request_position(tmp.path(), "a.md", 1, 0, AMPLE_BYTES) {
            Err(Error::UnsupportedLspPath(path)) => assert_eq!(path, "a.md"),
            other => panic!("expected UnsupportedLspPath, got {other:?}"),
        }
    }

    /// docs/design.md §8: a path-traversal attempt must still report
    /// `InvalidPath` regardless of its extension — checked BEFORE the
    /// language-table check (`validate_relative_path` runs first in
    /// `resolve_request_position`), so a traversal attempt with an
    /// unsupported extension doesn't get relabeled as `UnsupportedLspPath`
    /// (a language-specific error that depends on how the attempt happened
    /// to be spelled).
    #[test]
    fn resolve_request_position_rejects_a_path_traversal_attempt_before_the_language_check() {
        let tmp = TempDir::new().expect("tempdir");

        match resolve_request_position(tmp.path(), "../x.md", 1, 0, AMPLE_BYTES) {
            Err(Error::InvalidPath(_)) => {}
            other => panic!("expected InvalidPath, got {other:?}"),
        }
    }

    #[test]
    fn char_range_from_text_matches_char_range() {
        let text = "package foo\n\nfunc Foo() {}\n";
        let start = serpiff_lsp::Position {
            line: 2,
            character: 5,
        };
        let end = serpiff_lsp::Position {
            line: 2,
            character: 8,
        };
        let range = char_range_from_text(text, serpiff_lsp::Range { start, end });
        assert_eq!(range.start_line, 3);
        assert_eq!(range.start_character, 5);
        assert_eq!(range.end_line, 3);
        assert_eq!(range.end_character, 8);
    }

    // -- kotlin_workspace_folders (Issue #245) ------------------------------

    #[test]
    fn kotlin_workspace_folders_uses_root_when_it_has_a_build_file() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "settings.gradle.kts", "");
        write_file(tmp.path(), "app/build.gradle.kts", ""); // must not also be returned
        assert_eq!(
            kotlin_workspace_folders(tmp.path()),
            vec![tmp.path().to_path_buf()]
        );
    }

    #[test]
    fn kotlin_workspace_folders_recognizes_every_gradle_file_name_and_pom_xml() {
        for name in [
            "settings.gradle",
            "settings.gradle.kts",
            "build.gradle",
            "build.gradle.kts",
            "pom.xml",
        ] {
            let tmp = TempDir::new().expect("tempdir");
            write_file(tmp.path(), name, "");
            assert_eq!(
                kotlin_workspace_folders(tmp.path()),
                vec![tmp.path().to_path_buf()],
                "build marker {name} was not recognized"
            );
        }
    }

    #[test]
    fn kotlin_workspace_folders_finds_a_direct_subdirectory() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "app/build.gradle.kts", "");
        assert_eq!(
            kotlin_workspace_folders(tmp.path()),
            vec![tmp.path().join("app")]
        );
    }

    #[test]
    fn kotlin_workspace_folders_finds_directories_two_levels_deep() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "modules/app/build.gradle.kts", "");
        assert_eq!(
            kotlin_workspace_folders(tmp.path()),
            vec![tmp.path().join("modules").join("app")]
        );
    }

    #[test]
    fn kotlin_workspace_folders_does_not_descend_below_a_directory_that_already_matched() {
        // "見つかった下は探さない": `app` itself has a build file, so its own
        // `app/nested` (which also has one) must not additionally be
        // reported — only `app`.
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "app/build.gradle.kts", "");
        write_file(tmp.path(), "app/nested/build.gradle.kts", "");
        assert_eq!(
            kotlin_workspace_folders(tmp.path()),
            vec![tmp.path().join("app")]
        );
    }

    #[test]
    fn kotlin_workspace_folders_orders_shallow_matches_before_deeper_ones() {
        // Review fix b3: "浅い順に" — `zeta` (a depth-1 match) must come
        // BEFORE `alpha/nested` (a depth-2 match), even though "alpha"
        // sorts before "zeta" alphabetically. A single-pass-per-level1
        // implementation would instead interleave by which level-1
        // subtree happened to sort first, landing `alpha/nested` ahead of
        // `zeta` — not what "shallow first" means.
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "zeta/build.gradle.kts", "");
        write_file(tmp.path(), "alpha/nested/build.gradle.kts", "");
        assert_eq!(
            kotlin_workspace_folders(tmp.path()),
            vec![
                tmp.path().join("zeta"),
                tmp.path().join("alpha").join("nested"),
            ]
        );
    }

    #[test]
    fn kotlin_workspace_folders_sorts_within_each_depth() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "zeta/build.gradle.kts", "");
        write_file(tmp.path(), "alpha/build.gradle.kts", "");
        write_file(tmp.path(), "middle/zzz/build.gradle.kts", "");
        write_file(tmp.path(), "middle/aaa/build.gradle.kts", "");
        assert_eq!(
            kotlin_workspace_folders(tmp.path()),
            vec![
                tmp.path().join("alpha"),
                tmp.path().join("zeta"),
                tmp.path().join("middle").join("aaa"),
                tmp.path().join("middle").join("zzz"),
            ]
        );
    }

    #[test]
    fn kotlin_workspace_folders_excludes_hidden_build_node_modules_and_target_directories() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), ".hidden/build.gradle.kts", "");
        write_file(tmp.path(), "build/build.gradle.kts", "");
        write_file(tmp.path(), "node_modules/build.gradle.kts", "");
        write_file(tmp.path(), "target/build.gradle.kts", "");
        assert_eq!(
            kotlin_workspace_folders(tmp.path()),
            vec![tmp.path().to_path_buf()],
            "every candidate was excluded, so this must fall back to root"
        );
    }

    #[test]
    fn kotlin_workspace_folders_falls_back_to_root_when_nothing_is_found() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "src/main.kt", "fun main() {}\n");
        assert_eq!(
            kotlin_workspace_folders(tmp.path()),
            vec![tmp.path().to_path_buf()]
        );
    }

    // -- apply_kotlin_launch_settings / stop (Issue #245) -------------------

    #[test]
    fn apply_kotlin_launch_settings_sets_readiness_open_documents_and_system_path() {
        let tmp = TempDir::new().expect("tempdir");
        let manager = LspManager::new(LspManagerConfig {
            kotlin_system_path_root: tmp.path().to_path_buf(),
            ..manager_config(2)
        });
        let mut lsp_config = serpiff_lsp::LspConfig::new(tmp.path().to_path_buf());
        manager.apply_kotlin_launch_settings(&mut lsp_config, SessionId(42), LspScope::Head);

        assert_eq!(
            lsp_config.readiness_signal,
            Some(serpiff_lsp::ReadinessSignal::IntellijWorkspaceImport)
        );
        assert_eq!(
            lsp_config.open_documents_language_id,
            Some("kotlin".to_string())
        );
        let expected_system_path = format!("--system-path={}", tmp.path().join("42").display());
        assert_eq!(lsp_config.args, vec![expected_system_path]);
    }

    #[test]
    fn apply_kotlin_ij_java_options_adds_the_idle_timeout() {
        let option = "-Dorg.gradle.daemon.idletimeout=60000";
        let apply = |existing| {
            let mut config = serpiff_lsp::LspConfig::new(PathBuf::from("/tmp/repo"));
            apply_kotlin_ij_java_options(&mut config, existing);
            config.extra_env
        };
        let env = |value: &str| vec![("IJ_JAVA_OPTIONS".to_string(), value.to_string())];
        let unset = Err(std::env::VarError::NotPresent);
        assert_eq!(apply(unset), env(option));
        assert_eq!(apply(Ok(String::new())), env(option));
        assert_eq!(apply(Ok("  ".to_string())), env(option));
        assert_eq!(
            apply(Ok("-Xmx2g".to_string())),
            env("-Xmx2g -Dorg.gradle.daemon.idletimeout=60000")
        );
        assert!(apply(Ok("-Dorg.gradle.daemon.idletimeout=5000 -Xmx2g".to_string())).is_empty());
        let not_unicode = Err(std::env::VarError::NotUnicode(std::ffi::OsString::from(
            "-Xmx2g",
        )));
        assert!(apply(not_unicode).is_empty());
    }

    #[test]
    fn apply_kotlin_launch_settings_does_not_duplicate_a_user_configured_system_path() {
        let tmp = TempDir::new().expect("tempdir");
        let manager = LspManager::new(LspManagerConfig {
            kotlin_system_path_root: tmp.path().to_path_buf(),
            ..manager_config(2)
        });
        let mut lsp_config = serpiff_lsp::LspConfig::new(tmp.path().to_path_buf());
        lsp_config.args = vec!["--system-path=/custom/dir".to_string()];
        manager.apply_kotlin_launch_settings(&mut lsp_config, SessionId(1), LspScope::Head);

        assert_eq!(
            lsp_config.args,
            vec!["--system-path=/custom/dir".to_string()]
        );
    }

    #[test]
    fn apply_kotlin_launch_settings_sets_workspace_folders() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "settings.gradle.kts", "");
        let manager = LspManager::new(manager_config(2));
        let mut lsp_config = serpiff_lsp::LspConfig::new(tmp.path().to_path_buf());
        manager.apply_kotlin_launch_settings(&mut lsp_config, SessionId(1), LspScope::Head);
        let resolver = lsp_config.workspace_folders_resolver.expect("resolver set");
        assert_eq!(resolver(), vec![tmp.path().to_path_buf()]);
    }

    #[test]
    fn apply_kotlin_launch_settings_workspace_folders_resolver_reflects_a_later_change() {
        // Review fix b2: the resolver must re-scan the filesystem on every
        // call, not freeze whatever `kotlin_workspace_folders` returned at
        // the moment `apply_kotlin_launch_settings` ran (before any build
        // file existed yet, in this test).
        let tmp = TempDir::new().expect("tempdir");
        let manager = LspManager::new(manager_config(2));
        let mut lsp_config = serpiff_lsp::LspConfig::new(tmp.path().to_path_buf());
        manager.apply_kotlin_launch_settings(&mut lsp_config, SessionId(1), LspScope::Head);
        let resolver = lsp_config.workspace_folders_resolver.expect("resolver set");
        assert_eq!(
            resolver(),
            vec![tmp.path().to_path_buf()],
            "falls back to root when nothing is found yet"
        );

        write_file(tmp.path(), "app/build.gradle.kts", "");
        assert_eq!(
            resolver(),
            vec![tmp.path().join("app")],
            "a later call must see the build file that appeared since"
        );
    }

    #[tokio::test]
    async fn stop_removes_the_kotlin_system_path_directory_even_if_kotlin_was_never_used() {
        let system_path_root = TempDir::new().expect("tempdir");
        let manager = LspManager::new(LspManagerConfig {
            kotlin_system_path_root: system_path_root.path().to_path_buf(),
            ..manager_config(2)
        });
        let id = SessionId(7);
        let dir = system_path_root.path().join("7");
        std::fs::create_dir_all(dir.join("caches")).expect("mkdir");
        assert!(dir.exists());

        manager.stop(id).await;

        assert!(
            !dir.exists(),
            "kotlin-lsp's system-path directory should have been removed"
        );
    }

    #[tokio::test]
    async fn stop_on_a_session_with_no_kotlin_system_path_directory_is_a_harmless_no_op() {
        let system_path_root = TempDir::new().expect("tempdir");
        let manager = LspManager::new(LspManagerConfig {
            kotlin_system_path_root: system_path_root.path().to_path_buf(),
            ..manager_config(2)
        });
        manager.stop(SessionId(999)).await; // must not panic
    }

    // -- Swift package choice (Issue #246) ----------------------------------

    fn adopted(root: &Path) -> Option<PathBuf> {
        adopted_swift_package(root)
    }

    #[test]
    fn adopted_swift_package_is_root_when_root_has_a_package() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "Package.swift", "");
        write_file(tmp.path(), "Examples/Package.swift", "");
        assert_eq!(adopted(tmp.path()), Some(tmp.path().to_path_buf()));
    }

    #[test]
    fn adopted_swift_package_is_none_when_there_is_none() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "Sources/App/main.swift", "");
        assert_eq!(adopted(tmp.path()), None);
    }

    #[test]
    fn adopted_swift_package_finds_a_package_in_a_subdirectory() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "swift-lsp/Package.swift", "");
        assert_eq!(adopted(tmp.path()), Some(tmp.path().join("swift-lsp")));
    }

    #[test]
    fn adopted_swift_package_searches_four_levels_deep_and_no_further() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "a/b/c/d/Package.swift", "");
        assert_eq!(adopted(tmp.path()), Some(tmp.path().join("a/b/c/d")));

        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "a/b/c/d/e/Package.swift", "");
        assert_eq!(adopted(tmp.path()), None);
    }

    #[test]
    fn adopted_swift_package_prefers_the_shallowest() {
        // A deeper package under an earlier-sorting directory must not win
        // over a shallower one under a later-sorting directory.
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "alpha/nested/Package.swift", "");
        write_file(tmp.path(), "zeta/Package.swift", "");
        assert_eq!(adopted(tmp.path()), Some(tmp.path().join("zeta")));
    }

    #[test]
    fn adopted_swift_package_breaks_a_tie_by_name() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "pkgB/Package.swift", "");
        write_file(tmp.path(), "pkgA/Package.swift", "");
        assert_eq!(adopted(tmp.path()), Some(tmp.path().join("pkgA")));
    }

    #[test]
    fn adopted_swift_package_skips_excluded_directories_ignoring_case() {
        let tmp = TempDir::new().expect("tempdir");
        for dir in [
            ".build/checkouts/dep",
            ".git/x",
            ".swiftpm",
            "node_modules/pkg",
            "build",
            "target",
            "Pods/Dep",
            "Carthage/Checkouts/Dep",
            "SourcePackages/checkouts/dep",
            "DerivedData/App",
            "NODE_MODULES/pkg",
            "pods/Dep",
            "sourcepackages/dep",
            "derivedData/App",
        ] {
            write_file(tmp.path(), &format!("{dir}/Package.swift"), "");
        }
        // `Build/` and `build/` are the same directory on a
        // case-insensitive filesystem, so it gets a child of its own.
        write_file(tmp.path(), "x/Build/Package.swift", "");
        assert_eq!(adopted(tmp.path()), None);

        // ...but a package past them is still found.
        write_file(tmp.path(), "ios/Package.swift", "");
        assert_eq!(adopted(tmp.path()), Some(tmp.path().join("ios")));
    }

    #[cfg(unix)]
    #[test]
    fn adopted_swift_package_does_not_follow_symlinks() {
        let tmp = TempDir::new().expect("tempdir");
        let outside = TempDir::new().expect("tempdir");
        write_file(outside.path(), "Package.swift", "");
        std::os::unix::fs::symlink(outside.path(), tmp.path().join("linked")).expect("symlink");
        assert_eq!(adopted(tmp.path()), None);
    }

    #[test]
    fn nearest_swift_package_walks_up_to_the_root() {
        let tmp = TempDir::new().expect("tempdir");
        let root = tmp.path();
        write_file(root, "Package.swift", "");
        write_file(root, "Examples/Demo/Package.swift", "");
        assert_eq!(
            nearest_swift_package(root, Path::new("Sources/App/main.swift")),
            Some(root.to_path_buf())
        );
        assert_eq!(
            nearest_swift_package(root, Path::new("Examples/Demo/Sources/main.swift")),
            Some(root.join("Examples/Demo"))
        );
        assert_eq!(
            nearest_swift_package(root, Path::new("Examples/Other.swift")),
            Some(root.to_path_buf())
        );

        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "pkg/Package.swift", "");
        assert_eq!(
            nearest_swift_package(tmp.path(), Path::new("scripts/tool.swift")),
            None
        );
        assert_eq!(
            nearest_swift_package(tmp.path(), Path::new("top.swift")),
            None
        );
    }

    #[test]
    fn swift_scope_omits_workspace_folders_when_root_is_the_package_and_skips_nested_ones() {
        let tmp = TempDir::new().expect("tempdir");
        let root = tmp.path();
        write_file(root, "Package.swift", "");
        write_file(root, "Examples/Package.swift", "");
        let scope = SwiftPackageScope::new(root.to_path_buf());
        assert_eq!(scope.workspace_folders(), Vec::<PathBuf>::new());
        assert!(
            scope
                .not_served_reason(Path::new("Sources/App/main.swift"))
                .is_none()
        );
        assert!(
            scope
                .not_served_reason(Path::new("Examples/Sources/Demo/main.swift"))
                .is_some()
        );
    }

    #[test]
    fn swift_scope_omits_workspace_folders_and_serves_everything_without_a_package() {
        let tmp = TempDir::new().expect("tempdir");
        write_file(tmp.path(), "a/b/c/d/e/Package.swift", "");
        let scope = SwiftPackageScope::new(tmp.path().to_path_buf());
        assert_eq!(scope.workspace_folders(), Vec::<PathBuf>::new());
        assert!(scope.not_served_reason(Path::new("main.swift")).is_none());
        assert!(
            scope
                .not_served_reason(Path::new("a/b/c/d/e/Sources/X/x.swift"))
                .is_none()
        );
    }

    #[test]
    fn swift_scope_adds_the_subdirectory_package_and_serves_only_it() {
        let tmp = TempDir::new().expect("tempdir");
        let root = tmp.path();
        write_file(root, "pkgA/Package.swift", "");
        write_file(root, "pkgB/Package.swift", "");
        write_file(root, "pkgA/Examples/Package.swift", "");
        let scope = SwiftPackageScope::new(root.to_path_buf());
        assert_eq!(
            scope.workspace_folders(),
            vec![root.to_path_buf(), root.join("pkgA")]
        );
        assert!(
            scope
                .not_served_reason(Path::new("pkgA/Sources/App/main.swift"))
                .is_none()
        );
        assert!(
            scope
                .not_served_reason(Path::new("pkgB/Sources/App/main.swift"))
                .is_some()
        );
        assert!(
            scope
                .not_served_reason(Path::new("pkgA/Examples/Sources/main.swift"))
                .is_some()
        );
        assert!(
            scope
                .not_served_reason(Path::new("scripts/tool.swift"))
                .is_none()
        );
    }

    #[test]
    fn swift_scope_not_served_reason_is_the_adopted_package_relative_to_the_worktree() {
        let tmp = TempDir::new().expect("tempdir");
        let root = tmp.path();
        write_file(root, "Package.swift", "");
        write_file(root, "Examples/Package.swift", "");
        let scope = SwiftPackageScope::new(root.to_path_buf());
        scope.workspace_folders();
        assert_eq!(
            scope
                .not_served_reason(Path::new("Examples/Sources/Demo/main.swift"))
                .as_deref(),
            Some(".")
        );

        let tmp = TempDir::new().expect("tempdir");
        let root = tmp.path();
        write_file(root, "apps/pkgA/Package.swift", "");
        write_file(root, "tools/pkgB/Package.swift", "");
        let scope = SwiftPackageScope::new(root.to_path_buf());
        scope.workspace_folders();
        assert_eq!(
            scope
                .not_served_reason(Path::new("tools/pkgB/Sources/x.swift"))
                .as_deref(),
            Some("apps/pkgA")
        );
        assert_eq!(
            scope.not_served_reason(Path::new("apps/pkgA/Sources/x.swift")),
            None
        );
    }

    #[test]
    fn swift_scope_follows_the_latest_spawns_choice() {
        let tmp = TempDir::new().expect("tempdir");
        let root = tmp.path();
        write_file(root, "pkgB/Package.swift", "");
        let scope = SwiftPackageScope::new(root.to_path_buf());
        assert_eq!(
            scope.workspace_folders(),
            vec![root.to_path_buf(), root.join("pkgB")]
        );
        assert!(
            scope
                .not_served_reason(Path::new("pkgB/main.swift"))
                .is_none()
        );

        write_file(root, "pkgA/Package.swift", "");
        assert_eq!(
            scope.workspace_folders(),
            vec![root.to_path_buf(), root.join("pkgA")]
        );
        assert!(
            scope
                .not_served_reason(Path::new("pkgB/main.swift"))
                .is_some()
        );
    }

    #[test]
    fn an_xcode_project_without_xcode_fails_the_launch_before_any_build() {
        let tmp = TempDir::new().expect("tempdir");
        std::fs::create_dir_all(tmp.path().join("App.xcodeproj")).unwrap();
        let launch = SwiftLaunch {
            root: tmp.path().to_path_buf(),
            scratch_dir: tmp.path().join("scratch"),
            xcode_data_dir: tmp.path().join("data"),
            xcode_tools: xcode::Tools {
                xcode_select: PathBuf::from("/nonexistent/xcode-select"),
                xcodebuild: PathBuf::from("/nonexistent/xcodebuild"),
            },
            orphan_ledger: None,
            package_scope: Arc::new(SwiftPackageScope::new(tmp.path().to_path_buf())),
        };
        let serpiff_lsp::Launch::Fail(reason) = launch.resolve() else {
            panic!("expected a failed launch");
        };
        assert_eq!(reason, xcode::XCODE_REQUIRED_REASON);
        assert!(!tmp.path().join("data").exists(), "nothing was created");
    }

    #[test]
    fn apply_swift_launch_settings_sets_scratch_folders_and_path_filter() {
        let tmp = TempDir::new().expect("tempdir");
        let scratch = TempDir::new().expect("tempdir");
        let manager = LspManager::new(LspManagerConfig {
            swiftpm_scratch_root: scratch.path().to_path_buf(),
            ..manager_config(2)
        });
        let mut lsp_config = serpiff_lsp::LspConfig::new(tmp.path().to_path_buf());
        manager.apply_swift_launch_settings(&mut lsp_config, SessionId(3), LspScope::Head);
        assert!(lsp_config.args.is_empty());
        let launch = lsp_config.launch_resolver.expect("launch resolver set");
        let resolver = lsp_config.workspace_folders_resolver.expect("resolver set");
        let filter = lsp_config.request_path_filter.expect("filter set");
        let serpiff_lsp::Launch::Now(args) = launch() else {
            panic!("no Xcode project: the SwiftPM mode spawns at once");
        };
        assert_eq!(
            args,
            vec![
                "--scratch-path".to_string(),
                scratch.path().join("3").to_string_lossy().into_owned()
            ]
        );
        assert_eq!(resolver(), Vec::<PathBuf>::new());

        // Re-scanned on every call (every spawn), like Kotlin's, and the
        // filter follows it.
        write_file(tmp.path(), "swift-lsp/Package.swift", "");
        write_file(tmp.path(), "other/Package.swift", "");
        assert_eq!(
            resolver(),
            vec![tmp.path().to_path_buf(), tmp.path().join("other")]
        );
        assert!(filter(Path::new("other/Sources/A/a.swift")).is_none());
        assert_eq!(
            filter(Path::new("swift-lsp/Sources/App/main.swift")).as_deref(),
            Some("other")
        );

        // An Xcode project makes the next spawn the Xcode mode, whatever
        // packages there are: a preparation instead of the arguments, no
        // folders, and every file is sent.
        std::fs::create_dir_all(tmp.path().join("App.xcodeproj")).unwrap();
        // (`Fail` on a Mac without Xcode: the build is not even started.)
        assert!(matches!(
            launch(),
            serpiff_lsp::Launch::AfterPreparation(_) | serpiff_lsp::Launch::Fail(_)
        ));
        assert_eq!(resolver(), Vec::<PathBuf>::new());
        assert!(filter(Path::new("swift-lsp/Sources/App/main.swift")).is_none());

        // And the project going away puts the SwiftPM mode back.
        std::fs::remove_dir_all(tmp.path().join("App.xcodeproj")).unwrap();
        assert!(matches!(launch(), serpiff_lsp::Launch::Now(_)));
        assert_eq!(
            resolver(),
            vec![tmp.path().to_path_buf(), tmp.path().join("other")]
        );
        assert!(filter(Path::new("swift-lsp/Sources/App/main.swift")).is_some());
    }

    // docs/design.md §28 "LSP": the (session, scope) key.

    #[tokio::test]
    async fn head_and_commit_scopes_are_separate_entries_of_one_session() {
        let manager = LspManager::new(manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let head = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let commit = manager
            .get(SessionId(1), LspScope::Commit, &root, GO, REPO)
            .await;
        assert!(!Arc::ptr_eq(&head, &commit));
        let commit_again = manager
            .get(SessionId(1), LspScope::Commit, &root, GO, REPO)
            .await;
        assert!(Arc::ptr_eq(&commit, &commit_again));
    }

    #[tokio::test]
    async fn the_scopes_share_max_servers() {
        let manager = LspManager::new(manager_config(1));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let head = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        // The commit scope of the same session is over the shared limit:
        // the head entry (least recently used) goes.
        let _commit = manager
            .get(SessionId(1), LspScope::Commit, &root, GO, REPO)
            .await;
        let head_again = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(!Arc::ptr_eq(&head, &head_again), "head was evicted");
    }

    #[tokio::test]
    async fn state_and_failure_are_per_scope() {
        let manager = LspManager::new(broken_manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let pos = serpiff_lsp::Position {
            line: 0,
            character: 0,
        };
        let commit = manager
            .get(SessionId(1), LspScope::Commit, &root, GO, REPO)
            .await;
        for _ in 0..3 {
            let _ = commit.hover(std::path::Path::new("a.go"), pos).await;
        }
        assert_eq!(
            manager.state(SessionId(1), LspScope::Commit, GO),
            LspState::Failed
        );
        assert!(
            manager
                .failure(SessionId(1), LspScope::Commit, GO)
                .is_some()
        );
        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, GO),
            LspState::Off
        );
        assert!(manager.failure(SessionId(1), LspScope::Head, GO).is_none());
    }

    #[tokio::test]
    async fn restart_touches_only_the_head_scope() {
        let manager = LspManager::new(broken_manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let pos = serpiff_lsp::Position {
            line: 0,
            character: 0,
        };
        for scope in [LspScope::Head, LspScope::Commit] {
            let server = manager.get(SessionId(1), scope, &root, GO, REPO).await;
            for _ in 0..3 {
                let _ = server.hover(std::path::Path::new("a.go"), pos).await;
            }
            assert_eq!(manager.state(SessionId(1), scope, GO), LspState::Failed);
        }

        manager.restart(SessionId(1)).await;
        assert_eq!(
            manager.state(SessionId(1), LspScope::Head, GO),
            LspState::Off
        );
        assert_eq!(
            manager.state(SessionId(1), LspScope::Commit, GO),
            LspState::Failed
        );

        manager.restart_scope(SessionId(1), LspScope::Commit).await;
        assert_eq!(
            manager.state(SessionId(1), LspScope::Commit, GO),
            LspState::Off
        );
    }

    #[tokio::test]
    async fn stop_scope_stops_one_scope_and_stop_stops_both() {
        let manager = LspManager::new(manager_config(10));
        let root = PathBuf::from("/tmp/does-not-need-to-exist");
        let head = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        let commit = manager
            .get(SessionId(1), LspScope::Commit, &root, GO, REPO)
            .await;

        manager.stop_scope(SessionId(1), LspScope::Commit).await;
        let head_again = manager
            .get(SessionId(1), LspScope::Head, &root, GO, REPO)
            .await;
        assert!(Arc::ptr_eq(&head, &head_again), "head is untouched");
        let commit_again = manager
            .get(SessionId(1), LspScope::Commit, &root, GO, REPO)
            .await;
        assert!(!Arc::ptr_eq(&commit, &commit_again), "commit was dropped");

        manager.stop(SessionId(1)).await;
        for scope in [LspScope::Head, LspScope::Commit] {
            let server = manager.get(SessionId(1), scope, &root, GO, REPO).await;
            assert!(!Arc::ptr_eq(&head, &server));
            assert!(!Arc::ptr_eq(&commit_again, &server));
        }
    }

    #[test]
    fn per_session_directories_are_named_by_scope() {
        let manager = LspManager::new(manager_config(1));
        let id = SessionId(7);
        let head = |dir: PathBuf| dir.file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(
            head(manager.kotlin_system_path_dir(id, LspScope::Head)),
            "7"
        );
        assert_eq!(
            head(manager.kotlin_system_path_dir(id, LspScope::Commit)),
            "7-commit"
        );
        assert_eq!(
            head(manager.swiftpm_scratch_dir(id, LspScope::Commit)),
            "7-commit"
        );
        assert_eq!(
            head(manager.jdtls_data_dir(id, LspScope::Commit)),
            "7-commit"
        );
        assert_eq!(
            head(manager.roslyn_artifacts_dir(id, LspScope::Commit)),
            "7-commit"
        );
        assert_eq!(
            head(manager.clangd_data_dir(id, LspScope::Commit)),
            "7-commit"
        );
        assert_eq!(head(manager.clangd_data_dir(id, LspScope::Head)), "7");
    }

    #[test]
    fn launch_settings_use_the_scopes_directory() {
        let manager = LspManager::new(manager_config(1));
        let mut config = LspConfig::new(PathBuf::from("/tmp/does-not-need-to-exist"));
        manager.apply_launch_settings(
            &mut config,
            JAVA,
            SessionId(7),
            LspScope::Commit,
            REPO,
            None,
        );
        let data = config
            .args
            .iter()
            .position(|arg| arg == "-data")
            .map(|i| config.args[i + 1].clone())
            .expect("-data");
        assert!(Path::new(&data).ends_with("7-commit"), "{data}");
    }

    #[test]
    fn remove_orphan_scratch_sweeps_commit_directories_of_dead_sessions_only() {
        let tmp = TempDir::new().expect("tempdir");
        let mut config = manager_config(2);
        config.jdtls_data_root = tmp.path().join("jdtls");
        config.clangd_data_root = tmp.path().join("cpp");
        let manager = LspManager::new(config);
        let root = tmp.path().join("jdtls");
        let live_head = root.join("1");
        let live_commit = root.join("1-commit");
        let orphan_head = root.join("2");
        let orphan_commit = root.join("2-commit");
        let other = root.join("x-commit");
        let clangd_orphan = tmp.path().join("cpp").join("2-commit");
        for dir in [
            &live_head,
            &live_commit,
            &orphan_head,
            &orphan_commit,
            &other,
            &clangd_orphan,
        ] {
            std::fs::create_dir_all(dir).unwrap();
        }
        manager.remove_orphan_scratch(&[SessionId(1)].into_iter().collect());
        assert!(live_head.exists());
        assert!(live_commit.exists());
        assert!(!orphan_head.exists());
        assert!(!orphan_commit.exists());
        assert!(other.exists());
        assert!(!clangd_orphan.exists());
    }

    #[tokio::test]
    async fn stop_removes_both_scopes_directories_and_stop_scope_only_its_own() {
        let tmp = TempDir::new().expect("tempdir");
        let mut config = manager_config(2);
        config.jdtls_data_root = tmp.path().join("jdtls");
        let manager = LspManager::new(config);
        let head = tmp.path().join("jdtls").join("1");
        let commit = tmp.path().join("jdtls").join("1-commit");
        for dir in [&head, &commit] {
            std::fs::create_dir_all(dir).unwrap();
        }
        manager.stop_scope(SessionId(1), LspScope::Commit).await;
        assert!(head.exists());
        assert!(!commit.exists());
        std::fs::create_dir_all(&commit).unwrap();
        manager.stop(SessionId(1)).await;
        assert!(!head.exists());
        assert!(!commit.exists());
    }
}
