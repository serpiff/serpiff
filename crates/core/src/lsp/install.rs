//! The install-target directory a language's server may have just been
//! installed into but which isn't necessarily on this process's own `PATH`
//! (Issue #115) — `go env GOBIN` (or `GOPATH`'s `bin`) for Go, `npm prefix
//! -g`'s bin directory for TypeScript — plus what `GET /api/lsp/{lang}/
//! install-plan` (Issue #130 stage 2, docs/design.md §8) reports to the
//! reader as `target_dir`.
//!
//! [`InstallDirCache`] is the single place this directory is ever computed:
//! shared by [`crate::lsp::LspManager::get`] (so a server that was just
//! installed there can actually be spawned, even though it was never on the
//! server PROCESS's own `PATH`) and `serpiff-server`'s `GET /api/setup`
//! probe / install-plan route (via [`crate::lsp::LspManager::install_target_dir`]),
//! so all three agree on exactly the same directory — see
//! [`crate::lsp::language_needs_install_target_dir`]'s own doc for why each
//! caller only bothers asking at all once the language's command doesn't
//! already resolve on the ordinary `PATH`.
//!
//! Success is cached (a `go env`/`npm prefix -g` subprocess call isn't
//! worth repeating on every single request); a failure to resolve at all is
//! never cached, so the next call simply tries again (e.g. the reader just
//! installed Go itself, and a probe from a minute ago found nothing).
//! [`crate::lsp::LspManager::invalidate_install_target_dir`] drops a
//! language's cached entry once serpiff's own "Install…" flow finishes —
//! see that method's own doc.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use crate::lsp::LspLanguage;

/// Timeout for one `go env`/`npm prefix -g` probe — the same value
/// `serpiff-server`'s own `routes::setup::PROBE_TIMEOUT` uses for
/// `git`/`gh`/gopls/tsc; this crate doesn't depend on that one (it's
/// `serpiff-server`-private), so it's re-declared here as the same literal
/// rather than plumbed through as a parameter — nothing has ever needed
/// either one to differ.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// Per-language cache of [`InstallDirCache::resolve`]'s result — see the
/// module doc for the caching contract (success only).
pub(crate) struct InstallDirCache {
    dirs: Mutex<HashMap<LspLanguage, PathBuf>>,
}

impl InstallDirCache {
    pub(crate) fn new() -> Self {
        InstallDirCache {
            dirs: Mutex::new(HashMap::new()),
        }
    }

    /// `language`'s install-target directory, from the cache if already
    /// resolved, otherwise by actually probing (`go env`/`npm prefix -g` —
    /// [`probe_target_dir`]) and caching a successful result. `None` when
    /// the probe itself fails (e.g. `go`/`npm` aren't on `PATH` either) —
    /// never cached, so the next call retries.
    pub(crate) async fn resolve(&self, language: LspLanguage) -> Option<PathBuf> {
        self.resolve_with(language, probe_target_dir).await
    }

    /// The cache logic itself, with the actual probing injected as
    /// `prober` — [`InstallDirCache::resolve`]'s only real caller passes
    /// [`probe_target_dir`] (which genuinely spawns `go`/`npm`); this
    /// module's own tests pass a canned async closure instead, so
    /// exercising the cache's hit/miss/invalidate behavior never depends on
    /// this dev machine actually having `go`/`npm` installed (this
    /// project's own rule against real toolchain calls in tests extends to
    /// keeping even these read-only probes out of unit tests that aren't
    /// specifically about the real spawn — `probe_target_dir` itself is
    /// untested directly here, same as `serpiff-server`'s own `routes::setup::probe`
    /// has never been).
    async fn resolve_with<F, Fut>(&self, language: LspLanguage, prober: F) -> Option<PathBuf>
    where
        F: FnOnce(LspLanguage) -> Fut,
        Fut: Future<Output = Option<PathBuf>>,
    {
        if let Some(dir) = self.dirs.lock().unwrap().get(&language).cloned() {
            return Some(dir);
        }
        let resolved = prober(language).await?;
        self.dirs.lock().unwrap().insert(language, resolved.clone());
        Some(resolved)
    }

    /// Drops `language`'s cached entry, if any — see
    /// [`crate::lsp::LspManager::invalidate_install_target_dir`]'s own doc.
    pub(crate) fn invalidate(&self, language: LspLanguage) {
        self.dirs.lock().unwrap().remove(&language);
    }
}

/// The actual, real-subprocess probe [`InstallDirCache::resolve`] uses in
/// production — see [`InstallDirCache::resolve_with`]'s doc for why this has
/// no unit test of its own.
async fn probe_target_dir(language: LspLanguage) -> Option<PathBuf> {
    match language {
        LspLanguage::Go => go_target_dir().await,
        LspLanguage::TypeScript => npm_target_dir().await,
        LspLanguage::Rust => rust_target_dir(),
        // Kotlin has no `install_tool` at all (Issue #245,
        // `LspLanguage::install_tool`'s own doc) — nothing ever calls
        // `language_needs_install_target_dir`/`resolve` for it in a way
        // that would reach this, but `None` is the correct answer
        // regardless: there is no fallback directory concept for a
        // language serpiff never installs FOR the reader.
        LspLanguage::Kotlin => None,
        // No install flow at all (docs/design.md §8 "Swift" → "Setup と
        // インストール"): sourcekit-lsp comes with the Swift toolchain.
        LspLanguage::Swift => None,
        // No install flow either (docs/design.md §8 "Java" → "Setup と
        // インストール").
        LspLanguage::Java => None,
        LspLanguage::CSharp => dotnet_tools_dir(),
        LspLanguage::Python => uv_tool_bin_dir(),
        // Guidance only (docs/design.md §8 "C++" → "Setup とインストール").
        LspLanguage::Cpp => None,
        // `cargo install --locked perl-lsp` builds into cargo's bin directory
        // (docs/design.md §8 "Perl" → "Setup とインストール"): the same
        // fixed layout as rust-analyzer's.
        LspLanguage::Perl => rust_target_dir(),
    }
}

/// `go env GOBIN`, or (when that's empty — the common case: `GOBIN` is only
/// ever set explicitly) `go env GOPATH`'s own `bin` subdirectory, which is
/// where `go install` actually places a built binary. `None` if `go` itself
/// isn't on `PATH`, or `GOPATH` also comes back empty (would need
/// `$HOME`/`%USERPROFILE%` guessing this function deliberately doesn't
/// attempt — `go env` always knows the real answer when `go` itself runs at
/// all).
async fn go_target_dir() -> Option<PathBuf> {
    if let Some(gobin) = run_capturing("go", &["env", "GOBIN"]).await {
        let gobin = gobin.trim();
        if !gobin.is_empty() {
            return Some(PathBuf::from(gobin));
        }
    }
    let gopath = run_capturing("go", &["env", "GOPATH"]).await?;
    let gopath = gopath.trim();
    if gopath.is_empty() {
        return None;
    }
    Some(PathBuf::from(gopath).join("bin"))
}

/// `npm prefix -g`'s own directory on Windows (where a global install's
/// shim/executable actually lands directly), or that directory's `bin`
/// subdirectory everywhere else (npm's Unix layout). `None` if `npm` itself
/// isn't on `PATH`, or the prefix comes back empty.
async fn npm_target_dir() -> Option<PathBuf> {
    let prefix = run_capturing("npm", &["prefix", "-g"]).await?;
    let prefix = prefix.trim();
    if prefix.is_empty() {
        return None;
    }
    let prefix = PathBuf::from(prefix);
    if cfg!(windows) {
        Some(prefix)
    } else {
        Some(prefix.join("bin"))
    }
}

/// rustup's own install directory (docs/design.md §8 "Setup とインストール",
/// Issue #164): `$CARGO_HOME/bin` if `CARGO_HOME` is set (and non-empty),
/// otherwise `~/.cargo/bin` — where `rustup-init` always places the
/// `rustup`/`cargo`/`rustc` proxies on every platform (unlike Go/npm, this
/// is a fixed, well-known layout with no `go env`/`npm prefix -g`
/// equivalent to ask, so no subprocess is spawned at all). `None` only if
/// neither `CARGO_HOME` nor `HOME`/`%USERPROFILE%` is set — an unusual
/// environment serpiff itself is presumably also struggling in.
fn rust_target_dir() -> Option<PathBuf> {
    if let Some(cargo_home) = non_empty_env("CARGO_HOME") {
        return Some(PathBuf::from(cargo_home).join("bin"));
    }
    let home_var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = non_empty_env(home_var)?;
    Some(PathBuf::from(home).join(".cargo").join("bin"))
}

/// Where `dotnet tool install --global` puts a tool (docs/design.md §8 "C#" →
/// "Setup とインストール", Issue #335): `$DOTNET_CLI_HOME/.dotnet/tools` if
/// `DOTNET_CLI_HOME` is set (and non-empty), otherwise `~/.dotnet/tools`
/// (`%USERPROFILE%\.dotnet\tools` on Windows). Like [`rust_target_dir`] a
/// fixed layout, so no subprocess is spawned. `None` only if neither
/// variable is set.
fn dotnet_tools_dir() -> Option<PathBuf> {
    let home = match non_empty_env("DOTNET_CLI_HOME") {
        Some(home) => home,
        None => non_empty_env(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?,
    };
    Some(PathBuf::from(home).join(".dotnet").join("tools"))
}

/// Where `uv tool install` puts an executable (docs/design.md §8 "Python" →
/// "Setup とインストール", Issue #333): `$UV_TOOL_BIN_DIR`, else
/// `$XDG_BIN_HOME`, else `$XDG_DATA_HOME/../bin`, else `~/.local/bin`
/// (`%USERPROFILE%\.local\bin` on Windows) — uv's own order (its storage
/// reference, "Executable directory"). A relative `$XDG_BIN_HOME` /
/// `$XDG_DATA_HOME` is ignored, as uv does. A fixed layout like
/// [`rust_target_dir`], so no subprocess is spawned. `None` only if none of
/// the variables is set.
fn uv_tool_bin_dir() -> Option<PathBuf> {
    uv_tool_bin_dir_from(non_empty_env)
}

/// [`uv_tool_bin_dir`] over an injectable environment lookup.
fn uv_tool_bin_dir_from(env: impl Fn(&str) -> Option<std::ffi::OsString>) -> Option<PathBuf> {
    // Like uv's `user_executable_directory`: the uv-specific override is taken
    // as is, while the XDG variables must be absolute (XDG Base Directory
    // spec: a relative value is invalid and ignored).
    let absolute = |key: &str| env(key).map(PathBuf::from).filter(|p| p.is_absolute());
    if let Some(dir) = env("UV_TOOL_BIN_DIR") {
        return Some(PathBuf::from(dir));
    }
    if let Some(dir) = absolute("XDG_BIN_HOME") {
        return Some(dir);
    }
    if let Some(dir) = absolute("XDG_DATA_HOME") {
        return Some(dir.join("..").join("bin"));
    }
    let home = env(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
    Some(PathBuf::from(home).join(".local").join("bin"))
}

/// An environment variable's value, treating an empty string the same as
/// unset (matching `crate::config::dirs_from_env`'s own XDG-variable
/// convention) — a `CARGO_HOME=""` or `HOME=""` in the environment must
/// fall through to the next default rather than resolving to a bare
/// `/bin`/`.cargo/bin`-under-nothing path.
fn non_empty_env(key: &str) -> Option<std::ffi::OsString> {
    std::env::var_os(key).filter(|v| !v.is_empty())
}

/// Runs `tool args...` under [`PROBE_TIMEOUT`], returning its stdout iff it
/// exits 0 — `None` for anything else (not found, non-zero exit, timeout,
/// or `tool` itself couldn't even be resolved to something spawnable),
/// collapsed the same way `serpiff-server`'s own `routes::setup::probe`
/// collapses its own `ProbeResult::Missing`: nothing here needs to
/// distinguish WHY the probe failed, only whether it succeeded.
///
/// Resolves `tool` (`"go"`/`"npm"`) via [`serpiff_lsp::resolve_tool_command`]
/// rather than handing the bare name straight to
/// [`serpiff_lsp::process::tokio_command`]: on Windows, `Command::new("npm")`
/// fails outright for a normal global Node.js install (`npm`'s own launcher
/// there is the batch file `npm.cmd`, and an extension-less bare name only
/// ever resolves against `<name>.exe` on `PATH`, never the rest of
/// `PATHEXT` — measured, 2026-09-27; see `serpiff_lsp::tool`'s own module
/// doc). `resolve_tool_command` is the SAME resolution
/// `routes::lsp_install::probe_tool`/the real install run both use, so
/// `go env`/`npm prefix -g` never disagrees with either about how to reach
/// the tool.
async fn run_capturing(tool: &str, args: &[&str]) -> Option<String> {
    let cmd = serpiff_lsp::resolve_tool_command(tool).ok()?;
    let mut command = cmd.command();
    command
        .args(args)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    match tokio::time::timeout(PROBE_TIMEOUT, command.output()).await {
        Ok(Ok(output)) if output.status.success() => {
            Some(String::from_utf8_lossy(&output.stdout).into_owned())
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const GO: LspLanguage = LspLanguage::Go;
    const TS: LspLanguage = LspLanguage::TypeScript;

    fn from_env(pairs: &[(&str, &str)]) -> Option<PathBuf> {
        let pairs: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        uv_tool_bin_dir_from(move |key| {
            pairs
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| std::ffi::OsString::from(v))
        })
    }

    #[test]
    fn uv_tool_bin_dir_prefers_uv_tool_bin_dir_then_xdg_bin_home_then_xdg_data_home_then_local_bin()
    {
        let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        // The XDG values must be absolute on the running OS: `/xdg/bin` has no
        // drive prefix, so it is relative on Windows and would be skipped.
        let (xdg_bin, xdg_data) = if cfg!(windows) {
            (r"C:\xdg\bin", r"C:\xdg\data")
        } else {
            ("/xdg/bin", "/xdg/data")
        };
        let all = [
            ("UV_TOOL_BIN_DIR", "/uv/bin"),
            ("XDG_BIN_HOME", xdg_bin),
            ("XDG_DATA_HOME", xdg_data),
            (home, "/home/u"),
        ];
        assert_eq!(from_env(&all), Some(PathBuf::from("/uv/bin")));
        assert_eq!(from_env(&all[1..]), Some(PathBuf::from(xdg_bin)));
        assert_eq!(
            from_env(&all[2..]),
            Some(PathBuf::from(xdg_data).join("..").join("bin"))
        );
        assert_eq!(
            from_env(&all[3..]),
            Some(PathBuf::from("/home/u").join(".local").join("bin"))
        );
        assert_eq!(from_env(&[]), None);
    }

    #[test]
    fn uv_tool_bin_dir_ignores_relative_xdg_values() {
        let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let dir = from_env(&[
            ("XDG_BIN_HOME", "rel/bin"),
            ("XDG_DATA_HOME", "rel/data"),
            (home, "/home/u"),
        ]);
        assert_eq!(
            dir,
            Some(PathBuf::from("/home/u").join(".local").join("bin"))
        );
    }

    #[tokio::test]
    async fn resolve_with_caches_a_successful_probe_and_never_reprobes() {
        let cache = InstallDirCache::new();
        let calls = Arc::new(AtomicUsize::new(0));

        let calls_for_first = Arc::clone(&calls);
        let first = cache
            .resolve_with(GO, move |_| {
                calls_for_first.fetch_add(1, Ordering::SeqCst);
                async { Some(PathBuf::from("/fake/gobin")) }
            })
            .await;
        assert_eq!(first, Some(PathBuf::from("/fake/gobin")));
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // A second call must hit the cache — the prober below would panic
        // if it were ever actually invoked, proving this via a distinct
        // (wrong) return value alone wouldn't rule out a coincidental cache
        // write of the same value.
        let second = cache
            .resolve_with(GO, |_| async {
                panic!("must not reprobe a cached success")
            })
            .await;
        assert_eq!(second, Some(PathBuf::from("/fake/gobin")));
    }

    #[tokio::test]
    async fn resolve_with_does_not_cache_a_failed_probe() {
        let cache = InstallDirCache::new();

        let first = cache.resolve_with(GO, |_| async { None }).await;
        assert_eq!(first, None);

        // Not cached: a later call that CAN resolve still gets a real
        // answer, proving the earlier `None` wasn't remembered as "this
        // language never resolves".
        let second = cache
            .resolve_with(GO, |_| async { Some(PathBuf::from("/fake/gobin")) })
            .await;
        assert_eq!(second, Some(PathBuf::from("/fake/gobin")));
    }

    #[tokio::test]
    async fn resolve_with_caches_each_language_independently() {
        let cache = InstallDirCache::new();
        let go = cache
            .resolve_with(GO, |_| async { Some(PathBuf::from("/go/bin")) })
            .await;
        let ts = cache
            .resolve_with(TS, |_| async { Some(PathBuf::from("/npm/bin")) })
            .await;
        assert_eq!(go, Some(PathBuf::from("/go/bin")));
        assert_eq!(ts, Some(PathBuf::from("/npm/bin")));
    }

    #[tokio::test]
    async fn invalidate_clears_a_cached_success_so_the_next_call_reprobes() {
        let cache = InstallDirCache::new();
        let _ = cache
            .resolve_with(GO, |_| async { Some(PathBuf::from("/old/gobin")) })
            .await;

        cache.invalidate(GO);

        let after = cache
            .resolve_with(GO, |_| async { Some(PathBuf::from("/new/gobin")) })
            .await;
        assert_eq!(after, Some(PathBuf::from("/new/gobin")));
    }

    #[tokio::test]
    async fn invalidate_on_an_unresolved_language_is_a_no_op() {
        let cache = InstallDirCache::new();
        cache.invalidate(GO); // never resolved at all — must not panic
        let after = cache
            .resolve_with(GO, |_| async { Some(PathBuf::from("/gobin")) })
            .await;
        assert_eq!(after, Some(PathBuf::from("/gobin")));
    }
}
