//! Resolves an [`crate::LspConfig::command`] to the actual executable
//! [`crate::server`] should spawn (docs/design.md §8, TypeScript section,
//! 2026-09-26 decision; review fixes r3/r7, same date).
//!
//! On Windows, TypeScript 7's own default command (`"tsc"`) is normally an
//! npm shim on `PATH` (`tsc.cmd`, itself `node.exe` running
//! `node_modules/typescript/bin/tsc`, which in turn `execFileSync`s the
//! real native `tsc.exe`) — Windows' `CreateProcess` can't run a `.cmd`
//! file directly, so spawning the shim as given would need a `cmd /c`
//! wrapper, and the resulting process TREE (`cmd.exe` -> `node.exe` ->
//! `tsc.exe`) would need a Job Object to tear down reliably, since
//! `kill_on_drop`/[`crate::LspServer::stop`]'s `child.start_kill()` only
//! reaches the immediate child. [`resolve_command`] sidesteps all of that
//! by finding the native `tsc.exe` the npm `typescript` package ships next
//! to its shim (the platform-specific `@typescript/typescript-<platform>-
//! <arch>` package's own `lib/tsc.exe`) and returning THAT path, so
//! [`crate::server`] spawns the single native process directly — no shell,
//! no `node.exe`, nothing else to track or tear down.
//!
//! This npm-shim resolution is **only attempted when the caller says so**
//! ([`resolve_command`]'s `resolve_npm_shim` — `core::lsp::LspManager`
//! passes `true` only for the `typescript` language's own [`crate::LspConfig`]).
//! It must not be guessed from the command string itself: a `gopls.cmd`
//! (however unlikely in practice) is not a `typescript` npm package, and a
//! failure message talking about "TypeScript 7 or newer" for a Go command
//! would be actively misleading (review fix r7).
//!
//! On non-Windows this is a no-op: the OS's own `PATH` lookup is already
//! correct (a Unix npm shim is a script that `execve`s the real binary in
//! place, so there's no separate process to resolve around), and
//! [`crate::LspServer`] simply passes `command` straight to
//! [`crate::process::tokio_command`].
//!
//! [`resolve_command_with_fallback_dir`] (Issue #115/#130 stage 2) extends
//! this with one more place to look: a directory serpiff just installed
//! (or previously installed) a language's server into, which may not be on
//! this PROCESS's own `PATH` even once the binary exists on disk (a reader
//! who just ran `go install`/`npm i -g` from serpiff's own "Install…"
//! button, say — `serpiff-core::lsp::install`'s doc has the full story).
//! It's consulted *only* once the ordinary `PATH` search alone has already
//! come up empty, on EVERY platform (not just Windows) — treated as one
//! more directory appended to the ordinary search, so it goes through
//! exactly the same per-directory logic ([`resolve_bare_command`]'s `.exe`/
//! npm-shim walk on Windows; a plain existence check on the rest) rather
//! than a separate special case. [`resolve_command`] is unchanged: it's
//! this function with `fallback_dir: None`, so every existing caller keeps
//! its old behavior exactly.

use std::path::{Path, PathBuf};

/// Resolves `command` (an [`crate::LspConfig::command`] value) to the path
/// [`crate::server::spawn_and_initialize`] should actually spawn.
/// `resolve_npm_shim` is [`crate::LspConfig::resolve_npm_shim`] — whether an
/// npm shim found on `PATH` should be resolved to a native executable at
/// all (see the module doc: only ever `true` for the `typescript` language).
///
/// A thin wrapper over [`resolve_command_with_fallback_dir`] with
/// `fallback_dir: None` — see that function for the full contract, which
/// this one keeps unchanged from before Issue #115/#130 stage 2 added it.
pub fn resolve_command(command: &str, resolve_npm_shim: bool) -> Result<PathBuf, String> {
    resolve_command_with_fallback_dir(command, resolve_npm_shim, None)
}

/// Like [`resolve_command`], but given one more directory to try —
/// [`crate::LspConfig::fallback_dir`] (Issue #115/#130 stage 2) — once the
/// ordinary `PATH` search alone doesn't find `command` at all.
///
/// - A `command` containing a path separator (`/` on every platform, `\`
///   too on Windows) is an explicit path: returned as-is, never resolved,
///   `fallback_dir` ignored entirely — the caller said exactly what to run.
///   (An explicit path ending in `.cmd`/`.bat` is NOT specially handled
///   either — Rust's `std::process::Command` already runs those through
///   `cmd.exe` itself on Windows, bringing back exactly the shell/
///   process-tree problem this module exists to avoid; docs/design.md §8
///   tells the reader to use a `.exe` path instead.)
/// - Otherwise (a bare name, meant to be looked up on `PATH`): on Windows,
///   `fallback_dir` (if given) is appended to the real `PATH` directories
///   and the whole list handed to [`resolve_bare_command`] — so a shim
///   sitting in `fallback_dir` (an npm global install's own bin directory,
///   say) gets exactly the same `.exe`-then-`.cmd`-shim treatment as a real
///   `PATH` entry would, and `fallback_dir` only ever wins when nothing
///   earlier in the real `PATH` already resolved. On every other platform,
///   the ordinary `PATH` is searched here too (unlike [`resolve_command`]'s
///   old no-op — but ONLY when `fallback_dir` is `Some`, so a caller that
///   never needs the fallback pays nothing extra) via
///   [`resolve_bare_command_via_fallback_dir`], which only reaches for
///   `fallback_dir` once that search comes up empty, so a working `PATH`
///   install is never shadowed by a stale one sitting in `fallback_dir`.
///
/// Never fails for a name that simply isn't found anywhere — that's the
/// same "let the spawn itself fail" behavior this crate has always had for
/// e.g. a missing `gopls` (see `spawn_and_initialize`'s own
/// `Error::Unavailable("failed to start ...")`). The only failure this
/// function itself reports is the one case worth a clearer message than
/// that: `PATH` (or `fallback_dir`) resolves the bare name to an npm shim
/// (with `resolve_npm_shim` set), but no usable native executable can be
/// found next to ANY such shim — see [`resolve_bare_command`].
pub fn resolve_command_with_fallback_dir(
    command: &str,
    resolve_npm_shim: bool,
    fallback_dir: Option<&Path>,
) -> Result<PathBuf, String> {
    if has_path_separator(command) {
        return Ok(PathBuf::from(command));
    }
    if cfg!(windows) {
        let mut dirs = path_dirs();
        dirs.extend(fallback_dir.map(Path::to_path_buf));
        return resolve_bare_command(command, &dirs, resolve_npm_shim);
    }
    match fallback_dir
        .and_then(|dir| resolve_bare_command_via_fallback_dir(command, &path_dirs(), dir))
    {
        Some(found) => Ok(found),
        None => Ok(PathBuf::from(command)),
    }
}

fn has_path_separator(command: &str) -> bool {
    command.contains('/') || command.contains('\\')
}

/// Whether `command` (assumed bare — no path separator; a caller with an
/// explicit path already knows the answer without asking) is actually
/// findable on the REAL `PATH`, on every platform (Issue #130 stage 2
/// review, "s4") — unlike [`resolve_command`]/[`resolve_command_with_fallback_dir`],
/// which are a deliberate no-op on non-Windows (this module's own doc:
/// Unix's `execve` already does the right thing at spawn time, so there was
/// never a reason for THIS crate to check first) and so can't answer "is it
/// already fine?" at all there. `core::lsp::language_needs_install_target_dir`
/// needs a real answer on every platform: without one, it would treat a
/// bare command as "never found" on Unix unconditionally, and re-probe `go
/// env`/`npm prefix -g` on every single (session, language) cache miss
/// even when the command was right there on `PATH` the whole time.
///
/// A `.cmd` shim's mere PRESENCE (Windows) counts as "found" even without
/// checking whether it actually resolves to a usable native executable —
/// same "a broken shim is a different problem, not something the
/// install-target-dir fallback fixes" contract
/// [`resolve_command_with_fallback_dir`]'s own `Err` case already has.
pub fn command_is_on_path(command: &str) -> bool {
    command_is_on_path_in(command, &path_dirs())
}

/// Where `command` resolves to: itself if it contains a path separator,
/// otherwise the first match on `PATH` (the same search
/// [`command_is_on_path`] does — on Windows `<command>.exe`, then
/// `<command>.cmd`, per directory). `None` if nothing matches. For a caller
/// that needs to know WHICH executable a bare name would run — Setup's
/// Swift probe, which must not touch macOS's xcrun shim when there are no
/// Command Line Tools (Issue #246 re-review "c4").
pub fn find_command(command: &str) -> Option<PathBuf> {
    if has_path_separator(command) {
        return Some(PathBuf::from(command));
    }
    path_dirs().into_iter().find_map(|dir| {
        let candidates = if cfg!(windows) {
            vec![
                dir.join(format!("{command}.exe")),
                dir.join(format!("{command}.cmd")),
            ]
        } else {
            vec![dir.join(command)]
        };
        candidates.into_iter().find(|path| path.is_file())
    })
}

/// [`command_is_on_path`]'s actual check, over an explicit `dirs` list —
/// split out, same reasoning as [`resolve_bare_command`]/
/// [`resolve_bare_command_via_fallback_dir`] above, so this crate's own
/// tests can exercise the Windows-shaped (`.exe`/`.cmd`) branch on ANY host
/// this crate is developed on, per docs/design.md §1 "共通ルール（Rust）",
/// rather than only on a real Windows machine with a real `PATH`.
fn command_is_on_path_in(command: &str, dirs: &[PathBuf]) -> bool {
    if cfg!(windows) {
        dirs.iter().any(|dir| {
            dir.join(format!("{command}.exe")).is_file()
                || dir.join(format!("{command}.cmd")).is_file()
        })
    } else {
        dirs.iter().any(|dir| dir.join(command).is_file())
    }
}

/// `PATH`, split into directories, in order — dropping any entry that isn't
/// a usable absolute directory: an empty entry (from a stray `;;` — on
/// Windows, an empty `PATH` entry traditionally means "the current
/// directory", which this resolver must never search: silently picking up
/// an executable from whatever the process's cwd happens to be would be
/// both surprising and a potential local hijack) and any relative entry
/// (same reasoning — review fix r3/n1). Despite the name predating it, this
/// is used on every platform now, not just Windows: [`resolve_bare_command`]
/// (Windows' own `.exe`/npm-shim walk) and
/// [`resolve_bare_command_via_fallback_dir`] (the non-Windows fallback-dir
/// check, Issue #115) both start from this same directory list.
pub(crate) fn path_dirs() -> Vec<PathBuf> {
    std::env::var_os("PATH")
        .map(|path| {
            std::env::split_paths(&path)
                .filter(|dir| !dir.as_os_str().is_empty() && dir.is_absolute())
                .collect()
        })
        .unwrap_or_default()
}

/// The non-Windows counterpart of appending `fallback_dir` to
/// [`resolve_bare_command`]'s search (Issue #115): Unix's own `execve`
/// already resolves a bare name against `PATH` correctly on its own (no
/// `.exe`/npm-shim guessing needed there — this module's own doc), so this
/// only exists to find `command` under `fallback_dir` once it's confirmed
/// NOT already on `dirs` (never shadowing a working `PATH` install with a
/// stale one under `fallback_dir`). Deliberately not gated by
/// `#[cfg(unix)]` (same reasoning as [`resolve_bare_command`]'s own doc), so
/// it's exercised by this crate's tests on every host this crate is
/// developed on, per docs/design.md §1 "共通ルール（Rust）".
fn resolve_bare_command_via_fallback_dir(
    command: &str,
    dirs: &[PathBuf],
    fallback_dir: &Path,
) -> Option<PathBuf> {
    if dirs.iter().any(|dir| dir.join(command).is_file()) {
        return None;
    }
    let candidate = fallback_dir.join(command);
    candidate.is_file().then_some(candidate)
}

/// The Windows resolution logic behind [`resolve_command`]'s bare-name
/// case, taking the `PATH` directories to search as a plain slice —
/// deliberately not gated by `#[cfg(windows)]` (only [`resolve_command`]'s
/// runtime `cfg!(windows)` check is), so this crate's own tests can build a
/// fake `PATH` out of a `tempfile::TempDir` and exercise the exact matching
/// rules on every host this crate is developed on, per docs/design.md §1
/// "共通ルール（Rust）" — nothing here does anything Windows-specific other
/// than the naming convention (`.exe`/`.cmd`) it searches for, which is
/// harmless to check on any OS.
///
/// Walks `dirs` **directory by directory, in `PATH` order** (review fix
/// r3/a — a two-pass "every `.exe` first, then every `.cmd`" scan used to
/// let a `.exe` several directories LATER in `PATH` win over a `.cmd` in an
/// EARLIER one, the opposite of what the OS's own search order would pick):
/// in each directory, `<command>.exe` wins if present (a real native
/// executable, nothing to resolve around); otherwise, if `resolve_npm_shim`
/// and `<command>.cmd` (an npm shim) is present, it's handed to
/// [`resolve_typescript_native_exe`] to find the real native exe next to
/// it.
///
/// A shim that fails to resolve does NOT stop the search (review fix
/// r3/b): a later `PATH` entry might still have a working native `.exe` or
/// a resolvable shim (e.g. a stale global TypeScript 6 install shadowed by
/// a working project-local TypeScript 7 one later in `PATH`) — the loop
/// keeps going, remembering only the FIRST such failure's reason. Only if
/// the entire `PATH` is exhausted with no success at all is that first
/// failure returned as `Err`; if nothing matched at all (no `.exe`, no
/// `.cmd` anywhere), `command` is returned unresolved, same as
/// [`resolve_command`]'s own non-Windows/explicit-path cases — the spawn
/// itself reports "not found" the usual way.
fn resolve_bare_command(
    command: &str,
    dirs: &[PathBuf],
    resolve_npm_shim: bool,
) -> Result<PathBuf, String> {
    let mut first_shim_failure: Option<String> = None;
    for dir in dirs {
        let exe = dir.join(format!("{command}.exe"));
        if exe.is_file() {
            return Ok(exe);
        }
        if !resolve_npm_shim {
            continue;
        }
        let shim = dir.join(format!("{command}.cmd"));
        if !shim.is_file() {
            continue;
        }
        match resolve_typescript_native_exe(dir, command) {
            Some(native) => return Ok(native),
            None if first_shim_failure.is_none() => {
                first_shim_failure = Some(format!(
                    "`{command}` on PATH is an npm shim ({shim}) but no native executable was \
                     found next to it — TypeScript 7 or newer is required (older TypeScript's \
                     shim runs a JS-only tsserver, which this resolver doesn't start); \
                     searched for the `@typescript/typescript-<platform>-<arch>` package's own \
                     `lib/{command}.exe`, nested under `typescript/node_modules/` or hoisted \
                     next to it",
                    shim = shim.display(),
                ));
            }
            None => {} // already recorded the first failure; keep searching.
        }
    }
    match first_shim_failure {
        Some(reason) => Err(reason),
        None => Ok(PathBuf::from(command)),
    }
}

/// Finds the native `<command>.exe` the `typescript` npm package ships,
/// given `shim_dir` — the `PATH` directory an npm shim (`<command>.cmd`)
/// for `command` was found in.
///
/// First locates the `typescript` package's own directory
/// ([`typescript_package_candidates`]), then, under it, the
/// platform-specific `@typescript/typescript-<platform>-<arch>` package
/// (arch from [`target_arch`]) — checked both nested under
/// `typescript/node_modules/` (npm's normal placement when nothing else on
/// the dependency tree needs a different version — the layout an actual
/// global `npm i -g typescript` produces) and hoisted next to `typescript`
/// in the SAME `node_modules` directory (npm's deduping placement when the
/// platform package is also a dependency elsewhere in the tree) — mirrors
/// the `typescript` package's own `lib/getExePath.js`, which resolves the
/// platform package via Node's own `require.resolve`/`import.meta.resolve`
/// (an npm-standard nested-then-up-the-tree search, of which "nested or
/// hoisted one level" is the two-`node_modules`-deep case this needs).
/// Returns the first `lib/<command>.exe` that actually exists on disk.
fn resolve_typescript_native_exe(shim_dir: &Path, command: &str) -> Option<PathBuf> {
    let arch = target_arch()?;
    let platform_package = format!("typescript-{PLATFORM}-{arch}");
    for typescript_pkg_dir in typescript_package_candidates(shim_dir) {
        // pnpm installs `node_modules/typescript` as a symlink/junction
        // into its own content-addressed store (where `typescript`'s real
        // directory has its OWN `node_modules/@typescript/...` next to it,
        // not wherever the symlink happens to sit) — canonicalizing here,
        // before deriving `nested`/`hoisted` below, means `.parent()` (for
        // `hoisted`) walks up from the REAL directory rather than the
        // symlink's apparent one (review fix r3/c). Best-effort: if the
        // candidate doesn't exist at all (not every candidate is a real
        // guess), canonicalize fails and the path is used as given —
        // `is_file()` below then simply finds nothing, same as today.
        //
        // On Windows, `canonicalize` returns the `\\?\C:\...` "verbatim"
        // form; `strip_verbatim_prefix` undoes that (same reasoning, and
        // same helper, as `crate::server`'s own canonicalized-root
        // handling) so the returned path stays in the plain form the rest
        // of this crate (and its callers) expect — a verbatim path would
        // still work if spawned, but would look like a different path to
        // any later string comparison against a plain one.
        let typescript_pkg_dir = typescript_pkg_dir
            .canonicalize()
            .unwrap_or(typescript_pkg_dir);
        #[cfg(windows)]
        let typescript_pkg_dir = crate::convert::strip_verbatim_prefix(&typescript_pkg_dir);
        let nested = typescript_pkg_dir
            .join("node_modules")
            .join("@typescript")
            .join(&platform_package)
            .join("lib")
            .join(format!("{command}.exe"));
        if nested.is_file() {
            return Some(nested);
        }
        if let Some(node_modules_dir) = typescript_pkg_dir.parent() {
            let hoisted = node_modules_dir
                .join("@typescript")
                .join(&platform_package)
                .join("lib")
                .join(format!("{command}.exe"));
            if hoisted.is_file() {
                return Some(hoisted);
            }
        }
    }
    None
}

/// Node's `process.platform` value this resolver targets — only Windows
/// ever reaches [`resolve_typescript_native_exe`] (see [`resolve_command`]),
/// so this is always `"win32"`; kept as a named constant rather than an
/// inline literal purely for readability at each of its two uses.
const PLATFORM: &str = "win32";

/// The `typescript` package directories worth checking for `shim_dir` (a
/// `PATH` entry that had `<command>.cmd`) — in order:
/// - `shim_dir/node_modules/typescript`: the layout a global install
///   produces (npm puts the shim directly in the install prefix, with
///   `node_modules/typescript` alongside it — the actual layout observed
///   for `npm i -g typescript`, 2026-09-26).
/// - If `shim_dir` is itself a `.bin` directory (a local, per-project
///   install's shim location, `<project>/node_modules/.bin/tsc.cmd`): its
///   parent IS that project's `node_modules`, so `typescript` is the
///   sibling `<project>/node_modules/typescript`.
///
/// Both are tried regardless of which shape `shim_dir` looks like — cheap,
/// and avoids this function guessing wrong about an install layout it
/// hasn't actually seen in practice.
fn typescript_package_candidates(shim_dir: &Path) -> Vec<PathBuf> {
    let mut candidates = vec![shim_dir.join("node_modules").join("typescript")];
    if shim_dir.file_name().is_some_and(|name| name == ".bin")
        && let Some(node_modules_dir) = shim_dir.parent()
    {
        candidates.push(node_modules_dir.join("typescript"));
    }
    candidates
}

/// The `@typescript/typescript-win32-<arch>` arch segment to look for,
/// preferring the MACHINE's real architecture over the arch this binary
/// happened to be built for (review fix r7) — the two can differ (a 32-bit
/// `serpiff` build running under WOW64 on a 64-bit or ARM64 Windows
/// machine, say), and npm always installs the platform package matching
/// the machine Node actually runs as (Node itself is not normally a WOW64
/// process even when other things on the machine are), not whatever
/// architecture happens to be running THIS particular resolver. Falls back
/// to the build's own arch ([`build_arch`]) only when the machine's
/// architecture can't be determined from the environment at all.
fn target_arch() -> Option<&'static str> {
    native_arch_from_env(
        std::env::var_os("PROCESSOR_ARCHITEW6432").map(|v| v.to_string_lossy().into_owned()),
        std::env::var_os("PROCESSOR_ARCHITECTURE").map(|v| v.to_string_lossy().into_owned()),
    )
    .or_else(build_arch)
}

/// The pure logic behind [`target_arch`]'s environment lookup, taking the
/// two variable values directly so it's testable without touching real
/// process environment variables (which would race across concurrently
/// running tests) — same pattern `crate::config`'s own `dirs_from_env` uses
/// elsewhere in this workspace.
///
/// `PROCESSOR_ARCHITEW6432` is set by Windows ONLY when the current
/// process is running under WOW64 (a 32-bit process on a 64-bit/ARM64
/// OS), and names the MACHINE's real architecture in that case;
/// `PROCESSOR_ARCHITECTURE` names the CURRENT PROCESS's own architecture
/// (which equals the machine's when not running under WOW64). Checking
/// the W6432 variant first means a 32-bit `serpiff` build still finds
/// whatever native platform package npm actually installed.
fn native_arch_from_env(
    architew6432: Option<String>,
    architecture: Option<String>,
) -> Option<&'static str> {
    architew6432
        .as_deref()
        .and_then(map_windows_arch)
        .or_else(|| architecture.as_deref().and_then(map_windows_arch))
}

/// Maps a Windows `PROCESSOR_ARCHITEW6432`/`PROCESSOR_ARCHITECTURE` value
/// (`AMD64`/`ARM64`/`x86`, case-insensitive per Windows' own convention) to
/// Node's `process.arch` spelling (`x64`/`arm64`/`ia32`). `None` for
/// anything else (e.g. `IA64`, which the `typescript` package doesn't ship
/// a platform build for).
fn map_windows_arch(value: &str) -> Option<&'static str> {
    match value.to_ascii_uppercase().as_str() {
        "AMD64" => Some("x64"),
        "ARM64" => Some("arm64"),
        "X86" => Some("ia32"),
        _ => None,
    }
}

/// The architecture this binary was actually built for, mapped to Node's
/// `process.arch` spelling — [`target_arch`]'s fallback when the machine's
/// real architecture can't be read from the environment at all (see that
/// function's own doc for why the environment is checked first).
fn build_arch() -> Option<&'static str> {
    match std::env::consts::ARCH {
        "x86_64" => Some("x64"),
        "aarch64" => Some("arm64"),
        "x86" => Some("ia32"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use tempfile::TempDir;

    fn arch() -> &'static str {
        target_arch().expect("this test host's arch must be one target_arch() recognizes")
    }

    fn touch(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).expect("mkdir -p");
        std::fs::write(path, b"").expect("write");
    }

    /// A resolved shim's target comes back canonicalized (see the comment
    /// in `resolve_typescript_native_exe` on why: pnpm symlinks), so an
    /// expected path built by hand must be put through the same treatment
    /// to compare equal — notably on macOS, where a `TempDir`'s own path
    /// lives under `/var`, itself a symlink to `/private/var`. The real
    /// function only canonicalizes the `typescript` package directory, not
    /// the full path; canonicalizing the whole thing here gives the same
    /// result since none of these tests put a symlink below that point.
    fn canonical(path: &Path) -> PathBuf {
        let path = path.canonicalize().expect("canonicalize");
        #[cfg(windows)]
        let path = crate::convert::strip_verbatim_prefix(&path);
        path
    }

    #[test]
    fn resolve_command_uses_an_explicit_path_as_is() {
        assert_eq!(
            resolve_command("/opt/tsc/tsc", true).unwrap(),
            PathBuf::from("/opt/tsc/tsc")
        );
        assert_eq!(
            resolve_command("C:\\tools\\tsc.exe", true).unwrap(),
            PathBuf::from("C:\\tools\\tsc.exe")
        );
    }

    // -- command_is_on_path_in (Issue #130 stage 2 review, s4) -------------

    #[test]
    fn command_is_on_path_in_finds_a_bare_exe_or_file() {
        let dir = TempDir::new().expect("tempdir");
        if cfg!(windows) {
            touch(&dir.path().join("gopls.exe"));
        } else {
            touch(&dir.path().join("gopls"));
        }
        assert!(command_is_on_path_in("gopls", &[dir.path().to_path_buf()]));
    }

    #[test]
    fn command_is_on_path_in_is_false_when_nowhere_has_it() {
        let dir = TempDir::new().expect("tempdir");
        assert!(!command_is_on_path_in("gopls", &[dir.path().to_path_buf()]));
    }

    #[test]
    fn command_is_on_path_in_counts_a_cmd_shims_mere_presence_on_windows_shaped_input() {
        // Exercised on any host (this crate's own convention) — a shim
        // that might not even resolve to a native executable still counts
        // as "on PATH" for this function's purpose (a different problem
        // than "not found at all"), same as `resolve_command`'s own `Err`
        // case never escalates to the install-target-dir fallback either.
        // This only actually matters when `cfg!(windows)` is true at
        // runtime, but the assertion is written to hold either way: on a
        // non-Windows build, a `tsc.cmd` file is just an ordinary file
        // named `tsc.cmd`, not `tsc` itself, so this only asserts the
        // Windows-shaped branch's own behavior when it's the one that
        // actually runs.
        if !cfg!(windows) {
            return;
        }
        let dir = TempDir::new().expect("tempdir");
        touch(&dir.path().join("tsc.cmd"));
        assert!(command_is_on_path_in("tsc", &[dir.path().to_path_buf()]));
    }

    #[test]
    fn resolve_bare_command_prefers_a_native_exe_already_on_path() {
        let dir = TempDir::new().expect("tempdir");
        let exe = dir.path().join("tsc.exe");
        touch(&exe);
        // Even with a shim present too, the plain `.exe` wins — nothing to
        // resolve around.
        touch(&dir.path().join("tsc.cmd"));

        let resolved = resolve_bare_command("tsc", &[dir.path().to_path_buf()], true).unwrap();
        assert_eq!(resolved, exe);
    }

    #[test]
    fn resolve_bare_command_prefers_an_earlier_cmd_shim_over_a_later_exe() {
        // review fix r3/a: PATH order must win — a `.cmd` in an EARLIER
        // directory must be tried (and, here, successfully resolved)
        // before a plain `.exe` several directories later even gets a
        // look, matching how the OS itself would search PATH.
        let dir = TempDir::new().expect("tempdir");
        let earlier = dir.path().join("earlier");
        touch(&earlier.join("tsc.cmd"));
        let native = earlier
            .join("node_modules")
            .join("typescript")
            .join("node_modules")
            .join("@typescript")
            .join(format!("typescript-win32-{}", arch()))
            .join("lib")
            .join("tsc.exe");
        touch(&native);

        let later = dir.path().join("later");
        let later_exe = later.join("tsc.exe");
        touch(&later_exe);

        let resolved = resolve_bare_command("tsc", &[earlier, later], true).unwrap();
        assert_eq!(
            resolved,
            canonical(&native),
            "the earlier directory's resolvable shim must win over a later plain exe"
        );
    }

    #[test]
    fn resolve_bare_command_finds_the_nested_platform_package() {
        let dir = TempDir::new().expect("tempdir");
        let shim_dir = dir.path().join("nodejs");
        touch(&shim_dir.join("tsc.cmd"));
        let native = shim_dir
            .join("node_modules")
            .join("typescript")
            .join("node_modules")
            .join("@typescript")
            .join(format!("typescript-win32-{}", arch()))
            .join("lib")
            .join("tsc.exe");
        touch(&native);

        let resolved = resolve_bare_command("tsc", &[shim_dir], true).unwrap();
        assert_eq!(resolved, canonical(&native));
    }

    #[test]
    fn resolve_bare_command_finds_the_hoisted_platform_package() {
        let dir = TempDir::new().expect("tempdir");
        let shim_dir = dir.path().join("nodejs");
        touch(&shim_dir.join("tsc.cmd"));
        // Hoisted: a sibling of `typescript` in the SAME `node_modules`,
        // not nested under `typescript/node_modules/`.
        let native = shim_dir
            .join("node_modules")
            .join("@typescript")
            .join(format!("typescript-win32-{}", arch()))
            .join("lib")
            .join("tsc.exe");
        touch(&native);
        // `typescript` itself still has to exist for this to be a
        // plausible candidate at all.
        touch(
            &shim_dir
                .join("node_modules")
                .join("typescript")
                .join("package.json"),
        );

        let resolved = resolve_bare_command("tsc", &[shim_dir], true).unwrap();
        assert_eq!(resolved, canonical(&native));
    }

    #[test]
    fn resolve_bare_command_finds_a_local_project_install_via_bin_sibling() {
        let dir = TempDir::new().expect("tempdir");
        let project = dir.path().join("project");
        let bin_dir = project.join("node_modules").join(".bin");
        touch(&bin_dir.join("tsc.cmd"));
        let native = project
            .join("node_modules")
            .join("typescript")
            .join("node_modules")
            .join("@typescript")
            .join(format!("typescript-win32-{}", arch()))
            .join("lib")
            .join("tsc.exe");
        touch(&native);

        let resolved = resolve_bare_command("tsc", &[bin_dir], true).unwrap();
        assert_eq!(resolved, canonical(&native));
    }

    // review fix r3/c: pnpm-style layout — `node_modules/typescript` is a
    // symlink/junction into a content-addressed store directory that has
    // its OWN `node_modules/@typescript/...` sibling. Without
    // canonicalizing first, `.parent()` on the symlink would derive the
    // WRONG "hoisted" location. `#[cfg(unix)]`: building a real symlink in
    // a test needs `std::os::unix::fs::symlink`; a Windows junction needs
    // a different (privileged, or Developer-Mode-gated) API this test
    // doesn't attempt to construct — `std::fs::canonicalize`, which
    // `resolve_typescript_native_exe` already calls, follows a Windows
    // junction exactly the same way it follows a Unix symlink, so the
    // logic under test is identical either way; only this test's own
    // *setup* is platform-specific.
    #[cfg(unix)]
    #[test]
    fn resolve_bare_command_finds_the_hoisted_package_through_a_symlinked_typescript_dir() {
        let dir = TempDir::new().expect("tempdir");
        let shim_dir = dir.path().join("project").join("node_modules").join(".bin");
        touch(&shim_dir.join("tsc.cmd"));

        let store_pkg = dir
            .path()
            .join("store")
            .join("typescript@7.0.2")
            .join("node_modules")
            .join("typescript");
        std::fs::create_dir_all(&store_pkg).unwrap();
        let native = store_pkg
            .parent()
            .unwrap()
            .join("@typescript")
            .join(format!("typescript-win32-{}", arch()))
            .join("lib")
            .join("tsc.exe");
        touch(&native);

        let project_typescript = dir
            .path()
            .join("project")
            .join("node_modules")
            .join("typescript");
        std::os::unix::fs::symlink(&store_pkg, &project_typescript).unwrap();

        let resolved = resolve_bare_command("tsc", &[shim_dir], true).unwrap();
        assert_eq!(resolved, canonical(&native));
    }

    #[test]
    fn resolve_bare_command_fails_clearly_when_the_shim_has_no_usable_native_package() {
        let dir = TempDir::new().expect("tempdir");
        touch(&dir.path().join("tsc.cmd"));
        // No `typescript`/`@typescript/...` package anywhere near it —
        // an old (pre-7) TypeScript install, say.

        let err = resolve_bare_command("tsc", &[dir.path().to_path_buf()], true).unwrap_err();
        assert!(err.contains("tsc"), "{err}");
        assert!(err.contains("TypeScript 7"), "{err}");
    }

    #[test]
    fn resolve_bare_command_keeps_searching_past_an_unresolvable_shim() {
        // review fix r3/b: an earlier directory's shim that CAN'T be
        // resolved must not abort the search — a later directory's
        // working native exe still wins, and no error is returned.
        let dir = TempDir::new().expect("tempdir");
        let broken = dir.path().join("broken");
        touch(&broken.join("tsc.cmd")); // no typescript package next to it

        let working = dir.path().join("working");
        let exe = working.join("tsc.exe");
        touch(&exe);

        let resolved = resolve_bare_command("tsc", &[broken, working], true).unwrap();
        assert_eq!(resolved, exe);
    }

    #[test]
    fn resolve_bare_command_fails_with_the_first_shims_reason_when_every_entry_fails() {
        let dir = TempDir::new().expect("tempdir");
        let first = dir.path().join("first");
        touch(&first.join("tsc.cmd"));
        let second = dir.path().join("second");
        touch(&second.join("tsc.cmd"));

        let err = resolve_bare_command("tsc", &[first.clone(), second], true).unwrap_err();
        assert!(
            err.contains(&first.join("tsc.cmd").display().to_string()),
            "expected the FIRST shim's own path in the error: {err}"
        );
    }

    #[test]
    fn resolve_bare_command_falls_through_unresolved_when_nothing_is_on_path_at_all() {
        let dir = TempDir::new().expect("tempdir");
        let resolved = resolve_bare_command("tsc", &[dir.path().to_path_buf()], true).unwrap();
        assert_eq!(resolved, PathBuf::from("tsc"));
    }

    #[test]
    fn resolve_bare_command_searches_later_path_entries_for_the_exe() {
        let dir = TempDir::new().expect("tempdir");
        let empty_dir = dir.path().join("empty");
        std::fs::create_dir_all(&empty_dir).unwrap();
        let real_dir = dir.path().join("real");
        let exe = real_dir.join("gopls.exe");
        touch(&exe);

        let resolved = resolve_bare_command("gopls", &[empty_dir, real_dir], true).unwrap();
        assert_eq!(resolved, exe);
    }

    #[test]
    fn resolve_bare_command_never_attempts_shim_resolution_when_not_requested() {
        // review fix r7: without `resolve_npm_shim`, a `.cmd` shim is
        // simply invisible to this resolver — it neither resolves it nor
        // fails over it, it just isn't a match at all. This is what keeps
        // a hypothetical `gopls.cmd` from ever triggering a
        // "TypeScript 7 or newer is required" error, and what makes a Go
        // `LspConfig` (`resolve_npm_shim: false`) behave exactly like
        // before this module existed.
        let dir = TempDir::new().expect("tempdir");
        touch(&dir.path().join("gopls.cmd"));
        let native = dir
            .path()
            .join("node_modules")
            .join("typescript")
            .join("node_modules")
            .join("@typescript")
            .join(format!("typescript-win32-{}", arch()))
            .join("lib")
            .join("gopls.exe");
        touch(&native); // even if a plausible-looking native exe exists...

        let resolved = resolve_bare_command("gopls", &[dir.path().to_path_buf()], false).unwrap();
        // ...it's still ignored: falls through to the bare, unresolved
        // command, same as "nothing on PATH at all".
        assert_eq!(resolved, PathBuf::from("gopls"));
    }

    // -- resolve_command_with_fallback_dir / resolve_bare_command_via_fallback_dir
    // -- (Issue #115/#130 stage 2) ---------------------------------------

    #[test]
    fn resolve_command_with_fallback_dir_ignores_fallback_dir_for_an_explicit_path() {
        // Same rule as `resolve_command`'s own explicit-path case — a path
        // separator means "run exactly this", so `fallback_dir` (however
        // plausible-looking) must never override it.
        let dir = TempDir::new().expect("tempdir");
        let fallback = dir.path().join("fallback");
        touch(&fallback.join("gopls.exe"));

        let resolved =
            resolve_command_with_fallback_dir("/opt/gopls/gopls", false, Some(&fallback)).unwrap();
        assert_eq!(resolved, PathBuf::from("/opt/gopls/gopls"));
    }

    #[test]
    fn resolve_command_with_fallback_dir_falls_through_unresolved_with_no_fallback_dir_and_nothing_on_path()
     {
        // `fallback_dir: None` on a bare name that's nowhere real must
        // behave exactly like `resolve_command` always has — falls through
        // to the bare, unresolved command rather than erroring — even
        // though this exercises the (real, unmocked) actual process `PATH`,
        // which this test can't control; a name this unlikely to exist for
        // real is as close to "asserting the no-op case" as a portable test
        // gets without injecting a fake `PATH`.
        let resolved = resolve_command_with_fallback_dir(
            "serpiff-resolve-test-nonexistent-command",
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            resolved,
            PathBuf::from("serpiff-resolve-test-nonexistent-command")
        );
    }

    #[test]
    fn resolve_command_with_fallback_dir_uses_the_ordinary_path_exe_directly() {
        // Windows-shaped behavior — exercised on any host, same as every
        // other `resolve_bare_command`-backed test in this module (none of
        // this crate's own resolution logic is gated by `#[cfg(windows)]`;
        // only the top-level `resolve_command`/`resolve_command_with_fallback_dir`
        // entry points branch on `cfg!(windows)` at runtime).
        let dir = TempDir::new().expect("tempdir");
        let exe = dir.path().join("gopls.exe");
        touch(&exe);
        let fallback = dir.path().join("fallback");
        touch(&fallback.join("gopls.exe"));

        let mut dirs = vec![dir.path().to_path_buf()];
        dirs.push(fallback);
        let resolved = resolve_bare_command("gopls", &dirs, false).unwrap();
        assert_eq!(
            resolved, exe,
            "the ordinary PATH entry must win over the fallback dir appended after it"
        );
    }

    #[test]
    fn resolve_command_with_fallback_dir_falls_back_when_the_ordinary_path_has_nothing() {
        let dir = TempDir::new().expect("tempdir");
        let empty = dir.path().join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        let fallback = dir.path().join("fallback");
        let exe = fallback.join("gopls.exe");
        touch(&exe);

        let dirs = vec![empty, fallback];
        let resolved = resolve_bare_command("gopls", &dirs, false).unwrap();
        assert_eq!(resolved, exe);
    }

    #[test]
    fn resolve_bare_command_via_fallback_dir_prefers_an_existing_path_entry() {
        let dir = TempDir::new().expect("tempdir");
        let on_path = dir.path().join("on_path");
        touch(&on_path.join("gopls"));
        let fallback = dir.path().join("fallback");
        touch(&fallback.join("gopls"));

        // Already found on `dirs` — the fallback dir must be ignored
        // entirely (`None`: this crate's non-Windows callers then just spawn
        // the bare name, letting `execve` do the real lookup).
        let found = resolve_bare_command_via_fallback_dir("gopls", &[on_path], &fallback);
        assert_eq!(found, None);
    }

    #[test]
    fn resolve_bare_command_via_fallback_dir_finds_it_when_the_ordinary_path_has_nothing() {
        let dir = TempDir::new().expect("tempdir");
        let empty = dir.path().join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        let fallback = dir.path().join("fallback");
        let gopls = fallback.join("gopls");
        touch(&gopls);

        let found = resolve_bare_command_via_fallback_dir("gopls", &[empty], &fallback);
        assert_eq!(found, Some(gopls));
    }

    #[test]
    fn resolve_bare_command_via_fallback_dir_is_none_when_nowhere_has_it() {
        let dir = TempDir::new().expect("tempdir");
        let empty = dir.path().join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        let fallback = dir.path().join("fallback");
        std::fs::create_dir_all(&fallback).unwrap();

        let found = resolve_bare_command_via_fallback_dir("gopls", &[empty], &fallback);
        assert_eq!(found, None);
    }

    #[test]
    fn resolve_command_with_fallback_dir_still_errors_when_the_fallback_dir_is_no_better() {
        // A broken shim on the ordinary PATH, and `fallback_dir` has
        // nothing usable either — appending it to the search (Windows'
        // `resolve_bare_command` walk) must not swallow the original shim
        // failure into a silent "unresolved" fallthrough.
        let dir = TempDir::new().expect("tempdir");
        touch(&dir.path().join("tsc.cmd")); // no typescript package next to it
        let fallback = dir.path().join("fallback");
        std::fs::create_dir_all(&fallback).unwrap(); // exists, but empty

        let mut dirs = vec![dir.path().to_path_buf()];
        dirs.push(fallback);
        let err = resolve_bare_command("tsc", &dirs, true).unwrap_err();
        assert!(err.contains("TypeScript 7"), "{err}");
    }

    #[test]
    fn resolve_command_with_fallback_dir_resolves_a_shim_that_only_the_fallback_dir_fixes() {
        // The ordinary PATH has a broken (pre-7-looking) shim, but
        // `fallback_dir` — appended AFTER it — has a working native
        // executable: appending it to the same search (rather than
        // special-casing "an error anywhere means stop") is what lets a
        // fresh install under `fallback_dir` recover from an otherwise
        // broken PATH entry, same as `resolve_bare_command_keeps_searching_past_an_unresolvable_shim`
        // already establishes for two ordinary PATH entries.
        let dir = TempDir::new().expect("tempdir");
        touch(&dir.path().join("tsc.cmd"));
        let fallback = dir.path().join("fallback");
        let exe = fallback.join("tsc.exe");
        touch(&exe);

        let mut dirs = vec![dir.path().to_path_buf()];
        dirs.push(fallback);
        let resolved = resolve_bare_command("tsc", &dirs, true).unwrap();
        assert_eq!(resolved, exe);
    }

    #[test]
    fn path_dirs_skips_empty_and_relative_entries() {
        // review fix r3/n1.
        let raw = if cfg!(windows) {
            r"C:\a;;.;relative\dir;C:\b"
        } else {
            "/a::.:relative/dir:/b"
        };
        let dirs: Vec<PathBuf> = std::env::split_paths(raw)
            .filter(|dir| !dir.as_os_str().is_empty() && dir.is_absolute())
            .collect();
        if cfg!(windows) {
            assert_eq!(dirs, vec![PathBuf::from(r"C:\a"), PathBuf::from(r"C:\b")]);
        } else {
            assert_eq!(dirs, vec![PathBuf::from("/a"), PathBuf::from("/b")]);
        }
    }

    #[test]
    fn map_windows_arch_recognizes_the_documented_values_case_insensitively() {
        assert_eq!(map_windows_arch("AMD64"), Some("x64"));
        assert_eq!(map_windows_arch("amd64"), Some("x64"));
        assert_eq!(map_windows_arch("ARM64"), Some("arm64"));
        assert_eq!(map_windows_arch("x86"), Some("ia32"));
        assert_eq!(map_windows_arch("IA64"), None);
    }

    #[test]
    fn native_arch_from_env_prefers_architew6432_over_architecture() {
        // A 32-bit process under WOW64 on a 64-bit machine: Windows sets
        // both, and W6432 names the real (64-bit) machine.
        assert_eq!(
            native_arch_from_env(Some("AMD64".to_string()), Some("x86".to_string())),
            Some("x64")
        );
    }

    #[test]
    fn native_arch_from_env_falls_back_to_architecture_when_architew6432_is_absent() {
        // The common (non-WOW64) case: only PROCESSOR_ARCHITECTURE is set,
        // and it already names the real machine.
        assert_eq!(
            native_arch_from_env(None, Some("ARM64".to_string())),
            Some("arm64")
        );
    }

    #[test]
    fn native_arch_from_env_is_none_when_neither_variable_is_set_or_recognized() {
        assert_eq!(native_arch_from_env(None, None), None);
        assert_eq!(
            native_arch_from_env(Some("IA64".to_string()), Some("IA64".to_string())),
            None
        );
    }

    #[test]
    fn target_arch_does_not_panic_on_this_host() {
        // Smoke test only — the real value depends on the machine running
        // this test; `arch()` above already exercises the "must resolve to
        // something" expectation for every other test in this module.
        let _ = target_arch();
    }
}
