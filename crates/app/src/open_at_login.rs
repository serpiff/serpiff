//! `serpiff > Open at Login` (docs/design.md §17 「常駐とログイン時の起動」): a LaunchAgent plist
//! in `~/Library/LaunchAgents`, written to turn it on and removed to turn it off. The file's
//! existence is the setting; nothing else stores it.
//!
//! The agent runs `open -g -b <bundle id> --env SERPIFF_LAUNCHED_AT_LOGIN=1` at login, so the app
//! starts as an ordinary LaunchServices launch, found by bundle id wherever it is installed
//! (`main` reads the variable and removes it). Nothing is bootstrapped with `launchctl`: launchd
//! reads the directory at the next login, and removing the file is enough to stop that. A job
//! that is already loaded in this session has run its `RunAtLoad` once and does not run again.

use std::fs;
use std::io;
use std::path::PathBuf;

use tauri::{AppHandle, Manager};

/// What the plist's `Label` is made of: the bundle identifier plus this.
const LABEL_SUFFIX: &str = "open-at-login";

// The environment variable `ProgramArguments` sets; `main` reads it and removes it before any
// thread exists (its definition is in `main.rs`, which removes it on every platform).
use crate::LAUNCHED_AT_LOGIN_ENV;

/// `<bundle id>.open-at-login`; the plist's file stem and `Label`.
fn label(bundle_id: &str) -> String {
    format!("{bundle_id}.{LABEL_SUFFIX}")
}

/// `<home>/Library/LaunchAgents/<label>.plist`.
fn plist_path(home: PathBuf, bundle_id: &str) -> PathBuf {
    home.join("Library")
        .join("LaunchAgents")
        .join(format!("{}.plist", label(bundle_id)))
}

fn plist_path_for(app: &AppHandle) -> Result<PathBuf, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| format!("could not find the home directory: {e}"))?;
    Ok(plist_path(home, &app.config().identifier))
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// The LaunchAgent's plist for the app with `bundle_id`.
fn plist_xml(bundle_id: &str) -> String {
    let label = escape(&label(bundle_id));
    let bundle_id = escape(bundle_id);
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n\
         <dict>\n\
         \t<key>Label</key>\n\
         \t<string>{label}</string>\n\
         \t<key>ProgramArguments</key>\n\
         \t<array>\n\
         \t\t<string>/usr/bin/open</string>\n\
         \t\t<string>-g</string>\n\
         \t\t<string>-b</string>\n\
         \t\t<string>{bundle_id}</string>\n\
         \t\t<string>--env</string>\n\
         \t\t<string>{LAUNCHED_AT_LOGIN_ENV}=1</string>\n\
         \t</array>\n\
         \t<key>RunAtLoad</key>\n\
         \t<true/>\n\
         \t<key>AssociatedBundleIdentifiers</key>\n\
         \t<array>\n\
         \t\t<string>{bundle_id}</string>\n\
         \t</array>\n\
         </dict>\n\
         </plist>\n"
    )
}

/// Whether the plist exists. A path that cannot be worked out counts as off.
pub fn is_enabled(app: &AppHandle) -> bool {
    plist_path_for(app).is_ok_and(|path| path.exists())
}

/// Writes (`true`) or removes (`false`) the plist. Removing a missing file is fine. The write goes
/// through a temporary file and a rename so launchd never reads half a plist.
pub fn set_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let path = plist_path_for(app)?;
    let result = if enabled {
        write(&path, &plist_xml(&app.config().identifier))
    } else {
        match fs::remove_file(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    };
    result.map_err(|e| format!("{}: {e}", path.display()))
}

fn write(path: &std::path::Path, contents: &str) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("plist.tmp");
    fs::write(&tmp, contents)?;
    fs::rename(&tmp, path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_plist_matches_the_spec() {
        let expected = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\">
<dict>
\t<key>Label</key>
\t<string>com.serpiff.open-at-login</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>/usr/bin/open</string>
\t\t<string>-g</string>
\t\t<string>-b</string>
\t\t<string>com.serpiff</string>
\t\t<string>--env</string>
\t\t<string>SERPIFF_LAUNCHED_AT_LOGIN=1</string>
\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>AssociatedBundleIdentifiers</key>
\t<array>
\t\t<string>com.serpiff</string>
\t</array>
</dict>
</plist>
";
        assert_eq!(plist_xml("com.serpiff"), expected);
    }

    #[test]
    fn the_identifier_is_escaped() {
        let xml = plist_xml("a&b<c>");
        assert!(xml.contains("<string>a&amp;b&lt;c&gt;.open-at-login</string>"));
        assert!(xml.contains("<string>a&amp;b&lt;c&gt;</string>"));
    }

    #[test]
    fn the_plist_lives_in_launch_agents() {
        assert_eq!(
            plist_path(PathBuf::from("/Users/x"), "com.serpiff"),
            PathBuf::from("/Users/x/Library/LaunchAgents/com.serpiff.open-at-login.plist")
        );
    }

    #[test]
    fn write_creates_the_directory_and_replaces_the_file() {
        let dir = std::env::temp_dir().join(format!("serpiff-oal-{}", std::process::id()));
        let path = plist_path(dir.clone(), "com.serpiff");
        write(&path, "one").unwrap();
        write(&path, "two").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "two");
        assert!(!path.with_extension("plist.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
