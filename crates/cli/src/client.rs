//! Finding the running serpiff (docs/design.md §30 "動いている serpiff の
//! 見つけ方") and talking HTTP to it.

use std::path::Path;
use std::time::Duration;

use reqwest::Method;
use serde::de::DeserializeOwned;
use serde_json::Value;
use serpiff_core::server_file::{self, SERP_API, SERP_API_HEADER, ServerFile, ServerKind};

use serpiff_i18n::{Lang, Message};

use crate::lang::t;
use crate::proc::{NoLaunch, pid_alive};

/// The longest one probe may take, so a hung app cannot outlast the overall limit.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// How long to wait for a launched app to come up, and how often to look.
pub const START_TIMEOUT: Duration = Duration::from_secs(30);
const START_POLL: Duration = Duration::from_millis(200);

/// An error response from the server (`{ "error": "..." }`, plus
/// `existing_session_id` / `existing_repo_id` on a 409).
#[derive(Debug)]
pub struct ApiFailure {
    pub status: u16,
    pub message: String,
    pub body: Value,
}

/// Why a command ended without succeeding; decides the exit code.
#[derive(Debug)]
pub enum CliError {
    /// Exit 1: the operation failed.
    Failed(String),
    /// Exit 1: the server answered with an error.
    Api(ApiFailure),
    /// Exit 1: the app's server ran the request and failed it. Its dialog is
    /// queued by the server already, so `serp` must not send one.
    Reported(String),
    /// Exit 3: serpiff is not running or cannot be reached.
    NotRunning,
    /// Exit 3: not running, and starting it did not work (with the reason).
    NotStarted(String),
}

pub type Result<T> = std::result::Result<T, CliError>;

pub fn fail<T>(message: impl Into<String>) -> Result<T> {
    Err(CliError::Failed(message.into()))
}

impl CliError {
    pub fn exit_code(&self) -> u8 {
        match self {
            CliError::Failed(_) | CliError::Api(_) | CliError::Reported(_) => 1,
            CliError::NotRunning | CliError::NotStarted(_) => 3,
        }
    }

    pub fn message(&self) -> String {
        match self {
            CliError::Failed(m) | CliError::Reported(m) => m.clone(),
            CliError::Api(f) => f.message.clone(),
            CliError::NotRunning => t(Message::SerpNotRunning, &[]),
            CliError::NotStarted(m) => m.clone(),
        }
    }
}

/// A connection to the running serpiff.
pub struct Client {
    http: reqwest::Client,
    pub server: ServerFile,
}

impl Client {
    /// Reads `server.json` from the real state directory (`SERPIFF_HOME` honored
    /// by `config::dirs`). When serpiff is not running (no usable
    /// `server.json`, nothing answering, or the startup-token 401) starts the
    /// app this `serp` belongs to and waits for it (docs/design.md §30
    /// "動いていなければ起動する"). Outside a shipped app it is the plain
    /// exit-3 error.
    pub async fn connect_or_start() -> Result<Client> {
        let dirs = serpiff_core::config::dirs();
        let path = server_file::server_file_path(&dirs);
        match Client::probe_within(&path, PROBE_TIMEOUT).await {
            Err(CliError::NotRunning) => {}
            other => return other,
        }
        let target = match crate::proc::launch_target_of_current_exe() {
            Ok(target) => target,
            Err(NoLaunch::Disabled) => {
                return Err(CliError::NotStarted(t(
                    Message::SerpNotRunningDisabled,
                    &[],
                )));
            }
            Err(NoLaunch::OutsideApp) => {
                return Err(CliError::NotStarted(t(
                    Message::SerpNotRunningOutsideApp,
                    &[],
                )));
            }
        };
        eprintln!("{}", t(Message::SerpStartStarting, &[]));
        crate::proc::launch(&target).map_err(|e| {
            CliError::NotStarted(t(Message::SerpStartFailed, &[("error", &e.to_string())]))
        })?;
        Client::wait_for_start(&path, START_TIMEOUT, START_POLL).await
    }

    /// Connects to the running serpiff and never starts it: when it is not
    /// running the error is the plain exit-3 [`CliError::NotRunning`], without
    /// `Starting serpiff...`. For read-only commands that are run repeatedly
    /// (`session status`, docs/design.md §30).
    pub async fn connect_existing() -> Result<Client> {
        let dirs = serpiff_core::config::dirs();
        let path = server_file::server_file_path(&dirs);
        Client::probe_within(&path, PROBE_TIMEOUT).await
    }

    /// Polls until `server.json` names a live process that answers without
    /// the token 401, or `timeout` passes. A stale file from before the launch
    /// fails the probe by itself; an already running app (single-instance)
    /// that answers is accepted at once.
    pub async fn wait_for_start(
        path: &Path,
        timeout: Duration,
        interval: Duration,
    ) -> Result<Client> {
        let start = std::time::Instant::now();
        loop {
            let left = timeout.saturating_sub(start.elapsed());
            match Client::probe_within(path, left.min(PROBE_TIMEOUT)).await {
                Ok(client) => return Ok(client),
                Err(CliError::NotRunning) => {}
                Err(e) => return Err(e),
            }
            if start.elapsed() >= timeout {
                return Err(CliError::NotStarted(t(
                    Message::SerpStartTimeout,
                    &[("seconds", &timeout.as_secs().to_string())],
                )));
            }
            tokio::time::sleep(interval).await;
        }
    }

    /// [`Client::probe`] that gives up after `limit` (counted as not running).
    async fn probe_within(path: &Path, limit: Duration) -> Result<Client> {
        tokio::time::timeout(limit, Client::probe(path))
            .await
            .unwrap_or(Err(CliError::NotRunning))
    }

    /// [`Client::connect_with`] plus one cheap request, so a stale file, a
    /// dead port and a stale token all come out as `NotRunning`. Any other
    /// answer (even an error status) means a server is there. A 409
    /// `serp_api_mismatch` counts as running too; `check_api` then refuses by
    /// the `api` in `server.json`.
    async fn probe(path: &Path) -> Result<Client> {
        let client = Client::connect_with(path)?;
        match client.get("/api/repos").await {
            Err(CliError::NotRunning) => Err(CliError::NotRunning),
            _ => Ok(client),
        }
    }

    pub fn connect_with(path: &Path) -> Result<Client> {
        // An unreadable or unparsable file is treated like a missing one: a
        // leftover from a crash or a half-written file are both "not running".
        let server = match server_file::read(path) {
            Ok(Some(server)) => server,
            _ => return Err(CliError::NotRunning),
        };
        if !pid_alive(server.pid) {
            return Err(CliError::NotRunning);
        }
        // From here on the messages follow the language the server wrote (§44). Only a live
        // process's: a leftover of a crash is "not running" and the OS decides.
        crate::lang::remember(&server);
        let http = reqwest::Client::builder()
            // Loopback only; never through a proxy from the environment.
            .no_proxy()
            .connect_timeout(Duration::from_secs(3))
            // docs/design.md §30 「`serp` とサーバーの版の食い違い」: every request
            // says which `serp` it is and which API it speaks.
            .user_agent(user_agent())
            .default_headers(api_headers())
            .build()
            .map_err(|e| {
                CliError::Failed(t(
                    Message::SerpHttpBuildFailed,
                    &[("error", &e.to_string())],
                ))
            })?;
        Ok(Client { http, server })
    }

    /// Whether the server's `api` is this `serp`'s [`SERP_API`].
    pub fn api_matches(&self) -> bool {
        self.server.api == Some(SERP_API)
    }

    /// Refuses with exit 1 when the running serpiff's `api` in `server.json`
    /// is not this `serp`'s [`SERP_API`] (a missing one counts as different),
    /// before any request is sent (docs/design.md §30 「`serp` とサーバーの版の食い違い」).
    /// Not part of `connect_or_start`, so that `--open` can pass the refusal
    /// through `show_open_failure` like any other exit 1 (§32).
    pub fn check_api(&self) -> Result<()> {
        if self.api_matches() {
            return Ok(());
        }
        let hint = serp_hint(crate::proc::exe_path_of(self.server.pid));
        match api_mismatch_message(self.server.api, hint.as_deref(), crate::lang::current()) {
            Some(message) => fail(message),
            None => Ok(()),
        }
    }

    /// Sends one request and returns the parsed body (`Null` when empty).
    /// Connection failures and the startup-token 401 are
    /// [`CliError::NotRunning`]; any other non-2xx is [`CliError::Api`].
    pub async fn request(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
        let url = format!("http://127.0.0.1:{}{path}", self.server.port);
        let mut req = self.http.request(method, url);
        if let Some(token) = &self.server.token {
            req = req.header("x-serpiff-token", token);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let resp = req.send().await.map_err(|e| {
            if e.is_connect() || e.is_timeout() {
                CliError::NotRunning
            } else {
                CliError::Failed(t(
                    Message::SerpHttpRequestFailed,
                    &[("error", &e.to_string())],
                ))
            }
        })?;
        let status = resp.status();
        let bytes = resp.bytes().await.map_err(|e| {
            CliError::Failed(t(Message::SerpHttpReadFailed, &[("error", &e.to_string())]))
        })?;
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or_else(|_| {
                Value::String(String::from_utf8_lossy(&bytes).trim().to_string())
            })
        };
        if status.is_success() {
            return Ok(value);
        }
        Err(error_from_response(
            status.as_u16(),
            value,
            crate::lang::current(),
        ))
    }

    pub async fn get(&self, path: &str) -> Result<Value> {
        self.request(Method::GET, path, None).await
    }

    pub async fn get_as<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let value = self.get(path).await?;
        serde_json::from_value(value).map_err(|e| {
            CliError::Failed(t(
                Message::SerpHttpUnexpectedResponse,
                &[("path", path), ("error", &e.to_string())],
            ))
        })
    }
}

/// `serp/<version>`, the `User-Agent` of every request.
fn user_agent() -> String {
    format!("serp/{}", env!("CARGO_PKG_VERSION"))
}

/// The default headers of every request: `X-Serpiff-Api: <SERP_API>`.
fn api_headers() -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(SERP_API_HEADER, SERP_API.into());
    headers
}

/// The `serp` to point at: the one next to the running server's executable,
/// when that is known and the file exists.
fn serp_hint(server_exe: Option<std::path::PathBuf>) -> Option<std::path::PathBuf> {
    server_exe.and_then(|exe| server_file::sibling_serp(&exe))
}

/// The refusal for a server whose `api` differs from [`SERP_API`]; `None`
/// when they match. `serp_path` is where the right `serp` is, if known
/// (the ` Use the serp …` sentence is left out otherwise).
fn api_mismatch_message(
    server_api: Option<u32>,
    serp_path: Option<&Path>,
    lang: Lang,
) -> Option<String> {
    let head = match server_api {
        Some(api) if api == SERP_API => return None,
        Some(api) => Message::SerpApiMismatch.format(
            lang,
            &[
                ("serpApi", &SERP_API.to_string()),
                ("serverApi", &api.to_string()),
            ],
        ),
        None => Message::SerpApiOlder.format(lang, &[]),
    };
    Some(match serp_path {
        Some(path) => Message::SerpApiUseInside.format(
            lang,
            &[("head", &head), ("path", &path.display().to_string())],
        ),
        None => head,
    })
}

/// The error for a non-2xx response. Only the auth middleware's own 401
/// (`{"error":"unauthorized"}`: a stale token) means "not running"; other
/// 401s, such as a missing GitHub token (`GithubAuth`), are operation
/// failures.
pub fn error_from_response(status: u16, body: Value, lang: Lang) -> CliError {
    let message = body
        .get("error")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| body.as_str().map(str::to_string));
    if status == 401 && message.as_deref() == Some("unauthorized") {
        return CliError::NotRunning;
    }
    if status == 403 && body.get("code").and_then(Value::as_str) == Some("consent_required") {
        // docs/design.md §22 「使用許諾契約書とプライバシーポリシーへの同意」 「止め方」.
        return CliError::Api(ApiFailure {
            status,
            message: Message::SerpConsentRequired.format(lang, &[]),
            body,
        });
    }
    CliError::Api(ApiFailure {
        status,
        message: message.unwrap_or_else(|| {
            Message::SerpHttpAnswered.format(lang, &[("status", &status.to_string())])
        }),
        body,
    })
}

/// The URL `kind: serve` opens in the browser (docs/design.md §30 "`--open`").
/// `mode` is `Some("develop")` for `serp worktree open` (§62). `review_only`
/// adds `only=review` (`serp session url --review-only`, §107).
pub fn browser_url(
    server: &ServerFile,
    session_id: i64,
    mode: Option<&str>,
    review_only: bool,
) -> String {
    let mut query = form_urlencoded::Serializer::new(String::new());
    query.append_pair("session", &session_id.to_string());
    if let Some(mode) = mode {
        query.append_pair("mode", mode);
    }
    if review_only {
        query.append_pair("only", "review");
    }
    if let Some(token) = &server.token {
        query.append_pair("token", token);
    }
    format!("http://127.0.0.1:{}/?{}", server.port, query.finish())
}

pub fn is_app(server: &ServerFile) -> bool {
    server.kind == ServerKind::App
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(token: Option<&str>) -> ServerFile {
        ServerFile {
            pid: 1,
            kind: ServerKind::Serve,
            port: 3939,
            token: token.map(str::to_string),
            version: "0".into(),
            api: Some(serpiff_core::server_file::SERP_API),
            language: serpiff_i18n::Lang::En,
        }
    }

    fn connect_to(pid: u32, language: serpiff_i18n::Lang) -> Result<Client> {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("server.json");
        let mut file = server(None);
        file.pid = pid;
        file.language = language;
        server_file::write(&path, &file).unwrap();
        Client::connect_with(&path)
    }

    #[cfg(unix)]
    #[test]
    fn a_dead_pids_server_file_is_not_running_and_its_language_is_not_remembered() {
        // The thread-local language starts empty in each test.
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(matches!(
            connect_to(pid, serpiff_i18n::Lang::Ja),
            Err(CliError::NotRunning)
        ));
        assert_eq!(crate::lang::remembered(), None);
    }

    #[test]
    fn a_live_pids_server_file_language_is_remembered() {
        let client = connect_to(std::process::id(), serpiff_i18n::Lang::Ja);
        assert!(client.is_ok());
        assert_eq!(crate::lang::remembered(), Some(serpiff_i18n::Lang::Ja));
    }

    #[test]
    fn browser_url_without_and_with_token() {
        assert_eq!(
            browser_url(&server(None), 12, None, false),
            "http://127.0.0.1:3939/?session=12"
        );
        assert_eq!(
            browser_url(&server(Some("a b&c")), 12, None, false),
            "http://127.0.0.1:3939/?session=12&token=a+b%26c"
        );
        assert_eq!(
            browser_url(&server(Some("t")), 12, Some("develop"), false),
            "http://127.0.0.1:3939/?session=12&mode=develop&token=t"
        );
        assert_eq!(
            browser_url(&server(Some("t")), 12, None, true),
            "http://127.0.0.1:3939/?session=12&only=review&token=t"
        );
        assert_eq!(
            browser_url(&server(None), 12, None, true),
            "http://127.0.0.1:3939/?session=12&only=review"
        );
    }

    #[test]
    fn only_the_middlewares_401_means_not_running() {
        let unauthorized = serde_json::json!({ "error": "unauthorized" });
        assert!(matches!(
            error_from_response(401, unauthorized, Lang::En),
            CliError::NotRunning
        ));
        let github = serde_json::json!({ "error": "GITHUB_TOKEN is not set" });
        let err = error_from_response(401, github, Lang::En);
        assert_eq!(err.exit_code(), 1);
        assert_eq!(err.message(), "GITHUB_TOKEN is not set");
        assert_eq!(
            error_from_response(404, Value::Null, Lang::En).exit_code(),
            1
        );
    }

    #[test]
    fn the_servers_api_mismatch_409_is_exit_1_with_its_own_sentence() {
        let error = "serp (API 2) does not match this serpiff (API 1).";
        let body = serde_json::json!({ "error": error, "code": "serp_api_mismatch" });
        let err = error_from_response(409, body, Lang::En);
        assert_eq!(err.exit_code(), 1);
        assert_eq!(err.message(), error);
    }

    #[test]
    fn consent_required_is_exit_1_with_the_instruction() {
        // docs/design.md §22 「止め方」: the middleware's 403 is an ordinary failure.
        let body = serde_json::json!({
            "error": "agree to the license agreement and the privacy policy first",
            "code": "consent_required",
        });
        let err = error_from_response(403, body, Lang::En);
        assert_eq!(err.exit_code(), 1);
        assert_eq!(
            err.message(),
            "Agree to the License Agreement and the Privacy Policy in the serpiff app"
        );
        let body = serde_json::json!({ "code": "consent_required" });
        assert_eq!(
            error_from_response(403, body, Lang::Ja).message(),
            "serpiffのアプリで使用許諾契約書とプライバシーポリシーに同意してください"
        );
        // Another 403 keeps the server's own message.
        let other = serde_json::json!({ "error": "forbidden" });
        assert_eq!(
            error_from_response(403, other, Lang::En).message(),
            "forbidden"
        );
    }

    #[tokio::test]
    async fn a_server_that_refuses_for_consent_counts_as_running() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let body = r#"{"error":"x","code":"consent_required"}"#;
                let response = format!(
                    "HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("server.json");
        server_file::write(
            &path,
            &ServerFile {
                pid: std::process::id(),
                kind: ServerKind::App,
                port,
                token: None,
                version: "0".into(),
                api: Some(serpiff_core::server_file::SERP_API),
                language: serpiff_i18n::Lang::En,
            },
        )
        .unwrap();
        assert!(Client::probe(&path).await.is_ok());
    }

    #[tokio::test]
    async fn waiting_for_an_app_that_never_comes_times_out_with_exit_3() {
        let tmp = tempfile::tempdir().unwrap();
        let err = Client::wait_for_start(
            &tmp.path().join("server.json"),
            Duration::from_millis(50),
            Duration::from_millis(10),
        )
        .await
        .err()
        .expect("must time out");
        assert_eq!(err.exit_code(), 3);
        // No `server.json`: the OS's language.
        assert_eq!(
            err.message(),
            Message::SerpStartTimeout.format(Lang::from_os(), &[("seconds", "0")])
        );
    }

    #[test]
    fn api_mismatch_messages() {
        let path = Path::new("/A.app/Contents/MacOS/serp");
        assert_eq!(
            api_mismatch_message(Some(SERP_API), Some(path), Lang::En),
            None
        );
        assert_eq!(
            api_mismatch_message(Some(SERP_API + 1), Some(path), Lang::En).unwrap(),
            format!(
                "serp (API {SERP_API}) does not match the running serpiff (API {}). \
Use the serp inside the running app: /A.app/Contents/MacOS/serp",
                SERP_API + 1
            )
        );
        assert_eq!(
            api_mismatch_message(None, Some(path), Lang::En).unwrap(),
            "The running serpiff is older than this serp. \
Use the serp inside the running app: /A.app/Contents/MacOS/serp"
        );
        // Without a known path the second sentence is left out.
        assert_eq!(
            api_mismatch_message(None, None, Lang::En).unwrap(),
            "The running serpiff is older than this serp."
        );
    }

    #[test]
    fn the_hint_is_the_serp_next_to_the_servers_exe_when_it_exists() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = tmp.path().join("serpiff");
        assert_eq!(serp_hint(None), None);
        assert_eq!(serp_hint(Some(exe.clone())), None);
        let serp = server_file::sibling_serp_candidate(&exe).unwrap();
        std::fs::write(&serp, b"").unwrap();
        assert_eq!(serp_hint(Some(exe)), Some(serp));
    }

    #[tokio::test]
    async fn the_client_sends_both_headers() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 1024];
            while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut chunk).await.unwrap();
                assert!(n > 0, "closed before the end of the headers");
                buf.extend_from_slice(&chunk[..n]);
            }
            let _ = socket
                .write_all(b"HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n")
                .await;
            String::from_utf8_lossy(&buf).to_lowercase()
        });
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("server.json");
        server_file::write(
            &path,
            &ServerFile {
                pid: std::process::id(),
                kind: ServerKind::Serve,
                port,
                token: None,
                version: "0".into(),
                api: Some(SERP_API),
                language: serpiff_i18n::Lang::En,
            },
        )
        .unwrap();
        Client::connect_with(&path)
            .unwrap()
            .get("/api/repos")
            .await
            .unwrap();
        let request = seen.await.unwrap();
        assert!(
            request.contains(&format!("{SERP_API_HEADER}: {SERP_API}")),
            "{request}"
        );
        assert!(
            request.contains(&format!("user-agent: serp/{}", env!("CARGO_PKG_VERSION"))),
            "{request}"
        );
    }

    #[test]
    fn missing_server_file_is_not_running() {
        let tmp = tempfile::tempdir().unwrap();
        let err = Client::connect_with(&tmp.path().join("server.json")).err();
        assert!(matches!(err, Some(CliError::NotRunning)));
    }
}
