//! Resolving the install TOOLS themselves (`go`/`npm` — Issue #130 stage 2;
//! `rustup` — Issue #164) to something actually spawnable, as one function
//! shared by every place that needs to run one: `GET
//! /api/lsp/{lang}/install-plan`'s own tool probe
//! (`routes::lsp_install::probe_tool`), `serpiff-core`'s `go env`/`npm
//! prefix -g` install-target-dir lookup (`core::lsp::install` — `rustup`
//! never goes through this path, since its own target dir needs no
//! subprocess at all, see that module's own doc), and the real `POST
//! /api/lsp/{lang}/install` run: the tool's `path` shown to the reader
//! (`install-plan`'s `tool.path`) and the tool actually spawned are the
//! exact SAME resolution, not two separate ones (a `which`-style walk for
//! display, and a bare-name spawn for real) that could in principle
//! disagree — on every platform, including Unix, where a bare name would
//! otherwise be left for the OS's own `execve` to resolve invisibly (see
//! [`resolve_unix_bare`]).
//!
//! `go`/`rustup` are plain, ordinary executables — [`resolve_go_command`]/
//! [`resolve_rustup_command`] resolve them to an absolute path (no
//! fallback directory of their own: an install TOOL's location has
//! nothing to do with `core::lsp::LspManager::install_target_dir`, which
//! is about where the LANGUAGE SERVER ends up, not where `go`/`npm`/
//! `rustup` themselves live).
//!
//! `npm` needs more care on Windows. A normal global Node.js install (and
//! nvm-for-windows) ship npm's launcher as `npm.cmd`, a batch file; Volta's
//! own shims are the one common exception, a native `npm.exe` (handled by
//! [`resolve_npm_command_windows`]'s own `.exe` check first). For the
//! `.cmd` case, `Command::new("npm")` never even reaches it: Windows'
//! `CreateProcess`, given a bare, extension-less program name, resolves it
//! against `PATH` by trying `<name>.exe` there — NOT the rest of
//! `PATHEXT` — so it reports `npm.exe` not found and gives up without ever
//! noticing the `npm.cmd` sitting right there (measured, 2026-09-27).
//! [`resolve_npm_command_windows`] resolves around this the same way
//! [`crate::resolve`]'s own TypeScript-shim resolution does: once
//! `npm.cmd`'s directory is found on `PATH`, it finds the `node.exe` a
//! real Node.js install ships right next to it, and `npm`'s own JS entry
//! point (`node_modules/npm/bin/npm-cli.js`, also right there), and
//! returns `node.exe npm-cli.js` as the thing to actually run — no shell
//! involved. On every other platform `npm` itself is a directly executable
//! script (`execve`s node internally), so only [`resolve_unix_bare`]'s own
//! plain `PATH` walk is needed, same as for `go`.

use std::path::PathBuf;

use crate::resolve::{path_dirs, resolve_command_with_fallback_dir};

/// One resolved install tool (`go`/`npm`) — [`ToolCommand::command`] is
/// what every caller (a `--version` probe, `go env`/`npm prefix -g`, the
/// real `install_command`) spawns; [`ToolCommand::program`] is also what
/// `install-plan`'s `tool.path` shows the reader, so the two can never
/// disagree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCommand {
    /// The actual executable to spawn — `go`'s own resolved path, or (on
    /// Windows) `npm`'s own `node.exe`.
    pub program: PathBuf,
    /// Arguments that must come BEFORE the caller's own — empty for `go`
    /// and for `npm` on every platform but Windows, where it's exactly one
    /// argument: the absolute path to `npm-cli.js`.
    pub leading_args: Vec<String>,
}

impl ToolCommand {
    /// A [`crate::process::tokio_command`] for [`ToolCommand::program`],
    /// with [`ToolCommand::leading_args`] already applied — the caller only
    /// adds its OWN arguments (`--version`, `env`, `GOBIN`, `i`, `-g`,
    /// `typescript`, ...).
    pub fn command(&self) -> tokio::process::Command {
        let mut command = crate::process::tokio_command(&self.program);
        command.args(&self.leading_args);
        command
    }
}

/// Resolves `tool` (`"go"`/`"npm"`/`"rustup"`/`"dotnet"`/`"uv"`/`"cargo"`) to a [`ToolCommand`]. `Err`
/// when it can't be found/resolved at all (the tool genuinely isn't
/// usable) — never fails for an unrecognized `tool` name in a way a caller
/// could mistake for "not found": [`crate::LspLanguage::install_tool`]
/// (this crate doesn't depend on `serpiff-core`, so that's named only in
/// this doc comment) only ever produces `"go"`/`"npm"`/`"rustup"`/`"dotnet"`/`"uv"`/`"cargo"`, so an
/// unrecognized name here would be this crate's own bug, not a runtime
/// condition — reported as `Err` all the same rather than a `panic!`,
/// since a caller (a route handler) should still turn it into a normal
/// "couldn't resolve" answer rather than crash the request.
pub fn resolve_tool_command(tool: &str) -> Result<ToolCommand, String> {
    match tool {
        "go" => resolve_go_command(),
        "npm" => resolve_npm_command(),
        "rustup" => resolve_rustup_command(),
        "dotnet" => resolve_dotnet_command(),
        "uv" => resolve_uv_command(),
        "cargo" => resolve_cargo_command(),
        other => Err(format!("unknown install tool `{other}`")),
    }
}

fn resolve_go_command() -> Result<ToolCommand, String> {
    if !cfg!(windows) {
        return Ok(resolve_unix_bare("go"));
    }
    let program = resolve_command_with_fallback_dir("go", false, None)?;
    Ok(ToolCommand {
        program,
        leading_args: Vec::new(),
    })
}

fn resolve_npm_command() -> Result<ToolCommand, String> {
    if !cfg!(windows) {
        return Ok(resolve_unix_bare("npm"));
    }
    resolve_npm_command_windows(&path_dirs())
}

/// Resolves a plain PATH-installed package manager other than `npm`
/// (`pnpm`/`yarn`/`bun` — docs/design.md §21 "install", Issue #161 review
/// "m4") to a spawnable [`ToolCommand`]. Unlike `npm`'s own
/// [`resolve_npm_command_windows`], these three need no `node.exe`+entry-
/// script indirection: each ships as an ordinary executable — a native
/// `.exe` (`bun.exe`, and `pnpm.exe`/`yarn.exe` when installed via
/// `corepack`/a native installer), or (a global npm-style install) a
/// `.cmd` batch-file shim, which — once given its FULL, extension-
/// qualified path — `std::process::Command` on Windows runs correctly by
/// itself (its own documented `cmd.exe /c` handling for a `.bat`/`.cmd`
/// target; this module's own doc explains why the same isn't true for a
/// bare, extension-less name). So all this needs to do, unlike
/// [`resolve_npm_command_windows`], is find that one file — no fallback
/// `node.exe` search, no `-cli.js` entry point.
///
/// Infallible, like [`resolve_unix_bare`]: falls back to the bare `name`
/// (unresolved) when nothing is found in any [`path_dirs`] entry, the same
/// "let the spawn itself fail and report the plain name" contract every
/// other resolver in this crate has for a name that simply isn't
/// installed.
pub fn resolve_plain_tool_command(name: &str) -> ToolCommand {
    if !cfg!(windows) {
        return resolve_unix_bare(name);
    }
    resolve_plain_tool_command_windows(name, &path_dirs())
}

/// [`resolve_plain_tool_command`]'s Windows-shaped logic, over an explicit
/// `dirs` list — same reasoning as [`resolve_npm_command_windows`]'s own
/// split (this crate's tests run on any host, not only a real Windows
/// machine — docs/design.md §1 "共通ルール（Rust）").
///
/// Walks `dirs` OUTER, trying every extension at each one before moving to
/// the next directory (review "b3") — the same order real Windows `PATH`
/// resolution uses (see [`crate::resolve::resolve_bare_command`], which
/// this mirrors), and the order that actually matters: an earlier
/// directory's `.cmd` shim must win over a LATER directory's native
/// `.exe`, the same way it would if this just ran `Command::new(name)` and
/// let `CreateProcess` search `PATH` itself (module doc: it can't, for a
/// bare name, which is the whole reason this function exists — but the
/// search order it WOULD have used is still the one to match). The
/// earlier, wrong version of this checked every directory for `.exe`
/// first, then every directory for `.cmd` — silently preferring a LATER
/// directory's `.exe` over an EARLIER one's `.cmd`, backwards from real
/// `PATH` precedence.
fn resolve_plain_tool_command_windows(name: &str, dirs: &[PathBuf]) -> ToolCommand {
    for dir in dirs {
        for ext in ["exe", "cmd"] {
            let candidate = dir.join(format!("{name}.{ext}"));
            if candidate.is_file() {
                return ToolCommand {
                    program: candidate,
                    leading_args: Vec::new(),
                };
            }
        }
    }
    ToolCommand {
        program: PathBuf::from(name),
        leading_args: Vec::new(),
    }
}

/// `rustup` (Issue #164, `POST /api/lsp/rust/install`'s own `rustup
/// component add rust-analyzer`) — a plain, ordinary executable on every
/// platform including Windows (unlike `npm`, it ships a native
/// `rustup.exe`, no batch-file shim to work around), so this mirrors
/// [`resolve_go_command`] exactly rather than needing anything like
/// [`resolve_npm_command_windows`].
fn resolve_rustup_command() -> Result<ToolCommand, String> {
    if !cfg!(windows) {
        return Ok(resolve_unix_bare("rustup"));
    }
    let program = resolve_command_with_fallback_dir("rustup", false, None)?;
    Ok(ToolCommand {
        program,
        leading_args: Vec::new(),
    })
}

/// `dotnet` (Issue #335, `POST /api/lsp/csharp/install`'s own `dotnet tool
/// install --global roslyn-language-server --prerelease`) — a native
/// `dotnet.exe` on Windows, like `rustup`, so this mirrors
/// [`resolve_rustup_command`].
fn resolve_dotnet_command() -> Result<ToolCommand, String> {
    if !cfg!(windows) {
        return Ok(resolve_unix_bare("dotnet"));
    }
    let program = resolve_command_with_fallback_dir("dotnet", false, None)?;
    Ok(ToolCommand {
        program,
        leading_args: Vec::new(),
    })
}

/// `uv` (Issue #333, `POST /api/lsp/python/install`'s own `uv tool install
/// ty@latest`) — a native `uv.exe` on Windows, like `rustup`, so this mirrors
/// [`resolve_rustup_command`].
fn resolve_uv_command() -> Result<ToolCommand, String> {
    if !cfg!(windows) {
        return Ok(resolve_unix_bare("uv"));
    }
    let program = resolve_command_with_fallback_dir("uv", false, None)?;
    Ok(ToolCommand {
        program,
        leading_args: Vec::new(),
    })
}

/// `cargo` (Issue #423, `POST /api/lsp/perl/install`'s own `cargo install
/// --locked perl-lsp`) — a native `cargo.exe` on Windows, like `rustup`, so
/// this mirrors [`resolve_rustup_command`].
fn resolve_cargo_command() -> Result<ToolCommand, String> {
    if !cfg!(windows) {
        return Ok(resolve_unix_bare("cargo"));
    }
    let program = resolve_command_with_fallback_dir("cargo", false, None)?;
    Ok(ToolCommand {
        program,
        leading_args: Vec::new(),
    })
}

/// Resolves `command` (`"go"`/`"npm"`) to a full path on every non-Windows
/// platform, by walking [`path_dirs`] directly — the display path
/// (`install-plan`'s `tool.path`) and the spawned program are the exact
/// same resolved value this way, rather than leaving a bare name for the
/// OS's own `execve` to resolve invisibly at spawn time (this module's own
/// doc). Falls through to the bare `command`, unresolved, if it isn't
/// found in any `PATH` directory — the same "let the spawn itself fail and
/// report the plain name" contract every other resolver in this crate has
/// for a name that simply isn't installed.
fn resolve_unix_bare(command: &str) -> ToolCommand {
    resolve_unix_bare_in(command, &path_dirs())
}

/// [`resolve_unix_bare`]'s actual search, over an explicit `dirs` list —
/// same reasoning as [`resolve_npm_command_windows`]'s own split, so this
/// crate's tests can exercise it on any host, not only a real Unix machine
/// with a real `PATH`.
fn resolve_unix_bare_in(command: &str, dirs: &[PathBuf]) -> ToolCommand {
    let program = dirs
        .iter()
        .map(|dir| dir.join(command))
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| PathBuf::from(command));
    ToolCommand {
        program,
        leading_args: Vec::new(),
    }
}

/// [`resolve_npm_command`]'s Windows-shaped logic, over an explicit `dirs`
/// list — same reasoning as [`crate::resolve::resolve_bare_command`]'s own
/// split, so this crate's tests can exercise it on any host, not only a
/// real Windows machine with a real `PATH` (docs/design.md §1 "共通ルール
/// （Rust）").
///
/// Walks `dirs` in order; in each one, an `npm.exe` wins immediately if
/// present (Volta's own shims are a native launcher, not a `.cmd` batch
/// file — nothing further to resolve around, this module's own doc).
/// Otherwise, an `npm.cmd` in that SAME directory (a real global Node.js
/// install's own directory, where `node.exe` and
/// `node_modules/npm/bin/npm-cli.js` are expected right alongside it) is
/// tried next; if `node.exe` isn't there too, falls back to the first
/// `node.exe` found anywhere else in `dirs` (a `npm.cmd` from one install
/// shadowed by a DIFFERENT Node install's own `node.exe` earlier in
/// `PATH`, however unlikely, still works). Keeps searching past an
/// `npm.cmd` that doesn't have a resolvable `npm-cli.js` next to it (a
/// broken/unusual layout) rather than giving up on the first one — same
/// "don't let one bad PATH entry hide a working one later" rule
/// [`crate::resolve::resolve_bare_command`] already follows.
fn resolve_npm_command_windows(dirs: &[PathBuf]) -> Result<ToolCommand, String> {
    for dir in dirs {
        let exe = dir.join("npm.exe");
        if exe.is_file() {
            return Ok(ToolCommand {
                program: exe,
                leading_args: Vec::new(),
            });
        }
        let shim = dir.join("npm.cmd");
        if !shim.is_file() {
            continue;
        }
        let node_exe = dir.join("node.exe");
        let node_exe = if node_exe.is_file() {
            node_exe
        } else {
            match dirs.iter().find_map(|d| {
                let candidate = d.join("node.exe");
                candidate.is_file().then_some(candidate)
            }) {
                Some(found) => found,
                None => continue,
            }
        };
        let cli = dir
            .join("node_modules")
            .join("npm")
            .join("bin")
            .join("npm-cli.js");
        if !cli.is_file() {
            continue;
        }
        return Ok(ToolCommand {
            program: node_exe,
            leading_args: vec![cli.to_string_lossy().into_owned()],
        });
    }
    Err(
        "could not resolve `npm` (looked for a native `npm.exe` on PATH, and for `npm.cmd` \
         alongside a working `node.exe` + `node_modules/npm/bin/npm-cli.js`)"
            .to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    use tempfile::TempDir;

    fn touch(path: &std::path::Path) {
        std::fs::create_dir_all(path.parent().unwrap()).expect("mkdir -p");
        std::fs::write(path, b"").expect("write");
    }

    #[test]
    fn resolve_tool_command_rejects_an_unknown_tool() {
        assert!(resolve_tool_command("yarn").is_err());
    }

    #[test]
    fn resolve_tool_command_knows_uv() {
        // Unix resolves a bare name to itself when it is not on PATH; Windows
        // may report it as missing. Either way `uv` is not "unknown".
        if let Err(reason) = resolve_tool_command("uv") {
            assert!(!reason.contains("unknown install tool"), "{reason}");
        }
    }

    // -- resolve_unix_bare (review fix "d1") -------------------------------

    #[test]
    fn resolve_unix_bare_resolves_to_the_full_path_it_finds() {
        let dir = TempDir::new().expect("tempdir");
        let go = dir.path().join("go");
        touch(&go);

        let resolved = resolve_unix_bare_in("go", &[dir.path().to_path_buf()]);
        assert_eq!(resolved.program, go);
        assert!(resolved.leading_args.is_empty());
    }

    #[test]
    fn resolve_unix_bare_falls_through_to_the_bare_name_when_not_found() {
        let dir = TempDir::new().expect("tempdir");
        let resolved = resolve_unix_bare_in("go", &[dir.path().to_path_buf()]);
        assert_eq!(resolved.program, PathBuf::from("go"));
    }

    #[test]
    fn resolve_unix_bare_prefers_an_earlier_path_entry() {
        let dir = TempDir::new().expect("tempdir");
        let earlier = dir.path().join("earlier");
        let earlier_go = earlier.join("go");
        touch(&earlier_go);
        let later = dir.path().join("later");
        touch(&later.join("go"));

        let resolved = resolve_unix_bare_in("go", &[earlier, later]);
        assert_eq!(resolved.program, earlier_go);
    }

    // -- resolve_npm_command_windows: Volta's native npm.exe (review fix "c2") --

    #[test]
    fn resolve_npm_command_windows_prefers_a_native_npm_exe_over_a_cmd_shim() {
        // Volta's own shims are a native launcher, not a `.cmd` batch file
        // — no `node.exe`/`npm-cli.js` indirection needed at all.
        let dir = TempDir::new().expect("tempdir");
        let volta_dir = dir.path().join("volta");
        let npm_exe = volta_dir.join("npm.exe");
        touch(&npm_exe);

        let resolved = resolve_npm_command_windows(std::slice::from_ref(&volta_dir)).unwrap();
        assert_eq!(resolved.program, npm_exe);
        assert!(resolved.leading_args.is_empty());
    }

    #[test]
    fn resolve_npm_command_windows_finds_node_and_cli_next_to_the_shim() {
        let dir = TempDir::new().expect("tempdir");
        let node_dir = dir.path().join("nodejs");
        touch(&node_dir.join("npm.cmd"));
        touch(&node_dir.join("node.exe"));
        let cli = node_dir
            .join("node_modules")
            .join("npm")
            .join("bin")
            .join("npm-cli.js");
        touch(&cli);

        let resolved = resolve_npm_command_windows(std::slice::from_ref(&node_dir)).unwrap();
        assert_eq!(resolved.program, node_dir.join("node.exe"));
        assert_eq!(
            resolved.leading_args,
            vec![cli.to_string_lossy().into_owned()]
        );
    }

    #[test]
    fn resolve_npm_command_windows_falls_back_to_a_node_exe_found_elsewhere_on_path() {
        let dir = TempDir::new().expect("tempdir");
        let npm_dir = dir.path().join("npm-only");
        touch(&npm_dir.join("npm.cmd"));
        let cli = npm_dir
            .join("node_modules")
            .join("npm")
            .join("bin")
            .join("npm-cli.js");
        touch(&cli);
        let node_dir = dir.path().join("node-only");
        let node_exe = node_dir.join("node.exe");
        touch(&node_exe);

        let resolved = resolve_npm_command_windows(&[npm_dir, node_dir]).unwrap();
        assert_eq!(resolved.program, node_exe);
    }

    #[test]
    fn resolve_npm_command_windows_keeps_searching_past_a_shim_with_no_usable_cli() {
        let dir = TempDir::new().expect("tempdir");
        let broken = dir.path().join("broken");
        touch(&broken.join("npm.cmd"));
        touch(&broken.join("node.exe")); // node is there, but no npm-cli.js

        let working = dir.path().join("working");
        touch(&working.join("npm.cmd"));
        touch(&working.join("node.exe"));
        let cli = working
            .join("node_modules")
            .join("npm")
            .join("bin")
            .join("npm-cli.js");
        touch(&cli);

        let resolved = resolve_npm_command_windows(&[broken, working.clone()]).unwrap();
        assert_eq!(resolved.program, working.join("node.exe"));
    }

    #[test]
    fn resolve_npm_command_windows_fails_clearly_when_nothing_resolves() {
        let dir = TempDir::new().expect("tempdir");
        let err = resolve_npm_command_windows(&[dir.path().to_path_buf()]).unwrap_err();
        assert!(err.contains("npm"), "{err}");
    }

    // -- resolve_plain_tool_command_windows (pnpm/yarn/bun, review "m4") --

    #[test]
    fn resolve_plain_tool_command_windows_prefers_a_native_exe() {
        let dir = TempDir::new().expect("tempdir");
        let bun_exe = dir.path().join("bun.exe");
        touch(&bun_exe);
        touch(&dir.path().join("bun.cmd"));

        let resolved = resolve_plain_tool_command_windows(
            "bun",
            std::slice::from_ref(&dir.path().to_path_buf()),
        );
        assert_eq!(resolved.program, bun_exe);
        assert!(resolved.leading_args.is_empty());
    }

    #[test]
    fn resolve_plain_tool_command_windows_falls_back_to_a_cmd_shim() {
        let dir = TempDir::new().expect("tempdir");
        let pnpm_cmd = dir.path().join("pnpm.cmd");
        touch(&pnpm_cmd);

        let resolved = resolve_plain_tool_command_windows(
            "pnpm",
            std::slice::from_ref(&dir.path().to_path_buf()),
        );
        assert_eq!(resolved.program, pnpm_cmd);
        assert!(resolved.leading_args.is_empty());
    }

    #[test]
    fn resolve_plain_tool_command_windows_prefers_an_earlier_path_entry() {
        let dir = TempDir::new().expect("tempdir");
        let earlier = dir.path().join("earlier");
        let earlier_yarn = earlier.join("yarn.cmd");
        touch(&earlier_yarn);
        let later = dir.path().join("later");
        touch(&later.join("yarn.cmd"));

        let resolved = resolve_plain_tool_command_windows("yarn", &[earlier, later]);
        assert_eq!(resolved.program, earlier_yarn);
    }

    /// Review "b3": the earlier (WRONG) version of this function checked
    /// every `dirs` entry for a `.exe` first, then every entry for `.cmd` —
    /// so a LATER directory's native `.exe` would win over an EARLIER
    /// directory's `.cmd` shim, backwards from real `PATH` precedence
    /// (which never looks past the first directory that has ANY match).
    #[test]
    fn resolve_plain_tool_command_windows_prefers_an_earlier_directorys_cmd_over_a_later_directorys_exe()
     {
        let dir = TempDir::new().expect("tempdir");
        let earlier = dir.path().join("earlier");
        let earlier_pnpm_cmd = earlier.join("pnpm.cmd");
        touch(&earlier_pnpm_cmd);
        let later = dir.path().join("later");
        touch(&later.join("pnpm.exe"));

        let resolved = resolve_plain_tool_command_windows("pnpm", &[earlier, later]);
        assert_eq!(resolved.program, earlier_pnpm_cmd);
    }

    #[test]
    fn resolve_plain_tool_command_windows_falls_back_to_the_bare_name_when_not_found() {
        let dir = TempDir::new().expect("tempdir");
        let resolved = resolve_plain_tool_command_windows(
            "pnpm",
            std::slice::from_ref(&dir.path().to_path_buf()),
        );
        assert_eq!(resolved.program, PathBuf::from("pnpm"));
    }

    #[test]
    fn tool_command_applies_leading_args_before_the_callers_own() {
        let cmd = ToolCommand {
            program: PathBuf::from("node.exe"),
            leading_args: vec!["cli.js".to_string()],
        };
        let mut command = cmd.command();
        command.arg("--version");
        // `std::process::Command`/`tokio::process::Command` don't expose
        // their own accumulated args for inspection, so this only checks
        // the command builds without panicking and `get_program`/
        // `get_args` (std's own introspection, present on both) agree with
        // what was actually configured.
        assert_eq!(command.as_std().get_program(), "node.exe");
        let args: Vec<_> = command.as_std().get_args().collect();
        assert_eq!(args, vec!["cli.js", "--version"]);
    }
}
