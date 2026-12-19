//! Writes the Chrome extension out of the app (docs/design.md §37 「配布」).
//!
//! `build.rs` embeds `integrations/chrome/` (without `tests/` and `README*.md`); every launch
//! brings `<dirs.data>/chrome-extension/` in line with it. The extension is installed from the
//! Chrome Web Store now; the export stays so that people who already loaded the folder with
//! "Load unpacked" keep getting updates. The folder is never replaced as a whole (Chrome starting in between
//! would find no extension): only files whose bytes differ are rewritten, each through a temp
//! file + rename, and files the app doesn't ship are removed. Nothing here is fatal: callers log
//! the error and carry on.

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serpiff_core::config::Dirs;

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/chrome_extension_files.rs"));
}

/// The folder name under `<dirs.data>`.
const DIR_NAME: &str = "chrome-extension";

/// Temp files are named `TEMP_PREFIX` + the file name. No file of the extension starts with a
/// dot-prefixed name like this, so a temp file left by a crashed run is "not embedded" and the
/// removal pass deletes it.
const TEMP_PREFIX: &str = ".serpiff-tmp-";

/// What an export changed.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    /// Files created or rewritten.
    pub written: usize,
    /// Files or folders removed from the destination (a folder counts once).
    pub removed: usize,
}

/// Where the extension is written.
fn destination(dirs: &Dirs) -> PathBuf {
    dirs.data.join(DIR_NAME)
}

/// Brings the destination in line with the embedded files, logging the outcome.
pub fn export_logged(dirs: &Dirs) -> io::Result<()> {
    let dest = destination(dirs);
    match export(&dest, embedded::FILES) {
        Ok(report) => {
            tracing::info!(
                dest = %dest.display(),
                written = report.written,
                removed = report.removed,
                "exported the Chrome extension"
            );
            Ok(())
        }
        Err(e) => {
            tracing::error!(error = %e, dest = %dest.display(), "failed to export the Chrome extension");
            Err(e)
        }
    }
}

/// Makes `dest` hold exactly `files` (relative paths with `/`, and their bytes). `dest` itself
/// must be a real directory or missing: a symlink or a file there is refused, and nothing outside
/// `dest` is ever touched (symlinks inside it are removed as links, never followed).
fn export(dest: &Path, files: &[(&str, &[u8])]) -> io::Result<Report> {
    match fs::symlink_metadata(dest) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return Err(io::Error::other(
                "the destination exists and is not a plain directory (a symlink or a file)",
            ));
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => fs::create_dir_all(dest)?,
        Err(e) => return Err(e),
    }

    let mut report = Report::default();
    let mut expected_files: HashSet<PathBuf> = HashSet::new();
    let mut expected_dirs: HashSet<PathBuf> = HashSet::new();
    // Keep going after a failure on one file so the rest still gets updated; report the first.
    let mut first_error: Option<io::Error> = None;
    for (rel, bytes) in files {
        let rel_path: PathBuf = rel.split('/').collect();
        for ancestor in rel_path.ancestors().skip(1) {
            if !ancestor.as_os_str().is_empty() {
                expected_dirs.insert(ancestor.to_path_buf());
            }
        }
        expected_files.insert(rel_path.clone());
        match write_file(dest, &rel_path, bytes) {
            Ok(true) => report.written += 1,
            Ok(false) => {}
            Err(e) => {
                tracing::warn!(error = %e, file = rel, "failed to write a Chrome extension file");
                first_error.get_or_insert(e);
            }
        }
    }
    remove_unexpected(
        dest,
        Path::new(""),
        &expected_files,
        &expected_dirs,
        &mut report,
        &mut first_error,
    );
    match first_error {
        Some(e) => Err(e),
        None => Ok(report),
    }
}

/// Writes `dest/rel` unless it already has `bytes`. Returns whether it wrote.
fn write_file(dest: &Path, rel: &Path, bytes: &[u8]) -> io::Result<bool> {
    // Every folder on the way must be a real directory; a file or a symlink in its place goes.
    let mut dir = dest.to_path_buf();
    if let Some(parent) = rel.parent() {
        for part in parent.components() {
            dir.push(part);
            match fs::symlink_metadata(&dir) {
                Ok(meta) if meta.is_dir() => {}
                Ok(_) => {
                    fs::remove_file(&dir)?;
                    fs::create_dir(&dir)?;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => fs::create_dir(&dir)?,
                Err(e) => return Err(e),
            }
        }
    }
    let target = dest.join(rel);
    match fs::symlink_metadata(&target) {
        Ok(meta) if meta.is_file() => {
            if meta.len() == bytes.len() as u64 && fs::read(&target)? == bytes {
                return Ok(false);
            }
        }
        // A folder or a symlink where a file belongs: rename can't replace a folder.
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(&target)?,
        Ok(_) => fs::remove_file(&target)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let name = rel.file_name().expect("embedded paths name a file");
    let mut temp_name = std::ffi::OsString::from(TEMP_PREFIX);
    temp_name.push(name);
    let temp = dir.join(temp_name);
    // A leftover temp name may be a symlink (to anywhere): drop it, then create the file anew
    // (`create_new` refuses to follow a link that appears in between).
    match fs::remove_file(&temp) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let result = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .and_then(|mut f| io::Write::write_all(&mut f, bytes))
        .and_then(|()| fs::rename(&temp, &target));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result.map(|()| true)
}

/// Removes what is in `dest/rel` and not expected. `symlink`s are removed as links; a folder
/// that isn't expected is removed whole (`remove_dir_all` doesn't follow links either). A failure
/// is logged and kept in `first_error` (if empty); the rest is still cleaned.
fn remove_unexpected(
    dest: &Path,
    rel: &Path,
    expected_files: &HashSet<PathBuf>,
    expected_dirs: &HashSet<PathBuf>,
    report: &mut Report,
    first_error: &mut Option<io::Error>,
) {
    let entries = match fs::read_dir(dest.join(rel)) {
        Ok(entries) => entries,
        Err(e) => {
            tracing::warn!(error = %e, dir = %rel.display(), "failed to list the Chrome extension folder");
            first_error.get_or_insert(e);
            return;
        }
    };
    for entry in entries {
        let result = (|| -> io::Result<()> {
            let entry = entry?;
            let entry_rel = rel.join(entry.file_name());
            let file_type = entry.file_type()?;
            let path = dest.join(&entry_rel);
            if file_type.is_dir() {
                if expected_dirs.contains(&entry_rel) {
                    remove_unexpected(
                        dest,
                        &entry_rel,
                        expected_files,
                        expected_dirs,
                        report,
                        first_error,
                    );
                } else {
                    fs::remove_dir_all(&path)?;
                    report.removed += 1;
                }
            } else if file_type.is_file() && expected_files.contains(&entry_rel) {
                // Kept.
            } else {
                // A stray file, a leftover temp file, or any symlink.
                fs::remove_file(&path)?;
                report.removed += 1;
            }
            Ok(())
        })();
        if let Err(e) = result {
            tracing::warn!(error = %e, "failed to remove a stray entry of the Chrome extension folder");
            first_error.get_or_insert(e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILES: &[(&str, &[u8])] = &[
        ("manifest.json", b"{}"),
        ("_locales/en/messages.json", b"en"),
        ("_locales/ja/messages.json", b"ja"),
        ("icons/16.png", b"png"),
    ];

    fn read(dest: &Path, rel: &str) -> Vec<u8> {
        fs::read(dest.join(rel)).unwrap()
    }

    #[test]
    fn fresh_export_writes_everything_including_nested_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("a/chrome-extension");
        let report = export(&dest, FILES).unwrap();
        assert_eq!(
            report,
            Report {
                written: 4,
                removed: 0
            }
        );
        for (rel, bytes) in FILES {
            assert_eq!(read(&dest, rel), *bytes);
        }
    }

    #[test]
    fn second_export_changes_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("ext");
        export(&dest, FILES).unwrap();
        let before = fs::metadata(dest.join("manifest.json"))
            .unwrap()
            .modified()
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        assert_eq!(export(&dest, FILES).unwrap(), Report::default());
        let after = fs::metadata(dest.join("manifest.json"))
            .unwrap()
            .modified()
            .unwrap();
        assert_eq!(before, after);
    }

    #[test]
    fn changed_content_is_rewritten_and_nothing_else() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("ext");
        export(&dest, FILES).unwrap();
        fs::write(dest.join("manifest.json"), b"old").unwrap();
        assert_eq!(
            export(&dest, FILES).unwrap(),
            Report {
                written: 1,
                removed: 0
            }
        );
        assert_eq!(read(&dest, "manifest.json"), b"{}");
        // The same length but different bytes is caught too.
        fs::write(dest.join("manifest.json"), b"[]").unwrap();
        assert_eq!(export(&dest, FILES).unwrap().written, 1);
        assert_eq!(read(&dest, "manifest.json"), b"{}");
    }

    #[test]
    fn extra_files_dirs_and_leftover_temp_files_are_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("ext");
        export(&dest, FILES).unwrap();
        fs::write(dest.join("stray.txt"), b"x").unwrap();
        fs::write(dest.join(format!("{TEMP_PREFIX}manifest.json")), b"x").unwrap();
        fs::write(dest.join("icons/extra.png"), b"x").unwrap();
        fs::create_dir_all(dest.join("old/deeper")).unwrap();
        fs::write(dest.join("old/deeper/f"), b"x").unwrap();
        fs::create_dir(dest.join("empty")).unwrap();
        let report = export(&dest, FILES).unwrap();
        assert_eq!(
            report,
            Report {
                written: 0,
                removed: 5
            }
        );
        assert!(!dest.join("stray.txt").exists());
        assert!(!dest.join("icons/extra.png").exists());
        assert!(!dest.join("old").exists());
        assert!(!dest.join("empty").exists());
        assert_eq!(read(&dest, "icons/16.png"), b"png");
    }

    #[test]
    fn a_file_or_dir_in_the_place_of_the_other_is_fixed() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("ext");
        fs::create_dir_all(dest.join("manifest.json/inner")).unwrap();
        fs::write(dest.join("icons"), b"a file").unwrap();
        export(&dest, FILES).unwrap();
        assert_eq!(read(&dest, "manifest.json"), b"{}");
        assert_eq!(read(&dest, "icons/16.png"), b"png");
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_inside_are_removed_without_touching_their_targets() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep.txt"), b"keep").unwrap();
        let dest = tmp.path().join("ext");
        export(&dest, FILES).unwrap();
        symlink(&outside, dest.join("link-dir")).unwrap();
        symlink(outside.join("keep.txt"), dest.join("link-file")).unwrap();
        // A symlink where an embedded file belongs is replaced by a real file; the target stays.
        fs::remove_file(dest.join("manifest.json")).unwrap();
        symlink(outside.join("keep.txt"), dest.join("manifest.json")).unwrap();
        let report = export(&dest, FILES).unwrap();
        assert_eq!(
            report,
            Report {
                written: 1,
                removed: 2
            }
        );
        assert!(fs::symlink_metadata(dest.join("link-dir")).is_err());
        assert!(fs::symlink_metadata(dest.join("link-file")).is_err());
        assert_eq!(read(&dest, "manifest.json"), b"{}");
        assert_eq!(fs::read(outside.join("keep.txt")).unwrap(), b"keep");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_destination_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("real");
        fs::create_dir(&real).unwrap();
        fs::write(real.join("keep.txt"), b"keep").unwrap();
        let dest = tmp.path().join("ext");
        std::os::unix::fs::symlink(&real, &dest).unwrap();
        assert!(export(&dest, FILES).is_err());
        assert_eq!(fs::read(real.join("keep.txt")).unwrap(), b"keep");
        assert!(!real.join("manifest.json").exists());
    }

    #[test]
    fn a_file_as_destination_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("ext");
        fs::write(&dest, b"x").unwrap();
        assert!(export(&dest, FILES).is_err());
        assert_eq!(fs::read(&dest).unwrap(), b"x");
    }

    #[test]
    fn the_embedded_set_is_the_extension_without_tests_and_readmes() {
        let names: Vec<&str> = embedded::FILES.iter().map(|(n, _)| *n).collect();
        assert!(names.contains(&"manifest.json"));
        assert!(names.contains(&"_locales/en/messages.json"));
        assert!(names.iter().all(|n| !n.starts_with("tests/")));
        assert!(
            names
                .iter()
                .all(|n| !(n.starts_with("README") && n.ends_with(".md")))
        );
        assert!(names.iter().all(|n| !n.contains(TEMP_PREFIX)));
        assert!(embedded::FILES.iter().all(|(_, b)| !b.is_empty()));
    }

    #[cfg(unix)]
    #[test]
    fn a_leftover_temp_symlink_does_not_write_outside() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside.txt");
        fs::write(&outside, b"keep").unwrap();
        let dest = tmp.path().join("ext");
        fs::create_dir(&dest).unwrap();
        symlink(&outside, dest.join(format!("{TEMP_PREFIX}manifest.json"))).unwrap();
        export(&dest, FILES).unwrap();
        assert_eq!(fs::read(&outside).unwrap(), b"keep");
        assert_eq!(read(&dest, "manifest.json"), b"{}");
        assert!(!dest.join(format!("{TEMP_PREFIX}manifest.json")).exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_folder_on_the_way_is_replaced_by_a_real_one() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep.txt"), b"keep").unwrap();
        let dest = tmp.path().join("ext");
        fs::create_dir(&dest).unwrap();
        symlink(&outside, dest.join("icons")).unwrap();
        export(&dest, FILES).unwrap();
        assert!(fs::symlink_metadata(dest.join("icons")).unwrap().is_dir());
        assert_eq!(read(&dest, "icons/16.png"), b"png");
        assert_eq!(fs::read(outside.join("keep.txt")).unwrap(), b"keep");
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_failure_on_one_file_still_updates_and_cleans_the_rest() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("ext");
        export(&dest, FILES).unwrap();
        // A read-only folder: its file can't be rewritten through a temp file.
        let icons = dest.join("icons");
        fs::write(icons.join("16.png"), b"old").unwrap();
        fs::set_permissions(&icons, fs::Permissions::from_mode(0o555)).unwrap();
        // Running as root: permissions don't apply, so the failure can't be provoked.
        let probe = icons.join("probe");
        if fs::write(&probe, b"").is_ok() {
            fs::remove_file(&probe).unwrap();
            fs::set_permissions(&icons, fs::Permissions::from_mode(0o755)).unwrap();
            return;
        }
        fs::write(dest.join("manifest.json"), b"old").unwrap();
        fs::write(dest.join("stray.txt"), b"x").unwrap();
        let result = export(&dest, FILES);
        fs::set_permissions(&icons, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(result.is_err());
        assert_eq!(read(&dest, "manifest.json"), b"{}");
        assert!(!dest.join("stray.txt").exists());
    }
}
