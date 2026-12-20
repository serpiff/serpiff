//! `GET /api/setup`: a dependency check for `git`/`gh`/`gopls`/TypeScript's
//! `tsc`, backing the app's first-run screen (docs/design.md §18
//! "Setup（依存チェック）").
//!
//! `git`/`gh` are checked because serpiff can't do anything useful without
//! them (a worktree needs `git`, GitHub-backed sessions need `gh` for
//! authentication — see [`serpiff_core::github::token`]); `gopls`/`tsc` are
//! checked too, but purely informationally (neither ever affects `ready`)
//! since either's absence just narrows a session down to no
//! hover/definition/calls for that one language, same as
//! `[lsp.servers.<id>].enabled = false` already does.
//!
//! No caching: every call re-probes from scratch, since the whole point is
//! to reflect whatever just changed (the user installed `git`, ran `gh auth
//! login`, ...) the moment "Re-check" is pressed.

use std::collections::HashMap;
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use serde::Serialize;

use serpiff_core::config::TokenSource;
use serpiff_core::lsp::LspLanguage;

use crate::state::AppState;

/// Timeout for a single probe subprocess (a `--version`/`version` call, or
/// `gh auth token`) — generous for a normally-installed tool, but short
/// enough that a hung/misbehaving binary doesn't make the whole response
/// hang with it (this route has no other timeout of its own; it's a plain
/// `GET`, not wrapped in [`crate::blocking`]/[`crate::blocking_core`]).
/// `pub(crate)` so `routes::lsp_install`'s own tool probe (Issue #130 stage
/// 2's `GET /api/lsp/{lang}/install-plan`) uses this exact same timeout
/// rather than a second constant that could drift from it.
pub(crate) const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// `git`'s own `GET /api/setup` state: whether it's on `PATH` at all. `git`
/// has no notion of "installed but not logged in" (unlike `gh`), so this is
/// the simplest of the three state enums.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum GitState {
    Ok,
    Missing,
}

/// `gh`'s own `GET /api/setup` state — one step beyond [`GitState`]: being
/// on `PATH` isn't enough, since every GitHub-backed feature also needs a
/// working token (see [`gh_logged_in`]). What decides between the three
/// depends on `Config.github_token` ([`TokenSource`]): with
/// [`TokenSource::Gh`], the `gh` binary itself is required, so `Missing`
/// means "not on PATH"; with [`TokenSource::Env`], `gh` isn't needed at
/// all — the binary's presence is irrelevant to `state`, which is `Ok`/
/// `NotLoggedIn` purely from whether `GITHUB_TOKEN` is set, and `Missing`
/// never occurs (see [`assemble`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum GhState {
    Ok,
    Missing,
    NotLoggedIn,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
struct GitStatus {
    state: GitState,
    version: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
struct GhStatus {
    state: GhState,
    version: Option<String>,
    /// Echoes `config.github_token` (docs/design.md §16) — the web side
    /// uses this to pick which guidance line to show for `not_logged_in`
    /// (`gh auth login` vs. setting `GITHUB_TOKEN`).
    token_source: TokenSource,
}

/// One LSP language's own `GET /api/setup` state (Issue #130 stage 1,
/// replacing the separate `GoplsState`/`TypescriptState`): `GoplsState` used
/// to have only THREE cases (`Ok`/`Missing`/`Disabled` — gopls has no
/// version floor to speak of, so it never needed a `TooOld`); this unifies
/// it with `TypescriptState`'s own four onto one shared enum, so gopls's row
/// simply never produces `TooOld` now instead of the two types disagreeing
/// on how many cases there are at all.
/// [`Disabled`](Self::Disabled) is for `[lsp].enabled = false` (the global
/// switch) or that language's own `[lsp.servers.<id>].enabled = false`
/// (docs/design.md §8) — a deliberate opt-out, distinct from the server
/// simply not being on `PATH`. [`TooOld`](Self::TooOld) is a real
/// language-server binary that runs but whose version is below what
/// serpiff needs (TypeScript only, in practice — see
/// [`assemble_language_status`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum LanguageSetupState {
    Ok,
    Missing,
    TooOld,
    Disabled,
}

/// Why a `missing` language is missing, when the probe can tell (docs/design.md
/// §8 "C#" → "Setup とインストール", §18 `missing_reason`). Only C# has one so
/// far: its server runs on .NET, and the runtime being absent is a different
/// fix from the server being absent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum MissingReason {
    /// The server is there but the .NET runtime it needs is not.
    DotnetRuntime,
}

/// One entry of [`SetupResponse::languages`], keyed by [`LspLanguage::id`] —
/// the per-language row `SetupPanel`'s `goplsRow`/`typescriptRow` (web)
/// render, and `GoplsStatus`/`TypescriptStatus`'s unified replacement (Issue
/// #130 stage 1): every language in the table gets the exact same wire
/// shape now, rather than two near-identical hand-written structs.
#[derive(Debug, PartialEq, Eq, Serialize)]
struct LanguageSetupStatus {
    state: LanguageSetupState,
    version: Option<String>,
    /// `config.lsp.servers.<id>.command` (docs/design.md §8), echoed
    /// regardless of `state` — the web side's guidance names the actual
    /// command serpiff is configured to run, not always the language's own
    /// default (`server`, below).
    command: String,
    /// [`LspLanguage::display_name`] — `"Go"` / `"TypeScript"` — the
    /// language itself, for the web to name in its header-bar prompt
    /// (Issue #130 stage 1) without a second hardcoded name table.
    name: &'static str,
    /// [`LspLanguage::server_name`] — `"gopls"` / `"tsc"` — the language
    /// SERVER's own name, independent of whatever `command` is actually
    /// configured to (a reader may have pointed it at a wrapper script or
    /// an absolute path).
    server: &'static str,
    /// [`LspLanguage::install_command`] — the command a reader would run to
    /// install this language's server. Replaces the copy that used to be
    /// hardcoded in the web's own `setupRows.ts`.
    install_command: &'static str,
    /// [`LspLanguage::install_tool`]`.is_some()` (review fix m3, Issue
    /// #245): whether serpiff has ANY automated "run it for me" install
    /// flow for this language at all — `false` for Kotlin, whose
    /// `install_command` is a compound shell command serpiff never runs on
    /// the reader's behalf. A STATIC fact of the language table, unlike
    /// `GET /api/lsp/{lang}/install-plan`'s own `tool: Option<ToolInfo>`
    /// (which also answers `None` for a SUPPORTED language whose tool
    /// merely isn't on `PATH` yet — a live probe, not a fixed fact) —
    /// putting it here instead means the web knows immediately, from the
    /// same response that already names `install_command`, without waiting
    /// on that separate probe to resolve first (`web/src/lib/lspSetupNotice.ts`'s
    /// `noToolDescription` used to guess this from `install-plan`'s own
    /// `tool` field, which conflated the two and would show Kotlin's
    /// guidance as "couldn't find `brew` on PATH" — even once `brew` really
    /// was installed — instead of the ordinary description).
    install_supported: bool,
    /// Why `state` is `missing` (docs/design.md §18); `null` for every other
    /// state and for a `missing` with no known reason. Always present in the
    /// JSON, never skipped.
    missing_reason: Option<MissingReason>,
    /// Kotlin only (Issue #1639, docs/design.md §8 "Kotlin" → "期限切れの知らせ"): the probe
    /// is `ok` but this very build already exited as expired in this app. Always present,
    /// `false` for every other language and state.
    expired: bool,
}

/// `GET /api/setup` response — see this module's doc comment and
/// docs/design.md §18.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct SetupResponse {
    /// `git.state == ok && gh.state == ok`. No language in `languages` ever
    /// affects this — see the module doc comment.
    ready: bool,
    git: GitStatus,
    gh: GhStatus,
    /// One entry per language in [`LspLanguage::ALL`], keyed by
    /// [`LspLanguage::id`] — replaces the separate `gopls`/`typescript`
    /// top-level fields (Issue #130 stage 1): both used to be near-identical
    /// hand-written structs; now every language shares the same
    /// [`LanguageSetupStatus`] wire shape. NOT fully "for free" for a THIRD
    /// language, though: [`get_setup`]'s own probing (each language's
    /// `tokio::join!` arm) and [`assemble`]'s `(language, probe, enabled,
    /// command)` array still need a new arm/entry added by hand — this only
    /// spares a new response TYPE.
    languages: HashMap<&'static str, LanguageSetupStatus>,
    /// `config.lsp.enabled` — the GLOBAL `[lsp]` switch (docs/design.md §8),
    /// as opposed to either language's OWN `[lsp.servers.<id>].enabled`.
    /// Review fix n4, 2026-09-26: a language's own `state: "disabled"` alone
    /// doesn't say WHICH of the two switches is actually responsible (either
    /// one being `false` disables that language the same way) — the web
    /// side reads this alongside `languages.*.state` to name the right one
    /// in its guidance (`setupRows.ts`) rather than always blaming `[lsp]
    /// enabled = false`.
    lsp_enabled: bool,
}

/// `GET /api/setup`: probes `git`, `gh`, `gh auth token`/`GITHUB_TOKEN`
/// ([`gh_logged_in`]), and (unless disabled) `gopls`/`tsc` — all
/// **five concurrently** ([`tokio::join!`]), including the auth check: it
/// used to run only after `gh --version` succeeded, sequenced behind it,
/// which doubled worst-case latency to 6s (two 3s timeouts back to back)
/// for no benefit — [`assemble`] already ignores `gh_auth_ok` whenever it
/// doesn't apply ([`TokenSource::Gh`] with `gh` missing), so there's
/// nothing wrong with computing it unconditionally up front instead. Never
/// errors: an unprobeable tool is reported as `missing`, not a failed
/// request — that's the entire point of this route.
pub(crate) async fn get_setup(State(state): State<AppState>) -> Json<SetupResponse> {
    // Plain field reads, not I/O — same as `state.service.config()`'s other
    // direct (non-`blocking`) uses elsewhere in this crate (e.g.
    // `routes::lsp::source`).
    let config = state.service.config();
    let token_source = config.github_token;
    // The GLOBAL switch alone (review fix n4) — see `SetupResponse::lsp_enabled`'s
    // own doc for why this is echoed separately from `go_enabled`/`ts_enabled`
    // below (each already the AND of this with that language's own switch).
    let lsp_enabled = config.lsp.enabled;
    // Each language's own entry in the language table (docs/design.md §8).
    // `ready` requires neither — see the module doc comment.
    let go_enabled = config.lsp.enabled && config.lsp.servers.go.enabled;
    let gopls_command = config.lsp.servers.go.command.clone();
    let ts_enabled = config.lsp.enabled && config.lsp.servers.typescript.enabled;
    let ts_command = config.lsp.servers.typescript.command.clone();
    let rust_enabled = config.lsp.enabled && config.lsp.servers.rust.enabled;
    let rust_command = config.lsp.servers.rust.command.clone();
    let kotlin_enabled = config.lsp.enabled && config.lsp.servers.kotlin.enabled;
    let kotlin_command = config.lsp.servers.kotlin.command.clone();
    let swift_enabled = config.lsp.enabled && config.lsp.servers.swift.enabled;
    let swift_command = config.lsp.servers.swift.command.clone();
    let java_enabled = config.lsp.enabled && config.lsp.servers.java.enabled;
    let java_command = config.lsp.servers.java.command.clone();
    let csharp_enabled = config.lsp.enabled && config.lsp.servers.csharp.enabled;
    let csharp_command = config.lsp.servers.csharp.command.clone();
    let python_enabled = config.lsp.enabled && config.lsp.servers.python.enabled;
    let python_command = config.lsp.servers.python.command.clone();
    let cpp_enabled = config.lsp.enabled && config.lsp.servers.cpp.enabled;
    let cpp_command = config.lsp.servers.cpp.command.clone();
    let perl_enabled = config.lsp.enabled && config.lsp.servers.perl.enabled;
    let perl_command = config.lsp.servers.perl.command.clone();

    let git_probe = probe("git", &["--version"]);
    let gh_probe = probe("gh", &["--version"]);
    let go_probe = async {
        if go_enabled {
            probe_language(&state.lsp, LspLanguage::Go, &gopls_command).await
        } else {
            // Never spawned at all when disabled — `assemble` short-circuits
            // on `go_enabled` before looking at this value.
            LanguageProbe::Missing
        }
    };
    let typescript_probe = async {
        if ts_enabled {
            probe_language(&state.lsp, LspLanguage::TypeScript, &ts_command).await
        } else {
            // Same short-circuit as `go_probe` — `assemble` never looks at
            // this value once `ts_enabled` is `false`.
            LanguageProbe::Missing
        }
    };
    let rust_probe = async {
        if rust_enabled {
            probe_language(&state.lsp, LspLanguage::Rust, &rust_command).await
        } else {
            // Same short-circuit as `go_probe`/`typescript_probe`.
            LanguageProbe::Missing
        }
    };
    let kotlin_probe = async {
        if kotlin_enabled {
            probe_language(&state.lsp, LspLanguage::Kotlin, &kotlin_command).await
        } else {
            // Same short-circuit as `go_probe`/`typescript_probe`/`rust_probe`.
            LanguageProbe::Missing
        }
    };
    let swift_probe = async {
        if swift_enabled {
            probe_language(&state.lsp, LspLanguage::Swift, &swift_command).await
        } else {
            // Same short-circuit as the other languages' probes.
            LanguageProbe::Missing
        }
    };
    let java_probe = async {
        if java_enabled {
            probe_language(&state.lsp, LspLanguage::Java, &java_command).await
        } else {
            // Same short-circuit as the other languages' probes.
            LanguageProbe::Missing
        }
    };
    let csharp_probe = async {
        if csharp_enabled {
            probe_language(&state.lsp, LspLanguage::CSharp, &csharp_command).await
        } else {
            // Same short-circuit as the other languages' probes.
            LanguageProbe::Missing
        }
    };
    let python_probe = async {
        if python_enabled {
            probe_language(&state.lsp, LspLanguage::Python, &python_command).await
        } else {
            // Same short-circuit as the other languages' probes.
            LanguageProbe::Missing
        }
    };
    let cpp_probe = async {
        if cpp_enabled {
            probe_language(&state.lsp, LspLanguage::Cpp, &cpp_command).await
        } else {
            // Same short-circuit as the other languages' probes.
            LanguageProbe::Missing
        }
    };
    let perl_probe = async {
        if perl_enabled {
            probe_language(&state.lsp, LspLanguage::Perl, &perl_command).await
        } else {
            // Same short-circuit as the other languages' probes.
            LanguageProbe::Missing
        }
    };
    let gh_auth_probe = gh_logged_in(token_source);

    let (git, gh, go, typescript, rust, kotlin, swift, java, csharp, python, cpp, perl, gh_auth_ok) = tokio::join!(
        git_probe,
        gh_probe,
        go_probe,
        typescript_probe,
        rust_probe,
        kotlin_probe,
        swift_probe,
        java_probe,
        csharp_probe,
        python_probe,
        cpp_probe,
        perl_probe,
        gh_auth_probe
    );

    let mut response = assemble(
        git,
        gh,
        gh_auth_ok,
        go,
        go_enabled,
        &gopls_command,
        typescript,
        ts_enabled,
        &ts_command,
        rust,
        rust_enabled,
        &rust_command,
        kotlin,
        kotlin_enabled,
        &kotlin_command,
        swift,
        swift_enabled,
        &swift_command,
        java,
        java_enabled,
        &java_command,
        csharp,
        csharp_enabled,
        &csharp_command,
        python,
        python_enabled,
        &python_command,
        cpp,
        cpp_enabled,
        &cpp_command,
        perl,
        perl_enabled,
        &perl_command,
        token_source,
        lsp_enabled,
    );
    if kotlin_enabled
        && let Some(status) = response.languages.get_mut(LspLanguage::Kotlin.id())
        && status.state == LanguageSetupState::Ok
        && let Some(path) =
            resolved_probe_path(&state.lsp, LspLanguage::Kotlin, &kotlin_command).await
    {
        apply_expired(status, LspLanguage::Kotlin, state.lsp.kotlin_expired(&path));
    }
    Json(response)
}

/// Marks a row `expired` (state stays `ok`): only an `ok` Kotlin row can be.
fn apply_expired(status: &mut LanguageSetupStatus, language: LspLanguage, expired: bool) {
    if expired && language == LspLanguage::Kotlin && status.state == LanguageSetupState::Ok {
        status.expired = true;
    }
}

/// Resolves `command` the way `language`'s real spawn does (the install-target fallback
/// directory, then `serpiff_lsp::resolve_command_with_fallback_dir`); shared by
/// [`probe_language`] and [`resolved_probe_path`].
async fn resolve_probe_command(
    lsp: &serpiff_core::lsp::LspManager,
    language: LspLanguage,
    command: &str,
) -> Result<std::path::PathBuf, String> {
    let fallback_dir = if serpiff_core::lsp::language_needs_install_target_dir(language, command) {
        lsp.install_target_dir(language).await
    } else {
        None
    };
    serpiff_lsp::resolve_command_with_fallback_dir(
        command,
        language == LspLanguage::TypeScript,
        fallback_dir.as_deref(),
    )
}

/// The path the probe runs for `command`, a bare name placed on `PATH` by the same
/// [`serpiff_lsp::spawned_path`] the spawn's `ExitInfo::command` uses; `None` when it cannot
/// be resolved.
async fn resolved_probe_path(
    lsp: &serpiff_core::lsp::LspManager,
    language: LspLanguage,
    command: &str,
) -> Option<std::path::PathBuf> {
    let resolved = resolve_probe_command(lsp, language, command).await.ok()?;
    Some(serpiff_lsp::spawned_path(
        &resolved,
        serpiff_lsp::find_command,
    ))
}

/// The raw outcome of running one `<cmd> <args>` probe, before [`assemble`]
/// turns it into one of the response types' `state`/`version` —
/// kept separate from [`probe`] (which actually spawns a process) so
/// [`assemble`]'s state/`ready` logic is a pure function, unit-testable
/// without spawning anything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ProbeResult {
    /// The binary ran and exited 0; this is its raw stdout, not yet parsed
    /// into a version string (each tool's own parser — [`parse_git_version`]/
    /// [`parse_gh_version`]/[`parse_gopls_version`] — does that in
    /// [`assemble`]).
    Ok(String),
    /// The binary isn't on `PATH`, or ran but failed some other way (a
    /// non-zero exit, a timeout, another I/O error) — collapsed to one case
    /// since the wire's `missing` state doesn't distinguish why (the reason
    /// is still logged by [`probe`] itself for anything other than a plain
    /// "not on PATH"). The one exception is C#'s exit code, which
    /// [`probe_with_exit_code`] returns separately and becomes
    /// `missing_reason` (docs/design.md §8 "C#").
    Missing,
}

/// Runs `cmd args...` under [`PROBE_TIMEOUT`] and turns the outcome into a
/// [`ProbeResult`]. A spawn error whose [`std::io::ErrorKind`] is
/// [`NotFound`](std::io::ErrorKind::NotFound) is the ordinary "not
/// installed" case and isn't logged; a non-zero exit, any other spawn
/// error, or the timeout firing are all `tracing::warn!`-ed (with `cmd` and
/// whatever detail is available) before collapsing to
/// [`ProbeResult::Missing`] all the same — worth knowing about in the logs
/// even though this route's own response can't distinguish them from a
/// plain "not on PATH" either way (C#'s exit code aside: see
/// [`probe_with_exit_code`]).
///
/// `pub(crate)`, same reasoning as [`PROBE_TIMEOUT`] — `routes::lsp_install`
/// reuses this exact probe rather than a near-duplicate of its own.
pub(crate) async fn probe(cmd: &str, args: &[&str]) -> ProbeResult {
    probe_with_exit_code(cmd, args).await.0
}

/// [`probe`], also returning the exit code of a probe that ran and exited
/// non-zero (`None` for every other outcome) — for the one caller that tells
/// failures apart by code ([`probe_language`]'s C# branch).
async fn probe_with_exit_code(cmd: &str, args: &[&str]) -> (ProbeResult, Option<i32>) {
    let mut command = serpiff_lsp::process::tokio_command(cmd);
    command
        .args(args)
        // None of these three commands read from stdin; inheriting the
        // server's own would let a misbehaving binary block waiting for
        // input that never comes.
        .stdin(std::process::Stdio::null())
        // So the timeout below actually kills a hung child instead of
        // merely giving up waiting on it while it keeps running.
        .kill_on_drop(true);
    probe_command_with_exit_code(cmd, command).await
}

/// [`probe_command_with_exit_code`] without the exit code, for callers that
/// don't tell failures apart (`routes::lsp_install`).
pub(crate) async fn probe_command(label: &str, command: tokio::process::Command) -> ProbeResult {
    probe_command_with_exit_code(label, command).await.0
}

/// [`probe`]'s actual timeout/spawn/exit-code logic, over an already-built
/// [`tokio::process::Command`] rather than a bare `cmd`/`args` pair — Issue
/// #130 stage 2 review ("s1"/"b1"): `routes::lsp_install::probe_resolved_tool` needs
/// to probe `go`/`npm` through the EXACT [`serpiff_lsp::ToolCommand`] it
/// also spawns the real install with (on Windows, `npm`'s own `node.exe` +
/// `npm-cli.js` indirection, or its Issue #1667 fallback to `npm.cmd`'s own
/// full path — a bare `Command::new("npm")` doesn't work at
/// all there, see that module's own doc), which [`probe`]'s `cmd: &str`
/// signature can't express. `label` is used only for the log lines below
/// (`cmd` there was both the thing spawned and the thing logged; here
/// they're allowed to differ — `probe_resolved_tool` passes the resolved
/// [`serpiff_lsp::ToolCommand::program`]'s own display string).
///
/// Returns the [`ProbeResult`] plus the exit code when the probe exited
/// non-zero (`None` otherwise, including death by signal).
async fn probe_command_with_exit_code(
    label: &str,
    mut command: tokio::process::Command,
) -> (ProbeResult, Option<i32>) {
    match tokio::time::timeout(PROBE_TIMEOUT, command.output()).await {
        Ok(Ok(output)) if output.status.success() => (
            ProbeResult::Ok(String::from_utf8_lossy(&output.stdout).into_owned()),
            None,
        ),
        Ok(Ok(output)) => {
            tracing::warn!(
                cmd = label,
                status = %output.status,
                stderr = %String::from_utf8_lossy(&output.stderr),
                "setup probe exited non-zero"
            );
            (ProbeResult::Missing, output.status.code())
        }
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => (ProbeResult::Missing, None),
        Ok(Err(e)) => {
            tracing::warn!(cmd = label, error = %e, "setup probe failed to run");
            (ProbeResult::Missing, None)
        }
        Err(_) => {
            tracing::warn!(cmd = label, timeout = ?PROBE_TIMEOUT, "setup probe timed out");
            (ProbeResult::Missing, None)
        }
    }
}

/// The outcome of probing one LANGUAGE's server (as opposed to
/// [`ProbeResult`], which is `git`/`gh`'s own plain two-case shape) —
/// [`probe_language`]'s return type.
#[derive(Debug, Clone, PartialEq, Eq)]
enum LanguageProbe {
    /// The language server's own version command ran and exited 0; raw
    /// stdout, parsed per-language by [`assemble_language_status`].
    Ran(String),
    /// Not on `PATH` (nor, once tried, the install-target fallback
    /// directory) at all, or ran but failed some other way.
    Missing,
    /// C# only (docs/design.md §8 "C#" → "Setup とインストール"): the server
    /// ran but exited with a code saying the .NET runtime is absent
    /// ([`dotnet_runtime_missing`]). Reported as `missing` with
    /// `missing_reason: "dotnet_runtime"`.
    MissingDotnetRuntime,
    /// `serpiff_lsp::resolve_command_with_fallback_dir` found an npm shim
    /// (`tsc.cmd`) but no usable native executable next to it (Windows
    /// only, TypeScript only in practice — see that function's own doc) —
    /// strong evidence of a pre-7 TypeScript install (TS 7's own npm
    /// package always ships the native platform package this resolution
    /// looks for), so this is reported as [`LanguageSetupState::TooOld`]
    /// rather than [`LanguageSetupState::Missing`], even though the exact
    /// OLD version is never learned: `tsc.cmd` can't be spawned directly
    /// (the same reason `serpiff_lsp`'s own spawn path avoids it — see
    /// `crates/lsp/src/resolve.rs`'s module doc), and this probe
    /// deliberately doesn't reach for a `cmd /c` wrapper just to learn a
    /// number that isn't needed to answer "is TypeScript 7+ available".
    /// Never actually produced for Go (its `resolve_npm_shim` is always
    /// `false`, so this branch of `resolve_command_with_fallback_dir` never
    /// runs for it) — kept as one shared enum anyway, rather than a
    /// generic `Missing`/`Ran` plus a separate TypeScript-only third case,
    /// since [`assemble_language_status`] already has to match on
    /// `language` for how to PARSE a `Ran` payload; giving it one probe
    /// shape to match on instead of two is simpler than it would be to keep
    /// them apart.
    UnresolvedShim,
}

/// Probes `language`'s own server the same way ITS ACTUAL LSP spawn would
/// resolve `command`: [`serpiff_core::lsp::language_needs_install_target_dir`]/
/// [`serpiff_core::lsp::LspManager::install_target_dir`] first (Issue
/// #115/#130 stage 2 — only actually probing `go env`/`npm prefix -g` when
/// the ordinary `PATH` search alone wouldn't find `command`), then
/// `serpiff_lsp::resolve_command_with_fallback_dir` (the exact function
/// `LspManager::get`'s real spawn uses too — see that module's own doc for
/// why sharing both matters: a mismatch here would mean `GET /api/setup`
/// reports a language `ok` that a real hover/definition/calls request still
/// can't actually reach), and finally the resolved executable's own
/// `version`/`--version` under [`PROBE_TIMEOUT`].
async fn probe_language(
    lsp: &serpiff_core::lsp::LspManager,
    language: LspLanguage,
    command: &str,
) -> LanguageProbe {
    // Issue #246 review "b6"/re-review "c4": on macOS, `/usr/bin/
    // sourcekit-lsp` (and `/usr/bin/clangd`, Issue #334) is the xcrun shim, which pops up the "install the
    // command line developer tools" dialog when there are none — so when
    // `command` resolves to it, check for a developer directory first and
    // report `missing` without ever touching the shim. A real sourcekit-lsp
    // found elsewhere (swiftly, a swift.org toolchain) is probed as-is.
    if is_xcrun_shimmed_language(language)
        && cfg!(target_os = "macos")
        && serpiff_lsp::find_command(command).is_some_and(|path| is_xcrun_shim(&path))
        && matches!(probe("xcode-select", &["-p"]).await, ProbeResult::Missing)
    {
        return LanguageProbe::Missing;
    }
    match resolve_probe_command(lsp, language, command).await {
        Ok(resolved) => {
            let version_args: &[&str] = match language {
                LspLanguage::Go => &["version"],
                LspLanguage::TypeScript => &["--version"],
                LspLanguage::Rust => &["--version"],
                LspLanguage::Kotlin => &["--version"],
                // docs/design.md §8 "Swift" → "Setup とインストール":
                // sourcekit-lsp has no `--version` (exit 64); `--help`
                // exiting 0 is the whole check, no version to report.
                LspLanguage::Swift => &["--help"],
                // docs/design.md §8 "Java" → "Setup とインストール": jdtls has
                // no version flag; `--help` exiting 0 (its Python launcher
                // script runs) is the whole check.
                LspLanguage::Java => &["--help"],
                // docs/design.md §8 "C#" → "Setup とインストール": Roslyn has
                // no `--version` / `--help` (both exit 4 asking for `--stdio`
                // or `--pipe`); `--stdio` with stdin closed (`probe` never
                // gives a probe any) ends at once with exit code 0 — that is
                // the whole check. Exit 131 (no .NET) / 150 (no .NET 10
                // runtime) is also missing, but with a reason (below).
                LspLanguage::CSharp => &["--stdio"],
                // docs/design.md §8 "Python" → "Setup とインストール":
                // `ty --version` prints `ty 0.0.84 (8dd9a7f7f 2026-09-24)`.
                LspLanguage::Python => &["--version"],
                // docs/design.md §8 "C++" → "Setup とインストール": `clangd
                // --version` prints `Apple clangd version 21.0.0 (…)` /
                // `clangd version 23.1.0`.
                LspLanguage::Cpp => &["--version"],
                // docs/design.md §8 "Perl" → "Setup とインストール": `perl-lsp
                // --version` prints `perl-lsp 0.7.0` (stdout, exit 0).
                LspLanguage::Perl => &["--version"],
            };
            let (result, exit_code) =
                probe_with_exit_code(&resolved.to_string_lossy(), version_args).await;
            language_probe(language, result, exit_code)
        }
        Err(reason) => {
            tracing::warn!(command, reason = %reason, "setup probe: unresolved npm shim");
            LanguageProbe::UnresolvedShim
        }
    }
}

/// `Some(version)` when `language`'s server is `state: ok` by the same probe `GET /api/setup`
/// runs (the version is `None` when the output has none to read), `None` otherwise — for the
/// language server update check, which only looks at `ok` languages (docs/design.md §8
/// 「入っている言語サーバーの更新」).
pub(crate) async fn probe_ok_version(
    lsp: &serpiff_core::lsp::LspManager,
    language: LspLanguage,
    command: &str,
) -> Option<Option<String>> {
    let probe = probe_language(lsp, language, command).await;
    let status = assemble_language_status(language, probe, true, command);
    (status.state == LanguageSetupState::Ok).then_some(status.version)
}

/// Turns one probe run into a [`LanguageProbe`]: only C#'s exit code is
/// looked at ([`dotnet_runtime_missing`]); any other failure is `Missing`.
fn language_probe(
    language: LspLanguage,
    result: ProbeResult,
    exit_code: Option<i32>,
) -> LanguageProbe {
    match result {
        ProbeResult::Ok(stdout) => LanguageProbe::Ran(stdout),
        ProbeResult::Missing
            if language == LspLanguage::CSharp && dotnet_runtime_missing(exit_code) =>
        {
            LanguageProbe::MissingDotnetRuntime
        }
        ProbeResult::Missing => LanguageProbe::Missing,
    }
}

/// Whether a C# probe's exit code means the .NET runtime is absent
/// (docs/design.md §8 "C#" → "Setup とインストール"): 131 when there is no
/// .NET at all, 150 when there is one but no .NET 10 runtime. Judged by the
/// code, never the output text; the Unix exit-code values only (macOS is the
/// only target).
fn dotnet_runtime_missing(exit_code: Option<i32>) -> bool {
    matches!(exit_code, Some(131 | 150))
}

/// The languages whose server is a macOS developer tool in `/usr/bin` -- an
/// xcrun shim that offers to install the Command Line Tools when there are
/// none: sourcekit-lsp (Swift) and clangd (C++).
fn is_xcrun_shimmed_language(language: LspLanguage) -> bool {
    matches!(language, LspLanguage::Swift | LspLanguage::Cpp)
}

/// Whether `path` is one of macOS's xcrun shims — every developer tool in
/// `/usr/bin` (`/usr/bin/sourcekit-lsp`, `/usr/bin/swift`, ...) is one,
/// forwarding to the selected Xcode/Command Line Tools (Issue #246
/// re-review "c4").
fn is_xcrun_shim(path: &std::path::Path) -> bool {
    path.parent() == Some(std::path::Path::new("/usr/bin"))
}

/// Whether `source` can actually produce a GitHub token right now — the
/// same rule [`serpiff_core::github::token`] applies when a route needs
/// one for real, reused here (under [`PROBE_TIMEOUT`], since `Gh` spawns
/// `gh auth token`) rather than re-implemented: [`TokenSource::Env`] is
/// `true` iff `GITHUB_TOKEN` is set and non-empty (no subprocess at all —
/// this resolves immediately); [`TokenSource::Gh`] is `true` iff `gh auth
/// token` exits 0 with non-empty stdout. Called unconditionally,
/// concurrently with the three version probes (see [`get_setup`]) —
/// **not** gated on `gh --version` having already succeeded: [`assemble`]
/// is what decides whether this result is even meaningful for a given
/// `TokenSource`/`gh` outcome, so there's no need to sequence this behind
/// anything else first.
async fn gh_logged_in(source: TokenSource) -> bool {
    match tokio::time::timeout(PROBE_TIMEOUT, serpiff_core::github::token(source)).await {
        Ok(Ok(token)) => !token.is_empty(),
        Ok(Err(e)) => {
            // The ordinary "not logged in yet" case (or `GITHUB_TOKEN`
            // simply unset) — not a warning, just worth a breadcrumb.
            tracing::debug!(error = %e, "gh token check failed");
            false
        }
        Err(_) => {
            tracing::warn!("gh auth token check timed out");
            false
        }
    }
}

/// Turns `git --version`'s stdout into just the version token: the first
/// whitespace-separated word after `"git version "`, e.g. `"git version
/// 2.55.0.windows.5\n"` → `Some("2.55.0.windows.5")`, or `"git version
/// 2.39.5 (Apple Git-154)\n"` → `Some("2.39.5")` (Apple's Xcode-bundled git
/// appends a build note after the version proper, which this drops).
/// Deliberately keeps a Windows build's trailing `.windows.N` suffix rather
/// than stripping it (it's not a separate word) — this is shown to the user
/// as-is, and stripping it would make a Windows `git --version` look like it
/// was successfully parsed into a plain semver when it wasn't. Returns
/// `None` for anything that doesn't start with the expected `"git version
/// "` prefix.
fn parse_git_version(stdout: &str) -> Option<String> {
    stdout
        .lines()
        .next()?
        .trim()
        .strip_prefix("git version ")
        .and_then(|s| s.split_whitespace().next())
        .map(|s| s.to_string())
}

/// Turns `gh --version`'s stdout into just the version token, e.g. `"gh
/// version 2.101.0 (2026-09-15)\n..."` → `Some("2.101.0")`. Only looks at
/// the first line (the second line `gh --version` prints is that release's
/// GitHub URL, e.g. `https://github.com/cli/cli/releases/tag/v2.101.0` —
/// not an update notice) and requires it to start with the literal `"gh
/// version"` — anything else (garbage, an unrelated `gh`-named binary) is
/// `None` rather than guessing.
fn parse_gh_version(stdout: &str) -> Option<String> {
    let mut words = stdout.lines().next()?.split_whitespace();
    if words.next()? != "gh" || words.next()? != "version" {
        return None;
    }
    words.next().map(|s| s.to_string())
}

/// Turns `gopls version`'s stdout into just the version token, e.g.
/// `"golang.org/x/tools/gopls v0.23.0\n"` → `Some("v0.23.0")`. Only looks at
/// the first line's second whitespace-separated field, and requires it to
/// start with `v` (gopls' own version scheme) — anything else is `None`
/// (per this route's contract: gopls is still `ok` with no recognisable
/// version, just `version: null`, since `gopls version`'s exit code alone
/// already proves the binary works).
fn parse_gopls_version(stdout: &str) -> Option<String> {
    let mut words = stdout.lines().next()?.split_whitespace();
    words.next()?;
    let version = words.next()?;
    version.starts_with('v').then(|| version.to_string())
}

/// Turns `tsc --version`'s stdout into `(version, major)`, e.g. `"Version
/// 7.0.2\n"` → `Some(("7.0.2".to_string(), 7))`. TypeScript's compiler CLI
/// has printed this exact `"Version X.Y.Z"` shape (capital `V`) for many
/// major versions — this parses a pre-7 `tsc`'s own `--version` output just
/// as well as TS 7's, which is what lets [`assemble`] tell `too_old` (a
/// real, parsed major below 7) apart from "ran but the output didn't look
/// like a version at all" (kept `ok` with `version: None`, same convention
/// as [`parse_gopls_version`] — the exit code alone already proves the
/// binary works). Requires the first line to start with the literal
/// `"Version "` and the token after it to start with an ASCII digit
/// (`major`'s own leading run of digits, stopping at the first non-digit —
/// `"7.0.2"` → `7`, same as any leading dotted number); anything else is
/// `None`.
fn parse_tsc_version(stdout: &str) -> Option<(String, u32)> {
    let version = stdout.lines().next()?.trim().strip_prefix("Version ")?;
    let digits: String = version.chars().take_while(|c| c.is_ascii_digit()).collect();
    let major: u32 = digits.parse().ok()?;
    Some((version.to_string(), major))
}

/// Turns `rust-analyzer --version`'s stdout into just the version token,
/// e.g. `"rust-analyzer 1.98.1 (48a229ce 2026-09-01)\n"` → `Some("1.98.1")`
/// (docs/design.md §18, Issue #164). Only looks at the first line's second
/// whitespace-separated field and requires the first to be the literal
/// `"rust-analyzer"` — anything else is `None`, same convention as
/// [`parse_gopls_version`]: the exit code alone already proves the binary
/// works, so an unparseable version is still `ok`, just with
/// `version: null`.
fn parse_rust_analyzer_version(stdout: &str) -> Option<String> {
    let mut words = stdout.lines().next()?.split_whitespace();
    if words.next()? != "rust-analyzer" {
        return None;
    }
    words.next().map(|s| s.to_string())
}

/// Turns `kotlin-lsp --version`'s stdout into just the version token, e.g.
/// `"263.4702.0-EAP\n"` → `Some("263.4702.0-EAP")` (docs/design.md §18,
/// Issue #245) — unlike `gopls`/`rust-analyzer`'s own `--version` output,
/// kotlin-lsp's is bare (no leading tool name to skip past), so this is
/// just the first non-empty line, trimmed. `stderr`'s own `kotlin-lsp.sh is
/// deprecated` warning (docs/design.md §8's own measurement) never reaches
/// here — [`probe`]/[`probe_command`] only ever look at stdout.
fn parse_kotlin_lsp_version(stdout: &str) -> Option<String> {
    let line = stdout.lines().next()?.trim();
    (!line.is_empty()).then(|| line.to_string())
}

/// `ty --version`'s output (`ty 0.0.84 (8dd9a7f7f 2026-09-24)`, Issue #333)
/// → the second word (`0.0.84`). `None` when the output has no second word.
fn parse_ty_version(stdout: &str) -> Option<String> {
    let version = stdout.lines().next()?.split_whitespace().nth(1)?;
    Some(version.to_string())
}

/// `perl-lsp --version`'s output (`perl-lsp 0.7.0`, Issue #423, measured) → the
/// second word of the first line (`0.7.0`), provided the first is `perl-lsp`.
/// `None` otherwise.
fn parse_perl_lsp_version(stdout: &str) -> Option<String> {
    let mut words = stdout.lines().next()?.split_whitespace();
    if words.next()? != "perl-lsp" {
        return None;
    }
    words.next().map(|s| s.to_string())
}

/// Turns `clangd --version`'s stdout into just the version token (docs/design.md
/// §8 "C++" → "Setup とインストール", Issue #334): the word after `version` on the
/// first line — `"Apple clangd version 21.0.0 (clang-2100.3.34.2)\n..."` →
/// `Some("21.0.0")`, `"clangd version 23.1.0\n..."` → `Some("23.1.0")`. `None`
/// for anything else (still `ok`: the exit code alone proves the binary works).
fn parse_clangd_version(stdout: &str) -> Option<String> {
    let mut words = stdout.lines().next()?.split_whitespace();
    words.find(|word| *word == "version")?;
    words.next().map(|s| s.to_string())
}

/// Turns each tool's raw [`ProbeResult`]/[`TypescriptProbe`] (plus
/// `gh_auth_ok`, each language's own `enabled`/`command`, and
/// `token_source` — none of which a probe result alone carries) into the
/// full [`SetupResponse`]. Pure (no I/O), so every state/`ready` rule this
/// route promises is unit-tested directly against hand-built
/// [`ProbeResult`]/[`TypescriptProbe`] values rather than by actually
/// spawning `git`/`gh`/`gopls`/`tsc`.
///
/// `gh`'s own status is the one place `token_source` changes the *shape* of
/// the logic, not just an echoed field: with [`TokenSource::Gh`], `gh`'s
/// `ProbeResult` (whether the binary itself is even on `PATH`) gates
/// everything, same as `git`; with [`TokenSource::Env`], the `gh` binary is
/// irrelevant to `state` at all — a GitHub-backed session only ever needs
/// `GITHUB_TOKEN` in that mode, so `state` comes from `gh_auth_ok` alone
/// (never `Missing`), while `version` is still reported from the `gh`
/// probe whenever it happened to succeed, purely as a bonus "for what it's
/// worth" data point.
#[allow(clippy::too_many_arguments)]
fn assemble(
    git: ProbeResult,
    gh: ProbeResult,
    gh_auth_ok: bool,
    go_probe: LanguageProbe,
    go_enabled: bool,
    gopls_command: &str,
    ts_probe: LanguageProbe,
    ts_enabled: bool,
    ts_command: &str,
    rust_probe: LanguageProbe,
    rust_enabled: bool,
    rust_command: &str,
    kotlin_probe: LanguageProbe,
    kotlin_enabled: bool,
    kotlin_command: &str,
    swift_probe: LanguageProbe,
    swift_enabled: bool,
    swift_command: &str,
    java_probe: LanguageProbe,
    java_enabled: bool,
    java_command: &str,
    csharp_probe: LanguageProbe,
    csharp_enabled: bool,
    csharp_command: &str,
    python_probe: LanguageProbe,
    python_enabled: bool,
    python_command: &str,
    cpp_probe: LanguageProbe,
    cpp_enabled: bool,
    cpp_command: &str,
    perl_probe: LanguageProbe,
    perl_enabled: bool,
    perl_command: &str,
    token_source: TokenSource,
    lsp_enabled: bool,
) -> SetupResponse {
    let git_status = match git {
        ProbeResult::Ok(stdout) => GitStatus {
            state: GitState::Ok,
            version: parse_git_version(&stdout),
        },
        ProbeResult::Missing => GitStatus {
            state: GitState::Missing,
            version: None,
        },
    };

    let gh_version = match &gh {
        ProbeResult::Ok(stdout) => parse_gh_version(stdout),
        ProbeResult::Missing => None,
    };
    let gh_status = match token_source {
        // The `gh` binary isn't required at all here — see this function's
        // own doc — so `gh`'s `ProbeResult` never gates `state`, only
        // `version` (best-effort, whether or not `gh` happens to be
        // installed too).
        TokenSource::Env => GhStatus {
            state: if gh_auth_ok {
                GhState::Ok
            } else {
                GhState::NotLoggedIn
            },
            version: gh_version,
            token_source,
        },
        TokenSource::Gh => match gh {
            ProbeResult::Ok(_) => GhStatus {
                state: if gh_auth_ok {
                    GhState::Ok
                } else {
                    GhState::NotLoggedIn
                },
                version: gh_version,
                token_source,
            },
            ProbeResult::Missing => GhStatus {
                state: GhState::Missing,
                version: None,
                token_source,
            },
        },
    };

    // One entry per language, built through the shared
    // `assemble_language_status` (Issue #130 stage 1) rather than the two
    // near-identical branches this used to be — the array below covers
    // `LspLanguage::ALL` in order; it isn't a literal `for language in
    // LspLanguage::ALL` loop because each language's probe/enabled/command
    // arrive as separate values (from `tokio::join!`/this function's own
    // parameters, not a map keyed by language), so they're paired up here
    // first.
    let mut languages = HashMap::with_capacity(LspLanguage::ALL.len());
    for (language, probe, enabled, command) in [
        (LspLanguage::Go, go_probe, go_enabled, gopls_command),
        (LspLanguage::TypeScript, ts_probe, ts_enabled, ts_command),
        (LspLanguage::Rust, rust_probe, rust_enabled, rust_command),
        (
            LspLanguage::Kotlin,
            kotlin_probe,
            kotlin_enabled,
            kotlin_command,
        ),
        (
            LspLanguage::Swift,
            swift_probe,
            swift_enabled,
            swift_command,
        ),
        (LspLanguage::Java, java_probe, java_enabled, java_command),
        (
            LspLanguage::CSharp,
            csharp_probe,
            csharp_enabled,
            csharp_command,
        ),
        (
            LspLanguage::Python,
            python_probe,
            python_enabled,
            python_command,
        ),
        (LspLanguage::Cpp, cpp_probe, cpp_enabled, cpp_command),
        (LspLanguage::Perl, perl_probe, perl_enabled, perl_command),
    ] {
        languages.insert(
            language.id(),
            assemble_language_status(language, probe, enabled, command),
        );
    }

    SetupResponse {
        ready: git_status.state == GitState::Ok && gh_status.state == GhState::Ok,
        git: git_status,
        gh: gh_status,
        languages,
        lsp_enabled,
    }
}

/// Builds one [`LanguageSetupStatus`] — [`assemble`]'s per-language helper
/// (Issue #130 stage 1). `name`/`server`/`install_command` come straight
/// from the language table (`core::lsp::LspLanguage`); `enabled` short-
/// circuits to [`LanguageSetupState::Disabled`] before `probe` is even
/// looked at, same contract [`assemble`]'s old separate `gopls`/`typescript`
/// branches already had (a real probe result never actually arrives
/// disabled — [`get_setup`] never spawns anything for a disabled language —
/// but this function doesn't depend on that, same as the tests below
/// exercise directly).
fn assemble_language_status(
    language: LspLanguage,
    probe: LanguageProbe,
    enabled: bool,
    command: &str,
) -> LanguageSetupStatus {
    let status = |state: LanguageSetupState, version: Option<String>| LanguageSetupStatus {
        state,
        version,
        missing_reason: None,
        expired: false,
        command: command.to_string(),
        name: language.display_name(),
        server: language.server_name(),
        install_command: language.install_command(),
        install_supported: language.install_tool().is_some(),
    };
    if !enabled {
        return status(LanguageSetupState::Disabled, None);
    }
    match probe {
        LanguageProbe::Missing => status(LanguageSetupState::Missing, None),
        LanguageProbe::MissingDotnetRuntime => LanguageSetupStatus {
            missing_reason: Some(MissingReason::DotnetRuntime),
            ..status(LanguageSetupState::Missing, None)
        },
        // Windows only, TypeScript only in practice (see
        // `TypescriptProbe::UnresolvedShim`'s own doc) — a shim was found
        // but no usable native TS7 executable next to it, strong evidence
        // of a pre-7 install, so this counts as `too_old` even without a
        // parsed version number.
        LanguageProbe::UnresolvedShim => status(LanguageSetupState::TooOld, None),
        LanguageProbe::Ran(stdout) => match language {
            LspLanguage::Go => status(LanguageSetupState::Ok, parse_gopls_version(&stdout)),
            LspLanguage::TypeScript => match parse_tsc_version(&stdout) {
                // A real, parsed major below 7 — Issue #40 stage 3: TS 7+
                // is required for `tsc --lsp --stdio`.
                Some((version, major)) if major < 7 => {
                    status(LanguageSetupState::TooOld, Some(version))
                }
                Some((version, _major)) => status(LanguageSetupState::Ok, Some(version)),
                // Ran, exit 0, but the output didn't parse — still `ok` with
                // no version, same convention as gopls (the exit code alone
                // already proves the binary works).
                None => status(LanguageSetupState::Ok, None),
            },
            // Ran, exit 0, but unparseable is still `ok` with `version:
            // null` (Issue #164, docs/design.md §18) — same convention as
            // gopls: the exit code alone already proves the binary works.
            LspLanguage::Rust => {
                status(LanguageSetupState::Ok, parse_rust_analyzer_version(&stdout))
            }
            // Same convention again (Issue #245): JDK is never checked here
            // — kotlin-lsp bundles its own JBR, and a project whose Gradle
            // build actually needs a JDK just fails import, leaving Kotlin
            // `ready` but working only within `didOpen`ed files (docs/design.md
            // §8 "Kotlin" → "Setup とインストール").
            LspLanguage::Kotlin => {
                status(LanguageSetupState::Ok, parse_kotlin_lsp_version(&stdout))
            }
            // `--help` exited 0: that's all there is to check (Issue #246).
            LspLanguage::Swift => status(LanguageSetupState::Ok, None),
            // Likewise for jdtls (Issue #269); the JDK is not checked.
            LspLanguage::Java => status(LanguageSetupState::Ok, None),
            // Likewise for Roslyn (Issue #335); the .NET SDK is not checked.
            LspLanguage::CSharp => status(LanguageSetupState::Ok, None),
            LspLanguage::Python => status(LanguageSetupState::Ok, parse_ty_version(&stdout)),
            // Issue #334: the version is the word after `version`.
            LspLanguage::Cpp => status(LanguageSetupState::Ok, parse_clangd_version(&stdout)),
            // Issue #423: `perl-lsp 0.7.0` — the second word.
            LspLanguage::Perl => status(LanguageSetupState::Ok, parse_perl_lsp_version(&stdout)),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // -- version parsers -----------------------------------------------

    #[test]
    fn parse_git_version_takes_the_token_after_git_version() {
        assert_eq!(
            parse_git_version("git version 2.55.0.windows.5\n"),
            Some("2.55.0.windows.5".to_string())
        );
    }

    #[test]
    fn parse_git_version_plain_semver() {
        assert_eq!(
            parse_git_version("git version 2.43.0\n"),
            Some("2.43.0".to_string())
        );
    }

    #[test]
    fn parse_git_version_drops_a_trailing_platform_note() {
        // Apple's Xcode-bundled git appends a build note after the version
        // proper, separated by a space — only the first word is the
        // version.
        assert_eq!(
            parse_git_version("git version 2.39.5 (Apple Git-154)\n"),
            Some("2.39.5".to_string())
        );
    }

    #[test]
    fn parse_git_version_none_for_garbage() {
        assert_eq!(parse_git_version("not git at all\n"), None);
        assert_eq!(parse_git_version(""), None);
    }

    #[test]
    fn parse_gh_version_takes_the_third_word_of_the_first_line() {
        assert_eq!(
            parse_gh_version("gh version 2.101.0 (2026-09-15)\nhttps://...\n"),
            Some("2.101.0".to_string())
        );
    }

    #[test]
    fn parse_gh_version_none_for_garbage() {
        assert_eq!(parse_gh_version("not gh at all\n"), None);
        assert_eq!(parse_gh_version(""), None);
    }

    #[test]
    fn parse_gopls_version_takes_the_second_word_of_the_first_line() {
        assert_eq!(
            parse_gopls_version("golang.org/x/tools/gopls v0.23.0\n"),
            Some("v0.23.0".to_string())
        );
    }

    #[test]
    fn parse_gopls_version_none_when_second_word_has_no_v_prefix() {
        assert_eq!(
            parse_gopls_version("golang.org/x/tools/gopls (devel)\n"),
            None
        );
    }

    #[test]
    fn parse_gopls_version_none_for_garbage() {
        assert_eq!(parse_gopls_version("gopls\n"), None);
        assert_eq!(parse_gopls_version(""), None);
    }

    // -- assemble: ready truth table -------------------------------------

    fn ok(stdout: &str) -> ProbeResult {
        ProbeResult::Ok(stdout.to_string())
    }

    /// `LanguageProbe` twin of [`ok`], for a language's own probe slot.
    fn lang_ran(stdout: &str) -> LanguageProbe {
        LanguageProbe::Ran(stdout.to_string())
    }

    /// The `typescript`-related trailing arguments every `git`/`gh`-focused
    /// test below passes unchanged: enabled, missing (nothing installed),
    /// default command — none of these tests care about TypeScript's own
    /// row, only `ready`/`git`/`gh`. See the `-- assemble: typescript --`
    /// section further down for the tests that DO.
    const TS_UNUSED: (LanguageProbe, bool, &str) = (LanguageProbe::Missing, true, "tsc");

    /// Same as [`TS_UNUSED`], for Kotlin — every existing test below
    /// predates Issue #245 and doesn't care about Kotlin's own row.
    const KOTLIN_UNUSED: (LanguageProbe, bool, &str) = (LanguageProbe::Missing, true, "kotlin-lsp");

    /// Same again for C# (Issue #335).
    const CSHARP_UNUSED: (LanguageProbe, bool, &str) =
        (LanguageProbe::Missing, true, "roslyn-language-server");

    /// Same again for Python (Issue #333).
    const PYTHON_UNUSED: (LanguageProbe, bool, &str) = (LanguageProbe::Missing, true, "ty");
    /// Same again for C++ (Issue #334).
    const CPP_UNUSED: (LanguageProbe, bool, &str) = (LanguageProbe::Missing, true, "clangd");
    /// Same again for Perl (Issue #423).
    const PERL_UNUSED: (LanguageProbe, bool, &str) = (LanguageProbe::Missing, true, "perl-lsp");

    #[test]
    fn ready_true_when_git_and_gh_are_ok_regardless_of_gopls() {
        let response = assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        assert!(response.ready);
        assert_eq!(response.languages["go"].state, LanguageSetupState::Missing);
    }

    #[test]
    fn ready_false_when_git_is_missing() {
        let response = assemble(
            ProbeResult::Missing,
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
            lang_ran("golang.org/x/tools/gopls v0.23.0\n"),
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        assert!(!response.ready);
    }

    #[test]
    fn ready_false_when_gh_is_not_logged_in() {
        let response = assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            false,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        assert!(!response.ready);
        assert_eq!(response.gh.state, GhState::NotLoggedIn);
        // Even not-logged-in still reports the version `gh --version` gave.
        assert_eq!(response.gh.version, Some("2.101.0".to_string()));
    }

    #[test]
    fn ready_false_when_gh_is_missing() {
        let response = assemble(
            ok("git version 2.55.0\n"),
            ProbeResult::Missing,
            false,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        assert!(!response.ready);
        assert_eq!(response.gh.state, GhState::Missing);
        assert_eq!(response.gh.version, None);
    }

    #[test]
    fn gopls_disabled_short_circuits_regardless_of_probe_result() {
        // Even a successful-looking probe result must be ignored once
        // `go_enabled` is false — `get_setup` never actually produces one
        // in that case (it doesn't spawn anything), but `assemble` itself
        // must not depend on that.
        let response = assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
            lang_ran("golang.org/x/tools/gopls v0.23.0\n"),
            false,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let go = &response.languages["go"];
        assert_eq!(go.state, LanguageSetupState::Disabled);
        assert_eq!(go.version, None);
        assert_eq!(go.command, "gopls");
        assert_eq!(go.name, "Go");
        assert_eq!(go.server, "gopls");
        assert_eq!(
            go.install_command,
            "go install golang.org/x/tools/gopls@latest"
        );
        assert!(go.install_supported);
    }

    #[test]
    fn gopls_ok_with_no_parseable_version_is_still_ok() {
        let response = assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
            lang_ran("gopls (devel)\n"),
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        assert_eq!(response.languages["go"].state, LanguageSetupState::Ok);
        assert_eq!(response.languages["go"].version, None);
    }

    #[test]
    fn gh_missing_ignores_gh_auth_ok_with_token_source_gh() {
        // With `TokenSource::Gh`, the `gh` binary is required — a stray
        // `gh_auth_ok: true` must not upgrade a missing `gh` to
        // `not_logged_in` or `ok`.
        let response = assemble(
            ok("git version 2.55.0\n"),
            ProbeResult::Missing,
            true,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        assert_eq!(response.gh.state, GhState::Missing);
    }

    // -- assemble: TokenSource::Env — the `gh` binary is never required ---

    #[test]
    fn env_token_source_is_ok_without_gh_installed_when_github_token_is_set() {
        let response = assemble(
            ok("git version 2.55.0\n"),
            ProbeResult::Missing,
            true, // GITHUB_TOKEN set and non-empty
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Env,
            true,
        );
        assert_eq!(response.gh.state, GhState::Ok);
        assert_eq!(response.gh.version, None);
        assert!(response.ready);
    }

    #[test]
    fn env_token_source_is_not_logged_in_when_github_token_unset_even_with_gh_installed() {
        // `gh --version` succeeding is irrelevant under `TokenSource::Env`
        // — only `GITHUB_TOKEN` decides `state` — but the version it
        // reported is still surfaced, purely as a bonus data point.
        let response = assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            false, // GITHUB_TOKEN unset
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Env,
            true,
        );
        assert_eq!(response.gh.state, GhState::NotLoggedIn);
        assert_eq!(response.gh.version, Some("2.101.0".to_string()));
        assert!(!response.ready);
    }

    #[test]
    fn env_token_source_is_not_logged_in_when_github_token_unset_and_gh_not_installed() {
        let response = assemble(
            ok("git version 2.55.0\n"),
            ProbeResult::Missing,
            false,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Env,
            true,
        );
        assert_eq!(response.gh.state, GhState::NotLoggedIn);
        assert_eq!(response.gh.version, None);
    }

    #[test]
    fn token_source_is_echoed_on_the_gh_status() {
        let response = assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            false,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Env,
            true,
        );
        assert_eq!(response.gh.token_source, TokenSource::Env);
    }

    #[test]
    fn gopls_command_is_echoed_when_missing_too() {
        let response = assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
            LanguageProbe::Missing,
            true,
            "/opt/go/bin/gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        assert_eq!(response.languages["go"].state, LanguageSetupState::Missing);
        assert_eq!(response.languages["go"].command, "/opt/go/bin/gopls");
    }

    #[test]
    fn only_a_usr_bin_tool_counts_as_an_xcrun_shim() {
        assert!(is_xcrun_shim(std::path::Path::new(
            "/usr/bin/sourcekit-lsp"
        )));
        assert!(!is_xcrun_shim(std::path::Path::new(
            "/Users/me/.swiftly/bin/sourcekit-lsp"
        )));
        assert!(!is_xcrun_shim(std::path::Path::new(
            "/Library/Developer/CommandLineTools/usr/bin/sourcekit-lsp"
        )));
    }

    // -- assemble: swift (Issue #246) ------------------------------------

    fn assemble_with_swift(swift_probe: LanguageProbe, swift_enabled: bool) -> SetupResponse {
        assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
            LanguageProbe::Missing,
            true,
            "gopls",
            LanguageProbe::Missing,
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            swift_probe,
            swift_enabled,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        )
    }

    #[test]
    fn swift_ok_on_a_zero_exit_help_with_no_version() {
        // `sourcekit-lsp --help` exiting 0 is the whole check — its output
        // carries no version.
        let response = assemble_with_swift(
            lang_ran(
                "OVERVIEW: Language Server Protocol implementation for Swift and C-based languages\n",
            ),
            true,
        );
        let swift = &response.languages["swift"];
        assert_eq!(swift.state, LanguageSetupState::Ok);
        assert_eq!(swift.version, None);
        assert_eq!(swift.name, "Swift");
        assert_eq!(swift.server, "sourcekit-lsp");
        assert_eq!(swift.command, "sourcekit-lsp");
        // No Install… for Swift: guidance only.
        assert!(!swift.install_supported);
        if cfg!(target_os = "macos") {
            assert_eq!(swift.install_command, "xcode-select --install");
        } else {
            assert_eq!(swift.install_command, "https://www.swift.org/install/");
        }
        assert!(response.ready);
    }

    #[test]
    fn swift_missing_when_the_probe_fails() {
        let response = assemble_with_swift(LanguageProbe::Missing, true);
        assert_eq!(
            response.languages["swift"].state,
            LanguageSetupState::Missing
        );
    }

    #[test]
    fn swift_disabled_short_circuits() {
        let response = assemble_with_swift(lang_ran("OVERVIEW\n"), false);
        assert_eq!(
            response.languages["swift"].state,
            LanguageSetupState::Disabled
        );
    }

    // -- assemble: java (Issue #269) -------------------------------------

    fn assemble_with_java(java_probe: LanguageProbe, java_enabled: bool) -> SetupResponse {
        assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
            LanguageProbe::Missing,
            true,
            "gopls",
            LanguageProbe::Missing,
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            java_probe,
            java_enabled,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        )
    }

    #[test]
    fn java_ok_on_a_zero_exit_help_with_no_version() {
        let response = assemble_with_java(lang_ran("usage: jdtls [-h] …\n"), true);
        let java = &response.languages["java"];
        assert_eq!(java.state, LanguageSetupState::Ok);
        assert_eq!(java.version, None);
        assert_eq!(java.name, "Java");
        assert_eq!(java.server, "jdtls");
        assert_eq!(java.command, "jdtls");
        // No Install… for Java: guidance only.
        assert!(!java.install_supported);
        if cfg!(target_os = "macos") {
            assert_eq!(java.install_command, "brew install jdtls");
        } else {
            assert_eq!(
                java.install_command,
                "https://download.eclipse.org/jdtls/milestones/"
            );
        }
        assert!(response.ready);
    }

    #[test]
    fn java_missing_when_the_probe_fails() {
        let response = assemble_with_java(LanguageProbe::Missing, true);
        assert_eq!(
            response.languages["java"].state,
            LanguageSetupState::Missing
        );
    }

    #[test]
    fn java_disabled_short_circuits() {
        let response = assemble_with_java(lang_ran("usage: jdtls\n"), false);
        assert_eq!(
            response.languages["java"].state,
            LanguageSetupState::Disabled
        );
    }

    // -- assemble: python (Issue #333) -----------------------------------

    fn assemble_with_python(python_probe: LanguageProbe, python_enabled: bool) -> SetupResponse {
        assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
            LanguageProbe::Missing,
            true,
            "gopls",
            LanguageProbe::Missing,
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            python_probe,
            python_enabled,
            "ty",
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        )
    }

    #[test]
    fn python_ok_with_the_second_word_of_ty_version() {
        let response = assemble_with_python(lang_ran("ty 0.0.84 (8dd9a7f7f 2026-09-24)\n"), true);
        let python = &response.languages["python"];
        assert_eq!(python.state, LanguageSetupState::Ok);
        assert_eq!(python.version.as_deref(), Some("0.0.84"));
        assert_eq!(python.name, "Python");
        assert_eq!(python.server, "ty");
        assert_eq!(python.command, "ty");
        assert!(python.install_supported);
        assert_eq!(python.install_command, "uv tool install ty@latest");
        assert!(response.ready);
    }

    #[test]
    fn python_ok_with_no_version_when_the_output_is_unparseable() {
        let response = assemble_with_python(lang_ran(""), true);
        let python = &response.languages["python"];
        assert_eq!(python.state, LanguageSetupState::Ok);
        assert_eq!(python.version, None);
    }

    #[test]
    fn python_missing_when_the_probe_fails() {
        let response = assemble_with_python(LanguageProbe::Missing, true);
        assert_eq!(
            response.languages["python"].state,
            LanguageSetupState::Missing
        );
    }

    #[test]
    fn python_disabled_short_circuits() {
        let response = assemble_with_python(lang_ran("ty 0.0.84 (x y)\n"), false);
        assert_eq!(
            response.languages["python"].state,
            LanguageSetupState::Disabled
        );
    }

    #[test]
    fn parse_ty_version_takes_the_second_word() {
        assert_eq!(
            parse_ty_version("ty 0.0.84 (8dd9a7f7f 2026-09-24)\n"),
            Some("0.0.84".to_string())
        );
        assert_eq!(parse_ty_version("ty\n"), None);
        assert_eq!(parse_ty_version(""), None);
    }

    // -- assemble: csharp (Issue #335) -----------------------------------

    fn assemble_with_csharp(csharp_probe: LanguageProbe, csharp_enabled: bool) -> SetupResponse {
        assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
            LanguageProbe::Missing,
            true,
            "gopls",
            LanguageProbe::Missing,
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            csharp_probe,
            csharp_enabled,
            "roslyn-language-server",
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        )
    }

    #[test]
    fn csharp_ok_on_a_zero_exit_with_no_version() {
        let response = assemble_with_csharp(lang_ran(""), true);
        let csharp = &response.languages["csharp"];
        assert_eq!(csharp.state, LanguageSetupState::Ok);
        assert_eq!(csharp.version, None);
        assert_eq!(csharp.name, "C#");
        assert_eq!(csharp.server, "Roslyn");
        assert_eq!(csharp.command, "roslyn-language-server");
        assert!(csharp.install_supported);
        assert_eq!(
            csharp.install_command,
            "dotnet tool install --global roslyn-language-server --prerelease"
        );
        assert!(response.ready);
    }

    #[test]
    fn csharp_missing_when_the_probe_fails() {
        let response = assemble_with_csharp(LanguageProbe::Missing, true);
        assert_eq!(
            response.languages["csharp"].state,
            LanguageSetupState::Missing
        );
    }

    #[test]
    fn csharp_disabled_short_circuits() {
        let response = assemble_with_csharp(lang_ran(""), false);
        assert_eq!(
            response.languages["csharp"].state,
            LanguageSetupState::Disabled
        );
    }

    // -- assemble: perl (Issue #423) -------------------------------------

    fn assemble_with_perl(perl_probe: LanguageProbe, perl_enabled: bool) -> SetupResponse {
        assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
            LanguageProbe::Missing,
            true,
            "gopls",
            LanguageProbe::Missing,
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            perl_probe,
            perl_enabled,
            "perl-lsp",
            TokenSource::Gh,
            true,
        )
    }

    #[test]
    fn parse_perl_lsp_version_takes_the_second_word() {
        assert_eq!(
            parse_perl_lsp_version("perl-lsp 0.7.0\n").as_deref(),
            Some("0.7.0")
        );
        assert_eq!(parse_perl_lsp_version("other 0.7.0\n"), None);
        assert_eq!(parse_perl_lsp_version("perl-lsp\n"), None);
        assert_eq!(parse_perl_lsp_version(""), None);
    }

    #[test]
    fn perl_ok_with_the_parsed_version_and_a_cargo_install() {
        let response = assemble_with_perl(lang_ran("perl-lsp 0.7.0\n"), true);
        let perl = &response.languages["perl"];
        assert_eq!(perl.state, LanguageSetupState::Ok);
        assert_eq!(perl.version.as_deref(), Some("0.7.0"));
        assert_eq!(perl.name, "Perl");
        assert_eq!(perl.server, "perl-lsp");
        assert_eq!(perl.command, "perl-lsp");
        assert!(perl.install_supported);
        assert_eq!(perl.install_command, "cargo install --locked perl-lsp");
    }

    #[test]
    fn perl_ok_without_a_recognisable_version() {
        let response = assemble_with_perl(lang_ran(""), true);
        assert_eq!(response.languages["perl"].state, LanguageSetupState::Ok);
        assert_eq!(response.languages["perl"].version, None);
    }

    #[test]
    fn perl_missing_when_the_probe_fails() {
        let response = assemble_with_perl(LanguageProbe::Missing, true);
        assert_eq!(
            response.languages["perl"].state,
            LanguageSetupState::Missing
        );
    }

    #[test]
    fn perl_disabled_short_circuits() {
        let response = assemble_with_perl(lang_ran("perl-lsp 0.7.0\n"), false);
        assert_eq!(
            response.languages["perl"].state,
            LanguageSetupState::Disabled
        );
    }

    // -- assemble: cpp (Issue #334) --------------------------------------

    fn assemble_with_cpp(cpp_probe: LanguageProbe, cpp_enabled: bool) -> SetupResponse {
        assemble(
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
            LanguageProbe::Missing,
            true,
            "gopls",
            LanguageProbe::Missing,
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            cpp_probe,
            cpp_enabled,
            "clangd",
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        )
    }

    #[test]
    fn swift_and_cpp_are_probed_around_the_xcrun_shim_and_no_other_language() {
        for language in LspLanguage::ALL {
            assert_eq!(
                is_xcrun_shimmed_language(language),
                matches!(language, LspLanguage::Swift | LspLanguage::Cpp),
                "{language:?}"
            );
        }
        assert!(is_xcrun_shim(std::path::Path::new("/usr/bin/clangd")));
        assert!(!is_xcrun_shim(std::path::Path::new(
            "/opt/homebrew/bin/clangd"
        )));
    }

    #[test]
    fn parse_clangd_version_takes_the_word_after_version() {
        assert_eq!(
            parse_clangd_version(
                "Apple clangd version 21.0.0 (clang-2100.3.34.2)\nFeatures: mac+xpc\n"
            ),
            Some("21.0.0".to_string())
        );
        assert_eq!(
            parse_clangd_version("clangd version 23.1.0\nFeatures: mac\n"),
            Some("23.1.0".to_string())
        );
        assert_eq!(parse_clangd_version("something else\n"), None);
        assert_eq!(parse_clangd_version(""), None);
    }

    #[test]
    fn cpp_ok_with_the_parsed_version_and_guidance_only_install() {
        let response = assemble_with_cpp(lang_ran("clangd version 23.1.0\nFeatures: mac\n"), true);
        let cpp = &response.languages["cpp"];
        assert_eq!(cpp.state, LanguageSetupState::Ok);
        assert_eq!(cpp.version.as_deref(), Some("23.1.0"));
        assert_eq!(cpp.name, "C/C++");
        assert_eq!(cpp.server, "clangd");
        assert_eq!(cpp.command, "clangd");
        assert!(!cpp.install_supported);
        assert!(response.ready);
    }

    #[test]
    fn cpp_ok_without_a_recognisable_version() {
        let response = assemble_with_cpp(lang_ran(""), true);
        assert_eq!(response.languages["cpp"].state, LanguageSetupState::Ok);
        assert_eq!(response.languages["cpp"].version, None);
    }

    #[test]
    fn cpp_missing_when_the_probe_fails() {
        let response = assemble_with_cpp(LanguageProbe::Missing, true);
        assert_eq!(response.languages["cpp"].state, LanguageSetupState::Missing);
    }

    #[test]
    fn cpp_disabled_short_circuits() {
        let response = assemble_with_cpp(lang_ran("clangd version 23.1.0\n"), false);
        assert_eq!(
            response.languages["cpp"].state,
            LanguageSetupState::Disabled
        );
    }

    // -- assemble: typescript -------------------------------------------

    /// The `git`/`gh`-related leading arguments every TypeScript-focused
    /// test below passes unchanged (both `ok`, so `ready`/`git`/`gh` are
    /// never what these tests are about).
    fn git_gh_ok() -> (ProbeResult, ProbeResult, bool) {
        (
            ok("git version 2.55.0\n"),
            ok("gh version 2.101.0 (2026-09-15)\n"),
            true,
        )
    }

    #[test]
    fn typescript_ok_when_the_probe_reports_version_7_or_newer() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            lang_ran("Version 7.0.2\n"),
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let ts = &response.languages["typescript"];
        assert_eq!(ts.state, LanguageSetupState::Ok);
        assert_eq!(ts.version, Some("7.0.2".to_string()));
        assert_eq!(ts.name, "TypeScript");
        assert_eq!(ts.server, "tsc");
        assert_eq!(ts.install_command, "npm i -g typescript");
        // TypeScript never affects `ready`, same as gopls.
        assert!(response.ready);
    }

    #[test]
    fn typescript_too_old_when_the_probe_reports_a_major_below_7() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            lang_ran("Version 5.4.2\n"),
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let ts = &response.languages["typescript"];
        assert_eq!(ts.state, LanguageSetupState::TooOld);
        assert_eq!(ts.version, Some("5.4.2".to_string()));
    }

    #[test]
    fn typescript_too_old_for_an_unresolved_npm_shim_even_without_a_parsed_version() {
        // `serpiff_lsp::resolve_command` found `tsc.cmd` on PATH (Windows)
        // but no usable native TS7 executable next to it — strong evidence
        // of a pre-7 install, reported as `too_old` with no `version` (the
        // shim itself is never spawned — see `TypescriptProbe::UnresolvedShim`'s
        // own doc).
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            LanguageProbe::UnresolvedShim,
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let ts = &response.languages["typescript"];
        assert_eq!(ts.state, LanguageSetupState::TooOld);
        assert_eq!(ts.version, None);
    }

    #[test]
    fn typescript_missing_when_the_probe_finds_nothing_on_path() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            LanguageProbe::Missing,
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let ts = &response.languages["typescript"];
        assert_eq!(ts.state, LanguageSetupState::Missing);
        assert_eq!(ts.version, None);
    }

    #[test]
    fn typescript_disabled_short_circuits_regardless_of_probe_result() {
        // Same short-circuit as `gopls_disabled_short_circuits_regardless_of_probe_result`
        // — `ts_enabled: false` must win even over an OK-looking probe result,
        // since `assemble` itself (not just `get_setup`) must not depend on
        // the probe never having run.
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            lang_ran("Version 7.0.2\n"),
            false,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let ts = &response.languages["typescript"];
        assert_eq!(ts.state, LanguageSetupState::Disabled);
        assert_eq!(ts.version, None);
        assert_eq!(ts.command, "tsc");
    }

    #[test]
    fn typescript_ok_with_no_parseable_version_is_still_ok() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            lang_ran("tsc\n"),
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let ts = &response.languages["typescript"];
        assert_eq!(ts.state, LanguageSetupState::Ok);
        assert_eq!(ts.version, None);
    }

    #[test]
    fn typescript_command_is_echoed_when_missing_too() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            LanguageProbe::Missing,
            true,
            "/opt/ts/tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let ts = &response.languages["typescript"];
        assert_eq!(ts.state, LanguageSetupState::Missing);
        assert_eq!(ts.command, "/opt/ts/tsc");
    }

    // -- assemble: kotlin (Issue #245) --------------------------------------

    #[test]
    fn kotlin_ok_when_the_probe_reports_a_version() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            lang_ran("263.4702.0-EAP\n"),
            true,
            "kotlin-lsp",
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let kotlin = &response.languages["kotlin"];
        assert_eq!(kotlin.state, LanguageSetupState::Ok);
        assert_eq!(kotlin.version, Some("263.4702.0-EAP".to_string()));
        assert_eq!(kotlin.name, "Kotlin");
        assert_eq!(kotlin.server, "kotlin-lsp");
        // Kotlin never affects `ready`, same as every other language.
        assert!(response.ready);
    }

    #[test]
    fn kotlin_never_supports_an_automated_install_review_fix_m3() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            LanguageProbe::Missing,
            true,
            "kotlin-lsp",
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        assert!(!response.languages["kotlin"].install_supported);
    }

    #[test]
    fn every_other_language_supports_an_automated_install() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        assert!(response.languages["go"].install_supported);
        assert!(response.languages["typescript"].install_supported);
        assert!(response.languages["rust"].install_supported);
    }

    #[test]
    fn kotlin_missing_when_the_probe_finds_nothing_on_path() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            LanguageProbe::Missing,
            true,
            "kotlin-lsp",
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let kotlin = &response.languages["kotlin"];
        assert_eq!(kotlin.state, LanguageSetupState::Missing);
        assert_eq!(kotlin.version, None);
    }

    #[test]
    fn kotlin_disabled_short_circuits_regardless_of_probe_result() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            lang_ran("263.4702.0-EAP\n"),
            false,
            "kotlin-lsp",
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let kotlin = &response.languages["kotlin"];
        assert_eq!(kotlin.state, LanguageSetupState::Disabled);
        assert_eq!(kotlin.version, None);
    }

    #[test]
    fn kotlin_ok_with_no_parseable_version_is_still_ok() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            lang_ran("\n"),
            true,
            "kotlin-lsp",
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let kotlin = &response.languages["kotlin"];
        assert_eq!(kotlin.state, LanguageSetupState::Ok);
        assert_eq!(kotlin.version, None);
    }

    #[test]
    fn kotlin_command_is_echoed_when_missing_too() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            TS_UNUSED.0,
            TS_UNUSED.1,
            TS_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            LanguageProbe::Missing,
            true,
            "/opt/kotlin-lsp/bin/kotlin-lsp",
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        let kotlin = &response.languages["kotlin"];
        assert_eq!(kotlin.state, LanguageSetupState::Missing);
        assert_eq!(kotlin.command, "/opt/kotlin-lsp/bin/kotlin-lsp");
        // `install_command` is OS-dependent (docs/design.md §8 "Kotlin" →
        // "Setup とインストール", review fix b4) — only macOS has a cask to
        // point at; Linux/Windows both get the distribution page.
        let expected_install_command = if cfg!(target_os = "macos") {
            "brew install --cask kotlin-lsp && xattr -dr com.apple.quarantine \"$(brew --prefix)/Caskroom/kotlin-lsp\""
        } else {
            "https://github.com/Kotlin/kotlin-lsp/releases"
        };
        assert_eq!(kotlin.install_command, expected_install_command);
    }

    // -- parse_kotlin_lsp_version --------------------------------------------

    #[test]
    fn parse_kotlin_lsp_version_takes_the_first_line_trimmed() {
        assert_eq!(
            parse_kotlin_lsp_version("263.4702.0-EAP\n"),
            Some("263.4702.0-EAP".to_string())
        );
    }

    #[test]
    fn parse_kotlin_lsp_version_none_for_an_empty_line() {
        assert_eq!(parse_kotlin_lsp_version("\n"), None);
        assert_eq!(parse_kotlin_lsp_version(""), None);
    }

    // -- lsp_enabled (review fix n4: which switch is responsible for `disabled`) --

    #[test]
    fn lsp_enabled_is_echoed_true_when_the_global_switch_is_on() {
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            true,
            "gopls",
            LanguageProbe::Missing,
            true,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            true,
        );
        assert!(response.lsp_enabled);
    }

    #[test]
    fn lsp_enabled_is_echoed_false_when_the_global_switch_is_off() {
        // The global switch being off implies BOTH languages are disabled
        // too (`LspManager::is_language_enabled`'s own AND) — `get_setup`
        // always computes `go_enabled`/`ts_enabled` that way, so a real
        // response never has `lsp_enabled: false` alongside a language
        // that's still `ok`/`missing`; `assemble` itself doesn't enforce
        // that relationship (it just echoes whatever it's given), so this
        // test exercises the field in isolation.
        let (git, gh, gh_auth_ok) = git_gh_ok();
        let response = assemble(
            git,
            gh,
            gh_auth_ok,
            LanguageProbe::Missing,
            false,
            "gopls",
            LanguageProbe::Missing,
            false,
            "tsc",
            LanguageProbe::Missing,
            true,
            "rust-analyzer",
            KOTLIN_UNUSED.0,
            KOTLIN_UNUSED.1,
            KOTLIN_UNUSED.2,
            LanguageProbe::Missing,
            true,
            "sourcekit-lsp",
            LanguageProbe::Missing,
            true,
            "jdtls",
            CSHARP_UNUSED.0,
            CSHARP_UNUSED.1,
            CSHARP_UNUSED.2,
            PYTHON_UNUSED.0,
            PYTHON_UNUSED.1,
            PYTHON_UNUSED.2,
            CPP_UNUSED.0,
            CPP_UNUSED.1,
            CPP_UNUSED.2,
            PERL_UNUSED.0,
            PERL_UNUSED.1,
            PERL_UNUSED.2,
            TokenSource::Gh,
            false,
        );
        assert!(!response.lsp_enabled);
        assert_eq!(response.languages["go"].state, LanguageSetupState::Disabled);
        assert_eq!(
            response.languages["typescript"].state,
            LanguageSetupState::Disabled
        );
    }

    // -- parse_tsc_version -------------------------------------------------

    #[test]
    fn parse_tsc_version_takes_the_token_after_version_and_its_leading_digits_as_major() {
        assert_eq!(
            parse_tsc_version("Version 7.0.2\n"),
            Some(("7.0.2".to_string(), 7))
        );
        assert_eq!(
            parse_tsc_version("Version 5.4.2\n"),
            Some(("5.4.2".to_string(), 5))
        );
        assert_eq!(
            parse_tsc_version("Version 10.1.0\n"),
            Some(("10.1.0".to_string(), 10))
        );
    }

    #[test]
    fn parse_tsc_version_none_for_garbage() {
        assert_eq!(parse_tsc_version("not tsc at all\n"), None);
        assert_eq!(parse_tsc_version(""), None);
        assert_eq!(parse_tsc_version("tsc\n"), None);
    }

    // -- C# missing_reason -------------------------------------------------

    #[test]
    fn dotnet_runtime_missing_is_131_and_150_only() {
        assert!(dotnet_runtime_missing(Some(131)));
        assert!(dotnet_runtime_missing(Some(150)));
        for code in [Some(0), Some(1), Some(4), Some(130), Some(151)] {
            assert!(!dotnet_runtime_missing(code), "{code:?}");
        }
        assert!(!dotnet_runtime_missing(None));
    }

    #[test]
    fn csharp_missing_dotnet_runtime_is_missing_with_a_reason() {
        let status = assemble_language_status(
            LspLanguage::CSharp,
            LanguageProbe::MissingDotnetRuntime,
            true,
            "roslyn-language-server",
        );
        assert_eq!(status.state, LanguageSetupState::Missing);
        assert_eq!(status.version, None);
        assert_eq!(status.missing_reason, Some(MissingReason::DotnetRuntime));
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["missing_reason"], "dotnet_runtime");
    }

    #[test]
    fn missing_reason_is_null_everywhere_else() {
        for language in LspLanguage::ALL {
            for probe in [LanguageProbe::Missing, LanguageProbe::UnresolvedShim] {
                let status = assemble_language_status(language, probe, true, "cmd");
                assert_eq!(status.missing_reason, None, "{language:?}");
                let json = serde_json::to_value(&status).unwrap();
                assert!(json["missing_reason"].is_null(), "{language:?}");
            }
            let ran =
                assemble_language_status(language, LanguageProbe::Ran(String::new()), true, "cmd");
            assert_eq!(ran.missing_reason, None, "{language:?}");
        }
        let disabled = assemble_language_status(
            LspLanguage::CSharp,
            LanguageProbe::MissingDotnetRuntime,
            false,
            "roslyn-language-server",
        );
        assert_eq!(disabled.state, LanguageSetupState::Disabled);
        assert_eq!(disabled.missing_reason, None);
    }

    #[test]
    fn expired_is_always_in_the_json_and_only_set_for_an_ok_kotlin_row() {
        let ok = |language| {
            assemble_language_status(language, LanguageProbe::Ran("x 1.0".to_string()), true, "c")
        };
        let mut kotlin = ok(LspLanguage::Kotlin);
        assert_eq!(serde_json::to_value(&kotlin).unwrap()["expired"], false);
        apply_expired(&mut kotlin, LspLanguage::Kotlin, false);
        assert!(!kotlin.expired);
        apply_expired(&mut kotlin, LspLanguage::Kotlin, true);
        assert!(kotlin.expired);
        assert_eq!(kotlin.state, LanguageSetupState::Ok);
        assert_eq!(serde_json::to_value(&kotlin).unwrap()["expired"], true);

        let mut go = ok(LspLanguage::Go);
        apply_expired(&mut go, LspLanguage::Go, true);
        assert!(!go.expired);
        let mut missing =
            assemble_language_status(LspLanguage::Kotlin, LanguageProbe::Missing, true, "c");
        apply_expired(&mut missing, LspLanguage::Kotlin, true);
        assert!(!missing.expired);
    }

    #[tokio::test]
    async fn an_absolute_command_resolves_to_itself() {
        let dir = tempfile::TempDir::new().unwrap();
        let bin = dir.path().join("kotlin-lsp");
        std::fs::write(&bin, "").unwrap();
        let server = || serpiff_core::config::LspServerConfig {
            command: "kotlin-lsp".to_string(),
            args: Vec::new(),
            max_servers: 1,
            enabled: true,
        };
        let root = || dir.path().join("unused");
        let lsp = serpiff_core::lsp::LspManager::new(serpiff_core::lsp::LspManagerConfig {
            enabled: true,
            go: server(),
            typescript: server(),
            rust: server(),
            kotlin: server(),
            swift: server(),
            java: server(),
            csharp: server(),
            python: server(),
            cpp: server(),
            perl: server(),
            cargo_target_root: root(),
            kotlin_system_path_root: root(),
            swiftpm_scratch_root: root(),
            jdtls_data_root: root(),
            roslyn_artifacts_root: root(),
            clangd_data_root: root(),
            xcode_data_root: root(),
            lsp_orphans_root: root(),
        });
        let command = bin.to_string_lossy().into_owned();
        assert_eq!(
            resolve_probe_command(&lsp, LspLanguage::Kotlin, &command).await,
            Ok(bin.clone())
        );
        assert_eq!(
            resolved_probe_path(&lsp, LspLanguage::Kotlin, &command).await,
            Some(bin)
        );
    }

    #[test]
    fn language_probe_reads_the_exit_code_for_csharp_only() {
        let missing = || ProbeResult::Missing;
        assert_eq!(
            language_probe(LspLanguage::Go, missing(), Some(131)),
            LanguageProbe::Missing
        );
        for code in [131, 150] {
            assert_eq!(
                language_probe(LspLanguage::CSharp, missing(), Some(code)),
                LanguageProbe::MissingDotnetRuntime
            );
        }
        assert_eq!(
            language_probe(LspLanguage::CSharp, missing(), None),
            LanguageProbe::Missing
        );
        assert_eq!(
            language_probe(LspLanguage::CSharp, missing(), Some(4)),
            LanguageProbe::Missing
        );
        assert_eq!(
            language_probe(LspLanguage::CSharp, ProbeResult::Ok("x".into()), None),
            LanguageProbe::Ran("x".into())
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_command_with_exit_code_reports_the_exit_code_not_a_signal() {
        let sh = |script: &str| {
            let mut command = tokio::process::Command::new("sh");
            command.args(["-c", script]);
            command
        };
        assert_eq!(
            probe_command_with_exit_code("sh", sh("exit 137")).await,
            (ProbeResult::Missing, Some(137))
        );
        // Killed by a signal: no exit code, never mistaken for 137.
        assert_eq!(
            probe_command_with_exit_code("sh", sh("kill -KILL $$")).await,
            (ProbeResult::Missing, None)
        );
    }
}
