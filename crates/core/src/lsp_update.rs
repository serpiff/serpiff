//! Newest-version lookups and version comparison for the installed language servers
//! (Issue #1033, docs/design.md §8 「入っている言語サーバーの更新」).
//!
//! Everything here is pure or takes its network access as an injected [`Fetcher`], so the
//! tests never reach a real registry. Running the external commands (`gopls version`,
//! `dotnet tool list -g`, `rustup check`) and the state kept between checks live in
//! `serpiff-server`; this module only parses their output and compares versions.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use crate::lsp::LspLanguage;

/// How long one registry request may take (docs/design.md §8 「今の版と最新の版」).
pub const FETCH_TIMEOUT: Duration = Duration::from_secs(15);

/// The future a [`Fetcher`] returns: the response body, or a short reason.
pub type FetchFuture = Pin<Box<dyn Future<Output = Result<String, String>> + Send>>;

/// Gets a URL's body. Injected so that tests never reach a real registry;
/// [`reqwest_fetcher`] is the real one.
pub type Fetcher = Arc<dyn Fn(String) -> FetchFuture + Send + Sync>;

/// The real [`Fetcher`]: `GET` with the `serpiff` user agent, [`FETCH_TIMEOUT`], and a
/// non-success status as an error.
pub fn reqwest_fetcher() -> Fetcher {
    let client = reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    Arc::new(move |url: String| {
        let client = client.clone();
        Box::pin(async move {
            let response = client
                .get(&url)
                .header(reqwest::header::USER_AGENT, "serpiff")
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let status = response.status();
            if !status.is_success() {
                return Err(format!("{url}: HTTP {status}"));
            }
            response.text().await.map_err(|e| e.to_string())
        })
    })
}

/// Where `language`'s newest version is published, or `None` for a language that has no
/// such URL (Rust asks `rustup check` instead; Kotlin, Swift, Java and C++ are not updated).
pub fn latest_url(language: LspLanguage) -> Option<&'static str> {
    match language {
        LspLanguage::Go => Some("https://proxy.golang.org/golang.org/x/tools/gopls/@latest"),
        LspLanguage::TypeScript => Some("https://registry.npmjs.org/typescript/latest"),
        LspLanguage::Python => Some("https://pypi.org/pypi/ty/json"),
        LspLanguage::Perl => Some("https://index.crates.io/pe/rl/perl-lsp"),
        LspLanguage::CSharp => {
            Some("https://api.nuget.org/v3-flatcontainer/roslyn-language-server/index.json")
        }
        LspLanguage::Rust
        | LspLanguage::Kotlin
        | LspLanguage::Swift
        | LspLanguage::Java
        | LspLanguage::Cpp => None,
    }
}

/// Whether the update check covers `language` at all.
pub fn is_update_target(language: LspLanguage) -> bool {
    latest_url(language).is_some() || language == LspLanguage::Rust
}

/// The newest version in the body [`latest_url`] answered for `language`, or `None` when
/// the body does not have the expected shape.
pub fn parse_latest(language: LspLanguage, body: &str) -> Option<String> {
    match language {
        LspLanguage::Go => json_str(body, &["Version"]),
        LspLanguage::TypeScript => json_str(body, &["version"]),
        LspLanguage::Python => json_str(body, &["info", "version"]),
        LspLanguage::Perl => parse_sparse_index_latest(body),
        LspLanguage::CSharp => parse_nuget_latest(body),
        _ => None,
    }
}

fn json_str(body: &str, path: &[&str]) -> Option<String> {
    let mut value: &serde_json::Value = &serde_json::from_str(body).ok()?;
    for key in path {
        value = value.get(key)?;
    }
    value.as_str().map(str::to_string)
}

/// crates.io's sparse index: one JSON object per line, one per version. The greatest
/// version that is not `yanked` and not a prerelease.
fn parse_sparse_index_latest(body: &str) -> Option<String> {
    body.lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line.trim()).ok())
        .filter(|entry| entry.get("yanked").and_then(|y| y.as_bool()) != Some(true))
        .filter_map(|entry| entry.get("vers")?.as_str().map(str::to_string))
        .filter_map(|vers| semver::Version::parse(&vers).ok())
        .filter(|v| v.pre.is_empty())
        .max()
        .map(|v| v.to_string())
}

/// NuGet's flat container index (`{"versions":[...]}`): the greatest version, prereleases
/// included (docs/design.md §8 「版の比べ方」: every published roslyn-language-server is one).
fn parse_nuget_latest(body: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    value
        .get("versions")?
        .as_array()?
        .iter()
        .filter_map(|v| v.as_str())
        .filter_map(|v| semver::Version::parse(v).ok().map(|parsed| (parsed, v)))
        .max_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, original)| original.to_string())
}

/// Parses a version for comparison: a leading `v` is dropped.
fn parse_semver(version: &str) -> Option<semver::Version> {
    semver::Version::parse(version.trim().trim_start_matches('v')).ok()
}

/// Whether `latest` is greater than `current` in semver order. `false` when either does not
/// read as semver, so that a version we cannot order is never offered (a reader who installed
/// a newer beta by hand is not offered the older release; docs/design.md §8 「版の比べ方」).
pub fn is_newer(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(current), Some(latest)) => latest > current,
        _ => false,
    }
}

/// Whether both read as semver and `latest` is strictly older than `current`. Rust's check uses
/// it to veto rustup's "update available" only when the installed version is plainly ahead
/// (an equal number must not veto it: a nightly keeps its version number from day to day).
pub fn is_latest_older_semver(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(current), Some(latest)) => latest < current,
        _ => false,
    }
}

/// The version of `roslyn-language-server` in `dotnet tool list -g`'s output: the second
/// column of the row whose first column is the package id. The heading is translated with the
/// environment's language, so it is never read (docs/design.md §8 「今の版と最新の版」).
pub fn parse_dotnet_tool_list(stdout: &str) -> Option<String> {
    stdout.lines().find_map(|line| {
        let mut columns = line.split_whitespace();
        (columns
            .next()?
            .eq_ignore_ascii_case("roslyn-language-server"))
        .then(|| columns.next().map(str::to_string))
        .flatten()
    })
}

/// The rustup channel (`stable`, `beta`, `nightly`, with or without a host triple such as
/// `stable-aarch64-apple-darwin`) of the toolchain in `rustup show active-toolchain`'s first
/// word, or `None` for a toolchain pinned to a version (`1.98.1-…`) or a date
/// (`nightly-2026-01-01-…`), which has nothing to update to.
pub fn rust_channel(active_toolchain_output: &str) -> Option<String> {
    let name = active_toolchain_output.split_whitespace().next()?;
    let (channel, rest) = match name.split_once('-') {
        Some((channel, rest)) => (channel, Some(rest)),
        None => (name, None),
    };
    if !matches!(channel, "stable" | "beta" | "nightly") {
        return None;
    }
    // `nightly-2026-01-01-aarch64-…` is a dated, pinned toolchain.
    if rest.is_some_and(|r| r.starts_with(|c: char| c.is_ascii_digit())) {
        return None;
    }
    Some(name.to_string())
}

/// What `rustup check` says about one toolchain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RustupCheck {
    /// The toolchain's line says `Update available`.
    pub update_available: bool,
    /// The newest version (`1.98.1` of `1.98.1 (hash 2026-09-01)`) on an `Update available`
    /// line; the installed one on an `Up to date` line.
    pub version: String,
    /// The date in that version's parentheses (`2026-09-01` of `1.98.1 (hash 2026-09-01)`), when
    /// there is one.
    pub date: Option<String>,
    /// The installed version's date on an `Update available` line (the left of `->`).
    pub current_date: Option<String>,
}

/// `version` with its date, when it is a pre-release (`1.99.0-nightly` becomes
/// `1.99.0-nightly (2026-11-08)`): a nightly keeps its version number from day to day, so the
/// date is what tells two apart (the web remembers a `Later` by this text). A stable version, and
/// one without a date, stay as they are.
pub fn with_date(version: &str, date: Option<&str>) -> String {
    match date {
        Some(date) if version.contains('-') => format!("{version} ({date})"),
        _ => version.to_string(),
    }
}

/// The date (`2026-09-01`) in the last parentheses of `text` (`1.98.1 (hash 2026-09-01)`):
/// the last word there, when it looks like `YYYY-MM-DD`.
fn parenthesized_date(text: &str) -> Option<String> {
    let inside = text.rsplit_once('(')?.1.split_once(')')?.0;
    let word = inside.split_whitespace().last()?;
    let bytes = word.as_bytes();
    let shaped = bytes.len() == 10
        && bytes.iter().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                *b == b'-'
            } else {
                b.is_ascii_digit()
            }
        });
    shaped.then(|| word.to_string())
}

/// The line of `toolchain` (`stable-aarch64-apple-darwin`, or just `stable`, which matches
/// the line of the toolchain that starts with it) in `rustup check`'s output:
///
/// ```text
/// stable-aarch64-apple-darwin - Update available : 1.97.0 (hash 2026-08-01) -> 1.98.1 (hash 2026-09-01)
/// nightly-aarch64-apple-darwin - Up to date : 1.99.0-nightly (hash 2026-09-20)
/// ```
pub fn parse_rustup_check(stdout: &str, toolchain: &str) -> Option<RustupCheck> {
    stdout.lines().find_map(|line| {
        let (name, rest) = line.split_once(" - ")?;
        let name = name.trim();
        if name != toolchain && !name.starts_with(&format!("{toolchain}-")) {
            return None;
        }
        let rest = rest.trim();
        // rustup 1.29 writes `update available`, older ones `Update available`: compared
        // without regard to ASCII case (lowercasing keeps every byte offset).
        let lower = rest.to_ascii_lowercase();
        let first_version = |text: &str| text.split_whitespace().next().map(str::to_string);
        if let Some(after) = lower.strip_prefix("update available :") {
            let after = &rest[rest.len() - after.len()..];
            let (current, newest) = after.split_once("->")?;
            Some(RustupCheck {
                update_available: true,
                version: first_version(newest)?,
                date: parenthesized_date(newest),
                current_date: parenthesized_date(current),
            })
        } else if let Some(after) = lower.strip_prefix("up to date :") {
            let after = &rest[rest.len() - after.len()..];
            Some(RustupCheck {
                update_available: false,
                version: first_version(after)?,
                date: parenthesized_date(after),
                current_date: None,
            })
        } else {
            None
        }
    })
}

/// Whether `command` (a bare name looked up on `PATH`, or a path) is rustup's proxy: the
/// file it resolves to is the same file as `rustup` itself (`~/.cargo/bin/rust-analyzer` is a
/// link to `rustup`), and that file really is rustup ([`is_rustup_binary`]). The second
/// condition matters because a mise shim is a link to mise itself: rust-analyzer and a `rustup`
/// shim then point at the same mise, which is not a rustup proxy. A rust-analyzer from
/// Homebrew, mise or the like is not one, and `rustup update` would not change it
/// (docs/design.md §8 「対象」).
pub fn is_rustup_proxy(command: &str) -> bool {
    let (Some(analyzer), Some(rustup)) = (
        serpiff_lsp::find_command(command),
        serpiff_lsp::find_command("rustup"),
    ) else {
        return false;
    };
    same_binary(&analyzer, &rustup) && is_rustup_binary(&rustup)
}

/// Whether `path`, with its links followed, is a file named `rustup` or `rustup-init`.
pub fn is_rustup_binary(path: &std::path::Path) -> bool {
    std::fs::canonicalize(path)
        .ok()
        .and_then(|real| real.file_name().map(|n| n.to_os_string()))
        .is_some_and(|name| name == "rustup" || name == "rustup-init")
}

/// Whether two paths are the same file (a link or hard link to it counts).
pub fn same_binary(a: &std::path::Path, b: &std::path::Path) -> bool {
    same_file::is_same_file(a, b).unwrap_or(false)
}

/// One finished lookup for a language: the newest version, or why it could not be read.
pub async fn fetch_latest(fetcher: &Fetcher, language: LspLanguage) -> Result<String, String> {
    let url = latest_url(language).ok_or_else(|| format!("{} has no registry", language.id()))?;
    let body = fetcher(url.to_string()).await?;
    parse_latest(language, &body)
        .ok_or_else(|| format!("{url}: the response has no readable version"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn go_latest_is_the_version_field() {
        let body = r#"{"Version":"v0.24.0","Time":"2026-11-01T00:00:00Z","Origin":{"VCS":"git"}}"#;
        assert_eq!(
            parse_latest(LspLanguage::Go, body).as_deref(),
            Some("v0.24.0")
        );
    }

    #[test]
    fn npm_and_pypi_latest() {
        assert_eq!(
            parse_latest(
                LspLanguage::TypeScript,
                r#"{"name":"typescript","version":"7.0.2"}"#
            )
            .as_deref(),
            Some("7.0.2")
        );
        assert_eq!(
            parse_latest(
                LspLanguage::Python,
                r#"{"info":{"version":"0.0.99"},"releases":{}}"#
            )
            .as_deref(),
            Some("0.0.99")
        );
        assert_eq!(parse_latest(LspLanguage::Python, r#"{"info":{}}"#), None);
        assert_eq!(parse_latest(LspLanguage::Go, "not json"), None);
    }

    #[test]
    fn sparse_index_skips_yanked_and_prereleases() {
        let body = concat!(
            r#"{"name":"perl-lsp","vers":"0.7.0","yanked":false}"#,
            "\n",
            r#"{"name":"perl-lsp","vers":"0.9.1","yanked":false}"#,
            "\n",
            r#"{"name":"perl-lsp","vers":"0.10.0","yanked":true}"#,
            "\n",
            r#"{"name":"perl-lsp","vers":"0.11.0-rc.1","yanked":false}"#,
            "\n",
            "\n",
        );
        assert_eq!(
            parse_latest(LspLanguage::Perl, body).as_deref(),
            Some("0.9.1")
        );
        // Compared as versions, not text: 0.10.0 > 0.9.1.
        let body = concat!(
            r#"{"vers":"0.9.1","yanked":false}"#,
            "\n",
            r#"{"vers":"0.10.0","yanked":false}"#,
            "\n",
        );
        assert_eq!(
            parse_latest(LspLanguage::Perl, body).as_deref(),
            Some("0.10.0")
        );
        assert_eq!(parse_latest(LspLanguage::Perl, ""), None);
    }

    #[test]
    fn nuget_latest_is_the_greatest_including_prereleases() {
        let body = r#"{"versions":["5.0.0-1.25277.114","5.12.0-1.26426.8","5.13.0-1.26514.10","5.9.0-1.26000.1"]}"#;
        assert_eq!(
            parse_latest(LspLanguage::CSharp, body).as_deref(),
            Some("5.13.0-1.26514.10")
        );
        // Numeric identifiers compare as numbers: 26514 > 9999.
        let body = r#"{"versions":["1.0.0-1.9999.1","1.0.0-1.26514.10"]}"#;
        assert_eq!(
            parse_latest(LspLanguage::CSharp, body).as_deref(),
            Some("1.0.0-1.26514.10")
        );
    }

    #[test]
    fn newer_follows_semver_and_drops_a_leading_v() {
        assert!(is_newer("v0.23.0", "v0.24.0"));
        assert!(is_newer("0.0.84", "0.0.99"));
        assert!(!is_newer("7.0.2", "7.0.2"));
        assert!(!is_newer("v0.24.0", "v0.23.0"));
        // A newer beta installed by hand is not offered the older release.
        assert!(!is_newer("7.1.0-beta.1", "7.0.2"));
        assert!(is_newer("5.12.0-1.26426.8", "5.13.0-1.26514.10"));
        assert!(!is_newer("5.13.0-1.26514.10", "5.13.0-1.9999.1"));
    }

    #[test]
    fn nothing_is_offered_when_a_version_is_not_semver() {
        assert!(!is_newer("2026.1", "2026.2"));
        assert!(!is_newer("0.1.0", "latest"));
        assert!(!is_newer("", "1.0.0"));
    }

    #[test]
    fn dotnet_tool_list_reads_the_row_not_the_heading() {
        let en = "Package Id                    Version                 Commands\n-----------------------------------------------------------------\nroslyn-language-server        5.12.0-1.26426.8        roslyn-language-server\n";
        assert_eq!(
            parse_dotnet_tool_list(en).as_deref(),
            Some("5.12.0-1.26426.8")
        );
        let ja = "パッケージ ID                 バージョン              コマンド\n-----------------------------------------------------------------\ndotnet-ef                     9.0.0                   dotnet-ef\nroslyn-language-server        5.12.0-1.26426.8        roslyn-language-server\n";
        assert_eq!(
            parse_dotnet_tool_list(ja).as_deref(),
            Some("5.12.0-1.26426.8")
        );
        assert_eq!(
            parse_dotnet_tool_list("Package Id Version Commands\n----\n"),
            None
        );
    }

    #[test]
    fn rust_channel_only_for_channels() {
        assert_eq!(
            rust_channel("stable-aarch64-apple-darwin (default)\n").as_deref(),
            Some("stable-aarch64-apple-darwin")
        );
        assert_eq!(
            rust_channel("beta (overridden by '/x/rust-toolchain.toml')").as_deref(),
            Some("beta")
        );
        assert_eq!(
            rust_channel("nightly-aarch64-apple-darwin").as_deref(),
            Some("nightly-aarch64-apple-darwin")
        );
        assert_eq!(rust_channel("1.98.1-aarch64-apple-darwin (default)"), None);
        assert_eq!(
            rust_channel("nightly-2026-01-01-aarch64-apple-darwin"),
            None
        );
        assert_eq!(rust_channel("my-custom-toolchain"), None);
        assert_eq!(rust_channel(""), None);
    }

    #[test]
    fn rustup_check_reads_the_lowercase_form_and_a_nightly_with_the_same_number() {
        let out = "stable-aarch64-apple-darwin - update available : 1.97.0 (a1b2c3d 2026-08-01) -> 1.98.1 (48a229c 2026-09-01)\nnightly-aarch64-apple-darwin - update available : 1.99.0-nightly (aaaa 2026-09-20) -> 1.99.0-nightly (bbbb 2026-09-21)\nbeta-aarch64-apple-darwin - up to date : 1.99.0-beta.2 (cccc 2026-09-18)\nrustup - update available : 1.29.1 -> 1.29.3\n";
        assert_eq!(
            parse_rustup_check(out, "stable"),
            Some(RustupCheck {
                update_available: true,
                version: "1.98.1".into(),
                date: Some("2026-09-01".into()),
                current_date: Some("2026-08-01".into()),
            })
        );
        assert_eq!(
            parse_rustup_check(out, "nightly"),
            Some(RustupCheck {
                update_available: true,
                version: "1.99.0-nightly".into(),
                date: Some("2026-09-21".into()),
                current_date: Some("2026-09-20".into()),
            })
        );
        assert_eq!(
            parse_rustup_check(out, "beta"),
            Some(RustupCheck {
                update_available: false,
                version: "1.99.0-beta.2".into(),
                date: Some("2026-09-18".into()),
                current_date: None,
            })
        );
    }

    #[test]
    fn only_a_strictly_older_latest_is_plainly_behind() {
        assert!(is_latest_older_semver("1.99.0", "1.98.1"));
        // The same number is not ahead: a nightly's version stays put from day to day.
        assert!(!is_latest_older_semver("1.99.0-nightly", "1.99.0-nightly"));
        assert!(!is_latest_older_semver("1.97.0", "1.98.1"));
        assert!(!is_latest_older_semver("junk", "1.98.1"));
    }

    #[test]
    fn only_a_file_named_rustup_is_rustup_even_through_links() {
        let dir = tempfile::tempdir().unwrap();
        let rustup = dir.path().join("rustup");
        std::fs::write(&rustup, b"x").unwrap();
        let mise = dir.path().join("mise");
        std::fs::write(&mise, b"x").unwrap();
        assert!(is_rustup_binary(&rustup));
        assert!(!is_rustup_binary(&mise));
        assert!(!is_rustup_binary(&dir.path().join("missing")));
        #[cfg(unix)]
        {
            // `~/.cargo/bin/rust-analyzer -> rustup`, and a mise shim -> mise.
            let proxy = dir.path().join("rust-analyzer");
            std::os::unix::fs::symlink("rustup", &proxy).unwrap();
            assert!(is_rustup_binary(&proxy));
            let shim = dir.path().join("shim");
            std::os::unix::fs::symlink("mise", &shim).unwrap();
            assert!(same_binary(&shim, &mise));
            assert!(!is_rustup_binary(&shim));
        }
        let init = dir.path().join("rustup-init");
        std::fs::write(&init, b"x").unwrap();
        assert!(is_rustup_binary(&init));
    }

    #[test]
    fn a_link_or_hard_link_to_the_same_file_is_the_same_binary() {
        let dir = tempfile::tempdir().unwrap();
        let rustup = dir.path().join("rustup");
        std::fs::write(&rustup, b"x").unwrap();
        let hard = dir.path().join("hard");
        std::fs::hard_link(&rustup, &hard).unwrap();
        let other = dir.path().join("other");
        std::fs::write(&other, b"x").unwrap();
        assert!(same_binary(&hard, &rustup));
        #[cfg(unix)]
        {
            let sym = dir.path().join("sym");
            std::os::unix::fs::symlink("rustup", &sym).unwrap();
            assert!(same_binary(&sym, &rustup));
        }
        assert!(!same_binary(&other, &rustup));
        assert!(!same_binary(&dir.path().join("missing"), &rustup));
    }

    #[test]
    fn rustup_check_reads_the_toolchains_line() {
        let out = "stable-aarch64-apple-darwin - Update available : 1.97.0 (a1b2c3d 2026-08-01) -> 1.98.1 (48a229c 2026-09-01)\nnightly-aarch64-apple-darwin - Up to date : 1.99.0-nightly (ffff 2026-09-20)\n\nrustup - Up to date : 1.29.0\n";
        assert_eq!(
            parse_rustup_check(out, "stable-aarch64-apple-darwin"),
            Some(RustupCheck {
                update_available: true,
                version: "1.98.1".into(),
                date: Some("2026-09-01".into()),
                current_date: Some("2026-08-01".into()),
            })
        );
        assert_eq!(
            parse_rustup_check(out, "stable"),
            Some(RustupCheck {
                update_available: true,
                version: "1.98.1".into(),
                date: Some("2026-09-01".into()),
                current_date: Some("2026-08-01".into()),
            })
        );
        assert_eq!(
            parse_rustup_check(out, "nightly"),
            Some(RustupCheck {
                update_available: false,
                version: "1.99.0-nightly".into(),
                date: Some("2026-09-20".into()),
                current_date: None,
            })
        );
        assert_eq!(parse_rustup_check(out, "beta"), None);
        assert_eq!(parse_rustup_check("garbage", "stable"), None);
    }

    #[test]
    fn a_prerelease_carries_its_date_so_two_nightlies_differ() {
        assert_eq!(
            with_date("1.99.0-nightly", Some("2026-11-08")),
            "1.99.0-nightly (2026-11-08)"
        );
        // A stable version, and a version with no date, stay as they are.
        assert_eq!(with_date("1.98.1", Some("2026-09-01")), "1.98.1");
        assert_eq!(with_date("1.99.0-nightly", None), "1.99.0-nightly");
        // Only a YYYY-MM-DD word in the parentheses counts (a hash alone does not).
        assert_eq!(parenthesized_date("1.99.0-nightly (abc1234)"), None);
        assert_eq!(
            parenthesized_date("1.99.0-nightly (abc1234 2026-11-08) "),
            Some("2026-11-08".to_string())
        );
        assert_eq!(parenthesized_date("1.29.1"), None);
    }

    #[tokio::test]
    async fn fetch_latest_uses_the_injected_fetcher() {
        let fetcher: Fetcher = Arc::new(|url: String| {
            Box::pin(async move {
                assert_eq!(url, "https://registry.npmjs.org/typescript/latest");
                Ok(r#"{"version":"7.1.0"}"#.to_string())
            })
        });
        assert_eq!(
            fetch_latest(&fetcher, LspLanguage::TypeScript)
                .await
                .as_deref(),
            Ok("7.1.0")
        );
        let failing: Fetcher = Arc::new(|_| Box::pin(async { Err("offline".to_string()) }));
        assert!(fetch_latest(&failing, LspLanguage::Go).await.is_err());
        assert!(fetch_latest(&failing, LspLanguage::Rust).await.is_err());
    }

    #[test]
    fn update_targets_are_the_six_installable_languages() {
        let targets: Vec<_> = LspLanguage::ALL
            .into_iter()
            .filter(|l| is_update_target(*l))
            .map(|l| l.id())
            .collect();
        assert_eq!(
            targets,
            ["go", "typescript", "rust", "csharp", "python", "perl"]
        );
    }
}
