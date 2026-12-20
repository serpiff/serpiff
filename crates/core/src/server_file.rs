//! `server.json`: how a client finds the running serpiff (docs/design.md
//! §30 "動いている serpiff の見つけ方"). The app and `serpiffd serve` both
//! write it right after listening and remove it on shutdown; the `serp` CLI
//! reads it.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::config::Dirs;

/// The compatibility version between `serp` and the server (docs/design.md §30
/// "`serp` とサーバーの版の食い違い", Issue #633). Raise it by 1 whenever the API
/// `serp` uses (paths, methods, request and response shapes) changes in an
/// incompatible way. Both `serp` and the server embed the same value.
///
/// History: 2 added `mode` to `POST /api/open-requests` (docs/design.md §62;
/// the body is `deny_unknown_fields`, so an old server would answer 400);
/// 3 added `POST /api/sessions/{id}/claude/start` (docs/design.md §65; an
/// old server has no such path and would answer 404); 4 added `effort` to its
/// body (Issue #1345; `deny_unknown_fields` again); 5 added `bot_id` to it (Issue #1349,
/// docs/design.md §80; `deny_unknown_fields` again).
pub const SERP_API: u32 = 5;

/// `POST /api/cli-errors`: the only `/api/*` that is not checked against
/// [`SERP_API`], so `serp` can show a mismatch in the app. Its body shape
/// `{ target, message }` is frozen (docs/design.md §30 "`serp` とサーバーの版の
/// 食い違い").
pub const CLI_ERRORS_PATH: &str = "/api/cli-errors";

/// The request header `serp` sends [`SERP_API`] in (lowercase, like the token
/// header).
pub const SERP_API_HEADER: &str = "x-serpiff-api";

/// Which process wrote the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServerKind {
    /// The Tauri app's embedded server.
    App,
    /// `serpiffd serve`.
    Serve,
}

/// The contents of `server.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerFile {
    /// Process id of the writer.
    pub pid: u32,
    /// App or `serve`.
    pub kind: ServerKind,
    /// The port the API listens on (`127.0.0.1`).
    pub port: u16,
    /// The startup token every `/api/*` request must carry; `None` when the
    /// server runs without one (`serpiffd serve` by default).
    pub token: Option<String>,
    /// The product version (`[workspace.package]` in the root `Cargo.toml`) of the
    /// build that wrote it.
    pub version: String,
    /// [`SERP_API`] of the build that wrote it. `None` for a file written
    /// before this field existed (an older server), which `serp` treats as
    /// incompatible (§30 "`serp` とサーバーの版の食い違い").
    #[serde(default)]
    pub api: Option<u32>,
    /// The display language in use (docs/design.md §44 "`serp` の文言"); the
    /// server rewrites the file when it changes. `en` for a file written
    /// before this field existed.
    #[serde(default, deserialize_with = "language_or_en")]
    pub language: serpiff_i18n::Lang,
}

/// A language this build has no dictionary for (a newer server's) reads as English, so an older
/// `serp` can still read the rest of the file.
fn language_or_en<'de, D: serde::Deserializer<'de>>(d: D) -> Result<serpiff_i18n::Lang, D::Error> {
    let code = String::deserialize(d)?;
    Ok(serpiff_i18n::Lang::from_locale(&code))
}

/// Where `server.json` lives: `<Dirs::state>/server.json` (§1, §30).
pub fn server_file_path(dirs: &Dirs) -> PathBuf {
    dirs.state.join("server.json")
}

/// Where the `serp` next to `exe` would be, without checking that it exists:
/// `serp` (`serp.exe` on Windows) in the same directory. Inside an app bundle
/// that is `<X>.app/Contents/MacOS/serp` (docs/design.md §30).
pub fn sibling_serp_candidate(exe: &Path) -> Option<PathBuf> {
    let name = if cfg!(windows) { "serp.exe" } else { "serp" };
    Some(exe.parent()?.join(name))
}

/// The `serp` next to `exe` (§30 "`serp` とサーバーの版の食い違い"), only when
/// it exists. Used by both `serp` (for the process in `server.json`) and the
/// server (for its own `current_exe`) to point at the right binary.
pub fn sibling_serp(exe: &Path) -> Option<PathBuf> {
    sibling_serp_candidate(exe).filter(|p| p.is_file())
}

/// Writes `file` to `path` atomically: a temporary file in the same
/// directory, renamed over `path`. On Unix the temporary file is created
/// with mode 0600 from the start (no window between create and chmod).
/// Creates the parent directory if it does not exist.
pub fn write(path: &Path, file: &ServerFile) -> std::io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::other("server file path has no parent directory"))?;
    std::fs::create_dir_all(dir)?;
    let name = path
        .file_name()
        .ok_or_else(|| std::io::Error::other("server file path has no file name"))?;
    let mut tmp_name = name.to_os_string();
    tmp_name.push(format!(".{}.tmp", std::process::id()));
    let tmp = dir.join(tmp_name);

    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut f = options.open(&tmp)?;
        f.write_all(&serde_json::to_vec(file).map_err(std::io::Error::other)?)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// Reads `path`. `Ok(None)` when it does not exist.
pub fn read(path: &Path) -> std::io::Result<Option<ServerFile>> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(std::io::Error::other),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Removes `path` only if it names `pid` — a later-started instance's file
/// is not ours to delete (§30: the one started last wins). An unreadable or
/// unparsable file is left alone.
///
/// Read, compare, remove is not atomic: an instance that writes in the gap
/// can lose its file. The window is tiny and the only effect is the CLI
/// reporting "not running", so it is accepted.
pub fn remove_if_owned(path: &Path, pid: u32) -> std::io::Result<()> {
    match read(path) {
        Ok(Some(file)) if file.pid == pid => std::fs::remove_file(path),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(pid: u32) -> ServerFile {
        ServerFile {
            pid,
            kind: ServerKind::Serve,
            port: 3939,
            token: None,
            version: "0.1.0".to_string(),
            api: Some(SERP_API),
            language: serpiff_i18n::Lang::En,
        }
    }

    #[test]
    fn write_creates_missing_directories_and_round_trips() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("state/serpiff/server.json");
        write(&path, &sample(7)).unwrap();
        assert_eq!(read(&path).unwrap(), Some(sample(7)));
        let json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(json["kind"], "serve");
        assert!(json["token"].is_null());
    }

    #[test]
    fn write_replaces_an_existing_file_and_leaves_no_temp_file() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("server.json");
        write(&path, &sample(1)).unwrap();
        write(&path, &sample(2)).unwrap();
        assert_eq!(read(&path).unwrap().unwrap().pid, 2);
        let entries: Vec<_> = std::fs::read_dir(tmp.path()).unwrap().collect();
        assert_eq!(entries.len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn write_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("server.json");
        write(&path, &sample(1)).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn remove_if_owned_only_removes_our_pid() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("server.json");
        write(&path, &sample(5)).unwrap();
        remove_if_owned(&path, 6).unwrap();
        assert!(path.exists());
        remove_if_owned(&path, 5).unwrap();
        assert!(!path.exists());
        // Already gone: not an error.
        remove_if_owned(&path, 5).unwrap();
    }

    #[test]
    fn read_of_a_missing_file_is_none() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(read(&tmp.path().join("server.json")).unwrap(), None);
    }

    #[test]
    fn a_file_without_api_still_reads() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("server.json");
        std::fs::write(
            &path,
            r#"{"pid":1,"kind":"app","port":3939,"token":"t","version":"0.1.2"}"#,
        )
        .unwrap();
        let file = read(&path).unwrap().unwrap();
        assert_eq!(file.api, None);
        assert_eq!(file.port, 3939);
        // No `language` either: English.
        assert_eq!(file.language, serpiff_i18n::Lang::En);
    }

    #[test]
    fn an_unknown_language_reads_as_english() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("server.json");
        std::fs::write(
            &path,
            r#"{"pid":1,"kind":"app","port":3939,"token":"t","version":"0.1.2","language":"zh"}"#,
        )
        .unwrap();
        let file = read(&path).unwrap().unwrap();
        assert_eq!(file.language, serpiff_i18n::Lang::En);
        assert_eq!(file.port, 3939);
    }

    #[test]
    fn language_is_written_and_read_back() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("server.json");
        let file = ServerFile {
            language: serpiff_i18n::Lang::Ja,
            ..sample(1)
        };
        write(&path, &file).unwrap();
        let json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(json["language"], "ja");
        assert_eq!(
            read(&path).unwrap().unwrap().language,
            serpiff_i18n::Lang::Ja
        );
    }

    #[test]
    fn api_is_written_and_read_back() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("server.json");
        write(&path, &sample(1)).unwrap();
        let json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(json["api"], SERP_API);
        assert_eq!(read(&path).unwrap().unwrap().api, Some(SERP_API));
    }

    #[test]
    fn sibling_serp_candidate_for_a_bundle_and_a_plain_directory() {
        assert_eq!(
            sibling_serp_candidate(Path::new(
                "/Applications/serpiff.app/Contents/MacOS/serpiff"
            )),
            Some(PathBuf::from(
                "/Applications/serpiff.app/Contents/MacOS/serp"
            ))
        );
        let plain = sibling_serp_candidate(Path::new("/x/target/debug/serpiffd")).unwrap();
        let name = if cfg!(windows) { "serp.exe" } else { "serp" };
        assert_eq!(plain, Path::new("/x/target/debug").join(name));
        // Inside `.app` but not in `Contents/MacOS`: the plain rule.
        let res =
            sibling_serp_candidate(Path::new("/x/serpiff.app/Contents/Resources/serpiff")).unwrap();
        assert_eq!(
            res,
            Path::new("/x/serpiff.app/Contents/Resources").join(name)
        );
    }

    #[test]
    fn sibling_serp_needs_the_file_to_exist() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = tmp.path().join("serpiff");
        assert_eq!(sibling_serp(&exe), None);
        let serp = sibling_serp_candidate(&exe).unwrap();
        std::fs::write(&serp, b"").unwrap();
        assert_eq!(sibling_serp(&exe), Some(serp));
    }
}
