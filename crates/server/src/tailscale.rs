//! Running `tailscale serve` for the remote access dialog (docs/design.md §91 「tailscale serve
//! の実行」). The state is decided from `tailscale status --json` and `tailscale serve status
//! --json` by the pure [`decide`]; the CLI is only called by [`read_state`] and the two actions,
//! each cut off after [`CLI_TIMEOUT`]. Nothing from a request reaches the CLI but the saved port.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

/// A CLI call is given this long.
pub const CLI_TIMEOUT: Duration = Duration::from_secs(10);

/// Where the App Store / standalone build keeps the CLI when it is not on `PATH` (macOS only).
#[cfg(target_os = "macos")]
const APP_CLI: &str = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

/// The CLI's file name in a `PATH` directory.
const CLI_NAME: &str = if cfg!(windows) {
    "tailscale.exe"
} else {
    "tailscale"
};

/// Where the CLI is when it is not on `PATH`: the app's own on macOS, `Tailscale\tailscale.exe`
/// under `%ProgramFiles%` on Windows (docs/design.md §109), nowhere else (an empty path, which
/// is never a file).
fn fallback_cli() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        PathBuf::from(APP_CLI)
    }
    #[cfg(windows)]
    {
        windows_fallback_cli(std::env::var_os("ProgramFiles").as_deref())
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        PathBuf::new()
    }
}

/// `<ProgramFiles>\Tailscale\tailscale.exe`, with the usual folder when it is not set.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn windows_fallback_cli(program_files: Option<&OsStr>) -> PathBuf {
    let base = program_files.map_or_else(|| PathBuf::from("C:\\Program Files"), PathBuf::from);
    base.join("Tailscale").join("tailscale.exe")
}

/// How the `tailscale` CLI is found, and the lock that keeps two `serve` actions from running at
/// once. Tests give it a fixed path (a fake CLI) or none.
#[derive(Debug)]
pub struct TailscaleCli {
    source: Source,
    timeout: Duration,
    /// Held from reading the state to rereading it after the action.
    pub(crate) action_lock: tokio::sync::Mutex<()>,
}

#[derive(Debug)]
enum Source {
    /// `PATH`, then the Tailscale app.
    Discover,
    /// Tests: this path, or none.
    Fixed(Option<PathBuf>),
}

impl Default for TailscaleCli {
    fn default() -> Self {
        Self {
            source: Source::Discover,
            timeout: CLI_TIMEOUT,
            action_lock: Default::default(),
        }
    }
}

impl TailscaleCli {
    #[doc(hidden)]
    pub fn fixed(path: Option<PathBuf>) -> Self {
        Self::fixed_with_timeout(path, CLI_TIMEOUT)
    }

    /// Like [`TailscaleCli::fixed`], with a shorter timeout for a test of the cut-off.
    #[doc(hidden)]
    pub fn fixed_with_timeout(path: Option<PathBuf>, timeout: Duration) -> Self {
        Self {
            source: Source::Fixed(path),
            timeout,
            action_lock: Default::default(),
        }
    }

    /// How long one CLI call may take.
    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    /// The CLI to run, if there is one.
    pub fn find(&self) -> Option<PathBuf> {
        match &self.source {
            Source::Discover => find_cli(std::env::var_os("PATH").as_deref(), &fallback_cli()),
            Source::Fixed(path) => path.clone(),
        }
    }
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// Windows has no execute bit: an existing file counts as executable.
#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file())
}

/// An executable `tailscale` in a `path` directory, else `app_cli` if it is executable.
pub(crate) fn find_cli(path: Option<&OsStr>, app_cli: &Path) -> Option<PathBuf> {
    if let Some(path) = path {
        for dir in std::env::split_paths(path) {
            // An empty or relative entry (`.`) would run whatever the current directory holds.
            if !dir.is_absolute() {
                continue;
            }
            let candidate = dir.join(CLI_NAME);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    is_executable_file(app_cli).then(|| app_cli.to_path_buf())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    NotFound,
    NotRunning,
    NoHttps,
    Funnel,
    Serving,
    Conflict,
    Off,
    Error,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            State::NotFound => "not_found",
            State::NotRunning => "not_running",
            State::NoHttps => "no_https",
            State::Funnel => "funnel",
            State::Serving => "serving",
            State::Conflict => "conflict",
            State::Off => "off",
            State::Error => "error",
        }
    }
}

/// The answer of `GET /api/remote/tailscale` (and of the two actions).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Report {
    pub state: State,
    /// The CLI that was found.
    pub cli: Option<String>,
    /// `Self.DNSName` without its trailing dot.
    pub host: Option<String>,
    /// `https://<host>`.
    pub url: Option<String>,
    /// For `conflict`: what holds 443 now. A background `/` handler: its `Proxy` value as it is,
    /// `path:<value>`, `redirect:<value>`, `text` or `unknown`; otherwise `tcp:<forward target>`,
    /// `http:443` (plain HTTP) or `foreground:443` (a serve in the foreground of another terminal,
    /// whatever it holds).
    pub target: Option<String>,
    /// For `not_running` (the `BackendState`) and `error` (the CLI's words).
    pub message: Option<String>,
}

impl Report {
    fn new(state: State) -> Self {
        Self {
            state,
            cli: None,
            host: None,
            url: None,
            target: None,
            message: None,
        }
    }

    fn error(message: impl Into<String>) -> Self {
        Self {
            message: Some(message.into()),
            ..Self::new(State::Error)
        }
    }

    pub fn not_found() -> Self {
        Self::new(State::NotFound)
    }

    fn with_host(mut self, host: Option<&str>) -> Self {
        self.host = host.map(str::to_string);
        self.url = host.map(|h| format!("https://{h}"));
        self
    }
}

/// The state, from the two JSON documents and the saved port. Pure. `cli` is left empty.
pub fn decide(status: &Value, serve: &Value, remote_port: u16) -> Report {
    let host = status
        .pointer("/Self/DNSName")
        .and_then(Value::as_str)
        .map(|h| h.trim_end_matches('.'))
        .filter(|h| !h.is_empty());
    let backend = status
        .get("BackendState")
        .and_then(Value::as_str)
        .unwrap_or("");
    if backend != "Running" {
        let mut report = Report::new(State::NotRunning).with_host(host);
        report.message = (!backend.is_empty()).then(|| backend.to_string());
        return report;
    }
    let Some(host) = host else {
        return Report::error("tailscale status has no Self.DNSName");
    };
    let report = |state| Report::new(state).with_host(Some(host));

    let has_cert = status
        .get("CertDomains")
        .and_then(Value::as_array)
        .is_some_and(|d| d.iter().any(|d| d.as_str().is_some_and(|d| !d.is_empty())));
    if !has_cert {
        return report(State::NoHttps);
    }

    let key = format!("{host}:443");
    let foreground: Vec<&Value> = serve
        .get("Foreground")
        .and_then(Value::as_object)
        .map(|m| m.values().collect())
        .unwrap_or_default();
    let configs: Vec<&Value> = std::iter::once(serve)
        .chain(foreground.iter().copied())
        .collect();

    if configs.iter().any(|c| {
        c.get("AllowFunnel")
            .and_then(Value::as_object)
            .is_some_and(|m| {
                m.iter()
                    .any(|(k, v)| k.eq_ignore_ascii_case(&key) && v.as_bool() == Some(true))
            })
    }) {
        return report(State::Funnel);
    }

    let conflict = |target: String| {
        let mut r = report(State::Conflict);
        r.target = Some(target);
        r
    };
    // A foreground serve (another terminal) that holds 443 in any way is a conflict, even a `/`
    // that already points here: it goes away with that terminal, and tailscaled does not put a
    // foreground and a background serve on the same port.
    // Always `foreground:443`, whatever it holds, so the web can tell it from a background conflict
    // (which `serve ... off` removes; a foreground one is stopped in its own terminal).
    for config in &foreground {
        if tcp_conflict(config).is_some()
            || root_handler(config, &key).is_some()
            || holds_443(config, &key)
        {
            return conflict("foreground:443".to_string());
        }
    }
    if let Some(target) = tcp_conflict(serve) {
        return conflict(target);
    }
    if let Some(handler) = root_handler(serve, &key) {
        let ours = handler
            .get("Proxy")
            .and_then(Value::as_str)
            .is_some_and(|p| proxy_is_port(p, remote_port));
        return if ours {
            report(State::Serving)
        } else {
            conflict(describe_handler(handler))
        };
    }
    report(State::Off)
}

/// 443 as a TCP forward (`tcp:<target>`) or as plain HTTP (`http:443`; tailscaled refuses an
/// HTTPS serve on a port that already serves HTTP).
fn tcp_conflict(config: &Value) -> Option<String> {
    let tcp = config.pointer("/TCP/443")?;
    if let Some(forward) = tcp
        .get("TCPForward")
        .and_then(Value::as_str)
        .filter(|f| !f.is_empty())
    {
        return Some(format!("tcp:{forward}"));
    }
    (tcp.get("HTTP").and_then(Value::as_bool) == Some(true)).then(|| "http:443".to_string())
}

/// Whether `config` has anything on 443: a `TCP` entry or a `Web` entry of `<host>:443`.
fn holds_443(config: &Value, key: &str) -> bool {
    config.pointer("/TCP/443").is_some_and(|v| !v.is_null())
        || config
            .get("Web")
            .and_then(Value::as_object)
            .is_some_and(|m| m.keys().any(|k| k.eq_ignore_ascii_case(key)))
}

/// `Web["<host>:443"].Handlers["/"]`.
fn root_handler<'a>(config: &'a Value, key: &str) -> Option<&'a Value> {
    config
        .get("Web")?
        .as_object()?
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))?
        .1
        .pointer("/Handlers/~1")
}

fn describe_handler(handler: &Value) -> String {
    let text = |k: &str| handler.get(k).and_then(Value::as_str);
    if let Some(p) = text("Proxy") {
        p.to_string()
    } else if let Some(p) = text("Path") {
        format!("path:{p}")
    } else if let Some(r) = text("Redirect") {
        format!("redirect:{r}")
    } else if handler.get("Text").is_some() {
        "text".to_string()
    } else {
        "unknown".to_string()
    }
}

/// `http://127.0.0.1:<port>` or `http://localhost:<port>`, a trailing `/` allowed. `tailscale
/// serve` writes the first form; bare `127.0.0.1:<port>` or `<port>` never stay in the JSON, so
/// they are not accepted (and would read as a conflict, the safe side).
fn proxy_is_port(proxy: &str, port: u16) -> bool {
    let proxy = proxy.strip_suffix('/').unwrap_or(proxy);
    let ports = [
        format!("http://127.0.0.1:{port}"),
        format!("http://localhost:{port}"),
    ];
    ports.iter().any(|p| p == proxy)
}

/// Runs the CLI. `Err` is a message to show: its stderr (stdout when that is empty), or a
/// sentence for a timeout or a failure to start.
async fn run(cli: &Path, timeout: Duration, args: &[&str]) -> Result<String, String> {
    let child = serpiff_lsp::process::tokio_command(cli)
        .args(args)
        // The app's binary is both the GUI and the CLI; without TERM or this it starts the GUI
        // and prints a failure on stdout (docs/design.md §91 "tailscale serve の実行").
        .env("TAILSCALE_BE_CLI", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("could not run tailscale: {e}"))?;
    let output = match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Err(_) => {
            return Err(format!(
                "tailscale {} timed out after {:?}",
                args.join(" "),
                timeout
            ));
        }
        Ok(Err(e)) => return Err(format!("could not run tailscale: {e}")),
        Ok(Ok(output)) => output,
    };
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if output.status.success() {
        return Ok(stdout);
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("tailscale {} failed ({})", args.join(" "), output.status)
    })
}

async fn run_json(cli: &Path, timeout: Duration, args: &[&str]) -> Result<Value, String> {
    let out = run(cli, timeout, args).await?;
    serde_json::from_str(&out)
        .map_err(|e| unreadable_message(&args.join(" "), &e.to_string(), &out))
}

/// How many characters of an unreadable output the message shows.
const OUTPUT_HEAD_CHARS: usize = 200;

/// The message for a CLI that succeeded but printed something that is not JSON: it carries the
/// head of the output (control characters such as newlines as spaces, cut at
/// `OUTPUT_HEAD_CHARS` characters with `…`) so a GUI failure
/// printed on stdout can be seen.
fn unreadable_message(args: &str, parse_error: &str, out: &str) -> String {
    let flat: String = out
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let flat = flat.trim();
    if flat.is_empty() {
        return format!(
            "could not read the output of tailscale {args}: it printed nothing on stdout"
        );
    }
    let mut head: String = flat.chars().take(OUTPUT_HEAD_CHARS).collect();
    if flat.chars().count() > OUTPUT_HEAD_CHARS {
        head.push('…');
    }
    format!("could not read the output of tailscale {args} ({parse_error}): {head}")
}

/// Reads the current state with the CLI at `cli` (`None`: not found).
///
/// Checked from a terminal: with the Tailscale app not running, the CLI prints no
/// `BackendState` and fails to connect ("failed to connect to local Tailscale service"). That
/// stays an `error` whose message is the CLI's sentence, not `not_running`.
pub async fn read_state(cli: Option<&Path>, timeout: Duration, remote_port: u16) -> Report {
    let Some(cli) = cli else {
        return Report::not_found();
    };
    let mut report = match read_documents(cli, timeout).await {
        Ok((status, serve)) => decide(&status, &serve, remote_port),
        Err(message) => Report::error(message),
    };
    report.cli = Some(cli.display().to_string());
    report
}

async fn read_documents(cli: &Path, timeout: Duration) -> Result<(Value, Value), String> {
    // `--peers=false`: the peer list is not needed and can be long.
    let status = run_json(cli, timeout, &["status", "--json", "--peers=false"]).await?;
    let serve = run_json(cli, timeout, &["serve", "status", "--json"]).await?;
    Ok((status, serve))
}

/// `tailscale serve --bg <port>`.
pub async fn serve_bg(cli: &Path, timeout: Duration, remote_port: u16) -> Result<(), String> {
    run(cli, timeout, &["serve", "--bg", &remote_port.to_string()])
        .await
        .map(drop)
}

/// `tailscale serve --https=443 --set-path=/ off`: only `/` of 443 (`reset` would clear every
/// serve).
pub async fn serve_off(cli: &Path, timeout: Duration) -> Result<(), String> {
    run(
        cli,
        timeout,
        &["serve", "--https=443", "--set-path=/", "off"],
    )
    .await
    .map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HOST: &str = "mac.tail1234.ts.net";

    #[test]
    fn unreadable_message_shows_the_head_of_the_output() {
        let m = unreadable_message(
            "status --json",
            "expected value",
            "GUI failed\r\nto\tstart\x1b[0m\n",
        );
        assert_eq!(
            m,
            "could not read the output of tailscale status --json (expected value): GUI failed  to start [0m"
        );
        let m = unreadable_message("status", "e", &"あ".repeat(250));
        assert_eq!(
            m,
            format!(
                "could not read the output of tailscale status (e): {}…",
                "あ".repeat(200)
            )
        );
        let m = unreadable_message("status", "e", &"x".repeat(200));
        assert!(m.ends_with(&"x".repeat(200)));
        let m = unreadable_message("status", "e", " \n");
        assert_eq!(
            m,
            "could not read the output of tailscale status: it printed nothing on stdout"
        );
    }

    fn status() -> Value {
        json!({
            "BackendState": "Running",
            "Self": {"DNSName": format!("{HOST}.")},
            "CertDomains": [HOST],
        })
    }

    fn web(proxy: &str) -> Value {
        json!({
            "TCP": {"443": {"HTTPS": true}},
            "Web": {format!("{HOST}:443"): {"Handlers": {"/": {"Proxy": proxy}}}},
        })
    }

    fn state(status: &Value, serve: &Value) -> Report {
        decide(status, serve, 3940)
    }

    #[test]
    fn off_when_nothing_is_served() {
        let r = state(&status(), &json!({}));
        assert_eq!(r.state, State::Off);
        assert_eq!(r.host.as_deref(), Some(HOST));
        assert_eq!(r.url.as_deref(), Some("https://mac.tail1234.ts.net"));
    }

    #[test]
    fn not_running_carries_the_backend_state() {
        for backend in ["NeedsLogin", "Stopped", "Starting"] {
            let mut s = status();
            s["BackendState"] = json!(backend);
            let r = state(&s, &json!({}));
            assert_eq!(r.state, State::NotRunning);
            assert_eq!(r.message.as_deref(), Some(backend));
        }
        // No BackendState at all is not running either, with no message.
        let r = state(&json!({}), &json!({}));
        assert_eq!((r.state, r.message), (State::NotRunning, None));
    }

    #[test]
    fn no_https_when_cert_domains_are_empty_null_or_missing() {
        for certs in [json!([]), json!(null), json!([""])] {
            let mut s = status();
            s["CertDomains"] = certs;
            assert_eq!(state(&s, &json!({})).state, State::NoHttps);
        }
        let mut s = status();
        s.as_object_mut().unwrap().remove("CertDomains");
        assert_eq!(state(&s, &json!({})).state, State::NoHttps);
    }

    #[test]
    fn serving_for_127_and_localhost_with_or_without_a_slash() {
        for proxy in [
            "http://127.0.0.1:3940",
            "http://127.0.0.1:3940/",
            "http://localhost:3940",
            "http://localhost:3940/",
        ] {
            let r = state(&status(), &web(proxy));
            assert_eq!(r.state, State::Serving, "{proxy}");
            assert_eq!(r.target, None);
        }
    }

    #[test]
    fn a_proxy_to_another_port_is_a_conflict() {
        for proxy in [
            "http://127.0.0.1:3000",
            "http://127.0.0.1:39400",
            "http://127.0.0.1:394",
            "https://127.0.0.1:3940",
            "http://example.com:3940",
        ] {
            let r = state(&status(), &web(proxy));
            assert_eq!(r.state, State::Conflict, "{proxy}");
            assert_eq!(r.target.as_deref(), Some(proxy));
        }
    }

    #[test]
    fn path_text_and_redirect_handlers_are_conflicts() {
        let handler = |h: Value| json!({"Web": {format!("{HOST}:443"): {"Handlers": {"/": h}}}});
        let r = state(&status(), &handler(json!({"Path": "/tmp/site"})));
        assert_eq!(
            (r.state, r.target.as_deref()),
            (State::Conflict, Some("path:/tmp/site"))
        );
        let r = state(&status(), &handler(json!({"Text": "hello"})));
        assert_eq!(
            (r.state, r.target.as_deref()),
            (State::Conflict, Some("text"))
        );
        let r = state(
            &status(),
            &handler(json!({"Redirect": "https://a.example"})),
        );
        assert_eq!(
            (r.state, r.target.as_deref()),
            (State::Conflict, Some("redirect:https://a.example"))
        );
    }

    #[test]
    fn other_ports_and_paths_do_not_conflict() {
        // Another port of the host, another path of 443, another host.
        let serve = json!({
            "TCP": {"443": {"HTTPS": true}, "8443": {"HTTPS": true}},
            "Web": {
                format!("{HOST}:8443"): {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}},
                format!("{HOST}:443"): {"Handlers": {"/api": {"Proxy": "http://127.0.0.1:3000"}}},
                "other.tail1234.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:1"}}},
            },
        });
        assert_eq!(state(&status(), &serve).state, State::Off);
    }

    #[test]
    fn tcp_forwarding_on_443_is_a_conflict() {
        let serve = json!({"TCP": {"443": {"TCPForward": "127.0.0.1:5432"}}});
        let r = state(&status(), &serve);
        assert_eq!(r.state, State::Conflict);
        assert_eq!(r.target.as_deref(), Some("tcp:127.0.0.1:5432"));
        // Forwarding on another port is not.
        let serve = json!({"TCP": {"5432": {"TCPForward": "127.0.0.1:5432"}}});
        assert_eq!(state(&status(), &serve).state, State::Off);
    }

    #[test]
    fn funnel_wins_over_serving() {
        let mut serve = web("http://127.0.0.1:3940");
        serve["AllowFunnel"] = json!({format!("{HOST}:443"): true});
        assert_eq!(state(&status(), &serve).state, State::Funnel);
        // A false entry (or another port) is not a funnel.
        serve["AllowFunnel"] = json!({format!("{HOST}:443"): false, format!("{HOST}:8443"): true});
        assert_eq!(state(&status(), &serve).state, State::Serving);
    }

    #[test]
    fn a_foreground_serve_on_443_is_a_conflict_even_when_it_points_here() {
        let serve = json!({"Foreground": {"abc": web("http://127.0.0.1:3940")}});
        let r = state(&status(), &serve);
        assert_eq!(r.state, State::Conflict);
        assert_eq!(r.target.as_deref(), Some("foreground:443"));
    }

    #[test]
    fn a_foreground_serve_holding_443_without_a_slash_is_a_conflict() {
        // `/api` only, or a TCP entry only: tailscaled does not put a background serve on the
        // same port.
        let only_api = json!({"Web": {format!("{HOST}:443"): {"Handlers": {
            "/api": {"Proxy": "http://127.0.0.1:1"}
        }}}});
        for fg in [only_api, json!({"TCP": {"443": {"HTTPS": true}}})] {
            let serve = json!({"Foreground": {"abc": fg}});
            let r = state(&status(), &serve);
            assert_eq!(r.state, State::Conflict);
            assert_eq!(r.target.as_deref(), Some("foreground:443"));
        }
        // Also next to a background serve of ours.
        let mut serve = web("http://127.0.0.1:3940");
        serve["Foreground"] = json!({"abc": {"TCP": {"443": {"HTTPS": true}}}});
        assert_eq!(state(&status(), &serve).state, State::Conflict);
    }

    #[test]
    fn plain_http_on_443_is_a_conflict() {
        let serve = json!({"TCP": {"443": {"HTTP": true}}});
        let r = state(&status(), &serve);
        assert_eq!(
            (r.state, r.target.as_deref()),
            (State::Conflict, Some("http:443"))
        );
        let serve = json!({"Foreground": {"abc": {"TCP": {"443": {"HTTP": true}}}}});
        let r = state(&status(), &serve);
        assert_eq!(
            (r.state, r.target.as_deref()),
            (State::Conflict, Some("foreground:443"))
        );
        // HTTP on another port is not.
        let serve = json!({"TCP": {"80": {"HTTP": true}}});
        assert_eq!(state(&status(), &serve).state, State::Off);
    }

    #[test]
    fn a_null_or_odd_serve_document_is_off() {
        for serve in [
            json!(null),
            json!([]),
            json!({"Web": null, "Foreground": null}),
        ] {
            assert_eq!(state(&status(), &serve).state, State::Off, "{serve}");
        }
    }

    #[test]
    fn foreground_tcp_forward_and_funnel_are_seen() {
        let serve = json!({"Foreground": {"abc": {"TCP": {"443": {"TCPForward": "127.0.0.1:1"}}}}});
        assert_eq!(state(&status(), &serve).state, State::Conflict);
        let serve = json!({"Foreground": {"abc": {"AllowFunnel": {format!("{HOST}:443"): true}}}});
        assert_eq!(state(&status(), &serve).state, State::Funnel);
        // A foreground serve of another port leaves it off.
        let serve = json!({"Foreground": {"abc": {"Web": {
            format!("{HOST}:8443"): {"Handlers": {"/": {"Proxy": "http://127.0.0.1:1"}}}
        }}}});
        assert_eq!(state(&status(), &serve).state, State::Off);
    }

    #[test]
    fn the_host_loses_its_trailing_dot_and_a_missing_one_is_an_error() {
        let mut s = status();
        s["Self"]["DNSName"] = json!(HOST);
        assert_eq!(state(&s, &json!({})).host.as_deref(), Some(HOST));
        s["Self"] = json!({});
        assert_eq!(state(&s, &json!({})).state, State::Error);
    }

    #[test]
    fn the_windows_fallback_is_under_program_files() {
        assert_eq!(
            windows_fallback_cli(Some(OsStr::new("D:\\Apps"))),
            Path::new("D:\\Apps")
                .join("Tailscale")
                .join("tailscale.exe")
        );
        assert!(windows_fallback_cli(None).ends_with("Tailscale/tailscale.exe"));
    }

    /// Windows: `tailscale.exe` on PATH wins, else the Program Files one.
    #[cfg(windows)]
    #[test]
    fn windows_finds_tailscale_exe_on_path_then_program_files() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let fallback = dir.path().join("Tailscale").join("tailscale.exe");
        std::fs::create_dir_all(fallback.parent().unwrap()).unwrap();
        std::fs::write(&fallback, "").unwrap();
        let path = std::env::join_paths([bin.clone()]).unwrap();
        assert_eq!(find_cli(Some(&path), &fallback), Some(fallback.clone()));
        // A bare `tailscale` (no `.exe`) is not what Windows runs.
        std::fs::write(bin.join("tailscale"), "").unwrap();
        assert_eq!(find_cli(Some(&path), &fallback), Some(fallback.clone()));
        let on_path = bin.join("tailscale.exe");
        std::fs::write(&on_path, "").unwrap();
        assert_eq!(find_cli(Some(&path), &fallback), Some(on_path));
        assert_eq!(find_cli(None, &dir.path().join("none")), None);
    }

    #[cfg(unix)]
    #[test]
    fn find_cli_prefers_path_then_the_app() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let app = dir.path().join("Tailscale");
        std::fs::write(&app, "#!/bin/sh\n").unwrap();
        let exec = |p: &Path, mode| {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap()
        };
        exec(&app, 0o755);
        let path = std::env::join_paths([dir.path().join("missing"), bin.clone()]).unwrap();
        // Nothing on PATH: the app.
        assert_eq!(find_cli(Some(&path), &app), Some(app.clone()));
        // A non-executable file on PATH is skipped.
        let on_path = bin.join("tailscale");
        std::fs::write(&on_path, "").unwrap();
        exec(&on_path, 0o644);
        assert_eq!(find_cli(Some(&path), &app), Some(app.clone()));
        exec(&on_path, 0o755);
        assert_eq!(find_cli(Some(&path), &app), Some(on_path));
        // A relative or empty PATH entry is not searched.
        let rel = std::env::join_paths(["", ".", "bin"]).unwrap();
        let cwd = std::env::current_dir().unwrap();
        assert!(!cwd.join("tailscale").is_file());
        assert_eq!(find_cli(Some(&rel), &dir.path().join("none")), None);
        // Neither.
        assert_eq!(find_cli(None, &dir.path().join("none")), None);
    }
}
