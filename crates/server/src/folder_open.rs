//! Showing a folder in the file manager: `POST /api/bots/{id}/open-folder` and
//! `POST /api/chats/{id}/open-folder`. The command is
//! [`SessionService::folder_opener`](serpiff_core::session::SessionService::folder_opener)
//! (macOS `open`, Windows `explorer.exe`, docs/design.md §109).

use std::path::Path;

use axum::http::StatusCode;

use crate::error::ApiError;

/// Runs `command` to show `dir`. `reveal`: select the folder in its parent
/// instead of opening it (macOS `open -R`, Windows `explorer.exe /select,`),
/// for a name with a dot, which `open` would launch as a bundle or a document.
pub(crate) async fn show(command: &str, dir: &Path, reveal: bool) -> Result<(), ApiError> {
    // Without a `\\?\` prefix or a `/`, which explorer does not take.
    #[cfg(windows)]
    let dir = &{
        let canon = serpiff_core::resolve::canon(dir);
        // `canon` gives the path back as it is when it cannot be resolved.
        std::path::PathBuf::from(canon.to_string_lossy().replace('/', "\\"))
    };
    let mut opener = serpiff_lsp::process::tokio_command(command);
    let is_explorer = is_explorer(command);
    if is_explorer {
        #[cfg(windows)]
        {
            // One argument, the form explorer itself documents: `/select,"<path>"`.
            // A plain `arg` would quote the whole thing.
            if reveal {
                opener.raw_arg(format!("/select,\"{}\"", dir.display()));
            } else {
                opener.arg(dir);
            }
        }
        #[cfg(not(windows))]
        {
            opener.args(explorer_args(dir, reveal));
        }
    } else {
        if reveal {
            opener.arg("-R");
        }
        opener.arg(dir);
    }
    let status = opener.kill_on_drop(true).status().await.map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("could not run `{command}`: {e}"),
        )
        .with_code("open_failed")
    })?;
    // explorer.exe answers 1 even when it showed the folder.
    if !status.success() && !(cfg!(windows) && is_explorer) {
        return Err(ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("`{command}` failed: {status}"),
        )
        .with_code("open_failed"));
    }
    Ok(())
}

/// Whether `command` is Windows' `explorer` (by its file name, with or without `.exe`).
fn is_explorer(command: &str) -> bool {
    let name = command.rsplit(['/', '\\']).next().unwrap_or(command);
    let name = name
        .strip_suffix(".exe")
        .or_else(|| name.strip_suffix(".EXE"))
        .unwrap_or(name);
    name.eq_ignore_ascii_case("explorer")
}

/// The arguments `explorer.exe` takes for `dir`, the way [`show`] spells them where they can be
/// passed as plain arguments (tests; the reveal form is `/select,<path>` as ONE argument).
#[cfg_attr(windows, allow(dead_code))]
fn explorer_args(dir: &Path, reveal: bool) -> Vec<std::ffi::OsString> {
    if reveal {
        let mut arg = std::ffi::OsString::from("/select,");
        arg.push(dir);
        vec![arg]
    } else {
        vec![dir.as_os_str().to_owned()]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explorer_is_told_by_its_name() {
        assert!(is_explorer("explorer.exe"));
        assert!(is_explorer("explorer"));
        assert!(is_explorer("C:\\Windows\\Explorer.exe"));
        assert!(!is_explorer("open"));
        assert!(!is_explorer("true"));
        assert!(!is_explorer("/usr/bin/open"));
    }

    #[test]
    fn reveal_is_one_select_argument() {
        let dir = Path::new("C:\\Users\\a b\\serpiff\\chats\\x.y");
        assert_eq!(
            explorer_args(dir, true),
            vec![std::ffi::OsString::from(
                "/select,C:\\Users\\a b\\serpiff\\chats\\x.y"
            )]
        );
        assert_eq!(
            explorer_args(dir, false),
            vec![std::ffi::OsString::from(
                "C:\\Users\\a b\\serpiff\\chats\\x.y"
            )]
        );
    }
}
