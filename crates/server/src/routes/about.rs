//! `GET /api/about`: the version numbers the web's feedback button puts in a bug report
//! (docs/design.md §13 「レールと 1 区画ずつの表示」, Issue #1476). Only the two version strings:
//! the values go into a public issue, so nothing else about the machine is read.

use std::sync::OnceLock;

use axum::Json;
use serde::Serialize;

#[derive(Debug, Serialize)]
pub(crate) struct About {
    version: &'static str,
    os_version: Option<String>,
}

/// The macOS version, read once (`sw_vers -productVersion`). `None` off macOS or on failure.
static OS_VERSION: OnceLock<Option<String>> = OnceLock::new();

/// The command's output as a version: trimmed, and `None` unless it is 1 to 16 characters of
/// digits and dots (the value goes into a public issue URL).
fn parse_os_version(output: &str) -> Option<String> {
    let v = output.trim();
    let ok = !v.is_empty() && v.len() <= 16 && v.chars().all(|c| c.is_ascii_digit() || c == '.');
    ok.then(|| v.to_string())
}

fn read_os_version() -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let out = std::process::Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    parse_os_version(&String::from_utf8_lossy(&out.stdout))
}

pub(crate) async fn get() -> Json<About> {
    let os_version = match OS_VERSION.get() {
        Some(v) => v.clone(),
        None => {
            let v = tokio::task::spawn_blocking(read_os_version)
                .await
                .ok()
                .flatten();
            OS_VERSION.get_or_init(|| v).clone()
        }
    };
    Json(About {
        version: env!("CARGO_PKG_VERSION"),
        os_version,
    })
}

#[cfg(test)]
mod tests {
    use super::parse_os_version;

    #[test]
    fn trims_and_rejects_empty() {
        assert_eq!(parse_os_version("27.0\n"), Some("27.0".to_string()));
        assert_eq!(parse_os_version("  \n"), None);
        assert_eq!(parse_os_version(""), None);
        assert_eq!(parse_os_version("27.0.1\n"), Some("27.0.1".to_string()));
        assert_eq!(parse_os_version("27.0 (beta)"), None);
        assert_eq!(parse_os_version("27.0&x=1"), None);
        assert_eq!(parse_os_version("1.2.3.4.5.6.7.8.9"), None);
    }
}
