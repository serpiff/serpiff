//! Drops cargo's build-script `link-search` directories from this process's
//! own `PATH` on Windows dev builds. docs/design.md §109 「開発用ビルドの
//! PATH」 has the full account (Issue #1657); this doc only summarizes it.
//!
//! Cargo adds, to the front of the child process's `PATH`, every
//! link-search directory a build script emits that sits inside the target
//! directory. `whisper-rs-sys` 0.15.0 alone adds roughly 130 of them (it
//! walks all of `out\build`), pushing `PATH` to about 20000 characters;
//! under a `PATH` that long, `cmd.exe` can no longer find even ordinary
//! commands (`git`, `npm`, …), which breaks the `.cmd` shims it runs
//! (Storybook's build, terminal shims) in dev builds only. Distributed
//! builds don't go through cargo at startup, so their `PATH` never has these
//! entries and `strip_build_dirs` removes nothing for them.
//!
//! serpiffd and the app each call `apply` once, at the very start of
//! `main`, before any other thread exists — fixing this process's own `PATH`
//! (not a child's) so that every PATH search this process does for itself
//! (language servers, `pwsh`, `sh.exe`, `tailscale.exe`) and every child it
//! spawns (terminals, `claude`, `git`) see the same, shortened `PATH`.

#[cfg(any(windows, test))]
use std::path::Path;

/// Removes, from `path`, every entry that is `exe_dir\build` itself or sits
/// strictly under it, and returns the rewritten `PATH` string together with
/// how many entries were removed.
///
/// Entries are compared by Windows path rules: case-insensitive, `/` and `\`
/// treated the same, and a trailing separator ignored — but a sibling
/// directory that merely starts with the same characters (`buildx\…`) is
/// kept, since it's a different directory, not a subdirectory of `build`
/// (see [`normalize`] for the exact rules). Order and duplicates among the
/// surviving entries are preserved exactly.
///
/// `exe_dir` is the running executable's own directory — see `apply`'s doc
/// for what that directory is for serpiffd and the app — so the directory
/// this removes is `target\debug\build`. `target\debug\deps` (test
/// binaries) and `target\debug` itself are untouched: they don't fall under
/// `…\build`.
#[cfg(any(windows, test))]
fn strip_build_dirs(path: &str, exe_dir: &Path) -> (String, usize) {
    let build_dir = normalize(&exe_dir.join("build").to_string_lossy());

    let mut kept = Vec::new();
    let mut removed = 0usize;
    for entry in path.split(';') {
        if is_under(entry, &build_dir) {
            removed += 1;
        } else {
            kept.push(entry);
        }
    }

    (kept.join(";"), removed)
}

/// Whether `entry` is `build_dir` itself or a strict subdirectory of it,
/// comparing by Windows path rules (see [`strip_build_dirs`]).
#[cfg(any(windows, test))]
fn is_under(entry: &str, build_dir: &str) -> bool {
    let entry = normalize(entry);
    if entry == *build_dir {
        return true;
    }
    match entry.strip_prefix(build_dir) {
        // A real subdirectory of `build_dir` has a separator right after it
        // strips off. `buildx\out` also starts with the characters
        // `build_dir` ends in, but strips down to `x\out` — no leading
        // separator, so it's correctly kept (a sibling, not a child).
        Some(rest) => rest.starts_with('\\'),
        None => false,
    }
}

/// Lowercases (Windows paths are case-insensitive), turns `/` into `\`,
/// drops a trailing `\`, and reads an extended-length prefix down to its
/// ordinary form (`\\?\c:\foo` -> `c:\foo`, `\\?\unc\server\share` ->
/// `\\server\share`) — [`std::env::current_exe`] sometimes returns one of
/// these and an ordinary `PATH` entry usually doesn't, so without this a
/// real match between the two would be missed. Together these make two
/// different spellings of the same directory compare equal.
#[cfg(any(windows, test))]
fn normalize(s: &str) -> String {
    let s = s.replace('/', "\\").to_lowercase();
    let s = match s.strip_prefix(r"\\?\unc\") {
        Some(rest) => format!(r"\\{rest}"),
        None => s.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(s),
    };
    s.strip_suffix('\\').map(str::to_string).unwrap_or(s)
}

/// Applies `strip_build_dirs` to this process's actual `PATH` environment
/// variable, using [`std::env::current_exe`]'s parent directory as
/// `exe_dir`. For `cargo run`'s serpiffd, `current_exe` is
/// `target\debug\serpiffd.exe`, and for `tauri dev`'s app it's
/// `target\debug\serpiff.exe` — either way `exe_dir` is `target\debug`, so
/// the directory `strip_build_dirs` removes is `target\debug\build`.
///
/// Returns 0, and leaves `PATH` untouched, in three cases: `PATH` isn't set
/// or isn't valid UTF-8 (left as it is rather than guessed at); reading
/// `current_exe()` failed; or it has no parent directory. `exe_dir` itself
/// does not have to be valid UTF-8 — `strip_build_dirs` only ever compares
/// it through [`std::path::Path::to_string_lossy`]. It also returns 0
/// without setting `PATH` when every surviving entry is empty (nothing left
/// is usable as a `PATH`, so there is nothing to remove either, as far as
/// the log is concerned).
///
/// # Safety
///
/// Calls [`std::env::set_var`], which edition 2024 marks `unsafe` because
/// it's unsound if another thread reads or writes the environment at the
/// same time. Callers must call this before spawning any other thread —
/// serpiffd and the app both do, at the very start of `main`.
#[cfg(windows)]
pub unsafe fn apply() -> usize {
    let Some(path) = std::env::var_os("PATH").and_then(|p| p.into_string().ok()) else {
        return 0;
    };
    let Ok(exe) = std::env::current_exe() else {
        return 0;
    };
    let Some(exe_dir) = exe.parent() else {
        return 0;
    };

    let (stripped, removed) = strip_build_dirs(&path, exe_dir);
    if removed == 0 {
        return 0;
    }
    // Every surviving entry is empty (`path` was only `build`-dir entries,
    // maybe with a stray `;`) — there is nothing usable to set `PATH` to
    // (an empty `PATH` would make nothing locatable at all, not even
    // `cmd.exe`), so leave it as it is and report 0 removed too, so the log
    // matches what actually happened.
    if stripped.split(';').all(str::is_empty) {
        return 0;
    }
    // SAFETY: per this function's own `# Safety` doc, the caller only calls
    // this before any other thread exists.
    unsafe { std::env::set_var("PATH", stripped) };
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_entries_under_build_dir() {
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        let path = concat!(
            r"C:\serpiff\target\debug\build\whisper-rs-sys-abc123\out\build\dir1;",
            r"C:\serpiff\target\debug\build\whisper-rs-sys-abc123\out\build\dir2;",
            r"C:\Windows\system32;",
            r"C:\serpiff\target\debug\deps;",
            r"C:\serpiff\target\debug",
        );
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 2);
        assert_eq!(
            result,
            concat!(
                r"C:\Windows\system32;",
                r"C:\serpiff\target\debug\deps;",
                r"C:\serpiff\target\debug",
            )
        );
    }

    #[test]
    fn removes_build_dir_itself() {
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        let path = concat!(r"C:\serpiff\target\debug\build;", r"C:\Windows\system32");
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 1);
        assert_eq!(result, r"C:\Windows\system32");
    }

    #[test]
    fn keeps_sibling_directory_with_similar_prefix() {
        // `buildx` is not `build`, and not a subdirectory of it.
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        let path = concat!(
            r"C:\serpiff\target\debug\buildx\out;",
            r"C:\Windows\system32",
        );
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 0);
        assert_eq!(result, path);
    }

    #[test]
    fn keeps_unrelated_entries_in_order() {
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        let path = concat!(
            r"C:\serpiff\target\debug\deps;",
            r"C:\serpiff\target\debug;",
            r"C:\Users\me\.rustup\toolchains\stable\lib;",
            r"C:\Windows\system32",
        );
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 0);
        assert_eq!(result, path);
    }

    #[test]
    fn case_and_separator_insensitive() {
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        // Mixed case, forward slashes, and a trailing separator.
        let path = "c:/SERPIFF/Target/Debug/BUILD/whisper-rs-sys/out/;C:\\Windows\\system32";
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 1);
        assert_eq!(result, r"C:\Windows\system32");
    }

    #[test]
    fn trailing_separator_on_a_path_entry_is_ignored() {
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        let path = concat!(r"C:\serpiff\target\debug\build\;", r"C:\Windows\system32");
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 1);
        assert_eq!(result, r"C:\Windows\system32");
    }

    #[test]
    fn empty_path_is_untouched() {
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        let (result, removed) = strip_build_dirs("", exe_dir);
        assert_eq!(removed, 0);
        assert_eq!(result, "");
    }

    #[test]
    fn no_build_dir_entries_leaves_path_unchanged() {
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        let path = r"C:\Windows\system32;C:\Windows";
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 0);
        assert_eq!(result, path);
    }

    #[test]
    fn empty_entries_and_a_trailing_separator_are_preserved() {
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        let path = r"a;;C:\serpiff\target\debug\build\x;b;";
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 1);
        assert_eq!(result, "a;;b;");
    }

    #[test]
    fn duplicate_entries_are_each_removed_or_each_kept() {
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        let path = concat!(
            r"C:\Windows\system32;",
            r"C:\serpiff\target\debug\build\dir;",
            r"C:\Windows\system32;",
            r"C:\serpiff\target\debug\build\dir",
        );
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 2);
        assert_eq!(result, r"C:\Windows\system32;C:\Windows\system32");
    }

    #[test]
    fn removes_only_the_build_dir_from_a_realistic_dev_path() {
        // The shape actually seen in a dev build's `PATH`: a whisper-rs-sys
        // `out\build` directory under `target\debug\build`, next to
        // `target\debug\deps` and `target\debug` itself, neither of which
        // is under `…\build`.
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        let path = concat!(
            r"C:\serpiff\target\debug\build\whisper-rs-sys-dea1cf79493d8101\out\build\CMakeFiles;",
            r"C:\serpiff\target\debug\deps;",
            r"C:\serpiff\target\debug",
        );
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 1);
        assert_eq!(
            result,
            concat!(r"C:\serpiff\target\debug\deps;", r"C:\serpiff\target\debug")
        );
    }

    #[test]
    fn extended_length_prefix_on_current_exes_side_still_matches() {
        // `current_exe()` sometimes comes back as an extended-length path
        // (`\\?\C:\...`); an ordinary `PATH` entry normally doesn't. Either
        // side having the prefix must still match the other.
        let exe_dir = Path::new(r"\\?\C:\serpiff\target\debug");
        let path = concat!(
            r"C:\serpiff\target\debug\build\whisper-rs-sys\out;",
            r"C:\Windows\system32",
        );
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 1);
        assert_eq!(result, r"C:\Windows\system32");
    }

    #[test]
    fn extended_length_prefix_on_a_path_entrys_side_still_matches() {
        // The other direction of the above: a plain `exe_dir`, but the
        // `PATH` entry itself carries the extended-length prefix.
        let exe_dir = Path::new(r"C:\serpiff\target\debug");
        let path = concat!(
            r"\\?\C:\serpiff\target\debug\build\whisper-rs-sys\out;",
            r"C:\Windows\system32",
        );
        let (result, removed) = strip_build_dirs(path, exe_dir);
        assert_eq!(removed, 1);
        assert_eq!(result, r"C:\Windows\system32");
    }

    #[test]
    fn unc_extended_length_prefix_normalizes_like_a_plain_unc_path() {
        assert_eq!(
            normalize(r"\\?\UNC\server\share\build"),
            normalize(r"\\server\share\build"),
        );
    }
}
