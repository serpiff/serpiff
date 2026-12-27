//! `GET /api/lsp/{lang}/install-plan` and `POST /api/lsp/{lang}/install`
//! (Issue #130 stage 2, docs/design.md §8 "Language Server が無いときの提案"):
//! installing a missing/too-old language server FOR the reader, with
//! approval, rather than only ever showing them the command to run
//! themselves (stage 1).
//!
//! Both routes are top-level (`/api/lsp/...`, not `/api/sessions/:id/...`),
//! same reasoning as `routes::lsp::retry`: a missing binary is never a
//! per-session problem.
//!
//! `install` never takes the command to run from the request — it always
//! runs exactly [`LspLanguage::install_command`], the same fixed string
//! `install_plan` already showed the reader, as a plain program + argument
//! list (no shell) — see [`install_argv`]. The actual subprocess spawn
//! ([`spawn_and_wait`]) is injected behind [`run_install_with`] so this
//! module's own tests exercise every other decision (ok/exit_code/
//! `output_tail`/timeout, the post-success retry/cache invalidation)
//! without ever running `go install`/`npm i -g` for real — this project's
//! own rule against real installs in tests.
//!
//! `install` requires [`INSTALL_HEADER_NAME`]: a plain `serpiffd serve`
//! with no startup token (docs/design.md §17) would otherwise let ANY
//! site on the network reach this MUTATING route via a body-less
//! `no-cors` `fetch` (a "simple" cross-origin request needs no CORS
//! preflight at all) — requiring a header outside the CORS-safelisted set
//! forces a preflight for any cross-origin request, which this server
//! never answers with the `Access-Control-Allow-*` headers a browser
//! would need to let the real request through, so a would-be attacker's
//! page never gets past that preflight. `install-plan` (a `GET`, and
//! read-only — it never runs `go`/`npm` itself, only probes them) doesn't
//! need this.
//!
//! A second, concurrent `POST` for the SAME language (a second browser
//! tab, or the same reader reloading the page and pressing "Install…"
//! again while the first is still going) never starts a second install
//! and never answers 409 either — [`serpiff_core::lsp::LspManager::try_begin_install`]
//! hands it back an [`serpiff_core::lsp::InstallLease::Wait`] instead, so
//! both requests end up reporting the exact same real result (see
//! [`install`]'s own doc).

use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use serde::Serialize;

use serpiff_core::lsp::{InstallLease, InstallOutcome, LspLanguage, LspManager, wait_for_install};
use serpiff_lsp::ToolCommand;

use super::lsp::{language_by_id, require_language_enabled};
use super::setup::{ProbeResult, probe_command};
use crate::error::{ApiError, AppPath};
use crate::state::AppState;

/// The header [`install`] requires — see this module's own doc. `pub(crate)`
/// so `tests/api.rs` can send it too (every OTHER test intentionally omits
/// it, to exercise the 403 it's otherwise refused with).
pub(crate) const INSTALL_HEADER_NAME: &str = "x-serpiff-install";
const INSTALL_HEADER_VALUE: &str = "1";

/// `GET /api/lsp/{lang}/install-plan` response.
#[derive(Debug, Serialize)]
pub(crate) struct InstallPlanResponse {
    /// [`LspLanguage::install_command`] — the exact, fixed command `POST
    /// /api/lsp/{lang}/install` will run. Shown to the reader before they
    /// approve it; never taken as input anywhere in this API.
    command: String,
    /// The tool [`command`] itself needs ([`LspLanguage::install_tool`] —
    /// `"go"`/`"npm"`), found on `PATH` (its `version` is `None` when the
    /// version check failed, Issue #1662), or `None` if it isn't on `PATH`
    /// at all (the web shows different guidance then, docs/design.md §8).
    /// Windows `npm` falling back to `npm.cmd`'s own full path (Issue #1667)
    /// still counts as found here. Always `None` for a language with no
    /// install tool at all ([`LspLanguage::install_tool`] is `None` —
    /// Kotlin, Swift, Java), which the web treats the same way: no
    /// Install… button.
    tool: Option<ToolInfo>,
    /// Where [`command`] will actually place the installed binary — `go env
    /// GOBIN` (falling back to `GOPATH`'s `bin`) for Go, `npm prefix -g`'s
    /// bin directory for TypeScript ([`serpiff_core::lsp::LspManager::install_target_dir`]) —
    /// or `None` if that can't be determined either (`tool` missing, or its
    /// own `env`/`prefix` query failed). The web shows this as "Installs
    /// to" alongside the executable name it expects to land there.
    target_dir: Option<String>,
}

#[derive(Debug, Serialize)]
struct ToolInfo {
    name: &'static str,
    /// [`ToolCommand::program`]'s own path — the EXACT thing [`probe_tool`]
    /// just spawned to get `version` below, and the exact thing the real
    /// `install` run also spawns: there is no separate `which`-style
    /// lookup of its own that could in principle disagree with either. On
    /// Windows, for `npm`, this is `node.exe`'s own path (see
    /// `serpiff_lsp::resolve_tool_command`'s module doc), or `npm.cmd`'s
    /// own full path for the Issue #1667 fallback. Always `Some` when this
    /// whole `ToolInfo` is `Some` at all (resolution succeeding is a
    /// precondition for probing in the first place) — still `Option` on
    /// the wire for forward compatibility, not because this route can
    /// actually produce `None` here today.
    path: Option<String>,
    /// `None` when the version check failed or its output had no version.
    version: Option<String>,
}

/// `GET /api/lsp/{lang}/install-plan`: 404 for an unknown `lang`
/// ([`language_by_id`]), 503 for a `lang` whose LSP integration is disabled
/// ([`require_language_enabled`]) — same two failure shapes
/// `routes::lsp::retry`/every `lsp/*` route already uses. Read-only (only
/// ever probes `go`/`npm`'s own `--version`/`go env`/`npm prefix -g` — never
/// runs `install_command` itself), so unlike [`install`] this needs no
/// [`INSTALL_HEADER_NAME`].
pub(crate) async fn install_plan(
    State(state): State<AppState>,
    AppPath(lang): AppPath<String>,
) -> Result<Json<InstallPlanResponse>, ApiError> {
    let language = language_by_id(&lang)?;
    require_language_enabled(&state, language)?;

    let (tool, target_dir) = tokio::join!(
        probe_tool(language.install_tool()),
        state.lsp.install_target_dir(language),
    );
    // Kotlin's own `target_dir` is always `None` too (`install_tool` is
    // `None`, and `LspManager::install_target_dir` never resolves a
    // fallback directory for a language it has no such concept for —
    // `crate::lsp::install::probe_target_dir`'s own Kotlin arm) — nothing
    // special to do here, `target_dir` below is already `None` in that
    // case.
    Ok(Json(InstallPlanResponse {
        command: language.install_command().to_string(),
        tool,
        target_dir: target_dir.map(|dir| dir.to_string_lossy().into_owned()),
    }))
}

/// Resolves `tool_name` (`"go"`/`"npm"`/`"rustup"`/`"cargo"`) with
/// [`serpiff_lsp::resolve_tool_command`] and reads its version through
/// [`probe_resolved_tool`]. `None` when `tool_name` is itself `None`
/// ([`serpiff_core::lsp::LspLanguage::install_tool`] — Kotlin, Issue #245:
/// nothing to probe at all), or the tool isn't on `PATH` at all.
async fn probe_tool(tool_name: Option<&'static str>) -> Option<ToolInfo> {
    let tool_name = tool_name?;
    let cmd = serpiff_lsp::resolve_tool_command(tool_name).ok()?;
    probe_resolved_tool(tool_name, &cmd).await
}

/// `Some` for a tool found on `PATH`, with `version: None` when its version
/// check fails (non-zero exit, timeout, failed spawn — Issue #1662); `None`
/// when it isn't on `PATH` at all (the Windows `npm` case is
/// `resolve_tool_command`'s `Err`, handled by [`probe_tool`] — the Issue
/// #1667 `npm.cmd` fallback is still a found tool here, same as any
/// other). Found-ness is whether `cmd.program` is an absolute path:
/// resolving a tool that isn't on `PATH` can succeed with the bare name,
/// and a spawn `NotFound` also happens for a script whose interpreter is
/// missing, so neither says whether the tool was found.
async fn probe_resolved_tool(tool_name: &'static str, cmd: &ToolCommand) -> Option<ToolInfo> {
    if !cmd.program.is_absolute() {
        return None;
    }
    let version_args: &[&str] = if tool_name == "go" {
        &["version"]
    } else {
        &["--version"]
    };
    let mut command = cmd.command();
    command
        .args(version_args)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let version = match probe_command(&cmd.program.to_string_lossy(), command).await {
        ProbeResult::Ok(stdout) => parse_tool_version(tool_name, &stdout),
        ProbeResult::Missing => None,
    };
    Some(ToolInfo {
        name: tool_name,
        path: Some(cmd.program.to_string_lossy().into_owned()),
        version,
    })
}

/// Turns `go version`'s (`"go version go1.23.4 windows/amd64\n"`),
/// `rustup --version`'s (`"rustup 1.29.1 (d95a37b6a 2026-08-13)\n"`), or
/// `npm --version`'s (`"10.9.0\n"`, no other words on the line at all)
/// stdout into just the version token shown as [`ToolInfo::version`].
/// `None` if the first line doesn't have as many words as expected — same
/// "still `ok`/here with no `version`" convention `routes::setup`'s own
/// `parse_gopls_version`/`parse_tsc_version` use: the exit code already
/// proved the tool works, an unparsed version string just means nothing
/// extra to show.
///
/// `rustup` is parsed like `go` (Issue #164 review "b5"), not like the
/// npm/default case: `rustup --version`'s own output already repeats the
/// tool's name as its first word, so taking the WHOLE line the way `npm
/// --version`'s bare `"10.9.0"` does would show up as the redundant
/// `rustup (rustup 1.29.1 (...))` once the web pairs [`ToolInfo::name`]
/// with [`ToolInfo::version`] — the SECOND word is rustup's own version
/// token, same position `go`'s THIRD word is for `go version`'s own
/// leading `"go version "` prefix.
fn parse_tool_version(tool_name: &str, stdout: &str) -> Option<String> {
    let first_line = stdout.lines().next()?.trim();
    match tool_name {
        "go" => first_line.split_whitespace().nth(2).map(str::to_string),
        // `uv --version` is `uv 0.8.22 (hash date)` (Issue #333) and `cargo
        // --version` is `cargo 1.90.0 (840b83a10 2025-07-30)` (Issue #423): like
        // rustup.
        "rustup" | "uv" | "cargo" => first_line.split_whitespace().nth(1).map(str::to_string),
        _ => (!first_line.is_empty()).then(|| first_line.to_string()),
    }
}

/// How long `install` waits for the install command before giving up and
/// reporting `timed_out: true` (the whole process TREE is killed either
/// way — [`serpiff_lsp::process_tree::ProcessTreeGuard`]; `kill_on_drop`
/// alone only reaches the one process actually spawned).
const INSTALL_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// The most [`InstallResponse::output_tail`] keeps — the LAST this many
/// lines, further capped at this many bytes (keeping the END of that, not
/// the start — see [`tail`]).
const OUTPUT_TAIL_MAX_LINES: usize = 20;
const OUTPUT_TAIL_MAX_BYTES: usize = 4096;

/// `POST /api/lsp/{lang}/install` response.
#[derive(Debug, Serialize)]
pub(crate) struct InstallResponse {
    /// `true` iff the install command ran to completion and exited 0.
    ok: bool,
    /// `None` when the command never even started (not on `PATH`) or timed
    /// out; otherwise its real exit code.
    exit_code: Option<i32>,
    /// The tail of the command's combined stdout+stderr (see [`tail`]) —
    /// always populated, even on success (small either way in practice for
    /// `go install`/`npm i -g`), so the web can show it verbatim on failure
    /// without a second field to check.
    output_tail: String,
    timed_out: bool,
}

/// `POST /api/lsp/{lang}/install`: 403 without [`INSTALL_HEADER_NAME`]
/// (checked first, before even [`language_by_id`] — an unauthorized caller
/// learns nothing about which languages exist); 404/503 same as
/// [`install_plan`] otherwise. Never fails the HTTP request itself over the
/// install command's own outcome — a nonexistent tool, a non-zero exit, or
/// a timeout all come back as a normal 200 with `ok: false` (same "the
/// route succeeds; the body reports what happened" contract
/// `routes::setup::get_setup` already has for its own probes).
///
/// [`serpiff_core::lsp::LspManager::try_begin_install`] decides whether
/// THIS request starts a fresh install ([`InstallLease::Started`]) or joins
/// one already running for the same language ([`InstallLease::Wait`]) —
/// either way this function reports the SAME real [`InstallOutcome`], never
/// a 409.
///
/// A [`InstallLease::Started`] install's actual work happens inside a
/// `tokio::spawn`ed task, not this `async fn`'s own future: this handler's
/// future is dropped if the CLIENT disconnects mid-request (a page reload,
/// a lost connection), which would otherwise drop the in-flight `Command`
/// too and let `kill_on_drop` kill the install partway through. Spawning
/// detaches the actual run onto the runtime, where it keeps running (and,
/// on finishing, calls [`serpiff_core::lsp::InstallGuard::finish`] to hand
/// its result to any [`InstallLease::Wait`]ers) regardless of whether
/// anything is still waiting on `handle.await` below.
pub(crate) async fn install(
    State(state): State<AppState>,
    AppPath(lang): AppPath<String>,
    headers: HeaderMap,
) -> Result<Json<InstallResponse>, ApiError> {
    require_install_header(&headers)?;
    let language = language_by_id(&lang)?;
    require_language_enabled(&state, language)?;

    let outcome = run_leased(&state, language, move |state| async move {
        let outcome = install_for_language(language).await;
        if outcome.ok {
            state.lsp.reset_failed(language);
            state.lsp.invalidate_install_target_dir(language);
        }
        outcome
    })
    .await?;

    Ok(Json(InstallResponse {
        ok: outcome.ok,
        exit_code: outcome.exit_code,
        output_tail: outcome.output_tail,
        timed_out: outcome.timed_out,
    }))
}

/// Runs `work` as the one install/update of `language` (the lease of
/// [`LspManager::try_begin_install`]), or waits for the one already running and reports its
/// result — see [`install`]'s doc. `work` runs on a task of its own, so a client that
/// disconnects does not kill it; its outcome is what the waiters get. Shared by [`install`]
/// and [`update`]: an install and an update of the same language never run at once.
///
/// A request that finds the other kind running (an update pressed while an install of the same
/// language runs, or the reverse) only waits and reports that run's result: its own
/// after-success work (the update's re-read of the version, dropping the entry from the
/// findings, `restart_language`) does not run. Deliberate — the two look like one run
/// (docs/design.md §8 「入っている言語サーバーの更新」) — and the next check corrects the
/// findings.
async fn run_leased<F, Fut>(
    state: &AppState,
    language: LspLanguage,
    work: F,
) -> Result<InstallOutcome, ApiError>
where
    F: FnOnce(AppState) -> Fut + Send + 'static,
    Fut: Future<Output = InstallOutcome> + Send + 'static,
{
    match LspManager::try_begin_install(Arc::clone(&state.lsp), language) {
        InstallLease::Started(guard) => {
            let state_for_task = state.clone();
            let handle = tokio::spawn(async move {
                let outcome = work(state_for_task).await;
                guard.finish(outcome.clone());
                outcome
            });
            match handle.await {
                Ok(outcome) => Ok(outcome),
                // The spawned task panicked — this handler's own future is
                // still alive to report it (unlike the task itself, which
                // is gone either way), so this is a genuine 500, not
                // folded into `ok: false` like every other failure here.
                Err(_join_error) => Err(ApiError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "the install or update task panicked",
                )),
            }
        }
        InstallLease::Wait(receiver) => {
            Ok(wait_for_install(receiver).await.unwrap_or(InstallOutcome {
                ok: false,
                exit_code: None,
                output_tail:
                    "the install that was already running for this language didn't report a result \
                 (it may have crashed the server process) — try again"
                        .to_string(),
                timed_out: false,
            }))
        }
    }
}

/// `POST /api/lsp/{lang}/update` (Issue #1033, docs/design.md §8 「入っている言語サーバーの
/// 更新」): runs the language's fixed `update_command` ([`LspLanguage::update_command`];
/// Rust's channel is read from `rustup` here, never from the request) — nothing is taken from
/// the request. Same gate and the same reply as [`install`]: 403 without
/// [`INSTALL_HEADER_NAME`], 404/503 for an unknown/disabled language, a lease shared with the
/// installs ([`run_leased`]), `{ ok, exit_code, output_tail, timed_out }`. A language serpiff
/// does not update (Kotlin, Swift, Java, C++) answers 404.
///
/// On success: the language's version is read again, the entry leaves `GET /api/lsp/updates`
/// unless the new version is still older than the one found, and the language's servers of
/// every session restart ([`LspManager::restart_language`]) so that the next request starts the
/// new binary.
pub(crate) async fn update(
    State(state): State<AppState>,
    AppPath(lang): AppPath<String>,
    headers: HeaderMap,
) -> Result<Json<InstallResponse>, ApiError> {
    require_install_header(&headers)?;
    let language = language_by_id(&lang)?;
    if !serpiff_core::lsp_update::is_update_target(language) {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            format!("{} has no update command", language.id()),
        ));
    }
    require_language_enabled(&state, language)?;

    let outcome = run_leased(&state, language, move |state| async move {
        let env = crate::lsp_updates::UpdateEnv::real(&state);
        let outcome = match env.update_command(language).await {
            Ok(command) => run_fixed_command(language, &command).await,
            Err(reason) => InstallOutcome {
                ok: false,
                exit_code: None,
                output_tail: reason,
                timed_out: false,
            },
        };
        if outcome.ok {
            state.lsp_updates.after_update(&env, language).await;
            state.lsp.invalidate_install_target_dir(language);
            // Before the servers stop (docs/design.md §72).
            state.call_marks.clear_all();
            state.lsp.restart_language(language).await;
            let _ = state.events.send(crate::state::Event::LspUpdatesUpdated);
        }
        outcome
    })
    .await?;

    Ok(Json(InstallResponse {
        ok: outcome.ok,
        exit_code: outcome.exit_code,
        output_tail: outcome.output_tail,
        timed_out: outcome.timed_out,
    }))
}

/// 403 unless `headers` carries [`INSTALL_HEADER_NAME`] set to exactly
/// [`INSTALL_HEADER_VALUE`] — see this module's own doc.
fn require_install_header(headers: &HeaderMap) -> Result<(), ApiError> {
    let has_header = headers
        .get(INSTALL_HEADER_NAME)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == INSTALL_HEADER_VALUE);
    if has_header {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("missing or invalid {INSTALL_HEADER_NAME} header"),
        ))
    }
}

/// Resolves `language`'s own install tool ([`LspLanguage::install_tool`])
/// and runs [`LspLanguage::install_command`]'s remaining arguments (past
/// the tool name itself, which [`serpiff_lsp::resolve_tool_command`]
/// already knows how to reach) through the real [`run_install`]. `Err` from
/// `resolve_tool_command` (Windows `npm` with neither `npm.exe` nor
/// `npm.cmd` anywhere on `PATH`, or an unknown tool name) becomes an
/// `ok: false` outcome carrying that reason, same as every other way this
/// route can fail without ever actually spawning anything.
///
/// `install_tool() == None` (Kotlin, Issue #245: its `install_command` is a
/// compound shell command this plain program+argv spawn couldn't run
/// correctly even if it tried — that field's own doc; Swift, Issue #246:
/// sourcekit-lsp comes with the whole toolchain, and its macOS
/// `xcode-select --install` opens a GUI installer) fails immediately the
/// same way, WITHOUT ever calling [`install_argv`]/`resolve_tool_command` —
/// defense in depth: the web never shows an "Install…" button for such a
/// language (`GET .../install-plan`'s `tool` is always `null` for it — see
/// [`probe_tool`]), but this route itself must also refuse a `POST` sent
/// anyway (e.g. by hand, or a stale client).
async fn install_for_language(language: LspLanguage) -> InstallOutcome {
    run_fixed_command(language, language.install_command()).await
}

/// [`install_for_language`]'s work for any fixed `command` of `language` whose tool is
/// [`LspLanguage::install_tool`] (the install command, or the update command of
/// [`update`]).
async fn run_fixed_command(language: LspLanguage, command: &str) -> InstallOutcome {
    let Some(install_tool) = language.install_tool() else {
        return InstallOutcome {
            ok: false,
            exit_code: None,
            output_tail: format!(
                "{} has no automated install — see its own install_command",
                language.id()
            ),
            timed_out: false,
        };
    };
    let rest_args = install_argv(command);
    // `install_argv` always includes the tool name itself as its first
    // element (see that function's own doc) — dropped here since
    // `resolve_tool_command` already knows how to reach it; only the
    // REMAINING arguments (`install golang.org/x/tools/gopls@latest`, `i
    // -g typescript`) are the real install's own.
    let rest_args = rest_args.split_first().map(|(_, rest)| rest.to_vec());
    let Some(rest_args) = rest_args else {
        // Unreachable in practice — `LspLanguage::install_command` is
        // never empty — but handled rather than panicking.
        return InstallOutcome {
            ok: false,
            exit_code: None,
            output_tail: "no install command configured".to_string(),
            timed_out: false,
        };
    };
    match serpiff_lsp::resolve_tool_command(install_tool) {
        Ok(cmd) => run_install(&cmd, &rest_args).await,
        Err(reason) => InstallOutcome {
            ok: false,
            exit_code: None,
            output_tail: reason,
            timed_out: false,
        },
    }
}

/// Splits a language table's fixed [`LspLanguage::install_command`] (e.g.
/// `"go install golang.org/x/tools/gopls@latest"`) into its whitespace-
/// separated tokens — plain splitting is enough for both of this table's
/// entries (neither needs quoting or an argument containing a space).
/// [`install_for_language`] drops the first token (the tool name) before
/// running the rest, never through a shell, per this module's own doc.
fn install_argv(command: &str) -> Vec<String> {
    command.split_whitespace().map(str::to_string).collect()
}

/// Runs `cmd` (already resolved — [`serpiff_lsp::ToolCommand::program`] +
/// [`serpiff_lsp::ToolCommand::leading_args`]) with `rest_args` appended,
/// to completion (or [`INSTALL_TIMEOUT`]) via the real [`spawn_and_wait`] —
/// [`install_for_language`]'s only caller of this.
async fn run_install(cmd: &ToolCommand, rest_args: &[String]) -> InstallOutcome {
    run_install_with(cmd, rest_args, spawn_and_wait).await
}

/// [`run_install`]'s logic, with the actual subprocess spawn injected as
/// `runner` — this module's own tests pass a canned async closure instead
/// of [`spawn_and_wait`], so exercising `ok`/`output_tail`/`timed_out`'s own
/// decisions never runs a real install command. `runner` receives the
/// FULLY assembled `(program, args)` — `cmd`'s own `leading_args` already
/// merged with `rest_args` — so a test asserting on what it was called
/// with sees the exact real argv, not two pieces it would have to
/// reassemble itself.
async fn run_install_with<F, Fut>(
    cmd: &ToolCommand,
    rest_args: &[String],
    runner: F,
) -> InstallOutcome
where
    F: FnOnce(PathBuf, Vec<String>) -> Fut,
    Fut: Future<Output = RawRun>,
{
    let mut args = cmd.leading_args.clone();
    args.extend(rest_args.iter().cloned());
    let raw = runner(cmd.program.clone(), args).await;
    InstallOutcome {
        ok: !raw.timed_out && raw.exit_code == Some(0),
        exit_code: raw.exit_code,
        output_tail: tail(
            &raw.combined_output,
            OUTPUT_TAIL_MAX_LINES,
            OUTPUT_TAIL_MAX_BYTES,
        ),
        timed_out: raw.timed_out,
    }
}

/// The raw result [`run_install_with`]'s injected `runner` produces —
/// [`spawn_and_wait`] (production) or a test's own canned closure.
struct RawRun {
    /// `None` when the process never started, or the wait itself failed —
    /// as opposed to `timed_out`, which means it DID start but didn't
    /// finish in time.
    exit_code: Option<i32>,
    combined_output: String,
    timed_out: bool,
}

/// The real, production runner behind [`run_install`]: spawns `program
/// args...` directly (no shell — see this module's own doc), waits up to
/// [`INSTALL_TIMEOUT`] for it to exit while capturing its combined stdout
/// and stderr, and kills its WHOLE PROCESS TREE
/// ([`serpiff_lsp::process_tree::ProcessTreeGuard`], not just the one
/// process `kill_on_drop`/`Child::start_kill` would reach) if it hasn't
/// finished by then. No unit test of its own — same convention as
/// `routes::setup::probe` and `serpiff-core`'s `lsp::install::probe_target_dir`,
/// neither of which has one either: the actual spawn is real I/O this
/// module's tests deliberately avoid (see the module doc), and every
/// decision AROUND it (`run_install_with`) is tested directly against a
/// fake `RawRun` instead.
async fn spawn_and_wait(program: PathBuf, args: Vec<String>) -> RawRun {
    let mut command = serpiff_lsp::process::tokio_command(&program);
    command
        .args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    serpiff_lsp::process_tree::isolate_process_tree(&mut command);
    let child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            return RawRun {
                exit_code: None,
                combined_output: format!("failed to start `{}`: {e}", program.display()),
                timed_out: false,
            };
        }
    };
    // Captured from the `Child` BEFORE it's consumed by value into
    // `wait_with_output` below — see `ProcessTreeGuard::new`'s own doc.
    let tree = serpiff_lsp::process_tree::ProcessTreeGuard::new(&child);
    match tokio::time::timeout(INSTALL_TIMEOUT, child.wait_with_output()).await {
        Ok(Ok(output)) => {
            // A clean exit still may have left descendants behind (a
            // background helper `go`/`npm` itself spawned and didn't wait
            // on) — `tree`'s own `Drop` sweeps the whole tree either way,
            // same as letting a Windows Job Object's last handle close
            // does (see `ProcessTreeGuard`'s own doc).
            RawRun {
                exit_code: output.status.code(),
                combined_output: combine_output(&output.stdout, &output.stderr),
                timed_out: false,
            }
        }
        Ok(Err(e)) => RawRun {
            exit_code: None,
            combined_output: format!("failed while running `{}`: {e}", program.display()),
            timed_out: false,
        },
        Err(_elapsed) => {
            // The timed-out future is dropped right here, which drops the
            // `Child` inside `wait_with_output`'s future too —
            // `kill_on_drop` reaps THAT one process, but `tree.kill()` is
            // what actually reaches everything it may have spawned itself
            // (a compiler, a linker, `git`).
            tree.kill();
            RawRun {
                exit_code: None,
                combined_output: format!(
                    "`{}` did not finish within {INSTALL_TIMEOUT:?} — its whole process tree was killed",
                    program.display()
                ),
                timed_out: true,
            }
        }
    }
}

/// Concatenates `stdout` and `stderr` for [`InstallResponse::output_tail`]
/// — stdout first, then stderr (an ordinary process interleaving these two
/// streams chronologically isn't reconstructible from two separately
/// captured buffers at all, and this module's two actual install commands
/// — `go install`/`npm i -g` — both write their interesting chatter to
/// stderr, so it ends up last, right where a reader's eye lands first when
/// scrolled to the tail).
fn combine_output(stdout: &[u8], stderr: &[u8]) -> String {
    let stdout = String::from_utf8_lossy(stdout);
    let stderr = String::from_utf8_lossy(stderr);
    if stderr.is_empty() {
        stdout.into_owned()
    } else if stdout.is_empty() {
        stderr.into_owned()
    } else {
        format!("{stdout}\n{stderr}")
    }
}

/// The last `max_lines` lines of `output`, further capped at `max_bytes` —
/// keeping the END in both cases (the most recent output is the most
/// useful for a failed/timed-out install), and cutting only on a `char`
/// boundary when the byte cap bites mid-line.
fn tail(output: &str, max_lines: usize, max_bytes: usize) -> String {
    let lines: Vec<&str> = output.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    let joined = lines[start..].join("\n");
    if joined.len() <= max_bytes {
        return joined;
    }
    let mut byte_start = joined.len() - max_bytes;
    while byte_start < joined.len() && !joined.is_char_boundary(byte_start) {
        byte_start += 1;
    }
    joined[byte_start..].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    // -- Kotlin has no install tool (Issue #245) ---------------------------

    #[tokio::test]
    async fn probe_tool_is_none_when_the_language_has_no_install_tool_at_all() {
        // Kotlin's `install_tool()` is `None` — `probe_tool` must return
        // `None` immediately, without attempting to resolve/spawn anything
        // (there is nothing to spawn: `None` isn't a tool name).
        assert!(probe_tool(None).await.is_none());
    }

    #[cfg(unix)]
    fn sh_tool(script: &str) -> ToolCommand {
        ToolCommand {
            program: std::path::PathBuf::from("/bin/sh"),
            leading_args: vec!["-c".to_string(), script.to_string()],
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_resolved_tool_reads_the_version() {
        let cmd = sh_tool("echo 10.9.0");
        let info = probe_resolved_tool("npm", &cmd).await.unwrap();
        assert_eq!(info.version.as_deref(), Some("10.9.0"));
        assert_eq!(info.path.as_deref(), Some("/bin/sh"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_resolved_tool_keeps_the_tool_when_the_version_check_exits_non_zero() {
        let info = probe_resolved_tool("npm", &sh_tool("exit 1"))
            .await
            .unwrap();
        assert_eq!(info.name, "npm");
        assert_eq!(info.version, None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_resolved_tool_keeps_the_tool_when_the_interpreter_is_missing() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("tool");
        std::fs::write(&path, "#!/nonexistent/interpreter\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cmd = ToolCommand {
            program: path,
            leading_args: Vec::new(),
        };
        let info = probe_resolved_tool("npm", &cmd).await.unwrap();
        assert_eq!(info.version, None);
    }

    #[tokio::test]
    async fn probe_resolved_tool_is_none_for_a_bare_name() {
        let cmd = ToolCommand {
            program: std::path::PathBuf::from("serpiff-no-such-tool"),
            leading_args: Vec::new(),
        };
        assert!(probe_resolved_tool("npm", &cmd).await.is_none());
    }

    /// Issue #1667's own fallback (`serpiff_lsp::resolve_npm_command_windows`,
    /// docs/design.md §8 "`npm` の解決"): `resolve_npm_command_windows` is
    /// private, so this builds the fallback's `ToolCommand` shape by hand
    /// instead of calling it, spawned for real through `cmd.exe`.
    #[cfg(windows)]
    #[tokio::test]
    async fn probe_resolved_tool_runs_a_shim_only_npm_cmd_by_its_own_full_path() {
        let dir = tempfile::TempDir::new().unwrap();
        let shim = dir.path().join("npm.cmd");
        std::fs::write(&shim, "@echo 1.2.3\r\n").unwrap();

        let cmd = ToolCommand {
            program: shim.clone(),
            leading_args: Vec::new(),
        };
        let info = probe_resolved_tool("npm", &cmd).await.unwrap();
        assert_eq!(info.version.as_deref(), Some("1.2.3"));
        assert_eq!(info.path.as_deref(), Some(shim.to_string_lossy().as_ref()));
    }

    #[tokio::test]
    async fn install_for_language_refuses_kotlin_without_spawning_anything() {
        // Defense in depth (this module's own doc): the web never shows an
        // "Install…" button for Kotlin (its `install-plan` always reports
        // `tool: null`), but a `POST /api/lsp/kotlin/install` sent anyway
        // must still refuse cleanly rather than trying to run Kotlin's
        // compound shell `install_command` as a plain program+argv spawn.
        let outcome = install_for_language(LspLanguage::Kotlin).await;
        assert!(!outcome.ok);
        assert_eq!(outcome.exit_code, None);
        assert!(!outcome.timed_out);
        assert!(
            outcome.output_tail.contains("kotlin"),
            "{}",
            outcome.output_tail
        );
    }

    // -- install_argv -----------------------------------------------------

    #[tokio::test]
    async fn swift_is_never_installed_by_serpiff() {
        // docs/design.md §8 "Swift" → "Setup とインストール": no install
        // tool, so nothing is ever spawned — not even `xcode-select`.
        let outcome = install_for_language(LspLanguage::Swift).await;
        assert!(!outcome.ok);
        assert_eq!(outcome.exit_code, None);
        assert!(!outcome.timed_out);
        assert!(
            outcome.output_tail.contains("swift"),
            "{}",
            outcome.output_tail
        );
    }

    #[tokio::test]
    async fn java_is_never_installed_by_serpiff() {
        // docs/design.md §8 "Java" → "Setup とインストール": `brew install
        // jdtls` pulls in openjdk and python, so it's guidance only.
        let outcome = install_for_language(LspLanguage::Java).await;
        assert!(!outcome.ok);
        assert_eq!(outcome.exit_code, None);
        assert!(!outcome.timed_out);
        assert!(
            outcome.output_tail.contains("java"),
            "{}",
            outcome.output_tail
        );
    }

    #[tokio::test]
    async fn cpp_is_never_installed_by_serpiff() {
        // docs/design.md §8 "C++" → "Setup とインストール": clangd comes with
        // the Command Line Tools / the LLVM distribution — guidance only.
        let outcome = install_for_language(LspLanguage::Cpp).await;
        assert!(!outcome.ok);
        assert_eq!(outcome.exit_code, None);
        assert!(!outcome.timed_out);
        assert!(
            outcome.output_tail.contains("cpp"),
            "{}",
            outcome.output_tail
        );
    }

    #[test]
    fn install_argv_splits_the_go_install_command() {
        assert_eq!(
            install_argv("go install golang.org/x/tools/gopls@latest"),
            vec!["go", "install", "golang.org/x/tools/gopls@latest"]
        );
    }

    #[test]
    fn install_argv_splits_the_npm_install_command() {
        assert_eq!(
            install_argv("npm i -g typescript"),
            vec!["npm", "i", "-g", "typescript"]
        );
    }

    // -- parse_tool_version -------------------------------------------------

    #[test]
    fn parse_tool_version_takes_the_third_word_for_go() {
        assert_eq!(
            parse_tool_version("go", "go version go1.23.4 windows/amd64\n"),
            Some("go1.23.4".to_string())
        );
    }

    #[test]
    fn parse_tool_version_takes_the_bare_line_for_npm() {
        assert_eq!(
            parse_tool_version("npm", "10.9.0\n"),
            Some("10.9.0".to_string())
        );
    }

    #[test]
    fn parse_tool_version_none_for_an_empty_line() {
        assert_eq!(parse_tool_version("npm", "\n"), None);
        assert_eq!(parse_tool_version("go", ""), None);
    }

    #[test]
    fn parse_tool_version_takes_the_second_word_for_rustup() {
        // Issue #164 review "b5": NOT the whole line (which would repeat
        // `rustup` and show up as `rustup (rustup 1.29.1 (...))`).
        assert_eq!(
            parse_tool_version("rustup", "rustup 1.29.1 (d95a37b6a 2026-08-13)\n"),
            Some("1.29.1".to_string())
        );
    }

    #[test]
    fn parse_tool_version_takes_the_second_word_for_uv() {
        assert_eq!(
            parse_tool_version("uv", "uv 0.8.22 (a1b2c3d4e 2026-09-20)\n"),
            Some("0.8.22".to_string())
        );
    }

    #[test]
    fn parse_tool_version_takes_the_second_word_for_cargo() {
        assert_eq!(
            parse_tool_version("cargo", "cargo 1.90.0 (840b83a10 2025-07-30)\n"),
            Some("1.90.0".to_string())
        );
    }

    // -- require_install_header ---------------------------------------------

    #[test]
    fn require_install_header_accepts_the_exact_value() {
        let mut headers = HeaderMap::new();
        headers.insert(INSTALL_HEADER_NAME, INSTALL_HEADER_VALUE.parse().unwrap());
        assert!(require_install_header(&headers).is_ok());
    }

    #[test]
    fn require_install_header_rejects_a_missing_header() {
        assert!(require_install_header(&HeaderMap::new()).is_err());
    }

    #[test]
    fn require_install_header_rejects_the_wrong_value() {
        let mut headers = HeaderMap::new();
        headers.insert(INSTALL_HEADER_NAME, "0".parse().unwrap());
        assert!(require_install_header(&headers).is_err());
    }

    // -- tail -----------------------------------------------------------

    #[test]
    fn tail_keeps_only_the_last_n_lines() {
        let output = "1\n2\n3\n4\n5\n";
        assert_eq!(tail(output, 2, 4096), "4\n5");
    }

    #[test]
    fn tail_keeps_everything_when_under_the_line_cap() {
        assert_eq!(tail("a\nb\n", 20, 4096), "a\nb");
    }

    #[test]
    fn tail_caps_by_bytes_from_the_end_on_a_char_boundary() {
        // The line-joined text is "aaa\nbbb" (7 bytes, no trailing
        // newline); capping at 5 bytes keeps its last 5 bytes exactly —
        // pure ASCII here, so there's no multi-byte char to split, but this
        // still pins down the byte-counted (not line-counted) cap.
        let output = "aaa\nbbb\n";
        let result = tail(output, 20, 5);
        assert_eq!(result, "a\nbbb");
        assert!(result.len() <= 5);
    }

    #[test]
    fn tail_caps_by_bytes_without_panicking_on_a_multi_byte_char() {
        // "あ" is 3 UTF-8 bytes; a byte offset that would otherwise land
        // mid-character must round forward to the next `char` boundary
        // instead (dropping that partial character, to stay within
        // `max_bytes` rather than exceed it) — this must not panic on a
        // non-boundary slice, which is the actual risk being tested here.
        let result = tail("xあ", 20, 2);
        assert!(result.len() <= 2);
        assert!("xあ".ends_with(&result));
    }

    #[test]
    fn tail_of_empty_output_is_empty() {
        assert_eq!(tail("", 20, 4096), "");
    }

    // -- run_install_with (Issue #130 stage 2's own requirement: no real
    // -- `go install`/`npm i -g` in tests — the actual spawn is injected) --

    fn raw(exit_code: Option<i32>, output: &str, timed_out: bool) -> RawRun {
        RawRun {
            exit_code,
            combined_output: output.to_string(),
            timed_out,
        }
    }

    fn tool_command(program: &str) -> ToolCommand {
        ToolCommand {
            program: PathBuf::from(program),
            leading_args: Vec::new(),
        }
    }

    #[tokio::test]
    async fn run_install_with_is_ok_on_a_clean_zero_exit() {
        let outcome = run_install_with(
            &tool_command("go"),
            &["install".to_string()],
            |_, _| async { raw(Some(0), "go: downloading\n", false) },
        )
        .await;
        assert!(outcome.ok);
        assert_eq!(outcome.exit_code, Some(0));
        assert!(!outcome.timed_out);
        assert_eq!(outcome.output_tail, "go: downloading");
    }

    #[tokio::test]
    async fn run_install_with_is_not_ok_on_a_non_zero_exit() {
        let outcome = run_install_with(&tool_command("go"), &[], |_, _| async {
            raw(Some(1), "go: module not found\n", false)
        })
        .await;
        assert!(!outcome.ok);
        assert_eq!(outcome.exit_code, Some(1));
        assert!(!outcome.timed_out);
    }

    #[tokio::test]
    async fn run_install_with_is_not_ok_on_a_timeout_even_with_no_exit_code() {
        let outcome = run_install_with(&tool_command("npm"), &[], |_, _| async {
            raw(None, "npm WARN slow network\n", true)
        })
        .await;
        assert!(!outcome.ok);
        assert!(outcome.timed_out);
        assert_eq!(outcome.exit_code, None);
    }

    #[tokio::test]
    async fn run_install_with_is_not_ok_when_the_tool_never_started() {
        let outcome = run_install_with(&tool_command("go"), &[], |_, _| async {
            raw(None, "failed to start `go`: not found\n", false)
        })
        .await;
        assert!(!outcome.ok);
        assert!(!outcome.timed_out);
        assert_eq!(outcome.exit_code, None);
    }

    #[tokio::test]
    async fn run_install_with_merges_leading_args_before_the_callers_own() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(None));
        let seen_for_runner = std::sync::Arc::clone(&seen);
        let cmd = ToolCommand {
            program: PathBuf::from("node.exe"),
            leading_args: vec!["npm-cli.js".to_string()],
        };
        let _ = run_install_with(
            &cmd,
            &["i".to_string(), "-g".to_string(), "typescript".to_string()],
            move |program, args| {
                *seen_for_runner.lock().unwrap() = Some((program, args));
                async { raw(Some(0), "", false) }
            },
        )
        .await;
        assert_eq!(
            *seen.lock().unwrap(),
            Some((
                PathBuf::from("node.exe"),
                vec![
                    "npm-cli.js".to_string(),
                    "i".to_string(),
                    "-g".to_string(),
                    "typescript".to_string()
                ]
            ))
        );
    }

    #[tokio::test]
    async fn run_install_with_truncates_a_long_output_to_its_tail() {
        let long = (1..=30)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        let outcome = run_install_with(&tool_command("go"), &[], move |_, _| async move {
            raw(Some(0), &long, false)
        })
        .await;
        assert_eq!(outcome.output_tail.lines().count(), OUTPUT_TAIL_MAX_LINES);
        assert!(outcome.output_tail.starts_with("line 11"));
        assert!(outcome.output_tail.ends_with("line 30"));
    }

    // -- combine_output -----------------------------------------------------

    #[test]
    fn combine_output_puts_stdout_before_stderr() {
        assert_eq!(
            combine_output(b"out line\n", b"err line\n"),
            "out line\n\nerr line\n"
        );
    }

    #[test]
    fn combine_output_is_just_stdout_when_stderr_is_empty() {
        assert_eq!(combine_output(b"out line\n", b""), "out line\n");
    }

    #[test]
    fn combine_output_is_just_stderr_when_stdout_is_empty() {
        assert_eq!(combine_output(b"", b"err line\n"), "err line\n");
    }
}
